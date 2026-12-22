//! OpenAI-compatible chat completions client. Mirrors src/llm.ts at v0.1.20.

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::time::Duration;

use crate::config::resolve_chat_endpoint;
use crate::types::{ChatResult, ChatToolDef, ChatUsage, ImageUrlPart, LlmContentPart, LlmMessage, ToolCall};
use crate::util::generate_tool_call_id;
use crate::version::VERSION;

const MAX_ATTEMPTS: usize = 4;
const RETRY_BASE_MS: u64 = 200;
const RETRY_MAX_MS: u64 = 5000;
const RETRYABLE_STATUS: [u16; 4] = [408, 409, 425, 429];

#[derive(Clone, Debug)]
pub struct ChatError {
    pub message: String,
    pub aborted: bool,
    pub status: Option<u16>,
    pub non_retryable: bool,
}

impl ChatError {
    fn plain(message: impl Into<String>) -> Self {
        ChatError {
            message: message.into(),
            aborted: false,
            status: None,
            non_retryable: false,
        }
    }
    fn aborted() -> Self {
        ChatError {
            message: "Request aborted".to_string(),
            aborted: true,
            status: None,
            non_retryable: false,
        }
    }
    fn non_retryable(message: impl Into<String>) -> Self {
        ChatError {
            message: message.into(),
            aborted: false,
            status: None,
            non_retryable: true,
        }
    }
}

impl std::fmt::Display for ChatError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ChatError {}

pub struct ChatOptions {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub messages: Vec<Value>,
    pub tools: Vec<ChatToolDef>,
    pub signal: Option<Arc<AtomicBool>>,
    pub max_tokens: Option<i64>,
    pub temperature: Option<f64>,
    pub headers: BTreeMap<String, String>,
    pub on_content: Option<Box<dyn Fn(&str) + Send>>,
    pub on_reasoning: Option<Box<dyn Fn(&str) + Send>>,
    pub on_retry: Option<Box<dyn Fn(usize, &str) + Send>>,
}

impl ChatOptions {
    pub fn new(base_url: impl Into<String>, api_key: impl Into<String>, model: impl Into<String>, messages: Vec<Value>) -> Self {
        ChatOptions {
            base_url: base_url.into(),
            api_key: api_key.into(),
            model: model.into(),
            messages,
            tools: Vec::new(),
            signal: None,
            max_tokens: None,
            temperature: None,
            headers: BTreeMap::new(),
            on_content: None,
            on_reasoning: None,
            on_retry: None,
        }
    }
    fn is_aborted(&self) -> bool {
        self.signal
            .as_ref()
            .map(|s| s.load(Ordering::SeqCst))
            .unwrap_or(false)
    }
}

fn truncate_text(text: &str, max: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = clean.chars().collect();
    if chars.len() > max {
        let mut s: String = chars[..max].iter().collect();
        s.push('…');
        s
    } else {
        clean
    }
}

fn sleep_abortable(ms: u64, signal: Option<&Arc<AtomicBool>>) -> Result<(), ChatError> {
    let mut remaining = ms;
    while remaining > 0 {
        if signal.map(|s| s.load(Ordering::SeqCst)).unwrap_or(false) {
            return Err(ChatError::aborted());
        }
        let chunk = remaining.min(50);
        std::thread::sleep(Duration::from_millis(chunk));
        remaining -= chunk;
    }
    if signal.map(|s| s.load(Ordering::SeqCst)).unwrap_or(false) {
        return Err(ChatError::aborted());
    }
    Ok(())
}

fn retry_delay_ms(failed_attempt: usize) -> u64 {
    let delay = RETRY_BASE_MS.saturating_mul(1u64 << (failed_attempt.saturating_sub(1)).min(16));
    delay.min(RETRY_MAX_MS)
}

fn is_retryable_status(status: u16) -> bool {
    status >= 500 || RETRYABLE_STATUS.contains(&status)
}

