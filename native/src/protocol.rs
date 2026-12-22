//! Newline-delimited JSON-RPC over a Unix socket or loopback TCP.
//! Mirrors src/protocol.ts at v0.1.20.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use crate::util::sha256_hex;

#[derive(Clone, Debug)]
pub enum RpcEndpoint {
    Unix { path: String, token: Option<String> },
    Tcp { host: String, port: u16, token: Option<String> },
}

impl RpcEndpoint {
    pub fn normalize(v: &Value) -> Result<RpcEndpoint, String> {
        if let Some(s) = v.as_str() {
            return Ok(RpcEndpoint::Unix { path: s.to_string(), token: None });
        }
        let obj = v.as_object().ok_or_else(|| "Invalid RPC endpoint".to_string())?;
        let token = obj.get("token").and_then(|t| t.as_str()).map(|s| s.to_string());
        if obj.get("transport").and_then(|t| t.as_str()) == Some("tcp") {
            let host = obj
                .get("host")
                .and_then(|h| h.as_str())
                .filter(|h| !h.is_empty())
                .unwrap_or("127.0.0.1")
                .to_string();
            let port = obj.get("port").and_then(|p| p.as_u64()).unwrap_or(0) as u16;
            return Ok(RpcEndpoint::Tcp { host, port, token });
        }
        if let Some(path) = obj.get("path").and_then(|p| p.as_str()) {
            return Ok(RpcEndpoint::Unix { path: path.to_string(), token });
        }
        if let Some(port) = obj.get("port").and_then(|p| p.as_u64()) {
            let host = obj
                .get("host")
                .and_then(|h| h.as_str())
                .unwrap_or("127.0.0.1")
                .to_string();
            return Ok(RpcEndpoint::Tcp { host, port: port as u16, token });
        }
        Err("Invalid RPC endpoint".to_string())
    }

    pub fn label(&self) -> String {
        match self {
            RpcEndpoint::Tcp { host, port, .. } => format!("{}:{}", host, port),
            RpcEndpoint::Unix { path, .. } => path.clone(),
        }
    }

