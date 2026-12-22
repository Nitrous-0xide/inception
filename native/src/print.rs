//! Non-interactive print mode for INCEPTION. Mirrors src/print.ts at v0.1.20.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::protocol::{RpcClient, RpcEvent};
use crate::types::{AgentSnapshot, AgentStatus, LogEntry, LogType, SessionSnapshot};

pub type PrintWriter = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone, Default)]
pub struct PrintOptions {
    pub session_id: String,
    pub root_agent_id: String,
    pub text: String,
    pub wait_agents: bool,
    pub timeout_ms: Option<i64>,
    pub stdout: Option<PrintWriter>,
    pub stderr: Option<PrintWriter>,
}

static WS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());

fn clip(text: &str, max: usize) -> String {
    let flat: String = WS_RE.replace_all(text, " ").trim().to_string();
    let chars: Vec<char> = flat.chars().collect();
    if chars.len() <= max {
        return flat;
    }
    let keep = max.saturating_sub(3);
    let head: String = chars[..keep.min(chars.len())].iter().collect();
    format!("{}...", head)
}

fn is_terminal_status(status: Option<&str>) -> bool {
    matches!(status, Some("idle") | Some("error") | Some("cancelled"))
}

struct PrintState {
    session_id: String,
    root_id: String,
    wait_agents: bool,
    stdout: PrintWriter,
    stderr: PrintWriter,
    stdout_mid_line: bool,
    agents: HashMap<String, String>,
    seen_event_agents: HashSet<String>,
    root_name: String,
    root_status: Option<String>,
    root_started: bool,
    root_error: Option<String>,
    root_error_printed: bool,
    turn_had_deltas: bool,
    finished: bool,
    timed_out: bool,
}

impl PrintState {
    fn write_stdout(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        (self.stdout)(text);
        self.stdout_mid_line = !text.ends_with('\n');
    }

    fn ensure_newline(&mut self) {
        if self.stdout_mid_line {
            (self.stdout)("\n");
            self.stdout_mid_line = false;
        }
    }

    fn write_stderr_line(&mut self, line: &str) {
        self.ensure_newline();
        (self.stderr)(&format!("{}\n", line));
    }

    fn condition_met(&self) -> bool {
        if !is_terminal_status(self.root_status.as_deref()) {
            return false;
        }
        if !self.root_started {
            return false;
        }
        if self.wait_agents {
            for status in self.agents.values() {
                if status == "running" || status == "queued" {
                    return false;
                }
            }
        }
        true
    }

    fn maybe_finish(&mut self) {
        if self.finished {
            return;
        }
        if self.condition_met() {
            self.finished = true;
        }
    }

    fn handle_root_log(&mut self, entry: &LogEntry) {
        match entry.entry_type {
            LogType::Assistant => {
                self.root_started = true;
                if !self.turn_had_deltas && !entry.text.is_empty() {
                    let text = entry.text.clone();
                    self.write_stdout(&text);
                }
                self.turn_had_deltas = false;
                self.ensure_newline();
            }
            LogType::ToolCall => {
                self.root_started = true;
                let args = match &entry.args {
                    Some(a) if !a.is_empty() => format!(" {}", clip(a, 160)),
                    _ => String::new(),
                };
                let name = entry.name.clone().unwrap_or_else(|| "tool".to_string());
                self.write_stderr_line(&format!("[tool] {}{}", name, args));
            }
            LogType::ToolResult => {
                self.root_started = true;
                if entry.ok == Some(false) {
                    let detail = if !entry.text.is_empty() {
                        format!(": {}", clip(&entry.text, 200))
                    } else {
                        String::new()
                    };
                    let name = entry.name.clone().unwrap_or_else(|| "tool".to_string());
                    self.write_stderr_line(&format!("[tool] {} failed{}", name, detail));
                }
            }
            LogType::Error => {
                self.root_started = true;
                let text = entry.text.clone();
                if !(self.root_error_printed && self.root_error.as_deref() == Some(text.as_str())) {
                    self.write_stderr_line(&format!("[error] {}", clip(&text, 400)));
                    self.root_error_printed = true;
                }
                self.root_error = Some(text);
            }
            _ => {}
        }
    }

