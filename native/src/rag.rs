//! R6 — built-in RAG so context compaction is lossless. Mirrors src/rag.ts at v0.1.20.

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Arc;

use crate::config::{get_paths, load_config};
use crate::format::one_line;
use crate::fsutil::atomic_write_file;
use crate::store::is_valid_session_id;
use crate::types::{LlmMessage, LogEntry, LogType};
use crate::util::{now_ms, random_id};

pub const RAG_SCHEMA_VERSION: i64 = 1;
pub const RAG_DEFAULT_CHUNK_CHARS: i64 = 1200;
pub const RAG_MIN_CHUNK_CHARS: i64 = 200;
pub const RAG_MAX_CHUNK_CHARS: i64 = 8000;
pub const RAG_DEFAULT_LIMIT: i64 = 5;
pub const RAG_MAX_LIMIT: i64 = 20;
pub const BM25_K1: f64 = 1.2;
pub const BM25_B: f64 = 0.75;
pub const TRIGRAM_MIN_SHARED: usize = 1;
pub const TRIGRAM_MIN_RATIO: f64 = 0.34;
pub const RAG_FLUSH_DELAY_MS: u64 = 5000;
const RAG_CONFIG_CACHE_MS: i64 = 2000;
const RAG_DIR_NAME: &str = "rag";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RagPart {
    #[serde(default)]
    pub index: i64,
    #[serde(default)]
    pub speaker: String,
    #[serde(default)]
    pub text: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RagChunk {
    pub id: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub agent_name: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub first_index: i64,
    #[serde(default)]
    pub last_index: i64,
    #[serde(default)]
    pub log_ids: Vec<String>,
    #[serde(default)]
    pub ts_first: i64,
    #[serde(default)]
    pub ts_last: i64,
    #[serde(default)]
    pub speakers: Vec<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub parts: Vec<RagPart>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compacted_at: Option<i64>,
    #[serde(default)]
    pub created_at: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RagHit {
    #[serde(flatten)]
    pub chunk: RagChunk,
    pub score: f64,
    #[serde(rename = "match")]
    pub match_kind: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RagSearchResult {
    pub ok: bool,
    pub enabled: bool,
    pub query: String,
    pub total: usize,
    pub hits: Vec<RagHit>,
}

#[derive(Clone, Debug, Default)]
pub struct RagSearchOptions {
    pub limit: Option<i64>,
    pub agent: Option<String>,
    pub before: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct RagConfig {
    pub enabled: bool,
    pub chunk_chars: i64,
    pub max_results: i64,
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

pub fn env_rag_enabled_override() -> Option<bool> {
    let raw = std::env::var("INCEPTION_RAG").ok()?;
    let v = raw.trim().to_lowercase();
    if v.is_empty() {
        return None;
    }
    if matches!(v.as_str(), "off" | "0" | "false" | "no" | "none" | "disabled") {
        return Some(false);
    }
    if matches!(v.as_str(), "on" | "1" | "true" | "yes" | "force" | "enabled") {
        return Some(true);
    }
    None
}

pub fn config_rag_enabled(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        Some(Value::String(s)) => {
            let v = s.trim().to_lowercase();
            !matches!(v.as_str(), "off" | "no" | "none" | "false" | "0" | "disabled")
        }
        Some(Value::Object(obj)) => match obj.get("enabled") {
            Some(inner) => config_rag_enabled(Some(inner)),
            None => true,
        },
        _ => true,
    }
}

static RAG_KEY_CACHE: Mutex<Option<(String, i64, Option<Value>)>> = Mutex::new(None);

fn read_rag_key() -> Option<Value> {
    let file = match std::panic::catch_unwind(get_paths) {
        Ok(p) => p.config_file,
        Err(_) => return None,
    };
    let at = now_ms();
    {
        let cache = RAG_KEY_CACHE.lock();
        if let Some((f, t, v)) = cache.as_ref() {
            if *f == file && at - *t < RAG_CONFIG_CACHE_MS {
                return v.clone();
            }
        }
    }
    let value = match load_config() {
        Value::Object(map) => map.get("rag").cloned(),
        _ => None,
    };
    *RAG_KEY_CACHE.lock() = Some((file, at, value.clone()));
    value
}

pub fn reset_rag_config_cache() {
    *RAG_KEY_CACHE.lock() = None;
}

fn clamp_int(v: Option<&Value>, lo: i64, hi: i64, fallback: i64) -> i64 {
    let n = match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() => f,
            _ => return fallback,
        },
        Some(Value::String(s)) => match s.trim().parse::<f64>() {
            Ok(f) if f.is_finite() => f,
            _ => return fallback,
        },
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        _ => return fallback,
    };
    (n.floor() as i64).clamp(lo, hi)
}

pub fn read_rag_config() -> RagConfig {
    let env_on = env_rag_enabled_override();
    let raw = read_rag_key();
    let enabled = match env_on {
        Some(v) => v,
        None => config_rag_enabled(raw.as_ref()),
    };
    let obj = raw.as_ref().and_then(|v| v.as_object());
    RagConfig {
        enabled,
        chunk_chars: clamp_int(
            obj.and_then(|o| o.get("chunkChars")),
            RAG_MIN_CHUNK_CHARS,
            RAG_MAX_CHUNK_CHARS,
            RAG_DEFAULT_CHUNK_CHARS,
        ),
        max_results: clamp_int(
            obj.and_then(|o| o.get("maxResults")),
            1,
            RAG_MAX_LIMIT,
            RAG_DEFAULT_LIMIT,
        ),
    }
}

// ---------------------------------------------------------------------------
// Text: sanitising, tokenising, trigrams
// ---------------------------------------------------------------------------

fn is_base64_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'+' || b == b'/'
}

/// Strip base64 data URLs and long base64-looking runs from text.
pub fn sanitize_for_index(text: &str) -> String {
    let mut s = text.to_string();
    if s.is_empty() {
        return s;
    }
    if s.contains("data:") {
        s = replace_data_urls(&s);
    }
    if s.len() >= 2048 {
        s = replace_blobs(&s);
    }
    s
}

fn replace_data_urls(s: &str) -> String {
    // /data:[a-z0-9.+-]*\/[a-z0-9.+-]*;base64,[A-Za-z0-9+/=]*/gi
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i..].len() >= 5 && bytes[i..i + 5].eq_ignore_ascii_case(b"data:") {
            let mut j = i + 5;
            while j < bytes.len()
                && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'.' || bytes[j] == b'+' || bytes[j] == b'-')
            {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'/' {
                j += 1;
                while j < bytes.len()
                    && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'.' || bytes[j] == b'+' || bytes[j] == b'-')
                {
                    j += 1;
                }
                if bytes[j..].len() >= 7 && bytes[j..j + 7].eq_ignore_ascii_case(b";base64") {
                    j += 7;
                    if j < bytes.len() && bytes[j] == b',' {
                        j += 1;
                        while j < bytes.len() && (is_base64_char(bytes[j]) || bytes[j] == b'=') {
                            j += 1;
                        }
                        out.push_str("[image data omitted]");
                        i = j;
                        continue;
                    }
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn replace_blobs(s: &str) -> String {
    // /[A-Za-z0-9+/]{2048,}={0,2}/g
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if is_base64_char(bytes[i]) {
            let start = i;
            let mut j = i;
            while j < bytes.len() && is_base64_char(bytes[j]) {
                j += 1;
            }
            let run = j - start;
            let mut eq = 0usize;
            while j + eq < bytes.len() && bytes[j + eq] == b'=' && eq < 2 {
                eq += 1;
            }
            if run >= 2048 {
                out.push_str("[binary data omitted]");
                i = j + eq;
                continue;
            }
            out.push_str(&s[start..j + eq]);
            i = j + eq;
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Lowercased `[A-Za-z0-9_]+` tokens.
pub fn tokenize_for_index(text: &str) -> Vec<String> {
    let s = text.to_lowercase();
    let mut out = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            out.push(s[start..i].to_string());
        } else {
            i += 1;
        }
    }
    out
}

/// Distinct lowercased char-3-grams (non-token chars collapse to a space).
pub fn char_trigrams(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut cleaned = String::with_capacity(lower.len());
    let mut last_space = false;
    for ch in lower.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cleaned.push(ch);
            last_space = false;
        } else if !last_space {
            cleaned.push(' ');
            last_space = true;
        }
    }
    let s = cleaned.trim();
    let bytes = s.as_bytes();
    if bytes.len() < 3 {
        return Vec::new();
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for i in 0..=(bytes.len() - 3) {
        let g = &s[i..i + 3];
        // Only slicing ASCII boundaries: every non-space char is ASCII after cleaning.
        if seen.insert(g.to_string()) {
            out.push(g.to_string());
        }
    }
    out
}

/// Verbatim slices of `max` chars (no ellipsis, no trimming).
pub fn split_verbatim(text: &str, max: i64) -> Vec<String> {
    let size = max.max(1);
    let chars: Vec<char> = text.chars().collect();
    if chars.len() as i64 <= size {
        return vec![text.to_string()];
    }
    let size_us = size as usize;
    let mut out = Vec::new();
    let mut p = 0usize;
    while p < chars.len() {
        let end = (p + size_us).min(chars.len());
        out.push(chars[p..end].iter().collect());
        p += size_us;
    }
    out
}

// ---------------------------------------------------------------------------
// Message / log -> verbatim index parts
// ---------------------------------------------------------------------------

fn image_placeholder(n: usize) -> String {
    format!("[{} image{} attached]", n, if n == 1 { "" } else { "s" })
}

fn value_to_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    }
}

