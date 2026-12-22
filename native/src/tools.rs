//! Tool definitions and built-in tool execution. Mirrors src/tools.ts at v0.1.20.

use base64::Engine;
use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use crate::format::char_width;
use crate::rag::{format_recall_result, rag_search, RagSearchOptions};
use crate::types::{ChatToolDef, LibraryTool, ToolInterpreter};
use crate::util::{home_dir, path_to_string, resolve_path};

pub const OUTPUT_LIMIT: usize = 30_000;
pub const SHELL_OUTPUT_LIMIT: usize = 24_000;

pub fn truncate_output(text: &str, max: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max {
        return text.to_string();
    }
    let omitted = chars.len() - max;
    let prefix: String = chars[..max].iter().collect();
    format!("{}\n…[truncated {} chars]", prefix, omitted)
}

pub fn resolve_tool_path(cwd: &str, p: &str) -> Result<String, String> {
    let mut path = p.trim().to_string();
    if path.is_empty() {
        return Err("path is required".to_string());
    }
    if path == "~" {
        path = path_to_string(&home_dir());
    } else if path.starts_with("~/") || path.starts_with("~\\") {
        path = path_to_string(&home_dir().join(&path[2..]));
    }
    if !Path::new(&path).is_absolute() {
        let base = resolve_path(Path::new("."), cwd);
        return Ok(path_to_string(&resolve_path(&base, &path)));
    }
    Ok(path)
}

fn obj_tool(name: &str, description: &str, parameters: Value) -> ChatToolDef {
    ChatToolDef::new(name, description, parameters)
}

struct BaseTools {
    read: ChatToolDef,
    write: ChatToolDef,
    shell: ChatToolDef,
    web_search: ChatToolDef,
    spawn_agent: ChatToolDef,
    list_agents: ChatToolDef,
    send_message: ChatToolDef,
    escalate_to_to: ChatToolDef,
    wait_for_agents: ChatToolDef,
    cancel_agent: ChatToolDef,
    recall: ChatToolDef,
}

