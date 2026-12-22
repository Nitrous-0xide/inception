//! Small cross-platform helpers shared by the ported modules.

use getrandom::getrandom;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut buf = vec![0u8; n];
    let _ = getrandom(&mut buf);
    buf
}

pub fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{:02x}", b);
    }
    s
}

/// Hex id like the Bun runtime's randomId(prefix, len): `prefix` + lowercase hex.
pub fn random_id(prefix: &str, len: usize) -> String {
    let bytes = random_bytes((len + 1) / 2);
    let h = hex(&bytes);
    format!("{}{}", prefix, &h[..len.min(h.len())])
}

pub fn random_token() -> String {
    hex(&random_bytes(24))
}

pub fn random_uuid() -> String {
    let mut b = random_bytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!(
        "{}-{}-{}-{}-{}",
        &h[0..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..32]
    )
}

pub fn generate_tool_call_id() -> String {
    format!("call_{}", random_uuid())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex(&hasher.finalize())
}

pub fn is_windows() -> bool {
    cfg!(windows)
}

pub fn home_dir() -> PathBuf {
    if cfg!(windows) {
        if let Ok(p) = std::env::var("USERPROFILE") {
            if !p.trim().is_empty() {
                return PathBuf::from(p);
            }
        }
        if let (Ok(drive), Ok(path)) = (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
            return PathBuf::from(format!("{}{}", drive, path));
        }
    }
    if let Ok(p) = std::env::var("HOME") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn current_dir() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// Resolve a path like Node's `path.resolve`: absolute paths stay, relative ones join `base`,
/// and `.` / `..` components are collapsed lexically.
pub fn resolve_path(base: &Path, p: &str) -> PathBuf {
    let candidate = Path::new(p);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        base.join(candidate)
    };
    lexical_normalize(&joined)
}

pub fn lexical_normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push("..");
                }
            }
            c => out.push(c.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

pub fn path_to_string(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

pub fn is_windows_unsafe_name(name: &str) -> bool {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    if base.is_empty() {
        return true;
    }
    if base.ends_with('.') || base.ends_with(' ') {
        return true;
    }
    if base.contains(':') {
        return true;
    }
    is_reserved_device_name(base)
}

pub fn is_reserved_device_name(name: &str) -> bool {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let stem = base.split('.').next().unwrap_or("").trim().to_ascii_lowercase();
    matches!(
        stem.as_str(),
        "con" | "prn" | "aux" | "nul"
    ) || is_com_n_or_lpt(&stem)
}

fn is_com_n_or_lpt(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 4 {
        return false;
    }
    let prefix = &s[..3];
    let digit = bytes[3];
    (prefix == "com" || prefix == "lpt") && (b'1'..=b'9').contains(&digit)
}

/// Collapse all whitespace runs into one space and trim (JS `text.replace(/\s+/g, " ").trim()`).
pub fn collapse_whitespace(text: &str) -> String {
    let mut out = String::new();
    let mut in_ws = false;
    for ch in text.chars() {
        if ch.is_whitespace() {
            in_ws = true;
        } else {
            if in_ws && !out.is_empty() {
                out.push(' ');
            }
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

pub fn js_trim(text: &str) -> String {
    text.trim().to_string()
}

/// `Math.round` (half toward +infinity).
pub fn js_round(x: f64) -> f64 {
    if !x.is_finite() {
        return x;
    }
    (x + 0.5).floor()
}

pub fn js_parse_int(s: &str) -> Option<i64> {
    let t = s.trim_start();
    if t.is_empty() {
        return None;
    }
    let mut chars = t.chars().peekable();
    let mut sign = 1i64;
    if let Some(&c) = chars.peek() {
        if c == '+' || c == '-' {
            if c == '-' {
                sign = -1;
            }
            chars.next();
        }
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
    digits.parse::<i64>().ok().and_then(|v| v.checked_mul(sign))
}

pub fn ensure_parent(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_ids_are_hex() {
        let id = random_id("s", 6);
        assert!(id.starts_with('s'));
        assert_eq!(id.len(), 7);
        assert!(id[1..].chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn device_names_are_reserved() {
        assert!(is_windows_unsafe_name("CON"));
        assert!(is_windows_unsafe_name("nul.txt"));
        assert!(is_windows_unsafe_name("com1"));
        assert!(!is_windows_unsafe_name("console"));
        assert!(is_windows_unsafe_name("bad."));
        assert!(is_windows_unsafe_name("a:b"));
    }
}