pub fn message_index_text(m: &LlmMessage) -> (String, String) {
    match m {
        LlmMessage::User { content } => {
            match content {
                Value::String(s) => ("user".to_string(), sanitize_for_index(s)),
                Value::Array(parts) => {
                    let mut bits: Vec<String> = Vec::new();
                    let mut images = 0usize;
                    for part in parts {
                        let ty = part.get("type").and_then(|v| v.as_str());
                        match ty {
                            Some("text") => {
                                bits.push(value_to_string(part.get("text")));
                            }
                            Some("image_url") => images += 1,
                            _ => {}
                        }
                    }
                    let mut text = sanitize_for_index(&bits.join("\n"));
                    if images > 0 {
                        if !text.is_empty() {
                            text.push('\n');
                        }
                        text.push_str(&image_placeholder(images));
                    }
                    ("user".to_string(), text)
                }
                Value::Null => ("user".to_string(), String::new()),
                other => ("user".to_string(), sanitize_for_index(&value_to_string(Some(other)))),
            }
        }
        LlmMessage::Assistant { content, tool_calls } => {
            let content = match content {
                Value::String(s) => s.clone(),
                _ => String::new(),
            };
            let mut lines: Vec<String> = Vec::new();
            if !content.trim().is_empty() {
                lines.push(sanitize_for_index(&content));
            }
            if let Some(calls) = tool_calls {
                for call in calls {
                    let name = call.function.name.clone();
                    let args = sanitize_for_index(&call.function.arguments);
                    let line = format!("[tool_call {}] {}", name, args);
                    lines.push(line.trim_end().to_string());
                }
            }
            ("assistant".to_string(), lines.join("\n"))
        }
        LlmMessage::Tool { name, content, .. } => {
            let name = name.as_deref().unwrap_or("");
            let speaker = if !name.is_empty() {
                format!("tool:{}", name)
            } else {
                "tool".to_string()
            };
            (speaker, sanitize_for_index(content))
        }
        LlmMessage::System { content } => ("system".to_string(), sanitize_for_index(content)),
    }
}