static BASE_TOOLS: Lazy<BaseTools> = Lazy::new(|| BaseTools {
    read: obj_tool(
        "read",
        "Read a text file from disk. Relative paths resolve against your working directory. Supports optional 1-based line offset and line limit.",
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "File path to read (absolute or relative to your cwd)." },
                "offset": { "type": "integer", "description": "1-based line number to start reading from." },
                "limit": { "type": "integer", "description": "Maximum number of lines to return." }
            },
            "required": ["path"]
        }),
    ),
    write: obj_tool(
        "write",
        "Write full text content to a file, creating parent directories as needed. Overwrites existing files.",
        json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "File path to write." },
                "content": { "type": "string", "description": "Complete file content." }
            },
            "required": ["path", "content"]
        }),
    ),
    shell: obj_tool(
        "shell",
        "Execute a bash command/script in your working directory. Returns exit code, stdout and stderr. Use for commands, tests, builds, running scripts. Commands time out after timeout_ms (default 120000, max 600000).",
        json!({
            "type": "object",
            "properties": {
                "command": { "type": "string", "description": "Bash command or multi-line script." },
                "timeout_ms": { "type": "integer", "description": "Timeout in milliseconds (max 600000)." }
            },
            "required": ["command"]
        }),
    ),
    web_search: obj_tool(
        "web_search",
        "Search the web with DuckDuckGo and return numbered titles, URLs and snippets.",
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "Search query." },
                "max_results": { "type": "integer", "description": "Number of results (1-10, default 5)." }
            },
            "required": ["query"]
        }),
    ),
    spawn_agent: obj_tool(
        "spawn_agent",
        "Create a new agent in the layer directly below you. You choose its name and task. It starts immediately if a slot is free, otherwise it queues and starts automatically. Returns its id, layer, status and current slots. Delegate aggressively whenever free slots exist.",
        json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "Unique display name for the new agent (e.g. 'Auth Scout')." },
                "task": { "type": "string", "description": "Complete, self-contained task description for the new agent." },
                "context": { "type": "string", "description": "Optional extra context, files, findings or constraints." }
            },
            "required": ["name", "task"]
        }),
    ),
    list_agents: obj_tool(
        "list_agents",
        "Show the agent family tree with ids, names, layers, statuses, tasks and current global slot usage. Use this to find agents to message or check on progress.",
        json!({
            "type": "object",
            "properties": {
                "scope": {
                    "type": "string",
                    "enum": ["session", "all"],
                    "description": "'session' (default) shows your session tree; 'all' lists every agent across all sessions."
                },
                "show_tasks": { "type": "boolean", "description": "Include task snippets (default true)." }
            }
        }),
    ),
    send_message: obj_tool(
        "send_message",
        "Send an asynchronous message to another agent in the round table. Address by name or id. Replies arrive in your inbox as user messages. Layer 1 agents may message TO; lower layers cannot message TO directly (use escalate_to_to or message their layer 1 ancestor). TO may only message layer 1 agents directly.",
        json!({
            "type": "object",
            "properties": {
                "to": { "type": "string", "description": "Recipient agent name or id." },
                "message": { "type": "string", "description": "Message content." }
            },
            "required": ["to", "message"]
        }),
    ),
    escalate_to_to: obj_tool(
        "escalate_to_to",
        "Escalate a message toward TO through your layer 1 ancestor. If you are layer 1 this sends directly to TO; lower layers send to their layer 1 ancestor, who is responsible for relaying to TO.",
        json!({
            "type": "object",
            "properties": {
                "message": { "type": "string", "description": "What TO needs to know or decide." }
            },
            "required": ["message"]
        }),
    ),
    wait_for_agents: obj_tool(
        "wait_for_agents",
        "Wait until the given agents finish (status idle/error/cancelled) or until you receive a new message, whichever comes first. Defaults to your direct children when targets are omitted. Returns their statuses and results. Max timeout 300000ms.",
        json!({
            "type": "object",
            "properties": {
                "targets": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "Agent names or ids to wait for. Omit to wait for your direct children."
                },
                "timeout_ms": { "type": "integer", "description": "Maximum wait in milliseconds (default 120000, max 300000)." }
            }
        }),
    ),
    cancel_agent: obj_tool(
        "cancel_agent",
        "Cancel a running/queued descendant agent (and optionally its whole subtree). Cancelled agents can no longer run. Cancelling stops an agent but leaves it in the agent map as cancelled; pass dismiss: true (aliases: retire, done) to also remove a finished or no-longer-needed subagent from the live agent map once it is cancelled.",
        json!({
            "type": "object",
            "properties": {
                "target": { "type": "string", "description": "Descendant agent name or id." },
                "subtree": { "type": "boolean", "description": "Also cancel all descendants of the target." },
                "dismiss": { "type": "boolean", "description": "Also remove the agent from the live agent map once it is cancelled (use when a subagent is finished or no longer needed)." }
            },
            "required": ["target"]
        }),
    ),
    recall: obj_tool(
        "recall",
        "Search the session's archived transcript (R6 lossless RAG): everything compaction dropped and every log entry that scrolled off the ring is stored verbatim and is retrievable here. Lexical BM25 search with a char-3-gram fallback, offline and deterministic. Returns the verbatim archived text with speaker, message index range and timestamps.",
        json!({
            "type": "object",
            "properties": {
                "query": { "type": "string", "description": "What to look for (terms, a phrase, a file name, an id)." },
                "limit": { "type": "integer", "description": "Maximum hits to return (1-20, default 5)." },
                "agent": { "type": "string", "description": "Restrict to one agent: its name or its id (case-insensitive). Omit for the whole session." },
                "before": { "type": "integer", "description": "Only hits whose newest timestamp is at or before this unix-ms value." }
            },
            "required": ["query"]
        }),
    ),
});

fn creator_tools() -> Vec<ChatToolDef> {
    vec![
        obj_tool(
            "create_skill",
            "Create a reusable skill as a SKILL.md file in the shared library. The skill is listed in every agent's system prompt and can be read by any agent. Only TO and layer 1 agents may create skills.",
            json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Short skill name." },
                    "description": { "type": "string", "description": "One-line description of when to use it." },
                    "instructions": { "type": "string", "description": "Full markdown instructions (SKILL.md content)." }
                },
                "required": ["name", "description", "instructions"]
            }),
        ),
        obj_tool(
            "create_tool",
            "Create a custom executable tool in the shared library. The tool receives its arguments as JSON on stdin and in $INCEPTION_TOOL_ARGS and must print its result to stdout. It becomes callable by your agent on its next step and by all agents after creation. Only TO and layer 1 agents may create tools.",
            json!({
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Tool name: letters, digits, underscore, dash; must start with a letter or underscore (e.g. 'fetch_json')."
                    },
                    "description": { "type": "string", "description": "What the tool does and when to use it." },
                    "parameters": {
                        "type": "object",
                        "description": "JSON Schema object describing the tool's arguments (type: 'object', properties, required)."
                    },
                    "script": { "type": "string", "description": "Executable script source." },
                    "interpreter": {
                        "type": "string",
                        "enum": ["bash", "python", "node", "powershell"],
                        "description": "Interpreter to run the script (default 'bash'). On Windows, prefer 'powershell' or 'python'."
                    }
                },
                "required": ["name", "description", "parameters", "script"]
            }),
        ),
    ]
}

