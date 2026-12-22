//! INCEPTION runtime: agent graph, global slot scheduler, messaging rules,
//! autonomous agent loop, tools, and persistence. Mirrors src/runtime.ts at v0.1.20.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::config::{ensure_dirs, expand_home_path, get_paths, load_config, save_config, DEFAULT_MAX_STEPS};
use crate::library::Library;
use crate::llm::{
    build_user_content, image_mime_from_path, message_value, parse_tool_arguments, stream_chat, ChatOptions,
};
use crate::prompts::{compose_system_prompt, prompt_file_for_layer, ComposeSystemPromptArgs};
use crate::providers::{
    detect_models, get_cached_models, get_preset, list_providers, normalize_base_url, pick_auto_model,
    resolve_named_provider, resolve_provider_async, resolve_provider_detailed, set_cached_models,
    DetectModelsOptions, ProviderResolution,
};
use crate::rag::{
    format_recall_result, rag_search, record_compaction, RagIndexer, RagSearchOptions, RecordCompactionOptions,
};
use crate::store::{PersistedAgent, PersistedSession, Store, StoreOptions};
use crate::tools::{
    base_tool_defs, exec_custom_tool, exec_read, exec_shell, exec_web_search, exec_write, truncate_output,
    CustomToolContext,
};
use crate::tree::{find_layer1_ancestor, get_ancestors, get_descendants, is_descendant, tree_text};
use crate::types::{
    ActiveProviderInfo, AgentDef, AgentSnapshot, AgentStatus, ChatResult, InboxMessage, LlmContentPart, LlmMessage,
    LogEntry, LogType, MessageKind, ProviderConfig, RuntimeEvent, SessionDef, SessionSnapshot, SessionSummary,
    SlotsInfo, ToolCall, WireMessage,
};
use crate::util::{current_dir, now_ms, random_bytes, random_id, resolve_path};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

pub const IMAGE_TOKEN_COST: i64 = 1000;
pub const MESSAGE_TOKEN_OVERHEAD: i64 = 4;
pub const DEFAULT_CONTEXT_LIMIT: i64 = 128_000;
pub const DEFAULT_AUTOCOMPACT_THRESHOLD: f64 = 0.8;
pub const DEFAULT_COMPACT_KEEP: i64 = 8;
pub const MIN_COMPACT_MESSAGES: usize = 12;
pub const COMPACT_MARKER_PREFIX: &str = "[compacted history";
pub const COMPACT_MARKER_SUFFIX: &str = "— archived verbatim; use /recall <query>";

const CHARS_PER_TOKEN: usize = 4;
const SUMMARIZER_SYSTEM_PROMPT: &str = "You are compacting an agent's conversation history. Write a dense summary that preserves decisions, file paths, commands, errors, open tasks and the agent's current goal. Keep it under ~600 words.";

const MAX_MESSAGE_CHARS: usize = 16_000;
const MAX_TASK_CHARS: usize = 20_000;
const MAX_CONTEXT_CHARS: usize = 60_000;
const MAX_INBOX_PER_AGENT: usize = 100;
const MAX_QUEUE: usize = 500;
const RATE_LIMIT_PER_MIN: usize = 120;
const MAX_LOG_ENTRIES: usize = 1500;
const PERSIST_MIN_INTERVAL_MS: u64 = 15_000;
const PERSIST_MAX_WAIT_MS: u64 = 30_000;
const PERSIST_TERMINAL_LOG_ENTRIES: usize = 20;
const PERSIST_TERMINAL_MESSAGES: usize = 8;
const MAX_WIRE: usize = 300;
const MAX_IMAGES_PER_PROMPT: usize = 4;
const MAX_IMAGE_BYTES: u64 = 5 * 1024 * 1024;

const RESERVED_NAMES: [&str; 5] = ["to", "user", "system", "assistant", "tool"];
const RESERVED_TOOLS: [&str; 15] = [
    "spawn_agent",
    "list_agents",
    "send_message",
    "escalate_to_to",
    "wait_for_agents",
    "cancel_agent",
    "create_skill",
    "create_tool",
    "read_agent_md",
    "update_agent_md",
    "read",
    "write",
    "shell",
    "web_search",
    "recall",
];

// ---------------------------------------------------------------------------
// Runtime options & state
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct RuntimeOptions {
    pub persist: Option<bool>,
    pub home: Option<String>,
}

#[derive(Clone, Debug)]
struct PendingUser {
    text: String,
    images: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CancelReason {
    Cancel,
    Interrupt,
    Shutdown,
    Dismissed,
}

impl CancelReason {
    fn as_str(&self) -> &'static str {
        match self {
            CancelReason::Cancel => "cancel",
            CancelReason::Interrupt => "interrupt",
            CancelReason::Shutdown => "shutdown",
            CancelReason::Dismissed => "dismissed",
        }
    }
}

#[derive(Clone)]
struct AgentState {
    def: AgentDef,
    messages: Vec<LlmMessage>,
    log: Vec<LogEntry>,
    inbox: Vec<InboxMessage>,
    pending_user: Vec<PendingUser>,
    pending_input: i64,
    running: bool,
    abort: Option<Arc<AtomicBool>>,
    cancel_reason: Option<CancelReason>,
    initial_done: bool,
    sent_to_parent_this_run: bool,
    message_times: Vec<i64>,
}

impl AgentState {
    fn new(def: AgentDef, messages: Vec<LlmMessage>) -> Self {
        AgentState {
            def,
            messages,
            log: Vec::new(),
            inbox: Vec::new(),
            pending_user: Vec::new(),
            pending_input: 0,
            running: false,
            abort: None,
            cancel_reason: None,
            initial_done: false,
            sent_to_parent_this_run: false,
            message_times: Vec::new(),
        }
    }
}

#[derive(Clone)]
struct SessionState {
    def: SessionDef,
    agent_ids: Vec<String>,
    wire: Vec<WireMessage>,
}

impl SessionState {
    fn has_agent(&self, id: &str) -> bool {
        self.agent_ids.iter().any(|x| x == id)
    }
}

struct RuntimeState {
    sessions: HashMap<String, SessionState>,
    session_order: Vec<String>,
    agents: HashMap<String, AgentState>,
    queue: Vec<String>,
    running: HashSet<String>,
    agent_counter: i64,
    log_counter: i64,
    msg_counter: i64,
    shutting_down: bool,
    compacting: HashSet<String>,
    max_agents: usize,
}

type RuntimeListener = Arc<dyn Fn(RuntimeEvent) + Send + Sync>;

pub struct Inner {
    state: Mutex<RuntimeState>,
    config: Mutex<Value>,
    provider: Mutex<Option<ProviderConfig>>,
    library: Library,
    store: Store,
    rag: RagIndexer,
    listeners: Mutex<Vec<(u64, RuntimeListener)>>,
    next_listener_id: AtomicU64,
    persist_enabled: bool,
    max_steps: i64,
}

#[derive(Clone)]
pub struct InceptionRuntime {
    pub inner: Arc<Inner>,
}

// ---------------------------------------------------------------------------
// Free helpers
// ---------------------------------------------------------------------------

fn abort_error_message() -> String {
    "aborted".to_string()
}

fn is_dismiss_flag(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) => {
            let t = s.trim().to_lowercase();
            t == "true" || t == "1" || t == "yes" || t == "dismiss" || t == "dismissed"
        }
        _ => false,
    }
}

fn is_agent_status_str(v: &str) -> Option<AgentStatus> {
    match v {
        "idle" => Some(AgentStatus::Idle),
        "running" => Some(AgentStatus::Running),
        "queued" => Some(AgentStatus::Queued),
        "error" => Some(AgentStatus::Error),
        "cancelled" => Some(AgentStatus::Cancelled),
        _ => None,
    }
}

fn sanitize_content_parts(parts: &Value) -> Vec<LlmContentPart> {
    let mut out = Vec::new();
    if let Some(arr) = parts.as_array() {
        for p in arr {
            let obj = match p.as_object() {
                Some(o) => o,
                None => continue,
            };
            match obj.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(text) = obj.get("text").and_then(|t| t.as_str()) {
                        out.push(LlmContentPart::Text { text: text.to_string() });
                    }
                }
                Some("image_url") => {
                    if let Some(url) = obj.get("image_url").and_then(|i| i.get("url")).and_then(|u| u.as_str()) {
                        out.push(LlmContentPart::ImageUrl {
                            image_url: crate::types::ImageUrlPart { url: url.to_string(), detail: None },
                        });
                    }
                }
                _ => {}
            }
        }
    }
    out
}

fn base_name(path: &str) -> String {
    let s = path;
    match s.rfind(['/', '\\']) {
        Some(i) => {
            let rest = &s[i + 1..];
            if rest.is_empty() { s.to_string() } else { rest.to_string() }
        }
        None => s.to_string(),
    }
}

fn clamp_log_text(entry_type: LogType, text: &str) -> String {
    let limit: usize = match entry_type {
        LogType::Assistant => 12_000,
        LogType::ToolResult => 3_000,
        LogType::User => 4_000,
        LogType::MessageIn | LogType::MessageOut => 2_000,
        _ => 4_000,
    };
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= limit {
        return text.to_string();
    }
    let head: String = chars[..limit].iter().collect();
    format!("{}\n…[truncated {} chars]", head, chars.len() - limit)
}

fn summarize_args(raw: &str, max: i64) -> String {
    let s = crate::util::js_trim(raw);
    if s.is_empty() {
        return String::new();
    }
    crate::format::one_line(&s, max, "…")
}

fn env_positive_int(name: &str) -> Option<i64> {
    let raw = std::env::var(name).ok()?;
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    let n: f64 = t.parse().ok()?;
    if !n.is_finite() || n <= 0.0 {
        return None;
    }
    Some(n.floor() as i64)
}

fn match_context_limit(candidate: &str) -> Option<i64> {
    let l = candidate.to_lowercase();
    let table: &[(&str, i64)] = &[
        ("gemini-1.5-pro", 2_000_000),
        ("gemini", 1_000_000),
        ("claude", 200_000),
        ("gpt-5", 128_000),
        ("gpt-4.1", 128_000),
        ("gpt-4o", 128_000),
        ("gpt-4-turbo", 128_000),
        ("gpt-4-", 8_192),
        ("gpt-3.5", 16_385),
        ("deepseek", 65_536),
        ("qwen3", 128_000),
        ("qwen", 32_768),
        ("llama-3", 128_000),
        ("llama", 32_768),
        ("mistral-large", 128_000),
        ("mistral", 32_768),
        ("mixtral", 32_768),
        ("grok", 131_072),
        ("kimi", 128_000),
        ("moonshot", 128_000),
        ("glm", 128_000),
        ("command-r", 128_000),
    ];
    // o1/o3/o4 followed by '-' or end
    for prefix in ["o1", "o3", "o4"] {
        if l == prefix || l.starts_with(&format!("{}-", prefix)) {
            return Some(128_000);
        }
    }
    for (prefix, limit) in table {
        if l.starts_with(prefix) {
            return Some(*limit);
        }
    }
    None
}

/// Context window (in tokens) for a provider/model.
pub fn context_limit_for(
    provider_or_model: Option<&str>,
    model: Option<&str>,
    config: Option<&Value>,
) -> i64 {
    if let Some(from_env) = env_positive_int("INCEPTION_CONTEXT_LIMIT") {
        return from_env;
    }
    let cfg_owned;
    let cfg: Option<&Value> = match config {
        Some(c) => Some(c),
        None => {
            cfg_owned = load_config();
            Some(&cfg_owned)
        }
    };
    if let Some(cfg) = cfg {
        if let Some(lim) = cfg.get("contextLimit").and_then(|v| v.as_f64()) {
            if lim.is_finite() && lim > 0.0 {
                return lim.floor() as i64;
            }
        }
    }
    let args: Vec<String> = [provider_or_model, model]
        .iter()
        .filter_map(|x| x.map(|s| s.trim().to_string()))
        .filter(|s| !s.is_empty())
        .collect();
    for raw in &args {
        if let Some(limit) = match_context_limit(raw) {
            return limit;
        }
    }
    for raw in &args {
        let p = raw.to_lowercase();
        if p.contains("anthropic") || p.contains("claude") {
            return 200_000;
        }
        if p.contains("gemini") || p.contains("google") {
            return 1_000_000;
        }
        if p.contains("deepseek") {
            return 65_536;
        }
        if p.contains("qwen") || p.contains("dashscope") {
            return 32_768;
        }
    }
    DEFAULT_CONTEXT_LIMIT
}

/// Auto-compaction threshold in (0,1]. `INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD=0|off` disables it.
pub fn auto_compact_threshold() -> f64 {
    if let Ok(raw) = std::env::var("INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD") {
        let s = raw.trim().to_lowercase();
        if !s.is_empty() {
            if s == "off" || s == "false" || s == "no" || s == "disabled" || s == "none" {
                return 0.0;
            }
            if let Ok(n) = s.parse::<f64>() {
                if n.is_finite() {
                    if n <= 0.0 {
                        return 0.0;
                    }
                    return if n >= 1.0 { 1.0 } else { n };
                }
            }
        }
    }
    DEFAULT_AUTOCOMPACT_THRESHOLD
}

/// How many trailing messages compaction keeps verbatim.
pub fn compact_keep_count() -> i64 {
    if let Some(n) = env_positive_int("INCEPTION_CONTEXT_COMPACT_KEEP") {
        return n.max(2);
    }
    DEFAULT_COMPACT_KEEP
}

fn text_tokens(text: &str) -> i64 {
    if text.is_empty() {
        return 0;
    }
    let n = text.chars().count();
    ((n + CHARS_PER_TOKEN - 1) / CHARS_PER_TOKEN) as i64
}

/// Cheap heuristic token estimate of a message list.
pub fn estimate_tokens(messages: &[LlmMessage], extra_text: Option<&str>) -> i64 {
    let mut total: i64 = 0;
    for m in messages {
        total += MESSAGE_TOKEN_OVERHEAD;
        match m {
            LlmMessage::User { content } => match content {
                Value::String(s) => total += text_tokens(s),
                Value::Array(parts) => {
                    for part in parts {
                        if let Some(obj) = part.as_object() {
                            if obj.get("type").and_then(|t| t.as_str()) == Some("text") {
                                let text = obj.get("text").and_then(|t| t.as_str()).unwrap_or("");
                                total += text_tokens(text);
                            } else if obj.get("type").and_then(|t| t.as_str()) == Some("image_url")
                                || obj.contains_key("image_url")
                            {
                                total += IMAGE_TOKEN_COST;
                            }
                        }
                    }
                }
                other => total += text_tokens(&other.to_string()),
            },
            LlmMessage::Assistant { content, tool_calls } => {
                if let Some(s) = content.as_str() {
                    total += text_tokens(s);
                }
                if let Some(calls) = tool_calls {
                    if !calls.is_empty() {
                        if let Ok(json) = serde_json::to_string(calls) {
                            total += text_tokens(&json);
                        }
                    }
                }
            }
            LlmMessage::Tool { content, .. } => {
                total += text_tokens(content);
            }
            LlmMessage::System { content } => {
                total += text_tokens(content);
            }
        }
    }
    if let Some(extra) = extra_text {
        if !extra.is_empty() {
            total += text_tokens(extra);
        }
    }
    total
}

fn serialize_message_for_summary(m: &LlmMessage) -> String {
    match m {
        LlmMessage::User { content } => match content {
            Value::String(s) => format!("user:\n{}", s),
            Value::Array(parts) => {
                let mut bits: Vec<String> = Vec::new();
                let mut images = 0;
                for part in parts {
                    let obj = match part.as_object() {
                        Some(o) => o,
                        None => continue,
                    };
                    match obj.get("type").and_then(|t| t.as_str()) {
                        Some("text") => bits.push(obj.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string()),
                        Some("image_url") => images += 1,
                        _ => {}
                    }
                }
                let mut out = format!("user:\n{}", bits.join("\n"));
                if images > 0 {
                    out.push_str(&format!(
                        "\n[{} image{} attached]",
                        images,
                        if images == 1 { "" } else { "s" }
                    ));
                }
                out
            }
            other => {
                let s = match other {
                    Value::Null => String::new(),
                    Value::String(s) => s.clone(),
                    o => o.to_string(),
                };
                format!("user:\n{}", s)
            }
        },
        LlmMessage::Assistant { content, tool_calls } => {
            let text = content.as_str().unwrap_or("");
            let calls: &[ToolCall] = tool_calls.as_deref().unwrap_or(&[]);
            let mut lines: Vec<String> = Vec::new();
            if !text.trim().is_empty() {
                lines.push(text.to_string());
            }
            for call in calls {
                lines.push(format!("[tool_call {}] {}", call.function.name, call.function.arguments));
            }
            format!("assistant:\n{}", lines.join("\n"))
        }
        LlmMessage::Tool { tool_call_id, name, content } => {
            let name_part = match name {
                Some(n) if !n.is_empty() => format!(" {}", n),
                _ => String::new(),
            };
            format!("tool{} ({}):\n{}", name_part, tool_call_id, content)
        }
        LlmMessage::System { content } => format!("system:\n{}", content),
    }
}

fn compute_tail_start(messages: &[LlmMessage], keep: i64) -> usize {
    let n = messages.len();
    let keep_n = keep.max(1) as usize;
    let mut start = if n > keep_n { n - keep_n } else { 0 };
    let mut guard = 0usize;
    while start > 0 && guard < n + 4 {
        guard += 1;
        if messages[start].role() == "tool" {
            start -= 1;
            continue;
        }
        if let LlmMessage::Assistant { tool_calls: Some(calls), .. } = &messages[start] {
            if !calls.is_empty() {
                start -= 1;
                continue;
            }
        }
        break;
    }
    start
}

fn js_pct(tokens: i64, limit: i64) -> f64 {
    if limit <= 0 {
        return 0.0;
    }
    let v = (tokens as f64 / limit as f64) * 1000.0;
    crate::util::js_round(v) / 10.0
}

/// Parse a numeric/string JSON value the way JS `Number(raw)` would.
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

