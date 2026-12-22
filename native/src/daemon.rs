//! INCEPTION daemon: owns the runtime and serves RPC clients over a Unix socket
//! or loopback TCP. Mirrors src/daemon.ts at v0.1.20.

use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::config::{ensure_dirs, get_paths};
use crate::endpoint::{
    remove_endpoint_file, use_tcp_transport, write_endpoint_file, DaemonEndpointFile,
};
use crate::fsutil::atomic_write_file;
use crate::protocol::{RpcRequest, RpcServer, RpcServerOptions, TcpConfig};
use crate::runtime::InceptionRuntime;
use crate::types::*;
use crate::util::{now_ms, random_token};
use crate::version::VERSION;

pub const IDLE_TIMEOUT_MS: u64 = 15 * 60 * 1000;
const IDLE_CHECK_INTERVAL_MS: u64 = 30 * 1000;
const STOP_REPLY_GRACE_MS: u64 = 50;

#[derive(Clone, Default)]
pub struct DaemonOptions {
    pub runtime: Option<InceptionRuntime>,
    pub socket_path: Option<String>,
    pub tcp: Option<TcpConfig>,
    pub idle_timeout_ms: Option<u64>,
    pub idle_check_interval_ms: Option<u64>,
}

struct StopShared {
    stopped: Mutex<bool>,
    cv: Condvar,
    stop_requested: AtomicBool,
    stop_scheduled: AtomicBool,
    server: Arc<RpcServer>,
    runtime: InceptionRuntime,
    pid_file: String,
    shutting_down: Mutex<bool>,
}

impl StopShared {
    fn request_stop(self: &Arc<Self>) {
        let already = {
            let mut guard = self.shutting_down.lock().unwrap();
            if *guard {
                true
            } else {
                *guard = true;
                false
            }
        };
        if already {
            return;
        }
        self.stop_requested.store(true, Ordering::SeqCst);
        remove_endpoint_file(Some(std::process::id() as i64));
        remove_pid_file(&self.pid_file);
        self.server.close();
        self.runtime.flush();
        self.runtime.shutdown();
        {
            let mut done = self.stopped.lock().unwrap();
            *done = true;
        }
        self.cv.notify_all();
    }
}

pub struct DaemonHandle {
    pub runtime: InceptionRuntime,
    pub server: Arc<RpcServer>,
    shared: Arc<StopShared>,
}

impl DaemonHandle {
    pub fn stop(&self) {
        let shared = Arc::clone(&self.shared);
        // Avoid deadlocking the caller on its own RPC reply: run stop synchronously
        // here when called from the handle (tests/embedders), and use the grace
        // timer path from the RPC dispatcher.
        shared.request_stop();
    }

    pub fn wait_stopped(&self) {
        let mut done = self.shared.stopped.lock().unwrap();
        while !*done {
            done = self.shared.cv.wait(done).unwrap();
        }
    }

    pub fn stopped_flag(&self) -> bool {
        *self.shared.stopped.lock().unwrap()
    }
}

fn err_message(err: &str) -> String {
    err.to_string()
}

fn require_session_id(params: &Value, method: &str) -> Result<String, String> {
    let raw = ["sessionId", "session_id", "id"]
        .iter()
        .find_map(|k| params.get(*k).filter(|v| !v.is_null()).map(|v| (k, v)));
    match raw {
        Some((_, Value::String(s))) if !s.trim().is_empty() => Ok(s.clone()),
        _ => Err(format!("{} requires a 'sessionId' parameter", method)),
    }
}

fn remove_pid_file(pid_file: &str) {
    if !Path::new(pid_file).exists() {
        return;
    }
    if let Ok(content) = std::fs::read_to_string(pid_file) {
        let trimmed = content.trim();
        if trimmed == std::process::id().to_string() || trimmed.is_empty() {
            let _ = std::fs::remove_file(pid_file);
        }
    }
}

fn is_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(_)) => true,
    }
}

fn coerce_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok()
            }
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

fn first_present<'a>(params: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = params.get(*k) {
            if !v.is_null() {
                return Some(v);
            }
        }
    }
    None
}

