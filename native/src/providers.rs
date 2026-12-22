//! Provider presets, custom routes, model detection and caching.
//! Mirrors src/providers.ts at v0.1.20.

use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::config::{get_paths, load_config, save_config};
use crate::fsutil::write_with_mode;
use crate::types::{ActiveProviderInfo, ProviderConfig, ProviderInfo};
use crate::util::{home_dir, now_ms, path_to_string};
use crate::version::VERSION;

#[derive(Clone, Debug)]
pub struct ProviderPreset {
    pub id: &'static str,
    pub label: &'static str,
    pub base_url: &'static str,
    pub env_keys: &'static [&'static str],
    pub api_key_optional: bool,
    pub default_model: Option<&'static str>,
    pub models: Option<&'static [&'static str]>,
    pub headers: Option<&'static [(&'static str, &'static str)]>,
    pub session_header: Option<&'static str>,
    pub docs: Option<&'static str>,
}

const OPENCODE_GO_MODELS: &[&str] = &[
    "deepseek-v4.1-flash",
    "deepseek-v4-pro",
    "glm-5.3",
    "glm-5.3-flash",
    "grok-4.7",
    "gpt-5.6-luna",
    "gpt-6-luna",
    "claude-haiku-5-5",
    "kimi-k3",
    "kimi-k3.1-pro",
    "mimo-v2.6-flash",
    "mimo-v2.6-pro",
    "minimax-m3",
    "minimax-m3.1-flash",
    "minimax-m4",
    "qwen3.8-max",
    "qwen3.8-flash",
    "qwen3.7-plus",
    "qwen4-max",
    "gemini-4-argon",
    "glm-5.4",
    "longcat-2.5",
    "hy4",
    "hy4-flash",
    "step-5",
    "muse-ember-1.1",
    "deepseek-v4.1-flash-fast",
    "glm-5.3-fast",
    "kimi-k3.1-pro-fast",
    "iceman-contributor-free",
    "beam-contributor",
    "subq-savant-1.4-free",
];

const OPENAI_MODELS: &[&str] = &["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "o3", "o4-mini"];
const DEEPSEEK_MODELS: &[&str] = &["deepseek-chat", "deepseek-reasoner"];
const PERPLEXITY_MODELS: &[&str] = &["sonar", "sonar-pro", "sonar-reasoning"];

macro_rules! preset {
    ($id:expr, $label:expr, $base:expr, $env:expr, $docs:expr) => {
        ProviderPreset {
            id: $id,
            label: $label,
            base_url: $base,
            env_keys: $env,
            api_key_optional: false,
            default_model: None,
            models: None,
            headers: None,
            session_header: None,
            docs: $docs,
        }
    };
}

pub static PROVIDER_PRESETS: Lazy<Vec<ProviderPreset>> = Lazy::new(|| {
    vec![
        ProviderPreset {
            default_model: Some("gpt-4.1"),
            models: Some(OPENAI_MODELS),
            ..preset!("openai", "OpenAI", "https://api.openai.com/v1", &["OPENAI_API_KEY"], Some("https://platform.openai.com/docs"))
        },
        preset!("openrouter", "OpenRouter", "https://openrouter.ai/api/v1", &["OPENROUTER_API_KEY"], Some("https://openrouter.ai/docs")),
        ProviderPreset {
            default_model: Some("deepseek-chat"),
            models: Some(DEEPSEEK_MODELS),
            ..preset!("deepseek", "DeepSeek", "https://api.deepseek.com/v1", &["DEEPSEEK_API_KEY"], Some("https://api-docs.deepseek.com"))
        },
        preset!("groq", "Groq", "https://api.groq.com/openai/v1", &["GROQ_API_KEY"], Some("https://console.groq.com/docs")),
        preset!("together", "Together AI", "https://api.together.xyz/v1", &["TOGETHER_API_KEY"], Some("https://docs.together.ai")),
        preset!("fireworks", "Fireworks AI", "https://api.fireworks.ai/inference/v1", &["FIREWORKS_API_KEY"], Some("https://docs.fireworks.ai")),
        preset!("deepinfra", "DeepInfra", "https://api.deepinfra.com/v1/openai", &["DEEPINFRA_API_KEY"], Some("https://deepinfra.com/docs")),
        preset!("mistral", "Mistral", "https://api.mistral.ai/v1", &["MISTRAL_API_KEY"], Some("https://docs.mistral.ai")),
        preset!("xai", "xAI", "https://api.x.ai/v1", &["XAI_API_KEY"], Some("https://docs.x.ai")),
        ProviderPreset {
            default_model: Some("sonar"),
            models: Some(PERPLEXITY_MODELS),
            ..preset!("perplexity", "Perplexity", "https://api.perplexity.ai", &["PERPLEXITY_API_KEY"], Some("https://docs.perplexity.ai"))
        },
        preset!("cerebras", "Cerebras", "https://api.cerebras.ai/v1", &["CEREBRAS_API_KEY"], Some("https://inference-docs.cerebras.ai")),
        preset!("sambanova", "SambaNova", "https://api.sambanova.ai/v1", &["SAMBANOVA_API_KEY"], Some("https://docs.sambanova.ai")),
        preset!("nebius", "Nebius", "https://api.studio.nebius.ai/v1", &["NEBIUS_API_KEY"], Some("https://docs.nebius.com")),
        preset!("hyperbolic", "Hyperbolic", "https://api.hyperbolic.xyz/v1", &["HYPERBOLIC_API_KEY"], Some("https://docs.hyperbolic.xyz")),
        preset!("novita", "Novita AI", "https://api.novita.ai/v3/openai", &["NOVITA_API_KEY"], Some("https://novita.ai/docs")),
        preset!("siliconflow", "SiliconFlow", "https://api.siliconflow.cn/v1", &["SILICONFLOW_API_KEY"], Some("https://docs.siliconflow.cn")),
        preset!("moonshot", "Moonshot", "https://api.moonshot.cn/v1", &["MOONSHOT_API_KEY"], Some("https://platform.moonshot.cn/docs")),
        preset!("zhipu", "Zhipu (BigModel)", "https://open.bigmodel.cn/api/paas/v4", &["ZHIPU_API_KEY"], Some("https://open.bigmodel.cn/dev/api")),
        preset!("dashscope", "DashScope (Alibaba)", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", &["DASHSCOPE_API_KEY"], Some("https://dashscope.aliyuncs.com")),
        preset!("ark", "Volcengine Ark", "https://ark.cn-beijing.volces.com/api/v3", &["ARK_API_KEY"], Some("https://www.volcengine.com/docs/82379")),
        preset!("gemini", "Google Gemini", "https://generativelanguage.googleapis.com/v1beta/openai", &["GEMINI_API_KEY", "GOOGLE_API_KEY"], Some("https://ai.google.dev/gemini-api/docs/openai")),
        preset!("github", "GitHub Models", "https://models.inference.ai.azure.com", &["GITHUB_TOKEN"], Some("https://docs.github.com/en/github-models")),
        preset!("huggingface", "Hugging Face", "https://router.huggingface.co/v1", &["HF_TOKEN", "HUGGINGFACE_TOKEN"], Some("https://huggingface.co/docs/api-inference")),
        preset!("requesty", "Requesty", "https://router.requesty.ai/v1", &["REQUESTY_API_KEY"], Some("https://docs.requesty.ai")),
        ProviderPreset {
            default_model: Some("deepseek-v4.1-flash"),
            models: Some(OPENCODE_GO_MODELS),
            session_header: Some("x-opencode-session"),
            ..preset!("opencode-go", "OpenCode Go", "https://opencode.ai/inference/go/openai/v1", &["OPENCODE_API_KEY"], Some("https://opencode.ai/docs/console/go/"))
        },
        preset!("openkodo", "OpenKodo", "https://api.openkodo.ai/v1", &["INCEPTION_OPENKODO_API_KEY", "OPENKODO_API_KEY"], Some("https://openkodo.ai")),
        ProviderPreset { api_key_optional: true, ..preset!("ollama", "Ollama", "http://localhost:11434/v1", &["OLLAMA_API_KEY"], Some("https://ollama.com")) },
        ProviderPreset { api_key_optional: true, ..preset!("lmstudio", "LM Studio", "http://localhost:1234/v1", &["LMSTUDIO_API_KEY"], Some("https://lmstudio.ai")) },
        ProviderPreset { api_key_optional: true, ..preset!("llamacpp", "llama.cpp", "http://localhost:8080/v1", &[], Some("https://github.com/ggml-org/llama.cpp")) },
        ProviderPreset { api_key_optional: true, ..preset!("vllm", "vLLM", "http://localhost:8000/v1", &["VLLM_API_KEY"], Some("https://docs.vllm.ai")) },
    ]
});

pub fn get_preset(id: &str) -> Option<&'static ProviderPreset> {
    let clean = id.trim();
    if clean.is_empty() {
        return None;
    }
    if let Some(p) = PROVIDER_PRESETS.iter().find(|p| p.id == clean) {
        return Some(p);
    }
    let lower = clean.to_ascii_lowercase();
    PROVIDER_PRESETS.iter().find(|p| p.id == lower)
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

fn host_of(url: &str) -> String {
    let mut rest = url.trim();
    if let Some(i) = rest.find("://") {
        rest = &rest[i + 3..];
    }
    let end = rest.find(|c| c == '/' || c == '?' || c == '#');
    let mut authority = match end {
        Some(i) => &rest[..i],
        None => rest,
    };
    if authority.starts_with('[') {
        if let Some(close) = authority.find(']') {
            authority = &authority[..close + 1];
        }
    } else if let Some(first_colon) = authority.find(':') {
        if first_colon == authority.rfind(':').unwrap_or(usize::MAX) {
            authority = &authority[..first_colon];
        }
    }
    authority.to_ascii_lowercase()
}

static IP_172_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^172\.(\d+)\.").unwrap());

fn is_local_host(host: &str) -> bool {
    let h = host.to_ascii_lowercase();
    if h == "localhost" || h.ends_with(".localhost") {
        return true;
    }
    if h == "0.0.0.0" {
        return true;
    }
    if h == "[::1]" || h == "::1" {
        return true;
    }
    if h.starts_with("127.") || h.starts_with("10.") || h.starts_with("192.168.") {
        return true;
    }
    if let Some(caps) = IP_172_RE.captures(&h) {
        if let Ok(second) = caps[1].parse::<i64>() {
            if (16..=31).contains(&second) {
                return true;
            }
        }
    }
    false
}

static SCHEME_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-zA-Z][a-zA-Z0-9+.-]*://").unwrap());
static VERSION_SEG_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^v\d+[a-z0-9.]*$").unwrap());
static ENDS_VERSION_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)/(v\d+)$").unwrap());