    pub fn token(&self) -> Option<String> {
        match self {
            RpcEndpoint::Tcp { token, .. } => token.clone(),
            RpcEndpoint::Unix { token, .. } => token.clone(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct RpcRequest {
    pub id: i64,
    pub method: String,
    pub params: Value,
}

#[derive(Clone, Debug)]
pub struct RpcEvent {
    pub event: String,
    pub session_id: Option<String>,
    pub data: Value,
}

// ---------------------------------------------------------------------------
// Line decoder
// ---------------------------------------------------------------------------

struct LineDecoder {
    buf: Vec<u8>,
}

impl LineDecoder {
    fn new() -> Self {
        LineDecoder { buf: Vec::new() }
    }
    fn push(&mut self, data: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(data);
        let mut lines = Vec::new();
        loop {
            let pos = self.buf.iter().position(|b| *b == 0x0a);
            let idx = match pos {
                Some(i) => i,
                None => break,
            };
            let mut line_bytes = self.buf[..idx].to_vec();
            self.buf.drain(..=idx);
            if line_bytes.last() == Some(&0x0d) {
                line_bytes.pop();
            }
            let line = String::from_utf8_lossy(&line_bytes).to_string();
            if !line.trim().is_empty() {
                lines.push(line);
            }
        }
        lines
    }
    fn reset(&mut self) {
        self.buf.clear();
    }
}

fn tokens_equal(provided: Option<&Value>, expected: &str) -> bool {
    let s = match provided.and_then(|v| v.as_str()) {
        Some(s) => s,
        None => return false,
    };
    let a = sha256_hex(s.as_bytes());
    let b = sha256_hex(expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

struct PendingEntry {
    tx: mpsc::Sender<Result<Value, String>>,
    deadline: Option<Instant>,
    method: String,
}

type Listener = Arc<dyn Fn(&RpcEvent) + Send + Sync>;

enum Stream {
    Tcp(TcpStream),
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Stream::Tcp(s) => s.read(buf),
            #[cfg(unix)]
            Stream::Unix(s) => s.read(buf),
        }
    }
}

impl Stream {
    fn try_clone(&self) -> std::io::Result<Stream> {
        match self {
            Stream::Tcp(s) => s.try_clone().map(Stream::Tcp),
            #[cfg(unix)]
            Stream::Unix(s) => s.try_clone().map(Stream::Unix),
        }
    }
    fn shutdown(&self) {
        let _ = match self {
            Stream::Tcp(s) => s.shutdown(std::net::Shutdown::Both),
            #[cfg(unix)]
            Stream::Unix(s) => s.shutdown(std::net::Shutdown::Both),
        };
    }
    fn write_all(&mut self, buf: &[u8]) -> std::io::Result<()> {
        match self {
            Stream::Tcp(s) => s.write_all(buf),
            #[cfg(unix)]
            Stream::Unix(s) => s.write_all(buf),
        }
    }
}

pub struct RpcClient {
    writer: Mutex<Stream>,
    pending: Arc<Mutex<HashMap<i64, PendingEntry>>>,
    listeners: Arc<Mutex<Vec<Listener>>>,
    next_id: Mutex<i64>,
    open: AtomicBool,
    closed: AtomicBool,
    /// Queue of events delivered to the owning UI (used by the TUI/print loop).
    pub events: Arc<Mutex<Option<mpsc::Sender<RpcEvent>>>>,
    open_flag: Arc<AtomicBool>,
}

pub struct RpcClientHandle(pub Arc<RpcClient>);

impl RpcClient {
    pub fn connect(endpoint: &RpcEndpoint, timeout_ms: u64) -> Result<Arc<RpcClient>, String> {
        let label = endpoint.label();
        let deadline = if timeout_ms > 0 {
            Some(Instant::now() + Duration::from_millis(timeout_ms))
        } else {
            None
        };
        let stream = match endpoint {
            RpcEndpoint::Tcp { host, port, .. } => {
                let addr = format!("{}:{}", host, port);
                let dur = Duration::from_millis(if timeout_ms > 0 { timeout_ms } else { 5000 });
                let s = TcpStream::connect_timeout(
                    &addr
                        .parse()
                        .map_err(|_| format!("Failed to connect to {}: invalid address", label))?,
                    dur,
                )
                .map_err(|e| format!("Failed to connect to {}: {}", label, e))?;
                let _ = s.set_nodelay(true);
                Stream::Tcp(s)
            }
            RpcEndpoint::Unix { path, .. } => {
                #[cfg(unix)]
                {
                    let s = std::os::unix::net::UnixStream::connect(path)
                        .map_err(|e| format!("Failed to connect to {}: {}", label, e))?;
                    Stream::Unix(s)
                }
                #[cfg(not(unix))]
                {
                    let _ = path;
                    return Err(format!("Failed to connect to {}: unix sockets are not supported", label));
                }
            }
        };
        let token = endpoint.token();
        let client = Arc::new(RpcClient {
            writer: Mutex::new(stream.try_clone().map_err(|e| format!("Failed to connect to {}: {}", label, e))?),
            pending: Arc::new(Mutex::new(HashMap::new())),
            listeners: Arc::new(Mutex::new(Vec::new())),
            next_id: Mutex::new(1),
            open: AtomicBool::new(true),
            closed: AtomicBool::new(false),
            events: Arc::new(Mutex::new(None)),
            open_flag: Arc::new(AtomicBool::new(true)),
        });

        // Auth handshake before the reader thread starts: read the reply directly.
        if let Some(tok) = token {
            let req = json!({"id": 0, "method": "__auth", "params": {"token": tok}});
            let line = format!("{}\n", req);
            client
                .writer
                .lock()
                .unwrap()
                .write_all(line.as_bytes())
                .map_err(|e| format!("Failed to connect to {}: {}", label, e))?;
            let mut reader_stream = stream.try_clone().map_err(|e| format!("Failed to connect to {}: {}", label, e))?;
            let mut buf = Vec::new();
            let line = read_line_with_deadline(&mut reader_stream, &mut buf, deadline)
                .map_err(|e| format!("RPC authentication failed: {} ({})", e, label))?;
            let msg: Value =
                serde_json::from_str(&line).map_err(|_| format!("RPC authentication failed ({})", label))?;
            let ok = msg.get("result").and_then(|r| r.get("ok")).and_then(|o| o.as_bool()) == Some(true);
            if !ok {
                client.closed.store(true, Ordering::SeqCst);
                client.open.store(false, Ordering::SeqCst);
                return Err(format!("RPC authentication failed ({})", label));
            }
        }

        // Start the reader thread using a fresh clone.
        let read_stream = Stream::try_clone(&client.writer.lock().unwrap())
            .map_err(|e| format!("Failed to connect to {}: {}", label, e))?;
        client_reader_loop(
            read_stream,
            Arc::clone(&client.pending),
            Arc::clone(&client.listeners),
            Arc::clone(&client.events),
            Arc::clone(&client.open_flag),
        );
        Ok(client)
    }

    pub fn set_event_sender(&self, tx: mpsc::Sender<RpcEvent>) {
        *self.events.lock().unwrap() = Some(tx);
    }

    pub fn on_event<F: Fn(&RpcEvent) + Send + Sync + 'static>(&self, cb: F) -> usize {
        let mut ls = self.listeners.lock().unwrap();
        ls.push(Arc::new(cb));
        ls.len() - 1
    }

    pub fn remove_event_listener(&self, id: usize) {
        let mut ls = self.listeners.lock().unwrap();
        if id < ls.len() {
            ls.remove(id);
        }
    }

    pub fn connected(&self) -> bool {
        self.open.load(Ordering::SeqCst) && !self.closed.load(Ordering::SeqCst)
    }

    pub fn call(&self, method: &str, params: Option<Value>, timeout_ms: Option<u64>) -> Result<Value, String> {
        if self.closed.load(Ordering::SeqCst) {
            return Err("RPC client closed".to_string());
        }
        if !self.open.load(Ordering::SeqCst) {
            return Err("RPC client is not connected".to_string());
        }
        let id = {
            let mut n = self.next_id.lock().unwrap();
            let id = *n;
            *n += 1;
            id
        };
        let req = match params {
            None => json!({"id": id, "method": method}),
            Some(p) => json!({"id": id, "method": method, "params": p}),
        };
        let line = format!("{}\n", serde_json::to_string(&req).map_err(|e| format!("Failed to serialize RPC request: {}", e))?);
        let (tx, rx) = mpsc::channel();
        let deadline = timeout_ms
            .filter(|t| *t > 0)
            .map(|t| Instant::now() + Duration::from_millis(t));
        self.pending.lock().unwrap().insert(
            id,
            PendingEntry {
                tx,
                deadline,
                method: method.to_string(),
            },
        );
        if let Err(e) = self.writer.lock().unwrap().write_all(line.as_bytes()) {
            self.pending.lock().unwrap().remove(&id);
            return Err(format!("RPC connection closed: {}", e));
        }
        // Wait for the response (with timeout).
        loop {
            let wait = match timeout_ms.filter(|t| *t > 0) {
                Some(t) => Duration::from_millis(t),
                None => Duration::from_secs(24 * 3600),
            };
            match rx.recv_timeout(wait) {
                Ok(res) => return res,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let removed = self.pending.lock().unwrap().remove(&id);
                    if removed.is_none() {
                        // Resolved concurrently; pick up any queued result.
                        if let Ok(res) = rx.try_recv() {
                            return res;
                        }
                    }
                    let t = timeout_ms.unwrap_or(0);
                    return Err(format!("RPC call timeout after {}ms: {}", t, method));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.pending.lock().unwrap().remove(&id);
                    return Err("RPC client closed".to_string());
                }
            }
        }
    }

    pub fn close(&self) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        self.open.store(false, Ordering::SeqCst);
        self.reject_pending("RPC client closed");
        self.listeners.lock().unwrap().clear();
        let guard = self.writer.lock().unwrap();
        guard.shutdown();
    }

    fn reject_pending(&self, message: &str) {
        let mut pending = self.pending.lock().unwrap();
        for (_, entry) in pending.drain() {
            let _ = entry.tx.send(Err(message.to_string()));
        }
    }

    fn handle_disconnect(&self, error: Option<String>) {
        self.open.store(false, Ordering::SeqCst);
        self.writer.lock().unwrap().shutdown();
        let mut pending = self.pending.lock().unwrap();
        if !pending.is_empty() {
            let msg = if self.closed.load(Ordering::SeqCst) {
                "RPC client closed".to_string()
            } else if let Some(e) = error {
                format!("RPC connection closed: {}", e)
            } else {
                "RPC connection closed".to_string()
            };
            for (_, entry) in pending.drain() {
                let _ = entry.tx.send(Err(msg.clone()));
            }
        }
    }

}

fn read_line_with_deadline(stream: &mut Stream, buf: &mut Vec<u8>, deadline: Option<Instant>) -> Result<String, String> {
    loop {
        if let Some(pos) = buf.iter().position(|b| *b == 0x0a) {
            let mut line = buf[..pos].to_vec();
            buf.drain(..=pos);
            if line.last() == Some(&0x0d) {
                line.pop();
            }
            return Ok(String::from_utf8_lossy(&line).to_string());
        }
        if let Some(d) = deadline {
            if Instant::now() >= d {
                return Err("timeout".to_string());
            }
        }
        let mut tmp = [0u8; 4096];
        let n = match stream {
            Stream::Tcp(s) => s.read(&mut tmp),
            #[cfg(unix)]
            Stream::Unix(s) => s.read(&mut tmp),
        };
        match n {
            Ok(0) => return Err("connection closed".to_string()),
            Ok(n) => buf.extend_from_slice(&tmp[..n]),
            Err(e) => {
                if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut {
                    continue;
                }
                return Err(e.to_string());
            }
        }
    }
}

fn client_reader_loop(
    stream: Stream,
    pending: Arc<Mutex<HashMap<i64, PendingEntry>>>,
    listeners: Arc<Mutex<Vec<Listener>>>,
    events: Arc<Mutex<Option<mpsc::Sender<RpcEvent>>>>,
    open: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let mut decoder = LineDecoder::new();
        let mut buf = [0u8; 8192];
        let mut closed_error: Option<String> = None;
        'outer: loop {
            let mut input = reader.by_ref();
            let n = match input.read(&mut buf) {
                Ok(n) => n,
                Err(e) => {
                    closed_error = Some(e.to_string());
                    break 'outer;
                }
            };
            if n == 0 {
                break 'outer;
            }
            for line in decoder.push(&buf[..n]) {
                let msg: Value = match serde_json::from_str(&line) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                let obj = match msg.as_object() {
                    Some(o) => o,
                    None => continue,
                };
                if let Some(id) = obj.get("id").and_then(|v| v.as_i64()) {
                    if !obj.contains_key("event") {
                        let entry = pending.lock().unwrap().remove(&id);
                        if let Some(entry) = entry {
                            if let Some(err) = obj.get("error") {
                                if !err.is_null() {
                                    let text = match err {
                                        Value::String(s) => s.clone(),
                                        other => other.to_string(),
                                    };
                                    let _ = entry.tx.send(Err(text));
                                    continue;
                                }
                            }
                            let _ = entry.tx.send(Ok(obj.get("result").cloned().unwrap_or(Value::Null)));
                        }
                        continue;
                    }
                }
                if let Some(ev_name) = obj.get("event").and_then(|v| v.as_str()) {
                    let ev = RpcEvent {
                        event: ev_name.to_string(),
                        session_id: obj.get("sessionId").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        data: obj.get("data").cloned().unwrap_or(Value::Null),
                    };
                    if let Some(tx) = events.lock().unwrap().as_ref() {
                        let _ = tx.send(ev.clone());
                    }
                    let listeners: Vec<Listener> = listeners.lock().unwrap().clone();
                    for cb in listeners {
                        cb(&ev);
                    }
                }
            }
        }
        // Connection closed: reject all pending calls.
        open.store(false, Ordering::SeqCst);
        let mut pending = pending.lock().unwrap();
        let msg = if let Some(e) = closed_error {
            format!("RPC connection closed: {}", e)
        } else {
            "RPC connection closed".to_string()
        };
        for (_, entry) in pending.drain() {
            let _ = entry.tx.send(Err(msg.clone()));
        }
    });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct TcpConfig {
    pub host: Option<String>,
    pub port: Option<u16>,
    pub token: Option<String>,
}