fn dispatch(runtime: &InceptionRuntime, shared: &Arc<StopShared>, req: RpcRequest) -> Result<Value, String> {
    let params: Value = if req.params.is_object() {
        req.params.clone()
    } else {
        json!({})
    };
    match req.method.as_str() {
        "ping" => Ok(json!({
            "ok": true,
            "version": VERSION,
            "pid": std::process::id(),
            "maxAgents": runtime.get_max_agents(),
            "slots": runtime.get_slots(),
        })),
        "session.create" => {
            let cwd = params.get("cwd").and_then(|v| v.as_str());
            let title = params.get("title").and_then(|v| v.as_str());
            let snap = runtime.create_session(cwd, title);
            serde_json::to_value(&snap).map_err(|e| e.to_string())
        }
        "session.list" => {
            let sessions = runtime.list_sessions();
            Ok(json!({
                "sessions": serde_json::to_value(&sessions).unwrap_or(Value::Array(Vec::new())),
                "maxAgents": runtime.get_max_agents(),
                "slots": runtime.get_slots(),
            }))
        }
        "session.attach" => {
            let session_id = require_session_id(&params, "session.attach")?;
            match runtime.attach_snapshot(&session_id) {
                Some(snap) => serde_json::to_value(&snap).map_err(|e| e.to_string()),
                None => Err(format!("Session not found: {}", session_id)),
            }
        }
        "session.prompt" => {
            let session_id = require_session_id(&params, "session.prompt")?;
            let has_images = params
                .get("images")
                .and_then(|v| v.as_array())
                .map(|a| !a.is_empty())
                .unwrap_or(false);
            let text = match params.get("text") {
                Some(Value::String(s)) => s.clone(),
                _ if has_images => String::new(),
                _ => return Err("session.prompt requires a string 'text' parameter".to_string()),
            };
            let display_text = params.get("displayText").and_then(|v| v.as_str());
            Ok(runtime.prompt(&session_id, &text, params.get("images"), display_text))
        }
        "agent.cancel" => {
            let session_id = require_session_id(&params, "agent.cancel")?;
            let target_val = first_present(&params, &["target", "name", "agentId", "agent", "id"]);
            let target = match target_val {
                Some(v) => match v.as_str() {
                    Some(s) if !s.trim().is_empty() => s.to_string(),
                    _ => return Err("agent.cancel requires a 'target' parameter".to_string()),
                },
                None => "me".to_string(),
            };
            let subtree = is_truthy(params.get("subtree"));
            Ok(runtime.cancel_agent(&session_id, &target, subtree))
        }
        "session.delete" => {
            let session_id = require_session_id(&params, "session.delete")?;
            Ok(runtime.delete_session(&session_id))
        }
        "wire.clear" => {
            let session_id = require_session_id(&params, "wire.clear")?;
            Ok(runtime.clear_wire(&session_id))
        }
        "providers.list" => Ok(runtime.list_providers_info()),
        "providers.add" => runtime.add_provider(&params),
        "providers.use" => runtime.use_provider(&params),
        "providers.remove" => {
            let name = first_present(&params, &["name", "provider"]);
            runtime.remove_provider(name)
        }
        "providers.detect" => runtime.detect_provider_models(&params),
        "models.list" => runtime.list_models(&params),
        "model.get" => Ok(runtime.get_model_info()),
        "model.set" => {
            let model = params.get("model");
            let missing = match model {
                None | Some(Value::Null) => true,
                Some(v) => coerce_string(v).trim().is_empty(),
            };
            if missing {
                return Err("model.set requires a non-empty 'model' parameter (use 'auto' to auto-detect)".to_string());
            }
            let provider = params.get("provider");
            runtime.set_model(model.unwrap(), provider)
        }
        "maxagents.get" => Ok(json!({
            "max": runtime.get_max_agents(),
            "slots": runtime.get_slots(),
        })),
        "maxagents.set" => {
            let raw = first_present(&params, &["max", "value", "n", "maxAgents"]);
            let missing = match raw {
                None | Some(Value::Null) => true,
                Some(Value::String(s)) => s.trim().is_empty(),
                _ => false,
            };
            let max = if missing {
                None
            } else {
                js_number(raw.unwrap())
            };
            let valid = max
                .map(|n| n.is_finite() && n.fract() == 0.0 && n >= 0.0)
                .unwrap_or(false);
            if !valid {
                return Err("maxagents.set requires a non-negative integer 'max' parameter".to_string());
            }
            let slots = runtime.set_max_agents(max.unwrap())?;
            Ok(json!({
                "max": runtime.get_max_agents(),
                "slots": slots,
            }))
        }
        "context.get" => {
            let session_id = require_session_id(&params, "context.get")?;
            let refv = first_present(&params, &["agent", "agentRef", "name"])
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            runtime.context_info(&session_id, refv.as_deref())
        }
        "agent.compact" => {
            let session_id = require_session_id(&params, "agent.compact")?;
            let refv = first_present(&params, &["agent", "agentRef", "name"])
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Ok(runtime.compact_agent(&session_id, refv.as_deref()))
        }
        "rag.search" => {
            let session_id = require_session_id(&params, "rag.search")?;
            let query = match params.get("query") {
                Some(Value::String(s)) => s.clone(),
                _ => match params.get("q") {
                    Some(v) if !v.is_null() => coerce_string(v),
                    _ => String::new(),
                },
            };
            let refv = first_present(&params, &["agent", "agentRef", "name"]);
            let limit = params
                .get("limit")
                .filter(|v| !v.is_null())
                .and_then(js_number)
                .filter(|n| n.is_finite())
                .map(|n| n.trunc() as i64);
            let before = params
                .get("before")
                .filter(|v| !v.is_null())
                .and_then(js_number)
                .filter(|n| n.is_finite())
                .map(|n| n.trunc() as i64);
            let opts = crate::rag::RagSearchOptions {
                limit,
                agent: refv
                    .and_then(|v| v.as_str())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty()),
                before,
            };
            Ok(runtime.rag_search(&session_id, &query, &opts))
        }
        "daemon.stop" => {
            if !shared.shutting_down.lock().unwrap().clone()
                && !shared.stop_scheduled.swap(true, Ordering::SeqCst)
            {
                let shared2 = Arc::clone(shared);
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(STOP_REPLY_GRACE_MS));
                    shared2.stop_scheduled.store(false, Ordering::SeqCst);
                    shared2.request_stop();
                });
            }
            Ok(json!({ "ok": true }))
        }
        other => Err(format!("Unknown RPC method: {}", other)),
    }
}

