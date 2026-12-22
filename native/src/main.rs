use std::io::{Read, Write};

use serde_json::{json, Value};

use inception_rs::mapview::{map_row_text, render_family_tree, MapOptions};
use inception_rs::markdown::markdown_lines;
use inception_rs::menu::{render_menu, MenuItem, MenuSpec};
use inception_rs::render::render_frame;
use inception_rs::tui::{
    apply_event_raw, create_client_state, frame_tick_plan, open_theme_picker_state, parse_keys,
    sync_command_palette, Key, FrameWriteKind, FrameWriteState,
};
use inception_rs::types::{
    AgentDef, BannerState, ClientState, LinkState, PendingStream, SessionSnapshot,
};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(|s| s.as_str()) == Some("__parity_dump")
        || std::env::var("INCEPTION_PARITY_DUMP").ok().as_deref() == Some("1")
    {
        std::process::exit(parity_main());
    }
    let code = inception_rs::cli::main_with_args(args);
    std::process::exit(code);
}

fn key_to_json(k: &Key) -> Value {
    match k {
        Key::Text(t) => json!({"type": "text", "text": t}),
        Key::Paste(t) => json!({"type": "paste", "text": t}),
        Key::Enter => json!({"type": "enter"}),
        Key::Newline => json!({"type": "newline"}),
        Key::Backspace => json!({"type": "backspace"}),
        Key::Tab { shift } => json!({"type": "tab", "shift": shift}),
        Key::Up => json!({"type": "up"}),
        Key::Down => json!({"type": "down"}),
        Key::PgUp => json!({"type": "pgup"}),
        Key::PgDn => json!({"type": "pgdn"}),
        Key::Left => json!({"type": "left"}),
        Key::Right => json!({"type": "right"}),
        Key::Home => json!({"type": "home"}),
        Key::End => json!({"type": "end"}),
        Key::Delete => json!({"type": "delete"}),
        Key::Esc => json!({"type": "esc"}),
        Key::Ctrl(c) => json!({"type": "ctrl", "key": c}),
    }
}

fn apply_patch(state: &mut ClientState, p: &Value) {
    if let Some(v) = p.get("input").and_then(|v| v.as_str()) {
        state.input = v.to_string();
    }
    if let Some(v) = p.get("inputCursor").and_then(|v| v.as_u64()) {
        state.input_cursor = Some(v as usize);
    }
    if let Some(v) = p.get("theme").and_then(|v| v.as_str()) {
        state.theme = Some(v.to_string());
    }
    if let Some(v) = p.get("collapsed").and_then(|v| v.as_bool()) {
        state.collapsed = v;
    }
    if let Some(v) = p.get("mapFullscreen").and_then(|v| v.as_bool()) {
        state.map_fullscreen = v;
    }
    if let Some(v) = p.get("mapHidden").and_then(|v| v.as_bool()) {
        state.map_hidden = v;
    }
    if let Some(v) = p.get("mapFocused").and_then(|v| v.as_bool()) {
        state.map_focused = v;
    }
    if let Some(v) = p.get("mapZoom").and_then(|v| v.as_f64()) {
        state.map_zoom = v;
    }
    if let Some(v) = p.get("mapPanX").and_then(|v| v.as_f64()) {
        state.map_pan_x = v;
    }
    if let Some(v) = p.get("mapPanY").and_then(|v| v.as_f64()) {
        state.map_pan_y = v;
    }
    if let Some(v) = p.get("scrollOffset").and_then(|v| v.as_u64()) {
        state.scroll_offset = v as usize;
    }
    if let Some(v) = p.get("selectedAgentId").and_then(|v| v.as_str()) {
        state.selected_agent_id = v.to_string();
    }
    if let Some(v) = p.get("tick").and_then(|v| v.as_i64()) {
        state.tick = v;
    }
    if let Some(v) = p.get("connected").and_then(|v| v.as_bool()) {
        state.connected = v;
    }
    if let Some(v) = p.get("dictating").and_then(|v| v.as_bool()) {
        state.dictating = v;
    }
    if let Some(v) = p.get("toolCursor") {
        if v.is_null() {
            state.tool_cursor = None;
        } else if let Some(s) = v.as_str() {
            state.tool_cursor = Some(s.to_string());
        }
    }
    if let Some(arr) = p.get("expandedTools").and_then(|v| v.as_array()) {
        state.expanded_tools.clear();
        for item in arr {
            if let Some(s) = item.as_str() {
                state.expanded_tools.insert(s.to_string());
            }
        }
    }
    if let Some(arr) = p.get("attachments").and_then(|v| v.as_array()) {
        state.attachments = arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
    }
    if let Some(v) = p.get("banner") {
        if v.is_object() {
            state.banner = Some(BannerState {
                level: v.get("level").and_then(|x| x.as_str()).unwrap_or("info").to_string(),
                text: v.get("text").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                ts: v.get("ts").and_then(|x| x.as_i64()).unwrap_or(0),
            });
        } else if v.is_null() {
            state.banner = None;
        }
    }
    if let Some(v) = p.get("themePicker").and_then(|v| v.as_str()) {
        state.theme_picker = Some(open_theme_picker_state(Some(v)));
    }
    if let Some(v) = p.get("modelPicker") {
        if v.is_object() {
            if let Ok(picker) =
                serde_json::from_value::<inception_rs::types::ModelPickerState>(v.clone())
            {
                state.model_picker = Some(picker);
            }
        }
    }
    if let Some(v) = p.get("sessionPicker") {
        if v.is_object() {
            if let Ok(picker) =
                serde_json::from_value::<inception_rs::types::SessionPickerState>(v.clone())
            {
                state.session_picker = Some(picker);
            }
        }
    }
    if let Some(obj) = p.get("pending").and_then(|v| v.as_object()) {
        state.pending.clear();
        for (k, v) in obj {
            state.pending.insert(
                k.clone(),
                PendingStream {
                    content: v.get("content").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    reasoning: v.get("reasoning").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                },
            );
        }
    }
}