fn string_nonempty(v: Option<&Value>) -> Option<String> {
    v.and_then(|x| x.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

fn extract_error_message(parsed: &Value) -> Option<String> {
    if let Some(s) = parsed.as_str() {
        return if s.is_empty() { None } else { Some(s.to_string()) };
    }
    if !parsed.is_object() {
        return None;
    }
    if let Some(err) = parsed.get("error") {
        if let Some(s) = err.as_str() {
            if !s.is_empty() {
                return Some(s.to_string());
            }
        }
        if err.is_object() {
            for key in ["message", "detail", "error"] {
                if let Some(s) = string_nonempty(err.get(key)) {
                    return Some(s);
                }
            }
        }
    }
    for key in ["message", "detail", "msg"] {
        if let Some(s) = string_nonempty(parsed.get(key)) {
            return Some(s);
        }
    }
    None
}

fn format_api_error(error: &Value) -> String {
    let wrapper = json!({ "error": error });
    if let Some(extracted) = extract_error_message(&wrapper) {
        return extracted;
    }
    match serde_json::to_string(error) {
        Ok(s) => truncate_text(&s, 300),
        Err(_) => error.to_string(),
    }
}

fn format_http_error(status: u16, status_text: &str, body: &str) -> String {
    let mut detail = body.trim().to_string();
    if !detail.is_empty() {
        if let Ok(parsed) = serde_json::from_str::<Value>(&detail) {
            if let Some(extracted) = extract_error_message(&parsed) {
                detail = extracted;
            }
        }
    }
    detail = truncate_text(&detail, 500);
    let label = if !status_text.is_empty() {
        format!("HTTP {} {}", status, status_text)
    } else {
        format!("HTTP {}", status)
    };
    if detail.is_empty() {
        format!("LLM request failed ({})", label)
    } else {
        format!("LLM request failed ({}): {}", label, detail)
    }
}

fn map_usage(raw: Option<&Value>) -> Option<ChatUsage> {
    let raw = raw?;
    if !raw.is_object() {
        return None;
    }
    let num = |v: Option<&Value>| -> Option<i64> {
        match v {
            Some(Value::Number(n)) => n.as_f64().filter(|f| f.is_finite()).map(|f| f as i64),
            _ => None,
        }
    };
    let prompt = num(raw.get("prompt_tokens").or_else(|| raw.get("promptTokens")));
    let completion = num(raw.get("completion_tokens").or_else(|| raw.get("completionTokens")));
    let total = num(raw.get("total_tokens").or_else(|| raw.get("totalTokens")));
    if prompt.is_none() && completion.is_none() && total.is_none() {
        return None;
    }
    Some(ChatUsage {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
    })
}

// ---------------------------------------------------------------------------
// Response accumulation
// ---------------------------------------------------------------------------

struct ToolAcc {
    id: String,
    name: String,
    args: String,
}

enum Ev {
    Content(String),
    Reasoning(String),
    Done(ChatResult),
    Err(ChatError),
}

struct Accumulator {
    content: String,
    reasoning: String,
    finish_reason: String,
    usage: Option<ChatUsage>,
    tool_calls: BTreeMap<i64, ToolAcc>,
    emitted: bool,
    tx: Sender<Ev>,
    aborted: Option<Arc<AtomicBool>>,
}

impl Accumulator {
    fn new(tx: Sender<Ev>, aborted: Option<Arc<AtomicBool>>) -> Self {
        Accumulator {
            content: String::new(),
            reasoning: String::new(),
            finish_reason: String::new(),
            usage: None,
            tool_calls: BTreeMap::new(),
            emitted: false,
            tx,
            aborted,
        }
    }

    fn is_aborted(&self) -> bool {
        self.aborted
            .as_ref()
            .map(|s| s.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    fn handle_chunk(&mut self, chunk: &Value) -> Result<(), ChatError> {
        if !chunk.is_object() {
            return Ok(());
        }
        if let Some(err) = chunk.get("error") {
            if !err.is_null() && !(err.is_string() && err.as_str() == Some("")) {
                return Err(ChatError::non_retryable(format!(
                    "LLM API error: {}",
                    format_api_error(err)
                )));
            }
        }
        if let Some(usage) = map_usage(chunk.get("usage")) {
            self.usage = Some(usage);
        }
        let choices: &[Value] = chunk
            .get("choices")
            .and_then(|c| c.as_array())
            .map(|a| a.as_slice())
            .unwrap_or(&[]);
        for choice in choices {
            if !choice.is_object() {
                continue;
            }
            if let Some(fr) = choice.get("finish_reason").and_then(|v| v.as_str()) {
                if !fr.is_empty() {
                    self.finish_reason = fr.to_string();
                }
            }
            let payload = choice
                .get("delta")
                .filter(|v| !v.is_null())
                .or_else(|| choice.get("message"));
            if let Some(p) = payload {
                if p.is_object() {
                    self.handle_message_delta(p)?;
                }
            }
        }
        Ok(())
    }

    fn handle_message_delta(&mut self, delta: &Value) -> Result<(), ChatError> {
        if let Some(content) = delta.get("content").and_then(|v| v.as_str()) {
            if !content.is_empty() {
                if self.is_aborted() {
                    return Err(ChatError::aborted());
                }
                self.emitted = true;
                self.content.push_str(content);
                let _ = self.tx.send(Ev::Content(content.to_string()));
            }
        }
        let mut reasoning_delta = delta
            .get("reasoning_content")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty());
        if reasoning_delta.is_none() {
            reasoning_delta = delta
                .get("reasoning")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty());
        }
        if let Some(r) = reasoning_delta {
            if self.is_aborted() {
                return Err(ChatError::aborted());
            }
            self.emitted = true;
            self.reasoning.push_str(r);
            let _ = self.tx.send(Ev::Reasoning(r.to_string()));
        }
        if let Some(calls) = delta.get("tool_calls").and_then(|v| v.as_array()) {
            for (i, tc) in calls.iter().enumerate() {
                self.handle_tool_call_delta(tc, i as i64);
            }
        }
        Ok(())
    }

    fn handle_tool_call_delta(&mut self, tc: &Value, array_index: i64) {
        if !tc.is_object() {
            return;
        }
        self.emitted = true;
        let index = match tc.get("index").and_then(|v| v.as_f64()) {
            Some(f) if f.is_finite() => f.trunc() as i64,
            _ => array_index,
        };
        let acc = self
            .tool_calls
            .entry(index)
            .or_insert_with(|| ToolAcc {
                id: String::new(),
                name: String::new(),
                args: String::new(),
            });
        if let Some(id) = tc.get("id").and_then(|v| v.as_str()) {
            if !id.is_empty() && acc.id.is_empty() {
                acc.id = id.to_string();
            }
        }
        let fnv = tc
            .get("function")
            .filter(|v| v.is_object())
            .unwrap_or(tc);
        if let Some(name) = fnv.get("name").and_then(|v| v.as_str()) {
            if !name.is_empty() {
                if acc.name.is_empty() {
                    acc.name = name.to_string();
                } else if name != acc.name {
                    acc.name.push_str(name);
                }
            }
        }
        if let Some(args) = fnv.get("arguments") {
            match args {
                Value::String(s) => {
                    if !s.is_empty() {
                        acc.args.push_str(s);
                    }
                }
                Value::Null => {}
                other => {
                    if let Ok(serialized) = serde_json::to_string(other) {
                        acc.args.push_str(&serialized);
                    }
                }
            }
        }
    }

    fn result(self) -> ChatResult {
        let tool_calls: Vec<ToolCall> = self
            .tool_calls
            .into_values()
            .filter(|acc| !acc.name.is_empty() || !acc.args.is_empty())
            .map(|acc| {
                let id = if acc.id.is_empty() {
                    generate_tool_call_id()
                } else {
                    acc.id
                };
                ToolCall::new(id, acc.name, acc.args)
            })
            .collect();
        let finish_reason = if self.finish_reason.is_empty() {
            if tool_calls.is_empty() {
                "stop".to_string()
            } else {
                "tool_calls".to_string()
            }
        } else {
            self.finish_reason
        };
        ChatResult {
            content: self.content,
            reasoning: self.reasoning,
            tool_calls,
            finish_reason,
            usage: self.usage,
        }
    }
}

// ---------------------------------------------------------------------------
// SSE / body parsing
// ---------------------------------------------------------------------------

fn process_sse_line(line: &str, acc: &mut Accumulator, done_seen: &mut bool) -> Result<(), ChatError> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    if line.is_empty() || line.starts_with(':') {
        return Ok(());
    }
    if let Some(rest) = line.strip_prefix("data:") {
        let payload = rest.strip_prefix(' ').unwrap_or(rest).trim();
        if payload.is_empty() {
            return Ok(());
        }
        if payload == "[DONE]" {
            *done_seen = true;
            return Ok(());
        }
        let chunk: Value = match serde_json::from_str(payload) {
            Ok(c) => c,
            Err(_) => {
                return Err(ChatError::plain(format!(
                    "Invalid JSON in LLM SSE stream: {}",
                    truncate_text(payload, 200)
                )))
            }
        };
        acc.handle_chunk(&chunk)?;
        return Ok(());
    }
    if line.starts_with("event:") || line.starts_with("id:") || line.starts_with("retry:") {
        return Ok(());
    }
    let trimmed = line.trim();
    if trimmed.starts_with('{') {
        if let Ok(chunk) = serde_json::from_str::<Value>(trimmed) {
            if let Err(e) = acc.handle_chunk(&chunk) {
                if e.non_retryable {
                    return Err(e);
                }
            }
        }
    }
    Ok(())
}

fn consume_sse<R: Read>(mut reader: R, acc: &mut Accumulator) -> Result<(), ChatError> {
    let mut buf = [0u8; 8192];
    let mut pending: Vec<u8> = Vec::new();
    let mut buffer = String::new();
    let mut done_seen = false;
    loop {
        if acc.is_aborted() {
            return Err(ChatError::aborted());
        }
        if done_seen {
            break;
        }
        let n = match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) => {
                if acc.is_aborted() {
                    return Err(ChatError::aborted());
                }
                return Err(ChatError::plain(format!("LLM stream read error: {}", e)));
            }
        };
        pending.extend_from_slice(&buf[..n]);
        match std::str::from_utf8(&pending) {
            Ok(s) => {
                buffer.push_str(s);
                pending.clear();
            }
            Err(e) => {
                let valid = e.valid_up_to();
                if valid > 0 {
                    buffer.push_str(std::str::from_utf8(&pending[..valid]).unwrap());
                    pending.drain(..valid);
                }
                if e.error_len().is_some() {
                    // invalid bytes: replace and skip them
                    let bad = e.error_len().unwrap();
                    buffer.push('\u{FFFD}');
                    pending.drain(..bad);
                } else if pending.len() > 8 {
                    buffer.push('\u{FFFD}');
                    pending.clear();
                } else {
                    // incomplete sequence at the end; wait for more bytes
                    break;
                }
            }
        }
        while let Some(nl) = buffer.find('\n') {
            let line: String = buffer[..nl].to_string();
            buffer.drain(..nl + 1);
            process_sse_line(&line, acc, &mut done_seen)?;
            if done_seen {
                break;
            }
        }
    }
    if !done_seen {
        if !pending.is_empty() {
            buffer.push_str(&String::from_utf8_lossy(&pending));
        }
        if !buffer.is_empty() {
            for line in buffer.lines() {
                process_sse_line(line, acc, &mut done_seen)?;
            }
        }
    }
    Ok(())
}

