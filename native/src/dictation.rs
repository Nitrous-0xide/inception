//! Built-in voice dictation for INCEPTION. Mirrors src/dictation.ts at v0.1.20.

use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;

use crate::types::ClientState;

pub const DICTATION_ENV: &str = "INCEPTION_DICTATION";
pub const DICTATION_CMD_ENV: &str = "INCEPTION_DICTATION_CMD";
pub const DICTATION_CTRL_BYTE: u8 = 0x07;
pub const DICTATION_CSI_ALIASES: [&str; 2] = ["\x1b[9;5u", "\x1b[27;5;9~"];
pub const DICTATION_BANNER: &str = "listening… speak now (Esc cancels)";
pub const DICTATION_LISTEN_MS: i64 = 15_000;
pub const DICTATION_TIMEOUT_MS: i64 = 30_000;

pub const DICTATION_EXIT_ENGINE: i32 = 2;
pub const DICTATION_EXIT_NO_RECOGNIZER: i32 = 3;
pub const DICTATION_EXIT_NO_MICROPHONE: i32 = 4;
pub const DICTATION_EXIT_RECOGNIZE: i32 = 5;
pub const DICTATION_EXIT_TIMED_OUT: i32 = 124;
pub const DICTATION_EXIT_MISSING: i32 = 127;

pub fn is_dictation_csi_alias(seq: &str) -> bool {
    DICTATION_CSI_ALIASES.contains(&seq)
}

#[derive(Clone, Debug, Default)]
pub struct DictationRunResult {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
    pub missing: bool,
}

pub type KillFn = Arc<dyn Fn() + Send + Sync>;

pub struct DictationRunControl {
    pub timeout_ms: i64,
    pub on_spawn: Option<Arc<dyn Fn(KillFn) + Send + Sync>>,
}

pub type DictationRunner =
    Arc<dyn Fn(&[String], &DictationRunControl) -> DictationRunResult + Send + Sync>;

pub type DictationEnv = HashMap<String, String>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DictationResolution {
    pub enabled: bool,
    pub command: Option<Vec<String>>,
    pub reason: &'static str,
}

const TRUTHY: &[&str] = &["1", "on", "true", "yes", "force", "enabled"];
const FALSY: &[&str] = &["0", "off", "false", "no", "none", "disabled"];

pub fn is_truthy_flag(v: Option<&str>) -> bool {
    match v {
        Some(s) => TRUTHY.contains(&s.trim().to_lowercase().as_str()),
        None => false,
    }
}

pub fn is_falsy_flag(v: Option<&str>) -> bool {
    match v {
        Some(s) => FALSY.contains(&s.trim().to_lowercase().as_str()),
        None => false,
    }
}

pub fn split_argv(cmd: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    let mut has = false;
    for ch in cmd.chars() {
        if ch == '"' {
            quoted = !quoted;
            has = true;
            continue;
        }
        if !quoted && ch.is_whitespace() {
            if has || !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
                has = false;
            }
            continue;
        }
        cur.push(ch);
        has = true;
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out.into_iter().filter(|s| !s.is_empty()).collect()
}