pub struct RpcServerOptions {
    pub socket_path: Option<String>,
    pub tcp: Option<TcpConfig>,
    pub token: Option<String>,
}

type RequestHandler = Arc<dyn Fn(RpcRequest) -> Result<Value, String> + Send + Sync>;

struct ServerConn {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    stream_shutdown: Arc<dyn Fn() + Send + Sync>,
    authed: Arc<AtomicBool>,
    open: Arc<AtomicBool>,
}

pub struct RpcServer {
    socket_path: Option<String>,
    mode: &'static str,
    tcp_host: String,
    tcp_port: u16,
    token: Option<String>,
    on_request: RequestHandler,
    on_open: Option<Arc<dyn Fn() + Send + Sync>>,
    on_close: Option<Arc<dyn Fn() + Send + Sync>>,
    conns: Arc<Mutex<HashMap<u64, ServerConn>>>,
    next_conn_id: Mutex<u64>,
    bound_port: Mutex<u16>,
    stop: Arc<AtomicBool>,
    started: AtomicBool,
    client_count: Arc<Mutex<usize>>,
}

pub type RpcServerHooks = RpcServerOptions;

impl RpcServer {
    pub fn new(opts: RpcServerOptions, on_request: RequestHandler) -> Result<RpcServer, String> {
        let (mode, socket_path, tcp_host, tcp_port, token) = if let Some(sp) = opts.socket_path.clone() {
            ("unix", Some(sp), "127.0.0.1".to_string(), 0u16, opts.token)
        } else if let Some(tcp) = opts.tcp.clone() {
            (
                "tcp",
                None,
                tcp.host.unwrap_or_else(|| "127.0.0.1".to_string()),
                tcp.port.unwrap_or(0),
                tcp.token.or(opts.token),
            )
        } else {
            return Err("RpcServer requires either socketPath or tcp options".to_string());
        };
        Ok(RpcServer {
            socket_path,
            mode,
            tcp_host,
            tcp_port,
            token,
            on_request,
            on_open: None,
            on_close: None,
            conns: Arc::new(Mutex::new(HashMap::new())),
            next_conn_id: Mutex::new(1),
            bound_port: Mutex::new(0),
            stop: Arc::new(AtomicBool::new(false)),
            started: AtomicBool::new(false),
            client_count: Arc::new(Mutex::new(0)),
        })
    }