pub fn log_speaker(e: &LogEntry) -> String {
    match e.entry_type {
        LogType::User => "user".to_string(),
        LogType::Assistant => "assistant".to_string(),
        LogType::ToolCall | LogType::ToolResult => match e.name.as_deref() {
            Some(n) if !n.is_empty() => format!("tool:{}", n),
            _ => "tool".to_string(),
        },
        LogType::MessageIn => match e.from.as_deref() {
            Some(f) if !f.is_empty() => format!("from:{}", f),
            _ => "message_in".to_string(),
        },
        LogType::MessageOut => match e.to.as_deref() {
            Some(t) if !t.is_empty() => format!("to:{}", t),
            _ => "message_out".to_string(),
        },
        _ => e.entry_type.as_str().to_string(),
    }
}

pub fn log_entry_text(e: &LogEntry) -> String {
    let mut bits: Vec<String> = Vec::new();
    let text = sanitize_for_index(&e.text);
    if !text.is_empty() {
        bits.push(text);
    }
    let args = sanitize_for_index(e.args.as_deref().unwrap_or(""));
    if !args.is_empty() {
        bits.push(format!("[args] {}", args));
    }
    bits.join("\n")
}

// ---------------------------------------------------------------------------
// Chunk construction
// ---------------------------------------------------------------------------

struct ChunkBase<'a> {
    session_id: &'a str,
    agent_id: &'a str,
    agent_name: &'a str,
    source: &'a str,
    ts_first: i64,
    ts_last: i64,
    created_at: i64,
    compacted_at: Option<i64>,
}

fn make_chunk(
    base: &ChunkBase,
    parts: Vec<RagPart>,
    id: String,
    first_index: i64,
    last_index: i64,
    log_ids: Vec<String>,
) -> RagChunk {
    let mut speakers: Vec<String> = Vec::new();
    for p in &parts {
        if !speakers.contains(&p.speaker) {
            speakers.push(p.speaker.clone());
        }
    }
    let text = parts
        .iter()
        .map(|p| p.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    RagChunk {
        id,
        session_id: base.session_id.to_string(),
        agent_id: base.agent_id.to_string(),
        agent_name: base.agent_name.to_string(),
        source: base.source.to_string(),
        first_index,
        last_index,
        log_ids,
        ts_first: base.ts_first,
        ts_last: base.ts_last,
        speakers,
        text,
        parts,
        compacted_at: base.compacted_at,
        created_at: base.created_at,
    }
}

pub struct BuildMessageChunksOptions<'a> {
    pub session_id: &'a str,
    pub agent_id: &'a str,
    pub agent_name: &'a str,
    pub messages: &'a [LlmMessage],
    pub from_index: Option<i64>,
    pub to_index: Option<i64>,
    pub chunk_chars: Option<i64>,
    pub ts: i64,
    pub compacted_at: Option<i64>,
}