pub fn current_platform() -> &'static str {
    if cfg!(windows) {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

pub fn env_map() -> HashMap<String, String> {
    std::env::vars().collect()
}

pub fn resolve_dictation(env: &HashMap<String, String>, platform: &str) -> DictationResolution {
    let raw_flag = env.get(DICTATION_ENV).map(|s| s.as_str());
    if is_falsy_flag(raw_flag) {
        return DictationResolution {
            enabled: false,
            command: None,
            reason: "off",
        };
    }
    let command = match env.get(DICTATION_CMD_ENV) {
        Some(cmd) => split_argv(cmd),
        None => Vec::new(),
    };
    if !command.is_empty() {
        return DictationResolution {
            enabled: true,
            command: Some(command),
            reason: "override",
        };
    }
    if platform != "win32" {
        return DictationResolution {
            enabled: false,
            command: None,
            reason: "unsupported-platform",
        };
    }
    DictationResolution {
        enabled: true,
        command: None,
        reason: "on",
    }
}

#[derive(Clone)]
pub struct DictationPlan {
    pub argv: Vec<String>,
    pub parse: fn(&str) -> String,
}

pub fn sapi_script(listen_ms: i64) -> String {
    let ms = listen_ms.max(500);
    let lines: [String; 17] = [
        "$ErrorActionPreference = 'Stop'".to_string(),
        "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }".to_string(),
        "try { Add-Type -AssemblyName System.Speech } catch { [Console]::Error.Write('no System.Speech'); exit 2 }".to_string(),
        "$recs = $null".to_string(),
        "try { $recs = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() } catch { }".to_string(),
        "if ($null -eq $recs -or $recs.Count -le 0) { [Console]::Error.Write('no recognizer'); exit 3 }".to_string(),
        "$engine = $null".to_string(),
        "try {".to_string(),
        "  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($recs[0])".to_string(),
        "  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))".to_string(),
        "} catch { [Console]::Error.Write('engine: ' + $_.Exception.Message); exit 2 }".to_string(),
        "try { $engine.SetInputToDefaultAudioDevice() } catch { [Console]::Error.Write('no microphone: ' + $_.Exception.Message); exit 4 }".to_string(),
        "$result = $null".to_string(),
        format!(
            "try {{ $result = $engine.Recognize([TimeSpan]::FromMilliseconds({})) }} catch {{ [Console]::Error.Write('recognize: ' + $_.Exception.Message); try {{ $engine.Dispose() }} catch {{ }}; exit 5 }}",
            ms
        ),
        "try { $engine.Dispose() } catch { }".to_string(),
        "if ($null -ne $result) { [Console]::Out.Write($result.Text) }".to_string(),
        "exit 0".to_string(),
    ];
    lines.join("\n")
}

pub fn encode_powershell_command(script: &str) -> String {
    let mut bytes: Vec<u8> = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    base64::engine::general_purpose::STANDARD.encode(&bytes)
}

pub fn sapi_dictation_plan(listen_ms: i64) -> DictationPlan {
    let argv = vec![
        "powershell.exe".to_string(),
        "-NoProfile".to_string(),
        "-NonInteractive".to_string(),
        "-Sta".to_string(),
        "-EncodedCommand".to_string(),
        encode_powershell_command(&sapi_script(listen_ms)),
    ];
    DictationPlan {
        argv,
        parse: clean_transcript,
    }
}

static ESC1_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").unwrap());
static ESC2_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b[()][A-Za-z0-9]").unwrap());
static CLIXML_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?s)<Objs.*?</Objs>").unwrap());

fn strip_escapes(text: &str) -> String {
    let a = ESC1_RE.replace_all(text, "");
    ESC2_RE.replace_all(&a, "").to_string()
}

fn strip_powershell_noise(text: &str) -> String {
    let mut out = text.to_string();
    if let Some(start) = out.find("#< CLIXML") {
        let end = out[start..].find("</Objs>").map(|e| start + e);
        out = match end {
            Some(e) => format!("{}{}", &out[..start], &out[e + "</Objs>".len()..]),
            None => out[..start].to_string(),
        };
    }
    CLIXML_RE.replace_all(&out, "").to_string()
}

pub fn clean_transcript(raw: &str) -> String {
    let mut text = raw.strip_prefix('\u{FEFF}').unwrap_or(raw).to_string();
    text = strip_powershell_noise(&text);
    text = strip_escapes(&text);
    let mut norm = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            norm.push('\n');
        } else {
            norm.push(c);
        }
    }
    let mut filtered = String::with_capacity(norm.len());
    for c in norm.chars() {
        let cp = c as u32;
        if cp <= 0x1f || cp == 0x7f {
            if c == '\n' || c == '\t' {
                filtered.push(' ');
            }
        } else {
            filtered.push(c);
        }
    }
    filtered
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn default_dictation_runner(argv: &[String], control: &DictationRunControl) -> DictationRunResult {
    if argv.is_empty() {
        return DictationRunResult {
            code: DICTATION_EXIT_MISSING,
            stdout: String::new(),
            stderr: "empty argv".to_string(),
            missing: true,
        };
    }
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return DictationRunResult {
                code: DICTATION_EXIT_MISSING,
                stdout: String::new(),
                stderr: err.to_string(),
                missing: true,
            };
        }
    };
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let child_arc = Arc::new(Mutex::new(Some(child)));
    let kill_arc = child_arc.clone();
    let kill: KillFn = Arc::new(move || {
        if let Some(c) = kill_arc.lock().as_mut() {
            let _ = c.kill();
        }
    });
    if let Some(cb) = &control.on_spawn {
        cb(kill.clone());
    }
    let timeout = Duration::from_millis(control.timeout_ms.max(1000) as u64);
    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut exit_code: i32 = 1;
    loop {
        let status = {
            let mut guard = child_arc.lock();
            match guard.as_mut() {
                Some(c) => c.try_wait(),
                None => Ok(None),
            }
        };
        match status {
            Ok(Some(st)) => {
                exit_code = st.code().unwrap_or(1);
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill();
                    // Wait briefly for the child to actually exit.
                    for _ in 0..200 {
                        let st = {
                            let mut guard = child_arc.lock();
                            match guard.as_mut() {
                                Some(c) => c.try_wait(),
                                None => Ok(None),
                            }
                        };
                        match st {
                            Ok(Some(s)) => {
                                exit_code = s.code().unwrap_or(1);
                                break;
                            }
                            _ => std::thread::sleep(Duration::from_millis(5)),
                        }
                    }
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                exit_code = 1;
                break;
            }
        }
    }
    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    DictationRunResult {
        code: if timed_out {
            DICTATION_EXIT_TIMED_OUT
        } else {
            exit_code
        },
        stdout,
        stderr: if timed_out {
            format!("timed out after {}ms", control.timeout_ms)
        } else {
            stderr
        },
        missing: false,
    }
}