    pub fn client_count(&self) -> usize {
        *self.client_count.lock().unwrap()
    }

    pub fn address(&self) -> Value {
        match self.mode {
            "unix" => {
                let mut m = Map::new();
                m.insert("transport".into(), Value::String("unix".into()));
                m.insert(
                    "path".into(),
                    Value::String(self.socket_path.clone().unwrap_or_default()),
                );
                if let Some(t) = &self.token {
                    m.insert("token".into(), Value::String(t.clone()));
                }
                Value::Object(m)
            }
            _ => {
                let port = *self.bound_port.lock().unwrap();
                let port = if port > 0 { port } else { self.tcp_port };
                let mut m = Map::new();
                m.insert("transport".into(), Value::String("tcp".into()));
                m.insert("host".into(), Value::String(self.tcp_host.clone()));
                m.insert("port".into(), json!(port));
                if let Some(t) = &self.token {
                    m.insert("token".into(), Value::String(t.clone()));
                }
                Value::Object(m)
            }
        }
    }

    pub fn start(&self) -> Result<(), String> {
        if self.started.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        if self.mode == "unix" {
            let socket_path = self.socket_path.clone().unwrap_or_default();
            if let Some(parent) = Path::new(&socket_path).parent() {
                if !parent.as_os_str().is_empty() && parent != Path::new(".") {
                    let _ = std::fs::create_dir_all(parent);
                }
            }
            let _ = std::fs::remove_file(&socket_path);
            #[cfg(unix)]
            {
                let listener = std::os::unix::net::UnixListener::bind(&socket_path)
                    .map_err(|e| format!("Failed to listen on {}: {}", socket_path, e))?;
                listener
                    .set_nonblocking(true)
                    .map_err(|e| format!("Failed to listen on {}: {}", socket_path, e))?;
                let conns = Arc::clone(&self.conns);
                let stop = Arc::clone(&self.stop);
                let token = self.token.clone();
                let on_request = Arc::clone(&self.on_request);
                let on_open = self.on_open.clone();
                let on_close = self.on_close.clone();
                let next_id = Arc::new(Mutex::new(1u64));
                let client_count = Arc::clone(&self.client_count);
                let _ = self.next_conn_id.lock();
                std::thread::spawn(move || loop {
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let id = {
                                let mut n = next_id.lock().unwrap();
                                let v = *n;
                                *n += 1;
                                v
                            };
                            let writer_stream = match stream.try_clone() {
                                Ok(s) => s,
                                Err(_) => continue,
                            };
                            let shutdown_stream = match stream.try_clone() {
                                Ok(s) => s,
                                Err(_) => continue,
                            };
                            let authed = Arc::new(AtomicBool::new(token.is_none()));
                            let open = Arc::new(AtomicBool::new(true));
                            {
                                let mut map = conns.lock().unwrap();
                                map.insert(
                                    id,
                                    ServerConn {
                                        writer: Arc::new(Mutex::new(Box::new(writer_stream))),
                                        stream_shutdown: Arc::new(move || {
                                            let _ = shutdown_stream.shutdown(std::net::Shutdown::Both);
                                        }),
                                        authed: Arc::clone(&authed),
                                        open: Arc::clone(&open),
                                    },
                                );
                                *client_count.lock().unwrap() = map.len();
                            }
                            if let Some(cb) = &on_open {
                                cb();
                            }
                            let conns2 = Arc::clone(&conns);
                            let token = token.clone();
                            let on_request = Arc::clone(&on_request);
                            let on_close = on_close.clone();
                            let client_count = Arc::clone(&client_count);
                            let open2 = Arc::clone(&open);
                            let authed2 = Arc::clone(&authed);
                            std::thread::spawn(move || {
                                serve_conn_unix(
                                    stream,
                                    id,
                                    conns2,
                                    token,
                                    on_request,
                                    on_close,
                                    client_count,
                                    open2,
                                    authed2,
                                );
                            });
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(20));
                        }
                        Err(_) => {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                    }
                });
                return Ok(());
            }
            #[cfg(not(unix))]
            {
                return Err("Unix sockets are not supported on this platform".to_string());
            }
        }
        let addr = format!("{}:{}", self.tcp_host, self.tcp_port);
        let listener = TcpListener::bind(&addr).map_err(|e| format!("Failed to listen on {}: {}", addr, e))?;
        let actual = listener
            .local_addr()
            .map(|a| a.port())
            .unwrap_or(self.tcp_port);
        *self.bound_port.lock().unwrap() = actual;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("Failed to listen on {}: {}", addr, e))?;
        let conns = Arc::clone(&self.conns);
        let stop = Arc::clone(&self.stop);
        let token = self.token.clone();
        let on_request = Arc::clone(&self.on_request);
        let on_open = self.on_open.clone();
        let on_close = self.on_close.clone();
        let next_id = Arc::new(Mutex::new(1u64));
        let client_count = Arc::clone(&self.client_count);
        std::thread::spawn(move || loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let _ = stream.set_nodelay(true);
                    let id = {
                        let mut n = next_id.lock().unwrap();
                        let v = *n;
                        *n += 1;
                        v
                    };
                    let writer_stream = match stream.try_clone() {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    let shutdown_stream = match stream.try_clone() {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    let authed = Arc::new(AtomicBool::new(token.is_none()));
                    let open = Arc::new(AtomicBool::new(true));
                    {
                        let mut map = conns.lock().unwrap();
                        map.insert(
                            id,
                            ServerConn {
                                writer: Arc::new(Mutex::new(Box::new(writer_stream))),
                                stream_shutdown: Arc::new(move || {
                                    let _ = shutdown_stream.shutdown(std::net::Shutdown::Both);
                                }),
                                authed: Arc::clone(&authed),
                                open: Arc::clone(&open),
                            },
                        );
                        *client_count.lock().unwrap() = map.len();
                    }
                    if let Some(cb) = &on_open {
                        cb();
                    }
                    let conns2 = Arc::clone(&conns);
                    let token = token.clone();
                    let on_request = Arc::clone(&on_request);
                    let on_close = on_close.clone();
                    let client_count = Arc::clone(&client_count);
                    let open2 = Arc::clone(&open);
                    let authed2 = Arc::clone(&authed);
                    std::thread::spawn(move || {
                        serve_conn_tcp(
                            stream,
                            id,
                            conns2,
                            token,
                            on_request,
                            on_close,
                            client_count,
                            open2,
                            authed2,
                        );
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(_) => {
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        });
        Ok(())
    }

    pub fn broadcast(&self, event: &str, data: &Value, session_id: Option<&str>) {
        let mut m = Map::new();
        m.insert("event".into(), Value::String(event.to_string()));
        if let Some(sid) = session_id {
            m.insert("sessionId".into(), Value::String(sid.to_string()));
        }
        m.insert("data".into(), data.clone());
        let line = match serde_json::to_string(&Value::Object(m)) {
            Ok(s) => format!("{}\n", s),
            Err(_) => return,
        };
        let conns = self.conns.lock().unwrap();
        for conn in conns.values() {
            if !conn.open.load(Ordering::SeqCst) || !conn.authed.load(Ordering::SeqCst) {
                continue;
            }
            if let Ok(mut w) = conn.writer.lock() {
                let _ = w.write_all(line.as_bytes());
                let _ = w.flush();
            }
        }
    }

    pub fn close(&self) {
        self.stop.store(true, Ordering::SeqCst);
        let conns: Vec<ServerConn> = {
            let mut map = self.conns.lock().unwrap();
            map.drain().map(|(_, c)| c).collect()
        };
        for conn in conns {
            conn.open.store(false, Ordering::SeqCst);
            (conn.stream_shutdown)();
        }
        *self.client_count.lock().unwrap() = 0;
        if self.mode == "unix" {
            if let Some(sp) = &self.socket_path {
                let _ = std::fs::remove_file(sp);
            }
        }
    }
}

fn send_to_conn(conn: &ServerConn, msg: &Value) {
    if !conn.open.load(Ordering::SeqCst) {
        return;
    }
    let line = match serde_json::to_string(msg) {
        Ok(s) => format!("{}\n", s),
        Err(_) => return,
    };
    if let Ok(mut w) = conn.writer.lock() {
        let _ = w.write_all(line.as_bytes());
        let _ = w.flush();
    }
}

fn drop_conn(
    conns: &Arc<Mutex<HashMap<u64, ServerConn>>>,
    id: u64,
    on_close: &Option<Arc<dyn Fn() + Send + Sync>>,
    client_count: &Arc<Mutex<usize>>,
) {
    let removed = conns.lock().unwrap().remove(&id);
    if let Some(conn) = removed {
        conn.open.store(false, Ordering::SeqCst);
        (conn.stream_shutdown)();
    }
    *client_count.lock().unwrap() = conns.lock().unwrap().len();
    if let Some(cb) = on_close {
        cb();
    }
}

fn handle_line(
    line: &str,
    conns: &Arc<Mutex<HashMap<u64, ServerConn>>>,
    id: u64,
    token: &Option<String>,
    on_request: &RequestHandler,
    on_close: &Option<Arc<dyn Fn() + Send + Sync>>,
    client_count: &Arc<Mutex<usize>>,
    open: &Arc<AtomicBool>,
    authed: &Arc<AtomicBool>,
) {
    if !open.load(Ordering::SeqCst) {
        return;
    }
    let msg: Value = match serde_json::from_str(line) {
        Ok(v) => v,
        Err(_) => return,
    };
    let obj = match msg.as_object() {
        Some(o) => o,
        None => return,
    };
    let req_id = obj.get("id").and_then(|v| v.as_i64());
    let method = obj.get("method").and_then(|v| v.as_str());
    let (req_id, method) = match (req_id, method) {
        (Some(i), Some(m)) => (i, m.to_string()),
        _ => {
            if let Some(i) = req_id {
                let reply = json!({"id": i, "error": "invalid request"});
                let map = conns.lock().unwrap();
                if let Some(conn) = map.get(&id) {
                    send_to_conn(conn, &reply);
                }
            }
            return;
        }
    };

    if method == "__auth" {
        let provided = obj.get("params").and_then(|p| p.get("token"));
        let ok = match token {
            None => true,
            Some(t) => tokens_equal(provided, t),
        };
        if ok {
            authed.store(true, Ordering::SeqCst);
            let reply = json!({"id": req_id, "result": {"ok": true}});
            let map = conns.lock().unwrap();
            if let Some(conn) = map.get(&id) {
                send_to_conn(conn, &reply);
            }
        } else {
            let reply = json!({"id": req_id, "error": "Unauthorized"});
            {
                let map = conns.lock().unwrap();
                if let Some(conn) = map.get(&id) {
                    send_to_conn(conn, &reply);
                }
            }
            drop_conn(conns, id, on_close, client_count);
        }
        return;
    }

    if !authed.load(Ordering::SeqCst) {
        let reply = json!({"id": req_id, "error": "Unauthorized"});
        {
            let map = conns.lock().unwrap();
            if let Some(conn) = map.get(&id) {
                send_to_conn(conn, &reply);
            }
        }
        drop_conn(conns, id, on_close, client_count);
        return;
    }

    let req = RpcRequest {
        id: req_id,
        method: method.clone(),
        params: obj.get("params").cloned().unwrap_or(Value::Null),
    };
    let result = on_request(req);
    let reply = match result {
        Ok(v) => json!({"id": req_id, "result": if v.is_null() { Value::Null } else { v }}),
        Err(e) => json!({"id": req_id, "error": e}),
    };
    let map = conns.lock().unwrap();
    if let Some(conn) = map.get(&id) {
        send_to_conn(conn, &reply);
    }
}

#[cfg(unix)]
fn serve_conn_unix(
    stream: std::os::unix::net::UnixStream,
    id: u64,
    conns: Arc<Mutex<HashMap<u64, ServerConn>>>,
    token: Option<String>,
    on_request: RequestHandler,
    on_close: Option<Arc<dyn Fn() + Send + Sync>>,
    client_count: Arc<Mutex<usize>>,
    open: Arc<AtomicBool>,
    authed: Arc<AtomicBool>,
) {
    let mut reader = BufReader::new(stream);
    let mut decoder = LineDecoder::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        for line in decoder.push(&buf[..n]) {
            handle_line(
                &line,
                &conns,
                id,
                &token,
                &on_request,
                &on_close,
                &client_count,
                &open,
                &authed,
            );
            if !open.load(Ordering::SeqCst) {
                break;
            }
        }
        if !open.load(Ordering::SeqCst) {
            break;
        }
    }
    drop_conn(&conns, id, &on_close, &client_count);
}

fn serve_conn_tcp(
    stream: TcpStream,
    id: u64,
    conns: Arc<Mutex<HashMap<u64, ServerConn>>>,
    token: Option<String>,
    on_request: RequestHandler,
    on_close: Option<Arc<dyn Fn() + Send + Sync>>,
    client_count: Arc<Mutex<usize>>,
    open: Arc<AtomicBool>,
    authed: Arc<AtomicBool>,
) {
    let mut reader = BufReader::new(stream);
    let mut decoder = LineDecoder::new();
    let mut buf = [0u8; 8192];
    loop {
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        for line in decoder.push(&buf[..n]) {
            handle_line(
                &line,
                &conns,
                id,
                &token,
                &on_request,
                &on_close,
                &client_count,
                &open,
                &authed,
            );
            if !open.load(Ordering::SeqCst) {
                break;
            }
        }
        if !open.load(Ordering::SeqCst) {
            break;
        }
    }
    drop_conn(&conns, id, &on_close, &client_count);
}