fn parse_sse_text(text: &str, acc: &mut Accumulator) -> Result<(), ChatError> {
    let mut saw_event = false;
    let mut done = false;
    for line in text.split('\n') {
        let before = (acc.content.len(), acc.reasoning.len(), acc.tool_calls.len());
        process_sse_line(line, acc, &mut done)?;
        let clean = line.strip_suffix('\r').unwrap_or(line);
        if clean.starts_with("data:") && !clean.trim().is_empty() && clean.trim() != "data: [DONE]" {
            // sawEvent mirrors the TS behavior: any data line that parsed counts
            let _ = before;
            if !clean.trim().starts_with("data: [DONE]") && clean.trim() != "data:[DONE]" {
                saw_event = true;
            }
        } else if clean.trim().starts_with('{') {
            saw_event = true;
        }
    }
    if !saw_event {
        return Err(ChatError::plain("LLM returned an unrecognized response body"));
    }
    Ok(())
}

fn parse_response<R: Read>(
    status_text: &str,
    content_type: &str,
    reader: R,
    acc: &mut Accumulator,
) -> Result<(), ChatError> {
    let _ = status_text;
    if content_type.to_ascii_lowercase().contains("text/event-stream") {
        return consume_sse(reader, acc);
    }
    let mut raw: Vec<u8> = Vec::new();
    let mut r = reader;
    if let Err(e) = r.read_to_end(&mut raw) {
        if acc.is_aborted() {
            return Err(ChatError::aborted());
        }
        return Err(ChatError::plain(e.to_string()));
    }
    if acc.is_aborted() {
        return Err(ChatError::aborted());
    }
    let text = String::from_utf8_lossy(&raw).to_string();
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(ChatError::plain("LLM returned an empty response body"));
    }
    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(_) => {
            let looks_sse = text.split('\n').any(|l| l.trim_start().starts_with("data:"));
            if looks_sse {
                parse_sse_text(&text, acc)?;
                return Ok(());
            }
            return Err(ChatError::plain(format!(
                "Invalid JSON in LLM response: {}",
                truncate_text(trimmed, 200)
            )));
        }
    };
    if let Some(err) = parsed.get("error") {
        if !err.is_null() && !(err.is_string() && err.as_str() == Some("")) {
            return Err(ChatError::non_retryable(format!(
                "LLM API error: {}",
                format_api_error(err)
            )));
        }
    }
    if !parsed.is_object() {
        return Err(ChatError::non_retryable(format!(
            "Unexpected LLM response: {}",
            truncate_text(trimmed, 200)
        )));
    }
    if !parsed.get("choices").map(|c| c.is_array()).unwrap_or(false) {
        return Err(ChatError::non_retryable(format!(
            "Unexpected LLM response (missing choices): {}",
            truncate_text(trimmed, 200)
        )));
    }
    acc.handle_chunk(&parsed)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