fn to_tools() -> Vec<ChatToolDef> {
    vec![
        obj_tool(
            "read_agent_md",
            "Read one of the underlying agent prompt MD files (to.md for TO, layer1.md for layer 1 agents, layer.md for layer 2+ agents). TO only.",
            json!({
                "type": "object",
                "properties": {
                    "file": { "type": "string", "enum": ["to.md", "layer1.md", "layer.md"] }
                },
                "required": ["file"]
            }),
        ),
        obj_tool(
            "update_agent_md",
            "Replace the content of an underlying agent prompt MD file (to.md, layer1.md, layer.md). Only TO may edit these files. Changes take effect on every agent's next turn.",
            json!({
                "type": "object",
                "properties": {
                    "file": { "type": "string", "enum": ["to.md", "layer1.md", "layer.md"] },
                    "content": { "type": "string", "description": "Complete new markdown content." }
                },
                "required": ["file", "content"]
            }),
        ),
    ]
}

pub fn is_orchestration_tool(name: &str) -> bool {
    matches!(
        name,
        "spawn_agent"
            | "list_agents"
            | "send_message"
            | "escalate_to_to"
            | "wait_for_agents"
            | "cancel_agent"
            | "create_skill"
            | "create_tool"
            | "read_agent_md"
            | "update_agent_md"
    )
}

pub fn is_creator_tool(name: &str) -> bool {
    matches!(name, "create_skill" | "create_tool")
}

pub fn is_to_only_tool(name: &str) -> bool {
    matches!(name, "read_agent_md" | "update_agent_md")
}

pub fn base_tool_defs(layer: i64, custom_tools: Vec<ChatToolDef>) -> Vec<ChatToolDef> {
    let b = &*BASE_TOOLS;
    let mut defs = vec![
        b.read.clone(),
        b.write.clone(),
        b.shell.clone(),
        b.web_search.clone(),
        b.spawn_agent.clone(),
        b.list_agents.clone(),
        b.send_message.clone(),
        b.escalate_to_to.clone(),
        b.wait_for_agents.clone(),
        b.cancel_agent.clone(),
        b.recall.clone(),
    ];
    if layer == 0 {
        defs.extend(creator_tools());
        defs.extend(to_tools());
    } else if layer == 1 {
        defs.extend(creator_tools());
    }
    defs.extend(custom_tools);
    defs
}

// ---------------------------------------------------------------------------
// Built-in tool execution
// ---------------------------------------------------------------------------

fn json_str(args: &Value, key: &str) -> Option<String> {
    args.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn json_num(args: &Value, key: &str) -> Option<f64> {
    args.get(key).and_then(|v| v.as_f64())
}

fn arg_present(args: &Value, key: &str) -> bool {
    matches!(args.get(key), Some(Value::Number(_)))
}

pub fn exec_read(args: &Value, cwd: &str) -> Result<String, String> {
    let path = match json_str(args, "path") {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("read: 'path' is required".to_string()),
    };
    let full = resolve_tool_path(cwd, &path)?;
    let meta = std::fs::metadata(&full).map_err(|e| format!("read: {}", e))?;
    if meta.is_dir() {
        return Err(format!(
            "read: '{}' is a directory; use shell (ls) or a file path",
            path
        ));
    }
    let raw = std::fs::read(&full).map_err(|e| format!("read: {}", e))?;
    let mut text = String::from_utf8_lossy(&raw).to_string();
    let mut note = String::new();
    let has_range = arg_present(args, "offset") || arg_present(args, "limit");
    if has_range {
        let lines: Vec<String> = split_lines_js(&text).into_iter().map(|x| x.to_string()).collect();
        let total = lines.len() as i64;
        let offset = json_num(args, "offset").unwrap_or(1.0);
        let start = (offset.floor() as i64).max(1);
        let limit_arg = json_num(args, "limit").unwrap_or(0.0).floor() as i64;
        let limit = if limit_arg > 0 {
            limit_arg
        } else {
            total - start + 1
        };
        let from = (start - 1).max(0) as usize;
        let to = ((start - 1 + limit).max(0) as usize).min(lines.len());
        let slice: Vec<String> = if from < to && from < lines.len() {
            lines[from..to].to_vec()
        } else {
            Vec::new()
        };
        text = slice.join("\n");
        note = if !slice.is_empty() {
            format!("[lines {}-{} of {}]", start, start + slice.len() as i64 - 1, total)
        } else {
            format!(
                "[no lines returned: offset {} is past end of file ({} lines)]",
                start, total
            )
        };
    }
    let char_len = text.chars().count();
    if char_len > OUTPUT_LIMIT {
        let omitted = char_len - OUTPUT_LIMIT;
        let prefix: String = text.chars().take(OUTPUT_LIMIT).collect();
        text = format!(
            "{}\n…[truncated {} chars; use offset/limit or shell tools to read more]",
            prefix, omitted
        );
    }
    if !note.is_empty() {
        Ok(format!("{}\n{}", note, text))
    } else {
        Ok(text)
    }
}

fn split_lines_js(text: &str) -> Vec<&str> {
    // JS split(/\r?\n/) — keeps empty trailing line.
    let mut out: Vec<&str> = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\n' {
            let end = if i > start && bytes[i - 1] == b'\r' { i - 1 } else { i };
            out.push(&text[start..end]);
            start = i + 1;
        }
        i += 1;
    }
    out.push(&text[start..]);
    out
}