pub fn normalize_base_url(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    if s.is_empty() {
        return String::new();
    }
    s = s.trim_end_matches('/').to_string();
    if s.to_ascii_lowercase().ends_with("/chat/completions") {
        let cut = s.len() - "/chat/completions".len();
        s = s[..cut].to_string();
    }
    s = s.trim_end_matches('/').to_string();
    if !SCHEME_RE.is_match(&s) {
        let host = host_of(&s);
        let local = is_local_host(&host);
        s = format!("{}://{}", if local { "http" } else { "https" }, s);
    }
    s.trim_end_matches('/').to_string()
}

fn is_version_segment(seg: &str) -> bool {
    VERSION_SEG_RE.is_match(seg)
}

fn url_path(normalized: &str) -> String {
    let rest = match normalized.find("://") {
        Some(i) => &normalized[i + 3..],
        None => normalized,
    };
    match rest.find('/') {
        Some(i) => rest[i..].to_string(),
        None => String::new(),
    }
}

pub fn candidate_base_urls(raw: &str) -> Vec<String> {
    let norm = normalize_base_url(raw);
    if norm.is_empty() {
        return Vec::new();
    }
    let path = url_path(&norm);
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let ends_version = segments
        .last()
        .map(|s| is_version_segment(s))
        .unwrap_or(false);
    let has_version = segments.iter().any(|s| is_version_segment(s));
    let mut out: Vec<String> = Vec::new();
    fn push(u: String, out: &mut Vec<String>) {
        if !u.is_empty() && !out.contains(&u) {
            out.push(u);
        }
    }
    if ENDS_VERSION_RE.is_match(&path) {
        push(norm, &mut out);
        return out;
    }
    if ends_version {
        push(norm, &mut out);
        return out;
    }
    push(norm.clone(), &mut out);
    push(format!("{}/v1", norm), &mut out);
    let _ = has_version;
    out
}

fn is_local_base_url(url: &str) -> bool {
    is_local_host(&host_of(url))
}

// ---------------------------------------------------------------------------
// Model helpers
// ---------------------------------------------------------------------------

const NON_CHAT_TOKENS: [&str; 15] = [
    "embed",
    "whisper",
    "tts",
    "dall-e",
    "moderation",
    "realtime",
    "audio",
    "transcribe",
    "speech",
    "rerank",
    "guard",
    "image",
    "sora",
    "stable-diffusion",
    "flux",
];

pub fn is_likely_chat_model(id: &str) -> bool {
    let s = id.trim().to_ascii_lowercase();
    if s.is_empty() {
        return false;
    }
    for tok in NON_CHAT_TOKENS {
        if s.contains(tok) {
            return false;
        }
    }
    true
}

/// One auto-model pattern. The TypeScript originals use a negative lookahead
/// (`gpt-4o(?!-mini)`), which Rust's `regex` crate does not support; those are
/// expressed as `NoMini` substring checks with the same match semantics
/// (case-insensitive, any occurrence not immediately followed by `-mini`).
enum AutoModelPattern {
    Regex(Regex),
    NoMini(&'static str),
}

impl AutoModelPattern {
    fn is_match(&self, model: &str) -> bool {
        match self {
            AutoModelPattern::Regex(re) => re.is_match(model),
            AutoModelPattern::NoMini(needle) => {
                let lower = model.to_ascii_lowercase();
                let mut from = 0usize;
                while let Some(pos) = lower[from..].find(needle) {
                    let end = from + pos + needle.len();
                    if !lower[end..].starts_with("-mini") {
                        return true;
                    }
                    from = end;
                }
                false
            }
        }
    }
}

static AUTO_MODEL_PATTERNS: Lazy<Vec<AutoModelPattern>> = Lazy::new(|| {
    vec![
        AutoModelPattern::NoMini("gpt-4o"),
        AutoModelPattern::NoMini("gpt-4.1"),
        AutoModelPattern::Regex(Regex::new(r"(?i)deepseek-chat").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)claude").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)gemini.*flash").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)chat").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)gpt-4").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)gpt-3\.5").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)gemini").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)qwen").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)llama").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)mistral|mixtral").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)sonar").unwrap()),
        AutoModelPattern::Regex(Regex::new(r"(?i)o[34](?:-mini)?").unwrap()),
    ]
});