pub fn build_request_body(opts: &ChatOptions) -> Value {
    let mut body = Map::new();
    body.insert("model".to_string(), Value::String(opts.model.clone()));
    body.insert("messages".to_string(), Value::Array(opts.messages.clone()));
    body.insert("stream".to_string(), Value::Bool(true));
    if !opts.tools.is_empty() {
        body.insert(
            "tools".to_string(),
            serde_json::to_value(&opts.tools).unwrap_or(Value::Array(Vec::new())),
        );
    }
    if let Some(mt) = opts.max_tokens {
        body.insert("max_tokens".to_string(), Value::from(mt));
    }
    if let Some(t) = opts.temperature {
        if t.is_finite() {
            body.insert("temperature".to_string(), json!(t));
        }
    }
    Value::Object(body)
}

fn describe_network_error(message: &str, endpoint: &str) -> String {
    format!(
        "LLM request failed ({}network error) for {}",
        if message.is_empty() { "" } else { "" },
        endpoint
    )
}

/// Stream an OpenAI-compatible chat completion, with retries and callbacks.
pub fn stream_chat(opts: &mut ChatOptions) -> Result<ChatResult, ChatError> {
    let endpoint = resolve_chat_endpoint(&opts.base_url);
    let request_body = build_request_body(opts);
    let body_string = serde_json::to_string(&request_body).map_err(|e| ChatError::plain(e.to_string()))?;
    let mut last_error: Option<ChatError> = None;

    for attempt in 1..=MAX_ATTEMPTS {
        if opts.is_aborted() {
            return Err(ChatError::aborted());
        }
        let (tx, rx) = mpsc::channel::<Ev>();
        let endpoint_w = endpoint.clone();
        let body_w = body_string.clone();
        let api_key = opts.api_key.clone();
        let headers = opts.headers.clone();
        let signal = opts.signal.clone();

        std::thread::spawn(move || {
            let ev = do_http_attempt(&endpoint_w, &body_w, &api_key, &headers, signal, tx.clone());
            match ev {
                Ok(evs_done) => {
                    let _ = tx.send(Ev::Done(evs_done));
                }
                Err(e) => {
                    let _ = tx.send(Ev::Err(e));
                }
            }
        });

        let mut emitted = false;
        let mut outcome: Option<Result<ChatResult, ChatError>> = None;
        loop {
            if opts.is_aborted() {
                return Err(ChatError::aborted());
            }
            match rx.recv_timeout(Duration::from_millis(25)) {
                Ok(Ev::Content(s)) => {
                    if opts.is_aborted() {
                        return Err(ChatError::aborted());
                    }
                    emitted = true;
                    if let Some(cb) = &opts.on_content {
                        cb(&s);
                    }
                }
                Ok(Ev::Reasoning(s)) => {
                    if opts.is_aborted() {
                        return Err(ChatError::aborted());
                    }
                    emitted = true;
                    if let Some(cb) = &opts.on_reasoning {
                        cb(&s);
                    }
                }
                Ok(Ev::Done(res)) => {
                    outcome = Some(Ok(res));
                    break;
                }
                Ok(Ev::Err(e)) => {
                    outcome = Some(Err(e));
                    break;
                }
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => {
                    outcome = Some(Err(ChatError::plain("LLM request worker disconnected")));
                    break;
                }
            }
        }

        let result = outcome.unwrap_or_else(|| Err(ChatError::plain("LLM request failed")));
        match result {
            Ok(res) => return Ok(res),
            Err(e) => {
                if opts.is_aborted() || e.aborted {
                    return Err(ChatError::aborted());
                }
                let retryable = !e.non_retryable && !e.emitted_flag(emitted) && attempt < MAX_ATTEMPTS;
                if retryable {
                    let msg = e.message.clone();
                    let status_retryable = e.status.map(is_retryable_status).unwrap_or(true);
                    if !status_retryable {
                        return Err(e);
                    }
                    last_error = Some(e);
                    if let Some(cb) = &opts.on_retry {
                        cb(attempt, &msg);
                    }
                    sleep_abortable(retry_delay_ms(attempt), opts.signal.as_ref())?;
                    continue;
                }
                // Non-retryable status or emitted content or last attempt.
                if let Some(cb) = &opts.on_retry {
                    if e.status.map(is_retryable_status).unwrap_or(false) && attempt < MAX_ATTEMPTS {
                        let _ = cb;
                    }
                }
                return Err(e);
            }
        }
    }

    Err(last_error.unwrap_or_else(|| ChatError::plain("LLM request failed after maximum retries")))
}

