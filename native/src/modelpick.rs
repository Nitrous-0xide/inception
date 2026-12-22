//! OpenCode-style model picker helpers. Mirrors src/modelpick.ts at v0.1.20.

use serde_json::Value;
use std::collections::HashMap;

use crate::types::{ModelPickerItem, ModelPickerState};

pub struct BuildModelCatalogOptions<'a> {
    pub providers_res: Option<&'a Value>,
    pub models_res: Option<&'a Value>,
    pub active: Option<&'a Value>,
    pub provider_filter: Option<&'a str>,
}

impl<'a> Default for BuildModelCatalogOptions<'a> {
    fn default() -> Self {
        BuildModelCatalogOptions {
            providers_res: None,
            models_res: None,
            active: None,
            provider_filter: None,
        }
    }
}

struct CatalogGroup {
    provider: String,
    label: String,
    active_provider: bool,
    models: Vec<(String, Option<String>)>,
    model_index: HashMap<String, usize>,
}

fn str_field<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn trimmed(v: &Value, key: &str) -> String {
    str_field(v, key).unwrap_or("").trim().to_string()
}

fn json_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

pub fn build_model_catalog(opts: BuildModelCatalogOptions) -> Vec<ModelPickerItem> {
    let filter = opts.provider_filter.unwrap_or("").trim().to_ascii_lowercase();
    let pr = opts.providers_res;
    let raw_providers: Vec<&Value> = match pr {
        Some(Value::Array(a)) => a.iter().collect(),
        Some(v) => v
            .get("providers")
            .and_then(|p| p.as_array())
            .map(|a| a.iter().collect())
            .unwrap_or_default(),
        None => Vec::new(),
    };
    let active_default = match pr {
        Some(v) if !v.is_array() && v.is_object() => v.get("active"),
        _ => None,
    };
    let active_obj = opts.active.or(active_default);
    let active_provider = active_obj
        .map(|v| json_str(v.get("provider")))
        .unwrap_or_default()
        .trim()
        .to_string();
    let active_model = active_obj
        .map(|v| json_str(v.get("model")))
        .unwrap_or_default()
        .trim()
        .to_string();
    let active_key = active_provider.to_ascii_lowercase();

    let mut groups: Vec<CatalogGroup> = Vec::new();

    fn get_group<'g>(
        groups: &'g mut Vec<CatalogGroup>,
        raw_name: &str,
        label: Option<&str>,
        active: bool,
        active_key: &str,
    ) -> &'g mut CatalogGroup {
        let name = {
            let t = raw_name.trim();
            if t.is_empty() { "active".to_string() } else { t.to_string() }
        };
        let key = name.to_ascii_lowercase();
        let existing_idx = groups
            .iter()
            .position(|g| g.provider.to_ascii_lowercase() == key);
        let idx = match existing_idx {
            Some(i) => i,
            None => {
                let label_clean = label.map(|l| l.trim()).unwrap_or("");
                groups.push(CatalogGroup {
                    provider: name.clone(),
                    label: if label_clean.is_empty() {
                        name.clone()
                    } else {
                        label_clean.to_string()
                    },
                    active_provider: false,
                    models: Vec::new(),
                    model_index: HashMap::new(),
                });
                groups.len() - 1
            }
        };
        let g = &mut groups[idx];
        if let Some(l) = label {
            if g.label == g.provider {
                let cleaned = l.trim();
                if !cleaned.is_empty() {
                    g.label = cleaned.to_string();
                }
            }
        }
        if active || key == active_key {
            g.active_provider = true;
        }
        g
    }

    fn add_model(g: &mut CatalogGroup, raw_model: &str, source: Option<&str>) {
        let model = raw_model.trim();
        if model.is_empty() {
            return;
        }
        if !g.model_index.contains_key(model) {
            g.model_index
                .insert(model.to_string(), g.models.len());
            g.models
                .push((model.to_string(), source.map(|s| s.to_string())));
        }
    }

    // 1. Live models for the active route (or the requested provider) come first.
    if let Some(mr) = opts.models_res {
        if mr.is_object() {
            if let Some(models) = mr.get("models").and_then(|m| m.as_array()) {
                let mut name = json_str(mr.get("provider")).trim().to_string();
                if name.is_empty() {
                    name = active_provider.clone();
                }
                let matches_filter = filter.is_empty() || name.to_ascii_lowercase() == filter;
                if !name.is_empty() && matches_filter {
                    let is_active = name.to_ascii_lowercase() == active_key;
                    let g = get_group(&mut groups, &name, None, is_active, &active_key);
                    let source = str_field(mr, "source");
                    for m in models {
                        add_model(g, &json_str(Some(m)), source);
                    }
                    if let Some(cached) = mr.get("cachedModels").and_then(|c| c.as_array()) {
                        for m in cached {
                            add_model(g, &json_str(Some(m)), source);
                        }
                    }
                }
            }
        }
    }

    // 2. Provider catalog rows.
    for p in raw_providers {
        if !p.is_object() {
            continue;
        }
        let mut name = trimmed(p, "name");
        if name.is_empty() {
            name = trimmed(p, "id");
        }
        if name.is_empty() {
            continue;
        }
        let name_l = name.to_ascii_lowercase();
        let label = trimmed(p, "label");
        let matches = filter.is_empty()
            || name_l == filter
            || (!label.is_empty() && label.to_ascii_lowercase() == filter);
        if !matches {
            continue;
        }
        let cached: Vec<&Value> = p
            .get("cachedModels")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().collect())
            .unwrap_or_default();
        if filter.is_empty() {
            let configured = p.get("configured").and_then(|v| v.as_bool()) == Some(true)
                || p.get("active").and_then(|v| v.as_bool()) == Some(true)
                || str_field(p, "kind") == Some("custom")
                || !cached.is_empty();
            if !configured {
                continue;
            }
        }
        let is_active = p.get("active").and_then(|v| v.as_bool()) == Some(true)
            || name_l == active_key;
        let g = get_group(
            &mut groups,
            &name,
            if label.is_empty() { None } else { Some(&label) },
            is_active,
            &active_key,
        );
        let models: Vec<&Value> = p
            .get("models")
            .and_then(|v| v.as_array())
            .map(|a| a.iter().collect())
            .unwrap_or_default();
        let def = trimmed(p, "defaultModel");
        if !cached.is_empty() {
            for m in &cached {
                add_model(g, &json_str(Some(m)), Some("cache"));
            }
        }
        for m in &models {
            add_model(
                g,
                &json_str(Some(m)),
                Some(if !cached.is_empty() { "cache" } else { "static" }),
            );
        }
        if !def.is_empty() {
            add_model(g, &def, Some("default"));
        }
    }

    // 3. Make sure the active provider+model exists even if providers.list omitted it.
    if !active_provider.is_empty()
        && (filter.is_empty() || active_provider.to_ascii_lowercase() == filter)
    {
        let g = get_group(&mut groups, &active_provider, None, true, &active_key);
        if !active_model.is_empty() {
            let src = active_obj
                .and_then(|v| v.get("source"))
                .and_then(|s| s.as_str());
            add_model(g, &active_model, src);
        }
    }

    // Active provider group first, then insertion order (stable sort).
    let mut order: Vec<usize> = (0..groups.len()).collect();
    order.sort_by_key(|&i| !groups[i].active_provider);
    let mut items: Vec<ModelPickerItem> = Vec::new();
    for idx in order {
        let g = &groups[idx];
        let mut models: Vec<(String, Option<String>)> = g.models.clone();
        if g.active_provider && !active_model.is_empty() {
            if let Some(pos) = models.iter().position(|(m, _)| *m == active_model) {
                if pos > 0 {
                    let entry = models.remove(pos);
                    models.insert(0, entry);
                }
            }
        }
        for (model, source) in models {
            let is_active = g.active_provider && model == active_model;
            let mut item = ModelPickerItem {
                provider: g.provider.clone(),
                label: if !g.label.is_empty() && g.label != g.provider {
                    Some(g.label.clone())
                } else {
                    None
                },
                model,
                active: if is_active { Some(true) } else { None },
                source,
            };
            items.push(item);
        }
    }
    items
}

