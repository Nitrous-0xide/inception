//! INCEPTION CLI entry point (mirrors src/cli.ts at v0.1.20).

use std::collections::HashMap;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::config::{ensure_dirs, get_paths};
use crate::daemon::{start_daemon, DaemonOptions};
use crate::endpoint::{read_endpoint_file, DaemonEndpointFile};
use crate::print::{run_print, PrintOptions};
use crate::protocol::{RpcClient, RpcEndpoint};
use crate::tui::{run_tui, TuiOptions};
use crate::types::{SessionSnapshot, SlotsInfo};
use crate::update::{is_progress_quiet, maybe_self_update, ProgressOutputOptions, SelfUpdateOptions};
use crate::version::VERSION;

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliCommand {
    Tui,
    Print,
    Daemon,
    MaxAgents,
    Sessions,
    Help,
    Version,
}

#[derive(Clone, Debug)]
pub struct CliArgs {
    pub command: CliCommand,
    pub text: Option<String>,
    pub resume: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub wait_agents: bool,
    pub timeout_ms: Option<i64>,
    pub daemon_action: Option<String>,
    pub max_agents_arg: Option<String>,
    pub json: bool,
}

impl Default for CliArgs {
    fn default() -> Self {
        CliArgs {
            command: CliCommand::Tui,
            text: None,
            resume: None,
            cwd: None,
            title: None,
            wait_agents: true,
            timeout_ms: None,
            daemon_action: None,
            max_agents_arg: None,
            json: false,
        }
    }
}

static NEG_DIGITS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^-\d+$").unwrap());

fn parse_js_int(s: &str) -> Option<f64> {
    // Mimic Number.parseInt(s, 10): optional sign + leading digits.
    let t = s.trim_start();
    let mut chars = t.chars().peekable();
    let mut sign = 1.0f64;
    match chars.peek() {
        Some('-') => {
            sign = -1.0;
            chars.next();
        }
        Some('+') => {
            chars.next();
        }
        _ => {}
    }
    let mut digits = String::new();
    while let Some(&c) = chars.peek() {
        if c.is_ascii_digit() {
            digits.push(c);
            chars.next();
        } else {
            break;
        }
    }
    if digits.is_empty() {
        return None;
    }
    digits.parse::<f64>().ok().map(|n| n * sign)
}

pub fn parse_args(argv: &[String]) -> CliArgs {
    let mut args = CliArgs::default();
    let mut rest: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "-h" || a == "--help" {
            args.command = CliCommand::Help;
            return args;
        }
        if a == "-v" || a == "--version" {
            args.command = CliCommand::Version;
            return args;
        }
        if a == "-p" || a == "--print" || a == "--prompt" {
            args.command = CliCommand::Print;
            i += 1;
            args.text = Some(argv.get(i).cloned().unwrap_or_default());
            i += 1;
            continue;
        }
        if a == "--resume" || a == "--session" || a == "-s" {
            i += 1;
            args.resume = Some(argv.get(i).cloned().unwrap_or_default());
            i += 1;
            continue;
        }
        if a == "--cwd" || a == "-C" {
            i += 1;
            args.cwd = Some(argv.get(i).cloned().unwrap_or_default());
            i += 1;
            continue;
        }
        if a == "--title" {
            i += 1;
            args.title = Some(argv.get(i).cloned().unwrap_or_default());
            i += 1;
            continue;
        }
        if a == "--wait-agents" {
            args.wait_agents = true;
            i += 1;
            continue;
        }
        if a == "--no-wait-agents" {
            args.wait_agents = false;
            i += 1;
            continue;
        }
        if a == "--timeout" {
            i += 1;
            let raw = argv.get(i).cloned().unwrap_or_default();
            args.timeout_ms = parse_js_int(&raw).map(|n| n as i64);
            i += 1;
            continue;
        }
        if a == "--json" {
            args.json = true;
            i += 1;
            continue;
        }
        if a == "daemon" {
            args.command = CliCommand::Daemon;
            i += 1;
            args.daemon_action = Some(argv.get(i).cloned().unwrap_or_else(|| "run".to_string()));
            i += 1;
            continue;
        }
        if a == "maxagents" || a == "/maxagents" {
            args.command = CliCommand::MaxAgents;
            if let Some(next) = argv.get(i + 1) {
                if !next.starts_with('-') || NEG_DIGITS_RE.is_match(next) {
                    i += 1;
                    args.max_agents_arg = Some(argv[i].clone());
                }
            }
            i += 1;
            continue;
        }
        if a == "sessions" {
            args.command = CliCommand::Sessions;
            i += 1;
            continue;
        }
        if a == "print" || a == "ask" {
            args.command = CliCommand::Print;
            i += 1;
            args.text = Some(argv.get(i).cloned().unwrap_or_default());
            i += 1;
            continue;
        }
        if a.starts_with('-') {
            i += 1;
            continue;
        }
        rest.push(a.to_string());
        i += 1;
    }
    if args.command == CliCommand::Tui && !rest.is_empty() && args.text.is_none() {
        args.command = CliCommand::Print;
        args.text = Some(rest.join(" "));
    }
    args
}