pub fn exec_write(args: &Value, cwd: &str) -> Result<String, String> {
    let path = match json_str(args, "path") {
        Some(p) if !p.trim().is_empty() => p,
        _ => return Err("write: 'path' is required".to_string()),
    };
    let content = match args.get("content") {
        Some(Value::String(s)) => s.clone(),
        _ => return Err("write: 'content' must be a string".to_string()),
    };
    let full = resolve_tool_path(cwd, &path)?;
    let p = Path::new(&full);
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("write: {}", e))?;
    }
    std::fs::write(p, content.as_bytes()).map_err(|e| format!("write: {}", e))?;
    Ok(format!("Wrote {} bytes to {}", content.as_bytes().len(), full))
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

const POWERSHELL_ARGS: [&str; 5] = ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden"];

fn utf16le_base64(s: &str) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(s.len() * 2);
    for unit in s.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn powershell_encoded_args(command: &str) -> Vec<String> {
    let prelude =
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding; ";
    let encoded = utf16le_base64(&format!("{}{}", prelude, command));
    let mut args: Vec<String> = POWERSHELL_ARGS.iter().map(|s| s.to_string()).collect();
    args.push("-EncodedCommand".to_string());
    args.push(encoded);
    args
}

fn shell_basename(value: &str) -> String {
    let trimmed = value.trim();
    let base = trimmed
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(trimmed)
        .to_ascii_lowercase();
    if let Some(stripped) = base.strip_suffix(".exe") {
        stripped.to_string()
    } else {
        base
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Other,
}

pub fn current_platform() -> Platform {
    if cfg!(windows) {
        Platform::Windows
    } else {
        Platform::Other
    }
}

/// Build the argv used by the `shell` tool (uses the process environment override).
pub fn build_shell_command(command: &str) -> Vec<String> {
    let override_val = std::env::var("INCEPTION_SHELL")
        .map(|v| v.trim().to_string())
        .unwrap_or_default();
    build_shell_command_with(command, current_platform(), &override_val)
}

pub fn build_shell_command_with(command: &str, platform: Platform, override_val: &str) -> Vec<String> {
    if platform == Platform::Windows {
        if override_val.is_empty() {
            let mut v = vec!["powershell.exe".to_string()];
            v.extend(powershell_encoded_args(command));
            return v;
        }
        match shell_basename(override_val).as_str() {
            "cmd" => vec!["cmd.exe".into(), "/d".into(), "/s".into(), "/c".into(), command.into()],
            "pwsh" => {
                let mut v = vec!["pwsh.exe".to_string()];
                v.extend(powershell_encoded_args(command));
                v
            }
            "powershell" => {
                let mut v = vec!["powershell.exe".to_string()];
                v.extend(powershell_encoded_args(command));
                v
            }
            "bash" => vec!["bash".into(), "-lc".into(), command.into()],
            _ => vec![override_val.to_string(), "-c".into(), command.into()],
        }
    } else {
        if override_val.is_empty() {
            return vec!["bash".into(), "-lc".into(), command.into()];
        }
        let base = shell_basename(override_val);
        if base == "sh" || base == "bash" || base == "zsh" {
            vec![override_val.to_string(), "-lc".into(), command.into()]
        } else {
            vec![override_val.to_string(), "-c".into(), command.into()]
        }
    }
}

pub struct ShellResult {
    pub output: String,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub aborted: bool,
}

fn env_value(env: &BTreeMap<String, String>, name: &str) -> String {
    env.get(name).map(|v| v.trim().to_string()).unwrap_or_default()
}

fn process_env_map() -> BTreeMap<String, String> {
    std::env::vars().collect()
}

fn path_env(env: &BTreeMap<String, String>) -> Option<String> {
    env.get("PATH")
        .or_else(|| env.get("Path"))
        .or_else(|| env.get("path"))
        .cloned()
}

fn which_in_env(name: &str, env: &BTreeMap<String, String>) -> Option<String> {
    let path = path_env(env)?;
    for dir in std::env::split_paths(&path) {
        let candidates = if cfg!(windows) {
            vec![dir.join(format!("{}.exe", name)), dir.join(name)]
        } else {
            vec![dir.join(name)]
        };
        for cand in candidates {
            if cand.is_file() {
                return Some(cand.to_string_lossy().to_string());
            }
        }
    }
    None
}

/// Build the argv used to run a custom library tool with its declared interpreter.
pub fn build_interpreter_command(tool: &LibraryTool) -> Result<Vec<String>, String> {
    let env = process_env_map();
    let platform = current_platform();
    let interpreter = tool.meta.interpreter;
    let script = tool.meta.script_path.clone();
    match interpreter {
        ToolInterpreter::Powershell => {
            let ov = env_value(&env, "INCEPTION_POWERSHELL");
            if !ov.is_empty() {
                let mut v = vec![ov];
                v.extend(POWERSHELL_ARGS.iter().map(|s| s.to_string()));
                v.push("-File".into());
                v.push(script);
                return Ok(v);
            }
            if platform == Platform::Windows {
                let exe = if which_in_env("pwsh", &env).is_some() {
                    "pwsh.exe"
                } else {
                    "powershell.exe"
                };
                let mut v = vec![exe.to_string()];
                v.extend(POWERSHELL_ARGS.iter().map(|s| s.to_string()));
                v.push("-File".into());
                v.push(script);
                return Ok(v);
            }
            if which_in_env("pwsh", &env).is_some() {
                let mut v = vec!["pwsh".to_string()];
                v.extend(POWERSHELL_ARGS.iter().map(|s| s.to_string()));
                v.push("-File".into());
                v.push(script);
                return Ok(v);
            }
            Err("powershell interpreter requires PowerShell 7+ (pwsh) on this platform; install pwsh or use python, node, or bash".to_string())
        }
        ToolInterpreter::Python => {
            let ov = env_value(&env, "INCEPTION_PYTHON");
            if !ov.is_empty() {
                return Ok(vec![ov, script]);
            }
            let exe = if platform == Platform::Windows { "python" } else { "python3" };
            Ok(vec![exe.to_string(), script])
        }
        ToolInterpreter::Node => {
            let ov = env_value(&env, "INCEPTION_NODE");
            if !ov.is_empty() {
                return Ok(vec![ov, script]);
            }
            Ok(vec!["node".to_string(), script])
        }
        ToolInterpreter::Bash => {
            let ov = env_value(&env, "INCEPTION_BASH");
            if !ov.is_empty() {
                return Ok(vec![ov, script]);
            }
            if platform == Platform::Windows {
                if which_in_env("bash", &env).is_some() {
                    return Ok(vec!["bash".to_string(), script]);
                }
                return Err("bash interpreter not available on Windows; use python, node, or powershell".to_string());
            }
            Ok(vec!["bash".to_string(), script])
        }
    }
}

fn kill_child_tree(child: &mut std::process::Child) {
    #[cfg(windows)]
    {
        let pid = child.id();
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
}

fn spawn_capture(
    mut cmd: Command,
    timeout_ms: u64,
    abort: Option<Arc<AtomicBool>>,
) -> Result<(String, String, Option<i32>, bool, bool), String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (out_tx, out_rx) = mpsc::channel::<String>();
    let (err_tx, err_rx) = mpsc::channel::<String>();
    let out_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stdout {
            let mut buf: Vec<u8> = Vec::new();
            let _ = r.read_to_end(&mut buf);
            s = String::from_utf8_lossy(&buf).to_string();
        }
        let _ = out_tx.send(s);
    });
    let err_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stderr {
            let mut buf: Vec<u8> = Vec::new();
            let _ = r.read_to_end(&mut buf);
            s = String::from_utf8_lossy(&buf).to_string();
        }
        let _ = err_tx.send(s);
    });

    let start = Instant::now();
    let mut timed_out = false;
    let mut aborted = false;
    let mut exit_code: Option<i32> = None;
    loop {
        if let Some(flag) = &abort {
            if flag.load(Ordering::SeqCst) {
                aborted = true;
                kill_child_tree(&mut child);
                break;
            }
        }
        if start.elapsed() >= Duration::from_millis(timeout_ms) {
            timed_out = true;
            kill_child_tree(&mut child);
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    if timed_out || aborted {
        let _ = child.wait();
    }
    let grace = if timed_out || aborted {
        Duration::from_millis(150)
    } else {
        Duration::from_secs(3600)
    };
    let out = out_rx.recv_timeout(grace).unwrap_or_default();
    let err = err_rx.recv_timeout(grace).unwrap_or_default();
    let _ = out_handle.join();
    let _ = err_handle.join();
    Ok((out, err, exit_code, timed_out, aborted))
}

pub fn exec_shell(args: &Value, cwd: &str, abort: Option<Arc<AtomicBool>>) -> Result<ShellResult, String> {
    let command = match json_str(args, "command") {
        Some(c) if !c.trim().is_empty() => c,
        _ => return Err("shell: 'command' is required".to_string()),
    };
    let timeout_ms = {
        let raw = json_num(args, "timeout_ms").unwrap_or(120_000.0).floor() as i64;
        raw.clamp(1000, 600_000) as u64
    };
    let argv = build_shell_command(&command);
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).current_dir(cwd);
    let (mut stdout, mut stderr, exit_code, timed_out, aborted) = match spawn_capture(cmd, timeout_ms, abort) {
        Ok(r) => r,
        Err(e) => return Err(format!("shell: failed to start {}: {}", argv[0], e)),
    };
    let out_len = stdout.chars().count();
    if out_len > SHELL_OUTPUT_LIMIT {
        let prefix: String = stdout.chars().take(SHELL_OUTPUT_LIMIT).collect();
        stdout = format!("{}\n…[stdout truncated {} chars]", prefix, out_len - SHELL_OUTPUT_LIMIT);
    }
    let err_len = stderr.chars().count();
    if err_len > SHELL_OUTPUT_LIMIT {
        let prefix: String = stderr.chars().take(SHELL_OUTPUT_LIMIT).collect();
        stderr = format!("{}\n…[stderr truncated {} chars]", prefix, err_len - SHELL_OUTPUT_LIMIT);
    }
    if aborted {
        stderr.push_str("\n[cancelled]");
    } else if timed_out {
        stderr.push_str(&format!("\n[timed out after {}ms]", timeout_ms));
    }
    let code_label = match exit_code {
        Some(c) => c.to_string(),
        None => "null".to_string(),
    };
    let mut parts = vec![format!("exit_code: {}", code_label)];
    if !stdout.is_empty() {
        parts.push(format!("stdout:\n{}", stdout));
    }
    if !stderr.is_empty() {
        parts.push(format!("stderr:\n{}", stderr));
    }
    Ok(ShellResult {
        output: parts.join("\n"),
        exit_code,
        timed_out,
        aborted,
    })
}

