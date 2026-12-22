//! Cross-platform daemon endpoint discovery. Mirrors src/endpoint.ts at v0.1.20.

use serde::{Deserialize, Serialize};
use std::path::Path;

use crate::config::get_paths;
use crate::fsutil::write_with_mode;
use crate::util::now_ms;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonEndpointFile {
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub socket_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
}

impl DaemonEndpointFile {
    pub fn unix(socket_path: String, pid: Option<i64>, started_at: Option<i64>) -> Self {
        DaemonEndpointFile {
            transport: "unix".to_string(),
            socket_path: Some(socket_path),
            host: None,
            port: None,
            token: None,
            pid,
            started_at,
        }
    }

    pub fn tcp(host: String, port: u16, token: String, pid: Option<i64>, started_at: Option<i64>) -> Self {
        DaemonEndpointFile {
            transport: "tcp".to_string(),
            socket_path: None,
            host: Some(host),
            port: Some(port),
            token: Some(token),
            pid,
            started_at,
        }
    }
}

pub fn use_tcp_transport() -> bool {
    cfg!(windows) || std::env::var("INCEPTION_TRANSPORT").map(|v| v == "tcp").unwrap_or(false)
}

pub fn read_endpoint_file() -> Option<DaemonEndpointFile> {
    let file = get_paths().endpoint_file;
    if !Path::new(&file).exists() {
        return None;
    }
    let text = std::fs::read_to_string(&file).ok()?;
    let raw: serde_json::Value = serde_json::from_str(&text).ok()?;
    if !raw.is_object() {
        return None;
    }
    let transport = raw.get("transport").and_then(|v| v.as_str());
    let pid = raw.get("pid").and_then(|v| v.as_i64());
    let started_at = raw.get("startedAt").and_then(|v| v.as_i64());
    match transport {
        Some("tcp") => {
            let port_val = raw.get("port").and_then(|v| v.as_f64());
            let port = match port_val {
                Some(p) if p.is_finite() && p > 0.0 && p <= 65535.0 => p as u16,
                _ => return None,
            };
            let host = raw
                .get("host")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("127.0.0.1")
                .to_string();
            let token = raw.get("token").and_then(|v| v.as_str()).map(|s| s.to_string());
            Some(DaemonEndpointFile {
                transport: "tcp".to_string(),
                socket_path: None,
                host: Some(host),
                port: Some(port),
                token,
                pid,
                started_at,
            })
        }
        Some("unix") => {
            let socket_path = raw
                .get("socketPath")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .unwrap_or_else(|| get_paths().socket_file);
            Some(DaemonEndpointFile {
                transport: "unix".to_string(),
                socket_path: Some(socket_path),
                host: None,
                port: None,
                token: None,
                pid,
                started_at,
            })
        }
        _ => None,
    }
}

pub fn write_endpoint_file(ep: &DaemonEndpointFile) {
    let file = get_paths().endpoint_file;
    let tmp = format!("{}.{}.tmp", file, std::process::id());
    let text = format!("{}\n", serde_json::to_string_pretty(ep).unwrap_or_else(|_| "{}".into()));
    let _ = write_with_mode(&tmp, text.as_bytes(), Some(0o600));
    if std::fs::rename(&tmp, &file).is_ok() {
        return;
    }
    let _ = write_with_mode(&file, text.as_bytes(), Some(0o600));
    let _ = std::fs::remove_file(&tmp);
}

pub fn remove_endpoint_file(pid: Option<i64>) {
    let file = get_paths().endpoint_file;
    if !Path::new(&file).exists() {
        return;
    }
    if let Some(pid) = pid {
        if let Some(current) = read_endpoint_file() {
            if let Some(cur_pid) = current.pid {
                if cur_pid != pid {
                    return;
                }
            }
        }
    }
    let _ = std::fs::remove_file(&file);
}

pub fn daemon_endpoint_now(transport: &str) -> i64 {
    if transport.is_empty() {
        now_ms()
    } else {
        now_ms()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tcp_requires_port() {
        let ep = DaemonEndpointFile::tcp("127.0.0.1".into(), 4567, "tok".into(), Some(1), Some(2));
        let v = serde_json::to_value(&ep).unwrap();
        assert_eq!(v["transport"], "tcp");
        assert_eq!(v["port"], 4567);
    }
}
