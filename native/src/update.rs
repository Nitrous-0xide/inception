//! Self-update for standalone INCEPTION binaries. Mirrors src/update.ts at v0.1.20.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::config::get_paths;
use crate::util::now_ms;
use crate::version::VERSION;

#[derive(Clone, Debug, Default)]
pub struct UpdateResult {
    pub updated: bool,
    pub version: Option<String>,
    pub exe_path: Option<String>,
    pub already_cached: Option<bool>,
    pub error: Option<String>,
}

pub type Semver = [u64; 3];

static SEMVER_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^v?(\d+)\.(\d+)\.(\d+)").unwrap());
static TAG_LOC_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)/releases/tag/([^/?#\s]+)").unwrap());
static HEX64_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[0-9a-f]{64}$").unwrap());
static WS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\s+").unwrap());

pub fn parse_semver(input: &str) -> Option<Semver> {
    let t = input.trim();
    let caps = SEMVER_RE.captures(t)?;
    let major = caps[1].parse::<u64>().ok()?;
    let minor = caps[2].parse::<u64>().ok()?;
    let patch = caps[3].parse::<u64>().ok()?;
    Some([major, minor, patch])
}

pub fn compare_semver(a: Semver, b: Semver) -> i32 {
    for i in 0..3 {
        if a[i] != b[i] {
            return if a[i] > b[i] { 1 } else { -1 };
        }
    }
    0
}

pub fn normalize_version_tag(tag: &str) -> String {
    match parse_semver(tag) {
        Some(p) => format!("{}.{}.{}", p[0], p[1], p[2]),
        None => {
            let t = tag.trim();
            if t.starts_with('v') || t.starts_with('V') {
                t[1..].to_string()
            } else {
                t.to_string()
            }
        }
    }
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    match (parse_semver(latest), parse_semver(current)) {
        (Some(a), Some(b)) => compare_semver(a, b) > 0,
        _ => false,
    }
}

pub fn select_asset_name(platform: &str, arch: &str) -> Option<&'static str> {
    match (platform, arch) {
        ("linux", "x64") => Some("inception-linux-x64"),
        ("linux", "arm64") => Some("inception-linux-arm64"),
        ("win32", "x64") => Some("inception-windows-x64.exe"),
        ("win32", "arm64") => Some("inception-windows-arm64.exe"),
        _ => None,
    }
}

fn current_platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        std::env::consts::OS
    }
}

fn current_arch_name() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

pub fn is_standalone_binary() -> bool {
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    if exe.is_empty() {
        return false;
    }
    let lower = exe.to_lowercase();
    let name = lower.rsplit(['/', '\\']).next().unwrap_or("");
    !(name == "bun" || name == "bun.exe")
}

pub fn expected_hash_from_sums(text: &str, asset: &str) -> Option<String> {
    for raw_line in text.split('\n') {
        let line = raw_line.trim_end_matches('\r').trim();
        if line.is_empty() {
            continue;
        }
        let parts: Vec<&str> = WS_RE.split(line).filter(|p| !p.is_empty()).collect();
        if parts.len() < 2 {
            continue;
        }
        let hash = parts[0].to_lowercase();
        let name = parts[1].trim_start_matches('*').trim();
        if name == asset && HEX64_RE.is_match(&hash) {
            return Some(hash);
        }
    }
    None
}

fn debug_log(msg: &str) {
    let on = matches!(std::env::var("INCEPTION_UPDATE_DEBUG").as_deref(), Ok("1") | Ok("true"));
    if on {
        let _ = writeln!(std::io::stderr(), "[inception update] {}", msg);
    }
}

// ---------------------------------------------------------------------------
// Progress reporting
// ---------------------------------------------------------------------------

const MB: f64 = 1024.0 * 1024.0;
const DEFAULT_BAR_WIDTH: f64 = 16.0;
const DEFAULT_THROTTLE_MS: f64 = 100.0;
const NO_TOTAL_STEP_MS: f64 = 1000.0;