static RUNNER_OVERRIDE: Lazy<Mutex<Option<DictationRunner>>> = Lazy::new(|| Mutex::new(None));

pub fn set_dictation_runner(runner: Option<DictationRunner>) {
    *RUNNER_OVERRIDE.lock() = runner;
}

pub fn get_dictation_runner() -> DictationRunner {
    if let Some(r) = RUNNER_OVERRIDE.lock().clone() {
        return r;
    }
    Arc::new(default_dictation_runner)
}

#[derive(Clone, Debug, Default)]
pub struct DictationOutcome {
    pub ok: bool,
    pub text: Option<String>,
    pub code: Option<&'static str>,
    pub reason: Option<String>,
}

impl DictationOutcome {
    fn fail(code: &'static str, reason: impl Into<String>) -> Self {
        DictationOutcome {
            ok: false,
            text: None,
            code: Some(code),
            reason: Some(reason.into()),
        }
    }
}

#[derive(Clone, Default)]
pub struct StartDictationOptions {
    pub env: Option<DictationEnv>,
    pub platform: Option<String>,
    pub run: Option<DictationRunner>,
    pub plan: Option<DictationPlan>,
    pub listen_ms: Option<i64>,
    pub timeout_ms: Option<i64>,
}

struct DictationGlobal {
    generation: u64,
    active: bool,
    active_kill: Option<KillFn>,
}

static GLOBAL: Lazy<Mutex<DictationGlobal>> = Lazy::new(|| {
    Mutex::new(DictationGlobal {
        generation: 0,
        active: false,
        active_kill: None,
    })
});

pub fn dictation_active() -> bool {
    GLOBAL.lock().active
}

pub fn reset_dictation() {
    let mut g = GLOBAL.lock();
    g.generation += 1;
    g.active = false;
    g.active_kill = None;
}

fn failure_for(result: &DictationRunResult) -> (&'static str, String) {
    if result.missing {
        return ("missing", "dictation: no speech engine on this platform".to_string());
    }
    if result.code == DICTATION_EXIT_TIMED_OUT {
        return ("timeout", "dictation: timed out".to_string());
    }
    if result.code == DICTATION_EXIT_NO_RECOGNIZER {
        return ("engine", "dictation: no speech recogniser installed".to_string());
    }
    if result.code == DICTATION_EXIT_NO_MICROPHONE {
        return ("engine", "dictation: no microphone available".to_string());
    }
    if result.code == DICTATION_EXIT_ENGINE {
        return ("engine", "dictation: the speech engine would not start".to_string());
    }
    if result.code == DICTATION_EXIT_RECOGNIZE {
        return ("engine", "dictation: the recogniser failed".to_string());
    }
    let cleaned = clean_transcript(&result.stderr);
    let detail: String = cleaned.chars().take(120).collect();
    if !detail.is_empty() {
        ("error", format!("dictation: {}", detail))
    } else {
        ("error", "dictation: failed".to_string())
    }
}

#[derive(Clone)]
pub struct PreparedDictation {
    pub mine: u64,
    pub plan: DictationPlan,
    pub run: DictationRunner,
    pub timeout_ms: i64,
}