pub fn build_message_chunks(opts: &BuildMessageChunksOptions) -> Vec<RagChunk> {
    let messages = opts.messages;
    let from = opts.from_index.unwrap_or(0).max(0) as usize;
    let to_req = opts.to_index.unwrap_or(messages.len() as i64).max(from as i64) as usize;
    let to = to_req.min(messages.len());
    let limit_tmp = opts.chunk_chars.map(Value::from);
    let limit = clamp_int(
        limit_tmp.as_ref(),
        RAG_MIN_CHUNK_CHARS,
        RAG_MAX_CHUNK_CHARS,
        RAG_DEFAULT_CHUNK_CHARS,
    ) as usize;

    let base = ChunkBase {
        session_id: opts.session_id,
        agent_id: opts.agent_id,
        agent_name: opts.agent_name,
        source: "messages",
        ts_first: opts.ts,
        ts_last: opts.ts,
        created_at: opts.ts,
        compacted_at: opts.compacted_at,
    };
    let mut chunks: Vec<RagChunk> = Vec::new();
    struct Cur {
        parts: Vec<RagPart>,
        len: usize,
        first: usize,
        last: usize,
    }
    let mut cur: Option<Cur> = None;
    let flush_cur = |chunks: &mut Vec<RagChunk>, cur: &mut Option<Cur>| {
        if let Some(c) = cur.take() {
            if c.parts.is_empty() {
                return;
            }
            let id = format!("{}|{}|m{}-{}", opts.session_id, opts.agent_id, c.first, c.last);
            chunks.push(make_chunk(
                &base,
                c.parts,
                id,
                c.first as i64,
                c.last as i64,
                Vec::new(),
            ));
        }
    };

    for i in from..to {
        let (speaker, text) = message_index_text(&messages[i]);
        let text_len = text.chars().count();
        if text_len > limit {
            flush_cur(&mut chunks, &mut cur);
            let pieces = split_verbatim(&text, limit as i64);
            for (k, piece) in pieces.into_iter().enumerate() {
                let id = format!("{}|{}|m{}-{}#{}", opts.session_id, opts.agent_id, i, i, k);
                chunks.push(make_chunk(
                    &base,
                    vec![RagPart {
                        index: i as i64,
                        speaker: speaker.clone(),
                        text: piece,
                    }],
                    id,
                    i as i64,
                    i as i64,
                    Vec::new(),
                ));
            }
            continue;
        }
        let join_cost = if cur.as_ref().map(|c| !c.parts.is_empty()).unwrap_or(false) {
            1
        } else {
            0
        };
        if let Some(c) = &cur {
            if c.len + text_len + join_cost > limit {
                flush_cur(&mut chunks, &mut cur);
            }
        }
        if cur.is_none() {
            cur = Some(Cur {
                parts: Vec::new(),
                len: 0,
                first: i,
                last: i,
            });
        }
        let c = cur.as_mut().unwrap();
        let extra = if c.parts.is_empty() { 0 } else { 1 };
        c.parts.push(RagPart {
            index: i as i64,
            speaker,
            text,
        });
        c.len += text_len + extra;
        c.last = i;
    }
    flush_cur(&mut chunks, &mut cur);
    chunks
}

pub struct BuildLogChunksOptions<'a> {
    pub session_id: &'a str,
    pub agent_id: &'a str,
    pub agent_name: &'a str,
    pub entry: &'a LogEntry,
    pub chunk_chars: Option<i64>,
}

pub fn build_log_chunks(opts: &BuildLogChunksOptions) -> Vec<RagChunk> {
    let e = opts.entry;
    let text = log_entry_text(e);
    if text.is_empty() {
        return Vec::new();
    }
    let limit_tmp = opts.chunk_chars.map(Value::from);
    let limit = clamp_int(
        limit_tmp.as_ref(),
        RAG_MIN_CHUNK_CHARS,
        RAG_MAX_CHUNK_CHARS,
        RAG_DEFAULT_CHUNK_CHARS,
    ) as usize;
    let speaker = log_speaker(e);
    let ts = if e.ts > 0 { e.ts } else { now_ms() };
    let pieces = split_verbatim(&text, limit as i64);
    let base = ChunkBase {
        session_id: opts.session_id,
        agent_id: opts.agent_id,
        agent_name: opts.agent_name,
        source: "log",
        ts_first: ts,
        ts_last: ts,
        created_at: ts,
        compacted_at: None,
    };
    if pieces.len() == 1 {
        return vec![make_chunk(
            &base,
            vec![RagPart {
                index: -1,
                speaker,
                text: pieces[0].clone(),
            }],
            format!("{}|{}|{}", opts.session_id, opts.agent_id, e.id),
            -1,
            -1,
            vec![e.id.clone()],
        )];
    }
    pieces
        .into_iter()
        .enumerate()
        .map(|(k, piece)| {
            make_chunk(
                &base,
                vec![RagPart {
                    index: -1,
                    speaker: speaker.clone(),
                    text: piece,
                }],
                format!("{}|{}|{}#{}", opts.session_id, opts.agent_id, e.id, k),
                -1,
                -1,
                vec![e.id.clone()],
            )
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

pub fn rag_dir() -> String {
    Path::new(&get_paths().home)
        .join(RAG_DIR_NAME)
        .to_string_lossy()
        .to_string()
}

pub fn rag_index_path(session_id: &str) -> Option<String> {
    if !is_valid_session_id(session_id) {
        return None;
    }
    Some(
        Path::new(&rag_dir())
            .join(format!("{}.jsonl", session_id))
            .to_string_lossy()
            .to_string(),
    )
}

fn js_number(v: Option<&Value>) -> Option<f64> {
    match v {
        None | Some(Value::Null) => Some(0.0),
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok()
            }
        }
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        _ => None,
    }
}

fn json_str_or(v: Option<&Value>, default: &str) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => default.to_string(),
    }
}