pub fn help_text() -> String {
    format!(
        "inception {} — layered, autonomous, high-concurrency agent harness

USAGE
  inception [options]                 open the TUI with a new session
  inception --resume <sessionId>      open the TUI on an existing session
  inception -p \"<message>\" [options]  one-shot: talk to TO, wait for completion, print
  inception maxagents [N]             show or set the global concurrent agent cap
  inception sessions                  list sessions (use --json for machine output)
  inception daemon [run|start|stop|status]

PROVIDERS & MODELS
  inception providers [list]                     list built-in + custom providers
  inception providers add <name> --url <route>   add a custom OpenAI-compatible route;
        [--key KEY | --key-env VAR]              auto-detects models from <route>/models
        [--model MODEL_ID] [--no-detect]         or use --model to add by model id directly
        [--header \"Name: Value\"]... [--no-use]
  inception providers use <name> [--model ID|auto] [--key KEY] [--url ROUTE]
  inception providers detect --url <route> [--key KEY]   detect models without saving
  inception providers remove <name>              remove a custom provider / override
  inception models [provider] [--refresh] [--json]       list models for a provider
  inception model [model-id|auto]                show or set the active model id

OPTIONS
  -C, --cwd <dir>        working directory for the session (default: current dir)
      --title <text>     session title
      --timeout <ms>     print-mode timeout (default 600000)
      --no-wait-agents   print mode returns as soon as TO's turn ends
      --json             JSON output for sessions/maxagents
  -h, --help             show this help
  -v, --version          show version

TUI KEYS
  Enter                  send message to TO (or run a /command)
  /maxagents [N]         show or change the global concurrent agent limit
  /help                  list commands
  /select <name>         view an agent's conversation
  /cancel <name>         interrupt TO's current run or cancel an agent
  /sessions              list sessions
  /quit                  exit the UI (daemon and agents keep running)
  Tab / Shift-Tab        switch pane focus / previous agent
  Up / Down              scroll chat or select an agent on the map
  Ctrl+B                 show or hide the agent map
  Ctrl+E                 inspect tool groups (arrows select, Ctrl+E toggles, Esc exits)
  PgUp / PgDn            scroll the conversation (one page)
  Ctrl+A                 full-screen agent map
  Full-screen map         Arrows pan · + / - zoom · 0 reset viewport
  Ctrl+T                 collapse thinking/tool calls
  Ctrl+U                 clear input + images
  Ctrl+V                 paste an image from the clipboard
  Ctrl+L                 redraw the screen
  Ctrl+C                 detach/exit
",
        VERSION
    )
}

fn write_out(s: &str) {
    let mut out = std::io::stdout();
    let _ = out.write_all(s.as_bytes());
    let _ = out.flush();
}

fn write_err(s: &str) {
    let mut err = std::io::stderr();
    let _ = err.write_all(s.as_bytes());
    let _ = err.flush();
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn js_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn js_num_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() };
    }
    if n == 0.0 {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 9.007199254740992e15 {
        return format!("{}", n as i64);
    }
    format!("{}", n)
}

fn value_to_js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => js_num_to_string(n.as_f64().unwrap_or(0.0)),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

fn jstr(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(other) => value_to_js_string(other),
    }
}

fn jstr_or(v: Option<&Value>, fallback: &str) -> String {
    if js_truthy(v) {
        value_to_js_string(v.unwrap())
    } else {
        fallback.to_string()
    }
}

fn pretty(v: &Value) -> String {
    format!("{}\n", serde_json::to_string_pretty(v).unwrap_or_else(|_| "null".into()))
}

fn num_field(v: &Value, key: &str) -> f64 {
    v.get(key)
        .map(|x| match x {
            Value::Number(n) => n.as_f64().unwrap_or(0.0),
            Value::String(s) => s.trim().parse::<f64>().unwrap_or(0.0),
            Value::Bool(b) => {
                if *b {
                    1.0
                } else {
                    0.0
                }
            }
            _ => 0.0,
        })
        .filter(|f| f.is_finite())
        .unwrap_or(0.0)
}

fn pad_end(s: &str, width: usize) -> String {
    let len = s.chars().count();
    if len >= width {
        s.to_string()
    } else {
        format!("{}{}", s, " ".repeat(width - len))
    }
}

fn pad_start(s: &str, width: usize) -> String {
    let len = s.chars().count();
    if len >= width {
        s.to_string()
    } else {
        format!("{}{}", " ".repeat(width - len), s)
    }
}

fn to_rpc_endpoint(ep: &DaemonEndpointFile) -> RpcEndpoint {
    if ep.transport == "tcp" {
        RpcEndpoint::Tcp {
            host: ep.host.clone().unwrap_or_else(|| "127.0.0.1".to_string()),
            port: ep.port.unwrap_or(0),
            token: ep.token.clone(),
        }
    } else {
        let path = ep
            .socket_path
            .clone()
            .unwrap_or_else(|| get_paths().socket_file);
        RpcEndpoint::Unix {
            path,
            token: ep.token.clone(),
        }
    }
}

fn try_connect(timeout_ms: u64) -> Option<Arc<RpcClient>> {
    let ep = read_endpoint_file();
    let target: Option<RpcEndpoint> = if let Some(ep) = ep {
        Some(to_rpc_endpoint(&ep))
    } else if !cfg!(windows) {
        let paths = get_paths();
        if Path::new(&paths.socket_file).exists() {
            Some(RpcEndpoint::Unix {
                path: paths.socket_file,
                token: None,
            })
        } else {
            None
        }
    } else {
        None
    };
    let target = target?;
    RpcClient::connect(&target, timeout_ms).ok()
}