pub fn visible_model_items(picker: Option<&ModelPickerState>) -> Vec<ModelPickerItem> {
    let picker = match picker {
        Some(p) => p,
        None => return Vec::new(),
    };
    let text = picker.query.trim().to_ascii_lowercase();
    if text.is_empty() {
        return picker.items.clone();
    }
    let terms: Vec<&str> = text.split_whitespace().collect();
    picker
        .items
        .iter()
        .filter(|it| {
            let hay = format!(
                "{} {} {}",
                it.provider,
                it.label.as_deref().unwrap_or(""),
                it.model
            )
            .to_ascii_lowercase();
            terms.iter().all(|t| hay.contains(t))
        })
        .cloned()
        .collect()
}

pub fn clamp_model_picker_selection(picker: &ModelPickerState) -> usize {
    let n = visible_model_items(Some(picker)).len();
    if n == 0 {
        return 0;
    }
    picker.selected.min(n - 1)
}

pub fn move_model_picker(picker: &ModelPickerState, delta: i64) -> ModelPickerState {
    let visible = visible_model_items(Some(picker));
    let n = visible.len() as i64;
    if n == 0 {
        return ModelPickerState {
            items: picker.items.clone(),
            query: picker.query.clone(),
            selected: 0,
        };
    }
    let cur = clamp_model_picker_selection(picker) as i64;
    let selected = (((cur + delta) % n) + n) % n;
    ModelPickerState {
        items: picker.items.clone(),
        query: picker.query.clone(),
        selected: selected as usize,
    }
}