#[derive(Clone, Default)]
pub struct ProgressOutputOptions {
    pub version: Option<String>,
    pub quiet: Option<bool>,
    pub tty: Option<bool>,
    pub write: Option<Arc<dyn Fn(&str) + Send + Sync>>,
    pub throttle_ms: Option<f64>,
    pub bar_width: Option<f64>,
    pub now: Option<Arc<dyn Fn() -> i64 + Send + Sync>>,
}

pub fn is_progress_quiet() -> bool {
    match std::env::var("INCEPTION_UPDATE_QUIET") {
        Ok(raw) => matches!(raw.trim().to_lowercase().as_str(), "1" | "true" | "yes"),
        Err(_) => false,
    }
}

fn stderr_is_tty() -> bool {
    use std::io::IsTerminal;
    std::io::stderr().is_terminal()
}

fn stderr_columns() -> Option<i64> {
    match crossterm::terminal::size() {
        Ok((cols, _)) if cols > 0 => Some(cols as i64),
        _ => None,
    }
}

fn default_stderr_write(chunk: &str) {
    let _ = std::io::stderr().write_all(chunk.as_bytes());
}

pub fn format_megabytes(bytes: f64) -> String {
    let n = if bytes.is_finite() && bytes > 0.0 { bytes } else { 0.0 };
    format!("{:.1}", n / MB)
}

pub fn format_progress_line(received: f64, total: Option<f64>, version: &str, bar_width: f64) -> String {
    let head = if !version.is_empty() {
        format!("inception: downloading v{}", version)
    } else {
        "inception: downloading".to_string()
    };
    let rec = if received.is_finite() && received > 0.0 { received } else { 0.0 };
    if let Some(t) = total {
        if t.is_finite() && t > 0.0 {
            let pct = (((rec / t) * 100.0).floor()).clamp(0.0, 100.0);
            let width = bar_width.floor().clamp(1.0, 80.0);
            let filled = (((pct / 100.0) * width).floor()).clamp(0.0, width) as usize;
            let width_u = width as usize;
            let bar = format!("{}{}", "█".repeat(filled), "░".repeat(width_u - filled));
            return format!(
                "{} — {}% [{}] {}/{} MB",
                head,
                pct as i64,
                bar,
                format_megabytes(rec),
                format_megabytes(t)
            );
        }
    }
    format!("{} — {} MB", head, format_megabytes(rec))
}

fn auto_bar_width(tty: bool, columns: Option<i64>) -> f64 {
    match columns {
        Some(c) if tty && c > 0 => (c - 54).clamp(4, DEFAULT_BAR_WIDTH as i64) as f64,
        _ => DEFAULT_BAR_WIDTH,
    }
}

pub struct ProgressReporter {
    version: String,
    throttle_ms: f64,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    quiet: bool,
    tty: bool,
    bar_width: f64,
    sink: Arc<dyn Fn(&str) + Send + Sync>,
    started: bool,
    finished: bool,
    last_render_at: f64,
    last_width: usize,
    last_bucket: i64,
    last_received: f64,
    last_total: Option<f64>,
    last_line: String,
}

fn bucket_of(received: f64, total: Option<f64>) -> i64 {
    match total {
        Some(t) if t.is_finite() && t > 0.0 => {
            let pct = (((received / t) * 100.0).floor()).clamp(0.0, 100.0);
            (pct / 10.0).floor() as i64
        }
        _ => -1,
    }
}

impl ProgressReporter {
    fn write_chunk(&self, chunk: &str) {
        (self.sink)(chunk);
    }

    fn close_line(&mut self) {
        if self.tty {
            self.write_chunk("\n");
        }
        self.last_width = 0;
        self.finished = true;
        self.last_render_at = (self.now)() as f64;
    }