fn ensure_daemon() -> Result<Arc<RpcClient>, String> {
    if let Some(existing) = try_connect(400) {
        return Ok(existing);
    }
    let paths = ensure_dirs();
    let log_file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&paths.log_file)
        .ok();
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&exe);
    cmd.arg("--daemon").stdin(Stdio::null());
    match &log_file {
        Some(f) => {
            let out = f.try_clone().map(Stdio::from).unwrap_or_else(|_| Stdio::null());
            let err = f.try_clone().map(Stdio::from).unwrap_or_else(|_| Stdio::null());
            cmd.stdout(out).stderr(err);
        }
        None => {
            cmd.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000 | 0x0000_0008 | 0x0000_0200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                extern "C" {
                    fn setsid() -> i32;
                }
                let _ = setsid();
                Ok(())
            });
        }
    }
    let spawned = cmd.spawn();
    drop(log_file);
    if spawned.is_err() {
        // Fall through to the retry loop / error message just like Bun.spawn throwing?
        // TS would throw out of ensureDaemon; but retrying is harmless.
    }
    for _ in 0..100 {
        std::thread::sleep(Duration::from_millis(100));
        if let Some(client) = try_connect(300) {
            return Ok(client);
        }
    }
    let log_tail = std::fs::read_to_string(&paths.log_file)
        .map(|s| {
            let chars: Vec<char> = s.chars().collect();
            let start = chars.len().saturating_sub(1200);
            chars[start..].iter().collect::<String>()
        })
        .unwrap_or_default();
    let tail_part = if !log_tail.is_empty() {
        format!("\n--- daemon log tail ---\n{}", log_tail)
    } else {
        String::new()
    };
    Err(format!(
        "Could not start the INCEPTION daemon.\nSee {}{}",
        paths.log_file, tail_part
    ))
}

fn print_slots(slots: Option<&Value>, max: f64) {
    let max_s = js_num_to_string(max);
    let s = slots.cloned().unwrap_or_else(|| json!({}));
    let running = num_field(&s, "running");
    let queued = num_field(&s, "queued");
    let total = num_field(&s, "totalAgents");
    let sessions = num_field(&s, "sessions");
    let free = (max - running).max(0.0);
    write_out(&format!(
        "max agents: {}\nrunning: {}/{}  queued: {}  free: {}  total agents: {}  sessions: {}\n",
        max_s,
        js_num_to_string(running),
        max_s,
        js_num_to_string(queued),
        js_num_to_string(free),
        js_num_to_string(total),
        js_num_to_string(sessions)
    ));
}

fn cmd_max_agents(client: &Arc<RpcClient>, arg: Option<&str>, json_out: bool) -> i32 {
    if arg.is_none() {
        match client.call("maxagents.get", None, None) {
            Ok(res) => {
                if json_out {
                    write_out(&pretty(&res));
                } else {
                    let max = num_field(&res, "max");
                    print_slots(res.get("slots"), max);
                }
                return 0;
            }
            Err(err) => {
                write_out(&format!("Error: {}\n", err));
                return 1;
            }
        }
    }
    let arg = arg.unwrap();
    let parsed = parse_js_int(arg);
    let valid = match parsed {
        Some(n) => {
            n.is_finite()
                && n >= 0.0
                && js_num_to_string(n) == arg.trim()
        }
        None => false,
    };
    if !valid {
        write_out(&format!(
            "Invalid value \"{}\". Usage: inception maxagents <non-negative integer>\n",
            arg
        ));
        return 1;
    }
    let n = parsed.unwrap();
    match client.call("maxagents.set", Some(json!({"max": n})), None) {
        Ok(res) => {
            if json_out {
                write_out(&pretty(&res));
            } else {
                let max = num_field(&res, "max");
                write_out(&format!("max agents set to {}\n", js_num_to_string(max)));
                print_slots(res.get("slots"), max);
            }
            0
        }
        Err(err) => {
            write_out(&format!("Error: {}\n", err));
            1
        }
    }
}

fn cmd_sessions(client: &Arc<RpcClient>, json_out: bool) -> i32 {
    let res = match client.call("session.list", None, None) {
        Ok(r) => r,
        Err(err) => {
            write_out(&format!("Error: {}\n", err));
            return 1;
        }
    };
    if json_out {
        write_out(&pretty(&res));
        return 0;
    }
    let sessions = res
        .get("sessions")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    if sessions.is_empty() {
        write_out("No sessions yet. Run `inception` to start one.\n");
        return 0;
    }
    let slots = res.get("slots").cloned().unwrap_or_else(|| json!({}));
    let max_agents = num_field(&res, "maxAgents");
    write_out(&format!(
        "Sessions ({}) — slots {}/{} running, {} queued:\n",
        sessions.len(),
        js_num_to_string(num_field(&slots, "running")),
        js_num_to_string(max_agents),
        js_num_to_string(num_field(&slots, "queued"))
    ));
    for s in &sessions {
        let sess = s.get("session").cloned().unwrap_or_else(|| json!({}));
        let updated_at = num_field(&sess, "updatedAt");
        let age = (((now_ms() as f64) - updated_at) / 1000.0).round().max(0.0);
        write_out(&format!(
            "  {}  \"{}\"  agents={} running={} queued={}  cwd={}  updated {}s ago\n",
            jstr(sess.get("id")),
            jstr(sess.get("title")),
            js_num_to_string(num_field(s, "agentCount")),
            js_num_to_string(num_field(s, "running")),
            js_num_to_string(num_field(s, "queued")),
            jstr(sess.get("cwd")),
            js_num_to_string(age)
        ));
    }
    0
}

// ---------------------------------------------------------------------------
// Sub-argument parsing (providers / models / model)
// ---------------------------------------------------------------------------

#[derive(Default, Debug)]
struct SubArgs {
    positionals: Vec<String>,
    flags: HashMap<String, Value>,
    headers: Option<Vec<String>>,
}

const VALUE_FLAGS: [&str; 11] = [
    "url",
    "base-url",
    "key",
    "api-key",
    "key-env",
    "api-key-env",
    "env",
    "model",
    "header",
    "name",
    "provider",
];

