//! Session persistence for INCEPTION. Mirrors src/store.ts at v0.1.20.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::Duration;

use crate::config::get_paths;
use crate::fsutil::atomic_write_file_try;
use crate::util::is_windows_unsafe_name;
use crate::types::{AgentDef, InboxMessage, LlmMessage, LogEntry, SessionDef, WireMessage};
use crate::util::{now_ms, resolve_path, sha256_hex};

pub const DEFAULT_DEBOUNCE_MS: u64 = 250;
pub const DEFAULT_MAX_WAIT_MS: u64 = 30_000;
pub const DEFAULT_THROTTLE_ABOVE_BYTES: u64 = 4 * 1024 * 1024;
const WITNESS_BYTES: usize = 16 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedAgent {
    pub def: AgentDef,
    #[serde(default)]
    pub messages: Vec<LlmMessage>,
    #[serde(default)]
    pub log: Vec<LogEntry>,
    #[serde(default)]
    pub inbox: Vec<InboxMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initial_done: Option<bool>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSession {
    pub version: u32,
    pub session: SessionDef,
    pub agents: Vec<PersistedAgent>,
    pub wire: Vec<WireMessage>,
}

pub type PersistedSessionProvider = Box<dyn Fn() -> Option<PersistedSession> + Send + 'static>;

#[derive(Clone, Debug, Default)]
pub struct StoreOptions {
    pub persist: Option<bool>,
    pub debounce_ms: Option<u64>,
    pub max_wait_ms: Option<u64>,
    pub min_write_interval_ms: Option<u64>,
    pub throttle_above_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct StoreStats {
    pub writes: u64,
    pub skips: u64,
    pub deferred: u64,
}

struct WrittenPayload {
    bytes: usize,
    hash: String,
    witness: String,
}

#[derive(Clone, Copy, Debug)]
struct WitnessWindow {
    offset: usize,
    length: usize,
}

fn witness_windows(size: usize) -> Vec<WitnessWindow> {
    let w = WITNESS_BYTES;
    if size == 0 {
        return Vec::new();
    }
    if size <= 3 * w {
        return vec![WitnessWindow {
            offset: 0,
            length: size,
        }];
    }
    let mid = (size / 2).saturating_sub(w / 2).min(size - w);
    let mut raw = vec![
        WitnessWindow { offset: 0, length: w },
        WitnessWindow { offset: mid, length: w },
        WitnessWindow { offset: size - w, length: w },
    ];
    raw.sort_by_key(|x| x.offset);
    let mut merged: Vec<WitnessWindow> = Vec::new();
    for win in raw {
        if let Some(last) = merged.last_mut() {
            if win.offset <= last.offset + last.length {
                let end = (last.offset + last.length).max(win.offset + win.length);
                last.length = end - last.offset;
                continue;
            }
        }
        merged.push(win);
    }
    merged
}

fn hash_windows(chunks: &[Vec<u8>]) -> String {
    let mut joined: Vec<u8> = Vec::new();
    for c in chunks {
        joined.extend_from_slice(c);
    }
    sha256_hex(&joined)
}

fn payload_witness(buf: &[u8]) -> String {
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    for win in witness_windows(buf.len()) {
        let end = (win.offset + win.length).min(buf.len());
        chunks.push(buf[win.offset..end].to_vec());
    }
    hash_windows(&chunks)
}

fn file_still_matches(file: &str, previous: &WrittenPayload) -> bool {
    let path = Path::new(file);
    let meta = match fs::metadata(path) {
        Ok(m) => m,
        Err(_) => return false,
    };
    if !meta.is_file() {
        return false;
    }
    if meta.len() as usize != previous.bytes {
        return false;
    }
    let windows = witness_windows(previous.bytes);
    if windows.is_empty() {
        return previous.bytes == 0;
    }
    let mut f = match fs::File::open(path) {
        Ok(f) => f,
        Err(_) => return false,
    };
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    for win in windows {
        let mut buf = vec![0u8; win.length];
        let mut got = 0usize;
        while got < win.length {
            match f.seek(SeekFrom::Start((win.offset + got) as u64)) {
                Ok(_) => {}
                Err(_) => return false,
            }
            match f.read(&mut buf[got..]) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(_) => return false,
            }
        }
        if got != win.length {
            return false;
        }
        chunks.push(buf);
    }
    hash_windows(&chunks) == previous.witness
}

/// Session ids become file names, so they must be safe path components.
pub fn is_valid_session_id(id: &str) -> bool {
    if id == "." || id == ".." {
        return false;
    }
    if is_windows_unsafe_name(id) {
        return false;
    }
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    let first = bytes[0];
    if !(first.is_ascii_alphanumeric() || first == b'_' || first == b'-') {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|&b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

fn session_file_path(id: &str) -> Option<PathBuf> {
    if !is_valid_session_id(id) {
        return None;
    }
    let dir = resolve_path(Path::new("."), &get_paths().sessions_dir);
    let file = resolve_path(&dir, &format!("{}.json", id));
    if !file.starts_with(&dir) || file == dir {
        return None;
    }
    if file != dir.join(format!("{}.json", id)) {
        return None;
    }
    Some(file)
}

fn is_valid_persisted_session(value: &Value) -> bool {
    if !value.is_object() {
        return false;
    }
    let version_ok = value
        .get("version")
        .and_then(|v| v.as_f64())
        .map(|f| f == 1.0)
        .unwrap_or(false);
    if !version_ok {
        return false;
    }
    let session = match value.get("session") {
        Some(s) if s.is_object() => s,
        _ => return false,
    };
    let id_ok = session
        .get("id")
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    if !id_ok {
        return false;
    }
    if !session.get("title").map(|v| v.is_string()).unwrap_or(false) {
        return false;
    }
    if !session.get("cwd").map(|v| v.is_string()).unwrap_or(false) {
        return false;
    }
    if !session.get("rootAgentId").map(|v| v.is_string()).unwrap_or(false) {
        return false;
    }
    for key in ["createdAt", "updatedAt"] {
        match session.get(key).and_then(|v| v.as_f64()) {
            Some(f) if f.is_finite() => {}
            _ => return false,
        }
    }
    let agents = match value.get("agents").and_then(|v| v.as_array()) {
        Some(a) => a,
        None => return false,
    };
    let wire = match value.get("wire").and_then(|v| v.as_array()) {
        Some(w) => w,
        None => return false,
    };
    for agent in agents {
        if !agent.is_object() {
            return false;
        }
        let def = match agent.get("def") {
            Some(d) if d.is_object() => d,
            _ => return false,
        };
        if !def.get("id").map(|v| v.is_string()).unwrap_or(false) {
            return false;
        }
        for key in ["messages", "log", "inbox"] {
            if !agent.get(key).map(|v| v.is_array()).unwrap_or(false) {
                return false;
            }
        }
    }
    for msg in wire {
        if !msg.is_object() {
            return false;
        }
    }
    true
}

#[derive(Default)]
struct Counters {
    writes: u64,
    skips: u64,
    deferred: u64,
}

struct Pending {
    session: Option<PersistedSession>,
    provider: Option<PersistedSessionProvider>,
    first_at: i64,
    debounce_at: i64,
    cap_at: Option<i64>,
    defer_at: Option<i64>,
}

enum Cmd {
    Schedule {
        id: String,
        session: Option<PersistedSession>,
        provider: Option<PersistedSessionProvider>,
    },
    SaveNow(PersistedSession),
    Flush(Sender<Result<(), String>>),
    Delete(String),
}

pub struct Store {
    tx: Sender<Cmd>,
    persist: bool,
    counters: Arc<Mutex<Counters>>,
}

impl Store {
    pub fn new(opts: StoreOptions) -> Self {
        let persist = opts.persist.unwrap_or(true);
        let debounce_ms = opts.debounce_ms.unwrap_or(DEFAULT_DEBOUNCE_MS);
        let max_wait_ms = opts.max_wait_ms.unwrap_or(DEFAULT_MAX_WAIT_MS);
        let min_write_interval_ms = opts.min_write_interval_ms.unwrap_or(0);
        let throttle_above_bytes = opts.throttle_above_bytes.unwrap_or(DEFAULT_THROTTLE_ABOVE_BYTES);
        let (tx, rx) = mpsc::channel::<Cmd>();
        let counters = Arc::new(Mutex::new(Counters::default()));
        let counters_thread = Arc::clone(&counters);
        std::thread::spawn(move || {
            let mut pending: HashMap<String, Pending> = HashMap::new();
            let mut last_write_at: HashMap<String, i64> = HashMap::new();
            let mut last_written: HashMap<String, WrittenPayload> = HashMap::new();

            let persist = persist;
            let pacing = Pacing {
                debounce_ms,
                max_wait_ms,
                min_write_interval_ms,
                throttle_above_bytes,
            };
            loop {
                let now = now_ms();
                let mut wait_ms: u64 = 1000;
                let mut has_pending = false;
                for entry in pending.values() {
                    let mut deadlines = vec![entry.debounce_at];
                    if let Some(c) = entry.cap_at {
                        deadlines.push(c);
                    }
                    if let Some(d) = entry.defer_at {
                        deadlines.push(d);
                    }
                    for d in deadlines {
                        has_pending = true;
                        let w = (d - now).max(0) as u64;
                        if w < wait_ms {
                            wait_ms = w;
                        }
                    }
                }
                let _ = has_pending;
                let msg = if wait_ms == 0 {
                    match rx.try_recv() {
                        Ok(m) => Some(m),
                        Err(mpsc::TryRecvError::Empty) => None,
                        Err(mpsc::TryRecvError::Disconnected) => break,
                    }
                } else {
                    match rx.recv_timeout(Duration::from_millis(wait_ms)) {
                        Ok(m) => Some(m),
                        Err(RecvTimeoutError::Timeout) => None,
                        Err(RecvTimeoutError::Disconnected) => break,
                    }
                };

                match msg {
                    Some(Cmd::Schedule {
                        id,
                        session,
                        provider,
                    }) => {
                        let now = now_ms();
                        let existing = pending.remove(&id);
                        let (first_at, cap_at) = match existing {
                            Some(e) => (e.first_at, e.cap_at),
                            None => {
                                let cap = if pacing.max_wait_ms > 0 {
                                    Some(now + pacing.max_wait_ms as i64)
                                } else {
                                    None
                                };
                                (now, cap)
                            }
                        };
                        pending.insert(
                            id,
                            Pending {
                                session,
                                provider,
                                first_at,
                                debounce_at: now + pacing.debounce_ms as i64,
                                cap_at,
                                defer_at: None,
                            },
                        );
                        // Payloads are lazily produced; nothing else to do now.
                        let _ = &mut last_write_at;
                    }
                    Some(Cmd::SaveNow(session)) => {
                        if persist {
                            if let Some(id) = session.session.id.clone().into() {
                                if is_valid_session_id(&id) {
                                    pending.remove(&id);
                                    let _ = write_now(
                                        &session,
                                        &mut last_write_at,
                                        &mut last_written,
                                        &counters_thread,
                                    );
                                }
                            }
                        }
                    }
                    Some(Cmd::Flush(ack)) => {
                        let mut entries: Vec<(String, Pending)> = pending.drain().collect();
                        entries.sort_by(|a, b| a.1.first_at.cmp(&b.1.first_at));
                        let mut first_err: Option<String> = None;
                        for (id, entry) in entries {
                            match resolve_entry(entry) {
                                Some(session) => {
                                    if let Err(e) = write_now(
                                        &session,
                                        &mut last_write_at,
                                        &mut last_written,
                                        &counters_thread,
                                    ) {
                                        if first_err.is_none() {
                                            first_err = Some(e);
                                        }
                                    }
                                }
                                None => {
                                    let _ = id;
                                }
                            }
                        }
                        let _ = ack.send(match first_err {
                            Some(e) => Err(e),
                            None => Ok(()),
                        });
                    }
                    Some(Cmd::Delete(id)) => {
                        if persist {
                            if let Some(file) = session_file_path(&id) {
                                pending.remove(&id);
                                last_written.remove(&id);
                                last_write_at.remove(&id);
                                let _ = fs::remove_file(file);
                            }
                        }
                    }
                    None => {}
                }

                // Fire due timers.
                let now = now_ms();
                let ids: Vec<String> = pending.keys().cloned().collect();
                for id in ids {
                    let due_cap = pending
                        .get(&id)
                        .and_then(|e| e.cap_at)
                        .map(|c| c <= now)
                        .unwrap_or(false);
                    if due_cap {
                        if let Some(entry) = pending.remove(&id) {
                            let _ = write_entry(
                                &id,
                                entry,
                                false,
                                &pacing,
                                &mut pending,
                                &mut last_write_at,
                                &mut last_written,
                                &counters_thread,
                            );
                        }
                        continue;
                    }
                    let due = pending
                        .get(&id)
                        .map(|e| e.debounce_at <= now || e.defer_at.map(|d| d <= now).unwrap_or(false))
                        .unwrap_or(false);
                    if due {
                        if let Some(mut entry) = pending.remove(&id) {
                            entry.debounce_at = i64::MAX;
                            entry.defer_at = None;
                            let _ = write_entry(
                                &id,
                                entry,
                                true,
                                &pacing,
                                &mut pending,
                                &mut last_write_at,
                                &mut last_written,
                                &counters_thread,
                            );
                        }
                    }
                }
            }
        });
        Store {
            tx,
            persist,
            counters,
        }
    }

    pub fn list_session_ids(&self) -> Vec<String> {
        let dir = get_paths().sessions_dir;
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => return Vec::new(),
        };
        let mut ids: Vec<String> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            let id = &name[..name.len() - ".json".len()];
            if is_valid_session_id(id) && !ids.iter().any(|x| x == id) {
                ids.push(id.to_string());
            }
        }
        ids.sort();
        ids
    }

    pub fn load_session(&self, id: &str) -> Option<PersistedSession> {
        let file = session_file_path(id)?;
        if !file.exists() {
            return None;
        }
        let text = fs::read_to_string(&file).ok()?;
        let parsed: Value = serde_json::from_str(&text).ok()?;
        if !is_valid_persisted_session(&parsed) {
            return None;
        }
        serde_json::from_value::<PersistedSession>(parsed).ok()
    }

    pub fn load_all(&self) -> Vec<PersistedSession> {
        let mut out: Vec<PersistedSession> = Vec::new();
        for id in self.list_session_ids() {
            if let Some(s) = self.load_session(&id) {
                out.push(s);
            }
        }
        out.sort_by(|a, b| {
            a.session
                .created_at
                .cmp(&b.session.created_at)
                .then_with(|| a.session.id.cmp(&b.session.id))
        });
        out
    }

    pub fn save_session(&self, session: PersistedSession) {
        if !self.persist {
            return;
        }
        let id = session.session.id.clone();
        if !is_valid_session_id(&id) {
            return;
        }
        let _ = self.tx.send(Cmd::Schedule {
            id,
            session: Some(session),
            provider: None,
        });
    }

    pub fn schedule_session<F>(&self, id: &str, provider: F)
    where
        F: Fn() -> Option<PersistedSession> + Send + 'static,
    {
        if !self.persist {
            return;
        }
        if !is_valid_session_id(id) {
            return;
        }
        let _ = self.tx.send(Cmd::Schedule {
            id: id.to_string(),
            session: None,
            provider: Some(Box::new(provider)),
        });
    }

    pub fn save_session_now(&self, session: PersistedSession) {
        if !self.persist {
            return;
        }
        let id = &session.session.id;
        if !is_valid_session_id(id) {
            return;
        }
        let _ = self.tx.send(Cmd::SaveNow(session));
    }

    pub fn flush(&self) {
        if !self.persist {
            return;
        }
        let (tx, rx) = mpsc::channel();
        if self.tx.send(Cmd::Flush(tx)).is_ok() {
            let _ = rx.recv();
        }
    }

    pub fn delete_session(&self, id: &str) {
        if !self.persist {
            return;
        }
        if session_file_path(id).is_none() {
            return;
        }
        let _ = self.tx.send(Cmd::Delete(id.to_string()));
    }

    pub fn stats(&self) -> StoreStats {
        let c = self.counters.lock();
        StoreStats {
            writes: c.writes,
            skips: c.skips,
            deferred: c.deferred,
        }
    }

    /// Block until queued store commands (e.g. Deletes) have been processed.
    pub fn barrier(&self) {
        let (tx, rx) = mpsc::channel();
        if self.tx.send(Cmd::Flush(tx)).is_ok() {
            let _ = rx.recv();
        }
    }
}

struct Pacing {
    debounce_ms: u64,
    max_wait_ms: u64,
    min_write_interval_ms: u64,
    throttle_above_bytes: u64,
}

fn resolve_entry(entry: Pending) -> Option<PersistedSession> {
    if let Some(s) = entry.session {
        return Some(s);
    }
    match entry.provider {
        Some(p) => std::panic::catch_unwind(std::panic::AssertUnwindSafe(p)).ok().flatten(),
        None => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn write_entry(
    id: &str,
    mut entry: Pending,
    paced: bool,
    pacing: &Pacing,
    pending: &mut HashMap<String, Pending>,
    last_write_at: &mut HashMap<String, i64>,
    last_written: &mut HashMap<String, WrittenPayload>,
    counters: &Arc<Mutex<Counters>>,
) -> Result<(), String> {
    if paced && pacing.min_write_interval_ms > 0 {
        let last_bytes = last_written.get(id).map(|w| w.bytes).unwrap_or(0) as u64;
        let big = last_bytes > 0 && last_bytes >= pacing.throttle_above_bytes;
        let last = *last_write_at.get(id).unwrap_or(&0);
        let now = now_ms();
        let wait = if last == 0 {
            0
        } else {
            last + pacing.min_write_interval_ms as i64 - now
        };
        if big && wait > 0 {
            let cap_remain = match entry.cap_at {
                Some(c) => c - now,
                None => i64::MAX,
            };
            let delay = wait.min(cap_remain);
            if delay > 0 {
                counters.lock().deferred += 1;
                entry.debounce_at = i64::MAX;
                entry.defer_at = Some(now + delay);
                pending.insert(id.to_string(), entry);
                return Ok(());
            }
        }
    }
    let session = match resolve_entry(entry) {
        Some(s) => s,
        None => return Ok(()),
    };
    if !is_valid_session_id(&session.session.id) {
        return Ok(());
    }
    write_now(&session, last_write_at, last_written, counters).map(|_| ())
}

fn write_now(
    session: &PersistedSession,
    last_write_at: &mut HashMap<String, i64>,
    last_written: &mut HashMap<String, WrittenPayload>,
    counters: &Arc<Mutex<Counters>>,
) -> Result<(), String> {
    let id = &session.session.id;
    if !is_valid_session_id(id) {
        return Ok(());
    }
    let file = match session_file_path(id) {
        Some(f) => f,
        None => return Ok(()),
    };
    let dir = get_paths().sessions_dir;
    let _ = fs::create_dir_all(&dir);

    let data = serde_json::to_string(session).map_err(|e| e.to_string())?;
    let encoded = data.as_bytes();
    let bytes = encoded.len();
    let hash = sha256_hex(encoded);
    let witness = payload_witness(encoded);
    let file_str = file.to_string_lossy().to_string();

    if let Some(previous) = last_written.get(id) {
        if previous.bytes == bytes
            && previous.hash == hash
            && file_still_matches(&file_str, previous)
        {
            counters.lock().skips += 1;
            last_write_at.insert(id.clone(), now_ms());
            return Ok(());
        }
    }

    if let Err(e) = atomic_write_file_try(&file_str, encoded, Some(0o600)) {
        last_written.remove(id);
        last_write_at.remove(id);
        return Err(e.to_string());
    }
    last_written.insert(
        id.clone(),
        WrittenPayload {
            bytes,
            hash,
            witness,
        },
    );
    last_write_at.insert(id.clone(), now_ms());
    counters.lock().writes += 1;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{AgentStatus, SessionDef};
    use std::sync::mpsc;

    fn sample_session(id: &str, title: &str) -> PersistedSession {
        let now = now_ms();
        let session = SessionDef {
            id: id.to_string(),
            title: title.to_string(),
            cwd: "/tmp".to_string(),
            created_at: now,
            updated_at: now,
            root_agent_id: "a1".to_string(),
        };
        let def = AgentDef {
            id: "a1".to_string(),
            session_id: id.to_string(),
            name: "TO".to_string(),
            layer: 0,
            parent_id: None,
            cwd: "/tmp".to_string(),
            task: String::new(),
            context: None,
            status: AgentStatus::Idle,
            created_at: now,
            updated_at: now,
            completed_at: None,
            result: None,
            error: None,
            runs: 0,
            turns: 0,
        };
        PersistedSession {
            version: 1,
            session,
            agents: vec![PersistedAgent {
                def,
                messages: vec![LlmMessage::user_text("hi")],
                log: vec![],
                inbox: vec![],
                initial_done: None,
            }],
            wire: vec![],
        }
    }

    #[test]
    fn session_id_validation() {
        assert!(is_valid_session_id("abc-123_x.y"));
        assert!(!is_valid_session_id(".."));
        assert!(!is_valid_session_id("a/b"));
        assert!(!is_valid_session_id(""));
        assert!(!is_valid_session_id("CON"));
    }

    #[test]
    fn witness_windows_cover_small_payloads() {
        assert_eq!(witness_windows(100).len(), 1);
        assert_eq!(witness_windows(0).len(), 0);
        let big = witness_windows(200_000);
        assert!(big.len() <= 3);
    }
}