    fn handle_event(&mut self, ev: &RpcEvent) {
        if !ev.event.is_empty() {}
        if let Some(sid) = &ev.session_id {
            if *sid != self.session_id {
                return;
            }
        }
        let data = if ev.data.is_object() { &ev.data } else { return };
        match ev.event.as_str() {
            "agent.delta" => {
                if data.get("agentId").and_then(|v| v.as_str()) != Some(self.root_id.as_str()) {
                    return;
                }
                if data.get("kind").and_then(|v| v.as_str()) == Some("content") {
                    if let Some(text) = data.get("text").and_then(|v| v.as_str()) {
                        if !text.is_empty() {
                            self.root_started = true;
                            self.turn_had_deltas = true;
                            let t = text.to_string();
                            self.write_stdout(&t);
                        }
                    }
                }
            }
            "agent.delta_end" => {
                if data.get("agentId").and_then(|v| v.as_str()) == Some(self.root_id.as_str()) {
                    self.ensure_newline();
                }
            }
            "agent.log" => {
                if data.get("agentId").and_then(|v| v.as_str()) != Some(self.root_id.as_str()) {
                    return;
                }
                if let Some(entry_val) = data.get("entry") {
                    if let Ok(entry) = serde_json::from_value::<LogEntry>(entry_val.clone()) {
                        self.handle_root_log(&entry);
                    }
                }
                self.maybe_finish();
            }
            "agent.update" => {
                let agent_val = match data.get("agent") {
                    Some(v) if v.is_object() => v.clone(),
                    _ => return,
                };
                let agent: AgentSnapshot = match serde_json::from_value(agent_val) {
                    Ok(a) => a,
                    Err(_) => return,
                };
                if !agent.def.session_id.is_empty() && agent.def.session_id != self.session_id {
                    return;
                }
                let id = agent.def.id.clone();
                if id.is_empty() {
                    return;
                }
                let prev_status = self.agents.get(&id).cloned();
                let status_str = agent.def.status.as_str().to_string();
                self.agents.insert(id.clone(), status_str.clone());
                self.seen_event_agents.insert(id.clone());
                if id == self.root_id {
                    if !agent.def.name.is_empty() {
                        self.root_name = agent.def.name.clone();
                    }
                    self.root_status = Some(status_str.clone());
                    if matches!(agent.def.status, AgentStatus::Running | AgentStatus::Queued) {
                        self.root_started = true;
                    }
                    if agent.def.status == AgentStatus::Error {
                        if let Some(err) = &agent.def.error {
                            if !err.is_empty() {
                                self.root_error = Some(err.clone());
                                if !self.root_error_printed {
                                    let line = format!("[error] {}", clip(err, 400));
                                    self.write_stderr_line(&line);
                                    self.root_error_printed = true;
                                }
                            }
                        }
                    }
                    self.maybe_finish();
                } else {
                    if prev_status.as_deref() != Some(status_str.as_str()) {
                        let name = if agent.def.name.is_empty() {
                            id.clone()
                        } else {
                            agent.def.name.clone()
                        };
                        let layer_part = format!(" L{}", agent.def.layer);
                        let label = format!("[{}{}]", name, layer_part);
                        let detail = if agent.def.status == AgentStatus::Error {
                            agent
                                .def
                                .error
                                .as_ref()
                                .filter(|e| !e.is_empty())
                                .map(|e| format!(": {}", clip(e, 160)))
                                .unwrap_or_default()
                        } else {
                            String::new()
                        };
                        self.write_stderr_line(&format!("{} {}{}", label, status_str, detail));
                    }
                    self.maybe_finish();
                }
            }
            "message" => {
                let m = match data.get("message").and_then(|v| v.as_object()) {
                    Some(m) => m,
                    None => return,
                };
                if let Some(sids) = m.get("sessionIds").and_then(|v| v.as_array()) {
                    if !sids.is_empty()
                        && !sids
                            .iter()
                            .any(|s| s.as_str() == Some(self.session_id.as_str()))
                    {
                        return;
                    }
                }
                let from_name = m.get("fromName").and_then(|v| v.as_str()).unwrap_or("");
                let to_name = m.get("toName").and_then(|v| v.as_str()).unwrap_or("");
                let preview = m.get("preview").and_then(|v| v.as_str()).unwrap_or("");
                let line = format!("[msg] {} → {}: {}", from_name, to_name, clip(preview, 140));
                self.write_stderr_line(&line);
            }
            "notice" => {
                if let Some(text) = data.get("text").and_then(|v| v.as_str()) {
                    if !text.is_empty() {
                        let level = if data.get("level").and_then(|v| v.as_str()) == Some("error") {
                            "error"
                        } else {
                            "notice"
                        };
                        let line = format!("[{}] {}", level, clip(text, 300));
                        self.write_stderr_line(&line);
                    }
                }
            }
            _ => {}
        }
    }