fn parse_sub_args(tokens: &[String]) -> Result<SubArgs, String> {
    let mut out = SubArgs::default();
    let mut headers: Vec<String> = Vec::new();
    let mut i = 0usize;
    while i < tokens.len() {
        let t = tokens[i].as_str();
        if t == "--help" || t == "-h" {
            out.flags.insert("help".to_string(), Value::Bool(true));
            i += 1;
            continue;
        }
        if t == "--json" {
            out.flags.insert("json".to_string(), Value::Bool(true));
            i += 1;
            continue;
        }
        if t == "--use" {
            out.flags.insert("use".to_string(), Value::Bool(true));
            i += 1;
            continue;
        }
        if t == "--no-use" {
            out.flags.insert("use".to_string(), Value::Bool(false));
            i += 1;
            continue;
        }
        if t == "--no-detect" {
            out.flags.insert("detect".to_string(), Value::Bool(false));
            i += 1;
            continue;
        }
        if t == "--detect" {
            out.flags.insert("detect".to_string(), Value::Bool(true));
            i += 1;
            continue;
        }
        if t == "--refresh" {
            out.flags.insert("refresh".to_string(), Value::Bool(true));
            i += 1;
            continue;
        }
        if let Some(rest) = t.strip_prefix("--") {
            let (mut name, mut val): (String, Option<String>) = match rest.find('=') {
                Some(eq) => (rest[..eq].to_string(), Some(rest[eq + 1..].to_string())),
                None => (rest.to_string(), None),
            };
            if val.is_none() {
                if VALUE_FLAGS.contains(&name.as_str()) {
                    i += 1;
                    match tokens.get(i) {
                        Some(v) => val = Some(v.clone()),
                        None => return Err(format!("Missing value for --{}", name)),
                    }
                } else {
                    out.flags.insert(name, Value::Bool(true));
                    i += 1;
                    continue;
                }
            }
            if name == "header" {
                headers.push(val.unwrap_or_default());
                i += 1;
                continue;
            }
            if name == "base-url" {
                name = "url".to_string();
            } else if name == "api-key" {
                name = "key".to_string();
            } else if name == "api-key-env" || name == "env" {
                name = "key-env".to_string();
            }
            out.flags.insert(name, Value::String(val.unwrap_or_default()));
            i += 1;
            continue;
        }
        out.positionals.push(t.to_string());
        i += 1;
    }
    out.headers = if headers.is_empty() { None } else { Some(headers) };
    Ok(out)
}

fn flag_str<'a>(flags: &'a HashMap<String, Value>, name: &str) -> Option<&'a str> {
    match flags.get(name) {
        Some(Value::String(s)) => Some(s.as_str()),
        _ => None,
    }
}

fn flag_is(flags: &HashMap<String, Value>, name: &str, b: bool) -> bool {
    matches!(flags.get(name), Some(Value::Bool(v)) if *v == b)
}