fn parity_main() -> i32 {
    let mut input = String::new();
    let _ = std::io::stdin().read_to_string(&mut input);
    let req: Value = serde_json::from_str(&input).unwrap_or(Value::Null);
    let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
    let cases = req
        .get("cases")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let results: Vec<Value> = match op {
        "render" => cases
            .iter()
            .map(|c| {
                let snapshot: SessionSnapshot =
                    serde_json::from_value(c.get("snapshot").cloned().unwrap_or(Value::Null))
                        .unwrap_or_else(|_| serde_json::from_value(json!({
                            "session": {"id":"s","title":"t","cwd":"/tmp","createdAt":0,"updatedAt":0,"rootAgentId":"a1"},
                            "agents": [], "logs": {}, "wire": [], "maxAgents": 20, "slots": {"running":0,"max":20,"queued":0,"totalAgents":0,"sessions":1}
                        })).unwrap());
                let mut state = create_client_state(&snapshot);
                if let Some(p) = c.get("patch") {
                    apply_patch(&mut state, p);
                }
                if c.get("syncPalette").and_then(|v| v.as_bool()).unwrap_or(false) {
                    sync_command_palette(&mut state);
                }
                let w = c.get("width").and_then(|v| v.as_i64()).unwrap_or(80);
                let h = c.get("height").and_then(|v| v.as_i64()).unwrap_or(24);
                Value::String(render_frame(&state, w, h))
            })
            .collect(),
        "markdown" => cases
            .iter()
            .map(|c| {
                let text = c.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let w = c.get("width").and_then(|v| v.as_i64()).unwrap_or(80);
                let rows = markdown_lines(text, w);
                Value::Array(
                    rows.into_iter()
                        .map(|row| {
                            Value::Array(
                                row.into_iter()
                                    .map(|seg| json!({"text": seg.text, "codes": seg.codes}))
                                    .collect(),
                            )
                        })
                        .collect(),
                )
            })
            .collect(),
        "menu" => cases
            .iter()
            .map(|c| {
                let s = c.get("spec").cloned().unwrap_or_else(|| json!({}));
                let items: Vec<MenuItem> = s
                    .get("items")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .map(|it| MenuItem {
                        label: it.get("label").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                        hint: it.get("hint").and_then(|v| v.as_str()).map(|x| x.to_string()),
                        group: it.get("group").and_then(|v| v.as_str()).map(|x| x.to_string()),
                        active: it.get("active").and_then(|v| v.as_bool()),
                        label_accent: it.get("labelAccent").and_then(|v| v.as_str()).map(|x| x.to_string()),
                        id: it.get("id").and_then(|v| v.as_str()).map(|x| x.to_string()),
                    })
                    .collect();
                let spec = MenuSpec {
                    title: s.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    items,
                    selected: s.get("selected").and_then(|v| v.as_i64()).unwrap_or(0),
                    query: s.get("query").and_then(|v| v.as_str()).map(|x| x.to_string()),
                    hint: s.get("hint").and_then(|v| v.as_str()).map(|x| x.to_string()),
                    empty_text: s.get("emptyText").and_then(|v| v.as_str()).map(|x| x.to_string()),
                    searchable: s.get("searchable").and_then(|v| v.as_bool()),
                    roles: None,
                };
                let w = c.get("width").and_then(|v| v.as_i64()).unwrap_or(60);
                let rows = c.get("rows").and_then(|v| v.as_i64()).unwrap_or(20);
                json!(render_menu(&spec, w, rows))
            })
            .collect(),
        "map" => cases
            .iter()
            .map(|c| {
                let agents: Vec<AgentDef> = serde_json::from_value(
                    c.get("agents").cloned().unwrap_or_else(|| json!([])),
                )
                .unwrap_or_default();
                let links: Vec<LinkState> = serde_json::from_value(
                    c.get("links").cloned().unwrap_or_else(|| json!([])),
                )
                .unwrap_or_default();
                let opts = MapOptions {
                    width: c.get("width").and_then(|v| v.as_i64()).unwrap_or(40),
                    height: c.get("height").and_then(|v| v.as_i64()).unwrap_or(20),
                    tick: c.get("tick").and_then(|v| v.as_i64()).unwrap_or(0),
                    selected_agent_id: c
                        .get("selectedAgentId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    root_agent_id: c
                        .get("rootAgentId")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    show_task: c.get("showTask").and_then(|v| v.as_bool()).unwrap_or(false),
                    include_all: c.get("includeAll").and_then(|v| v.as_bool()).unwrap_or(false),
                    links,
                    agents,
                    zoom: c.get("zoom").and_then(|v| v.as_f64()),
                    pan_x: c.get("panX").and_then(|v| v.as_f64()),
                    pan_y: c.get("panY").and_then(|v| v.as_f64()),
                };
                let rows = render_family_tree(&opts);
                Value::Array(
                    rows.iter()
                        .map(|r| {
                            json!({
                                "text": map_row_text(r),
                                "agentId": r.agent_id,
                                "selected": r.selected,
                                "talking": r.talking,
                            })
                        })
                        .collect(),
                )
            })
            .collect(),
        "keys" => cases
            .iter()
            .map(|c| {
                let input = c.get("input").and_then(|v| v.as_str()).unwrap_or("");
                Value::Array(parse_keys(input).iter().map(key_to_json).collect())
            })
            .collect(),
        "tick" => cases
            .iter()
            .map(|c| {
                let last = c.get("last").and_then(|v| {
                    if v.is_null() {
                        None
                    } else {
                        Some(FrameWriteState {
                            body: v.get("body").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                            overlay: v.get("overlay").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                            width: v.get("width").and_then(|x| x.as_i64()).unwrap_or(0),
                            height: v.get("height").and_then(|x| x.as_i64()).unwrap_or(0),
                        })
                    }
                });
                let plan = frame_tick_plan(
                    last.as_ref(),
                    c.get("body").and_then(|v| v.as_str()).unwrap_or(""),
                    c.get("width").and_then(|v| v.as_i64()).unwrap_or(0),
                    c.get("height").and_then(|v| v.as_i64()).unwrap_or(0),
                    c.get("clearFirst").and_then(|v| v.as_bool()).unwrap_or(false),
                    c.get("now").and_then(|v| v.as_i64()).unwrap_or(0),
                    c.get("lastOverlayAt").and_then(|v| v.as_i64()).unwrap_or(0),
                    c.get("overlayMinRefreshMs").and_then(|v| v.as_i64()).unwrap_or(250),
                );
                json!({
                    "reencodeOverlay": plan.reencode_overlay,
                    "write": match plan.write {
                        FrameWriteKind::None => "none",
                        FrameWriteKind::Overlay => "overlay",
                        FrameWriteKind::Full => "full",
                    },
                })
            })
            .collect(),
        "events" => cases
            .iter()
            .map(|c| {
                let snapshot: SessionSnapshot =
                    serde_json::from_value(c.get("snapshot").cloned().unwrap_or(Value::Null))
                        .unwrap_or_else(|_| serde_json::from_value(json!({
                            "session": {"id":"s","title":"t","cwd":"/tmp","createdAt":0,"updatedAt":0,"rootAgentId":"a1"},
                            "agents": [], "logs": {}, "wire": [], "maxAgents": 20, "slots": {"running":0,"max":20,"queued":0,"totalAgents":0,"sessions":1}
                        })).unwrap());
                let mut state = create_client_state(&snapshot);
                let now = c.get("now").and_then(|v| v.as_i64()).unwrap_or(0);
                let mut changed: Vec<bool> = Vec::new();
                if let Some(evs) = c.get("events").and_then(|v| v.as_array()) {
                    for ev in evs {
                        let event = ev.get("event").and_then(|v| v.as_str()).unwrap_or("");
                        let sid = ev.get("sessionId").and_then(|v| v.as_str()).map(|s| s.to_string());
                        let data = ev.get("data").cloned().unwrap_or_else(|| json!({}));
                        changed.push(apply_event_raw(&mut state, event, sid.as_deref(), &data, now));
                    }
                }
                let w = c.get("width").and_then(|v| v.as_i64()).unwrap_or(80);
                let h = c.get("height").and_then(|v| v.as_i64()).unwrap_or(24);
                json!({"changed": changed, "frame": render_frame(&state, w, h)})
            })
            .collect(),
        _ => Vec::new(),
    };
    let out = serde_json::to_string(&results).unwrap_or_else(|_| "[]".to_string());
    let mut stdout = std::io::stdout();
    let _ = stdout.write_all(out.as_bytes());
    let _ = stdout.flush();
    0
}