fn normalize_chunk(rec: &Value) -> Option<RagChunk> {
    if !rec.is_object() {
        return None;
    }
    if let Some(v) = rec.get("v") {
        if js_number(Some(v)) != Some(RAG_SCHEMA_VERSION as f64) {
            return None;
        }
    }
    let id = match rec.get("id").and_then(|v| v.as_str()) {
        Some(s) if !s.is_empty() => s.to_string(),
        _ => return None,
    };
    let text = match rec.get("text").and_then(|v| v.as_str()) {
        Some(s) => s.to_string(),
        None => return None,
    };
    let mut parts: Vec<RagPart> = Vec::new();
    if let Some(arr) = rec.get("parts").and_then(|v| v.as_array()) {
        for p in arr {
            if !p.is_object() {
                continue;
            }
            let index = js_number(p.get("index")).map(|f| f.trunc() as i64).unwrap_or(-1);
            parts.push(RagPart {
                index,
                speaker: json_str_or(p.get("speaker"), "unknown"),
                text: json_str_or(p.get("text"), ""),
            });
        }
    }
    if parts.is_empty() {
        parts.push(RagPart {
            index: -1,
            speaker: "unknown".to_string(),
            text: text.clone(),
        });
    }
    let num = |key: &str, d: f64| -> f64 { js_number(rec.get(key)).unwrap_or(d) };
    let created_at = num("createdAt", 0.0);
    let source = if rec.get("source").and_then(|v| v.as_str()) == Some("log") {
        "log"
    } else {
        "messages"
    };
    let log_ids = rec
        .get("logIds")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| json_str_or(Some(x), "")).collect())
        .unwrap_or_default();
    let speakers = rec
        .get("speakers")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().map(|x| json_str_or(Some(x), "")).collect())
        .unwrap_or_default();
    let compacted_at = match rec.get("compactedAt") {
        Some(v) if js_number(Some(v)).map(|f| f.is_finite()).unwrap_or(false) => {
            js_number(Some(v)).map(|f| f as i64)
        }
        _ => None,
    };
    Some(RagChunk {
        id,
        session_id: json_str_or(rec.get("sessionId"), ""),
        agent_id: json_str_or(rec.get("agentId"), ""),
        agent_name: json_str_or(rec.get("agentName"), ""),
        source: source.to_string(),
        first_index: num("firstIndex", -1.0).trunc() as i64,
        last_index: num("lastIndex", -1.0).trunc() as i64,
        log_ids,
        ts_first: num("tsFirst", created_at as f64) as i64,
        ts_last: num("tsLast", created_at as f64) as i64,
        speakers,
        text,
        parts,
        compacted_at,
        created_at: created_at as i64,
    })
}

pub fn load_rag_chunks(session_id: &str) -> Vec<RagChunk> {
    let file = match rag_index_path(session_id) {
        Some(f) => f,
        None => return Vec::new(),
    };
    if !Path::new(&file).exists() {
        return Vec::new();
    }
    let raw = match fs::read_to_string(&file) {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let mut out = Vec::new();
    for line in raw.split('\n') {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(t) {
            if let Some(chunk) = normalize_chunk(&v) {
                out.push(chunk);
            }
        }
    }
    out
}

#[derive(Serialize)]
struct RagRecord<'a> {
    v: i64,
    #[serde(flatten)]
    chunk: &'a RagChunk,
}

/// Merge `chunks` into the session's index (deduplicated by `id`) and rewrite atomically.
pub fn append_rag_chunks(session_id: &str, chunks: &[RagChunk]) -> usize {
    let file = match rag_index_path(session_id) {
        Some(f) => f,
        None => return 0,
    };
    if chunks.is_empty() {
        return 0;
    }
    let existing = load_rag_chunks(session_id);
    let mut seen: HashSet<String> = existing.iter().map(|c| c.id.clone()).collect();
    let mut fresh: Vec<&RagChunk> = Vec::new();
    for c in chunks {
        if c.id.is_empty() {
            continue;
        }
        if seen.insert(c.id.clone()) {
            fresh.push(c);
        }
    }
    if fresh.is_empty() {
        return 0;
    }
    let dir = rag_dir();
    if !Path::new(&dir).exists() {
        let _ = fs::create_dir_all(&dir);
    }
    let mut lines: Vec<String> = Vec::with_capacity(existing.len() + fresh.len());
    for c in existing.iter().chain(fresh.iter().copied()) {
        let rec = RagRecord {
            v: RAG_SCHEMA_VERSION,
            chunk: c,
        };
        match serde_json::to_string(&rec) {
            Ok(s) => lines.push(s),
            Err(_) => return 0,
        }
    }
    let mut data = lines.join("\n");
    data.push('\n');
    atomic_write_file(&file, data.as_bytes(), Some(0o600));
    fresh.len()
}