fn cmd_providers(tokens: &[String]) -> i32 {
    let parsed = match parse_sub_args(tokens) {
        Ok(p) => p,
        Err(err) => {
            write_out(&format!("Fatal: Error: {}\n", err));
            return 1;
        }
    };
    let positionals = parsed.positionals;
    let flags = parsed.flags;
    let headers = parsed.headers;
    if js_truthy(flags.get("help")) {
        write_out(
            &[
                "USAGE",
                "  inception providers [list]",
                "  inception providers add <name> --url <api-route> [--key KEY | --key-env VAR] [--model MODEL_ID|auto] [--header 'Name: Value']... [--no-detect] [--no-use]",
                "  inception providers use <name> [--model MODEL_ID|auto] [--key KEY | --key-env VAR] [--url <api-route>]",
                "  inception providers detect --url <api-route> [--key KEY | --key-env VAR]",
                "  inception providers remove <name>",
                "",
                "Custom routes are OpenAI-compatible base URLs (e.g. https://host/v1). Models are auto-detected",
                "from <route>/models (probing /v1 when needed). Pass --model <id> to add a model id directly",
                "without detection. Use --key-env VAR to read the API key from an environment variable.",
                "",
            ]
            .join("\n"),
        );
        return 0;
    }
    let action = if positionals.is_empty() {
        "list".to_string()
    } else {
        positionals[0].clone()
    };
    let rest_pos: &[String] = if positionals.is_empty() { &[] } else { &positionals[1..] };
    let client = match ensure_daemon() {
        Ok(c) => c,
        Err(err) => {
            write_out(&format!("Fatal: Error: {}\n", err));
            return 1;
        }
    };
    let result = (|| -> i32 {
        if action == "list" || action == "ls" {
            let res = match client.call("providers.list", None, None) {
                Ok(r) => r,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            if js_truthy(flags.get("json")) {
                write_out(&pretty(&res));
                return 0;
            }
            let active = res.get("active").filter(|v| js_truthy(Some(v))).cloned();
            if let Some(active) = active {
                let key_part = if js_truthy(active.get("keySource")) {
                    format!(", key: {}", jstr(active.get("keySource")))
                } else {
                    String::new()
                };
                write_out(&format!(
                    "Active: {} · model {} · {} ({}{})\n",
                    jstr(active.get("provider")),
                    jstr_or(active.get("model"), "(none)"),
                    jstr(active.get("baseUrl")),
                    jstr(active.get("source")),
                    key_part
                ));
            } else {
                write_out("Active: (none configured yet)\n");
            }
            let providers = res
                .get("providers")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            write_out(&format!("Providers ({}):\n", providers.len()));
            for p in &providers {
                let mark = if js_truthy(p.get("active")) { "*" } else { " " };
                let status = if js_truthy(p.get("configured")) {
                    format!("configured ({})", jstr(p.get("keySource")))
                } else {
                    let env_keys = p
                        .get("envKeys")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().map(|x| value_to_js_string(x)).collect::<Vec<_>>())
                        .unwrap_or_default();
                    if !env_keys.is_empty() {
                        format!("not configured (set {})", env_keys.join(" or "))
                    } else {
                        "not configured".to_string()
                    }
                };
                let model_part = if js_truthy(p.get("defaultModel")) {
                    format!(" · model {}", jstr(p.get("defaultModel")))
                } else {
                    String::new()
                };
                let cached = match p.get("cachedModels").and_then(|v| v.as_array()) {
                    Some(a) if !a.is_empty() => format!(" · {} models cached", a.len()),
                    _ => String::new(),
                };
                write_out(&format!(
                    "  {} {} {} {}{}{} · {}\n",
                    mark,
                    pad_end(&jstr(p.get("name")), 14),
                    pad_end(&jstr(p.get("kind")), 7),
                    status,
                    model_part,
                    cached,
                    jstr(p.get("baseUrl"))
                ));
            }
            return 0;
        }
        if action == "add" {
            let name = rest_pos
                .first()
                .cloned()
                .or_else(|| flag_str(&flags, "name").map(|s| s.to_string()))
                .unwrap_or_default();
            if name.is_empty() {
                write_out("Error: provider name is required. Usage: inception providers add <name> --url <api-route> [--model ID]\n");
                return 1;
            }
            let url = flag_str(&flags, "url").unwrap_or("").to_string();
            if url.is_empty() {
                write_out("Error: --url <api-route> is required. Usage: inception providers add <name> --url <api-route> [--key KEY] [--model ID]\n");
                return 1;
            }
            let mut params = Map::new();
            params.insert("name".to_string(), Value::String(name));
            params.insert("url".to_string(), Value::String(url));
            if let Some(h) = &headers {
                params.insert("headers".to_string(), json!(h));
            }
            if let Some(v) = flag_str(&flags, "key") {
                params.insert("key".to_string(), Value::String(v.to_string()));
            }
            if let Some(v) = flag_str(&flags, "key-env") {
                params.insert("keyEnv".to_string(), Value::String(v.to_string()));
            }
            if let Some(v) = flag_str(&flags, "model") {
                params.insert("model".to_string(), Value::String(v.to_string()));
            }
            if flag_is(&flags, "detect", false) {
                params.insert("detect".to_string(), Value::Bool(false));
            }
            if flag_is(&flags, "use", false) {
                params.insert("use".to_string(), Value::Bool(false));
            }
            let res = match client.call("providers.add", Some(Value::Object(params)), None) {
                Ok(r) => r,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            if js_truthy(flags.get("json")) {
                write_out(&pretty(&res));
                return 0;
            }
            let active_txt = if js_truthy(res.get("active")) {
                "added and activated"
            } else {
                "added"
            };
            let detected = res.get("detected").cloned().unwrap_or(Value::Null);
            let detected_s = if detected.is_null() { "undefined".to_string() } else { value_to_js_string(&detected) };
            let live = if js_truthy(Some(&detected)) { " (live)" } else { "" };
            write_out(&format!(
                "Provider \"{}\" {} · {}\nDetected: {} model(s){} · selected model: {}\n",
                jstr(res.get("provider")),
                active_txt,
                jstr(res.get("baseUrl")),
                detected_s,
                live,
                jstr_or(res.get("model"), "(none)")
            ));
            if js_truthy(res.get("warning")) {
                write_out(&format!("Warning: {}\n", jstr(res.get("warning"))));
            }
            let models = res
                .get("models")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            if !models.is_empty() {
                let shown: Vec<String> = models
                    .iter()
                    .take(15)
                    .map(value_to_js_string)
                    .collect();
                let more = if models.len() > shown.len() {
                    format!(
                        " … (+{} more; run 'inception models {}')",
                        models.len() - shown.len(),
                        jstr(res.get("provider"))
                    )
                } else {
                    String::new()
                };
                write_out(&format!("Models: {}{}\n", shown.join(", "), more));
            }
            return 0;
        }
        if action == "use" {
            let name = rest_pos
                .first()
                .cloned()
                .or_else(|| flag_str(&flags, "name").map(|s| s.to_string()))
                .unwrap_or_default();
            if name.is_empty() {
                write_out("Error: provider name is required. Usage: inception providers use <name> [--model ID|auto]\n");
                return 1;
            }
            let mut params = Map::new();
            params.insert("name".to_string(), Value::String(name));
            if let Some(h) = &headers {
                params.insert("headers".to_string(), json!(h));
            }
            if let Some(v) = flag_str(&flags, "model") {
                params.insert("model".to_string(), Value::String(v.to_string()));
            }
            if let Some(v) = flag_str(&flags, "key") {
                params.insert("key".to_string(), Value::String(v.to_string()));
            }
            if let Some(v) = flag_str(&flags, "key-env") {
                params.insert("keyEnv".to_string(), Value::String(v.to_string()));
            }
            if let Some(v) = flag_str(&flags, "url") {
                params.insert("url".to_string(), Value::String(v.to_string()));
            }
            let res = match client.call("providers.use", Some(Value::Object(params)), None) {
                Ok(r) => r,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            if js_truthy(flags.get("json")) {
                write_out(&pretty(&res));
                return 0;
            }
            write_out(&format!(
                "Active provider: {} · model {} · {} ({}, key: {})\n",
                jstr(res.get("provider")),
                jstr(res.get("model")),
                jstr(res.get("baseUrl")),
                jstr(res.get("source")),
                jstr(res.get("keySource"))
            ));
            if res.get("keyConfigured") == Some(&Value::Bool(false)) {
                write_out(&format!(
                    "Note: no API key resolved yet for \"{}\". Set the provider's env var or pass --key/--key-env.\n",
                    jstr(res.get("provider"))
                ));
            }
            return 0;
        }
        if action == "remove" || action == "rm" {
            let name = rest_pos
                .first()
                .cloned()
                .or_else(|| flag_str(&flags, "name").map(|s| s.to_string()))
                .unwrap_or_default();
            if name.is_empty() {
                write_out("Error: provider name is required. Usage: inception providers remove <name>\n");
                return 1;
            }
            let res = match client.call("providers.remove", Some(json!({"name": name})), None) {
                Ok(r) => r,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            if js_truthy(flags.get("json")) {
                write_out(&pretty(&res));
            } else {
                let remains = if js_truthy(res.get("presetRemains")) {
                    " The built-in preset is still available."
                } else {
                    ""
                };
                write_out(&format!(
                    "Removed provider override \"{}\".{}\n",
                    jstr(res.get("removed")),
                    remains
                ));
            }
            return 0;
        }
        if action == "detect" {
            let url = flag_str(&flags, "url").unwrap_or("").to_string();
            if url.is_empty() {
                write_out("Error: --url <api-route> is required. Usage: inception providers detect --url <api-route> [--key KEY]\n");
                return 1;
            }
            let mut params = Map::new();
            params.insert("url".to_string(), Value::String(url));
            if let Some(h) = &headers {
                params.insert("headers".to_string(), json!(h));
            }
            if let Some(v) = flag_str(&flags, "key") {
                params.insert("key".to_string(), Value::String(v.to_string()));
            }
            if let Some(v) = flag_str(&flags, "key-env") {
                params.insert("keyEnv".to_string(), Value::String(v.to_string()));
            }
            let res = match client.call("providers.detect", Some(Value::Object(params)), None) {
                Ok(r) => r,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            if js_truthy(flags.get("json")) {
                write_out(&pretty(&res));
                return 0;
            }
            write_out(&format!("Route: {}\n", jstr(res.get("baseUrl"))));
            let models = res
                .get("models")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let rec = if js_truthy(res.get("recommended")) {
                format!(" · recommended: {}", jstr(res.get("recommended")))
            } else {
                String::new()
            };
            write_out(&format!(
                "Detected {} model(s){}\n",
                models.len(),
                rec
            ));
            for m in &models {
                write_out(&format!("  - {}\n", value_to_js_string(m)));
            }
            return 0;
        }
        write_out(&format!(
            "Unknown providers action \"{}\". Run 'inception providers --help'.\n",
            action
        ));
        1
    })();
    client.close();
    result
}

fn cmd_models(tokens: &[String]) -> i32 {
    let parsed = match parse_sub_args(tokens) {
        Ok(p) => p,
        Err(err) => {
            write_out(&format!("Fatal: Error: {}\n", err));
            return 1;
        }
    };
    let flags = parsed.flags;
    let headers = parsed.headers;
    if js_truthy(flags.get("help")) {
        write_out("Usage: inception models [provider] [--refresh] [--url <api-route>] [--key KEY] [--json]\n");
        return 0;
    }
    let client = match ensure_daemon() {
        Ok(c) => c,
        Err(err) => {
            write_out(&format!("Fatal: Error: {}\n", err));
            return 1;
        }
    };
    let result = (|| -> i32 {
        let mut params = Map::new();
        if let Some(h) = &headers {
            params.insert("headers".to_string(), json!(h));
        }
        if let Some(p) = parsed.positionals.first() {
            if !p.is_empty() {
                params.insert("provider".to_string(), Value::String(p.clone()));
            }
        }
        if js_truthy(flags.get("refresh")) {
            params.insert("refresh".to_string(), Value::Bool(true));
        }
        if let Some(v) = flag_str(&flags, "url") {
            params.insert("url".to_string(), Value::String(v.to_string()));
        }
        if let Some(v) = flag_str(&flags, "key") {
            params.insert("key".to_string(), Value::String(v.to_string()));
        }
        if let Some(v) = flag_str(&flags, "key-env") {
            params.insert("keyEnv".to_string(), Value::String(v.to_string()));
        }
        let res = match client.call("models.list", Some(Value::Object(params)), None) {
            Ok(r) => r,
            Err(err) => {
                write_out(&format!("Error: {}\n", err));
                return 1;
            }
        };
        if js_truthy(flags.get("json")) {
            write_out(&pretty(&res));
            return 0;
        }
        write_out(&format!(
            "Provider: {} · {} · source: {}\n",
            jstr(res.get("provider")),
            jstr(res.get("baseUrl")),
            jstr(res.get("source"))
        ));
        if js_truthy(res.get("warning")) {
            write_out(&format!("Warning: {}\n", jstr(res.get("warning"))));
        }
        if js_truthy(res.get("recommended")) {
            write_out(&format!("Recommended: {}\n", jstr(res.get("recommended"))));
        }
        let models = res
            .get("models")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        write_out(&format!("Models ({}):\n", models.len()));
        let recommended = res.get("recommended").cloned().unwrap_or(Value::Null);
        for (i, m) in models.iter().enumerate() {
            let ms = value_to_js_string(m);
            let star = if!recommended.is_null() && recommended == *m { "  *" } else { "" };
            write_out(&format!(
                "  {}. {}{}\n",
                pad_start(&(i + 1).to_string(), 3),
                ms,
                star
            ));
        }
        0
    })();
    client.close();
    result
}

fn cmd_model(tokens: &[String]) -> i32 {
    let parsed = match parse_sub_args(tokens) {
        Ok(p) => p,
        Err(err) => {
            write_out(&format!("Fatal: Error: {}\n", err));
            return 1;
        }
    };
    let flags = parsed.flags;
    if js_truthy(flags.get("help")) {
        write_out("Usage: inception model [model-id|auto] [--json]\n");
        return 0;
    }
    let client = match ensure_daemon() {
        Ok(c) => c,
        Err(err) => {
            write_out(&format!("Fatal: Error: {}\n", err));
            return 1;
        }
    };
    let result = (|| -> i32 {
        let id = parsed.positionals.first().cloned().unwrap_or_default();
        if id.is_empty() {
            let res = match client.call("model.get", None, None) {
                Ok(r) => r,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            if js_truthy(flags.get("json")) {
                write_out(&pretty(&res));
                return 0;
            }
            write_out(&format!(
                "provider: {}\nmodel: {}\nbaseUrl: {}\nsource: {}\nkey: {}\n",
                jstr_or(res.get("provider"), "(none)"),
                jstr_or(res.get("model"), "(none)"),
                jstr_or(res.get("baseUrl"), "(none)"),
                jstr_or(res.get("source"), "unknown"),
                jstr_or(res.get("keySource"), "unknown")
            ));
            return 0;
        }
        let res = match client.call("model.set", Some(json!({"model": id})), None) {
            Ok(r) => r,
            Err(err) => {
                write_out(&format!("Error: {}\n", err));
                return 1;
            }
        };
        if js_truthy(flags.get("json")) {
            write_out(&pretty(&res));
            return 0;
        }
        let prov = if js_truthy(res.get("provider")) {
            format!(" (provider {})", jstr(res.get("provider")))
        } else {
            String::new()
        };
        let det = if js_truthy(res.get("detected")) {
            format!(" · auto-detected from {} models", jstr(res.get("detected")))
        } else {
            String::new()
        };
        write_out(&format!(
            "Active model set to {}{}{}\n",
            jstr(res.get("model")),
            prov,
            det
        ));
        0
    })();
    client.close();
    result
}

fn describe_endpoint() -> String {
    let ep = read_endpoint_file();
    match ep {
        None => get_paths().socket_file,
        Some(ep) => {
            if ep.transport == "tcp" {
                format!(
                    "tcp {}:{}",
                    ep.host.unwrap_or_else(|| "127.0.0.1".to_string()),
                    ep.port.map(|p| p.to_string()).unwrap_or_else(|| "undefined".to_string())
                )
            } else {
                format!(
                    "unix {}",
                    ep.socket_path.unwrap_or_else(|| get_paths().socket_file)
                )
            }
        }
    }
}

fn cmd_daemon(args: &CliArgs) -> i32 {
    let action = args
        .daemon_action
        .clone()
        .unwrap_or_else(|| "run".to_string());
    let paths = ensure_dirs();
    if action == "run" || action == "foreground" {
        match start_daemon(DaemonOptions::default()) {
            Ok(handle) => {
                write_out(&format!(
                    "INCEPTION daemon running (pid {}) on {}\n",
                    std::process::id(),
                    describe_endpoint()
                ));
                handle.wait_stopped();
                return 0;
            }
            Err(err) => {
                write_out(&format!("Fatal: Error: {}\n", err));
                return 1;
            }
        }
    }
    if action == "start" {
        match ensure_daemon() {
            Ok(client) => {
                client.close();
                write_out(&format!(
                    "INCEPTION daemon is running on {}\n",
                    describe_endpoint()
                ));
                return 0;
            }
            Err(err) => {
                write_out(&format!("Fatal: Error: {}\n", err));
                return 1;
            }
        }
    }
    if action == "status" {
        let client = match try_connect(400) {
            Some(c) => c,
            None => {
                write_out("INCEPTION daemon is not running.\n");
                return 1;
            }
        };
        let res = client.call("ping", None, None);
        client.close();
        match res {
            Ok(res) => {
                if args.json {
                    write_out(&pretty(&res));
                } else {
                    write_out(&format!(
                        "INCEPTION daemon is running: {}\n",
                        serde_json::to_string(&res).unwrap_or_else(|_| "null".into())
                    ));
                }
                0
            }
            Err(err) => {
                write_out(&format!("Error: {}\n", err));
                1
            }
        }
    } else if action == "stop" {
        let client = match try_connect(400) {
            Some(c) => c,
            None => {
                write_out("INCEPTION daemon is not running.\n");
                return 0;
            }
        };
        let _ = client.call("daemon.stop", Some(json!({})), Some(3000));
        client.close();
        for _ in 0..60 {
            std::thread::sleep(Duration::from_millis(100));
            match try_connect(150) {
                None => {
                    write_out("INCEPTION daemon stopped.\n");
                    return 0;
                }
                Some(again) => again.close(),
            }
        }
        write_out(&format!(
            "Daemon did not stop in time; check {} or kill the pid in {}.\n",
            paths.log_file, paths.pid_file
        ));
        1
    } else {
        write_out(&format!(
            "Unknown daemon action \"{}\". Use run|start|stop|status.\n",
            action
        ));
        1
    }
}

fn norm_version(v: &str) -> String {
    let t = v.trim();
    let t = t
        .strip_prefix('v')
        .or_else(|| t.strip_prefix('V'))
        .unwrap_or(t);
    t.to_string()
}

fn stop_idle_outdated_daemon(new_version: Option<&str>) {
    let ep = match read_endpoint_file() {
        Some(ep) => ep,
        None => return,
    };
    let target = to_rpc_endpoint(&ep);
    let client = match RpcClient::connect(&target, 400) {
        Ok(c) => c,
        Err(_) => return,
    };
    let ping = client.call("ping", Some(json!({})), Some(700));
    if let Ok(ping) = ping {
        let daemon_ver = match ping.get("version") {
            Some(v) if !v.is_null() => value_to_js_string(v),
            _ => String::new(),
        };
        if let Some(nv) = new_version {
            if !daemon_ver.is_empty() && norm_version(&daemon_ver) != norm_version(nv) {
                let slots = ping.get("slots").cloned().unwrap_or_else(|| json!({}));
                let running = num_field(&slots, "running");
                let queued = num_field(&slots, "queued");
                if running == 0.0 && queued == 0.0 {
                    let _ = client.call("daemon.stop", Some(json!({})), Some(800));
                    client.close();
                    for _ in 0..25 {
                        std::thread::sleep(Duration::from_millis(80));
                        match try_connect(120) {
                            None => break,
                            Some(again) => again.close(),
                        }
                    }
                    return;
                } else if !is_progress_quiet() {
                    write_err(&format!(
                        "inception: daemon v{} is still running (busy) — new features need it restarted; it will exit when idle\n",
                        norm_version(&daemon_ver)
                    ));
                }
            }
        }
    }
    client.close();
}

fn run_self_update(raw_args: &[String]) -> Option<i32> {
    let res = match std::panic::catch_unwind(|| {
        maybe_self_update(&SelfUpdateOptions {
            standalone: None,
            exe_path: None,
            version: None,
            progress: ProgressOutputOptions::default(),
        })
    }) {
        Ok(r) => r,
        Err(_) => return None,
    };
    if !res.updated {
        return None;
    }
    let exe_path = match &res.exe_path {
        Some(p) if !p.is_empty() => p.clone(),
        _ => return None,
    };
    if !res.already_cached.unwrap_or(false) && !is_progress_quiet() {
        write_err(&format!(
            "inception: updated to v{} — restarting\n",
            res.version.clone().unwrap_or_else(|| "latest".to_string())
        ));
    }
    stop_idle_outdated_daemon(res.version.as_deref());
    let mut cmd = Command::new(&exe_path);
    cmd.args(raw_args)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .env(
            "INCEPTION_JUST_UPDATED",
            res.version.clone().unwrap_or_else(|| "1".to_string()),
        );
    match cmd.spawn() {
        Ok(mut child) => match child.wait() {
            Ok(status) => Some(status.code().unwrap_or(1)),
            Err(_) => Some(1),
        },
        Err(err) => {
            write_err(&format!(
                "inception: could not restart after update: {}\n",
                err
            ));
            None
        }
    }
}

fn session_call_params(args: &CliArgs) -> Value {
    let mut params = Map::new();
    if let Some(cwd) = &args.cwd {
        params.insert("cwd".to_string(), Value::String(cwd.clone()));
    }
    if let Some(title) = &args.title {
        params.insert("title".to_string(), Value::String(title.clone()));
    }
    Value::Object(params)
}

fn parse_snapshot(res: Value) -> Result<SessionSnapshot, String> {
    serde_json::from_value::<SessionSnapshot>(res).map_err(|e| format!("invalid session snapshot: {}", e))
}

pub fn main_with_args(raw_args: Vec<String>) -> i32 {
    let first = raw_args.first().map(|s| s.as_str());
    if first != Some("--daemon") && first != Some("__daemon") {
        if let Some(code) = run_self_update(&raw_args) {
            return code;
        }
    }
    if first == Some("--daemon") || first == Some("__daemon") {
        return match start_daemon(DaemonOptions::default()) {
            Ok(handle) => {
                handle.wait_stopped();
                0
            }
            Err(err) => {
                write_out(&format!("Fatal: Error: {}\n", err));
                1
            }
        };
    }
    if first == Some("providers") || first == Some("provider") {
        return cmd_providers(&raw_args[1..]);
    }
    if first == Some("models") {
        return cmd_models(&raw_args[1..]);
    }
    if first == Some("model") {
        return cmd_model(&raw_args[1..]);
    }
    let args = parse_args(&raw_args);
    match args.command {
        CliCommand::Help => {
            write_out(&help_text());
            return 0;
        }
        CliCommand::Version => {
            write_out(&format!("inception {}\n", VERSION));
            return 0;
        }
        CliCommand::Daemon => return cmd_daemon(&args),
        _ => {}
    }

    let client = match ensure_daemon() {
        Ok(c) => c,
        Err(err) => {
            write_out(&format!("{}\n", err));
            return 1;
        }
    };

    let result = (|| -> i32 {
        if args.command == CliCommand::MaxAgents {
            return cmd_max_agents(&client, args.max_agents_arg.as_deref(), args.json);
        }
        if args.command == CliCommand::Sessions {
            return cmd_sessions(&client, args.json);
        }
        if args.command == CliCommand::Print {
            let text = args.text.clone().unwrap_or_default();
            if text.trim().is_empty() {
                write_out("Error: print mode needs a message, e.g. inception -p \"What should I build?\"\n");
                return 1;
            }
            let snapshot_res = if let Some(resume) = &args.resume {
                client.call("session.attach", Some(json!({"sessionId": resume})), None)
            } else {
                client.call("session.create", Some(session_call_params(&args)), None)
            };
            let snapshot = match snapshot_res.and_then(parse_snapshot) {
                Ok(s) => s,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    return 1;
                }
            };
            let code = run_print(
                &client,
                &PrintOptions {
                    session_id: snapshot.session.id.clone(),
                    root_agent_id: snapshot.session.root_agent_id.clone(),
                    text,
                    wait_agents: args.wait_agents,
                    timeout_ms: args.timeout_ms,
                    stdout: None,
                    stderr: None,
                },
            );
            client.close();
            return code;
        }

        // Default: interactive TUI.
        let snapshot = if let Some(resume) = &args.resume {
            match client
                .call("session.attach", Some(json!({"sessionId": resume})), None)
                .and_then(parse_snapshot)
            {
                Ok(s) => s,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    client.close();
                    return 1;
                }
            }
        } else {
            match client
                .call("session.create", Some(session_call_params(&args)), None)
                .and_then(parse_snapshot)
            {
                Ok(s) => s,
                Err(err) => {
                    write_out(&format!("Error: {}\n", err));
                    client.close();
                    return 1;
                }
            }
        };
        let sid = snapshot.session.id.clone();
        run_tui(TuiOptions {
            session_id: sid,
            client: client.clone(),
            initial: snapshot,
        });
        client.close();
        0
    })();
    result
}

pub fn main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    main_with_args(args)
}