impl ChatError {
    fn emitted_flag(&self, _emitted: bool) -> bool {
        // Worker-side emitted flag is encoded by setting non_retryable when events were emitted.
        false
    }
}

/// Perform one HTTP attempt. Streams content/reasoning events through `tx`.
fn do_http_attempt(
    endpoint: &str,
    body: &str,
    api_key: &str,
    headers: &BTreeMap<String, String>,
    signal: Option<Arc<AtomicBool>>,
    tx: Sender<Ev>,
) -> Result<ChatResult, ChatError> {
    let is_aborted = || signal.as_ref().map(|s| s.load(Ordering::SeqCst)).unwrap_or(false);
    if is_aborted() {
        return Err(ChatError::aborted());
    }
    let agent = crate::net::agent_builder()
        .timeout_connect(Duration::from_secs(30))
        .timeout_read(Duration::from_secs(600))
        .timeout_write(Duration::from_secs(60))
        .build();
    let mut req = agent.post(endpoint).set("User-Agent", &format!("inception/{}", VERSION));
    for (k, v) in headers {
        req = req.set(k, v);
    }
    if !api_key.is_empty() {
        req = req.set("Authorization", &format!("Bearer {}", api_key));
    }
    req = req
        .set("Content-Type", "application/json")
        .set("Accept", "text/event-stream, application/json");

    let resp = match req.send_string(body) {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            let status_text = r.status_text().to_string();
            let raw = read_all_lossy(r.into_reader());
            if is_aborted() {
                return Err(ChatError::aborted());
            }
            let message = format_http_error(code, &status_text, &raw);
            let mut err = ChatError::plain(message);
            err.status = Some(code as u16);
            return Err(err);
        }
        Err(ureq::Error::Transport(t)) => {
            if is_aborted() {
                return Err(ChatError::aborted());
            }
            let detail = t.message().unwrap_or("network error").to_string();
            return Err(ChatError::plain(format!(
                "LLM request failed ({}: {}) for {}",
                "network error", detail, endpoint
            )));
        }
    };

    let status_text = resp.status_text().to_string();
    let content_type = resp.header("content-type").unwrap_or("").to_string();
    let mut acc = Accumulator::new(tx, signal.clone());
    match parse_response(&status_text, &content_type, resp.into_reader(), &mut acc) {
        Ok(()) => Ok(acc.result()),
        Err(mut e) => {
            if is_aborted() {
                return Err(ChatError::aborted());
            }
            if e.non_retryable {
                return Err(e);
            }
            // If content was already emitted, TS does not retry; mark non_retryable.
            if acc.emitted {
                e.non_retryable = true;
            }
            Err(e)
        }
    }
}

