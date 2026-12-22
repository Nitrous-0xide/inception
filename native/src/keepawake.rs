//! Keep the machine awake while the interactive TUI is open. Mirrors src/keepawake.ts.

use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};

pub const KEEP_AWAKE_ENV: &str = "INCEPTION_KEEP_AWAKE";
pub const ES_CONTINUOUS: u32 = 0x80000000;
pub const ES_SYSTEM_REQUIRED: u32 = 0x00000001;
pub const ES_DISPLAY_REQUIRED: u32 = 0x00000002;
pub const KEEP_AWAKE_SET_FLAGS: u32 = ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED;
pub const KEEP_AWAKE_RELEASE_FLAGS: u32 = ES_CONTINUOUS;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeepAwakeMode {
    On,
    Off,
    Auto,
}

fn off_word(s: &str) -> bool {
    matches!(s, "0" | "off" | "no" | "none" | "false")
}
fn on_word(s: &str) -> bool {
    matches!(s, "1" | "on" | "yes" | "true")
}

pub fn keep_awake_env_mode_value(raw: Option<&str>) -> KeepAwakeMode {
    let raw = raw.unwrap_or("").trim().to_lowercase();
    if off_word(&raw) {
        return KeepAwakeMode::Off;
    }
    if on_word(&raw) {
        return KeepAwakeMode::On;
    }
    KeepAwakeMode::Auto
}

pub fn keep_awake_env_mode() -> KeepAwakeMode {
    keep_awake_env_mode_value(std::env::var(KEEP_AWAKE_ENV).ok().as_deref())
}

pub fn config_keep_awake_mode(value: Option<&Value>) -> KeepAwakeMode {
    match value {
        Some(Value::Bool(true)) => return KeepAwakeMode::On,
        Some(Value::Bool(false)) => return KeepAwakeMode::Off,
        _ => {}
    }
    let raw = value
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_lowercase();
    if off_word(&raw) {
        return KeepAwakeMode::Off;
    }
    if on_word(&raw) {
        return KeepAwakeMode::On;
    }
    KeepAwakeMode::Auto
}

pub fn resolve_keep_awake(env_mode: KeepAwakeMode, config_value: Option<&Value>, platform_windows: bool) -> bool {
    if !platform_windows {
        return false;
    }
    match env_mode {
        KeepAwakeMode::On => return true,
        KeepAwakeMode::Off => return false,
        KeepAwakeMode::Auto => {}
    }
    match config_keep_awake_mode(config_value) {
        KeepAwakeMode::On => true,
        KeepAwakeMode::Off => false,
        KeepAwakeMode::Auto => true,
    }
}

static HELD: AtomicBool = AtomicBool::new(false);

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn SetThreadExecutionState(es_flags: u32) -> u32;
}

fn real_call(flags: u32) -> u32 {
    #[cfg(windows)]
    {
        unsafe { SetThreadExecutionState(flags) }
    }
    #[cfg(not(windows))]
    {
        let _ = flags;
        0
    }
}

pub fn is_keep_awake_held() -> bool {
    HELD.load(Ordering::SeqCst)
}

pub fn keep_awake_request(platform_windows: bool) -> bool {
    if HELD.load(Ordering::SeqCst) {
        return true;
    }
    if !platform_windows {
        return false;
    }
    let prev = real_call(KEEP_AWAKE_SET_FLAGS);
    if prev == 0 {
        return false;
    }
    HELD.store(true, Ordering::SeqCst);
    true
}

pub fn keep_awake_release(platform_windows: bool) -> bool {
    if !HELD.swap(false, Ordering::SeqCst) {
        return false;
    }
    if !platform_windows {
        return false;
    }
    let _ = real_call(KEEP_AWAKE_RELEASE_FLAGS);
    true
}

pub fn acquire_keep_awake() -> bool {
    let is_win = cfg!(windows);
    if !is_win {
        return false;
    }
    let env_mode = keep_awake_env_mode();
    let cfg = if env_mode == KeepAwakeMode::Auto {
        crate::config::read_keep_awake_config()
    } else {
        None
    };
    if !resolve_keep_awake(env_mode, cfg.as_ref(), is_win) {
        return false;
    }
    keep_awake_request(is_win)
}

pub fn release_keep_awake() -> bool {
    keep_awake_release(cfg!(windows))
}