// ---------------------------------------------------------------------------
// Compaction hook
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct RecordCompactionOptions<'a> {
    pub session_id: &'a str,
    pub agent_id: &'a str,
    pub agent_name: &'a str,
    pub messages: &'a [LlmMessage],
    pub tail_start: i64,
    pub chunk_chars: Option<i64>,
    pub at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordCompactionResult {
    pub ok: bool,
    pub enabled: bool,
    pub index_from: i64,
    pub index_to: i64,
    pub chunks: usize,
    pub written: usize,
}

pub fn record_compaction(opts: &RecordCompactionOptions) -> RecordCompactionResult {
    let messages = opts.messages;
    let tail_start = opts.tail_start.max(0) as usize;
    let to = messages.len().min(tail_start) as i64;
    let cfg = read_rag_config();
    let empty = RecordCompactionResult {
        ok: true,
        enabled: cfg.enabled,
        index_from: 0,
        index_to: to,
        chunks: 0,
        written: 0,
    };
    if !cfg.enabled || to <= 0 {
        return empty;
    }
    let at = opts.at.unwrap_or_else(now_ms);
    let chunks = build_message_chunks(&BuildMessageChunksOptions {
        session_id: opts.session_id,
        agent_id: opts.agent_id,
        agent_name: opts.agent_name,
        messages,
        from_index: Some(0),
        to_index: Some(to),
        chunk_chars: Some(opts.chunk_chars.unwrap_or(cfg.chunk_chars)),
        ts: at,
        compacted_at: Some(at),
    });
    let written = append_rag_chunks(opts.session_id, &chunks);
    RecordCompactionResult {
        ok: true,
        enabled: true,
        index_from: 0,
        index_to: to,
        chunks: chunks.len(),
        written,
    }
}

// ---------------------------------------------------------------------------
// Buffered append (RagIndexer)
// ---------------------------------------------------------------------------

struct IndexerInner {
    queue: Vec<RagChunk>,
    armed_token: Option<u64>,
    next_token: u64,
    delay_ms: u64,
    writes: u64,
    pushed: u64,
}

#[derive(Clone)]
pub struct RagIndexer {
    inner: Arc<Mutex<IndexerInner>>,
}

impl Default for RagIndexer {
    fn default() -> Self {
        Self::new(Some(RAG_FLUSH_DELAY_MS as u64))
    }
}

impl RagIndexer {
    pub fn new(delay_ms: Option<u64>) -> Self {
        RagIndexer {
            inner: Arc::new(Mutex::new(IndexerInner {
                queue: Vec::new(),
                armed_token: None,
                next_token: 1,
                delay_ms: delay_ms.unwrap_or(RAG_FLUSH_DELAY_MS),
                writes: 0,
                pushed: 0,
            })),
        }
    }

    pub fn config(&self) -> RagConfig {
        read_rag_config()
    }

    pub fn push_log(&self, session_id: &str, agent_id: &str, agent_name: &str, entry: &LogEntry) -> bool {
        let cfg = self.config();
        if !cfg.enabled {
            return false;
        }
        let chunks = build_log_chunks(&BuildLogChunksOptions {
            session_id,
            agent_id,
            agent_name,
            entry,
            chunk_chars: Some(cfg.chunk_chars),
        });
        if chunks.is_empty() {
            return false;
        }
        {
            let mut inner = self.inner.lock();
            let n = chunks.len() as u64;
            inner.queue.extend(chunks);
            inner.pushed += n;
        }
        self.arm();
        true
    }

    pub fn push(&self, chunk: RagChunk) {
        if chunk.id.is_empty() {
            return;
        }
        {
            let mut inner = self.inner.lock();
            inner.queue.push(chunk);
            inner.pushed += 1;
        }
        self.arm();
    }

    pub fn pending(&self) -> usize {
        self.inner.lock().queue.len()
    }

    pub fn stats(&self) -> (u64, u64, usize) {
        let inner = self.inner.lock();
        (inner.pushed, inner.writes, inner.queue.len())
    }

    pub fn is_armed(&self) -> bool {
        self.inner.lock().armed_token.is_some()
    }