pub fn pick_auto_model(models: &[String], preferred: Option<&[String]>) -> Option<String> {
    let list: Vec<String> = models
        .iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();
    if list.is_empty() {
        return None;
    }
    if let Some(prefs) = preferred {
        for p in prefs {
            let wanted = p.trim();
            if wanted.is_empty() {
                continue;
            }
            if let Some(exact) = list.iter().find(|m| m.as_str() == wanted) {
                return Some(exact.clone());
            }
            if let Some(ci) = list
                .iter()
                .find(|m| m.to_ascii_lowercase() == wanted.to_ascii_lowercase())
            {
                return Some(ci.clone());
            }
        }
    }
    let chat: Vec<&String> = list.iter().filter(|m| is_likely_chat_model(m)).collect();
    let pool: Vec<&String> = if chat.is_empty() {
        list.iter().collect()
    } else {
        chat
    };
    for re in AUTO_MODEL_PATTERNS.iter() {
        if let Some(hit) = pool.iter().find(|m| re.is_match(m)) {
            return Some((*hit).clone());
        }
    }
    pool.first().map(|m| (*m).clone())
}

// ---------------------------------------------------------------------------
// Model cache
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCacheEntry {
    pub base_url: String,
    pub models: Vec<String>,
    pub fetched_at: i64,
}

fn cache_file_path() -> String {
    get_paths().models_cache_file
}

fn sanitize_cache_entry(raw: &Value) -> Option<ModelCacheEntry> {
    if !raw.is_object() {
        return None;
    }
    let base_url = raw
        .get("baseUrl")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .filter(|s| !s.trim().is_empty())?;
    let arr = raw.get("models").and_then(|v| v.as_array())?;
    let models: Vec<String> = arr
        .iter()
        .filter_map(|m| m.as_str())
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();
    if models.is_empty() {
        return None;
    }
    let fetched_at = raw
        .get("fetchedAt")
        .and_then(|v| v.as_f64())
        .filter(|f| f.is_finite())
        .map(|f| f as i64)
        .unwrap_or_else(now_ms);
    Some(ModelCacheEntry {
        base_url,
        models,
        fetched_at,
    })
}

pub fn read_model_cache() -> Vec<(String, ModelCacheEntry)> {
    let file = cache_file_path();
    let text = match std::fs::read_to_string(&file) {
        Ok(t) => t,
        Err(_) => return Vec::new(),
    };
    let parsed: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let obj = match parsed.as_object() {
        Some(o) => o,
        None => return Vec::new(),
    };
    let mut out = Vec::new();
    for (key, value) in obj {
        if let Some(entry) = sanitize_cache_entry(value) {
            out.push((key.clone(), entry));
        }
    }
    out
}

fn base_urls_match(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b {
        return true;
    }
    let na = normalize_base_url(a);
    let nb = normalize_base_url(b);
    if na.is_empty() || nb.is_empty() {
        return false;
    }
    if na == nb {
        return true;
    }
    let ca = candidate_base_urls(a);
    let cb = candidate_base_urls(b);
    ca.iter().any(|u| cb.contains(u))
}

fn find_cache_by_base<'a>(
    cache: &'a [(String, ModelCacheEntry)],
    base_url: &str,
) -> Option<&'a ModelCacheEntry> {
    cache
        .iter()
        .find(|(_, e)| base_urls_match(&e.base_url, base_url))
        .map(|(_, e)| e)
}

pub fn get_cached_models(key: &str, base_url: Option<&str>) -> Option<(Vec<String>, i64)> {
    let cache = read_model_cache();
    let mut entry: Option<&ModelCacheEntry> = cache
        .iter()
        .find(|(k, _)| k == key)
        .map(|(_, e)| e);
    if entry.is_none() {
        if let Some(b) = base_url {
            if let Some(e) = find_cache_by_base(&cache, b) {
                entry = Some(e);
            }
        }
    }
    if entry.is_none() {
        if let Some(b) = base_url {
            let legacy_key = format!("url:{}", normalize_base_url(b));
            entry = cache
                .iter()
                .find(|(k, _)| *k == legacy_key)
                .map(|(_, e)| e);
        }
    }
    let entry = entry?;
    let models: Vec<String> = entry
        .models
        .iter()
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect();
    if models.is_empty() {
        return None;
    }
    Some((models, entry.fetched_at))
}

pub fn set_cached_models(key: &str, base_url: &str, models: &[String]) {
    let mut clean: Vec<String> = Vec::new();
    for m in models {
        let t = m.trim();
        if !t.is_empty() && !clean.iter().any(|x| x == t) {
            clean.push(t.to_string());
        }
    }
    if key.is_empty() || clean.is_empty() {
        return;
    }
    let file = cache_file_path();
    if let Some(parent) = Path::new(&file).parent() {
        if !parent.exists() {
            let _ = std::fs::create_dir_all(parent);
        }
    }
    let mut cache = read_model_cache();
    let new_entry = ModelCacheEntry {
        base_url: normalize_base_url(base_url),
        models: clean,
        fetched_at: now_ms(),
    };
    if let Some(pos) = cache.iter().position(|(k, _)| k == key) {
        cache[pos].1 = new_entry;
    } else {
        cache.push((key.to_string(), new_entry));
    }
    let mut map = Map::new();
    for (k, e) in &cache {
        if let Ok(v) = serde_json::to_value(e) {
            map.insert(k.clone(), v);
        }
    }
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_else(|_| "{}".into())
    );
    let tmp = format!("{}.{}.tmp", file, std::process::id());
    if write_with_mode(&tmp, text.as_bytes(), Some(0o600)).is_ok() {
        if std::fs::rename(&tmp, &file).is_ok() {
            return;
        }
        let _ = std::fs::remove_file(&tmp);
    }
    let _ = write_with_mode(&file, text.as_bytes(), Some(0o600));
}

// ---------------------------------------------------------------------------
// Model detection
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DetectTried {
    pub url: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectModelsResult {
    pub base_url: String,
    pub models: Vec<String>,
    pub tried: Vec<DetectTried>,
}

#[derive(Clone, Debug, Default)]
pub struct DetectModelsOptions {
    pub base_url: String,
    pub api_key: Option<String>,
    pub api_key_env: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
    pub timeout_ms: Option<u64>,
    pub signal: Option<Arc<AtomicBool>>,
}

fn extract_model_ids(payload: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    fn add_objects(arr: &[Value], out: &mut Vec<String>) {
        for item in arr {
            if let Some(s) = item.as_str() {
                let t = s.trim();
                if !t.is_empty() {
                    out.push(t.to_string());
                }
            } else if item.is_object() {
                if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
                    let t = id.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                } else if let Some(name) = item.get("name").and_then(|v| v.as_str()) {
                    let t = name.trim();
                    if !t.is_empty() {
                        out.push(t.to_string());
                    }
                }
            }
        }
    }
    if let Some(arr) = payload.as_array() {
        add_objects(arr, &mut out);
    } else if payload.is_object() {
        if let Some(arr) = payload.get("data").and_then(|v| v.as_array()) {
            add_objects(arr, &mut out);
        }
        if let Some(arr) = payload.get("models").and_then(|v| v.as_array()) {
            add_objects(arr, &mut out);
        }
    }
    let mut unique: Vec<String> = Vec::new();
    for m in out {
        if !unique.contains(&m) {
            unique.push(m);
        }
    }
    unique.sort_by(|a, b| {
        let la = a.to_ascii_lowercase();
        let lb = b.to_ascii_lowercase();
        la.cmp(&lb).then_with(|| a.cmp(b))
    });
    unique
}