fn json_string_or_default(v: Option<&Value>, default: &str) -> String {
    match v {
        None | Some(Value::Null) => default.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn json_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

impl Default for InceptionRuntime {
    fn default() -> Self {
        Self::new()
    }
}

// ---------------------------------------------------------------------------
// Inner implementation: construction, events, snapshots
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct CompactResult {
    ok: bool,
    before: i64,
    after: i64,
    messages_before: usize,
    messages_after: usize,
    error: Option<String>,
}

impl Inner {
    fn new(opts: &RuntimeOptions) -> Arc<Inner> {
        if let Some(home) = &opts.home {
            std::env::set_var("INCEPTION_HOME", home);
        }
        ensure_dirs();
        let config = load_config();
        let max_agents = config
            .get("maxAgents")
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite())
            .map(|v| v.floor().max(0.0) as usize)
            .unwrap_or(20);
        let raw_max_steps = config
            .get("maxSteps")
            .and_then(|v| v.as_f64())
            .unwrap_or(DEFAULT_MAX_STEPS as f64);
        let max_steps = if raw_max_steps.is_finite() && raw_max_steps > 0.0 {
            (raw_max_steps.floor() as i64).max(5)
        } else {
            0
        };
        let persist_enabled = opts.persist.unwrap_or(true);
        let library = Library::new(None);
        let _ = library.ensure_default_prompts();
        let store = Store::new(StoreOptions {
            persist: Some(persist_enabled),
            min_write_interval_ms: Some(PERSIST_MIN_INTERVAL_MS),
            max_wait_ms: Some(PERSIST_MAX_WAIT_MS),
            ..Default::default()
        });
        let rag = RagIndexer::new(None);
        let inner = Arc::new(Inner {
            state: Mutex::new(RuntimeState {
                sessions: HashMap::new(),
                session_order: Vec::new(),
                agents: HashMap::new(),
                queue: Vec::new(),
                running: HashSet::new(),
                agent_counter: 0,
                log_counter: 0,
                msg_counter: 0,
                shutting_down: false,
                compacting: HashSet::new(),
                max_agents,
            }),
            config: Mutex::new(config),
            provider: Mutex::new(None),
            library,
            store,
            rag,
            listeners: Mutex::new(Vec::new()),
            next_listener_id: AtomicU64::new(1),
            persist_enabled,
            max_steps,
        });
        inner.load_persisted();
        inner
    }

    // -- events -------------------------------------------------------------

    fn emit(&self, ev: RuntimeEvent) {
        let listeners: Vec<RuntimeListener> = self
            .listeners
            .lock()
            .unwrap()
            .iter()
            .map(|(_, cb)| Arc::clone(cb))
            .collect();
        for cb in listeners {
            cb(ev.clone());
        }
    }

    fn emit_update(&self, state: &RuntimeState, agent_id: &str) {
        if let Some(agent) = state.agents.get(agent_id) {
            let snap = self.snapshot_agent(state, agent, None);
            let sid = agent.def.session_id.clone();
            self.emit(RuntimeEvent::new(
                "agent.update",
                Some(sid),
                json!({ "agent": snap }),
            ));
        }
    }

    fn emit_slots(&self) {
        self.emit(RuntimeEvent::new("slots", None, json!(self.get_slots())));
    }

    /// Emit the global slots event using an already-locked state snapshot.
    /// Never call `emit_slots` while holding `self.state`: it re-locks the
    /// (non-reentrant) mutex and deadlocks the daemon.
    fn emit_slots_from(&self, state: &RuntimeState) {
        self.emit(RuntimeEvent::new(
            "slots",
            None,
            json!(slots_from_state(state)),
        ));
    }

    fn emit_slots_for(&self, session_id: &str) {
        self.emit(RuntimeEvent::new(
            "slots",
            Some(session_id.to_string()),
            json!(self.get_slots()),
        ));
    }

    fn snapshot_agent(&self, _state: &RuntimeState, agent: &AgentState, precomputed_limit: Option<i64>) -> AgentSnapshot {
        let limit = precomputed_limit.unwrap_or_else(|| self.context_limit_for_agent());
        let tokens = estimate_tokens(&agent.messages, None);
        AgentSnapshot {
            def: agent.def.clone(),
            inbox_count: agent.inbox.len(),
            context_tokens: Some(tokens),
            context_limit: Some(limit),
            context_percent: Some(js_pct(tokens, limit)),
        }
    }

    fn log_agent(self: &Arc<Self>, state: &mut RuntimeState, agent_id: &str, mut entry: LogEntry) -> Option<LogEntry> {
        let (session_id, agent_name) = match state.agents.get(agent_id) {
            Some(a) => (a.def.session_id.clone(), a.def.name.clone()),
            None => return None,
        };
        state.log_counter += 1;
        entry.id = format!("L{}", state.log_counter);
        entry.ts = now_ms();
        entry.text = clamp_log_text(entry.entry_type, &entry.text);
        let full = entry;
        if let Some(agent) = state.agents.get_mut(agent_id) {
            agent.log.push(full.clone());
            if agent.log.len() > MAX_LOG_ENTRIES {
                let excess = agent.log.len() - MAX_LOG_ENTRIES;
                agent.log.drain(0..excess);
            }
        }
        self.emit(RuntimeEvent::new(
            "agent.log",
            Some(session_id.clone()),
            json!({ "agentId": agent_id, "entry": full }),
        ));
        let _ = self.rag.push_log(&session_id, agent_id, &agent_name, &full);
        self.persist(&session_id);
        Some(full)
    }

    fn touch_session(&self, state: &mut RuntimeState, session_id: &str) {
        if let Some(s) = state.sessions.get_mut(session_id) {
            s.def.updated_at = now_ms();
        }
    }

    fn emit_session_update(&self, state: &RuntimeState, session_id: &str) {
        if let Some(s) = state.sessions.get(session_id) {
            let def = s.def.clone();
            self.emit(RuntimeEvent::new(
                "session.update",
                Some(session_id.to_string()),
                json!({ "session": def }),
            ));
        }
    }

    // -- context accounting ---------------------------------------------------

    fn context_limit_for_agent(&self) -> i64 {
        let provider_model = {
            let p = self.provider.lock().unwrap();
            p.as_ref().map(|p| (p.provider.clone(), p.model.clone()))
        };
        let mut model = provider_model.as_ref().map(|(_, m)| m.clone()).unwrap_or_default();
        let mut prov = provider_model
            .as_ref()
            .and_then(|(p, _)| p.clone())
            .unwrap_or_default();
        if model.is_empty() {
            let cfg = self.config.lock().unwrap().clone();
            match resolve_provider_detailed(Some(&cfg), false) {
                Ok(d) => {
                    model = if d.model.is_empty() {
                        cfg.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string()
                    } else {
                        d.model.clone()
                    };
                    prov = if d.name.is_empty() {
                        cfg.get("provider").and_then(|v| v.as_str()).unwrap_or("").to_string()
                    } else {
                        d.name.clone()
                    };
                }
                Err(_) => {
                    model = String::new();
                    prov = String::new();
                }
            }
        }
        let cfg = self.config.lock().unwrap().clone();
        context_limit_for(
            if prov.is_empty() { None } else { Some(prov.as_str()) },
            if model.is_empty() { None } else { Some(model.as_str()) },
            Some(&cfg),
        )
    }

    fn resolve_context_agent(&self, state: &RuntimeState, session_id: &str, agent_ref: Option<&str>) -> Option<String> {
        let session = state.sessions.get(session_id)?;
        let r = agent_ref.map(|s| s.trim()).unwrap_or("");
        if r.is_empty() {
            let root = session.def.root_agent_id.clone();
            if state.agents.contains_key(&root) {
                Some(root)
            } else {
                None
            }
        } else {
            self.resolve_agent(state, r, Some(session_id))
        }
    }

    fn context_info_impl(&self, session_id: &str, agent_ref: Option<&str>) -> Result<Value, String> {
        let state = self.state.lock().unwrap();
        if !state.sessions.contains_key(session_id) {
            return Err("Session not found".to_string());
        }
        let aid = self
            .resolve_context_agent(&state, session_id, agent_ref)
            .ok_or_else(|| format!("Agent not found: {}", agent_ref.unwrap_or("")))?;
        let agent = state.agents.get(&aid).unwrap();
        let limit = self.context_limit_for_agent();
        let tokens = estimate_tokens(&agent.messages, None);
        Ok(json!({
            "agent": agent.def.name,
            "agentId": agent.def.id,
            "tokens": tokens,
            "limit": limit,
            "percent": js_pct(tokens, limit),
            "messages": agent.messages.len(),
            "threshold": auto_compact_threshold(),
        }))
    }

    fn compact_agent_impl(self: &Arc<Self>, session_id: &str, agent_ref: Option<&str>) -> Value {
        let agent_id = {
            let state = self.state.lock().unwrap();
            if !state.sessions.contains_key(session_id) {
                return json!({
                    "ok": false, "agent": "", "agentId": "", "before": 0, "after": 0,
                    "messagesBefore": 0, "messagesAfter": 0, "error": "Session not found"
                });
            }
            match self.resolve_context_agent(&state, session_id, agent_ref) {
                Some(id) => id,
                None => {
                    return json!({
                        "ok": false, "agent": "", "agentId": "", "before": 0, "after": 0,
                        "messagesBefore": 0, "messagesAfter": 0,
                        "error": format!("Agent not found: {}", agent_ref.unwrap_or(""))
                    });
                }
            }
        };
        let res = self.compact(&agent_id);
        let (name, aid) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(&agent_id) {
                Some(a) => (a.def.name.clone(), a.def.id.clone()),
                None => (String::new(), agent_id.clone()),
            }
        };
        let mut out = Map::new();
        out.insert("ok".into(), Value::Bool(res.ok));
        out.insert("agent".into(), Value::String(name));
        out.insert("agentId".into(), Value::String(aid));
        out.insert("before".into(), json!(res.before));
        out.insert("after".into(), json!(res.after));
        out.insert("messagesBefore".into(), json!(res.messages_before));
        out.insert("messagesAfter".into(), json!(res.messages_after));
        if let Some(e) = res.error {
            if !e.is_empty() {
                out.insert("error".into(), Value::String(e));
            }
        }
        Value::Object(out)
    }

    fn chat_headers(&self, provider: &ProviderConfig, session_id: &str) -> BTreeMap<String, String> {
        let mut headers: BTreeMap<String, String> = provider.headers.clone().unwrap_or_default();
        if let Some(prov_name) = &provider.provider {
            if let Some(preset) = get_preset(prov_name) {
                if let Some(session_header) = preset.session_header {
                    let lower = session_header.to_lowercase();
                    if !headers.keys().any(|k| k.to_lowercase() == lower) {
                        headers.insert(session_header.to_string(), session_id.to_string());
                    }
                }
            }
        }
        headers
    }

    fn summarize_prefix(self: &Arc<Self>, agent_id: &str, prefix: &[LlmMessage], session_id: &str) -> Result<String, String> {
        let provider = self.get_provider()?;
        let body = prefix
            .iter()
            .map(serialize_message_for_summary)
            .collect::<Vec<_>>()
            .join("\n\n");
        let user_text = format!(
            "Summarise the following {} messages from an agent's conversation history. Preserve decisions, file paths, commands, errors, open tasks and the agent's current goal.\n\n{}",
            prefix.len(),
            body
        );
        let messages = vec![
            json!({"role": "system", "content": SUMMARIZER_SYSTEM_PROMPT}),
            json!({"role": "user", "content": user_text}),
        ];
        let signal = {
            let state = self.state.lock().unwrap();
            state.agents.get(agent_id).and_then(|a| a.abort.clone())
        };
        let max_tokens = provider
            .max_tokens
            .or_else(|| self.config.lock().unwrap().get("maxTokens").and_then(|v| v.as_i64()));
        let headers = self.chat_headers(&provider, session_id);
        let mut opts = ChatOptions::new(&provider.base_url, &provider.api_key, &provider.model, messages);
        opts.tools = Vec::new();
        opts.signal = signal;
        opts.max_tokens = max_tokens;
        opts.headers = headers;
        match stream_chat(&mut opts) {
            Ok(res) => {
                let text = res.content.trim().to_string();
                if text.is_empty() {
                    Err("summariser returned no content".to_string())
                } else {
                    Ok(text)
                }
            }
            Err(e) => Err(e.message),
        }
    }

    fn mechanical_summary(&self, prefix: &[LlmMessage], budget_override: Option<usize>) -> String {
        let note = format!(
            "(mechanical truncation — summariser unavailable; {} earlier messages dropped)",
            prefix.len()
        );
        let prefix_tokens = estimate_tokens(prefix, None);
        let note_len = note.chars().count();
        let mut char_budget: i64 = match budget_override {
            Some(b) => b as i64,
            None => ((prefix_tokens as f64 / 2.0) * CHARS_PER_TOKEN as f64).floor() as i64 - note_len as i64,
        };
        let mut kept: Vec<String> = Vec::new();
        if char_budget > 0 {
            let lines: Vec<String> = prefix
                .iter()
                .map(|m| crate::format::one_line(&serialize_message_for_summary(m), 240, "…"))
                .collect();
            for line in lines.iter().rev() {
                if char_budget <= 0 {
                    break;
                }
                let line_len = line.chars().count();
                if line.is_empty() || line_len as i64 > char_budget {
                    break;
                }
                kept.insert(0, line.clone());
                char_budget -= line_len as i64 + 1;
            }
        }
        if kept.is_empty() {
            note
        } else {
            format!("{}\n{}", note, kept.join("\n"))
        }
    }

    fn compact(self: &Arc<Self>, agent_id: &str) -> CompactResult {
        let (session_id, agent_name, messages_before, before) = {
            let state = self.state.lock().unwrap();
            let a = match state.agents.get(agent_id) {
                Some(a) => a,
                None => {
                    return CompactResult {
                        ok: true,
                        before: 0,
                        after: 0,
                        messages_before: 0,
                        messages_after: 0,
                        error: None,
                    };
                }
            };
            (
                a.def.session_id.clone(),
                a.def.name.clone(),
                a.messages.len(),
                estimate_tokens(&a.messages, None),
            )
        };
        let _limit = self.context_limit_for_agent();
        let noop = CompactResult {
            ok: true,
            before,
            after: before,
            messages_before,
            messages_after: messages_before,
            error: None,
        };
        {
            let state = self.state.lock().unwrap();
            if state.compacting.contains(agent_id) {
                return noop.clone();
            }
            if messages_before < MIN_COMPACT_MESSAGES {
                return noop.clone();
            }
        }
        let tail_start = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => compute_tail_start(&a.messages, compact_keep_count()),
                None => return noop,
            }
        };
        if tail_start == 0 {
            return noop.clone();
        }
        let all_messages = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => a.messages.clone(),
                None => return noop,
            }
        };
        let _ = record_compaction(&RecordCompactionOptions {
            session_id: &session_id,
            agent_id,
            agent_name: &agent_name,
            messages: &all_messages,
            tail_start: tail_start as i64,
            chunk_chars: None,
            at: None,
        });
        let prefix: Vec<LlmMessage> = all_messages[..tail_start].to_vec();
        if prefix.is_empty() {
            return noop.clone();
        }
        {
            let mut state = self.state.lock().unwrap();
            state.compacting.insert(agent_id.to_string());
        }
        let result = (|| -> CompactResult {
            let mut used_fallback = false;
            let mut summary = match self.summarize_prefix(agent_id, &prefix, &session_id) {
                Ok(s) => s,
                Err(reason) => {
                    used_fallback = true;
                    let entry = LogEntry {
                        entry_type: LogType::Info,
                        text: format!(
                            "Context compaction warning: summariser failed ({}); falling back to mechanical truncation.",
                            reason
                        ),
                        ..Default::default()
                    };
                    let mut state = self.state.lock().unwrap();
                    self.log_agent(&mut state, agent_id, entry);
                    String::new()
                }
            };
            if !used_fallback && summary.trim().is_empty() {
                used_fallback = true;
                let entry = LogEntry {
                    entry_type: LogType::Info,
                    text: "Context compaction warning: summariser returned an empty summary; falling back to mechanical truncation.".to_string(),
                    ..Default::default()
                };
                {
                    let mut state = self.state.lock().unwrap();
                    self.log_agent(&mut state, agent_id, entry);
                }
            }
            if used_fallback {
                summary = self.mechanical_summary(&prefix, None);
            }
            let tail: Vec<LlmMessage> = {
                let state = self.state.lock().unwrap();
                match state.agents.get(agent_id) {
                    Some(a) if a.messages.len() >= tail_start => a.messages[tail_start..].to_vec(),
                    _ => return noop,
                }
            };
            let build = |text: &str| -> Vec<LlmMessage> {
                let mut next = Vec::with_capacity(tail.len() + 1);
                next.push(LlmMessage::user_text(format!(
                    "[compacted history — {} earlier messages summarised] {}\n{}",
                    tail_start,
                    COMPACT_MARKER_SUFFIX,
                    text.trim()
                )));
                next.extend(tail.iter().cloned());
                next
            };
            let mut next_messages = build(&summary);
            let mut after = estimate_tokens(&next_messages, None);
            if used_fallback && after >= before {
                next_messages = build(&self.mechanical_summary(&prefix, Some(0)));
                after = estimate_tokens(&next_messages, None);
                if after >= before {
                    return noop.clone();
                }
            }
            let messages_after = next_messages.len();
            let pct_before = js_pct(before, _limit);
            let pct_after = js_pct(after, _limit);
            {
                let mut state = self.state.lock().unwrap();
                if let Some(a) = state.agents.get_mut(agent_id) {
                    a.messages = next_messages;
                    a.def.updated_at = now_ms();
                }
                let entry = LogEntry {
                    entry_type: LogType::Info,
                    text: format!(
                        "Compacted context: {} messages → summary ({}% → {}%)",
                        messages_before, pct_before, pct_after
                    ),
                    ..Default::default()
                };
                self.log_agent(&mut state, agent_id, entry);
                self.emit_update(&state, agent_id);
            }
            self.persist(&session_id);
            CompactResult {
                ok: true,
                before,
                after,
                messages_before,
                messages_after,
                error: None,
            }
        })();
        {
            let mut state = self.state.lock().unwrap();
            state.compacting.remove(agent_id);
        }
        result
    }

    fn maybe_auto_compact(self: &Arc<Self>, agent_id: &str) -> bool {
        let threshold = auto_compact_threshold();
        if threshold <= 0.0 {
            return false;
        }
        let (len, tokens, limit) = {
            let state = self.state.lock().unwrap();
            let a = match state.agents.get(agent_id) {
                Some(a) => a,
                None => return false,
            };
            (a.messages.len(), estimate_tokens(&a.messages, None), self.context_limit_for_agent())
        };
        if len < MIN_COMPACT_MESSAGES || limit <= 0 {
            return false;
        }
        if (tokens as f64) / (limit as f64) < threshold {
            return false;
        }
        let res = self.compact(agent_id);
        res.ok && res.messages_after < res.messages_before
    }
}


impl Inner {
    // -- persistence --------------------------------------------------------

    fn sanitize_messages(&self, messages: &[LlmMessage]) -> Vec<LlmMessage> {
        let mut cleaned: Vec<LlmMessage> = Vec::new();
        for m in messages {
            match m {
                LlmMessage::User { content } => match content {
                    Value::String(s) => cleaned.push(LlmMessage::user_text(s.clone())),
                    Value::Array(_) => {
                        let parts = sanitize_content_parts(content);
                        if !parts.is_empty() {
                            let vals: Vec<Value> = parts
                                .iter()
                                .map(|p| serde_json::to_value(p).unwrap_or(Value::Null))
                                .collect();
                            cleaned.push(LlmMessage::User { content: Value::Array(vals) });
                        }
                    }
                    _ => {}
                },
                LlmMessage::Assistant { content, tool_calls } => {
                    let content_val = if content.is_string() { content.clone() } else { Value::Null };
                    let calls = match tool_calls {
                        Some(c) if !c.is_empty() => Some(c.clone()),
                        _ => None,
                    };
                    cleaned.push(LlmMessage::Assistant { content: content_val, tool_calls: calls });
                }
                LlmMessage::Tool { tool_call_id, name, content } => {
                    let id = match tool_call_id.as_str() {
                        _ => tool_call_id.clone(),
                    };
                    let text = if content.is_empty() { String::new() } else { content.clone() };
                    cleaned.push(LlmMessage::Tool { tool_call_id: id, name: name.clone(), content: text });
                }
                LlmMessage::System { .. } => {}
            }
        }
        let mut last_assistant_idx: Option<usize> = None;
        for i in (0..cleaned.len()).rev() {
            match &cleaned[i] {
                LlmMessage::Assistant { tool_calls: Some(calls), .. } if !calls.is_empty() => {
                    last_assistant_idx = Some(i);
                    break;
                }
                LlmMessage::Tool { .. } => {
                    last_assistant_idx = None;
                    break;
                }
                _ => {}
            }
        }
        if let Some(idx) = last_assistant_idx {
            let calls: Vec<ToolCall> = match &cleaned[idx] {
                LlmMessage::Assistant { tool_calls: Some(c), .. } => c.clone(),
                _ => Vec::new(),
            };
            let mut answered: HashSet<String> = HashSet::new();
            for m in cleaned.iter().skip(idx + 1) {
                match m {
                    LlmMessage::Tool { tool_call_id, .. } => {
                        answered.insert(tool_call_id.clone());
                    }
                    _ => break,
                }
            }
            for call in calls {
                if !answered.contains(&call.id) {
                    cleaned.push(LlmMessage::Tool {
                        tool_call_id: call.id.clone(),
                        name: Some(call.function.name.clone()),
                        content: "[interrupted: daemon restarted before this tool returned]".to_string(),
                    });
                }
            }
        }
        cleaned
    }