// ---------------------------------------------------------------------------
// Web search
// ---------------------------------------------------------------------------

static TAG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"<[^>]+>").unwrap());
static HEX_ENTITY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"&#x([0-9a-fA-F]+);").unwrap());
static DEC_ENTITY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"&#(\d+);").unwrap());
static WS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());
static ANCHOR_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)<a\b([^>]*)>([\s\S]*?)</a>").unwrap());
static CLASS_ATTR_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)\bclass\s*=\s*['"]([^'"]*)['"]"#).unwrap());
static HREF_ATTR_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"(?i)\bhref\s*=\s*['"]([^'"]+)['"]"#).unwrap());
static SNIP_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r#"(?i)<td\b[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)</td>"#).unwrap()
});

pub fn decode_html(s: &str) -> String {
    let no_tags = TAG_RE.replace_all(s, "");
    let hex = HEX_ENTITY_RE.replace_all(&no_tags, |caps: &regex::Captures| {
        u32::from_str_radix(&caps[1], 16)
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string())
            .unwrap_or_default()
    });
    let dec = DEC_ENTITY_RE.replace_all(&hex, |caps: &regex::Captures| {
        caps[1]
            .parse::<u32>()
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string())
            .unwrap_or_default()
    });
    let named = dec
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#x27;", "'")
        .replace("&#39;", "'")
        .replace("&apos;", "'");
    WS_RE.replace_all(&named, " ").trim().to_string()
}