    fn render(&mut self, received: f64, total: Option<f64>, final_: bool) {
        self.last_received = received;
        self.last_total = total;
        let line = format_progress_line(received, total, &self.version, self.bar_width);
        if line == self.last_line {
            if final_ && self.tty {
                self.write_chunk("\n");
                self.last_width = 0;
            }
            self.last_render_at = (self.now)() as f64;
            self.started = true;
            if final_ {
                self.finished = true;
            }
            return;
        }
        let was_empty = self.last_line.is_empty();
        self.last_line = line.clone();
        if self.tty {
            let line_len = line.chars().count();
            let pad = if self.last_width > line_len {
                " ".repeat(self.last_width - line_len)
            } else {
                String::new()
            };
            let chunk = format!("\r{}{}{}", line, pad, if final_ { "\n" } else { "" });
            self.write_chunk(&chunk);
            self.last_width = if final_ { 0 } else { line_len };
        } else {
            self.write_chunk(&format!("{}\n", line));
            self.last_bucket = bucket_of(received, total);
        }
        let now = (self.now)() as f64;
        self.last_render_at = if was_empty { now - self.throttle_ms } else { now };
        self.started = true;
        if final_ {
            self.finished = true;
        }
    }

    pub fn begin(&mut self, total: Option<f64>) {
        if self.quiet || self.started {
            return;
        }
        match total {
            Some(t) if t.is_finite() && t > 0.0 => self.render(0.0, Some(t), false),
            _ => {}
        }
    }

    pub fn update(&mut self, received: f64, total: Option<f64>, done: bool) {
        if self.quiet {
            return;
        }
        self.last_received = received;
        self.last_total = total;
        if done {
            if self.finished {
                return;
            }
            self.render(received, total, true);
            return;
        }
        if self.finished {
            return;
        }
        if !self.started {
            self.render(received, total, false);
            return;
        }
        let at = (self.now)() as f64;
        if self.tty {
            if at - self.last_render_at < self.throttle_ms {
                return;
            }
        } else {
            let bucket = bucket_of(received, total);
            if bucket >= 0 {
                if bucket <= self.last_bucket {
                    return;
                }
            } else if at - self.last_render_at < self.throttle_ms.max(NO_TOTAL_STEP_MS) {
                return;
            }
        }
        self.render(received, total, false);
    }

    pub fn finish(&mut self) {
        if self.quiet || self.finished {
            return;
        }
        if !self.started {
            self.finished = true;
            return;
        }
        self.render(self.last_received, self.last_total, true);
    }

    pub fn note(&mut self, message: &str) {
        if self.quiet {
            return;
        }
        if self.started && !self.finished {
            self.render(self.last_received, self.last_total, true);
        }
        self.write_chunk(&format!("inception: {}\n", message));
    }

    pub fn fail(&mut self, reason: &str) {
        if !self.quiet && self.started && !self.finished {
            self.close_line();
        }
        self.write_chunk(&format!("inception: update failed ({})\n", reason));
    }
}

pub fn create_progress_reporter(options: &ProgressOutputOptions) -> ProgressReporter {
    let version = options.version.clone().unwrap_or_default();
    let throttle_ms = match options.throttle_ms {
        Some(t) if t.is_finite() => t.max(0.0),
        _ => DEFAULT_THROTTLE_MS,
    };
    let now: Arc<dyn Fn() -> i64 + Send + Sync> = options
        .now
        .clone()
        .unwrap_or_else(|| Arc::new(now_ms));
    let quiet = options.quiet.unwrap_or_else(is_progress_quiet);
    let tty = options.tty.unwrap_or_else(stderr_is_tty);
    let width_raw = options
        .bar_width
        .unwrap_or_else(|| auto_bar_width(tty, stderr_columns()))
        .floor();
    let bar_width = if width_raw.is_finite() {
        width_raw.clamp(1.0, 80.0)
    } else {
        DEFAULT_BAR_WIDTH
    };
    let sink: Arc<dyn Fn(&str) + Send + Sync> = options
        .write
        .clone()
        .unwrap_or_else(|| Arc::new(|s: &str| default_stderr_write(s)));
    ProgressReporter {
        version,
        throttle_ms,
        now,
        quiet,
        tty,
        bar_width,
        sink,
        started: false,
        finished: false,
        last_render_at: f64::NEG_INFINITY,
        last_width: 0,
        last_bucket: -1,
        last_received: 0.0,
        last_total: None,
        last_line: String::new(),
    }
}