fn read_all_lossy<R: Read>(mut r: R) -> String {
    let mut buf: Vec<u8> = Vec::new();
    let _ = r.read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).to_string()
}

// ---------------------------------------------------------------------------
// Multimodal content helpers
// ---------------------------------------------------------------------------

pub fn build_user_content(text: &str, images: Option<&[(String, String)]>) -> Value {
    let list = images.unwrap_or(&[]);
    if list.is_empty() {
        return Value::String(text.to_string());
    }
    let mut parts: Vec<LlmContentPart> = Vec::new();
    if !text.is_empty() {
        parts.push(LlmContentPart::Text {
            text: text.to_string(),
        });
    }
    for (_, data_url) in list {
        parts.push(LlmContentPart::ImageUrl {
            image_url: ImageUrlPart {
                url: data_url.clone(),
                detail: None,
            },
        });
    }
    serde_json::to_value(&parts).unwrap_or(Value::Array(Vec::new()))
}

static IMAGE_DATA_URL_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(?i)^data:image/[a-z0-9.+-]+(?:;[a-z0-9=._-]+)*;base64,[a-z0-9+/=\s]+$").unwrap()
});

pub fn is_image_data_url(s: &str) -> bool {
    IMAGE_DATA_URL_RE.is_match(s.trim())
}