    fn arm(&self) {
        let delay_ms;
        let token;
        {
            let mut inner = self.inner.lock();
            if inner.armed_token.is_some() {
                return;
            }
            token = inner.next_token;
            inner.next_token += 1;
            inner.armed_token = Some(token);
            delay_ms = inner.delay_ms;
        }
        let this = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
            let should_flush = {
                let mut inner = this.inner.lock();
                if inner.armed_token == Some(token) {
                    inner.armed_token = None;
                    true
                } else {
                    false
                }
            };
            if should_flush {
                let _ = this.flush();
            }
        });
    }

    pub fn flush(&self) -> usize {
        let queue: Vec<RagChunk> = {
            let mut inner = self.inner.lock();
            inner.armed_token = None;
            std::mem::take(&mut inner.queue)
        };
        if queue.is_empty() {
            return 0;
        }
        let mut order: Vec<String> = Vec::new();
        let mut by_session: HashMap<String, Vec<RagChunk>> = HashMap::new();
        for c in queue {
            let sid = c.session_id.clone();
            if !by_session.contains_key(&sid) {
                order.push(sid.clone());
            }
            by_session.entry(sid).or_default().push(c);
        }
        let mut written = 0usize;
        for sid in order {
            let chunks = by_session.remove(&sid).unwrap_or_default();
            self.inner.lock().writes += 1;
            written += append_rag_chunks(&sid, &chunks);
        }
        written
    }

    pub fn dispose(&self) {
        let mut inner = self.inner.lock();
        inner.armed_token = None;
    }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

struct DocStats {
    counts: HashMap<String, usize>,
    len: usize,
}

fn doc_stats(text: &str) -> DocStats {
    let toks = tokenize_for_index(text);
    let mut counts: HashMap<String, usize> = HashMap::new();
    for t in &toks {
        *counts.entry(t.clone()).or_insert(0) += 1;
    }
    DocStats {
        counts,
        len: toks.len(),
    }
}

fn matches_agent(chunk: &RagChunk, agent: Option<&str>) -> bool {
    let agent = match agent {
        Some(a) if !a.trim().is_empty() => a.trim().to_lowercase(),
        _ => return true,
    };
    chunk.agent_id.to_lowercase() == agent || chunk.agent_name.to_lowercase() == agent
}

/// Rank pre-filtered chunks. Pure and deterministic.
pub fn search_rag_chunks(
    chunks: &[RagChunk],
    query: &str,
    opts: &RagSearchOptions,
) -> (Vec<RagHit>, usize) {
    let total = chunks.len();
    let limit = { let lt = opts.limit.map(Value::from); clamp_int(lt.as_ref(), 1, RAG_MAX_LIMIT, RAG_DEFAULT_LIMIT) } as usize;
    let before = opts.before;
    let candidates: Vec<&RagChunk> = chunks
        .iter()
        .filter(|c| {
            if !matches_agent(c, opts.agent.as_deref()) {
                return false;
            }
            if let Some(b) = before {
                if c.ts_last > b {
                    return false;
                }
            }
            true
        })
        .collect();
    if candidates.is_empty() {
        return (Vec::new(), total);
    }

    let mut q_tokens: Vec<String> = Vec::new();
    for t in tokenize_for_index(query) {
        if !q_tokens.contains(&t) {
            q_tokens.push(t);
        }
    }
    let mut stats: Vec<DocStats> = Vec::with_capacity(candidates.len());
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut total_len = 0usize;
    if !q_tokens.is_empty() {
        for c in &candidates {
            let s = doc_stats(&c.text);
            total_len += s.len;
            for q in &q_tokens {
                if s.counts.contains_key(q) {
                    *df.entry(q.clone()).or_insert(0) += 1;
                }
            }
            stats.push(s);
        }
    }
    let n = candidates.len() as f64;
    let avgdl = if !candidates.is_empty() && total_len > 0 {
        total_len as f64 / n
    } else {
        1.0
    };
    let mut bm25: Vec<RagHit> = Vec::new();
    if !q_tokens.is_empty() {
        for (i, c) in candidates.iter().enumerate() {
            let s = &stats[i];
            let mut score = 0.0f64;
            for q in &q_tokens {
                let f = *s.counts.get(q).unwrap_or(&0) as f64;
                if f == 0.0 {
                    continue;
                }
                let dfq = *df.get(q).unwrap_or(&0) as f64;
                let idf = (1.0 + (n - dfq + 0.5) / (dfq + 0.5)).ln();
                score += idf
                    * ((f * (BM25_K1 + 1.0))
                        / (f + BM25_K1 * (1.0 - BM25_B + (BM25_B * s.len as f64) / avgdl)));
            }
            if score > 0.0 {
                bm25.push(RagHit {
                    chunk: (*c).clone(),
                    score,
                    match_kind: "bm25".to_string(),
                });
            }
        }
    }

    let mut hits = bm25;
    if hits.is_empty() {
        let q_grams = char_trigrams(query);
        if !q_grams.is_empty() {
            let mut trig: Vec<RagHit> = Vec::new();
            for c in &candidates {
                let d_grams: HashSet<String> = char_trigrams(&c.text).into_iter().collect();
                let mut shared = 0usize;
                for g in &q_grams {
                    if d_grams.contains(g) {
                        shared += 1;
                    }
                }
                if shared < TRIGRAM_MIN_SHARED {
                    continue;
                }
                let ratio = shared as f64 / q_grams.len() as f64;
                if ratio < TRIGRAM_MIN_RATIO {
                    continue;
                }
                trig.push(RagHit {
                    chunk: (*c).clone(),
                    score: (ratio * 1000.0).round() / 1000.0,
                    match_kind: "trigram".to_string(),
                });
            }
            hits = trig;
        }
    }

    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.chunk.ts_last.cmp(&a.chunk.ts_last))
            .then_with(|| a.chunk.id.cmp(&b.chunk.id))
    });
    hits.truncate(limit);
    (hits, total)
}

