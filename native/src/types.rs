//! Shared types for the INCEPTION harness (mirrors src/types.ts at v0.1.20).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

// ---------------------------------------------------------------------------
// Agents & sessions
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    Idle,
    Running,
    Queued,
    Error,
    Cancelled,
}

impl AgentStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            AgentStatus::Idle => "idle",
            AgentStatus::Running => "running",
            AgentStatus::Queued => "queued",
            AgentStatus::Error => "error",
            AgentStatus::Cancelled => "cancelled",
        }
    }
}

impl Default for AgentStatus {
    fn default() -> Self {
        AgentStatus::Idle
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentDef {
    pub id: String,
    pub session_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub layer: i64,
    pub parent_id: Option<String>,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub task: String,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub status: AgentStatus,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    pub completed_at: Option<i64>,
    pub result: Option<String>,
    pub error: Option<String>,
    #[serde(default)]
    pub runs: i64,
    #[serde(default)]
    pub turns: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDef {
    pub id: String,
    pub title: String,
    pub cwd: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub root_agent_id: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlotsInfo {
    pub running: usize,
    pub max: usize,
    pub queued: usize,
    pub total_agents: usize,
    pub sessions: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSnapshot {
    #[serde(flatten)]
    pub def: AgentDef,
    #[serde(default)]
    pub inbox_count: usize,
    #[serde(default)]
    pub context_tokens: Option<i64>,
    #[serde(default)]
    pub context_limit: Option<i64>,
    #[serde(default)]
    pub context_percent: Option<f64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub session: SessionDef,
    pub agents: Vec<AgentSnapshot>,
    pub logs: BTreeMap<String, Vec<LogEntry>>,
    pub wire: Vec<WireMessage>,
    pub max_agents: usize,
    pub slots: SlotsInfo,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub session: SessionDef,
    pub agent_count: usize,
    pub running: usize,
    pub queued: usize,
}

// ---------------------------------------------------------------------------
// LLM chat types (OpenAI-compatible)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ToolCallFunction {
    pub name: String,
    pub arguments: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolCallFunction,
}

impl ToolCall {
    pub fn new(id: String, name: String, arguments: String) -> Self {
        ToolCall {
            id,
            kind: "function".to_string(),
            function: ToolCallFunction { name, arguments },
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum LlmContentPart {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "image_url")]
    ImageUrl { image_url: ImageUrlPart },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ImageUrlPart {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "lowercase")]
pub enum LlmMessage {
    User {
        content: Value,
    },
    Assistant {
        content: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_calls: Option<Vec<ToolCall>>,
    },
    Tool {
        #[serde(default)]
        tool_call_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default)]
        content: String,
    },
    System {
        content: String,
    },
}

impl LlmMessage {
    pub fn user_text(text: impl Into<String>) -> Self {
        LlmMessage::User {
            content: Value::String(text.into()),
        }
    }

    pub fn user_content(content: Value) -> Self {
        LlmMessage::User { content }
    }

    pub fn assistant(content: Value, tool_calls: Option<Vec<ToolCall>>) -> Self {
        LlmMessage::Assistant {
            content,
            tool_calls: if tool_calls.as_ref().map(|v| v.is_empty()).unwrap_or(true) {
                None
            } else {
                tool_calls
            },
        }
    }

    pub fn tool(tool_call_id: impl Into<String>, name: Option<String>, content: impl Into<String>) -> Self {
        LlmMessage::Tool {
            tool_call_id: tool_call_id.into(),
            name,
            content: content.into(),
        }
    }

    pub fn role(&self) -> &'static str {
        match self {
            LlmMessage::User { .. } => "user",
            LlmMessage::Assistant { .. } => "assistant",
            LlmMessage::Tool { .. } => "tool",
            LlmMessage::System { .. } => "system",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChatToolFunction {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChatToolDef {
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ChatToolFunction,
}

impl ChatToolDef {
    pub fn new(name: &str, description: &str, parameters: Value) -> Self {
        ChatToolDef {
            kind: "function".to_string(),
            function: ChatToolFunction {
                name: name.to_string(),
                description: description.to_string(),
                parameters,
            },
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatResult {
    pub content: String,
    pub reasoning: String,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<ChatUsage>,
}

// ---------------------------------------------------------------------------
// Logs, inbox, wire traffic
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LogType {
    User,
    Assistant,
    ToolCall,
    ToolResult,
    Info,
    Error,
    MessageIn,
    MessageOut,
}

impl LogType {
    pub fn as_str(&self) -> &'static str {
        match self {
            LogType::User => "user",
            LogType::Assistant => "assistant",
            LogType::ToolCall => "tool_call",
            LogType::ToolResult => "tool_result",
            LogType::Info => "info",
            LogType::Error => "error",
            LogType::MessageIn => "message_in",
            LogType::MessageOut => "message_out",
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LogEntry {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub ts: i64,
    #[serde(rename = "type")]
    pub entry_type: LogType,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
}

impl Default for LogType {
    fn default() -> Self {
        LogType::Info
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MessageKind {
    Message,
    Result,
    Escalation,
    System,
}

impl Default for MessageKind {
    fn default() -> Self {
        MessageKind::Message
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxMessage {
    pub id: String,
    pub ts: i64,
    pub from_id: String,
    pub from_name: String,
    pub from_layer: i64,
    pub to_id: String,
    pub kind: MessageKind,
    pub content: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireMessage {
    pub id: String,
    pub ts: i64,
    pub from_id: String,
    pub from_name: String,
    pub from_layer: i64,
    pub to_id: String,
    pub to_name: String,
    pub to_layer: i64,
    pub kind: MessageKind,
    pub preview: String,
    pub session_ids: Vec<String>,
}

// ---------------------------------------------------------------------------
// Config & provider
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderConfig {
    #[serde(default)]
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<i64>,
    #[serde(default)]
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub configured: bool,
    pub key_source: String,
    pub env_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    pub models: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fetched_at: Option<i64>,
    pub active: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub docs: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveProviderInfo {
    pub provider: String,
    pub model: String,
    pub base_url: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_source: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolInterpreter {
    Bash,
    Python,
    Node,
    Powershell,
}

impl ToolInterpreter {
    pub fn as_str(&self) -> &'static str {
        match self {
            ToolInterpreter::Bash => "bash",
            ToolInterpreter::Python => "python",
            ToolInterpreter::Node => "node",
            ToolInterpreter::Powershell => "powershell",
        }
    }

    pub fn extension(&self) -> &'static str {
        match self {
            ToolInterpreter::Bash => ".sh",
            ToolInterpreter::Python => ".py",
            ToolInterpreter::Node => ".js",
            ToolInterpreter::Powershell => ".ps1",
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryToolMeta {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    pub interpreter: ToolInterpreter,
    pub script_path: String,
    pub created_at: i64,
    pub created_by: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LibraryTool {
    pub meta: LibraryToolMeta,
    pub code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillMeta {
    pub name: String,
    pub slug: String,
    pub description: String,
    pub dir: String,
    pub file: String,
    pub created_at: i64,
}

// ---------------------------------------------------------------------------
// Runtime events (also pushed over RPC to clients)
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeEvent {
    pub event: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub data: Value,
}

impl RuntimeEvent {
    pub fn new(event: &str, session_id: Option<String>, data: Value) -> Self {
        RuntimeEvent {
            event: event.to_string(),
            session_id,
            data,
        }
    }
}

// ---------------------------------------------------------------------------
// Client / TUI state
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkState {
    pub key: String,
    pub a_id: String,
    pub b_id: String,
    pub a_name: String,
    pub b_name: String,
    pub a_layer: i64,
    pub b_layer: i64,
    pub last_from: String,
    pub last_ts: i64,
    pub count: i64,
    pub preview: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PendingStream {
    pub content: String,
    pub reasoning: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommandSuggestion {
    pub name: String,
    pub usage: String,
    pub description: String,
    pub takes_args: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct CommandPaletteState {
    pub items: Vec<SlashCommandSuggestion>,
    pub selected: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SessionTab {
    pub id: String,
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPickerItem {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SessionPickerState {
    pub items: Vec<SessionPickerItem>,
    pub selected: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelPickerItem {
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ModelPickerState {
    pub items: Vec<ModelPickerItem>,
    pub query: String,
    pub selected: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemePickerItem {
    pub id: String,
    pub name: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ThemePickerState {
    pub items: Vec<ThemePickerItem>,
    pub query: String,
    pub selected: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PastedTextEntry {
    pub token: String,
    pub text: String,
    pub lines: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveModelInfo {
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BannerState {
    pub level: String,
    pub text: String,
    pub ts: i64,
}

#[derive(Clone, Debug, Default)]
pub struct ClientState {
    pub session: SessionDef,
    pub agents: BTreeMap<String, AgentSnapshot>,
    pub logs: BTreeMap<String, Vec<LogEntry>>,
    pub wire: Vec<WireMessage>,
    pub max_agents: usize,
    pub slots: SlotsInfo,
    pub selected_agent_id: String,
    pub input: String,
    pub input_cursor: Option<usize>,
    pub links: BTreeMap<String, LinkState>,
    pub pending: HashMap<String, PendingStream>,
    pub scroll_offset: usize,
    pub tick: i64,
    pub banner: Option<BannerState>,
    pub connected: bool,
    pub palette: Option<CommandPaletteState>,
    pub collapsed: bool,
    pub map_fullscreen: bool,
    pub map_hidden: bool,
    pub map_focused: bool,
    pub map_zoom: f64,
    pub map_pan_x: f64,
    pub map_pan_y: f64,
    pub tool_cursor: Option<String>,
    pub expanded_tools: HashSet<String>,
    pub attachments: Vec<String>,
    pub daemon_outdated: bool,
    pub daemon_version: Option<String>,
    pub tabs: Vec<SessionTab>,
    pub session_picker: Option<SessionPickerState>,
    pub model_picker: Option<ModelPickerState>,
    pub theme: Option<String>,
    pub theme_picker: Option<ThemePickerState>,
    pub model_info: Option<ActiveModelInfo>,
    pub pasted_texts: Vec<PastedTextEntry>,
    pub dictating: bool,
    pub dictation_partial: Option<String>,
}

impl Default for SessionDef {
    fn default() -> Self {
        SessionDef {
            id: String::new(),
            title: String::new(),
            cwd: String::new(),
            created_at: 0,
            updated_at: 0,
            root_agent_id: String::new(),
        }
    }
}