pub struct SearchResult {
    pub title: String,
    pub url: String,
    pub snippet: String,
}

pub fn parse_duckduckgo_lite(html: &str, max_results: usize) -> Vec<SearchResult> {
    let mut links: Vec<(String, String)> = Vec::new();
    for caps in ANCHOR_RE.captures_iter(html) {
        let attrs = &caps[1];
        let class_match = match CLASS_ATTR_RE.captures(attrs) {
            Some(c) => c[1].to_string(),
            None => continue,
        };
        if !class_match.split_whitespace().any(|c| c == "result-link") {
            continue;
        }
        let href_match = match HREF_ATTR_RE.captures(attrs) {
            Some(c) => c[1].to_string(),
            None => continue,
        };
        let mut url = href_match;
        if url.starts_with("//") {
            url = format!("https:{}", url);
        }
        let title = decode_html(&caps[2]);
        if !title.is_empty() || !url.is_empty() {
            links.push((url, title));
        }
    }
    let mut snippets: Vec<String> = Vec::new();
    for caps in SNIP_RE.captures_iter(html) {
        snippets.push(decode_html(&caps[1]));
    }
    let mut out = Vec::new();
    for (i, (url, title)) in links.into_iter().enumerate() {
        if out.len() >= max_results {
            break;
        }
        out.push(SearchResult {
            title,
            url,
            snippet: snippets.get(i).cloned().unwrap_or_default(),
        });
    }
    out
}