pub fn rag_search(session_id: &str, query: &str, opts: &RagSearchOptions) -> RagSearchResult {
    let cfg = read_rag_config();
    let mut result = RagSearchResult {
        ok: true,
        enabled: cfg.enabled,
        query: query.to_string(),
        total: 0,
        hits: Vec::new(),
    };
    if !cfg.enabled {
        return result;
    }
    if !is_valid_session_id(session_id) {
        return result;
    }
    let chunks = load_rag_chunks(session_id);
    result.total = chunks.len();
    if query.trim().is_empty() || chunks.is_empty() {
        return result;
    }
    let mut o = opts.clone();
    if o.limit.is_none() {
        o.limit = Some(cfg.max_results);
    }
    let (hits, _) = search_rag_chunks(&chunks, query, &o);
    result.hits = hits;
    result
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

fn iso_time(ts_ms: i64) -> String {
    use chrono::TimeZone;
    match chrono::Utc.timestamp_millis_opt(ts_ms) {
        chrono::LocalResult::Single(dt) => dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        _ => ts_ms.to_string(),
    }
}

pub fn format_recall_result(res: &RagSearchResult) -> String {
    if !res.enabled {
        return "recall: the RAG archive is disabled (INCEPTION_RAG=off). Nothing was indexed.".to_string();
    }
    let q = one_line(&res.query, 80, "…");
    let chunk_word = |n: usize| if n == 1 { "chunk" } else { "chunks" };
    if res.hits.is_empty() {
        if res.total == 0 {
            return "recall: this session has no archived chunks yet (the archive is written when the history is compacted).".to_string();
        }
        return format!(
            "recall: no match for \"{}\" in {} archived {}.",
            q,
            res.total,
            chunk_word(res.total)
        );
    }
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!(
        "recall: {} of {} archived {} for \"{}\"",
        res.hits.len(),
        res.total,
        chunk_word(res.total),
        q
    ));
    for (i, h) in res.hits.iter().enumerate() {
        let c = &h.chunk;
        let range = if c.source == "messages" {
            format!("messages {}-{}", c.first_index, c.last_index)
        } else {
            let ids = if c.log_ids.is_empty() {
                "(unknown)".to_string()
            } else {
                c.log_ids.join(", ")
            };
            format!("log entries {}", ids)
        };
        let when_ts = if c.ts_last != 0 { c.ts_last } else { c.created_at };
        let when = iso_time(when_ts);
        let kind = if c.compacted_at.is_some() { "compacted" } else { c.source.as_str() };
        lines.push(String::new());
        lines.push(format!(
            "{}. [score {:.3} · {} · {}] agent {} ({}), {}, {}, {}",
            i + 1,
            h.score,
            h.match_kind,
            kind,
            c.agent_name,
            c.agent_id,
            range,
            when,
            if c.speakers.is_empty() {
                "unknown".to_string()
            } else {
                c.speakers.join("/")
            }
        ));
        for p in &c.parts {
            let where_ = if p.index >= 0 {
                format!("#{} ", p.index)
            } else {
                String::new()
            };
            lines.push(format!("   >> {}{}: {}", where_, p.speaker, p.text));
        }
    }
    lines.join("\n")
}

#[allow(dead_code)]
fn _keep_random_id_used() -> String {
    random_id("r", 4)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_and_trigrams() {
        assert_eq!(
            tokenize_for_index("Hello, World_2!"),
            vec!["hello", "world_2"]
        );
        let grams = char_trigrams("compact");
        assert!(grams.contains(&"com".to_string()));
        assert_eq!(char_trigrams("ab").len(), 0);
    }

    #[test]
    fn sanitize_omits_data_urls() {
        let s = sanitize_for_index("look data:image/png;base64,AAAA end");
        assert_eq!(s, "look [image data omitted] end");
    }

    #[test]
    fn chunk_building_and_search() {
        let msgs = vec![
            LlmMessage::user_text("the quick brown fox"),
            LlmMessage::assistant(Value::String("jumps over the lazy dog".into()), None),
        ];
        let chunks = build_message_chunks(&BuildMessageChunksOptions {
            session_id: "s1",
            agent_id: "a1",
            agent_name: "TO",
            messages: &msgs,
            from_index: None,
            to_index: None,
            chunk_chars: None,
            ts: 1000,
            compacted_at: Some(1000),
        });
        assert_eq!(chunks.len(), 1);
        assert!(chunks[0].text.contains("quick brown fox"));
        let (hits, total) = search_rag_chunks(&chunks, "brown fox", &RagSearchOptions::default());
        assert_eq!(total, 1);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].match_kind, "bm25");
    }
}