/// Synchronous prefix of startDictation: resolve, check the kill switch and the
/// active flag, claim the generation and build the plan. On Err the outcome is
/// the same failure startDictation would have returned.
pub fn prepare_dictation(opts: &StartDictationOptions) -> Result<PreparedDictation, DictationOutcome> {
    let env = opts.env.clone().unwrap_or_else(env_map);
    let platform = opts
        .platform
        .clone()
        .unwrap_or_else(|| current_platform().to_string());
    let resolved = resolve_dictation(&env, &platform);
    if !resolved.enabled {
        return Err(DictationOutcome::fail("disabled", "dictation is off"));
    }
    let mine: u64;
    {
        let mut g = GLOBAL.lock();
        if g.active {
            return Err(DictationOutcome::fail("cancelled", "dictation is already listening"));
        }
        g.generation += 1;
        mine = g.generation;
        g.active = true;
    }

    let plan = match &opts.plan {
        Some(p) => p.clone(),
        None => match &resolved.command {
            Some(cmd) if !cmd.is_empty() => DictationPlan {
                argv: cmd.clone(),
                parse: clean_transcript,
            },
            _ => sapi_dictation_plan(opts.listen_ms.unwrap_or(DICTATION_LISTEN_MS)),
        },
    };
    let run = opts.run.clone().unwrap_or_else(get_dictation_runner);
    Ok(PreparedDictation {
        mine,
        plan,
        run,
        timeout_ms: opts.timeout_ms.unwrap_or(DICTATION_TIMEOUT_MS),
    })
}

/// Run the prepared recogniser invocation. Blocking; safe to call on a worker thread.
pub fn run_prepared(prep: &PreparedDictation) -> DictationRunResult {
    let control = DictationRunControl {
        timeout_ms: prep.timeout_ms,
        on_spawn: Some(Arc::new(|kill: KillFn| {
            let mut g = GLOBAL.lock();
            if g.generation == 0 {
                return;
            }
            g.active_kill = Some(kill);
        })),
    };
    (prep.run)(&prep.plan.argv, &control)
}

/// Finish a dictation pass: drop the active flag (only when our generation still
/// owns it) and turn the process result into an outcome.
pub fn complete_dictation(prep: &PreparedDictation, result: &DictationRunResult) -> DictationOutcome {
    {
        let g = GLOBAL.lock();
        if g.generation != prep.mine {
            return DictationOutcome::fail("cancelled", "dictation cancelled");
        }
    }
    {
        let mut g = GLOBAL.lock();
        g.active = false;
        g.active_kill = None;
    }

    if result.code != 0 {
        let (code, reason) = failure_for(result);
        return DictationOutcome::fail(code, reason);
    }
    let text = (prep.plan.parse)(&result.stdout);
    if text.is_empty() {
        return DictationOutcome::fail("empty", "dictation: nothing was recognised");
    }
    DictationOutcome {
        ok: true,
        text: Some(text),
        code: None,
        reason: None,
    }
}

pub fn start_dictation(opts: &StartDictationOptions) -> DictationOutcome {
    let prep = match prepare_dictation(opts) {
        Ok(p) => p,
        Err(outcome) => return outcome,
    };
    let result = run_prepared(&prep);
    complete_dictation(&prep, &result)
}

pub fn cancel_dictation(host: Option<&mut ClientState>) -> bool {
    let (was, kill) = {
        let mut g = GLOBAL.lock();
        let was = g.active;
        g.generation += 1;
        g.active = false;
        let kill = g.active_kill.take();
        (was, kill)
    };
    if let Some(k) = kill {
        k();
    }
    if let Some(h) = host {
        h.dictating = false;
    }
    was
}

pub fn insert_dictated_text(
    host: &mut ClientState,
    text: &str,
    sync: Option<&dyn Fn()>,
) -> Option<String> {
    let addition = text;
    if addition.is_empty() {
        return None;
    }
    let before: Vec<char> = host.input.chars().collect();
    let has_cursor = host.input_cursor.is_some();
    let at = match host.input_cursor {
        Some(c) => c.min(before.len()),
        None => before.len(),
    };
    let mut new_input = String::new();
    for c in &before[..at] {
        new_input.push(*c);
    }
    new_input.push_str(addition);
    for c in &before[at..] {
        new_input.push(*c);
    }
    host.input = new_input;
    if has_cursor {
        host.input_cursor = Some(at + addition.chars().count());
    }
    if let Some(f) = sync {
        f();
    }
    Some(host.input.clone())
}
