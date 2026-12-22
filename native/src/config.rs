//! Configuration, paths and provider resolution. Mirrors src/config.ts at v0.1.20.

use serde_json::{Map, Value};
use std::path::{Path, PathBuf};

use crate::fsutil::atomic_write_file;
use crate::types::ProviderConfig;
use crate::util::{home_dir, js_parse_int, path_to_string};

pub const DEFAULT_MAX_AGENTS: i64 = 20;
/// Default ceiling on LLM steps per agent run. ZERO MEANS UNLIMITED.
pub const DEFAULT_MAX_STEPS: i64 = 0;

pub const GRAPHICS_MODES: [&str; 3] = ["off", "force", "auto"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GraphicsSetting {
    Off,
    Force,
    Auto,
}

impl GraphicsSetting {
    pub fn as_str(&self) -> &'static str {
        match self {
            GraphicsSetting::Off => "off",
            GraphicsSetting::Force => "force",
            GraphicsSetting::Auto => "auto",
        }
    }
}

/// Normalise the `graphics` config value; anything unrecognised -> "auto".
pub fn config_graphics_mode(value: Option<&Value>) -> GraphicsSetting {
    match value {
        Some(Value::Bool(true)) => return GraphicsSetting::Force,
        Some(Value::Bool(false)) => return GraphicsSetting::Off,
        Some(Value::String(s)) => {
            let raw = s.trim().to_ascii_lowercase();
            if matches!(raw.as_str(), "off" | "no" | "none" | "false" | "0") {
                return GraphicsSetting::Off;
            }
            if matches!(raw.as_str(), "force" | "on" | "yes" | "true" | "1") {
                return GraphicsSetting::Force;
            }
        }
        _ => {}
    }
    GraphicsSetting::Auto
}

#[derive(Clone, Debug)]
pub struct InceptionPaths {
    pub home: String,
    pub config_file: String,
    pub socket_file: String,
    pub endpoint_file: String,
    pub pid_file: String,
    pub log_file: String,
    pub models_cache_file: String,
    pub sessions_dir: String,
    pub skills_dir: String,
    pub tools_dir: String,
    pub prompts_dir: String,
}

fn join_path(base: &str, name: &str) -> String {
    path_to_string(&Path::new(base).join(name))
}

/// Expand a leading `~`, `~/...`, or `~\...` using the current user's home directory.
pub fn expand_home_path(p: &str) -> String {
    let raw = p.trim();
    if raw.is_empty() {
        return raw.to_string();
    }
    if raw == "~" {
        return path_to_string(&home_dir());
    }
    if raw.starts_with("~/") || raw.starts_with("~\\") {
        return path_to_string(&home_dir().join(&raw[2..]));
    }
    raw.to_string()
}

pub fn get_home() -> String {
    if let Ok(override_val) = std::env::var("INCEPTION_HOME") {
        let t = override_val.trim();
        if !t.is_empty() {
            return expand_home_path(t);
        }
    }
    join_path(&path_to_string(&home_dir()), ".inception")
}

pub fn get_paths() -> InceptionPaths {
    let home = get_home();
    InceptionPaths {
        config_file: join_path(&home, "config.json"),
        socket_file: join_path(&home, "daemon.sock"),
        endpoint_file: join_path(&home, "daemon.json"),
        pid_file: join_path(&home, "daemon.pid"),
        log_file: join_path(&home, "daemon.log"),
        models_cache_file: join_path(&home, "models-cache.json"),
        sessions_dir: join_path(&home, "sessions"),
        skills_dir: join_path(&home, "skills"),
        tools_dir: join_path(&home, "tools"),
        prompts_dir: join_path(&home, "prompts"),
        home,
    }
}

pub fn ensure_dirs() -> InceptionPaths {
    let paths = get_paths();
    for dir in [
        &paths.home,
        &paths.sessions_dir,
        &paths.skills_dir,
        &paths.tools_dir,
        &paths.prompts_dir,
    ] {
        if !Path::new(dir).exists() {
            let _ = std::fs::create_dir_all(dir);
        }
    }
    paths
}

fn env_int(name: &str) -> Option<i64> {
    let raw = std::env::var(name).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    js_parse_int(trimmed)
}

pub fn default_max_agents() -> i64 {
    if let Some(v) = env_int("INCEPTION_MAX_AGENTS") {
        if v >= 0 {
            return v;
        }
    }
    DEFAULT_MAX_AGENTS
}