pub fn detect_models(opts: &DetectModelsOptions) -> Result<DetectModelsResult, String> {
    let raw_base = opts.base_url.trim();
    if raw_base.is_empty() {
        return Err("Base URL is required to detect models.".to_string());
    }
    let candidates = candidate_base_urls(raw_base);
    if candidates.is_empty() {
        return Err("Base URL is required to detect models.".to_string());
    }
    let direct_key = opts
        .api_key
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let env_key = opts
        .api_key_env
        .as_deref()
        .and_then(|name| std::env::var(name).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let api_key = direct_key.or(env_key).unwrap_or_default();
    let timeout_ms = opts.timeout_ms.filter(|t| *t > 0).unwrap_or(12000);
    let mut tried: Vec<DetectTried> = Vec::new();

    for candidate in candidates {
        if opts.signal.as_ref().map(|s| s.load(Ordering::SeqCst)).unwrap_or(false) {
            tried.push(DetectTried {
                url: format!("{}/models", candidate),
                ok: false,
                status: None,
                error: Some("aborted".to_string()),
            });
            break;
        }
        let url = format!("{}/models", candidate);
        let agent = crate::net::agent_builder()
            .timeout_connect(Duration::from_millis(timeout_ms.min(10000)))
            .timeout_read(Duration::from_millis(timeout_ms))
            .timeout_write(Duration::from_millis(timeout_ms))
            .build();
        let mut req = agent
            .get(&url)
            .set("Accept", "application/json")
            .set("User-Agent", &format!("inception/{}", VERSION));
        if !api_key.is_empty() {
            req = req.set("Authorization", &format!("Bearer {}", api_key));
        }
        if let Some(headers) = &opts.headers {
            for (k, v) in headers {
                if !k.is_empty() {
                    req = req.set(k, v);
                }
            }
        }
        match req.call() {
            Ok(resp) => {
                let status = resp.status();
                let body = resp.into_string().unwrap_or_default();
                let payload: Value = match serde_json::from_str(&body) {
                    Ok(v) => v,
                    Err(_) => {
                        tried.push(DetectTried {
                            url,
                            ok: false,
                            status: Some(status),
                            error: Some("invalid JSON response".to_string()),
                        });
                        continue;
                    }
                };
                let models = extract_model_ids(&payload);
                if models.is_empty() {
                    tried.push(DetectTried {
                        url,
                        ok: false,
                        status: Some(status),
                        error: Some("no models returned".to_string()),
                    });
                    continue;
                }
                tried.push(DetectTried {
                    url,
                    ok: true,
                    status: Some(status),
                    error: None,
                });
                return Ok(DetectModelsResult {
                    base_url: candidate,
                    models,
                    tried,
                });
            }
            Err(ureq::Error::Status(code, resp)) => {
                let _ = resp;
                tried.push(DetectTried {
                    url,
                    ok: false,
                    status: Some(code),
                    error: None,
                });
            }
            Err(ureq::Error::Transport(t)) => {
                let raw_msg = t.message().unwrap_or("network error").to_string();
                let lower = raw_msg.to_ascii_lowercase();
                let message = if opts.signal.as_ref().map(|s| s.load(Ordering::SeqCst)).unwrap_or(false) {
                    "aborted".to_string()
                } else if lower.contains("timed out") || lower.contains("timeout") {
                    let mut m = format!("timed out after {}ms", timeout_ms);
                    if !lower.contains("abort") && !lower.contains("timeout") {
                        m = format!("{}: {}", m, raw_msg);
                    }
                    m
                } else {
                    raw_msg
                };
                tried.push(DetectTried {
                    url,
                    ok: false,
                    status: None,
                    error: Some(message),
                });
            }
        }
    }

    let summary = tried
        .iter()
        .map(|t| {
            if t.ok {
                format!("{} (ok)", t.url)
            } else if let Some(status) = t.status {
                format!(
                    "{} (HTTP {}{})",
                    t.url,
                    status,
                    match &t.error {
                        Some(e) => format!(": {}", e),
                        None => String::new(),
                    }
                )
            } else {
                format!("{} ({})", t.url, t.error.as_deref().unwrap_or("failed"))
            }
        })
        .collect::<Vec<_>>()
        .join("; ");
    Err(format!("Could not detect models: {}", summary))
}

// ---------------------------------------------------------------------------
// Named provider resolution
// ---------------------------------------------------------------------------

fn first_non_empty(values: &[Option<&str>]) -> String {
    for v in values {
        if let Some(s) = v {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    String::new()
}

fn slug_env_keys(name: &str) -> Vec<String> {
    let mut slug = String::new();
    let mut last_us = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_uppercase());
            last_us = false;
        } else if !last_us {
            slug.push('_');
            last_us = true;
        }
    }
    let slug = slug.trim_matches('_').to_string();
    if slug.is_empty() {
        return Vec::new();
    }
    vec![format!("INCEPTION_{}_API_KEY", slug), format!("{}_API_KEY", slug)]
}

fn env_trimmed(name: &str) -> String {
    std::env::var(name)
        .map(|v| v.trim().to_string())
        .unwrap_or_default()
}

#[derive(Clone, Debug)]
pub struct CustomProviderCfg {
    pub base_url: String,
    pub api_key: Option<String>,
    pub api_key_env: Option<String>,
    pub model: Option<String>,
    pub models: Vec<String>,
    pub headers: BTreeMap<String, String>,
    pub label: Option<String>,
}