pub fn start_daemon(opts: DaemonOptions) -> Result<DaemonHandle, String> {
    let runtime = opts.runtime.clone().unwrap_or_else(InceptionRuntime::new);
    ensure_dirs();
    let paths = get_paths();
    let use_tcp = opts.tcp.is_some() || (opts.socket_path.is_none() && use_tcp_transport());
    let socket_path = opts
        .socket_path
        .clone()
        .unwrap_or_else(|| paths.socket_file.clone());
    if !use_tcp {
        if let Some(dir) = Path::new(&socket_path).parent() {
            if !dir.as_os_str().is_empty() && !dir.exists() {
                let _ = std::fs::create_dir_all(dir);
            }
        }
    }
    let tcp_config = if use_tcp {
        let t = opts.tcp.clone().unwrap_or_default();
        Some(TcpConfig {
            host: Some(t.host.clone().filter(|h| !h.is_empty()).unwrap_or_else(|| "127.0.0.1".to_string())),
            port: Some(t.port.unwrap_or(0)),
            token: Some(t.token.clone().filter(|s| !s.is_empty()).unwrap_or_else(random_token)),
        })
    } else {
        None
    };
    let pid_file = paths.pid_file.clone();

    let server_options = if use_tcp {
        RpcServerOptions {
            socket_path: None,
            tcp: tcp_config.clone(),
            token: None,
        }
    } else {
        RpcServerOptions {
            socket_path: Some(socket_path.clone()),
            tcp: None,
            token: None,
        }
    };

    // The server's request handler needs the shared stop state, which itself holds
    // the server; use a slot filled after construction.
    let shared_slot: Arc<Mutex<Option<Arc<StopShared>>>> = Arc::new(Mutex::new(None));
    let runtime_for_handler = runtime.clone();
    let slot_for_handler = Arc::clone(&shared_slot);
    let handler = Arc::new(move |req: RpcRequest| -> Result<Value, String> {
        let shared = slot_for_handler.lock().unwrap().clone();
        let shared = match shared {
            Some(s) => s,
            None => return Err("Daemon is not ready".to_string()),
        };
        let res = dispatch(&runtime_for_handler, &shared, req);
        match res {
            Ok(v) => Ok(v),
            Err(e) => Err(err_message(&e)),
        }
    });
    let server = Arc::new(RpcServer::new(server_options, handler)?);
    let shared = Arc::new(StopShared {
        stopped: Mutex::new(false),
        cv: Condvar::new(),
        stop_requested: AtomicBool::new(false),
        stop_scheduled: AtomicBool::new(false),
        server: Arc::clone(&server),
        runtime: runtime.clone(),
        pid_file: pid_file.clone(),
        shutting_down: Mutex::new(false),
    });
    *shared_slot.lock().unwrap() = Some(Arc::clone(&shared));

    {
        let server_for_events = Arc::clone(&server);
        runtime.on_event(move |ev: RuntimeEvent| {
            server_for_events.broadcast(&ev.event, &ev.data, ev.session_id.as_deref());
        });
    }

    if let Err(e) = server.start() {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            runtime.shutdown();
        }));
        return Err(e);
    }

    let pid = std::process::id();
    atomic_write_file(&pid_file, format!("{}\n", pid).as_bytes(), Some(0o600));
    if use_tcp {
        let addr = server.address();
        let host = addr
            .get("host")
            .and_then(|v| v.as_str())
            .filter(|h| !h.is_empty())
            .unwrap_or("127.0.0.1")
            .to_string();
        let port = addr.get("port").and_then(|v| v.as_u64()).unwrap_or(0) as u16;
        let token = tcp_config.as_ref().and_then(|t| t.token.clone()).unwrap_or_default();
        let ep = DaemonEndpointFile::tcp(host, port, token, Some(pid as i64), Some(now_ms()));
        write_endpoint_file(&ep);
    } else {
        let ep = DaemonEndpointFile::unix(socket_path.clone(), Some(pid as i64), Some(now_ms()));
        write_endpoint_file(&ep);
    }

    let idle_timeout_ms = opts
        .idle_timeout_ms
        .filter(|t| *t > 0)
        .unwrap_or(IDLE_TIMEOUT_MS);
    let idle_check_interval_ms = opts
        .idle_check_interval_ms
        .filter(|t| *t > 0)
        .unwrap_or_else(|| IDLE_CHECK_INTERVAL_MS.min(((idle_timeout_ms / 4) as u64).max(10)));

    // Idle timer thread.
    {
        let shared2 = Arc::clone(&shared);
        let server2 = Arc::clone(&server);
        let runtime2 = runtime.clone();
        std::thread::spawn(move || {
            let mut idle_since: Option<Instant> = Some(Instant::now());
            loop {
                std::thread::sleep(Duration::from_millis(idle_check_interval_ms));
                if shared2.stop_requested.load(Ordering::SeqCst) {
                    return;
                }
                let busy = if server2.client_count() > 0 {
                    true
                } else {
                    let slots = runtime2.get_slots();
                    slots.running > 0 || slots.queued > 0
                };
                if busy {
                    idle_since = None;
                    continue;
                }
                match idle_since {
                    None => {
                        idle_since = Some(Instant::now());
                    }
                    Some(since) => {
                        if since.elapsed() >= Duration::from_millis(idle_timeout_ms) {
                            shared2.request_stop();
                            return;
                        }
                    }
                }
            }
        });
    }

    Ok(DaemonHandle {
        runtime,
        server,
        shared,
    })
}