    fn load_persisted(&self) {
        let persisted = match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| self.store.load_all())) {
            Ok(p) => p,
            Err(_) => return,
        };
        let mut state = self.state.lock().unwrap();
        let anon_re: &Lazy<Regex> = &ANON_ID_RE;
        for ps in persisted {
            if ps.session.id.is_empty() {
                continue;
            }
            let now = now_ms();
            let session_def = SessionDef {
                id: ps.session.id.clone(),
                title: if ps.session.title.is_empty() {
                    "Restored session".to_string()
                } else {
                    ps.session.title.clone()
                },
                cwd: if ps.session.cwd.is_empty() {
                    current_dir().to_string_lossy().to_string()
                } else {
                    ps.session.cwd.clone()
                },
                created_at: if ps.session.created_at == 0 { now } else { ps.session.created_at },
                updated_at: if ps.session.updated_at == 0 { now } else { ps.session.updated_at },
                root_agent_id: ps.session.root_agent_id.clone(),
            };
            let mut agent_ids: Vec<String> = Vec::new();
            let mut wire = ps.wire.clone();
            if wire.len() > MAX_WIRE {
                let excess = wire.len() - MAX_WIRE;
                wire.drain(0..excess);
            }
            for pa in &ps.agents {
                let def = &pa.def;
                if def.id.is_empty() || def.session_id != session_def.id {
                    continue;
                }
                if let Some(caps) = anon_re.captures(&def.id) {
                    if let Ok(n) = caps[1].parse::<i64>() {
                        state.agent_counter = state.agent_counter.max(n);
                    }
                }
                let mut restored = def.clone();
                if restored.name.is_empty() {
                    restored.name = "agent".to_string();
                }
                if restored.cwd.is_empty() {
                    restored.cwd = session_def.cwd.clone();
                }
                restored.context = restored.context.clone();
                if matches!(restored.status, AgentStatus::Running | AgentStatus::Queued) {
                    restored.status = AgentStatus::Idle;
                }
                if restored.created_at == 0 {
                    restored.created_at = now;
                }
                if restored.updated_at == 0 {
                    restored.updated_at = now;
                }
                let mut st = AgentState::new(restored.clone(), self.sanitize_messages(&pa.messages));
                let mut log = pa.log.clone();
                if log.len() > MAX_LOG_ENTRIES {
                    let excess = log.len() - MAX_LOG_ENTRIES;
                    log.drain(0..excess);
                }
                st.log = log;
                let mut inbox = pa.inbox.clone();
                if inbox.len() > MAX_INBOX_PER_AGENT {
                    let excess = inbox.len() - MAX_INBOX_PER_AGENT;
                    inbox.drain(0..excess);
                }
                st.inbox = inbox;
                st.initial_done = pa.initial_done.unwrap_or(restored.result.is_some());
                state.agents.insert(restored.id.clone(), st);
                agent_ids.push(restored.id.clone());
            }
            if !agent_ids.iter().any(|id| *id == session_def.root_agent_id) {
                continue;
            }
            let sid = session_def.id.clone();
            if !state.sessions.contains_key(&sid) {
                state.session_order.push(sid.clone());
            }
            state.sessions.insert(
                sid,
                SessionState {
                    def: session_def,
                    agent_ids,
                    wire,
                },
            );
        }
    }

    fn serialize_session(&self, session_id: &str) -> Option<PersistedSession> {
        let state = self.state.lock().unwrap();
        let session = state.sessions.get(session_id)?;
        let root_id = session.def.root_agent_id.clone();
        let mut agents: Vec<PersistedAgent> = Vec::new();
        for id in &session.agent_ids {
            let a = match state.agents.get(id) {
                Some(a) => a,
                None => continue,
            };
            if a.def.session_id != session_id {
                continue;
            }
            let mut messages = a.messages.clone();
            let mut log = a.log.clone();
            if a.def.id != root_id && a.def.status == AgentStatus::Cancelled {
                if log.len() > PERSIST_TERMINAL_LOG_ENTRIES {
                    let excess = log.len() - PERSIST_TERMINAL_LOG_ENTRIES;
                    log.drain(0..excess);
                }
                if messages.len() > PERSIST_TERMINAL_MESSAGES {
                    let start = compute_tail_start(&messages, PERSIST_TERMINAL_MESSAGES as i64);
                    if start > 0 {
                        messages = messages[start..].to_vec();
                    }
                }
            }
            agents.push(PersistedAgent {
                def: a.def.clone(),
                messages,
                log,
                inbox: a.inbox.clone(),
                initial_done: Some(a.initial_done),
            });
        }
        Some(PersistedSession {
            version: 1,
            session: session.def.clone(),
            agents,
            wire: session.wire.clone(),
        })
    }

    fn persist(self: &Arc<Self>, session_id: &str) {
        if !self.persist_enabled {
            return;
        }
        let inner = Arc::clone(self);
        let sid = session_id.to_string();
        self.store
            .schedule_session(session_id, move || inner.serialize_session(&sid));
    }

    fn persist_now(self: &Arc<Self>, session_id: &str) {
        if !self.persist_enabled {
            return;
        }
        if let Some(data) = self.serialize_session(session_id) {
            self.store.save_session_now(data);
        }
    }

    fn flush_impl(self: &Arc<Self>) {
        let _ = self.rag.flush();
        let sids: Vec<String> = {
            let state = self.state.lock().unwrap();
            state.sessions.keys().cloned().collect()
        };
        for sid in sids {
            self.persist_now(&sid);
        }
        self.store.flush();
    }

    fn rag_search_impl(&self, session_id: &str, query: &str, opts: &RagSearchOptions) -> Value {
        let res = rag_search(session_id, query, opts);
        let text = format_recall_result(&res);
        let mut v = serde_json::to_value(&res).unwrap_or_else(|_| json!({}));
        if let Some(obj) = v.as_object_mut() {
            obj.insert("text".into(), Value::String(text));
        }
        v
    }

    fn handle_recall(&self, agent_id: &str, args: &Value) -> String {
        let session_id = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => a.def.session_id.clone(),
                None => return String::new(),
            }
        };
        let query = json_string(args.get("query"));
        let before = args.get("before").and_then(|v| v.as_f64()).filter(|v| v.is_finite()).map(|v| v as i64);
        let limit = args.get("limit").and_then(|v| v.as_f64()).map(|v| v as i64);
        let agent = args
            .get("agent")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let res = rag_search(
            &session_id,
            &query,
            &RagSearchOptions { limit, agent, before },
        );
        format_recall_result(&res)
    }

    // -- slots & scheduling -------------------------------------------------

    fn get_slots(&self) -> SlotsInfo {
        let state = self.state.lock().unwrap();
        SlotsInfo {
            running: state.running.len(),
            max: state.max_agents,
            queued: state.queue.len(),
            total_agents: state.agents.len(),
            sessions: state.sessions.len(),
        }
    }

    fn get_max_agents(&self) -> usize {
        self.state.lock().unwrap().max_agents
    }

    fn set_max_agents(self: &Arc<Self>, max: f64) -> Result<SlotsInfo, String> {
        let n = max.floor();
        if !n.is_finite() || n < 0.0 {
            return Err("maxagents must be a non-negative integer".to_string());
        }
        let n_int = n as i64;
        {
            let mut state = self.state.lock().unwrap();
            state.max_agents = n_int as usize;
        }
        if let Some(obj) = self.config.lock().unwrap().as_object_mut() {
            obj.insert("maxAgents".into(), json!(n_int));
        }
        let _ = save_config(&json!({ "maxAgents": n_int }));
        self.emit(RuntimeEvent::new("maxagents", None, json!({ "max": n_int })));
        self.emit_slots();
        self.pump();
        Ok(self.get_slots())
    }

    fn can_start(state: &RuntimeState, agent_id: &str) -> bool {
        match state.agents.get(agent_id) {
            Some(a) => {
                if a.def.layer == 0 {
                    true
                } else {
                    state.running.len() < state.max_agents
                }
            }
            None => false,
        }
    }

    fn request_run(self: &Arc<Self>, agent_id: &str) {
        let mut start = false;
        {
            let mut state = self.state.lock().unwrap();
            if state.shutting_down {
                return;
            }
            let (layer, running, status) = match state.agents.get(agent_id) {
                Some(a) => (a.def.layer, a.running, a.def.status),
                None => return,
            };
            let _ = layer;
            if running || status == AgentStatus::Cancelled {
                return;
            }
            if status == AgentStatus::Error {
                if let Some(a) = state.agents.get_mut(agent_id) {
                    a.def.error = None;
                    a.def.status = AgentStatus::Idle;
                }
            }
            if Self::can_start(&state, agent_id) {
                if !state.queue.is_empty() {
                    state.queue.retain(|id| id != agent_id);
                }
                start = true;
            } else if !state.queue.iter().any(|id| id == agent_id) {
                if let Some(a) = state.agents.get_mut(agent_id) {
                    a.def.status = AgentStatus::Queued;
                    a.def.updated_at = now_ms();
                }
                state.queue.push(agent_id.to_string());
                let sid = state.agents.get(agent_id).map(|a| a.def.session_id.clone());
                self.emit_update(&state, agent_id);
                self.emit_slots_from(&state);
                if let Some(sid) = sid {
                    self.persist(&sid);
                }
            }
        }
        if start {
            self.start_run(agent_id);
        }
    }

    fn pump(self: &Arc<Self>) {
        loop {
            let start_id: Option<String> = {
                let mut state = self.state.lock().unwrap();
                if state.shutting_down {
                    return;
                }
                if state.queue.is_empty() {
                    return;
                }
                let mut idx: Option<usize> = None;
                for (i, id) in state.queue.iter().enumerate() {
                    match state.agents.get(id) {
                        None => {
                            idx = Some(i);
                            break;
                        }
                        Some(a) if a.running || a.def.status != AgentStatus::Queued => {
                            idx = Some(i);
                            break;
                        }
                        Some(_) => {
                            if Self::can_start(&state, id) {
                                idx = Some(i);
                                break;
                            }
                        }
                    }
                }
                let i = match idx {
                    Some(i) => i,
                    None => return,
                };
                let cid = state.queue[i].clone();
                let stale = match state.agents.get(&cid) {
                    None => true,
                    Some(a) => a.running || a.def.status != AgentStatus::Queued,
                };
                if stale {
                    state.queue.remove(i);
                    continue;
                }
                if !Self::can_start(&state, &cid) {
                    return;
                }
                state.queue.remove(i);
                Some(cid)
            };
            if let Some(cid) = start_id {
                self.start_run(&cid);
            } else {
                return;
            }
        }
    }

    fn start_run(self: &Arc<Self>, agent_id: &str) {
        {
            let mut state = self.state.lock().unwrap();
            if state.shutting_down {
                return;
            }
            let running = state.agents.get(agent_id).map(|a| a.running).unwrap_or(true);
            if running {
                return;
            }
            state.running.insert(agent_id.to_string());
            state.compacting.remove(agent_id);
            {
                let a = match state.agents.get_mut(agent_id) {
                    Some(a) => a,
                    None => {
                        state.running.remove(agent_id);
                        return;
                    }
                };
                a.running = true;
                a.abort = Some(Arc::new(AtomicBool::new(false)));
                a.cancel_reason = None;
                a.sent_to_parent_this_run = false;
                a.def.status = AgentStatus::Running;
                a.def.runs += 1;
                a.def.updated_at = now_ms();
            }
            let sid = state.agents.get(agent_id).map(|a| a.def.session_id.clone()).unwrap_or_default();
            self.emit_update(&state, agent_id);
            self.emit_slots_from(&state);
            self.persist(&sid);
        }
        let inner = Arc::clone(self);
        let aid = agent_id.to_string();
        std::thread::spawn(move || {
            inner.run_loop(&aid);
            inner.finish_run(&aid);
        });
    }

    fn finish_run(self: &Arc<Self>, agent_id: &str) {
        let (was_cancelled, rerun, sid, shutting_down);
        {
            let mut state = self.state.lock().unwrap();
            was_cancelled = state
                .agents
                .get(agent_id)
                .map(|a| a.def.status == AgentStatus::Cancelled)
                .unwrap_or(false);
            state.running.remove(agent_id);
            if let Some(a) = state.agents.get_mut(agent_id) {
                a.running = false;
                a.abort = None;
                a.cancel_reason = None;
                if a.def.status == AgentStatus::Running {
                    a.def.status = AgentStatus::Idle;
                }
                a.def.updated_at = now_ms();
            }
            sid = state.agents.get(agent_id).map(|a| a.def.session_id.clone()).unwrap_or_default();
            self.emit_update(&state, agent_id);
            self.emit_slots_from(&state);
            shutting_down = state.shutting_down;
            rerun = !shutting_down
                && !was_cancelled
                && state
                    .agents
                    .get(agent_id)
                    .map(|a| {
                        a.def.status == AgentStatus::Idle && (!a.inbox.is_empty() || !a.pending_user.is_empty())
                    })
                    .unwrap_or(false);
        }
        if !sid.is_empty() {
            self.persist(&sid);
        }
        if shutting_down {
            return;
        }
        if rerun {
            self.request_run(agent_id);
        }
        self.pump();
    }

    // -- sessions -----------------------------------------------------------

    fn create_session_impl(self: &Arc<Self>, cwd: Option<&str>, title: Option<&str>) -> SessionSnapshot {
        ensure_dirs();
        let mut session_id = random_id("s", 6);
        {
            let state = self.state.lock().unwrap();
            while state.sessions.contains_key(&session_id) {
                session_id = random_id("s", 6);
            }
        }
        let cfg_default_cwd = self
            .config
            .lock()
            .unwrap()
            .get("defaultCwd")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let cwd_raw = match cwd {
            Some(c) if !c.is_empty() => c.to_string(),
            _ => {
                if !cfg_default_cwd.is_empty() {
                    cfg_default_cwd
                } else {
                    current_dir().to_string_lossy().to_string()
                }
            }
        };
        let cwd = resolve_path(&current_dir(), &expand_home_path(&cwd_raw))
            .to_string_lossy()
            .to_string();
        let ts = now_ms();
        let root_id = self.next_agent_id();
        let root_def = AgentDef {
            id: root_id.clone(),
            session_id: session_id.clone(),
            name: "TO".to_string(),
            layer: 0,
            parent_id: None,
            cwd: cwd.clone(),
            task: "Orchestrate this session: talk with the user, delegate to layer 1 agents, and deliver results."
                .to_string(),
            context: None,
            status: AgentStatus::Idle,
            created_at: ts,
            updated_at: ts,
            completed_at: None,
            result: None,
            error: None,
            runs: 0,
            turns: 0,
        };
        let title_clean = title.map(|t| t.trim().to_string()).unwrap_or_default();
        let session_def = SessionDef {
            id: session_id.clone(),
            title: if title_clean.is_empty() { "New session".to_string() } else { title_clean },
            cwd,
            created_at: ts,
            updated_at: ts,
            root_agent_id: root_id.clone(),
        };
        {
            let mut state = self.state.lock().unwrap();
            state.sessions.insert(
                session_id.clone(),
                SessionState {
                    def: session_def,
                    agent_ids: vec![root_id.clone()],
                    wire: Vec::new(),
                },
            );
            state.session_order.push(session_id.clone());
            state.agents.insert(root_id, AgentState::new(root_def, Vec::new()));
        }
        self.persist_now(&session_id);
        self.emit_slots();
        self.attach_snapshot(&session_id).unwrap()
    }

    fn list_sessions_impl(&self) -> Vec<SessionSummary> {
        let state = self.state.lock().unwrap();
        let mut out: Vec<SessionSummary> = Vec::new();
        for sid in &state.session_order {
            let session = match state.sessions.get(sid) {
                Some(s) => s,
                None => continue,
            };
            let mut running = 0usize;
            let mut queued = 0usize;
            for id in &session.agent_ids {
                if let Some(a) = state.agents.get(id) {
                    match a.def.status {
                        AgentStatus::Running => running += 1,
                        AgentStatus::Queued => queued += 1,
                        _ => {}
                    }
                }
            }
            out.push(SessionSummary {
                session: session.def.clone(),
                agent_count: session.agent_ids.len(),
                running,
                queued,
            });
        }
        out.sort_by(|a, b| b.session.updated_at.cmp(&a.session.updated_at));
        out
    }

    fn get_session_def(&self, session_id: &str) -> Option<SessionDef> {
        let state = self.state.lock().unwrap();
        state.sessions.get(session_id).map(|s| s.def.clone())
    }

    fn attach_snapshot(&self, session_id: &str) -> Option<SessionSnapshot> {
        let state = self.state.lock().unwrap();
        let session = state.sessions.get(session_id)?;
        let limit = self.context_limit_for_agent();
        let mut agents: Vec<AgentSnapshot> = Vec::new();
        let mut logs: BTreeMap<String, Vec<LogEntry>> = BTreeMap::new();
        for id in &session.agent_ids {
            if let Some(a) = state.agents.get(id) {
                agents.push(self.snapshot_agent(&state, a, Some(limit)));
                let log: Vec<LogEntry> = if a.log.len() > 500 {
                    a.log[a.log.len() - 500..].to_vec()
                } else {
                    a.log.clone()
                };
                logs.insert(id.clone(), log);
            }
        }
        agents.sort_by(|a, b| {
            a.def
                .created_at
                .cmp(&b.def.created_at)
                .then_with(|| a.def.id.cmp(&b.def.id))
        });
        let wire = if session.wire.len() > 200 {
            session.wire[session.wire.len() - 200..].to_vec()
        } else {
            session.wire.clone()
        };
        let slots = SlotsInfo {
            running: state.running.len(),
            max: state.max_agents,
            queued: state.queue.len(),
            total_agents: state.agents.len(),
            sessions: state.sessions.len(),
        };
        Some(SessionSnapshot {
            session: session.def.clone(),
            agents,
            logs,
            wire,
            max_agents: state.max_agents,
            slots,
        })
    }

    fn session_agents_locked(&self, state: &RuntimeState, session_id: &str) -> Vec<AgentDef> {
        let session = match state.sessions.get(session_id) {
            Some(s) => s,
            None => return Vec::new(),
        };
        let mut out: Vec<AgentDef> = Vec::new();
        for id in &session.agent_ids {
            if let Some(a) = state.agents.get(id) {
                out.push(a.def.clone());
            }
        }
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        out
    }

    fn session_agents(&self, session_id: &str) -> Vec<AgentDef> {
        let state = self.state.lock().unwrap();
        self.session_agents_locked(&state, session_id)
    }

    fn clear_wire_impl(self: &Arc<Self>, session_id: &str) -> Value {
        let cleared;
        {
            let mut state = self.state.lock().unwrap();
            let session = match state.sessions.get_mut(session_id) {
                Some(s) => s,
                None => return json!({"ok": false, "cleared": 0}),
            };
            cleared = session.wire.len();
            session.wire.clear();
            session.def.updated_at = now_ms();
            self.emit_session_update(&state, session_id);
            self.emit(RuntimeEvent::new(
                "notice",
                Some(session_id.to_string()),
                json!({
                    "level": "info",
                    "text": format!("Round table cleared ({} message{}).", cleared, if cleared == 1 { "" } else { "s" })
                }),
            ));
            self.persist(session_id);
        }
        self.emit_slots();
        json!({"ok": true, "cleared": cleared})
    }

    fn delete_session_impl(self: &Arc<Self>, session_id: &str) -> Value {
        {
            let mut state = self.state.lock().unwrap();
            if !state.sessions.contains_key(session_id) {
                return json!({"ok": false, "error": "Session not found"});
            }
            let ids: Vec<String> = match state.sessions.get(session_id) {
                Some(s) => s.agent_ids.clone(),
                None => Vec::new(),
            };
            for id in &ids {
                if let Some(a) = state.agents.get_mut(id) {
                    a.def.status = AgentStatus::Cancelled;
                    a.cancel_reason = Some(CancelReason::Cancel);
                    if let Some(ab) = &a.abort {
                        ab.store(true, Ordering::SeqCst);
                    }
                }
                state.queue.retain(|q| q != id);
                state.running.remove(id);
                state.agents.remove(id);
            }
            state.sessions.remove(session_id);
            state.session_order.retain(|s| s != session_id);
        }
        self.store.delete_session(session_id);
        self.emit_slots();
        self.pump();
        json!({"ok": true})
    }

    fn next_agent_id(&self) -> String {
        let mut state = self.state.lock().unwrap();
        state.agent_counter += 1;
        format!("A{:02}", state.agent_counter)
    }

    fn new_message_id(&self, state: &mut RuntimeState) -> String {
        state.msg_counter += 1;
        format!("M{:04}{}", state.msg_counter, crate::util::hex(&random_bytes(2)))
    }
}

static ANON_ID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^A(\d+)$").unwrap());

fn slots_from_state(state: &RuntimeState) -> SlotsInfo {
    SlotsInfo {
        running: state.running.len(),
        max: state.max_agents,
        queued: state.queue.len(),
        total_agents: state.agents.len(),
        sessions: state.sessions.len(),
    }
}

fn is_aborted(signal: &Option<Arc<AtomicBool>>) -> bool {
    signal
        .as_ref()
        .map(|s| s.load(Ordering::SeqCst))
        .unwrap_or(false)
}

fn kind_str(kind: MessageKind) -> &'static str {
    match kind {
        MessageKind::Message => "message",
        MessageKind::Result => "result",
        MessageKind::Escalation => "escalation",
        MessageKind::System => "system",
    }
}

enum RunFailure {
    Abort,
    Error(String),
}

impl Inner {
    fn is_shutting_down(&self) -> bool {
        self.state.lock().unwrap().shutting_down
    }