impl CustomProviderCfg {
    fn from_value(v: &Value) -> Option<Self> {
        if !v.is_object() {
            return None;
        }
        let s = |k: &str| -> Option<String> {
            v.get(k).and_then(|x| x.as_str()).map(|s| s.to_string())
        };
        let headers = v
            .get("headers")
            .and_then(|h| h.as_object())
            .map(|o| {
                o.iter()
                    .filter_map(|(k, val)| val.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect::<BTreeMap<_, _>>()
            })
            .unwrap_or_default();
        let models = v
            .get("models")
            .and_then(|m| m.as_array())
            .map(|a| a.iter().filter_map(|x| x.as_str()).map(|x| x.to_string()).collect())
            .unwrap_or_default();
        Some(CustomProviderCfg {
            base_url: s("baseUrl").unwrap_or_default(),
            api_key: s("apiKey"),
            api_key_env: s("apiKeyEnv"),
            model: s("model"),
            models,
            headers,
            label: s("label"),
        })
    }
}

fn cfg_providers(cfg: &Value) -> Vec<(String, CustomProviderCfg)> {
    let mut out = Vec::new();
    if let Some(obj) = cfg.get("providers").and_then(|p| p.as_object()) {
        for (name, entry) in obj {
            if let Some(e) = CustomProviderCfg::from_value(entry) {
                out.push((name.clone(), e));
            }
        }
    }
    out
}

fn cfg_provider_entry(cfg: &Value, name: &str) -> Option<CustomProviderCfg> {
    cfg.get("providers")
        .and_then(|p| p.get(name))
        .and_then(CustomProviderCfg::from_value)
}

fn merge_headers(
    a: Option<&[(&'static str, &'static str)]>,
    b: &BTreeMap<String, String>,
) -> Option<BTreeMap<String, String>> {
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    if let Some(list) = a {
        for (k, v) in list {
            if !k.is_empty() {
                out.insert((*k).to_string(), (*v).to_string());
            }
        }
    }
    for (k, v) in b {
        if !k.is_empty() {
            out.insert(k.clone(), v.clone());
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

fn resolve_key_for(
    name: &str,
    preset: Option<&ProviderPreset>,
    entry: Option<&CustomProviderCfg>,
) -> (String, String) {
    if let Some(e) = entry {
        if let Some(k) = e.api_key.as_deref() {
            let t = k.trim();
            if !t.is_empty() {
                return (t.to_string(), "config".to_string());
            }
        }
        if let Some(var) = e.api_key_env.as_deref() {
            let var = var.trim();
            if !var.is_empty() {
                let v = env_trimmed(var);
                if !v.is_empty() {
                    return (v, format!("env:{}", var));
                }
            }
        }
    }
    for key in slug_env_keys(name) {
        let v = env_trimmed(&key);
        if !v.is_empty() {
            return (v, format!("env:{}", key));
        }
    }
    if let Some(p) = preset {
        for key in p.env_keys {
            let v = env_trimmed(key);
            if !v.is_empty() {
                return (v, format!("env:{}", key));
            }
        }
        if p.api_key_optional {
            return (String::new(), "optional".to_string());
        }
    }
    (String::new(), "none".to_string())
}

#[derive(Clone, Debug)]
pub struct ResolvedNamed {
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub api_key: String,
    pub key_source: String,
    pub headers: Option<BTreeMap<String, String>>,
    pub model: String,
    pub models: Vec<String>,
    pub preset: Option<&'static ProviderPreset>,
    pub api_key_optional: bool,
    pub env_keys: Vec<String>,
}

fn dedup_strings(list: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for s in list {
        if !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

fn non_empty_trimmed(s: &Option<String>) -> String {
    s.as_deref().map(|x| x.trim()).unwrap_or("").to_string()
}

fn resolve_named_raw(name: &str, cfg: &Value) -> Result<ResolvedNamed, String> {
    let clean = name.trim();
    let preset = get_preset(clean);
    let entry = cfg_provider_entry(cfg, clean);
    if preset.is_none() && entry.is_none() {
        return Err(format!(
            "Unknown provider \"{}\". Add it with \"inception providers add {} --url <api-route>\", or pick a built-in with \"inception providers use <name>\" (see \"inception providers list\").",
            clean, clean
        ));
    }
    let canonical = preset.map(|p| p.id.to_string()).unwrap_or_else(|| clean.to_string());
    let entry_base = entry
        .as_ref()
        .map(|e| e.base_url.trim().to_string())
        .unwrap_or_default();
    let base_raw = if !entry_base.is_empty() {
        entry_base
    } else {
        preset.map(|p| p.base_url.to_string()).unwrap_or_default()
    };
    if base_raw.is_empty() {
        return Err(format!(
            "Provider \"{}\" has no base URL. Set one with \"inception providers add {} --url <api-route>\".",
            clean, clean
        ));
    }
    let base_url = normalize_base_url(&base_raw);
    let (api_key, key_source) = resolve_key_for(clean, preset, entry.as_ref());
    let entry_headers = entry
        .as_ref()
        .map(|e| e.headers.clone())
        .unwrap_or_default();
    let headers = merge_headers(preset.and_then(|p| p.headers), &entry_headers);
    let cached = get_cached_models(&canonical, Some(&base_url));
    let entry_models: Vec<String> = entry
        .as_ref()
        .map(|e| {
            e.models
                .iter()
                .map(|m| m.trim().to_string())
                .filter(|m| !m.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let models: Vec<String> = if !entry_models.is_empty() {
        dedup_strings(entry_models.clone())
    } else if let Some((cm, _)) = &cached {
        if !cm.is_empty() {
            cm.clone()
        } else {
            preset
                .and_then(|p| p.models)
                .map(|m| m.iter().map(|s| s.to_string()).collect())
                .unwrap_or_default()
        }
    } else if let Some(ms) = preset.and_then(|p| p.models) {
        ms.iter().map(|s| s.to_string()).collect()
    } else {
        Vec::new()
    };
    let entry_model = entry
        .as_ref()
        .map(|e| e.model.as_deref().unwrap_or("").trim().to_string())
        .unwrap_or_default();
    let model = if !entry_model.is_empty() {
        entry_model
    } else if let Some(dm) = preset.and_then(|p| p.default_model) {
        dm.to_string()
    } else if !entry_models.is_empty() {
        entry_models[0].clone()
    } else if let Some(m0) = preset.and_then(|p| p.models).and_then(|m| m.first()) {
        (*m0).to_string()
    } else if let Some((cm, _)) = &cached {
        cm.first().cloned().unwrap_or_default()
    } else {
        String::new()
    };
    let env_keys = preset
        .map(|p| p.env_keys.iter().map(|s| s.to_string()).collect())
        .unwrap_or_default();
    Ok(ResolvedNamed {
        name: canonical,
        kind: if preset.is_some() { "builtin" } else { "custom" }.to_string(),
        base_url,
        api_key,
        key_source,
        headers,
        model,
        models,
        api_key_optional: preset.map(|p| p.api_key_optional).unwrap_or(false),
        env_keys,
        preset,
    })
}

fn assert_key(r: &ResolvedNamed) -> Result<(), String> {
    if !r.api_key.is_empty() || r.preset.is_none() || r.api_key_optional {
        return Ok(());
    }
    let env_list = if r.env_keys.is_empty() {
        "the provider's API key environment variable".to_string()
    } else {
        r.env_keys.join(" or ")
    };
    Err(format!(
        "No API key found for provider \"{}\". Set {}, or run \"inception providers use {} --key <key>\".",
        r.name, env_list, r.name
    ))
}

pub fn resolve_named_provider(name: &str, config: Option<&Value>) -> Result<ResolvedNamed, String> {
    let cfg_owned;
    let cfg = match config {
        Some(c) => c,
        None => {
            cfg_owned = load_config();
            &cfg_owned
        }
    };
    let r = resolve_named_raw(name, cfg)?;
    assert_key(&r)?;
    Ok(r)
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderResolution {
    pub name: String,
    pub kind: String,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    pub source: String,
    pub key_source: String,
    pub models: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<i64>,
}

fn read_json_file(path: &str) -> Option<Value> {
    if !Path::new(path).exists() {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn first_non_empty_env(names: &[&str]) -> String {
    for n in names {
        let v = env_trimmed(n);
        if !v.is_empty() {
            return v;
        }
    }
    String::new()
}

fn val_trimmed(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
}

pub fn resolve_provider_detailed(
    config: Option<&Value>,
    require_model: bool,
) -> Result<ProviderResolution, String> {
    let cfg_owned;
    let cfg = match config {
        Some(c) => c,
        None => {
            cfg_owned = load_config();
            &cfg_owned
        }
    };
    let env_model = first_non_empty_env(&["INCEPTION_MODEL", "OPENAI_MODEL"]);
    let env_base_override = env_trimmed("INCEPTION_BASE_URL");
    let env_key_override = env_trimmed("INCEPTION_API_KEY");
    let cfg_model = val_trimmed(cfg, "model");
    let cfg_max_tokens = cfg.get("maxTokens").and_then(|v| v.as_i64());

    let finalize = |mut res: ProviderResolution| -> Result<ProviderResolution, String> {
        if res.model.is_empty() && require_model {
            return Err(format!(
                "No model configured for provider \"{}\". Set INCEPTION_MODEL, run \"inception model <id>\", or run \"inception models\" to list available models.",
                res.name
            ));
        }
        Ok(res)
    };

    let named_with_env = |r: ResolvedNamed, source: &str| -> Result<ProviderResolution, String> {
        let base_url = if !env_base_override.is_empty() {
            normalize_base_url(&env_base_override)
        } else {
            r.base_url.clone()
        };
        let mut api_key = r.api_key.clone();
        let mut key_source = r.key_source.clone();
        if !env_key_override.is_empty() {
            api_key = env_key_override.clone();
            key_source = "env:INCEPTION_API_KEY".to_string();
        }
        let mut check = r.clone();
        check.api_key = api_key.clone();
        assert_key(&check)?;
        let model = if !env_model.is_empty() {
            env_model.clone()
        } else if !cfg_model.is_empty() {
            cfg_model.clone()
        } else {
            r.model.clone()
        };
        Ok(ProviderResolution {
            name: r.name,
            kind: r.kind,
            base_url,
            api_key,
            model,
            headers: r.headers,
            source: source.to_string(),
            key_source,
            models: r.models,
            max_tokens: cfg_max_tokens,
        })
    };

    // 1. INCEPTION_PROVIDER env
    let env_provider = env_trimmed("INCEPTION_PROVIDER");
    if !env_provider.is_empty() {
        let r = resolve_named_raw(&env_provider, cfg)?;
        return finalize(named_with_env(r, "environment")?);
    }

    // 2. config.provider
    let cfg_provider = val_trimmed(cfg, "provider");
    if !cfg_provider.is_empty() {
        let r = resolve_named_raw(&cfg_provider, cfg)?;
        return finalize(named_with_env(r, "config")?);
    }

    // 3. Legacy direct route
    let env_base = first_non_empty_env(&["INCEPTION_BASE_URL", "OPENAI_BASE_URL"]);
    let cfg_base = val_trimmed(cfg, "baseUrl");
    if !env_base.is_empty() || !cfg_base.is_empty() {
        let base_raw = if !env_base.is_empty() { env_base.clone() } else { cfg_base.clone() };
        let base_url = normalize_base_url(&base_raw);
        let key_inception = env_trimmed("INCEPTION_API_KEY");
        let key_openai = env_trimmed("OPENAI_API_KEY");
        let cfg_key = val_trimmed(cfg, "apiKey");
        let (api_key, key_source) = if !key_inception.is_empty() {
            (key_inception, "env:INCEPTION_API_KEY".to_string())
        } else if !key_openai.is_empty() {
            (key_openai, "env:OPENAI_API_KEY".to_string())
        } else if !cfg_key.is_empty() {
            (cfg_key, "config".to_string())
        } else {
            (String::new(), "none".to_string())
        };
        let local = is_local_base_url(&base_url);
        if api_key.is_empty() && !(!env_base.is_empty() && local) {
            return Err(format!(
                "No API key found for the configured base URL {}. Set INCEPTION_API_KEY or OPENAI_API_KEY, or add an apiKey in {}.",
                base_url,
                get_paths().config_file
            ));
        }
        let model = if !env_model.is_empty() { env_model.clone() } else { cfg_model.clone() };
        let source = if !env_base.is_empty() { "environment" } else { "config" };
        let models = if model.is_empty() { Vec::new() } else { vec![model.clone()] };
        return finalize(ProviderResolution {
            name: "legacy".to_string(),
            kind: "legacy".to_string(),
            base_url,
            api_key,
            model,
            headers: None,
            source: source.to_string(),
            key_source,
            models,
            max_tokens: cfg_max_tokens,
        });
    }

    // 4. Auto-select first hosted preset with an env key present.
    for preset in PROVIDER_PRESETS.iter() {
        if is_local_base_url(preset.base_url) {
            continue;
        }
        if !preset.env_keys.iter().any(|k| !env_trimmed(k).is_empty()) {
            continue;
        }
        let r = resolve_named_raw(preset.id, cfg)?;
        return finalize(named_with_env(r, "environment")?);
    }

    // 5. Auto-select first configured custom provider / preset override.
    for (name, entry) in cfg_providers(cfg) {
        let preset = get_preset(&name);
        let has_base = !entry.base_url.trim().is_empty()
            || preset.map(|p| !p.base_url.is_empty()).unwrap_or(false);
        if !has_base {
            continue;
        }
        let r = match resolve_named_raw(&name, cfg) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if r.api_key.is_empty() && preset.is_some() && !r.api_key_optional {
            continue;
        }
        let cached = get_cached_models(&r.name, Some(&r.base_url));
        let entry_models: Vec<String> = entry
            .models
            .iter()
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .collect();
        let entry_model = non_empty_trimmed(&entry.model);
        let model = if !env_model.is_empty() {
            env_model.clone()
        } else if !entry_model.is_empty() {
            entry_model
        } else if !cfg_model.is_empty() {
            cfg_model.clone()
        } else if !entry_models.is_empty() {
            entry_models[0].clone()
        } else if let Some((cm, _)) = &cached {
            cm.first().cloned().unwrap_or_default()
        } else if !r.model.is_empty() {
            r.model.clone()
        } else {
            String::new()
        };
        return finalize(ProviderResolution {
            name: r.name,
            kind: r.kind,
            base_url: r.base_url,
            api_key: r.api_key,
            model,
            headers: r.headers,
            source: "config".to_string(),
            key_source: r.key_source,
            models: r.models,
            max_tokens: cfg_max_tokens,
        });
    }

    // 6. ~/.pi/agent/models.json fallback.
    let pi_path = path_to_string(&home_dir().join(".pi").join("agent").join("models.json"));
    if let Some(pi) = read_json_file(&pi_path) {
        if let Some(providers) = pi.get("providers").and_then(|p| p.as_object()) {
            for (pname, prov) in providers {
                if !prov.is_object() {
                    continue;
                }
                let p_base = val_trimmed(prov, "baseUrl");
                let p_key = val_trimmed(prov, "apiKey");
                if p_base.is_empty() || p_key.is_empty() {
                    continue;
                }
                let models_arr: Vec<Value> = prov
                    .get("models")
                    .and_then(|m| m.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut ids: Vec<String> = Vec::new();
                for m in &models_arr {
                    if let Some(s) = m.as_str() {
                        let t = s.trim();
                        if !t.is_empty() {
                            ids.push(t.to_string());
                        }
                    } else if m.is_object() {
                        let mid = {
                            let a = m.get("id").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty());
                            let b = m.get("name").and_then(|v| v.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty());
                            a.or(b).unwrap_or("").to_string()
                        };
                        if !mid.is_empty() {
                            ids.push(mid);
                        }
                    }
                }
                let first_entry = models_arr.first();
                let first_model = match first_entry {
                    Some(Value::String(s)) => s.trim().to_string(),
                    Some(v) if v.is_object() => {
                        let a = v.get("id").and_then(|x| x.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty());
                        let b = v.get("name").and_then(|x| x.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty());
                        a.or(b).unwrap_or("").to_string()
                    }
                    _ => String::new(),
                };
                let model = if !env_model.is_empty() {
                    env_model.clone()
                } else if !cfg_model.is_empty() {
                    cfg_model.clone()
                } else if !first_model.is_empty() {
                    first_model
                } else {
                    ids.first().cloned().unwrap_or_default()
                };
                let max_tokens = cfg_max_tokens.or_else(|| {
                    first_entry
                        .and_then(|v| v.get("maxTokens"))
                        .and_then(|v| v.as_f64())
                        .filter(|f| f.is_finite())
                        .map(|f| f as i64)
                });
                return finalize(ProviderResolution {
                    name: pname.clone(),
                    kind: "pi".to_string(),
                    base_url: normalize_base_url(&p_base),
                    api_key: p_key,
                    model,
                    headers: None,
                    source: format!("pi:{}", pname),
                    key_source: "config".to_string(),
                    models: dedup_strings(ids),
                    max_tokens,
                });
            }
        }
    }

    // 7. ~/.config/openkodo/config.json fallback.
    let kodo_path = path_to_string(&home_dir().join(".config").join("openkodo").join("config.json"));
    if let Some(kodo) = read_json_file(&kodo_path) {
        if kodo.is_object() {
            let k_base = val_trimmed(&kodo, "base_url");
            let k_key = val_trimmed(&kodo, "api_key");
            if !k_base.is_empty() && !k_key.is_empty() {
                let base_input = if k_base.to_ascii_lowercase().ends_with("/v1") {
                    k_base.clone()
                } else {
                    format!("{}/v1", k_base.trim_end_matches('/'))
                };
                let base_url = normalize_base_url(&base_input);
                let default_kodo_model = "deepseek-v4.1-flash-1214".to_string();
                let model = if !env_model.is_empty() {
                    env_model.clone()
                } else if !cfg_model.is_empty() {
                    cfg_model.clone()
                } else {
                    default_kodo_model.clone()
                };
                return finalize(ProviderResolution {
                    name: "openkodo".to_string(),
                    kind: "openkodo".to_string(),
                    base_url,
                    api_key: k_key,
                    model,
                    headers: None,
                    source: "openkodo".to_string(),
                    key_source: "config".to_string(),
                    models: vec![default_kodo_model],
                    max_tokens: cfg_max_tokens,
                });
            }
        }
    }

    // 8. Nothing configured.
    Err(format!(
        "No LLM provider configured. Add one with \"inception providers add <name> --url <api-route>\", select a built-in with \"inception providers use <name>\" (see \"inception providers list\"), or set INCEPTION_BASE_URL/INCEPTION_API_KEY/INCEPTION_MODEL (or write them to {}).",
        get_paths().config_file
    ))
}

pub fn resolve_provider(config: Option<&Value>) -> Result<ProviderConfig, String> {
    let r = resolve_provider_detailed(config, true)?;
    Ok(ProviderConfig {
        base_url: r.base_url,
        api_key: r.api_key,
        model: r.model,
        max_tokens: r.max_tokens,
        source: r.source,
        provider: Some(r.name),
        headers: r.headers,
    })
}

pub fn resolve_provider_async(config: Option<&Value>) -> Result<ProviderResolution, String> {
    let cfg_owned;
    let cfg = match config {
        Some(c) => c,
        None => {
            cfg_owned = load_config();
            &cfg_owned
        }
    };
    let selection = resolve_provider_detailed(Some(cfg), false)?;

    if !selection.model.is_empty() {
        if selection.kind == "builtin" || selection.kind == "custom" {
            let _ = save_config(&json!({
                "provider": selection.name,
                "model": selection.model
            }));
        }
        return Ok(selection);
    }

    let det = match detect_models(&DetectModelsOptions {
        base_url: selection.base_url.clone(),
        api_key: Some(selection.api_key.clone()),
        api_key_env: None,
        headers: selection.headers.clone(),
        timeout_ms: None,
        signal: None,
    }) {
        Ok(d) => d,
        Err(e) => {
            return Err(format!(
                "Could not auto-detect a model for provider \"{}\" at {}: {}. Pass an explicit model with \"inception model <id>\" or \"inception providers use {} --model <id>\".",
                selection.name, selection.base_url, e, selection.name
            ))
        }
    };

    let picked = pick_auto_model(&det.models, None)
        .or_else(|| det.models.first().cloned())
        .unwrap_or_default();
    if picked.is_empty() {
        return Err(format!(
            "Could not auto-detect a model for provider \"{}\" at {}. Pass an explicit model with \"inception model <id>\" or \"inception providers use {} --model <id>\".",
            selection.name, selection.base_url, selection.name
        ));
    }

    let mut updated = selection.clone();
    updated.base_url = det.base_url.clone();
    updated.model = picked.clone();
    updated.models = det.models.clone();
    set_cached_models(&selection.name, &det.base_url, &det.models);

    if selection.kind == "builtin" || selection.kind == "custom" {
        let mut patch = Map::new();
        patch.insert("provider".to_string(), Value::String(selection.name.clone()));
        patch.insert("model".to_string(), Value::String(picked.clone()));
        if selection.kind == "custom" && det.base_url != selection.base_url {
            let current = load_config();
            if let Some(entry) = current.get("providers").and_then(|p| p.get(&selection.name)) {
                let mut providers = current
                    .get("providers")
                    .and_then(|p| p.as_object())
                    .cloned()
                    .unwrap_or_default();
                let mut new_entry = entry.as_object().cloned().unwrap_or_default();
                new_entry.insert("baseUrl".to_string(), Value::String(det.base_url.clone()));
                providers.insert(selection.name.clone(), Value::Object(new_entry));
                patch.insert("providers".to_string(), Value::Object(providers));
            }
        }
        let _ = save_config(&Value::Object(patch));
    }

    Ok(updated)
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ProviderListing {
    pub active: Option<ActiveProviderInfo>,
    pub providers: Vec<ProviderInfo>,
}

pub fn list_providers(config: Option<&Value>) -> ProviderListing {
    let cfg_owned;
    let cfg = match config {
        Some(c) => c,
        None => {
            cfg_owned = load_config();
            &cfg_owned
        }
    };
    let mut active_info: Option<ActiveProviderInfo> = None;
    let mut active_name = String::new();
    if let Ok(r) = resolve_provider_detailed(Some(cfg), false) {
        active_info = Some(ActiveProviderInfo {
            provider: r.name.clone(),
            model: r.model,
            base_url: r.base_url,
            source: r.source,
            key_source: Some(r.key_source),
        });
        active_name = r.name.to_ascii_lowercase();
    }

    let cache = read_model_cache();
    let mut providers: Vec<ProviderInfo> = Vec::new();

    for preset in PROVIDER_PRESETS.iter() {
        let entry = cfg_provider_entry(cfg, preset.id);
        let entry_base = entry
            .as_ref()
            .map(|e| e.base_url.trim().to_string())
            .unwrap_or_default();
        let base_raw = if !entry_base.is_empty() {
            entry_base
        } else {
            preset.base_url.to_string()
        };
        let base_url = normalize_base_url(&base_raw);
        let (key_api, key_source) = resolve_key_for(preset.id, Some(preset), entry.as_ref());
        let cached: Option<&ModelCacheEntry> = cache
            .iter()
            .find(|(k, _)| k == preset.id)
            .map(|(_, e)| e)
            .or_else(|| find_cache_by_base(&cache, &base_url));
        let entry_models: Vec<String> = entry
            .as_ref()
            .map(|e| {
                e.models
                    .iter()
                    .map(|m| m.trim().to_string())
                    .filter(|m| !m.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let models: Vec<String> = if !entry_models.is_empty() {
            dedup_strings(entry_models)
        } else if let Some(c) = cached {
            if !c.models.is_empty() {
                c.models.clone()
            } else {
                preset.models.map(|m| m.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
            }
        } else {
            preset.models.map(|m| m.iter().map(|s| s.to_string()).collect()).unwrap_or_default()
        };
        let configured = (!base_url.is_empty() && (!key_api.is_empty() || preset.api_key_optional))
            || entry.is_some();
        let entry_model = entry
            .as_ref()
            .map(|e| e.model.as_deref().unwrap_or("").trim().to_string())
            .unwrap_or_default();
        let default_model = if !entry_model.is_empty() {
            Some(entry_model)
        } else {
            preset.default_model.map(|s| s.to_string())
        };
        let label = {
            let entry_label = entry
                .as_ref()
                .map(|e| e.label.as_deref().unwrap_or("").trim().to_string())
                .unwrap_or_default();
            if !entry_label.is_empty() {
                Some(entry_label)
            } else {
                Some(preset.label.to_string())
            }
        };
        let info = ProviderInfo {
            name: preset.id.to_string(),
            kind: "builtin".to_string(),
            base_url,
            configured,
            key_source,
            env_keys: preset.env_keys.iter().map(|s| s.to_string()).collect(),
            default_model,
            models,
            cached_models: cached.map(|c| c.models.clone()),
            fetched_at: cached.map(|c| c.fetched_at),
            active: active_name == preset.id.to_ascii_lowercase(),
            docs: preset.docs.map(|s| s.to_string()),
            label,
        };
        providers.push(info);
    }

    for (name, entry) in cfg_providers(cfg) {
        if get_preset(&name).is_some() {
            continue;
        }
        let base_url = normalize_base_url(entry.base_url.trim());
        let (key_api, key_source) = resolve_key_for(&name, None, Some(&entry));
        let cached: Option<&ModelCacheEntry> = cache
            .iter()
            .find(|(k, _)| *k == name)
            .map(|(_, e)| e)
            .or_else(|| {
                if !base_url.is_empty() {
                    find_cache_by_base(&cache, &base_url)
                } else {
                    None
                }
            });
        let entry_models: Vec<String> = entry
            .models
            .iter()
            .map(|m| m.trim().to_string())
            .filter(|m| !m.is_empty())
            .collect();
        let models: Vec<String> = if !entry_models.is_empty() {
            dedup_strings(entry_models)
        } else if let Some(c) = cached {
            c.models.clone()
        } else {
            Vec::new()
        };
        let _ = key_api;
        let configured = !base_url.is_empty() || true; // entry itself is truthy
        let entry_api_key_env = entry
            .api_key_env
            .as_deref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let mut env_keys: Vec<String> = Vec::new();
        if let Some(e) = entry_api_key_env {
            env_keys.push(e);
        }
        for k in slug_env_keys(&name) {
            if !env_keys.contains(&k) {
                env_keys.push(k);
            }
        }
        let default_model = entry
            .model
            .as_deref()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let info = ProviderInfo {
            name: name.clone(),
            kind: "custom".to_string(),
            base_url,
            configured,
            key_source,
            env_keys,
            default_model,
            models,
            cached_models: cached.map(|c| c.models.clone()),
            fetched_at: cached.map(|c| c.fetched_at),
            active: active_name == name.to_ascii_lowercase(),
            docs: None,
            label: entry.label.clone(),
        };
        providers.push(info);
    }

    ProviderListing {
        active: active_info,
        providers,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_normalization() {
        assert_eq!(normalize_base_url("api.openai.com/v1/"), "https://api.openai.com/v1");
        assert_eq!(normalize_base_url("localhost:11434/v1"), "http://localhost:11434/v1");
        assert_eq!(
            normalize_base_url("http://x/v1/chat/completions"),
            "http://x/v1"
        );
        assert_eq!(
            candidate_base_urls("https://x.com"),
            vec!["https://x.com".to_string(), "https://x.com/v1".to_string()]
        );
        assert_eq!(
            candidate_base_urls("https://x.com/v1"),
            vec!["https://x.com/v1".to_string()]
        );
    }

    #[test]
    fn auto_model_picking() {
        let models = vec!["text-embedding-3".to_string(), "gpt-4o-mini".to_string(), "gpt-4.1".to_string()];
        assert_eq!(pick_auto_model(&models, None).as_deref(), Some("gpt-4.1"));
        assert!(!is_likely_chat_model("whisper-1"));
    }

    #[test]
    fn auto_model_lookahead_equivalents() {
        // gpt-4o(?!-mini) only matches when the id is not the -mini variant.
        let picks = |ids: &[&str]| pick_auto_model(&ids.iter().map(|s| s.to_string()).collect::<Vec<_>>(), None);
        assert_eq!(picks(&["gpt-4o-mini", "gpt-4o"]).as_deref(), Some("gpt-4o"));
        assert_eq!(picks(&["gpt-4o-mini", "gpt-4.1-mini"]).as_deref(), Some("gpt-4o-mini"));
        assert_eq!(picks(&["gpt-4.1-mini", "gpt-4.1"]).as_deref(), Some("gpt-4.1"));
        assert_eq!(picks(&["GPT-4O-MINI", "GPT-4O"]).as_deref(), Some("GPT-4O"));
        assert_eq!(picks(&["gpt-4o-mini-2024-07-18"]).as_deref(), Some("gpt-4o-mini-2024-07-18"));
        assert_eq!(picks(&["claude-sonnet-4"]).as_deref(), Some("claude-sonnet-4"));
        assert_eq!(picks(&["gemini-2.5-flash"]).as_deref(), Some("gemini-2.5-flash"));
    }

    #[test]
    fn presets_present() {
        assert_eq!(get_preset("OpenAI").unwrap().id, "openai");
        assert_eq!(get_preset("opencode-go").unwrap().session_header, Some("x-opencode-session"));
        assert_eq!(PROVIDER_PRESETS.len(), 30);
    }
}