fn read_json_file(path: &str) -> Option<Value> {
    if !Path::new(path).exists() {
        return None;
    }
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

/// Load config.json, filling in defaults for the keys we interpret (`maxAgents`).
/// Every other key is passed through untouched.
pub fn load_config() -> Value {
    let paths = get_paths();
    let mut raw: Map<String, Value> = Map::new();
    if let Some(Value::Object(map)) = read_json_file(&paths.config_file) {
        raw = map;
    }

    let max_agents = match raw.get("maxAgents") {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() && f >= 0.0 => f.floor() as i64,
            _ => default_max_agents(),
        },
        _ => default_max_agents(),
    };
    raw.insert("maxAgents".to_string(), Value::from(max_agents));
    Value::Object(raw)
}

/// Merge a patch into config.json and write it atomically (mode 0600).
pub fn save_config(patch: &Value) -> Value {
    let paths = ensure_dirs();
    let current = load_config();
    let mut next: Map<String, Value> = current.as_object().cloned().unwrap_or_default();
    if let Some(patch_map) = patch.as_object() {
        for (k, v) in patch_map {
            if v.is_null() {
                next.remove(k);
            } else {
                next.insert(k.clone(), v.clone());
            }
        }
    }
    let current_max = next
        .get("maxAgents")
        .and_then(|v| v.as_i64())
        .unwrap_or_else(default_max_agents);
    // Re-read the pre-patch maxAgents for the invalid-patch fallback.
    let prev_max = current
        .get("maxAgents")
        .and_then(|v| v.as_i64())
        .unwrap_or(current_max);
    let valid_max = match next.get("maxAgents") {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() && f >= 0.0 => Some(f.floor() as i64),
            _ => None,
        },
        _ => None,
    };
    let final_max = valid_max.unwrap_or(prev_max);
    next.insert("maxAgents".to_string(), Value::from(final_max));
    let value = Value::Object(next);
    let text = format!("{}\n", serde_json::to_string_pretty(&value).unwrap_or_else(|_| "{}".into()));
    atomic_write_file(&paths.config_file, text.as_bytes(), Some(0o600));
    value
}

pub fn read_graphics_config() -> Option<Value> {
    match load_config() {
        Value::Object(map) => map.get("graphics").cloned(),
        _ => None,
    }
}

pub fn read_keep_awake_config() -> Option<Value> {
    match load_config() {
        Value::Object(map) => map.get("keepAwake").cloned(),
        _ => None,
    }
}