    fn log_by_id(self: &Arc<Self>, agent_id: &str, entry: LogEntry) -> Option<LogEntry> {
        let mut state = self.state.lock().unwrap();
        self.log_agent(&mut state, agent_id, entry)
    }

    // -- user input ---------------------------------------------------------

    fn validate_images(&self, images: Option<&Value>, cwd: &str) -> Result<Vec<String>, String> {
        let arr = match images {
            None | Some(Value::Null) => return Ok(Vec::new()),
            Some(Value::Array(a)) => a,
            Some(_) => return Err("images must be an array of file paths".to_string()),
        };
        if arr.len() > MAX_IMAGES_PER_PROMPT {
            return Err(format!(
                "Too many images (max {}): got {}",
                MAX_IMAGES_PER_PROMPT,
                arr.len()
            ));
        }
        let mut out: Vec<String> = Vec::new();
        for raw_val in arr {
            let raw = match raw_val.as_str() {
                Some(s) if !s.trim().is_empty() => s,
                _ => return Err("Image path cannot be empty".to_string()),
            };
            let abs = resolve_path(Path::new(cwd), &expand_home_path(raw.trim()));
            let abs_str = abs.to_string_lossy().to_string();
            if image_mime_from_path(&abs_str).is_none() {
                return Err(format!(
                    "Unsupported image type (png, jpg, jpeg, gif, webp): {}",
                    raw
                ));
            }
            match std::fs::metadata(&abs) {
                Err(_) => return Err(format!("Image not found: {}", raw)),
                Ok(md) => {
                    if !md.is_file() {
                        return Err(format!("Not a regular file: {}", raw));
                    }
                    if md.len() > MAX_IMAGE_BYTES {
                        return Err(format!("Image too large (max 5 MB): {}", raw));
                    }
                }
            }
            out.push(abs_str);
        }
        Ok(out)
    }

    fn prompt_impl(
        self: &Arc<Self>,
        session_id: &str,
        text: &str,
        images: Option<&Value>,
        display_text: Option<&str>,
    ) -> Value {
        if self.is_shutting_down() {
            return json!({"ok": false, "error": "Daemon is shutting down"});
        }
        let (session_cwd, root_id, title, root_missing) = {
            let state = self.state.lock().unwrap();
            match state.sessions.get(session_id) {
                None => return json!({"ok": false, "error": "Session not found"}),
                Some(s) => {
                    let root = s.def.root_agent_id.clone();
                    let missing = !state.agents.contains_key(&root);
                    (s.def.cwd.clone(), root, s.def.title.clone(), missing)
                }
            }
        };
        let body = text.to_string();
        let surface = match display_text {
            Some(d) if !d.trim().is_empty() => d.to_string(),
            _ => body.clone(),
        };
        let image_paths = match self.validate_images(images, &session_cwd) {
            Ok(v) => v,
            Err(e) => return json!({"ok": false, "error": e}),
        };
        if body.trim().is_empty() && image_paths.is_empty() {
            return json!({"ok": false, "error": "Message cannot be empty"});
        }
        if body.chars().count() > 64_000 {
            return json!({"ok": false, "error": "Message too long (max 64000 chars)"});
        }
        if root_missing {
            return json!({"ok": false, "error": "Root TO agent missing"});
        }
        let ts = now_ms();
        {
            let mut state = self.state.lock().unwrap();
            let is_first_user_message = state
                .agents
                .get(&root_id)
                .map(|r| !r.log.iter().any(|l| l.entry_type == LogType::User))
                .unwrap_or(false);
            if is_first_user_message && (title == "New session" || title.is_empty()) {
                let mut new_title = crate::format::one_line(&surface, 64, "…");
                if new_title.is_empty() {
                    if !image_paths.is_empty() {
                        new_title = format!("Image: {}", base_name(&image_paths[0]));
                    } else {
                        new_title = "Session".to_string();
                    }
                }
                if let Some(s) = state.sessions.get_mut(session_id) {
                    s.def.title = new_title;
                    s.def.updated_at = ts;
                }
                self.emit_session_update(&state, session_id);
            } else if let Some(s) = state.sessions.get_mut(session_id) {
                s.def.updated_at = ts;
            }
            let entry = LogEntry {
                entry_type: LogType::User,
                text: surface.clone(),
                name: Some("user".to_string()),
                images: if image_paths.is_empty() {
                    None
                } else {
                    Some(image_paths.clone())
                },
                ..Default::default()
            };
            self.log_agent(&mut state, &root_id, entry);
            if let Some(root) = state.agents.get_mut(&root_id) {
                root.pending_user.push(PendingUser {
                    text: body.clone(),
                    images: image_paths.clone(),
                });
                root.pending_input += 1;
            }
        }
        self.request_run(&root_id);
        self.persist(session_id);
        json!({"ok": true})
    }

    // -- agent resolution & messaging --------------------------------------

    fn resolve_agent(&self, state: &RuntimeState, agent_ref: &str, session_id: Option<&str>) -> Option<String> {
        let trimmed = agent_ref.trim();
        if trimmed.is_empty() {
            return None;
        }
        if state.agents.contains_key(trimmed) {
            return Some(trimmed.to_string());
        }
        let lower = trimmed.to_lowercase();
        if let Some(sid) = session_id {
            if let Some(session) = state.sessions.get(sid) {
                let mut matches: Vec<String> = Vec::new();
                for id in &session.agent_ids {
                    if let Some(a) = state.agents.get(id) {
                        if a.def.name.to_lowercase() == lower {
                            matches.push(id.clone());
                        }
                    }
                }
                if matches.len() == 1 {
                    return Some(matches[0].clone());
                }
                if matches.len() > 1 {
                    return None;
                }
            }
        }
        let mut global: Vec<String> = Vec::new();
        for (id, a) in state.agents.iter() {
            if a.def.name.to_lowercase() == lower {
                global.push(id.clone());
            }
        }
        if global.len() == 1 {
            Some(global[0].clone())
        } else {
            None
        }
    }

    fn can_message(&self, state: &RuntimeState, from_id: &str, to_id: &str) -> Option<String> {
        let from = state.agents.get(from_id)?;
        let to = state.agents.get(to_id)?;
        if from.def.id == to.def.id {
            return Some("You cannot message yourself.".to_string());
        }
        if to.def.status == AgentStatus::Cancelled {
            return Some(format!(
                "Agent {} is cancelled and cannot receive messages.",
                to.def.name
            ));
        }
        if to.def.layer == 0 && from.def.layer != 1 {
            return Some(format!(
                "Layer {} agents cannot message TO directly. Escalate through your layer 1 ancestor instead: use escalate_to_to({{ message: \"...\" }}) or send_message to your layer 1 ancestor.",
                from.def.layer
            ));
        }
        if from.def.layer == 0 && to.def.layer != 1 {
            return Some(format!(
                "TO can only message layer 1 agents directly ({} is layer {}). Relay the message through a layer 1 agent instead.",
                to.def.name, to.def.layer
            ));
        }
        None
    }

    fn send_message(
        self: &Arc<Self>,
        from_id: &str,
        to_id: &str,
        content: &str,
        kind: MessageKind,
    ) -> Result<WireMessage, String> {
        let (from_name, from_layer, from_session, from_parent, to_name, to_layer, to_session, msg_id, wire, t) = {
            let mut state = self.state.lock().unwrap();
            if let Some(err) = self.can_message(&state, from_id, to_id) {
                return Err(err);
            }
            let body = content.trim().to_string();
            if body.is_empty() {
                return Err("Message cannot be empty.".to_string());
            }
            let body_len = body.chars().count();
            if body_len > MAX_MESSAGE_CHARS {
                return Err(format!(
                    "Message too long ({} chars; max {}).",
                    body_len, MAX_MESSAGE_CHARS
                ));
            }
            let t = now_ms();
            let (from_name, from_layer, from_session, from_parent) = {
                let from = state.agents.get(from_id).ok_or_else(|| "Agent not found".to_string())?;
                (
                    from.def.name.clone(),
                    from.def.layer,
                    from.def.session_id.clone(),
                    from.def.parent_id.clone(),
                )
            };
            {
                let from = state.agents.get_mut(from_id).unwrap();
                from.message_times.retain(|x| t - *x < 60_000);
                if from.message_times.len() >= RATE_LIMIT_PER_MIN {
                    return Err(format!(
                        "Rate limit: max {} messages per minute per agent. Slow down.",
                        RATE_LIMIT_PER_MIN
                    ));
                }
                from.message_times.push(t);
            }
            let (to_name, to_layer, to_session, to_running, to_inbox_len) = {
                let to = state.agents.get(to_id).ok_or_else(|| "Agent not found".to_string())?;
                (
                    to.def.name.clone(),
                    to.def.layer,
                    to.def.session_id.clone(),
                    to.running,
                    to.inbox.len(),
                )
            };
            if to_inbox_len >= MAX_INBOX_PER_AGENT {
                return Err(format!(
                    "Recipient {} has a full inbox ({} pending); wait for them to process messages.",
                    to_name, MAX_INBOX_PER_AGENT
                ));
            }
            let id = self.new_message_id(&mut state);
            let msg = InboxMessage {
                id: id.clone(),
                ts: t,
                from_id: from_id.to_string(),
                from_name: from_name.clone(),
                from_layer,
                to_id: to_id.to_string(),
                kind,
                content: body.clone(),
            };
            {
                let to = state.agents.get_mut(to_id).unwrap();
                to.inbox.push(msg);
                if to_running {
                    to.pending_input += 1;
                }
            }
            if from_parent.as_deref() == Some(to_id) {
                if let Some(from) = state.agents.get_mut(from_id) {
                    from.sent_to_parent_this_run = true;
                }
            }
            let mut union: Vec<String> = vec![from_session.clone()];
            if to_session != from_session {
                union.push(to_session.clone());
            }
            let wire = WireMessage {
                id: id.clone(),
                ts: t,
                from_id: from_id.to_string(),
                from_name: from_name.clone(),
                from_layer,
                to_id: to_id.to_string(),
                to_name: to_name.clone(),
                to_layer,
                kind,
                preview: crate::format::one_line(&body, 140, "…"),
                session_ids: union.clone(),
            };
            (
                from_name,
                from_layer,
                from_session,
                from_parent,
                to_name,
                to_layer,
                to_session,
                id,
                wire,
                t,
            )
        };
        let _ = (from_layer, from_parent, to_layer, to_session);
        let _ = self.log_by_id(
            from_id,
            LogEntry {
                entry_type: LogType::MessageOut,
                from: Some(from_name.clone()),
                to: Some(to_name.clone()),
                name: Some(to_name.clone()),
                text: content.trim().to_string(),
                ..Default::default()
            },
        );
        let union_sessions = wire.session_ids.clone();
        for sid in &union_sessions {
            let exists;
            {
                let mut state = self.state.lock().unwrap();
                exists = state.sessions.contains_key(sid);
                if exists {
                    if let Some(session) = state.sessions.get_mut(sid) {
                        session.wire.push(wire.clone());
                        if session.wire.len() > MAX_WIRE {
                            let excess = session.wire.len() - MAX_WIRE;
                            session.wire.drain(0..excess);
                        }
                        session.def.updated_at = t;
                    }
                }
            }
            if exists {
                self.emit(RuntimeEvent::new(
                    "message",
                    Some(sid.clone()),
                    json!({ "message": wire }),
                ));
                self.emit_slots_for(sid);
                self.persist(sid);
            }
        }
        self.request_run(to_id);
        let _ = (msg_id, from_session);
        Ok(wire)
    }

    // -- provider & prompts -------------------------------------------------

    fn get_provider(&self) -> Result<ProviderConfig, String> {
        if let Some(p) = self.provider.lock().unwrap().clone() {
            return Ok(p);
        }
        let cfg = self.config.lock().unwrap().clone();
        let resolved = resolve_provider_async(Some(&cfg))?;
        let fresh = load_config();
        *self.config.lock().unwrap() = fresh.clone();
        let cfg_max_tokens = fresh.get("maxTokens").and_then(|v| v.as_i64());
        let provider = ProviderConfig {
            base_url: resolved.base_url.clone(),
            api_key: resolved.api_key.clone(),
            model: resolved.model.clone(),
            max_tokens: resolved.max_tokens.or(cfg_max_tokens),
            source: resolved.source.clone(),
            provider: if resolved.name.is_empty() {
                None
            } else {
                Some(resolved.name.clone())
            },
            headers: resolved.headers.clone(),
        };
        *self.provider.lock().unwrap() = Some(provider.clone());
        Ok(provider)
    }

    fn build_system_prompt(&self, state: &RuntimeState, agent_id: &str) -> String {
        let agent = match state.agents.get(agent_id) {
            Some(a) => a,
            None => return "You are an agent in INCEPTION.".to_string(),
        };
        let session = match state.sessions.get(&agent.def.session_id) {
            Some(s) => s,
            None => return "You are an agent in INCEPTION.".to_string(),
        };
        let all_agents = self.session_agents_locked(state, &agent.def.session_id);
        let parent: Option<AgentDef> = agent
            .def
            .parent_id
            .as_ref()
            .and_then(|pid| state.agents.get(pid))
            .map(|p| p.def.clone());
        let children: Vec<AgentDef> = all_agents
            .iter()
            .filter(|a| a.parent_id.as_deref() == Some(agent.def.id.as_str()))
            .cloned()
            .collect();
        let prompt_text = self
            .library
            .read_prompt(prompt_file_for_layer(agent.def.layer))
            .unwrap_or_default();
        let skills = self.library.list_skills();
        let slots = slots_from_state(state);
        let args = ComposeSystemPromptArgs {
            agent: &agent.def,
            parent: parent.as_ref(),
            children: &children,
            all_agents: &all_agents,
            session: &session.def,
            slots: &slots,
            max_agents: state.max_agents as f64,
            skills: &skills,
            prompt_text: &prompt_text,
        };
        compose_system_prompt(&args)
    }

    fn pending_user_content(&self, item: &PendingUser) -> Value {
        if item.images.is_empty() {
            return Value::String(item.text.clone());
        }
        use base64::Engine as _;
        let mut prepared: Vec<(String, String)> = Vec::new();
        for path in &item.images {
            let mime = match image_mime_from_path(path) {
                Some(m) => m,
                None => continue,
            };
            let md = match std::fs::metadata(path) {
                Ok(m) => m,
                Err(_) => continue,
            };
            if !md.is_file() || md.len() > MAX_IMAGE_BYTES || md.len() == 0 {
                continue;
            }
            let buf = match std::fs::read(path) {
                Ok(b) => b,
                Err(_) => continue,
            };
            if buf.is_empty() || buf.len() as u64 > MAX_IMAGE_BYTES {
                continue;
            }
            let data_url = format!("data:{};base64,{}", mime, base64::engine::general_purpose::STANDARD.encode(&buf));
            prepared.push((path.clone(), data_url));
        }
        if prepared.is_empty() {
            return Value::String(item.text.clone());
        }
        build_user_content(&item.text, Some(&prepared))
    }

    fn drain_pending_inputs(self: &Arc<Self>, state: &mut RuntimeState, agent_id: &str) {
        let (items_user, items_inbox, agent_name) = {
            let agent = match state.agents.get_mut(agent_id) {
                Some(a) => a,
                None => return,
            };
            let name = agent.def.name.clone();
            let u = std::mem::take(&mut agent.pending_user);
            let i = std::mem::take(&mut agent.inbox);
            (u, i, name)
        };
        for item in items_user {
            let content = self.pending_user_content(&item);
            if let Some(agent) = state.agents.get_mut(agent_id) {
                agent.messages.push(LlmMessage::User { content });
            }
        }
        for m in items_inbox {
            let sender_suffix = if m.from_layer == 0 {
                String::new()
            } else {
                format!(" layer {}", m.from_layer)
            };
            let text = format!(
                "<message from=\"{}\"{} id=\"{}\" kind=\"{}\">\n{}\n</message>\nReply with send_message({{ to: \"{}\", message: \"...\" }}) if a reply is needed. Keep working on your own task unless the message asks for something else.",
                m.from_name,
                sender_suffix,
                m.from_id,
                kind_str(m.kind),
                m.content,
                m.from_name
            );
            if let Some(agent) = state.agents.get_mut(agent_id) {
                agent.messages.push(LlmMessage::user_text(text));
            }
            let entry = LogEntry {
                entry_type: LogType::MessageIn,
                from: Some(m.from_name.clone()),
                to: Some(agent_name.clone()),
                name: Some(m.from_name.clone()),
                text: m.content.clone(),
                ..Default::default()
            };
            self.log_agent(state, agent_id, entry);
        }
        if let Some(agent) = state.agents.get_mut(agent_id) {
            agent.pending_input = 0;
        }
    }

    // -- run loop -----------------------------------------------------------