    fn apply_snapshot(&mut self, snap: &SessionSnapshot) {
        for agent in &snap.agents {
            let id = agent.def.id.clone();
            if id.is_empty() {
                continue;
            }
            if !agent.def.session_id.is_empty() && agent.def.session_id != self.session_id {
                continue;
            }
            if self.seen_event_agents.contains(&id) {
                continue;
            }
            self.agents.insert(id.clone(), agent.def.status.as_str().to_string());
            if id == self.root_id {
                if !agent.def.name.is_empty() {
                    self.root_name = agent.def.name.clone();
                }
                self.root_status = Some(agent.def.status.as_str().to_string());
                if matches!(agent.def.status, AgentStatus::Running | AgentStatus::Queued) {
                    self.root_started = true;
                }
                if agent.def.status == AgentStatus::Error {
                    if let Some(err) = &agent.def.error {
                        if !err.is_empty() {
                            self.root_error = Some(err.clone());
                        }
                    }
                }
            }
        }
    }
}

enum CallOutcome {
    Done(Result<Value, String>),
    TimedOut,
}

fn remaining(deadline: Option<Instant>) -> Option<Duration> {
    deadline.map(|d| {
        let now = Instant::now();
        if now >= d {
            Duration::ZERO
        } else {
            d - now
        }
    })
}

fn call_with_events(
    client: &Arc<RpcClient>,
    rx: &mpsc::Receiver<RpcEvent>,
    deadline: Option<Instant>,
    method: &str,
    params: Value,
    state: &mut PrintState,
) -> CallOutcome {
    let c = Arc::clone(client);
    let method_s = method.to_string();
    let (tx, done_rx) = mpsc::channel::<Result<Value, String>>();
    std::thread::spawn(move || {
        let res = c.call(&method_s, Some(params), None);
        let _ = tx.send(res);
    });
    loop {
        while let Ok(ev) = rx.try_recv() {
            state.handle_event(&ev);
        }
        if let Some(d) = deadline {
            if Instant::now() >= d {
                return CallOutcome::TimedOut;
            }
        }
        let wait = match remaining(deadline) {
            Some(r) => r.min(Duration::from_millis(10)),
            None => Duration::from_millis(10),
        };
        match done_rx.recv_timeout(wait) {
            Ok(res) => {
                while let Ok(ev) = rx.try_recv() {
                    state.handle_event(&ev);
                }
                return CallOutcome::Done(res);
            }
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                return CallOutcome::Done(Err("RPC client closed".to_string()))
            }
        }
    }
}