fn normalize_base_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn get_str(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

/// Resolve the LLM provider.
pub fn resolve_provider(config: Option<&Value>) -> Result<ProviderConfig, String> {
    let cfg_owned;
    let cfg: &Value = match config {
        Some(c) => c,
        None => {
            cfg_owned = load_config();
            &cfg_owned
        }
    };

    let env_nonempty = |name: &str| -> Option<String> {
        std::env::var(name).ok().filter(|s| !s.is_empty())
    };
    let env_base = env_nonempty("INCEPTION_BASE_URL").or_else(|| env_nonempty("OPENAI_BASE_URL"));
    let env_key = env_nonempty("INCEPTION_API_KEY").or_else(|| env_nonempty("OPENAI_API_KEY"));
    let env_model = env_nonempty("INCEPTION_MODEL").or_else(|| env_nonempty("OPENAI_MODEL"));

    let cfg_base = get_str(cfg, "baseUrl").filter(|s| !s.is_empty());
    let cfg_key = get_str(cfg, "apiKey").filter(|s| !s.is_empty());
    let cfg_model = get_str(cfg, "model").filter(|s| !s.is_empty());

    let mut base_url = env_base
        .clone()
        .or_else(|| cfg_base.clone())
        .unwrap_or_default();
    let mut api_key = env_key
        .clone()
        .or_else(|| cfg_key.clone())
        .unwrap_or_default();
    let mut model = env_model
        .clone()
        .or_else(|| cfg_model.clone())
        .unwrap_or_default();
    let mut max_tokens: Option<i64> = cfg.get("maxTokens").and_then(|v| v.as_i64());
    let any_env = env_base.is_some() || env_key.is_some() || env_model.is_some();
    let mut source = if !base_url.is_empty() || !api_key.is_empty() || !model.is_empty() {
        if any_env {
            "environment".to_string()
        } else {
            "config".to_string()
        }
    } else {
        String::new()
    };

    if (base_url.is_empty() || api_key.is_empty())
        && cfg_base.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
        && cfg_key.as_deref().map(|s| !s.is_empty()).unwrap_or(false)
    {
        if base_url.is_empty() {
            base_url = cfg_base.unwrap_or_default();
        }
        if api_key.is_empty() {
            api_key = cfg_key.unwrap_or_default();
        }
        if source.is_empty() {
            source = "config".to_string();
        }
    }

    if base_url.is_empty() || api_key.is_empty() {
        // 4. Pi models.json
        if let Some(Value::Object(pi_models)) = read_json_file(&join_path(
            &path_to_string(&home_dir()),
            ".pi/agent/models.json",
        )) {
            if let Some(Value::Object(providers)) = pi_models.get("providers") {
                for (name, prov) in providers {
                    if !prov.is_object() {
                        continue;
                    }
                    let p_base = get_str(prov, "baseUrl").unwrap_or_default();
                    let p_key = get_str(prov, "apiKey").unwrap_or_default();
                    if p_base.is_empty() || p_key.is_empty() {
                        continue;
                    }
                    let models = prov.get("models").and_then(|m| m.as_array());
                    let first = models.and_then(|m| m.first());
                    let first_model = first
                        .and_then(|m| get_str(m, "id"))
                        .unwrap_or_default();
                    if base_url.is_empty() {
                        base_url = p_base;
                    }
                    if api_key.is_empty() {
                        api_key = p_key;
                    }
                    if model.is_empty() {
                        model = first_model;
                    }
                    if max_tokens.is_none() {
                        if let Some(mt) = first.and_then(|m| m.get("maxTokens")).and_then(|v| v.as_i64()) {
                            max_tokens = Some(mt);
                        }
                    }
                    if source.is_empty() {
                        source = format!("pi:{}", name);
                    }
                    break;
                }
            }
        }
    }

    if base_url.is_empty() || api_key.is_empty() {
        // 5. OpenKodo config
        if let Some(Value::Object(kodo)) = read_json_file(&join_path(
            &path_to_string(&home_dir()),
            ".config/openkodo/config.json",
        )) {
            if let (Some(k_base), Some(k_key)) = (get_str(&kodo_val(&kodo), "base_url"), get_str(&kodo_val(&kodo), "api_key")) {
                if base_url.is_empty() {
                    base_url = format!("{}/v1", k_base.trim_end_matches('/'));
                }
                if api_key.is_empty() {
                    api_key = k_key;
                }
                if source.is_empty() {
                    source = "openkodo".to_string();
                }
            }
        }
    }

    if base_url.is_empty() || api_key.is_empty() {
        return Err(format!(
            "No LLM provider configured. Set INCEPTION_BASE_URL and INCEPTION_API_KEY (and optionally INCEPTION_MODEL), or write them to {}, or configure ~/.pi/agent/models.json.",
            get_paths().config_file
        ));
    }

    if model.is_empty() {
        return Err(
            "No model configured. Set INCEPTION_MODEL or add a model to the provider in ~/.pi/agent/models.json."
                .to_string(),
        );
    }

    Ok(ProviderConfig {
        base_url: normalize_base_url(&base_url),
        api_key,
        model,
        max_tokens,
        source: if source.is_empty() {
            "unknown".to_string()
        } else {
            source
        },
        provider: None,
        headers: None,
    })
}

fn kodo_val(map: &Map<String, Value>) -> Value {
    Value::Object(map.clone())
}

pub fn has_provider() -> bool {
    resolve_provider(None).is_ok()
}

pub fn resolve_chat_endpoint(base_url: &str) -> String {
    let clean = base_url.trim_end_matches('/');
    if clean.ends_with("/chat/completions") {
        clean.to_string()
    } else {
        format!("{}/chat/completions", clean)
    }
}

#[allow(dead_code)]
fn _unused_pathbuf(_p: PathBuf) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graphics_mode_parsing() {
        assert_eq!(config_graphics_mode(Some(&Value::Bool(true))), GraphicsSetting::Force);
        assert_eq!(config_graphics_mode(Some(&Value::Bool(false))), GraphicsSetting::Off);
        assert_eq!(
            config_graphics_mode(Some(&Value::String(" FORCE ".into()))),
            GraphicsSetting::Force
        );
        assert_eq!(config_graphics_mode(Some(&Value::String("nope".into()))), GraphicsSetting::Auto);
        assert_eq!(config_graphics_mode(None), GraphicsSetting::Auto);
    }

    #[test]
    fn endpoint_resolution() {
        assert_eq!(resolve_chat_endpoint("http://x/v1/"), "http://x/v1/chat/completions");
        assert_eq!(
            resolve_chat_endpoint("http://x/v1/chat/completions"),
            "http://x/v1/chat/completions"
        );
    }
}