pub fn exec_web_search(args: &Value, abort: Option<Arc<AtomicBool>>) -> Result<String, String> {
    let query = match json_str(args, "query") {
        Some(q) if !q.trim().is_empty() => q,
        _ => return Err("web_search: 'query' is required".to_string()),
    };
    let max_results = (json_num(args, "max_results").unwrap_or(5.0).floor() as i64).clamp(1, 10) as usize;
    let endpoint = std::env::var("INCEPTION_SEARCH_ENDPOINT")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://lite.duckduckgo.com/lite/".to_string());
    let agent = crate::net::agent_builder()
        .timeout_connect(Duration::from_secs(10))
        .timeout_read(Duration::from_secs(20))
        .timeout_write(Duration::from_secs(10))
        .build();
    let form = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("q", &query)
        .finish();
    let resp = agent
        .post(&endpoint)
        .set("Content-Type", "application/x-www-form-urlencoded")
        .set(
            "User-Agent",
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        )
        .set("Accept", "text/html,application/xhtml+xml")
        .send_string(&form);
    let resp = match resp {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            let status_text = r.status_text().to_string();
            let body = read_lossy(r.into_reader());
            let snippet: String = body.chars().take(200).collect();
            return Err(format!("web_search: HTTP {} {} {}", code, status_text, snippet));
        }
        Err(ureq::Error::Transport(t)) => {
            if abort.as_ref().map(|a| a.load(Ordering::SeqCst)).unwrap_or(false) {
                return Err("web_search: aborted".to_string());
            }
            return Err(format!(
                "web_search: request failed: {}",
                t.message().unwrap_or("network error")
            ));
        }
    };
    if abort.as_ref().map(|a| a.load(Ordering::SeqCst)).unwrap_or(false) {
        return Err("web_search: aborted".to_string());
    }
    let html = read_lossy(resp.into_reader());
    let results = parse_duckduckgo_lite(&html, max_results);
    if results.is_empty() {
        return Ok(format!("No results found for: {}", query));
    }
    Ok(results
        .iter()
        .enumerate()
        .map(|(i, r)| format!("{}. {}\n   {}\n   {}", i + 1, r.title, r.url, r.snippet))
        .collect::<Vec<_>>()
        .join("\n\n"))
}

fn read_lossy<R: Read>(mut r: R) -> String {
    let mut buf: Vec<u8> = Vec::new();
    let _ = r.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).to_string()
}

// ---------------------------------------------------------------------------
// Custom library tool execution
// ---------------------------------------------------------------------------

pub struct CustomToolContext {
    pub cwd: String,
    pub agent_id: String,
    pub agent_name: String,
    pub layer: i64,
    pub session_id: String,
}

pub struct CustomToolResult {
    pub output: String,
    pub exit_code: Option<i32>,
}