    fn run_loop(self: &Arc<Self>, agent_id: &str) {
        let (session_id, signal) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => (
                    a.def.session_id.clone(),
                    a.abort.clone(),
                ),
                None => return,
            }
        };
        let mut last_text = String::new();
        let mut ended = false;
        let mut hit_step_limit = false;
        let res = self.run_steps(agent_id, &session_id, &signal, &mut last_text, &mut ended);
        let aborted_after = is_aborted(&signal) || self.is_shutting_down();
        match res {
            Ok(()) if !aborted_after => {
                if !ended {
                    hit_step_limit = true;
                }
                if hit_step_limit {
                    let entry = LogEntry {
                        entry_type: LogType::Info,
                        text: format!(
                            "Reached the configured max steps ({}) for this run; ending turn.",
                            self.max_steps
                        ),
                        ..Default::default()
                    };
                    self.log_by_id(agent_id, entry);
                }
                let final_text = if !last_text.is_empty() {
                    last_text.clone()
                } else if hit_step_limit {
                    "(stopped: step limit reached)".to_string()
                } else {
                    String::new()
                };
                let sent_to_parent;
                {
                    let mut state = self.state.lock().unwrap();
                    if let Some(agent) = state.agents.get_mut(agent_id) {
                        let prev_result = agent.def.result.clone().unwrap_or_default();
                        let chosen = if !final_text.is_empty() {
                            final_text.clone()
                        } else if !prev_result.is_empty() {
                            prev_result
                        } else {
                            String::new()
                        };
                        agent.def.result = Some(chosen);
                        agent.def.status = AgentStatus::Idle;
                        agent.def.completed_at = Some(now_ms());
                        agent.def.error = None;
                        agent.def.updated_at = now_ms();
                        agent.initial_done = true;
                        sent_to_parent = agent.sent_to_parent_this_run;
                    } else {
                        sent_to_parent = true;
                    }
                    self.emit_update(&state, agent_id);
                }
                self.persist(&session_id);
                if !final_text.trim().is_empty() && !sent_to_parent {
                    self.notify_parent(agent_id, &final_text);
                }
            }
            Err(RunFailure::Error(message)) if !aborted_after => {
                let sent_to_parent;
                {
                    let mut state = self.state.lock().unwrap();
                    if let Some(agent) = state.agents.get_mut(agent_id) {
                        agent.def.status = AgentStatus::Error;
                        agent.def.error = Some(message.clone());
                        agent.def.updated_at = now_ms();
                    }
                    let entry = LogEntry {
                        entry_type: LogType::Error,
                        text: message.clone(),
                        ..Default::default()
                    };
                    self.log_agent(&mut state, agent_id, entry);
                    self.emit(RuntimeEvent::new(
                        "agent.delta_end",
                        Some(session_id.clone()),
                        json!({ "agentId": agent_id }),
                    ));
                    self.emit_update(&state, agent_id);
                    sent_to_parent = state
                        .agents
                        .get(agent_id)
                        .map(|a| a.sent_to_parent_this_run)
                        .unwrap_or(true);
                }
                self.persist(&session_id);
                if !sent_to_parent {
                    self.notify_parent_failure(agent_id, &message);
                }
            }
            _ => {
                let mut state = self.state.lock().unwrap();
                let (reason, status_cancelled) = match state.agents.get(agent_id) {
                    Some(a) => (a.cancel_reason, a.def.status == AgentStatus::Cancelled),
                    None => (None, false),
                };
                if reason == Some(CancelReason::Cancel) || status_cancelled {
                    if let Some(a) = state.agents.get_mut(agent_id) {
                        a.def.status = AgentStatus::Cancelled;
                        a.def.updated_at = now_ms();
                    }
                } else {
                    if let Some(a) = state.agents.get_mut(agent_id) {
                        a.def.status = AgentStatus::Idle;
                        a.def.updated_at = now_ms();
                    }
                    let entry = LogEntry {
                        entry_type: LogType::Info,
                        text: "Run interrupted.".to_string(),
                        ..Default::default()
                    };
                    self.log_agent(&mut state, agent_id, entry);
                }
                self.emit(RuntimeEvent::new(
                    "agent.delta_end",
                    Some(session_id.clone()),
                    json!({ "agentId": agent_id }),
                ));
                self.emit_update(&state, agent_id);
                self.persist(&session_id);
            }
        }
    }

    fn run_steps(
        self: &Arc<Self>,
        agent_id: &str,
        session_id: &str,
        signal: &Option<Arc<AtomicBool>>,
        last_text: &mut String,
        ended: &mut bool,
    ) -> Result<(), RunFailure> {
        let mut step = 0i64;
        loop {
            if self.max_steps != 0 && step >= self.max_steps {
                break;
            }
            step += 1;
            if is_aborted(signal) || self.is_shutting_down() {
                return Err(RunFailure::Abort);
            }
            {
                let mut state = self.state.lock().unwrap();
                self.drain_pending_inputs(&mut state, agent_id);
            }
            let _ = self.maybe_auto_compact(agent_id);
            let (layer, system_prompt, messages_snapshot) = {
                let state = self.state.lock().unwrap();
                let agent = match state.agents.get(agent_id) {
                    Some(a) => a,
                    None => return Err(RunFailure::Abort),
                };
                let sp = self.build_system_prompt(&state, agent_id);
                (agent.def.layer, sp, agent.messages.clone())
            };
            let custom_defs = self.library.tool_defs();
            let tool_defs = base_tool_defs(layer, custom_defs);
            let provider = match self.get_provider() {
                Ok(p) => p,
                Err(e) => return Err(RunFailure::Error(e)),
            };
            let mut msg_values: Vec<Value> = Vec::with_capacity(messages_snapshot.len() + 1);
            msg_values.push(json!({"role": "system", "content": system_prompt}));
            for m in &messages_snapshot {
                msg_values.push(message_value(m));
            }
            let max_tokens = provider.max_tokens.or_else(|| {
                self.config
                    .lock()
                    .unwrap()
                    .get("maxTokens")
                    .and_then(|v| v.as_i64())
            });
            let headers = self.chat_headers(&provider, session_id);
            let mut opts = ChatOptions::new(
                &provider.base_url,
                &provider.api_key,
                &provider.model,
                msg_values,
            );
            opts.tools = tool_defs;
            opts.signal = signal.clone();
            opts.max_tokens = max_tokens;
            opts.headers = headers;
            {
                let inner = Arc::clone(self);
                let sid = session_id.to_string();
                let aid = agent_id.to_string();
                opts.on_content = Some(Box::new(move |delta: &str| {
                    if delta.is_empty() {
                        return;
                    }
                    inner.emit(RuntimeEvent::new(
                        "agent.delta",
                        Some(sid.clone()),
                        json!({"agentId": aid, "kind": "content", "text": delta}),
                    ));
                }));
            }
            {
                let inner = Arc::clone(self);
                let sid = session_id.to_string();
                let aid = agent_id.to_string();
                opts.on_reasoning = Some(Box::new(move |delta: &str| {
                    if delta.is_empty() {
                        return;
                    }
                    inner.emit(RuntimeEvent::new(
                        "agent.delta",
                        Some(sid.clone()),
                        json!({"agentId": aid, "kind": "reasoning", "text": delta}),
                    ));
                }));
            }
            {
                let inner = Arc::clone(self);
                let aid = agent_id.to_string();
                opts.on_retry = Some(Box::new(move |attempt: usize, msg: &str| {
                    let entry = LogEntry {
                        entry_type: LogType::Info,
                        text: format!("LLM retry {}: {}", attempt, msg),
                        ..Default::default()
                    };
                    let mut state = inner.state.lock().unwrap();
                    inner.log_agent(&mut state, &aid, entry);
                }));
            }
            let result: ChatResult = match stream_chat(&mut opts) {
                Ok(r) => r,
                Err(e) => {
                    if e.aborted || is_aborted(signal) || self.is_shutting_down() {
                        return Err(RunFailure::Abort);
                    }
                    return Err(RunFailure::Error(e.message));
                }
            };
            let content = result.content.clone();
            let tool_calls = result.tool_calls.clone();
            {
                let mut state = self.state.lock().unwrap();
                let agent_name = {
                    let a = state.agents.get_mut(agent_id).ok_or(RunFailure::Abort)?;
                    a.def.turns += 1;
                    a.def.updated_at = now_ms();
                    let assistant_content = if !content.is_empty() {
                        Value::String(content.clone())
                    } else if !tool_calls.is_empty() {
                        Value::Null
                    } else {
                        Value::String(String::new())
                    };
                    let msg = LlmMessage::Assistant {
                        content: assistant_content,
                        tool_calls: if tool_calls.is_empty() {
                            None
                        } else {
                            Some(tool_calls.clone())
                        },
                    };
                    a.messages.push(msg);
                    a.def.name.clone()
                };
                if !content.trim().is_empty() {
                    *last_text = content.clone();
                    let entry = LogEntry {
                        entry_type: LogType::Assistant,
                        text: content.clone(),
                        name: Some(agent_name),
                        ..Default::default()
                    };
                    self.log_agent(&mut state, agent_id, entry);
                }
                self.emit(RuntimeEvent::new(
                    "agent.delta_end",
                    Some(session_id.to_string()),
                    json!({"agentId": agent_id}),
                ));
            }
            if tool_calls.is_empty() {
                let has_more = {
                    let state = self.state.lock().unwrap();
                    match state.agents.get(agent_id) {
                        Some(a) => {
                            a.pending_input > 0 || !a.pending_user.is_empty() || !a.inbox.is_empty()
                        }
                        None => false,
                    }
                };
                if has_more {
                    continue;
                }
                *ended = true;
                break;
            }
            for call in &tool_calls {
                if is_aborted(signal) || self.is_shutting_down() {
                    return Err(RunFailure::Abort);
                }
                let name = call.function.name.clone();
                let raw_args = call.function.arguments.clone();
                let arg_summary = summarize_args(&raw_args, 200);
                {
                    let entry = LogEntry {
                        entry_type: LogType::ToolCall,
                        name: Some(name.clone()),
                        args: Some(raw_args.clone()),
                        text: format!("{}({})", name, arg_summary),
                        ..Default::default()
                    };
                    self.log_by_id(agent_id, entry);
                }
                let mut output;
                let mut ok = true;
                let parsed_args: Value;
                let mut arg_error: Option<String> = None;
                if raw_args.trim().is_empty() {
                    parsed_args = json!({});
                } else {
                    match parse_tool_arguments(&raw_args) {
                        Ok(v) => {
                            parsed_args = if v.is_null() { json!({}) } else { v };
                        }
                        Err(e) => {
                            parsed_args = json!({});
                            arg_error = Some(e);
                        }
                    }
                }
                if let Some(err) = arg_error {
                    output = format!("Error: invalid tool arguments JSON: {}", err);
                    ok = false;
                } else {
                    match self.execute_tool(agent_id, &name, &parsed_args, signal.clone(), session_id) {
                        Ok((o, success)) => {
                            output = o;
                            ok = success;
                        }
                        Err(ToolFailure::Abort) => return Err(RunFailure::Abort),
                        Err(ToolFailure::Message(m)) => {
                            if is_aborted(signal) || self.is_shutting_down() {
                                return Err(RunFailure::Abort);
                            }
                            output = format!("Error: {}", m);
                            ok = false;
                        }
                    }
                }
                {
                    let mut state = self.state.lock().unwrap();
                    if let Some(agent) = state.agents.get_mut(agent_id) {
                        agent.messages.push(LlmMessage::Tool {
                            tool_call_id: call.id.clone(),
                            name: Some(name.clone()),
                            content: output.clone(),
                        });
                    }
                    let entry = LogEntry {
                        entry_type: LogType::ToolResult,
                        name: Some(name.clone()),
                        text: output.clone(),
                        ok: Some(ok),
                        ..Default::default()
                    };
                    self.log_agent(&mut state, agent_id, entry);
                    if let Some(agent) = state.agents.get_mut(agent_id) {
                        agent.def.updated_at = now_ms();
                    }
                }
                self.persist(session_id);
            }
        }
        Ok(())
    }

    fn notify_parent(self: &Arc<Self>, agent_id: &str, final_text: &str) {
        let (parent_id, name, layer, initial_done) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => (
                    a.def.parent_id.clone(),
                    a.def.name.clone(),
                    a.def.layer,
                    a.initial_done,
                ),
                None => return,
            }
        };
        let parent_id = match parent_id {
            Some(p) if !p.is_empty() => p,
            _ => return,
        };
        {
            let state = self.state.lock().unwrap();
            if !state.agents.contains_key(&parent_id) {
                return;
            }
        }
        let summary = truncate_output(final_text, 6000);
        let label = if initial_done { "result" } else { "update" };
        let body = format!("[{} from {} (layer {})]\n{}", label, name, layer, summary);
        let _ = self.send_message(agent_id, &parent_id, &body, MessageKind::Result);
    }

    fn notify_parent_failure(self: &Arc<Self>, agent_id: &str, message: &str) {
        let (parent_id, name, layer) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => (a.def.parent_id.clone(), a.def.name.clone(), a.def.layer),
                None => return,
            }
        };
        let parent_id = match parent_id {
            Some(p) if !p.is_empty() => p,
            _ => return,
        };
        {
            let state = self.state.lock().unwrap();
            if !state.agents.contains_key(&parent_id) {
                return;
            }
        }
        let body = format!("[failure from {} (layer {})]\n{}", name, layer, message);
        let _ = self.send_message(agent_id, &parent_id, &body, MessageKind::Result);
    }
}

pub enum ToolFailure {
    Abort,
    Message(String),
}

impl Inner {
    // -- tool execution -----------------------------------------------------

    fn validate_prompt_file(&self, input: Option<&Value>) -> Result<String, String> {
        let file = json_string(input).trim().to_string();
        if file != "to.md" && file != "layer1.md" && file != "layer.md" {
            return Err(format!(
                "Invalid prompt file \"{}\". Must be one of: to.md, layer1.md, layer.md.",
                file
            ));
        }
        Ok(file)
    }