fn short_reason(err: &str) -> String {
    let collapsed = WS_RE.replace_all(err, " ").trim().to_string();
    if collapsed.is_empty() {
        return "unknown error".to_string();
    }
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.len() > 120 {
        let head: String = chars[..117].iter().collect();
        format!("{}…", head)
    } else {
        collapsed
    }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

fn update_base_url() -> String {
    let raw = std::env::var("INCEPTION_UPDATE_BASE")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "https://github.com/Nitrous-0xide/inception".to_string());
    raw.trim_end_matches('/').to_string()
}

fn download_base_url(tag: &str) -> String {
    if let Ok(v) = std::env::var("INCEPTION_RELEASE_URL") {
        if !v.is_empty() {
            return v.trim_end_matches('/').to_string();
        }
    }
    format!("{}/releases/download/{}", update_base_url(), tag)
}

fn decode_uri_component(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn fetch_latest_tag(base: &str, timeout_ms: i64) -> Option<String> {
    let user_agent = format!("inception/{}", VERSION);
    let timeout = Duration::from_millis((timeout_ms.max(150)) as u64);
    let agent = crate::net::agent_builder()
        .timeout(timeout)
        .redirects(0)
        .build();
    let url = format!("{}/releases/latest", base);
    let handle = |resp: ureq::Response| -> Option<String> {
        let loc = resp
            .header("location")
            .or_else(|| resp.header("Location"))
            .unwrap_or("")
            .to_string();
        if let Some(caps) = TAG_LOC_RE.captures(&loc) {
            return Some(decode_uri_component(&caps[1]));
        }
        if (200..300).contains(&resp.status()) {
            let ct = resp
                .header("content-type")
                .unwrap_or("")
                .to_lowercase();
            if ct.contains("json") {
                if let Ok(body) = resp.into_string() {
                    if let Ok(j) = serde_json::from_str::<Value>(&body) {
                        if let Some(tag) = j.get("tag_name").and_then(|v| v.as_str()) {
                            return Some(tag.to_string());
                        }
                    }
                }
            }
        }
        None
    };
    let mut found: Option<String> = None;
    match agent
        .get(&url)
        .set("User-Agent", &user_agent)
        .set("Accept", "application/json, text/html")
        .call()
    {
        Ok(resp) => found = handle(resp),
        Err(ureq::Error::Status(_, resp)) => found = handle(resp),
        Err(e) => debug_log(&format!("latest check failed: {}", e)),
    }
    if found.is_some() {
        return found;
    }
    if base.to_lowercase().contains("github.com") {
        let api_agent = crate::net::agent_builder().timeout(timeout).build();
        if let Ok(resp) = api_agent
            .get("https://api.github.com/repos/Nitrous-0xide/inception/releases/latest")
            .set("User-Agent", &user_agent)
            .set("Accept", "application/vnd.github+json")
            .call()
        {
            if (200..300).contains(&resp.status()) {
                if let Ok(body) = resp.into_string() {
                    if let Ok(j) = serde_json::from_str::<Value>(&body) {
                        if let Some(tag) = j.get("tag_name").and_then(|v| v.as_str()) {
                            return Some(tag.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

fn fetch_text(url: &str, timeout_ms: i64) -> Option<String> {
    let timeout = Duration::from_millis((timeout_ms.max(500)) as u64);
    let agent = crate::net::agent_builder().timeout(timeout).build();
    match agent
        .get(url)
        .set("User-Agent", &format!("inception/{}", VERSION))
        .call()
    {
        Ok(resp) => {
            if (200..300).contains(&resp.status()) {
                resp.into_string().ok()
            } else {
                None
            }
        }
        Err(_) => None,
    }
}

pub type DownloadProgress<'a> = dyn FnMut(f64, Option<f64>, bool) + 'a;

pub fn download_to_file(
    url: &str,
    dest: &str,
    timeout_ms: u64,
    on_progress: Option<&mut DownloadProgress>,
) -> Result<(), String> {
    let timeout = Duration::from_millis(timeout_ms);
    let agent = crate::net::agent_builder().timeout(timeout).build();
    let resp = agent
        .get(url)
        .set("User-Agent", &format!("inception/{}", VERSION))
        .call()
        .map_err(|e| match e {
            ureq::Error::Status(code, _) => format!("download failed: HTTP {} for {}", code, url),
            other => format!("download failed: {}", other),
        })?;
    let status = resp.status();
    if !(200..300).contains(&status) {
        return Err(format!("download failed: HTTP {} for {}", status, url));
    }
    let total: Option<f64> = resp
        .header("content-length")
        .and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|n| *n > 0)
        .map(|n| n as f64);
    let mut received: f64 = 0.0;
    let mut reader = resp.into_reader();
    let mut file = std::fs::File::create(dest).map_err(|e| e.to_string())?;
    let mut on_progress = on_progress;
    let mut report = |received: f64, done: bool, cb: &mut Option<&mut DownloadProgress>| {
        if let Some(f) = cb.as_mut() {
            f(received, total, done);
        }
    };
    if total.is_some() {
        report(received, false, &mut on_progress);
    }
    let mut buf = [0u8; 64 * 1024];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if let Err(e) = file.write_all(&buf[..n]) {
                    let _ = file.flush();
                    return Err(e.to_string());
                }
                received += n as f64;
                report(received, false, &mut on_progress);
            }
            Err(e) => {
                let _ = file.flush();
                return Err(format!("download failed: {}", e));
            }
        }
    }
    let _ = file.flush();
    report(received, true, &mut on_progress);
    Ok(())
}

pub fn sha256_file(path: &str) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut out = String::new();
    for b in digest {
        out.push_str(&format!("{:02x}", b));
    }
    Ok(out)
}

fn can_write_dir(dir: &str) -> bool {
    let probe = Path::new(dir).join(format!(".inception-write-test-{}-{}", std::process::id(), now_ms()));
    match std::fs::write(&probe, b"") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn cleanup_stale_binaries(dir: &str, base_name: &str) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let prefix1 = format!(".{}.update-", base_name);
    let prefix2 = format!("{}.old-", base_name);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(&prefix1) || name.starts_with(&prefix2) {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

fn resolve_executable_path() -> String {
    let raw = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    std::fs::canonicalize(&raw)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(raw)
}

fn realpath_or_self(p: &str) -> String {
    std::fs::canonicalize(p)
        .map(|x| x.to_string_lossy().to_string())
        .unwrap_or_else(|_| p.to_string())
}

fn set_mode_755(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(md) = std::fs::metadata(path) {
            let mut perms = md.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

pub fn install_binary(tmp_path: &str, target_path: &str) -> Result<(), String> {
    let target = Path::new(target_path);
    let dir = target.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| PathBuf::from("."));
    let dir_s = dir.to_string_lossy().to_string();
    let _ = std::fs::create_dir_all(&dir);
    let base = target
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    cleanup_stale_binaries(&dir_s, &base);
    let staged = dir.join(format!(".{}.update-{}-{}", base, std::process::id(), now_ms()));
    let staged_s = staged.to_string_lossy().to_string();
    std::fs::copy(tmp_path, &staged).map_err(|e| e.to_string())?;
    set_mode_755(&staged);
    if cfg!(windows) {
        let old = format!("{}.old-{}-{}", target_path, std::process::id(), now_ms());
        let mut moved_old = false;
        if target.exists() {
            std::fs::rename(target_path, &old).map_err(|e| e.to_string())?;
            moved_old = true;
        }
        if let Err(err) = std::fs::rename(&staged_s, target_path) {
            if moved_old {
                let _ = std::fs::rename(&old, target_path);
            }
            let _ = std::fs::remove_file(&staged);
            return Err(err.to_string());
        }
        let _ = std::fs::remove_file(&old);
        Ok(())
    } else {
        std::fs::rename(&staged_s, target_path).map_err(|e| e.to_string())
    }
}

fn read_cache_version(version_file: &str) -> String {
    std::fs::read_to_string(version_file)
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

#[derive(Clone, Default)]
pub struct SelfUpdateOptions {
    pub standalone: Option<bool>,
    pub exe_path: Option<String>,
    pub version: Option<String>,
    pub progress: ProgressOutputOptions,
}

pub fn maybe_self_update(options: &SelfUpdateOptions) -> UpdateResult {
    let not_updated = |error: Option<String>| UpdateResult {
        updated: false,
        error,
        ..Default::default()
    };
    if std::env::var("INCEPTION_JUST_UPDATED").is_ok() {
        std::env::remove_var("INCEPTION_JUST_UPDATED");
        return not_updated(None);
    }
    if let Ok(disable) = std::env::var("INCEPTION_NO_UPDATE") {
        if matches!(disable.as_str(), "1" | "true" | "yes") {
            return not_updated(None);
        }
    }
    if !options.standalone.unwrap_or_else(is_standalone_binary) {
        return not_updated(None);
    }
    let current_raw = options
        .version
        .clone()
        .or_else(|| std::env::var("INCEPTION_VERSION_OVERRIDE").ok())
        .unwrap_or_else(|| VERSION.to_string());
    std::env::remove_var("INCEPTION_VERSION_OVERRIDE");
    let timeout_ms = std::env::var("INCEPTION_UPDATE_TIMEOUT_MS")
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok());
    let check_timeout = match timeout_ms {
        Some(t) if t > 0 => t.min(30_000),
        _ => 2500,
    };

    let base = update_base_url();
    let tag = match fetch_latest_tag(&base, check_timeout) {
        Some(t) => t,
        None => {
            debug_log("could not determine latest release tag");
            return not_updated(None);
        }
    };
    let latest = match parse_semver(&tag) {
        Some(v) => v,
        None => return not_updated(None),
    };
    let current = match parse_semver(&current_raw) {
        Some(v) => v,
        None => return not_updated(None),
    };
    if compare_semver(latest, current) <= 0 {
        debug_log(&format!("up to date (current {}, latest {})", current_raw, tag));
        return not_updated(None);
    }
    let asset = match select_asset_name(current_platform_name(), current_arch_name()) {
        Some(a) => a,
        None => return not_updated(None),
    };
    let normalized = format!("{}.{}.{}", latest[0], latest[1], latest[2]);
    let dl_base = download_base_url(&tag);
    let exe_path = match &options.exe_path {
        Some(p) => realpath_or_self(p),
        None => resolve_executable_path(),
    };
    let exe_dir = Path::new(&exe_path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| ".".to_string());
    let base_name = if current_platform_name() == "win32" {
        "inception.exe"
    } else {
        "inception"
    };
    let paths = get_paths();
    let cache_dir = Path::new(&paths.home).join("bin");
    let cache_dir_s = cache_dir.to_string_lossy().to_string();
    let cache_path = cache_dir.join(base_name).to_string_lossy().to_string();
    let cache_version = cache_dir
        .join(format!("{}.version", base_name))
        .to_string_lossy()
        .to_string();
    let is_cache_binary = exe_path == cache_path
        || (Path::new(&cache_path).exists()
            && realpath_or_self(&cache_path) == realpath_or_self(&exe_path));
    let mut target_path = exe_path.clone();
    let mut cache_version_file: Option<String> = if is_cache_binary {
        Some(cache_version.clone())
    } else {
        None
    };
    let mut use_cache = false;
    if !is_cache_binary && Path::new(&exe_path).exists() && can_write_dir(&exe_dir) {
        target_path = exe_path.clone();
    } else if is_cache_binary {
        target_path = exe_path.clone();
        cache_version_file = Some(cache_version.clone());
    } else {
        let _ = std::fs::create_dir_all(&cache_dir);
        if can_write_dir(&cache_dir_s) || Path::new(&cache_path).exists() {
            let cached = read_cache_version(&cache_version);
            let cached_parsed = parse_semver(&cached);
            if Path::new(&cache_path).exists() && cached_parsed == Some(latest) {
                debug_log(&format!("using cached update at {} ({})", cache_path, normalized));
                let mut cached_reporter = create_progress_reporter(&ProgressOutputOptions {
                    version: Some(normalized.clone()),
                    ..options.progress.clone()
                });
                cached_reporter.note(&format!("using cached update v{}", normalized));
                return UpdateResult {
                    updated: true,
                    version: Some(normalized),
                    exe_path: Some(cache_path),
                    already_cached: Some(true),
                    error: None,
                };
            }
            target_path = cache_path.clone();
            cache_version_file = Some(cache_version.clone());
            use_cache = true;
        } else {
            debug_log("install directory and user cache are not writable");
            return not_updated(Some("no writable install location".to_string()));
        }
    }
    let target_dir = Path::new(&target_path)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| ".".to_string());
    let target_base = Path::new(&target_path)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    cleanup_stale_binaries(&target_dir, &target_base);

    let sums = fetch_text(&format!("{}/SHA256SUMS", dl_base), 15_000);
    let expected = match sums.as_deref().and_then(|s| expected_hash_from_sums(s, asset)) {
        Some(h) => h,
        None => {
            debug_log("SHA256SUMS unavailable or missing entry; refusing unverified update");
            return not_updated(Some("missing checksum".to_string()));
        }
    };
    let tmp_file = std::env::temp_dir()
        .join(format!(
            "inception-update-{}-{}{}",
            std::process::id(),
            now_ms(),
            if current_platform_name() == "win32" { ".exe" } else { "" }
        ))
        .to_string_lossy()
        .to_string();
    let mut reporter = create_progress_reporter(&ProgressOutputOptions {
        version: Some(normalized.clone()),
        ..options.progress.clone()
    });
    let result = (|| -> UpdateResult {
        let dl_url = format!("{}/{}", dl_base, asset);
        debug_log(&format!("downloading {} ({})", dl_url, normalized));
        {
            let mut cb = |received: f64, total: Option<f64>, done: bool| {
                reporter.update(received, total, done);
            };
            if let Err(err) = download_to_file(&dl_url, &tmp_file, 180_000, Some(&mut cb)) {
                reporter.fail(&short_reason(&err));
                return not_updated(Some(err));
            }
        }
        reporter.note("verifying checksum…");
        let actual = match sha256_file(&tmp_file) {
            Ok(a) => a,
            Err(e) => {
                reporter.fail(&short_reason(&e));
                return not_updated(Some(e));
            }
        };
        if actual != expected {
            debug_log(&format!("checksum mismatch (expected {}, got {})", expected, actual));
            reporter.fail("checksum mismatch");
            return not_updated(Some("checksum mismatch".to_string()));
        }
        if let Err(err) = install_binary(&tmp_file, &target_path) {
            if !use_cache {
                let cache_ok = std::fs::create_dir_all(&cache_dir).is_ok() && can_write_dir(&cache_dir_s);
                if cache_ok {
                    if install_binary(&tmp_file, &cache_path).is_ok() {
                        if let Ok(mut f) = std::fs::File::create(&cache_version) {
                            let _ = f.write_all(format!("{}\n", normalized).as_bytes());
                        }
                        return UpdateResult {
                            updated: true,
                            version: Some(normalized.clone()),
                            exe_path: Some(cache_path.clone()),
                            already_cached: None,
                            error: None,
                        };
                    }
                }
            }
            debug_log(&format!("install failed: {}", err));
            reporter.fail(&format!("install failed: {}", short_reason(&err)));
            return not_updated(Some(err));
        }
        if let Some(vf) = &cache_version_file {
            if let Ok(mut f) = std::fs::File::create(vf) {
                let _ = f.write_all(format!("{}\n", normalized).as_bytes());
            }
        }
        debug_log(&format!("updated to {} at {}", normalized, target_path));
        UpdateResult {
            updated: true,
            version: Some(normalized.clone()),
            exe_path: Some(target_path.clone()),
            already_cached: None,
            error: None,
        }
    })();
    let _ = std::fs::remove_file(&tmp_file);
    result
}