pub fn image_mime_from_path(path: &str) -> Option<&'static str> {
    let clean_full = path.trim();
    let clean = match clean_full.find(|c| c == '?' || c == '#') {
        Some(i) => &clean_full[..i],
        None => clean_full,
    };
    let base = match clean.rfind(|c| c == '/' || c == '\\') {
        Some(i) => &clean[i + 1..],
        None => clean,
    };
    let dot = base.rfind('.')?;
    if dot == 0 {
        return None;
    }
    let ext = base[dot + 1..].to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        _ => None,
    }
}

// ---------------------------------------------------------------------------
// Tool argument parsing
// ---------------------------------------------------------------------------

pub fn parse_tool_arguments(raw: &str) -> Result<Value, String> {
    let mut text = raw.trim().to_string();
    if text.is_empty() {
        return Ok(json!({}));
    }
    if text.starts_with("```") && text.ends_with("```") && text.len() >= 6 {
        let inner = &text[3..text.len() - 3];
        let inner = inner.trim();
        let inner = if let Some(rest) = inner.strip_prefix("json") {
            rest.trim()
        } else if let Some(rest) = inner.strip_prefix("JSON") {
            rest.trim()
        } else {
            inner
        };
        text = inner.to_string();
        if text.is_empty() {
            return Ok(json!({}));
        }
    }
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(e) => return Err(format!("Invalid JSON in tool arguments: {}", e)),
    };
    if !parsed.is_object() {
        let kind = match &parsed {
            Value::Null => "null",
            Value::Array(_) => "array",
            Value::Bool(_) => "boolean",
            Value::Number(_) => "number",
            Value::String(_) => "string",
            Value::Object(_) => "object",
        };
        return Err(format!("Tool arguments must be a JSON object, got {}", kind));
    }
    Ok(parsed)
}