pub fn exec_custom_tool(
    tool: &LibraryTool,
    args: &Value,
    ctx: &CustomToolContext,
    abort: Option<Arc<AtomicBool>>,
) -> Result<CustomToolResult, String> {
    let argv = build_interpreter_command(tool)?;
    let arg_json = serde_json::to_string(args).unwrap_or_else(|_| "{}".to_string());
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .current_dir(&ctx.cwd)
        .env("INCEPTION_TOOL_ARGS", &arg_json)
        .env("INCEPTION_AGENT_NAME", &ctx.agent_name)
        .env("INCEPTION_AGENT_ID", &ctx.agent_id)
        .env("INCEPTION_LAYER", ctx.layer.to_string())
        .env("INCEPTION_SESSION_ID", &ctx.session_id)
        .env("INCEPTION_CWD", &ctx.cwd)
        .env("PYTHONUTF8", "1")
        .env("PYTHONIOENCODING", "utf-8");
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("custom tool '{}' failed to start: {}", tool.meta.name, e))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(arg_json.as_bytes());
    }
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (out_tx, out_rx) = mpsc::channel::<String>();
    let (err_tx, err_rx) = mpsc::channel::<String>();
    let out_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stdout {
            let mut buf: Vec<u8> = Vec::new();
            let _ = r.read_to_end(&mut buf);
            s = String::from_utf8_lossy(&buf).to_string();
        }
        let _ = out_tx.send(s);
    });
    let err_handle = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut r) = stderr {
            let mut buf: Vec<u8> = Vec::new();
            let _ = r.read_to_end(&mut buf);
            s = String::from_utf8_lossy(&buf).to_string();
        }
        let _ = err_tx.send(s);
    });
    let start = Instant::now();
    let mut timed_out = false;
    let mut exit_code: Option<i32> = None;
    loop {
        if let Some(flag) = &abort {
            if flag.load(Ordering::SeqCst) {
                kill_child_tree(&mut child);
                break;
            }
        }
        if start.elapsed() >= Duration::from_secs(60) {
            timed_out = true;
            kill_child_tree(&mut child);
            break;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
            Err(_) => break,
        }
    }
    if timed_out {
        let _ = child.wait();
    }
    let grace = if timed_out {
        Duration::from_millis(150)
    } else {
        Duration::from_secs(3600)
    };
    let out = out_rx.recv_timeout(grace).unwrap_or_default();
    let err = err_rx.recv_timeout(grace).unwrap_or_default();
    let _ = out_handle.join();
    let _ = err_handle.join();
    let mut parts: Vec<String> = Vec::new();
    if exit_code != Some(0) {
        let code_label = match exit_code {
            Some(c) => c.to_string(),
            None => "null".to_string(),
        };
        parts.push(format!(
            "[exit_code: {}{}]",
            code_label,
            if timed_out { ", timed out" } else { "" }
        ));
    }
    if !out.is_empty() {
        parts.push(out);
    }
    if !err.is_empty() {
        parts.push(format!("stderr:\n{}", err));
    }
    let joined = parts.join("\n");
    let output = if joined.is_empty() { "(no output)".to_string() } else { joined };
    Ok(CustomToolResult {
        output: truncate_output(&output, OUTPUT_LIMIT),
        exit_code,
    })
}

pub fn exec_recall(args: &Value, session_id: &str) -> String {
    let query = json_str(args, "query").unwrap_or_default();
    let opts = RagSearchOptions {
        limit: json_num(args, "limit").map(|f| f.floor() as i64),
        agent: json_str(args, "agent"),
        before: json_num(args, "before").map(|f| f as i64),
    };
    let res = rag_search(session_id, &query, &opts);
    format_recall_result(&res)
}

#[allow(dead_code)]
fn _used(_: fn(u32) -> usize, _: &str) -> String {
    format!("{}{}", char_width('a' as u32), path_to_string(&PathBuf::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_tools_by_layer() {
        assert_eq!(base_tool_defs(0, vec![]).len(), 15);
        assert_eq!(base_tool_defs(1, vec![]).len(), 13);
        assert_eq!(base_tool_defs(2, vec![]).len(), 11);
        let names: Vec<String> = base_tool_defs(0, vec![]).iter().map(|t| t.function.name.clone()).collect();
        assert!(names.contains(&"read_agent_md".to_string()));
        assert!(names.contains(&"recall".to_string()));
    }

    #[test]
    fn shell_commands() {
        let c = build_shell_command_with("echo hi", Platform::Other, "");
        assert_eq!(c, vec!["bash", "-lc", "echo hi"]);
        let c = build_shell_command_with("echo hi", Platform::Windows, "");
        assert_eq!(c[0], "powershell.exe");
        assert!(c.contains(&"-EncodedCommand".to_string()));
        let c = build_shell_command_with("echo hi", Platform::Windows, "cmd.exe");
        assert_eq!(c, vec!["cmd.exe", "/d", "/s", "/c", "echo hi"]);
    }

    #[test]
    fn ddg_parser() {
        let html = r#"<a rel="nofollow" href="//duckduckgo.com/l/?uddg=x" class='result-link'>Hello &amp; world</a>
        <td class='result-snippet'>Snippet <b>here</b></td>"#;
        let res = parse_duckduckgo_lite(html, 5);
        assert_eq!(res.len(), 1);
        assert_eq!(res[0].title, "Hello & world");
        assert_eq!(res[0].url, "https://duckduckgo.com/l/?uddg=x");
        assert_eq!(res[0].snippet, "Snippet here");
    }

    #[test]
    fn read_write_roundtrip() {
        let dir = std::env::temp_dir().join(format!("inception-tools-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let cwd = dir.to_string_lossy().to_string();
        let out = exec_write(&json!({"path": "sub/a.txt", "content": "one\ntwo\nthree"}), &cwd).unwrap();
        assert!(out.starts_with("Wrote 13 bytes"));
        let text = exec_read(&json!({"path": "sub/a.txt", "offset": 2, "limit": 1}), &cwd).unwrap();
        assert_eq!(text, "[lines 2-2 of 3]\ntwo");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