    fn execute_tool(
        self: &Arc<Self>,
        agent_id: &str,
        name: &str,
        args: &Value,
        signal: Option<Arc<AtomicBool>>,
        session_id: &str,
    ) -> Result<(String, bool), ToolFailure> {
        let safe_args = if args.is_object() { args.clone() } else { json!({}) };
        let (layer, cwd, agent_name, agent_id_full) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => (
                    a.def.layer,
                    a.def.cwd.clone(),
                    a.def.name.clone(),
                    a.def.id.clone(),
                ),
                None => return Err(ToolFailure::Message("Agent not found".to_string())),
            }
        };
        match name {
            "read" => match exec_read(&safe_args, &cwd) {
                Ok(t) => Ok((t, true)),
                Err(e) => Err(ToolFailure::Message(e)),
            },
            "write" => match exec_write(&safe_args, &cwd) {
                Ok(t) => Ok((t, true)),
                Err(e) => Err(ToolFailure::Message(e)),
            },
            "shell" => {
                let res = exec_shell(&safe_args, &cwd, signal.clone()).map_err(ToolFailure::Message)?;
                let ok = res.exit_code == Some(0) && !res.timed_out && !res.aborted;
                Ok((res.output, ok))
            }
            "web_search" => match exec_web_search(&safe_args, signal.clone()) {
                Ok(t) => Ok((t, true)),
                Err(e) => Err(ToolFailure::Message(e)),
            },
            "recall" => Ok((self.handle_recall(agent_id, &safe_args), true)),
            "spawn_agent" => {
                let text = self.handle_spawn(agent_id, &safe_args).map_err(ToolFailure::Message)?;
                Ok((text, true))
            }
            "list_agents" => {
                let text = self.handle_list_agents(agent_id, &safe_args).map_err(ToolFailure::Message)?;
                Ok((text, true))
            }
            "send_message" => {
                let text = self
                    .handle_send_message(agent_id, &safe_args)
                    .map_err(ToolFailure::Message)?;
                Ok((text, true))
            }
            "escalate_to_to" => {
                let text = self.handle_escalate(agent_id, &safe_args).map_err(ToolFailure::Message)?;
                Ok((text, true))
            }
            "wait_for_agents" => {
                let text = self
                    .handle_wait_for_agents(agent_id, &safe_args, &signal)
                    .map_err(|e| match e {
                        ToolFailure::Abort => ToolFailure::Abort,
                        ToolFailure::Message(m) => ToolFailure::Message(m),
                    })?;
                Ok((text, true))
            }
            "cancel_agent" => {
                let text = self
                    .handle_cancel_agent_tool(agent_id, &safe_args)
                    .map_err(ToolFailure::Message)?;
                Ok((text, true))
            }
            "create_skill" => {
                if layer != 0 && layer != 1 {
                    return Err(ToolFailure::Message(
                        "Only TO and layer 1 agents may create skills.".to_string(),
                    ));
                }
                let skill = self
                    .library
                    .create_skill(
                        &json_string(safe_args.get("name")),
                        &json_string(safe_args.get("description")),
                        &json_string(safe_args.get("instructions")),
                        &agent_name,
                    )
                    .map_err(ToolFailure::Message)?;
                self.log_by_id(
                    agent_id,
                    LogEntry {
                        entry_type: LogType::Info,
                        text: format!("Created skill \"{}\" at {}", skill.name, skill.file),
                        ..Default::default()
                    },
                );
                Ok((
                    format!(
                        "Created skill \"{}\" ({}). All agents now see it in their skills list; its instructions are at {}.",
                        skill.name, skill.slug, skill.file
                    ),
                    true,
                ))
            }
            "create_tool" => {
                if layer != 0 && layer != 1 {
                    return Err(ToolFailure::Message(
                        "Only TO and layer 1 agents may create tools.".to_string(),
                    ));
                }
                let tool_name = json_string(safe_args.get("name")).trim().to_string();
                if RESERVED_TOOLS.contains(&tool_name.as_str()) {
                    return Err(ToolFailure::Message(format!(
                        "Tool name \"{}\" is reserved; choose a different name.",
                        tool_name
                    )));
                }
                let raw_interpreter = json_string(safe_args.get("interpreter"))
                    .to_lowercase();
                let raw_interpreter = if raw_interpreter.is_empty() {
                    "bash".to_string()
                } else {
                    raw_interpreter
                };
                let interpreter = match raw_interpreter.as_str() {
                    "python" => "python",
                    "node" => "node",
                    "bash" => "bash",
                    "powershell" | "pwsh" => "powershell",
                    _ => "bash",
                };
                let interp_val = Value::String(interpreter.to_string());
                let created = self
                    .library
                    .create_tool(
                        &tool_name,
                        &json_string(safe_args.get("description")),
                        safe_args.get("parameters"),
                        &json_string(safe_args.get("script")),
                        Some(&interp_val),
                        &agent_name,
                    )
                    .map_err(ToolFailure::Message)?;
                self.log_by_id(
                    agent_id,
                    LogEntry {
                        entry_type: LogType::Info,
                        text: format!("Created tool \"{}\"", created.meta.name),
                        ..Default::default()
                    },
                );
                Ok((
                    format!(
                        "Created custom tool \"{}\" ({}) at {}. It is available to all agents from their next step (including your next step).",
                        created.meta.name,
                        created.meta.interpreter.as_str(),
                        created.meta.script_path
                    ),
                    true,
                ))
            }
            "read_agent_md" => {
                if layer != 0 {
                    return Err(ToolFailure::Message(
                        "Only TO may read the underlying agent prompt MD files.".to_string(),
                    ));
                }
                let file = self
                    .validate_prompt_file(safe_args.get("file"))
                    .map_err(ToolFailure::Message)?;
                let content = self.library.read_prompt(&file).map_err(ToolFailure::Message)?;
                Ok((format!("--- {} ---\n{}", file, content), true))
            }
            "update_agent_md" => {
                if layer != 0 {
                    return Err(ToolFailure::Message(
                        "Only TO may update the underlying agent prompt MD files.".to_string(),
                    ));
                }
                let file = self
                    .validate_prompt_file(safe_args.get("file"))
                    .map_err(ToolFailure::Message)?;
                let content = match safe_args.get("content").and_then(|v| v.as_str()) {
                    Some(c) if !c.trim().is_empty() => c.to_string(),
                    _ => {
                        return Err(ToolFailure::Message(
                            "update_agent_md: 'content' must be a non-empty string.".to_string(),
                        ))
                    }
                };
                self.library.write_prompt(&file, &content).map_err(ToolFailure::Message)?;
                self.log_by_id(
                    agent_id,
                    LogEntry {
                        entry_type: LogType::Info,
                        text: format!("Updated agent prompt file {}", file),
                        ..Default::default()
                    },
                );
                let prompts_dir = get_paths().prompts_dir;
                Ok((
                    format!(
                        "Updated {}/{}. The change applies on every agent's next turn.",
                        prompts_dir, file
                    ),
                    true,
                ))
            }
            _ => {
                if let Some(custom) = self.library.get_tool(name) {
                    let ctx = CustomToolContext {
                        cwd,
                        agent_id: agent_id_full,
                        agent_name,
                        layer,
                        session_id: session_id.to_string(),
                    };
                    let res = exec_custom_tool(&custom, &safe_args, &ctx, signal)
                        .map_err(ToolFailure::Message)?;
                    let ok = res.exit_code == Some(0);
                    Ok((res.output, ok))
                } else {
                    Err(ToolFailure::Message(format!("Unknown tool: {}", name)))
                }
            }
        }
    }

    fn handle_spawn(self: &Arc<Self>, agent_id: &str, args: &Value) -> Result<String, String> {
        static WS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
        static CTRL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"[\x00-\x1f\x7f]").unwrap());
        let name_raw = json_string(args.get("name"));
        let name = WS_RE.replace_all(name_raw.trim(), " ").to_string();
        if name.is_empty() {
            return Err("spawn_agent: 'name' is required. Pick a short unique name for the new agent.".to_string());
        }
        if name.chars().count() > 48 {
            return Err("spawn_agent: 'name' must be at most 48 characters.".to_string());
        }
        if CTRL_RE.is_match(&name) {
            return Err("spawn_agent: 'name' must not contain control characters.".to_string());
        }
        if RESERVED_NAMES.contains(&name.to_lowercase().as_str()) {
            return Err(format!(
                "spawn_agent: \"{}\" is reserved. Choose a different name.",
                name
            ));
        }
        let task = json_string(args.get("task")).trim().to_string();
        if task.is_empty() {
            return Err("spawn_agent: 'task' is required and must be self-contained.".to_string());
        }
        if task.chars().count() > MAX_TASK_CHARS {
            return Err(format!(
                "spawn_agent: task too long (max {} chars).",
                MAX_TASK_CHARS
            ));
        }
        let context: Option<String> = match args.get("context") {
            Some(Value::Null) | None => None,
            Some(v) => {
                let c = json_string(Some(v));
                if c.chars().count() > MAX_CONTEXT_CHARS {
                    let head: String = c.chars().take(MAX_CONTEXT_CHARS).collect();
                    Some(format!("{}\n…[context truncated]", head))
                } else {
                    Some(c)
                }
            }
        };
        let ts = now_ms();
        let (child_id, layer) = {
            let mut state = self.state.lock().unwrap();
            let (parent_session, parent_layer, parent_name, parent_cwd, parent_id) = match state.agents.get(agent_id) {
                Some(a) => (
                    a.def.session_id.clone(),
                    a.def.layer,
                    a.def.name.clone(),
                    a.def.cwd.clone(),
                    a.def.id.clone(),
                ),
                None => return Err("Session not found".to_string()),
            };
            if !state.sessions.contains_key(&parent_session) {
                return Err("Session not found".to_string());
            }
            if state.queue.len() >= MAX_QUEUE {
                return Err(format!(
                    "Spawn queue is full ({} waiting). Wait for running agents to finish first.",
                    MAX_QUEUE
                ));
            }
            let lower = name.to_lowercase();
            let ids: Vec<String> = state
                .sessions
                .get(&parent_session)
                .map(|s| s.agent_ids.clone())
                .unwrap_or_default();
            for id in &ids {
                if let Some(other) = state.agents.get(id) {
                    if other.def.name.to_lowercase() == lower {
                        return Err(format!(
                            "An agent named \"{}\" already exists in this session. Choose a unique name.",
                            name
                        ));
                    }
                }
            }
            state.agent_counter += 1;
            let child_id = format!("A{:02}", state.agent_counter);
            let layer = parent_layer + 1;
            let context_cap = context
                .as_ref()
                .map(|c| format!("{}", c))
                .unwrap_or_default();
            let task_message = format!(
                "You are {}, a layer {} agent. Your parent is {} (layer {}).\n\nTASK:\n{}{}",
                name,
                layer,
                parent_name,
                parent_layer,
                task,
                if context.is_some() {
                    format!("\n\nCONTEXT FROM {}:\n{}", parent_name.to_uppercase(), context_cap)
                } else {
                    String::new()
                }
            );
            let child_def = AgentDef {
                id: child_id.clone(),
                session_id: parent_session.clone(),
                name: name.clone(),
                layer,
                parent_id: Some(parent_id),
                cwd: parent_cwd,
                task: task.clone(),
                context: context.clone(),
                status: AgentStatus::Idle,
                created_at: ts,
                updated_at: ts,
                completed_at: None,
                result: None,
                error: None,
                runs: 0,
                turns: 0,
            };
            let mut child = AgentState::new(child_def, vec![LlmMessage::user_text(task_message.clone())]);
            child.def.status = AgentStatus::Idle;
            if let Some(session) = state.sessions.get_mut(&parent_session) {
                session.agent_ids.push(child_id.clone());
                session.def.updated_at = ts;
            }
            state.agents.insert(child_id.clone(), child);
            if Self::can_start(&state, &child_id) {
                // Will start below after unlocking.
                (child_id, layer)
            } else {
                if let Some(c) = state.agents.get_mut(&child_id) {
                    c.def.status = AgentStatus::Queued;
                }
                state.queue.push(child_id.clone());
                self.emit_update(&state, &child_id);
                let entry = LogEntry {
                    entry_type: LogType::User,
                    text: task_message,
                    name: Some("parent".to_string()),
                    ..Default::default()
                };
                self.log_agent(&mut state, &child_id, entry);
                self.emit_slots_from(&state);
                self.persist(&parent_session);
                return Ok(self.build_spawn_response(&state, &child_id, &name, layer));
            }
        };
        self.start_run(&child_id);
        {
            let state = self.state.lock().unwrap();
            let task_msg = state
                .agents
                .get(&child_id)
                .and_then(|a| match a.messages.first() {
                    Some(LlmMessage::User { content }) => content.as_str().map(|s| s.to_string()),
                    _ => None,
                })
                .unwrap_or_default();
            drop(state);
            let entry = LogEntry {
                entry_type: LogType::User,
                text: task_msg,
                name: Some("parent".to_string()),
                ..Default::default()
            };
            self.log_by_id(&child_id, entry);
            let sid = {
                let state = self.state.lock().unwrap();
                state
                    .agents
                    .get(&child_id)
                    .map(|a| a.def.session_id.clone())
                    .unwrap_or_default()
            };
            self.persist(&sid);
        }
        let state = self.state.lock().unwrap();
        Ok(self.build_spawn_response(&state, &child_id, &name, layer))
    }

    fn build_spawn_response(&self, state: &RuntimeState, child_id: &str, name: &str, layer: i64) -> String {
        let slots = slots_from_state(state);
        let free = slots.max.saturating_sub(slots.running);
        let child_status = state
            .agents
            .get(child_id)
            .map(|a| a.def.status)
            .unwrap_or(AgentStatus::Idle);
        let pos = state.queue.iter().position(|q| q == child_id).map(|i| i + 1).unwrap_or(0);
        let status_line = if child_status == AgentStatus::Queued {
            format!(
                "Status: queued at position {} (all {} slots busy). It will start automatically when a slot frees.",
                pos, state.max_agents
            )
        } else {
            format!(
                "Status: {}. It runs autonomously; its final result will be sent to your inbox automatically.",
                child_status.as_str()
            )
        };
        format!(
            "Spawned layer {} agent \"{}\" (id {}).\n{}\nGlobal slots: {}/{} running, {} queued, {} free.\n{}",
            layer,
            name,
            child_id,
            status_line,
            slots.running,
            slots.max,
            slots.queued,
            free,
            if free > 0 {
                "Free slots are available — spawn more lower-layer agents now if work can be parallelized."
            } else {
                "No free slots right now — continue useful work yourself or end your turn and wait for notifications."
            }
        )
    }

    fn talking_peers_for_session(&self, state: &RuntimeState, session_id: &str) -> HashMap<String, Vec<String>> {
        let mut out: HashMap<String, Vec<String>> = HashMap::new();
        let session = match state.sessions.get(session_id) {
            Some(s) => s,
            None => return out,
        };
        let cutoff = now_ms() - 12_000;
        for w in &session.wire {
            if w.ts < cutoff {
                continue;
            }
            let from = match state.agents.get(&w.from_id) {
                Some(a) => a,
                None => continue,
            };
            let to = match state.agents.get(&w.to_id) {
                Some(a) => a,
                None => continue,
            };
            let f_entry = out.entry(from.def.id.clone()).or_default();
            if !f_entry.iter().any(|x| *x == to.def.name) {
                f_entry.push(to.def.name.clone());
            }
            let t_entry = out.entry(to.def.id.clone()).or_default();
            if !t_entry.iter().any(|x| *x == from.def.name) {
                t_entry.push(from.def.name.clone());
            }
        }
        out
    }

    fn handle_list_agents(&self, agent_id: &str, args: &Value) -> Result<String, String> {
        let scope = if args.get("scope").and_then(|v| v.as_str()) == Some("all") {
            "all"
        } else {
            "session"
        };
        let show_tasks = args.get("show_tasks").map(|v| v.as_bool() != Some(false)).unwrap_or(true);
        let slots = self.get_slots();
        let legend = "Layers: [L0]=TO, [L1]=reports directly to TO. Status: ◉ running, ○ idle, ◌ queued, ✕ error, ⊘ cancelled.";
        let slot_line = format!(
            "Global slots: {}/{} running, {} queued, {} free; {} agents across {} sessions.",
            slots.running,
            slots.max,
            slots.queued,
            slots.max.saturating_sub(slots.running),
            slots.total_agents,
            slots.sessions
        );
        let state = self.state.lock().unwrap();
        if scope == "all" {
            let mut parts: Vec<String> = vec![slot_line, legend.to_string()];
            for sid in &state.session_order {
                let session = match state.sessions.get(sid) {
                    Some(s) => s,
                    None => continue,
                };
                let agents = self.session_agents_locked(&state, sid);
                let tree = tree_text(&agents, &session.def.root_agent_id, Some(show_tasks), Some(true), Some(60), None, None);
                parts.push(format!(
                    "\nSession {} (\"{}\") — {} agents:\n{}",
                    session.def.id,
                    session.def.title,
                    agents.len(),
                    tree
                ));
            }
            return Ok(parts.join("\n"));
        }
        let agent = state.agents.get(agent_id).ok_or_else(|| "Session not found".to_string())?;
        let session = state
            .sessions
            .get(&agent.def.session_id)
            .ok_or_else(|| "Session not found".to_string())?;
        let agents = self.session_agents_locked(&state, &session.def.id);
        let peers = self.talking_peers_for_session(&state, &session.def.id);
        let tree = tree_text(
            &agents,
            &session.def.root_agent_id,
            Some(show_tasks),
            Some(true),
            Some(60),
            None,
            Some(peers),
        );
        Ok(format!("{}\n\n{}\n{}", tree, slot_line, legend))
    }

    fn handle_send_message(self: &Arc<Self>, agent_id: &str, args: &Value) -> Result<String, String> {
        let ref_str = json_string(args.get("to")).trim().to_string();
        if ref_str.is_empty() {
            return Err("send_message: 'to' is required (agent name or id).".to_string());
        }
        let content = json_string(args.get("message")).trim().to_string();
        if content.is_empty() {
            return Err("send_message: 'message' is required.".to_string());
        }
        let (target_id, session_id) = {
            let state = self.state.lock().unwrap();
            let sid = state
                .agents
                .get(agent_id)
                .map(|a| a.def.session_id.clone())
                .unwrap_or_default();
            match self.resolve_agent(&state, &ref_str, Some(&sid)) {
                Some(t) => (t, sid),
                None => {
                    return Err(format!(
                        "send_message: agent \"{}\" not found. Use list_agents to see valid names and ids.",
                        ref_str
                    ))
                }
            }
        };
        let _ = session_id;
        self.send_message(agent_id, &target_id, &content, MessageKind::Message)?;
        let (name, layer, id, status) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(&target_id) {
                Some(a) => (a.def.name.clone(), a.def.layer, a.def.id.clone(), a.def.status),
                None => (target_id.clone(), 0, target_id.clone(), AgentStatus::Idle),
            }
        };
        let delivery = match status {
            AgentStatus::Running => "It is running and will see your message at its next step.",
            AgentStatus::Queued => "It is queued for a slot and will see your message when it starts.",
            _ => "It was woken up to handle your message.",
        };
        Ok(format!(
            "Message sent to {} [L{}] (id {}, {}). {} Replies arrive in your inbox; do not block waiting unless you need to (use wait_for_agents).",
            name,
            layer,
            id,
            status.as_str(),
            delivery
        ))
    }

    fn handle_escalate(self: &Arc<Self>, agent_id: &str, args: &Value) -> Result<String, String> {
        let content = json_string(args.get("message")).trim().to_string();
        if content.is_empty() {
            return Err("escalate_to_to: 'message' is required.".to_string());
        }
        let (layer, session_id, parent_id) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => (a.def.layer, a.def.session_id.clone(), a.def.parent_id.clone()),
                None => return Err("Session not found".to_string()),
            }
        };
        if layer == 0 {
            return Err("TO is already at the top; no escalation needed.".to_string());
        }
        if layer == 1 {
            let root_id = parent_id.clone().unwrap_or_default();
            let root = {
                let state = self.state.lock().unwrap();
                match state.agents.get(&root_id) {
                    Some(a) => a.def.name.clone(),
                    None => return Err("Could not find TO for this session.".to_string()),
                }
            };
            self.send_message(agent_id, &root_id, &content, MessageKind::Escalation)
                .map_err(|e| if e.is_empty() { "Escalation failed".to_string() } else { e })?;
            return Ok(format!(
                "Escalated directly to TO ({}); you are layer 1. Replies from TO arrive in your inbox.",
                root
            ));
        }
        let (l1_id, l1_name, l1_status) = {
            let state = self.state.lock().unwrap();
            if !state.sessions.contains_key(&session_id) {
                return Err("Session not found".to_string());
            }
            let defs = self.session_agents_locked(&state, &session_id);
            let l1 = match find_layer1_ancestor(&defs, agent_id) {
                Some(d) => d.id.clone(),
                None => return Err("No layer 1 ancestor found to escalate through.".to_string()),
            };
            match state.agents.get(&l1) {
                Some(t) => (l1.clone(), t.def.name.clone(), t.def.status),
                None => return Err("Layer 1 ancestor is unavailable.".to_string()),
            }
        };
        self.send_message(agent_id, &l1_id, &content, MessageKind::Escalation)
            .map_err(|e| if e.is_empty() { "Escalation failed".to_string() } else { e })?;
        Ok(format!(
            "Escalated to your layer 1 ancestor {} (id {}, {}). They are responsible for relaying this to TO. You cannot message TO directly as a layer {} agent.",
            l1_name,
            l1_id,
            l1_status.as_str(),
            layer
        ))
    }

    fn handle_wait_for_agents(
        self: &Arc<Self>,
        agent_id: &str,
        args: &Value,
        signal: &Option<Arc<AtomicBool>>,
    ) -> Result<String, ToolFailure> {
        let session_id = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => a.def.session_id.clone(),
                None => return Err(ToolFailure::Message("Session not found".to_string())),
            }
        };
        let defs = {
            let state = self.state.lock().unwrap();
            if !state.sessions.contains_key(&session_id) {
                return Err(ToolFailure::Message("Session not found".to_string()));
            }
            self.session_agents_locked(&state, &session_id)
        };
        let mut targets: Vec<String> = Vec::new();
        let raw_targets: Vec<Value> = args
            .get("targets")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if !raw_targets.is_empty() {
            let state = self.state.lock().unwrap();
            for rt in &raw_targets {
                let ref_str = json_string(Some(rt));
                match self.resolve_agent(&state, &ref_str, Some(&session_id)) {
                    Some(id) => {
                        if !targets.contains(&id) {
                            targets.push(id);
                        }
                    }
                    None => {
                        return Err(ToolFailure::Message(format!(
                            "wait_for_agents: agent \"{}\" not found. Use list_agents for names/ids.",
                            ref_str
                        )))
                    }
                }
            }
        } else {
            for a in &defs {
                if a.parent_id.as_deref() == Some(agent_id) {
                    targets.push(a.id.clone());
                }
            }
            if targets.is_empty() {
                for d in get_descendants(&defs, agent_id) {
                    if !targets.contains(&d.id) {
                        targets.push(d.id.clone());
                    }
                }
            }
            if targets.is_empty() {
                return Ok("You have no child agents to wait for. Use spawn_agent to create lower-layer agents when work can be delegated.".to_string());
            }
        }
        let timeout_raw = args
            .get("timeout_ms")
            .and_then(|v| v.as_f64())
            .unwrap_or(120_000.0);
        let timeout_ms = (timeout_raw.floor() as i64).max(100).min(300_000);
        let started = now_ms();
        let mut reason = "timeout";
        let mut yielded: Option<String> = None;
        let mut deadlock_line: Option<String> = None;
        loop {
            {
                let state = self.state.lock().unwrap();
                if is_aborted(signal) || state.shutting_down {
                    reason = "aborted";
                    break;
                }
                let pending = targets.iter().any(|t| {
                    state
                        .agents
                        .get(t)
                        .map(|a| matches!(a.def.status, AgentStatus::Running | AgentStatus::Queued))
                        .unwrap_or(false)
                });
                if !pending {
                    reason = "done";
                    break;
                }
                let queued: Vec<String> = targets
                    .iter()
                    .filter_map(|t| {
                        state.agents.get(t).and_then(|a| {
                            if a.def.status == AgentStatus::Queued {
                                Some(a.def.name.clone())
                            } else {
                                None
                            }
                        })
                    })
                    .collect();
                if !queued.is_empty()
                    && (state.max_agents == 0 || state.running.len() >= state.max_agents)
                {
                    yielded = Some(queued.join(", "));
                    deadlock_line = Some(format!(
                        "{}/{}",
                        state.running.len(),
                        state.max_agents
                    ));
                    reason = "done";
                    break;
                }
                if state
                    .agents
                    .get(agent_id)
                    .map(|a| !a.inbox.is_empty())
                    .unwrap_or(false)
                {
                    reason = "message";
                    break;
                }
            }
            if now_ms() - started >= timeout_ms {
                reason = "timeout";
                break;
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        if reason == "aborted" {
            return Err(ToolFailure::Abort);
        }
        let elapsed = now_ms() - started;
        if let Some(y) = yielded {
            let max_agents = self.get_max_agents();
            if max_agents == 0 {
                return Ok(format!(
                    "Wait aborted: {} is queued, but the global max agents is 0 so queued agents cannot start. Do the work yourself and tell the user to raise the cap with /maxagents, or finish your turn.",
                    y
                ));
            }
            let slots_str = deadlock_line.unwrap_or_default();
            return Ok(format!(
                "Wait aborted to avoid deadlock: {} is queued for a slot while {} slots are busy (including yours while you block in this tool). END YOUR TURN NOW without calling wait_for_agents again — your turn ending frees a slot so queued agents can start, and their results will be delivered to your inbox automatically, waking you.",
                y, slots_str
            ));
        }
        let reason_text = match reason {
            "done" => format!("all targets settled after {}ms", elapsed),
            "message" => format!(
                "stopped after {}ms because new message(s) arrived in your inbox (they will be delivered after this tool call)",
                elapsed
            ),
            _ => format!("timed out after {}ms; some agents are still working", elapsed),
        };
        let mut lines: Vec<String> = Vec::new();
        lines.push(format!("Wait finished: {}.", reason_text));
        {
            let state = self.state.lock().unwrap();
            for t in &targets {
                if let Some(a) = state.agents.get(t) {
                    let mut line = format!(
                        "- [L{}] {} ({}) — {}",
                        a.def.layer,
                        a.def.name,
                        a.def.id,
                        a.def.status.as_str()
                    );
                    if a.def.status == AgentStatus::Error {
                        if let Some(err) = &a.def.error {
                            if !err.is_empty() {
                                line.push_str(&format!("\n    error: {}", crate::format::one_line(err, 300, "…")));
                            }
                        }
                    }
                    if let Some(res) = &a.def.result {
                        if !res.is_empty()
                            && matches!(a.def.status, AgentStatus::Idle | AgentStatus::Error)
                        {
                            line.push_str(&format!(
                                "\n    result: {}",
                                truncate_output(res, 1800).replace('\n', "\n    ")
                            ));
                        }
                    }
                    lines.push(line);
                }
            }
        }
        let slots = self.get_slots();
        lines.push(format!(
            "Global slots: {}/{} running, {} queued.",
            slots.running, slots.max, slots.queued
        ));
        Ok(lines.join("\n"))
    }

    fn handle_cancel_agent_tool(self: &Arc<Self>, agent_id: &str, args: &Value) -> Result<String, String> {
        let ref_str = json_string(args.get("target")).trim().to_string();
        if ref_str.is_empty() {
            return Err("cancel_agent: 'target' is required.".to_string());
        }
        let (session_id, by_name) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(agent_id) {
                Some(a) => (a.def.session_id.clone(), a.def.name.clone()),
                None => return Err("Session not found".to_string()),
            }
        };
        let target_id = {
            let state = self.state.lock().unwrap();
            if !state.sessions.contains_key(&session_id) {
                return Err("Session not found".to_string());
            }
            let target = self
                .resolve_agent(&state, &ref_str, Some(&session_id))
                .ok_or_else(|| format!("cancel_agent: agent \"{}\" not found.", ref_str))?;
            let t = state.agents.get(&target).unwrap();
            if t.def.session_id != session_id {
                return Err("cancel_agent: you can only cancel agents in your own session subtree.".to_string());
            }
            if t.def.id == agent_id {
                return Err("cancel_agent: you cannot cancel yourself; finish your turn instead.".to_string());
            }
            let defs = self.session_agents_locked(&state, &session_id);
            if !is_descendant(&defs, &target, agent_id) {
                return Err("cancel_agent: you can only cancel your own descendant agents.".to_string());
            }
            target
        };
        let subtree = args.get("subtree").and_then(|v| v.as_bool()) == Some(true);
        if is_dismiss_flag(args.get("dismiss"))
            || is_dismiss_flag(args.get("retire"))
            || is_dismiss_flag(args.get("done"))
        {
            let dismissed = self.cancel_subtree(&target_id, subtree, &by_name, CancelReason::Dismissed);
            return Ok(format!(
                "Dismissed {} agent(s): {}.",
                dismissed.len(),
                dismissed.join(", ")
            ));
        }
        let cancelled = self.cancel_subtree(&target_id, subtree, &by_name, CancelReason::Cancel);
        Ok(format!(
            "Cancelled {} agent(s): {}.",
            cancelled.len(),
            cancelled.join(", ")
        ))
    }

    fn cancel_subtree(
        self: &Arc<Self>,
        target_id: &str,
        subtree: bool,
        by_name: &str,
        mode: CancelReason,
    ) -> Vec<String> {
        let mut list: Vec<String> = vec![target_id.to_string()];
        let target_session = {
            let state = self.state.lock().unwrap();
            state.agents.get(target_id).map(|a| a.def.session_id.clone())
        };
        if subtree {
            if let Some(sid) = &target_session {
                let state = self.state.lock().unwrap();
                if state.sessions.contains_key(sid) {
                    let defs = self.session_agents_locked(&state, sid);
                    for d in get_descendants(&defs, target_id) {
                        if state.agents.contains_key(&d.id) && !list.contains(&d.id) {
                            list.push(d.id.clone());
                        }
                    }
                }
            }
        }
        let mut cancelled: Vec<String> = Vec::new();
        for id in list {
            let mut state = self.state.lock().unwrap();
            let (status, name, sid) = match state.agents.get(&id) {
                Some(a) => (a.def.status, a.def.name.clone(), a.def.session_id.clone()),
                None => continue,
            };
            if status == AgentStatus::Cancelled {
                continue;
            }
            if let Some(a) = state.agents.get_mut(&id) {
                a.def.status = AgentStatus::Cancelled;
                a.def.updated_at = now_ms();
                a.cancel_reason = Some(mode);
                a.inbox.clear();
                a.pending_user.clear();
            }
            state.queue.retain(|q| q != &id);
            let entry = LogEntry {
                entry_type: LogType::Info,
                text: if mode == CancelReason::Dismissed {
                    format!("Dismissed by {}.", by_name)
                } else {
                    format!("Cancelled by {}.", by_name)
                },
                ..Default::default()
            };
            self.log_agent(&mut state, &id, entry);
            if let Some(a) = state.agents.get_mut(&id) {
                if let Some(ab) = &a.abort {
                    ab.store(true, Ordering::SeqCst);
                }
            }
            self.emit_update(&state, &id);
            cancelled.push(name);
            self.persist(&sid);
        }
        self.emit_slots();
        self.pump();
        cancelled
    }

    fn cancel_agent_impl(self: &Arc<Self>, session_id: &str, target_ref: &str, subtree: bool) -> Value {
        let root_id = {
            let state = self.state.lock().unwrap();
            match state.sessions.get(session_id) {
                Some(s) => s.def.root_agent_id.clone(),
                None => return json!({"ok": false, "error": "Session not found"}),
            }
        };
        let ref_str = target_ref.trim().to_string();
        if ref_str.is_empty() {
            return json!({"ok": false, "error": "Target is required"});
        }
        let target_id = {
            let state = self.state.lock().unwrap();
            let mut target = self.resolve_agent(&state, &ref_str, Some(session_id));
            if target.is_none() && ref_str.to_lowercase() == "me" {
                if state.agents.contains_key(&root_id) {
                    target = Some(root_id.clone());
                }
            }
            match target {
                Some(t) => t,
                None => {
                    return json!({"ok": false, "error": format!("Agent \"{}\" not found in this session", ref_str)});
                }
            }
        };
        let (target_session, target_name, is_root, running) = {
            let state = self.state.lock().unwrap();
            match state.agents.get(&target_id) {
                Some(a) => (
                    a.def.session_id.clone(),
                    a.def.name.clone(),
                    a.def.id == root_id,
                    a.running,
                ),
                None => return json!({"ok": false, "error": format!("Agent \"{}\" not found in this session", ref_str)}),
            }
        };
        if target_session != session_id {
            return json!({"ok": false, "error": "Agent is not in this session"});
        }
        if is_root {
            if !running {
                return json!({"ok": true, "cancelled": []});
            }
            {
                let mut state = self.state.lock().unwrap();
                if let Some(a) = state.agents.get_mut(&target_id) {
                    a.cancel_reason = Some(CancelReason::Interrupt);
                    if let Some(ab) = &a.abort {
                        ab.store(true, Ordering::SeqCst);
                    }
                }
            }
            return json!({"ok": true, "cancelled": [target_name]});
        }
        let cancelled = self.cancel_subtree(&target_id, subtree, "user", CancelReason::Cancel);
        json!({"ok": true, "cancelled": cancelled})
    }

    // -- shutdown -----------------------------------------------------------

    fn shutdown_impl(self: &Arc<Self>) {
        {
            let mut state = self.state.lock().unwrap();
            if state.shutting_down {
                return;
            }
            state.shutting_down = true;
            let ids: Vec<String> = state.agents.keys().cloned().collect();
            for id in ids {
                if let Some(a) = state.agents.get_mut(&id) {
                    if a.running {
                        a.cancel_reason = Some(CancelReason::Shutdown);
                        if let Some(ab) = &a.abort {
                            ab.store(true, Ordering::SeqCst);
                        }
                    }
                }
            }
            state.queue.clear();
        }
        let deadline = Instant::now() + Duration::from_millis(3000);
        loop {
            {
                let state = self.state.lock().unwrap();
                if state.running.is_empty() {
                    break;
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let sids: Vec<String>;
        {
            let mut state = self.state.lock().unwrap();
            let ids: Vec<String> = state.agents.keys().cloned().collect();
            for id in ids {
                if let Some(a) = state.agents.get_mut(&id) {
                    if matches!(a.def.status, AgentStatus::Running | AgentStatus::Queued) {
                        a.def.status = AgentStatus::Idle;
                        a.def.updated_at = now_ms();
                    }
                    a.running = false;
                    a.abort = None;
                }
            }
            state.running.clear();
            sids = state.sessions.keys().cloned().collect();
        }
        let _ = self.rag.flush();
        self.rag.dispose();
        for sid in sids {
            self.persist_now(&sid);
        }
        self.store.flush();
    }
}

// ---------------------------------------------------------------------------
// Providers & models management
// ---------------------------------------------------------------------------

fn env_opt(name: &str) -> Option<String> {
    std::env::var(name).ok()
}

fn cfg_obj_string(cfg: &Value, key: &str) -> String {
    cfg.get(key).and_then(|v| v.as_str()).unwrap_or("").to_string()
}

fn cfg_providers_map(cfg: &Value) -> Map<String, Value> {
    cfg.get("providers")
        .and_then(|p| p.as_object())
        .cloned()
        .unwrap_or_default()
}

impl Inner {
    fn sanitize_provider_name(&self, raw: Option<&Value>) -> Result<String, String> {
        static NAME_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$").unwrap());
        let name = json_string(raw).trim().to_string();
        if !NAME_RE.is_match(&name) {
            return Err("Provider name must start with a letter or digit and contain only letters, digits, '.', '_' or '-' (max 48 chars).".to_string());
        }
        Ok(name)
    }

    fn normalize_headers_input(&self, input: Option<&Value>) -> Result<Option<BTreeMap<String, String>>, String> {
        let input = match input {
            None | Some(Value::Null) => return Ok(None),
            Some(Value::Bool(false)) => return Ok(None),
            Some(v) => v,
        };
        let mut out: BTreeMap<String, String> = BTreeMap::new();
        match input {
            Value::Array(items) => {
                for item in items {
                    let s = json_string(Some(item));
                    let idx = s.find(':');
                    let idx = match idx {
                        Some(i) if i > 0 => i,
                        _ => {
                            return Err(format!(
                                "Invalid header {}. Use \"Name: Value\".",
                                serde_json::to_string(&s).unwrap_or_else(|_| "\"\"".into())
                            ))
                        }
                    };
                    let k = s[..idx].trim().to_string();
                    let v = s[idx + 1..].trim().to_string();
                    if !k.is_empty() {
                        out.insert(k, v);
                    }
                }
            }
            Value::Object(obj) => {
                for (k, v) in obj {
                    if !k.trim().is_empty() {
                        if let Some(s) = v.as_str() {
                            out.insert(k.trim().to_string(), s.to_string());
                        }
                    }
                }
            }
            _ => {}
        }
        if out.is_empty() {
            Ok(None)
        } else {
            Ok(Some(out))
        }
    }

    fn detect_key_from_params(params: &Value) -> (Option<String>, Option<String>) {
        let key = if let Some(k) = params.get("key") {
            if !k.is_null() { Some(json_string(Some(k))) } else { None }
        } else if let Some(k) = params.get("apiKey") {
            if !k.is_null() { Some(json_string(Some(k))) } else { None }
        } else {
            None
        };
        let key_env = if let Some(k) = params.get("keyEnv") {
            if !k.is_null() { Some(json_string(Some(k))) } else { None }
        } else if let Some(k) = params.get("apiKeyEnv") {
            if !k.is_null() { Some(json_string(Some(k))) } else { None }
        } else {
            None
        };
        (key, key_env)
    }

    fn detect_provider_models_impl(&self, params: &Value) -> Result<Value, String> {
        let raw_url = params
            .get("url")
            .filter(|v| !v.is_null())
            .or_else(|| params.get("baseUrl").filter(|v| !v.is_null()))
            .map(|v| json_string(Some(v)).trim().to_string())
            .unwrap_or_default();
        if raw_url.is_empty() {
            return Err("URL is required. Usage: inception providers detect --url <api-route>".to_string());
        }
        let (key, key_env) = Self::detect_key_from_params(params);
        let api_key = key
            .or_else(|| key_env.and_then(|e| env_opt(&e)))
            .or_else(|| env_opt("INCEPTION_API_KEY"));
        let headers = self.normalize_headers_input(params.get("headers"))?;
        let res = detect_models(&DetectModelsOptions {
            base_url: normalize_base_url(&raw_url),
            api_key,
            api_key_env: None,
            headers,
            timeout_ms: None,
            signal: None,
        })?;
        Ok(json!({
            "baseUrl": res.base_url,
            "models": res.models,
            "recommended": pick_auto_model(&res.models, None),
            "tried": res.tried,
        }))
    }

    fn add_provider_impl(self: &Arc<Self>, params: &Value) -> Result<Value, String> {
        let name = self.sanitize_provider_name(params.get("name"))?;
        let raw_url = params
            .get("url")
            .filter(|v| !v.is_null())
            .or_else(|| params.get("baseUrl").filter(|v| !v.is_null()))
            .map(|v| json_string(Some(v)).trim().to_string())
            .unwrap_or_default();
        if raw_url.is_empty() {
            return Err("Provider URL is required. Usage: inception providers add <name> --url <api-route> [--key KEY] [--key-env VAR] [--model MODEL_ID]".to_string());
        }
        let base_url = normalize_base_url(&raw_url);
        let (key, key_env) = Self::detect_key_from_params(params);
        let headers = self.normalize_headers_input(params.get("headers"))?;
        let explicit_model: Option<String> = match params.get("model") {
            Some(v) if !v.is_null() => {
                let s = json_string(Some(v)).trim().to_string();
                if s.is_empty() { None } else { Some(s) }
            }
            _ => None,
        };
        let do_detect = params.get("detect").and_then(|v| v.as_bool()) != Some(false)
            && params.get("noDetect").and_then(|v| v.as_bool()) != Some(true);
        let env_slug: String = name
            .to_uppercase()
            .chars()
            .map(|c| if c.is_ascii_uppercase() || c.is_ascii_digit() { c } else { '_' })
            .collect();
        let env_key = key
            .clone()
            .or_else(|| key_env.as_ref().and_then(|e| env_opt(e)))
            .or_else(|| env_opt(&format!("INCEPTION_{}_API_KEY", env_slug)))
            .or_else(|| env_opt(&format!("{}_API_KEY", env_slug)))
            .or_else(|| env_opt("INCEPTION_API_KEY"));
        let mut detected: Vec<String> = Vec::new();
        let mut warning: Option<String> = None;
        let mut detected_base = base_url.clone();
        if do_detect {
            match detect_models(&DetectModelsOptions {
                base_url: base_url.clone(),
                api_key: env_key.clone(),
                api_key_env: None,
                headers: headers.clone(),
                timeout_ms: None,
                signal: None,
            }) {
                Ok(res) => {
                    detected = res.models;
                    detected_base = res.base_url;
                }
                Err(err) => {
                    warning = Some(format!("Model detection failed: {}", err));
                    if explicit_model.is_none() {
                        return Err(format!(
                            "Could not detect models from {}: {}. Check the URL/key, or pass --model <model-id> to add this provider by model id directly.",
                            raw_url, err
                        ));
                    }
                }
            }
        }
        let cfg = load_config();
        let existing = cfg_providers_map(&cfg).get(&name).cloned();
        let mut models: Vec<String> = Vec::new();
        if let Some(m) = &explicit_model {
            models.push(m.clone());
        }
        if let Some(ex) = existing.as_ref().and_then(|e| e.get("models")).and_then(|m| m.as_array()) {
            for item in ex {
                if let Some(s) = item.as_str() {
                    if !models.iter().any(|x| x == s) {
                        models.push(s.to_string());
                    }
                }
            }
        }
        for d in &detected {
            if !models.iter().any(|x| x == d) {
                models.push(d.clone());
            }
        }
        let mut entry: Map<String, Value> = existing
            .as_ref()
            .and_then(|e| e.as_object())
            .cloned()
            .unwrap_or_default();
        entry.insert("baseUrl".into(), Value::String(detected_base.clone()));
        if let Some(k) = &key {
            entry.insert("apiKey".into(), Value::String(k.clone()));
        }
        if let Some(ke) = &key_env {
            entry.insert("apiKeyEnv".into(), Value::String(ke.clone()));
        }
        if let Some(h) = &headers {
            let mut merged: Map<String, Value> = existing
                .as_ref()
                .and_then(|e| e.get("headers"))
                .and_then(|h| h.as_object())
                .cloned()
                .unwrap_or_default();
            for (k, v) in h {
                merged.insert(k.clone(), Value::String(v.clone()));
            }
            entry.insert("headers".into(), Value::Object(merged));
        }
        entry.insert("models".into(), json!(models));
        if !entry.contains_key("createdAt") || entry.get("createdAt").map(|v| v.is_null()).unwrap_or(false) {
            entry.insert("createdAt".into(), json!(now_ms()));
        }
        let existing_model: Option<String> = entry
            .get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());
        if let Some(m) = &explicit_model {
            entry.insert("model".into(), Value::String(m.clone()));
        } else if existing_model.is_none() && !models.is_empty() {
            let picked = pick_auto_model(&models, None).unwrap_or_else(|| models[0].clone());
            entry.insert("model".into(), Value::String(picked));
        }
        let entry_model: Option<String> = entry
            .get("model")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty());
        let use_it = params.get("use").and_then(|v| v.as_bool()) != Some(false);
        let chosen_model = explicit_model
            .clone()
            .or_else(|| entry_model.clone())
            .or_else(|| pick_auto_model(&models, None))
            .or_else(|| models.first().cloned())
            .unwrap_or_default();
        let mut providers = cfg_providers_map(&cfg);
        providers.insert(name.clone(), Value::Object(entry));
        let mut patch = Map::new();
        patch.insert("providers".into(), Value::Object(providers));
        if use_it {
            patch.insert("provider".into(), Value::String(name.clone()));
            if !chosen_model.is_empty() {
                patch.insert("model".into(), Value::String(chosen_model.clone()));
            }
        }
        let next = save_config(&Value::Object(patch));
        *self.config.lock().unwrap() = next.clone();
        *self.provider.lock().unwrap() = None;
        if !detected.is_empty() {
            set_cached_models(&name, &detected_base, &detected);
        }
        let result_model = if use_it {
            chosen_model.clone()
        } else {
            next.get("model").and_then(|v| v.as_str()).unwrap_or("").to_string()
        };
        Ok(json!({
            "provider": name,
            "baseUrl": detected_base,
            "detected": detected.len(),
            "models": models,
            "model": result_model,
            "active": use_it,
            "warning": warning,
        }))
    }

    fn use_provider_impl(self: &Arc<Self>, params: &Value) -> Result<Value, String> {
        let name = self.sanitize_provider_name(params.get("name"))?;
        let cfg = load_config();
        let preset = get_preset(&name);
        let existing = cfg_providers_map(&cfg).get(&name).cloned();
        let url_param: Option<String> = params
            .get("url")
            .filter(|v| !v.is_null())
            .or_else(|| params.get("baseUrl").filter(|v| !v.is_null()))
            .map(|v| json_string(Some(v)));
        if preset.is_none() && existing.is_none() && url_param.is_none() {
            return Err(format!(
                "Unknown provider \"{}\". Add it first with 'inception providers add {} --url <api-route>', or use a built-in provider from 'inception providers list'.",
                name, name
            ));
        }
        let (key, key_env) = Self::detect_key_from_params(params);
        let headers = self.normalize_headers_input(params.get("headers"))?;
        let mut entry: Option<Map<String, Value>> = existing.and_then(|e| e.as_object().cloned());
        let ensure_entry = |entry: &mut Option<Map<String, Value>>, base_url: &str| {
            if entry.is_none() {
                let mut m = Map::new();
                m.insert("baseUrl".into(), Value::String(base_url.to_string()));
                m.insert("createdAt".into(), json!(now_ms()));
                *entry = Some(m);
            }
        };
        if let Some(url) = &url_param {
            let b = normalize_base_url(url);
            ensure_entry(&mut entry, &b);
            if let Some(e) = entry.as_mut() {
                e.insert("baseUrl".into(), Value::String(b));
            }
        }
        let preset_base = preset.map(|p| p.base_url.to_string()).unwrap_or_default();
        let entry_base = |entry: &Option<Map<String, Value>>, fallback: &str| -> String {
            entry
                .as_ref()
                .and_then(|e| e.get("baseUrl"))
                .and_then(|v| v.as_str())
                .unwrap_or(fallback)
                .to_string()
        };
        if let Some(k) = &key {
            let base = entry_base(&entry, &preset_base);
            ensure_entry(&mut entry, &base);
            if let Some(e) = entry.as_mut() {
                e.insert("apiKey".into(), Value::String(k.clone()));
            }
        }
        if let Some(ke) = &key_env {
            let base = entry_base(&entry, &preset_base);
            ensure_entry(&mut entry, &base);
            if let Some(e) = entry.as_mut() {
                e.insert("apiKeyEnv".into(), Value::String(ke.clone()));
            }
        }
        if let Some(h) = &headers {
            let base = entry_base(&entry, &preset_base);
            ensure_entry(&mut entry, &base);
            if let Some(e) = entry.as_mut() {
                let mut merged: Map<String, Value> = e
                    .get("headers")
                    .and_then(|x| x.as_object())
                    .cloned()
                    .unwrap_or_default();
                for (k, v) in h {
                    merged.insert(k.clone(), Value::String(v.clone()));
                }
                e.insert("headers".into(), Value::Object(merged));
            }
        }
        let requested_model: Option<String> = match params.get("model") {
            Some(v) if !v.is_null() => {
                let s = json_string(Some(v)).trim().to_string();
                if s.is_empty() { None } else { Some(s) }
            }
            _ => None,
        };
        let auto = requested_model.as_deref() == Some("auto");
        let eff_base = entry_base(&entry, &preset_base);
        if eff_base.is_empty() {
            return Err(format!("Provider \"{}\" has no base URL. Pass --url <api-route>.", name));
        }
        let env_key_from_preset: Option<String> = preset.and_then(|p| {
            p.env_keys
                .iter()
                .filter_map(|k| env_opt(k))
                .find(|v| !v.trim().is_empty())
        });
        let entry_api_key = entry
            .as_ref()
            .and_then(|e| e.get("apiKey"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let entry_api_key_env = entry
            .as_ref()
            .and_then(|e| e.get("apiKeyEnv"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let eff_key: Option<String> = entry_api_key
            .or_else(|| entry_api_key_env.and_then(|e| env_opt(&e)))
            .or(env_key_from_preset)
            .or_else(|| env_opt("INCEPTION_API_KEY"))
            .or_else(|| {
                if preset.map(|p| p.api_key_optional).unwrap_or(false) {
                    Some(String::new())
                } else {
                    None
                }
            });
        let entry_model: Option<String> = entry
            .as_ref()
            .and_then(|e| e.get("model"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .filter(|s| !s.is_empty());
        let mut chosen: Option<String> = None;
        if !auto {
            if let Some(m) = &requested_model {
                chosen = Some(m.clone());
            }
        }
        if chosen.is_none() && !auto {
            let cfg_provider = cfg_obj_string(&cfg, "provider");
            let cfg_model = cfg_obj_string(&cfg, "model");
            if cfg_provider == name && !cfg_model.is_empty() {
                chosen = Some(cfg_model);
            } else if let Some(m) = &entry_model {
                chosen = Some(m.clone());
            } else if let Some(dm) = preset.and_then(|p| p.default_model) {
                chosen = Some(dm.to_string());
            }
        }
        if chosen.is_none() {
            let detect_headers: Option<BTreeMap<String, String>> = entry
                .as_ref()
                .and_then(|e| e.get("headers"))
                .and_then(|h| h.as_object())
                .map(|o| {
                    o.iter()
                        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                        .collect::<BTreeMap<_, _>>()
                })
                .or_else(|| {
                    preset.and_then(|p| {
                        p.headers.map(|hs| {
                            hs.iter()
                                .map(|(k, v)| (k.to_string(), v.to_string()))
                                .collect::<BTreeMap<_, _>>()
                        })
                    })
                });
            let mut res: Option<crate::providers::DetectModelsResult> = None;
            match detect_models(&DetectModelsOptions {
                base_url: eff_base.clone(),
                api_key: eff_key.clone(),
                api_key_env: None,
                headers: detect_headers,
                timeout_ms: None,
                signal: None,
            }) {
                Ok(r) => res = Some(r),
                Err(err) => {
                    if auto {
                        return Err(format!(
                            "Could not auto-detect models for provider \"{}\": {}. Pass --model <model-id> to set a model id directly.",
                            name, err
                        ));
                    }
                }
            }
            if let Some(r) = res.filter(|r| !r.models.is_empty()) {
                ensure_entry(&mut entry, &r.base_url);
                if let Some(e) = entry.as_mut() {
                    e.insert("baseUrl".into(), Value::String(r.base_url.clone()));
                    let mut existing_models: Vec<String> = e
                        .get("models")
                        .and_then(|m| m.as_array())
                        .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                        .unwrap_or_default();
                    for m in &r.models {
                        if !existing_models.iter().any(|x| x == m) {
                            existing_models.push(m.clone());
                        }
                    }
                    e.insert("models".into(), json!(existing_models));
                }
                set_cached_models(&name, &r.base_url, &r.models);
                let picked = pick_auto_model(&r.models, None).unwrap_or_else(|| r.models[0].clone());
                {
                    let e = entry.as_mut().unwrap();
                    let has_model = e
                        .get("model")
                        .and_then(|v| v.as_str())
                        .map(|s| !s.is_empty())
                        .unwrap_or(false);
                    if !has_model {
                        e.insert("model".into(), Value::String(picked.clone()));
                    }
                }
                if auto {
                    chosen = Some(picked);
                } else {
                    let em = entry
                        .as_ref()
                        .and_then(|e| e.get("model"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .filter(|s| !s.is_empty());
                    chosen = em.or(Some(picked));
                }
            } else {
                let entry_models_first = entry
                    .as_ref()
                    .and_then(|e| e.get("models"))
                    .and_then(|m| m.as_array())
                    .and_then(|a| a.first())
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                chosen = entry_models_first
                    .or_else(|| preset.and_then(|p| p.default_model).map(|s| s.to_string()))
                    .or_else(|| {
                        preset
                            .and_then(|p| p.models)
                            .and_then(|ms| ms.first())
                            .map(|s| s.to_string())
                    });
            }
        }
        let chosen = match chosen {
            Some(c) if !c.is_empty() => c,
            _ => {
                return Err(format!(
                    "No model selected for provider \"{}\". Pass --model <model-id> or --model auto, or run 'inception model <id>'.",
                    name
                ))
            }
        };
        let mut patch = Map::new();
        patch.insert("provider".into(), Value::String(name.clone()));
        patch.insert("model".into(), Value::String(chosen.clone()));
        if let Some(e) = entry.as_mut() {
            e.insert("model".into(), Value::String(chosen.clone()));
            let mut providers = cfg_providers_map(&cfg);
            providers.insert(name.clone(), Value::Object(e.clone()));
            patch.insert("providers".into(), Value::Object(providers));
        }
        let next = save_config(&Value::Object(patch));
        *self.config.lock().unwrap() = next.clone();
        *self.provider.lock().unwrap() = None;
        match resolve_provider_detailed(Some(&next), false) {
            Ok(info) => {
                let key_configured = !info.api_key.is_empty() || info.key_source == "optional";
                Ok(json!({
                    "provider": info.name,
                    "model": next.get("model").and_then(|v| v.as_str()).unwrap_or(&chosen),
                    "baseUrl": info.base_url,
                    "source": info.source,
                    "keySource": info.key_source,
                    "keyConfigured": key_configured,
                }))
            }
            Err(_) => Ok(json!({
                "provider": name,
                "model": chosen,
                "baseUrl": eff_base,
                "source": "config",
                "keySource": if eff_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false) { "config" } else { "none" },
                "keyConfigured": eff_key.as_deref().map(|k| !k.is_empty()).unwrap_or(false),
            })),
        }
    }

    fn remove_provider_impl(self: &Arc<Self>, raw_name: Option<&Value>) -> Result<Value, String> {
        let name = json_string(raw_name).trim().to_string();
        if name.is_empty() {
            return Err("Provider name is required.".to_string());
        }
        let cfg = load_config();
        let mut providers = cfg_providers_map(&cfg);
        let existed = providers.contains_key(&name);
        let preset = get_preset(&name);
        if !existed && preset.is_none() {
            return Err(format!("Unknown provider \"{}\".", name));
        }
        providers.remove(&name);
        let mut patch = Map::new();
        patch.insert("providers".into(), Value::Object(providers));
        if cfg_obj_string(&cfg, "provider") == name {
            if let Some(p) = preset {
                patch.insert("provider".into(), Value::String(name.clone()));
                let model = p
                    .default_model
                    .map(|s| s.to_string())
                    .or_else(|| p.models.and_then(|ms| ms.first()).map(|s| s.to_string()));
                if let Some(m) = model {
                    patch.insert("model".into(), Value::String(m));
                } else {
                    patch.insert("model".into(), Value::Null);
                }
            } else {
                patch.insert("provider".into(), Value::Null);
                patch.insert("model".into(), Value::Null);
            }
        }
        let next = save_config(&Value::Object(patch));
        *self.config.lock().unwrap() = next;
        *self.provider.lock().unwrap() = None;
        Ok(json!({
            "ok": true,
            "removed": name,
            "wasOverride": existed,
            "presetRemains": preset.is_some(),
        }))
    }

    fn get_model_info_impl(&self) -> Value {
        let cfg = load_config();
        *self.config.lock().unwrap() = cfg.clone();
        match resolve_provider_detailed(Some(&cfg), false) {
            Ok(d) => json!({
                "provider": d.name,
                "model": d.model,
                "baseUrl": d.base_url,
                "source": d.source,
                "keySource": d.key_source,
                "configured": true,
            }),
            Err(_) => {
                let provider = cfg_obj_string(&cfg, "provider");
                let model = cfg_obj_string(&cfg, "model");
                let base_url = cfg_obj_string(&cfg, "baseUrl");
                json!({
                    "provider": provider,
                    "model": model,
                    "baseUrl": base_url,
                    "source": "unconfigured",
                    "keySource": "none",
                    "configured": false,
                })
            }
        }
    }

    fn list_models_impl(self: &Arc<Self>, params: &Value) -> Result<Value, String> {
        let cfg = load_config();
        let raw_url = params.get("url").filter(|v| !v.is_null()).or_else(|| params.get("baseUrl").filter(|v| !v.is_null()));
        let (key, key_env) = Self::detect_key_from_params(params);
        let headers = self.normalize_headers_input(params.get("headers"))?;
        if let Some(raw_url) = raw_url {
            let raw_url_s = json_string(Some(raw_url));
            let base = normalize_base_url(&raw_url_s);
            let api_key = key
                .or_else(|| key_env.and_then(|e| env_opt(&e)))
                .or_else(|| cfg.get("apiKey").and_then(|v| v.as_str()).map(|s| s.to_string()))
                .or_else(|| env_opt("INCEPTION_API_KEY"));
            match detect_models(&DetectModelsOptions {
                base_url: base.clone(),
                api_key,
                api_key_env: None,
                headers: headers.clone(),
                timeout_ms: None,
                signal: None,
            }) {
                Ok(res) => {
                    set_cached_models(&format!("url:{}", res.base_url), &res.base_url, &res.models);
                    return Ok(json!({
                        "provider": "custom",
                        "baseUrl": res.base_url,
                        "models": res.models,
                        "source": "live",
                        "recommended": pick_auto_model(&res.models, None),
                    }));
                }
                Err(err) => {
                    if let Some((cached, fetched_at)) =
                        get_cached_models(&format!("url:{}", base), Some(&base))
                    {
                        return Ok(json!({
                            "provider": "custom",
                            "baseUrl": base,
                            "models": cached,
                            "source": "cache",
                            "fetchedAt": fetched_at,
                            "warning": err,
                        }));
                    }
                    return Err(format!("Could not detect models from {}: {}", raw_url_s, err));
                }
            }
        }
        let mut name = params
            .get("provider")
            .map(|v| json_string(Some(v)).trim().to_string())
            .unwrap_or_default();
        let mut active: Option<ProviderResolution> = None;
        if name.is_empty() {
            match resolve_provider_detailed(Some(&cfg), false) {
                Ok(d) => {
                    name = d.name.clone();
                    active = Some(d);
                }
                Err(_) => {
                    name = String::new();
                    active = None;
                }
            }
        }
        if name.is_empty() {
            return Err("No provider selected. Pass a provider name (e.g. 'inception models openai') or add one with 'inception providers add <name> --url <api-route>'.".to_string());
        }
        if let Some(active) = active {
            if active.kind != "builtin" && active.kind != "custom" {
                let route_base = normalize_base_url(&active.base_url);
                let cache_key = format!("route:{}", route_base);
                let route_key = if active.key_source == "optional" {
                    Some(String::new())
                } else {
                    Some(active.api_key.clone())
                };
                let mut route_headers: BTreeMap<String, String> =
                    active.headers.clone().unwrap_or_default();
                if let Some(h) = &headers {
                    for (k, v) in h {
                        route_headers.insert(k.clone(), v.clone());
                    }
                }
                let route_headers_arg = if route_headers.is_empty() {
                    None
                } else {
                    Some(route_headers)
                };
                match detect_models(&DetectModelsOptions {
                    base_url: route_base.clone(),
                    api_key: route_key,
                    api_key_env: None,
                    headers: route_headers_arg,
                    timeout_ms: None,
                    signal: None,
                }) {
                    Ok(res) => {
                        set_cached_models(&cache_key, &res.base_url, &res.models);
                        return Ok(json!({
                            "provider": active.name,
                            "baseUrl": res.base_url,
                            "models": res.models,
                            "source": "live",
                            "recommended": pick_auto_model(&res.models, None),
                        }));
                    }
                    Err(err) => {
                        let cached = get_cached_models(&cache_key, Some(&route_base));
                        let fallback: Vec<String> = match &cached {
                            Some((m, _)) if !m.is_empty() => m.clone(),
                            _ => active.models.clone(),
                        };
                        if !fallback.is_empty() {
                            let fetched_at = cached.as_ref().map(|(_, f)| *f);
                            let source = if cached.is_some() { "cache" } else { "static" };
                            let mut obj = Map::new();
                            obj.insert("provider".into(), Value::String(active.name.clone()));
                            obj.insert("baseUrl".into(), Value::String(route_base));
                            obj.insert("models".into(), json!(fallback));
                            obj.insert("source".into(), Value::String(source.into()));
                            if let Some(f) = fetched_at {
                                obj.insert("fetchedAt".into(), json!(f));
                            }
                            obj.insert("recommended".into(), json!(pick_auto_model(&fallback, None)));
                            obj.insert("warning".into(), Value::String(err));
                            return Ok(Value::Object(obj));
                        }
                        return Err(format!(
                            "Could not fetch models for provider \"{}\" from {}: {}",
                            active.name, route_base, err
                        ));
                    }
                }
            }
        }
        let resolved = resolve_named_provider(&name, Some(&cfg))?;
        let preset = get_preset(&name);
        let entry: Option<Value> = cfg_providers_map(&cfg).get(&name).cloned();
        let api_key = if resolved.key_source == "optional" {
            String::new()
        } else {
            resolved.api_key.clone()
        };
        match detect_models(&DetectModelsOptions {
            base_url: resolved.base_url.clone(),
            api_key: Some(api_key),
            api_key_env: None,
            headers: headers.clone(),
            timeout_ms: None,
            signal: None,
        }) {
            Ok(res) => {
                set_cached_models(&name, &res.base_url, &res.models);
                if let Some(entry_val) = &entry {
                    let mut providers = cfg_providers_map(&cfg);
                    let mut e = entry_val.as_object().cloned().unwrap_or_default();
                    e.insert("baseUrl".into(), Value::String(res.base_url.clone()));
                    e.insert("models".into(), json!(res.models));
                    providers.insert(name.clone(), Value::Object(e));
                    let next = save_config(&json!({ "providers": providers }));
                    *self.config.lock().unwrap() = next;
                    *self.provider.lock().unwrap() = None;
                }
                Ok(json!({
                    "provider": name,
                    "baseUrl": res.base_url,
                    "models": res.models,
                    "source": "live",
                    "recommended": pick_auto_model(&res.models, None),
                }))
            }
            Err(err) => {
                let cached = get_cached_models(&name, Some(&resolved.base_url));
                let fallback: Vec<String> = match &cached {
                    Some((m, _)) if !m.is_empty() => m.clone(),
                    _ => {
                        let entry_models: Vec<String> = entry
                            .as_ref()
                            .and_then(|e| e.get("models"))
                            .and_then(|m| m.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                            .unwrap_or_default();
                        if !entry_models.is_empty() {
                            entry_models
                        } else if !resolved.models.is_empty() {
                            resolved.models.clone()
                        } else {
                            preset
                                .and_then(|p| p.models)
                                .map(|ms| ms.iter().map(|s| s.to_string()).collect())
                                .unwrap_or_default()
                        }
                    }
                };
                if !fallback.is_empty() {
                    let fetched_at = cached.as_ref().map(|(_, f)| *f);
                    let source = if cached.is_some() { "cache" } else { "static" };
                    let mut obj = Map::new();
                    obj.insert("provider".into(), Value::String(name.clone()));
                    obj.insert("baseUrl".into(), Value::String(resolved.base_url.clone()));
                    obj.insert("models".into(), json!(fallback));
                    obj.insert("source".into(), Value::String(source.into()));
                    if let Some(f) = fetched_at {
                        obj.insert("fetchedAt".into(), json!(f));
                    }
                    obj.insert("recommended".into(), json!(pick_auto_model(&fallback, None)));
                    obj.insert("warning".into(), Value::String(err));
                    return Ok(Value::Object(obj));
                }
                Err(format!(
                    "Could not fetch models for provider \"{}\" from {}: {}",
                    name, resolved.base_url, err
                ))
            }
        }
    }

    fn set_model_impl(self: &Arc<Self>, raw_model: Option<&Value>, raw_provider: Option<&Value>) -> Result<Value, String> {
        let model = json_string(raw_model).trim().to_string();
        if model.is_empty() {
            return Err("Model id is required. Usage: inception model <model-id>".to_string());
        }
        let provider = json_string(raw_provider).trim().to_string();
        let cfg = load_config();
        *self.config.lock().unwrap() = cfg.clone();
        if model == "auto" {
            let mut name = if !provider.is_empty() {
                provider.clone()
            } else {
                let cp = cfg_obj_string(&cfg, "provider");
                if !cp.is_empty() {
                    cp
                } else {
                    env_opt("INCEPTION_PROVIDER").unwrap_or_default()
                }
            };
            if name.is_empty() {
                if let Ok(d) = resolve_provider_detailed(Some(&cfg), false) {
                    name = d.name;
                }
            }
            if name.is_empty() {
                return Err("No provider selected. Use 'inception providers use <name>' or add one with 'inception providers add <name> --url <api-route>'.".to_string());
            }
            let res = self.list_models_impl(&json!({ "provider": name }))?;
            let models_len = res
                .get("models")
                .and_then(|m| m.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let picked: Option<String> = res
                .get("recommended")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    res.get("models")
                        .and_then(|m| m.as_array())
                        .and_then(|a| a.first())
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                });
            let picked = match picked {
                Some(p) if !p.is_empty() => p,
                _ => {
                    return Err(format!(
                        "No models detected for provider \"{}\". Pass an explicit model id instead.",
                        name
                    ))
                }
            };
            let next = save_config(&json!({ "provider": name, "model": picked }));
            *self.config.lock().unwrap() = next;
            *self.provider.lock().unwrap() = None;
            return Ok(json!({ "provider": name, "model": picked, "detected": models_len }));
        }
        let patch = if !provider.is_empty() {
            json!({ "provider": provider, "model": model })
        } else {
            json!({ "model": model })
        };
        let next = save_config(&patch);
        *self.config.lock().unwrap() = next;
        *self.provider.lock().unwrap() = None;
        let info = self.get_model_info_impl();
        Ok(json!({
            "provider": info.get("provider").cloned().unwrap_or(Value::String(String::new())),
            "model": model,
            "baseUrl": info.get("baseUrl").cloned().unwrap_or(Value::String(String::new())),
        }))
    }
}

// ---------------------------------------------------------------------------
// Public runtime wrapper
// ---------------------------------------------------------------------------

impl InceptionRuntime {
    pub fn new() -> Self {
        Self::with_options(RuntimeOptions::default())
    }

    pub fn with_options(opts: RuntimeOptions) -> Self {
        InceptionRuntime { inner: Inner::new(&opts) }
    }

    pub fn on_event<F: Fn(RuntimeEvent) + Send + Sync + 'static>(&self, cb: F) -> u64 {
        let id = self.inner.next_listener_id.fetch_add(1, Ordering::SeqCst);
        self.inner.listeners.lock().unwrap().push((id, Arc::new(cb)));
        id
    }

    pub fn off_event(&self, id: u64) {
        self.inner.listeners.lock().unwrap().retain(|(i, _)| *i != id);
    }

    pub fn get_slots(&self) -> SlotsInfo {
        self.inner.get_slots()
    }

    pub fn get_max_agents(&self) -> usize {
        self.inner.get_max_agents()
    }

    pub fn set_max_agents(&self, max: f64) -> Result<SlotsInfo, String> {
        self.inner.set_max_agents(max)
    }

    pub fn create_session(&self, cwd: Option<&str>, title: Option<&str>) -> SessionSnapshot {
        self.inner.create_session_impl(cwd, title)
    }

    pub fn list_sessions(&self) -> Vec<SessionSummary> {
        self.inner.list_sessions_impl()
    }

    pub fn attach_snapshot(&self, session_id: &str) -> Option<SessionSnapshot> {
        self.inner.attach_snapshot(session_id)
    }

    pub fn prompt(&self, session_id: &str, text: &str, images: Option<&Value>, display_text: Option<&str>) -> Value {
        self.inner.prompt_impl(session_id, text, images, display_text)
    }

    pub fn cancel_agent(&self, session_id: &str, target: &str, subtree: bool) -> Value {
        self.inner.cancel_agent_impl(session_id, target, subtree)
    }

    pub fn delete_session(&self, session_id: &str) -> Value {
        self.inner.delete_session_impl(session_id)
    }

    pub fn clear_wire(&self, session_id: &str) -> Value {
        self.inner.clear_wire_impl(session_id)
    }

    pub fn list_providers_info(&self) -> Value {
        let cfg = load_config();
        *self.inner.config.lock().unwrap() = cfg.clone();
        let listing = list_providers(Some(&cfg));
        serde_json::to_value(&listing).unwrap_or_else(|_| json!({"active": null, "providers": []}))
    }

    pub fn add_provider(&self, params: &Value) -> Result<Value, String> {
        self.inner.add_provider_impl(params)
    }

    pub fn use_provider(&self, params: &Value) -> Result<Value, String> {
        self.inner.use_provider_impl(params)
    }

    pub fn remove_provider(&self, name: Option<&Value>) -> Result<Value, String> {
        self.inner.remove_provider_impl(name)
    }

    pub fn detect_provider_models(&self, params: &Value) -> Result<Value, String> {
        self.inner.detect_provider_models_impl(params)
    }

    pub fn list_models(&self, params: &Value) -> Result<Value, String> {
        self.inner.list_models_impl(params)
    }

    pub fn get_model_info(&self) -> Value {
        self.inner.get_model_info_impl()
    }

    pub fn set_model(&self, model: &Value, provider: Option<&Value>) -> Result<Value, String> {
        self.inner.set_model_impl(Some(model), provider)
    }

    pub fn context_info(&self, session_id: &str, agent_ref: Option<&str>) -> Result<Value, String> {
        self.inner.context_info_impl(session_id, agent_ref)
    }

    pub fn compact_agent(&self, session_id: &str, agent_ref: Option<&str>) -> Value {
        self.inner.compact_agent_impl(session_id, agent_ref)
    }

    pub fn rag_search(&self, session_id: &str, query: &str, opts: &RagSearchOptions) -> Value {
        self.inner.rag_search_impl(session_id, query, opts)
    }

    pub fn flush(&self) {
        self.inner.flush_impl();
    }

    pub fn shutdown(&self) {
        self.inner.shutdown_impl();
    }

    pub fn get_agent_defs(&self) -> Vec<AgentDef> {
        let state = self.inner.state.lock().unwrap();
        state.agents.values().map(|a| a.def.clone()).collect()
    }

    pub fn get_agent_ancestors(&self, agent_id: &str) -> Vec<AgentDef> {
        let defs = self.get_agent_defs();
        get_ancestors(&defs, agent_id).into_iter().cloned().collect()
    }
}