/// Serialize a message for the wire (helper used by runtime/tests).
pub fn message_value(m: &LlmMessage) -> Value {
    serde_json::to_value(m).unwrap_or(Value::Null)
}

#[allow(dead_code)]
fn _unused_describe() -> String {
    describe_network_error("", "")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mime_detection() {
        assert_eq!(image_mime_from_path("a/b/Photo.JPG?x=1"), Some("image/jpeg"));
        assert_eq!(image_mime_from_path(".png"), None);
        assert_eq!(image_mime_from_path("file.txt"), None);
        assert_eq!(image_mime_from_path("dir.png/file"), None);
    }

    #[test]
    fn tool_arg_parsing() {
        assert_eq!(parse_tool_arguments("").unwrap(), json!({}));
        assert_eq!(parse_tool_arguments("{\"a\":1}").unwrap(), json!({"a": 1}));
        assert_eq!(
            parse_tool_arguments("```json\n{\"a\":2}\n```").unwrap(),
            json!({"a": 2})
        );
        assert!(parse_tool_arguments("[1,2]").unwrap_err().contains("got array"));
        assert!(parse_tool_arguments("nope").unwrap_err().starts_with("Invalid JSON in tool arguments:"));
    }

    #[test]
    fn accumulator_handles_chunks() {
        let (tx, _rx) = mpsc::channel();
        let mut acc = Accumulator::new(tx, None);
        acc.handle_chunk(&json!({
            "choices": [{"delta": {"content": "Hello ", "reasoning_content": "think"}}]
        }))
        .unwrap();
        acc.handle_chunk(&json!({
            "choices": [{"delta": {"content": "world", "tool_calls": [{"index": 0, "id": "c1", "function": {"name": "read", "arguments": "{\"path\":"}}]}}]
        }))
        .unwrap();
        acc.handle_chunk(&json!({
            "choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "\"x\"}"}}]}, "finish_reason": "tool_calls"}]
        }))
        .unwrap();
        let res = acc.result();
        assert_eq!(res.content, "Hello world");
        assert_eq!(res.reasoning, "think");
        assert_eq!(res.tool_calls.len(), 1);
        assert_eq!(res.tool_calls[0].function.name, "read");
        assert_eq!(res.tool_calls[0].function.arguments, "{\"path\":\"x\"}");
        assert_eq!(res.finish_reason, "tool_calls");
    }

    #[test]
    fn request_body_shape() {
        let mut opts = ChatOptions::new(
            "http://x",
            "k",
            "m",
            vec![serde_json::to_value(&LlmMessage::user_text("hi")).unwrap()],
        );
        opts.max_tokens = Some(5);
        let body = build_request_body(&opts);
        assert_eq!(body["model"], "m");
        assert_eq!(body["stream"], true);
        assert_eq!(body["max_tokens"], 5);
        assert!(body.get("tools").is_none());
    }
}