pub fn run_print(client: &Arc<RpcClient>, opts: &PrintOptions) -> i32 {
    let stdout: PrintWriter = opts.stdout.clone().unwrap_or_else(|| {
        Arc::new(|s: &str| {
            use std::io::Write;
            let mut out = std::io::stdout();
            let _ = out.write_all(s.as_bytes());
            let _ = out.flush();
        })
    });
    let stderr: PrintWriter = opts.stderr.clone().unwrap_or_else(|| {
        Arc::new(|s: &str| {
            use std::io::Write;
            let mut err = std::io::stderr();
            let _ = err.write_all(s.as_bytes());
            let _ = err.flush();
        })
    });
    let timeout_ms = opts.timeout_ms.unwrap_or(600_000).max(0);
    let deadline = if timeout_ms > 0 {
        Some(Instant::now() + Duration::from_millis(timeout_ms as u64))
    } else {
        None
    };
    let (tx, rx) = mpsc::channel::<RpcEvent>();
    client.set_event_sender(tx.clone());

    let mut state = PrintState {
        session_id: opts.session_id.clone(),
        root_id: opts.root_agent_id.clone(),
        wait_agents: opts.wait_agents,
        stdout,
        stderr,
        stdout_mid_line: false,
        agents: HashMap::new(),
        seen_event_agents: HashSet::new(),
        root_name: opts.root_agent_id.clone(),
        root_status: None,
        root_started: false,
        root_error: None,
        root_error_printed: false,
        turn_had_deltas: false,
        finished: false,
        timed_out: false,
    };

    let exit_code = run_print_inner(client, &rx, deadline, timeout_ms, opts, &mut state);
    state.ensure_newline();
    exit_code
}

fn run_print_inner(
    client: &Arc<RpcClient>,
    rx: &mpsc::Receiver<RpcEvent>,
    deadline: Option<Instant>,
    timeout_ms: i64,
    opts: &PrintOptions,
    state: &mut PrintState,
) -> i32 {
    // Fetch the initial snapshot (failures are ignored).
    let snap_outcome = call_with_events(
        client,
        rx,
        deadline,
        "session.attach",
        serde_json::json!({ "sessionId": opts.session_id }),
        state,
    );
    match snap_outcome {
        CallOutcome::TimedOut => {
            state.timed_out = true;
            state.write_stderr_line(&format!("[timeout] timed out after {}ms", timeout_ms));
            return 1;
        }
        CallOutcome::Done(Ok(v)) => {
            if let Ok(snap) = serde_json::from_value::<SessionSnapshot>(v) {
                state.apply_snapshot(&snap);
            }
        }
        CallOutcome::Done(Err(_)) => {}
    }

    let prompt_outcome = call_with_events(
        client,
        rx,
        deadline,
        "session.prompt",
        serde_json::json!({ "sessionId": opts.session_id, "text": opts.text }),
        state,
    );
    match prompt_outcome {
        CallOutcome::TimedOut => {
            state.timed_out = true;
            state.write_stderr_line(&format!("[timeout] timed out after {}ms", timeout_ms));
            return 1;
        }
        CallOutcome::Done(Err(e)) => {
            state.write_stderr_line(&format!("error: {}", e));
            return 1;
        }
        CallOutcome::Done(Ok(res)) => {
            if res.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                let msg = res
                    .get("error")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("prompt failed");
                state.write_stderr_line(&format!("error: {}", msg));
                return 1;
            }
        }
    }

    state.maybe_finish();

    while !state.timed_out {
        if state.condition_met() {
            state.finished = true;
            break;
        }
        state.maybe_finish();
        if state.finished {
            break;
        }
        let wait = match remaining(deadline) {
            Some(r) => {
                if r.is_zero() {
                    state.timed_out = true;
                    break;
                }
                r.min(Duration::from_millis(20))
            }
            None => Duration::from_millis(20),
        };
        match rx.recv_timeout(wait) {
            Ok(ev) => {
                state.handle_event(&ev);
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                std::thread::sleep(wait.min(Duration::from_millis(20)));
            }
        }
        if state.timed_out {
            break;
        }
    }

    if state.timed_out || !state.finished {
        state.write_stderr_line(&format!("[timeout] timed out after {}ms", timeout_ms));
        return 1;
    }

    match state.root_status.as_deref() {
        Some("error") => {
            if let Some(err) = state.root_error.clone() {
                if !err.is_empty() && !state.root_error_printed {
                    state.write_stderr_line(&format!("[error] {}", clip(&err, 400)));
                    state.root_error_printed = true;
                }
            }
            1
        }
        Some("cancelled") => {
            let name = state.root_name.clone();
            state.write_stderr_line(&format!("[cancelled] {} was cancelled", name));
            1
        }
        _ => 0,
    }
}