pub fn set_model_picker_query(picker: &ModelPickerState, query: &str) -> ModelPickerState {
    let q: String = query.chars().take(120).collect();
    ModelPickerState {
        items: picker.items.clone(),
        query: q,
        selected: 0,
    }
}

pub fn append_model_picker_query(picker: &ModelPickerState, text: &str) -> ModelPickerState {
    set_model_picker_query(picker, &format!("{}{}", picker.query, text))
}

pub fn backspace_model_picker_query(picker: &ModelPickerState) -> ModelPickerState {
    let mut cps: Vec<char> = picker.query.chars().collect();
    cps.pop();
    let q: String = cps.into_iter().collect();
    set_model_picker_query(picker, &q)
}

pub fn selected_model_item(picker: Option<&ModelPickerState>) -> Option<ModelPickerItem> {
    let picker = picker?;
    let visible = visible_model_items(Some(picker));
    if visible.is_empty() {
        return None;
    }
    visible
        .get(clamp_model_picker_selection(picker))
        .cloned()
}

pub fn open_model_picker_state(items: Vec<ModelPickerItem>) -> ModelPickerState {
    let list: Vec<ModelPickerItem> = items
        .into_iter()
        .filter(|it| !it.provider.is_empty() && !it.model.is_empty())
        .collect();
    let active_idx = list.iter().position(|it| it.active == Some(true));
    ModelPickerState {
        items: list,
        query: String::new(),
        selected: active_idx.unwrap_or(0),
    }
}

pub fn mark_active_model(
    items: &[ModelPickerItem],
    provider: &str,
    model: &str,
) -> Vec<ModelPickerItem> {
    let p = provider.to_ascii_lowercase();
    items
        .iter()
        .map(|it| {
            let mut next = it.clone();
            let is_match = it.provider.to_ascii_lowercase() == p && it.model == model;
            if is_match {
                next.active = Some(true);
            } else if it.active == Some(true) {
                next.active = None;
            }
            next
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn catalog_builds() {
        let pr = json!({
            "active": {"provider": "openai", "model": "gpt-4o"},
            "providers": [
                {"name": "openai", "configured": true, "active": true, "models": ["gpt-4o", "gpt-4o-mini"], "defaultModel": "gpt-4o"},
                {"name": "other", "configured": false, "models": ["x"]}
            ]
        });
        let items = build_model_catalog(BuildModelCatalogOptions {
            providers_res: Some(&pr),
            ..Default::default()
        });
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].model, "gpt-4o");
        assert_eq!(items[0].active, Some(true));
        assert_eq!(items[1].model, "gpt-4o-mini");
    }

    #[test]
    fn picker_filtering() {
        let items = vec![
            ModelPickerItem { provider: "openai".into(), label: None, model: "gpt-4o".into(), active: Some(true), source: None },
            ModelPickerItem { provider: "anthropic".into(), label: None, model: "claude".into(), active: None, source: None },
        ];
        let picker = ModelPickerState { items, query: "claude".into(), selected: 0 };
        assert_eq!(visible_model_items(Some(&picker)).len(), 1);
        assert_eq!(selected_model_item(Some(&picker)).unwrap().provider, "anthropic");
    }
}
