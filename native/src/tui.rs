//! Interactive terminal UI for INCEPTION (mirrors src/tui.ts at v0.1.20).

use std::collections::{HashMap, HashSet};
use std::io::{IsTerminal, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use once_cell::sync::Lazy;
use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Value};

use crate::commands::{
    build_palette, complete_palette_selection, is_exact_selected_command, move_palette_selection,
    SLASH_COMMANDS,
};
use crate::config::{
    config_graphics_mode, load_config, read_graphics_config, save_config, GraphicsSetting,
};
use crate::dictation::{
    cancel_dictation, complete_dictation, prepare_dictation, run_prepared, DictationOutcome,
    PreparedDictation, StartDictationOptions, DICTATION_BANNER,
};
use crate::format::{ansi, one_line, pad_ansi, strip_ansi, Align};
use crate::graphics::{
    detect_graphics, graphics_enabled, CellSize, GraphicsMode, GraphicsProtocol,
    DEFAULT_CELL_HEIGHT_PX, DEFAULT_CELL_WIDTH_PX,
};
use crate::keepawake::{acquire_keep_awake, release_keep_awake};
use crate::modelpick::{
    append_model_picker_query, backspace_model_picker_query, build_model_catalog,
    mark_active_model, move_model_picker, open_model_picker_state, selected_model_item,
    set_model_picker_query, BuildModelCatalogOptions,
};
use crate::paste::{
    expand_pasted_texts, format_pasted_text_token, pasted_text_line_count,
    remove_nth_pasted_image_token, sanitize_pasted_block, should_compress_pasted_text,
    strip_pasted_image_tokens, PASTED_IMAGE_TOKEN,
};
use crate::protocol::{RpcClient, RpcEvent};
use crate::render::{clean_input, render_frame};
use crate::theme::{
    get_theme, is_valid_theme_id, resolve_theme_id, theme_ids,
};
use crate::tree::{render_tree_rows, TreeRenderOptions};
use crate::types::{
    ActiveModelInfo, AgentSnapshot, BannerState, ClientState, LinkState, LogEntry, LogType,
    MessageKind, ModelPickerItem, ModelPickerState, PastedTextEntry, RuntimeEvent, SessionDef,
    SessionPickerItem, SessionPickerState, SessionSnapshot, SessionTab, SlotsInfo, ThemePickerItem,
    ThemePickerState, WireMessage,
};
use crate::update::{compare_semver, parse_semver};
use crate::version::VERSION;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

pub const READING_CLIPBOARD_BANNER: &str = "reading the clipboard…";
pub const LINK_TTL_MS: i64 = 12_000;
pub const BANNER_TTL_MS: i64 = 12_000;
pub const TICK_MS: u64 = 100;
pub const OVERLAY_MIN_REFRESH_MS: i64 = 250;
const ESC_FLUSH_MS: u64 = 35;
pub const ESC_INTERRUPT_WINDOW_MS: i64 = 600;
const MAX_WIRE: usize = 500;
const MAX_LOGS_PER_AGENT: usize = 1000;
const MAX_SCROLL: i64 = 50_000;
const WHEEL_STEP_LINES: i64 = 3;

pub const HELP_TEXT: &str = "Type / for commands (↑/↓ select · Tab complete · Enter run) · /image /maxagents /model /models /providers /cleanup /cancel /theme /sessions /select /help /quit /paste /compact /new /version /recall /dictate · Tab: focus pane · ↑/↓: select agent on map or scroll chat · Shift-Tab: previous agent · Ctrl+B: show/hide map · Ctrl+A: full-screen map · Ctrl+T: collapse thinking/tool calls · Ctrl+E: inspect tool group (↑/↓ choose, Ctrl+E toggle, Esc done) · Ctrl+U: clear input + images · Ctrl+V: paste image · Ctrl+C: detach · Esc Esc: interrupt · Ctrl+N: next session tab · Left / Right / Home / End: move caret · Del: delete at caret · Ctrl+G: dictate";

pub const KBD_PROTOCOL_ENABLE: &str = "\x1b[>1u";
pub const KBD_PROTOCOL_DISABLE: &str = "\x1b[<u";
pub const MODIFY_OTHER_KEYS_ENABLE: &str = "\x1b[>4;2m";
pub const MODIFY_OTHER_KEYS_DISABLE: &str = "\x1b[>4;0m";
pub const TUI_INIT_SEQUENCE: &str = "\x1b[>1u\x1b[>4;2m";
pub const TUI_RESTORE_KEYBOARD_SEQUENCE: &str = "\x1b[>4;0m\x1b[<u";

const PASTE_START: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";

const BOUND_CTRL_LETTERS: [&str; 10] = ["c", "u", "l", "t", "a", "v", "n", "g", "b", "e"];

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Key parsing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Key {
    Text(String),
    Paste(String),
    Enter,
    Newline,
    Backspace,
    Tab { shift: bool },
    Up,
    Down,
    PgUp,
    PgDn,
    Left,
    Right,
    Home,
    End,
    Delete,
    Esc,
    Ctrl(&'static str),
}

fn is_digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn parse_u64(s: &str) -> Option<u64> {
    if !is_digits(s) {
        return None;
    }
    s.parse::<u64>().ok()
}

fn bound_ctrl_letter(code: u32) -> Option<&'static str> {
    if (97..=122).contains(&code) {
        let ch = char::from_u32(code)?;
        let s: String = ch.to_string();
        if BOUND_CTRL_LETTERS.contains(&s.as_str()) {
            return Some(match code {
                99 => "c",
                117 => "u",
                108 => "l",
                116 => "t",
                97 => "a",
                118 => "v",
                110 => "n",
                103 => "g",
                98 => "b",
                101 => "e",
                _ => return None,
            });
        }
    }
    None
}

pub fn map_protocol_key(seq: &str) -> Option<Key> {
    if !seq.starts_with("\x1b[") || seq.chars().count() < 4 {
        return None;
    }
    let chars: Vec<char> = seq.chars().collect();
    let final_ch = *chars.last()?;
    if final_ch != 'u' && final_ch != '~' {
        return None;
    }
    let body: String = chars[2..chars.len() - 1].iter().collect();
    if !body.chars().all(|c| c.is_ascii_digit() || c == ':' || c == ';') {
        return None;
    }

    let mut code: i64 = -1;
    let mut mod_param: i64 = 1;

    if final_ch == 'u' {
        let fields: Vec<&str> = body.split(';').collect();
        if fields.len() > 3 {
            return None;
        }
        let key_field = fields.first().copied().unwrap_or("");
        let first = key_field.split(':').next().unwrap_or("");
        let c = parse_u64(first)? as i64;
        code = c;
        let mod_field = fields.get(1).copied().unwrap_or("");
        let mod_first = mod_field.split(':').next().unwrap_or("");
        if !mod_first.is_empty() {
            mod_param = parse_u64(mod_first)? as i64;
        }
    } else {
        let fields: Vec<&str> = body.split(';').collect();
        if fields.len() != 3 || fields[0] != "27" {
            return None;
        }
        if !is_digits(fields[1]) || !is_digits(fields[2]) {
            return None;
        }
        mod_param = parse_u64(fields[1])? as i64;
        code = parse_u64(fields[2])? as i64;
    }
    if code < 0 {
        return None;
    }

    let bits = (if mod_param > 0 { mod_param } else { 1 }) - 1;
    let shift = (bits & 1) != 0;
    let alt = (bits & 2) != 0;
    let ctrl = (bits & 4) != 0;
    if (bits & !7) != 0 {
        return None;
    }
    if alt {
        return None;
    }

    if code == 13 {
        if ctrl {
            return None;
        }
        return Some(if shift { Key::Newline } else { Key::Enter });
    }
    if code == 27 {
        return if ctrl { None } else { Some(Key::Esc) };
    }
    if code == 9 {
        if ctrl {
            return Some(Key::Ctrl("g"));
        }
        return Some(Key::Tab { shift });
    }
    if code == 127 || code == 8 {
        return Some(Key::Backspace);
    }
    if code == 32 {
        return Some(Key::Text(" ".to_string()));
    }

    if ctrl {
        let lower = if (65..=90).contains(&code) { code + 32 } else { code };
        if lower == 105 {
            return Some(Key::Tab { shift: false });
        }
        if lower == 109 || lower == 106 {
            return Some(Key::Enter);
        }
        if lower == 104 {
            return Some(Key::Backspace);
        }
        if (97..=122).contains(&lower) {
            if let Some(k) = bound_ctrl_letter(lower as u32) {
                return Some(Key::Ctrl(k));
            }
        }
        return None;
    }

    if shift && (33..=126).contains(&code) {
        let ch = char::from_u32(code as u32)?;
        let text = if ch.is_ascii_lowercase() {
            ch.to_ascii_uppercase().to_string()
        } else {
            ch.to_string()
        };
        return Some(Key::Text(text));
    }
    None
}

pub fn map_csi(seq: &str) -> Option<Key> {
    match seq {
        "\x1b[A" | "\x1bOA" => Some(Key::Up),
        "\x1b[B" | "\x1bOB" => Some(Key::Down),
        "\x1b[Z" => Some(Key::Tab { shift: true }),
        "\x1b[5~" => Some(Key::PgUp),
        "\x1b[6~" => Some(Key::PgDn),
        "\x1b[D" | "\x1bOD" => Some(Key::Left),
        "\x1b[C" | "\x1bOC" => Some(Key::Right),
        "\x1b[H" | "\x1bOH" | "\x1b[1~" => Some(Key::Home),
        "\x1b[F" | "\x1bOF" | "\x1b[4~" => Some(Key::End),
        "\x1b[3~" => Some(Key::Delete),
        _ => {
            if crate::dictation::is_dictation_csi_alias(seq) {
                return Some(Key::Ctrl("g"));
            }
            map_protocol_key(seq)
        }
    }
}

pub struct KeyParser {
    pending: String,
    in_paste: bool,
}

impl Default for KeyParser {
    fn default() -> Self {
        Self::new()
    }
}

impl KeyParser {
    pub fn new() -> Self {
        KeyParser {
            pending: String::new(),
            in_paste: false,
        }
    }

    pub fn feed(&mut self, chunk: &str) -> Vec<Key> {
        if chunk.is_empty() {
            return Vec::new();
        }
        self.pending.push_str(chunk);
        self.drain()
    }

    pub fn has_pending_escape(&self) -> bool {
        !self.in_paste && self.pending == "\x1b"
    }

    pub fn pending_length(&self) -> usize {
        self.pending.chars().count()
    }

    pub fn flush(&mut self) -> Vec<Key> {
        if !self.in_paste && self.pending == "\x1b" {
            self.pending.clear();
            return vec![Key::Esc];
        }
        Vec::new()
    }

    pub fn reset(&mut self) {
        self.pending.clear();
        self.in_paste = false;
    }

    fn drain(&mut self) -> Vec<Key> {
        let mut keys: Vec<Key> = Vec::new();
        while !self.pending.is_empty() {
            if self.in_paste {
                let idx = match self.pending.find(PASTE_END) {
                    Some(i) => i,
                    None => break,
                };
                let text = self.pending[..idx].to_string();
                self.pending = self.pending[idx + PASTE_END.len()..].to_string();
                self.in_paste = false;
                if !text.is_empty() {
                    keys.push(Key::Paste(text));
                }
                continue;
            }

            let chars: Vec<char> = self.pending.chars().collect();
            let first = chars[0];
            if first == '\x1b' {
                if self.pending.starts_with(PASTE_START) {
                    self.pending = self.pending[PASTE_START.len()..].to_string();
                    self.in_paste = true;
                    continue;
                }
                if self.pending.len() < PASTE_START.len() && PASTE_START.starts_with(self.pending.as_str()) {
                    break;
                }
                if chars.len() >= 2 && chars[1] == '[' {
                    let mut i = 2usize;
                    let mut final_idx: Option<usize> = None;
                    while i < chars.len() {
                        let code = chars[i] as u32;
                        if (0x40..=0x7e).contains(&code) {
                            final_idx = Some(i);
                            break;
                        }
                        if code < 0x20 || code > 0x3f {
                            break;
                        }
                        i += 1;
                    }
                    match final_idx {
                        None => {
                            if i >= chars.len() {
                                break;
                            }
                            self.pending = chars[2..].iter().collect();
                            continue;
                        }
                        Some(fi) => {
                            let seq: String = chars[0..=fi].iter().collect();
                            self.pending = chars[fi + 1..].iter().collect();
                            if let Some(k) = map_csi(&seq) {
                                keys.push(k);
                            }
                            continue;
                        }
                    }
                }
                if chars.len() >= 2 && chars[1] == 'O' {
                    if chars.len() < 3 {
                        break;
                    }
                    let seq: String = chars[0..3].iter().collect();
                    self.pending = chars[3..].iter().collect();
                    if let Some(k) = map_csi(&seq) {
                        keys.push(k);
                    }
                    continue;
                }
                if chars.len() == 1 {
                    break;
                }
                self.pending = chars[2..].iter().collect();
                continue;
            }

            let ch = first;
            self.pending = chars[1..].iter().collect();
            let cp = ch as u32;
            if cp == 0x0d || cp == 0x0a {
                keys.push(Key::Enter);
            } else if cp == 0x7f || cp == 0x08 {
                keys.push(Key::Backspace);
            } else if cp == 0x09 {
                keys.push(Key::Tab { shift: false });
            } else if cp == 0x02 || cp == 0x05 {
                keys.push(Key::Ctrl(if cp == 2 { "b" } else { "e" }));
            } else if cp == 0x03 {
                keys.push(Key::Ctrl("c"));
            } else if cp == 0x15 {
                keys.push(Key::Ctrl("u"));
            } else if cp == 0x0c {
                keys.push(Key::Ctrl("l"));
            } else if cp == 0x14 {
                keys.push(Key::Ctrl("t"));
            } else if cp == 0x01 {
                keys.push(Key::Ctrl("a"));
            } else if cp == 0x0e {
                keys.push(Key::Ctrl("n"));
            } else if cp == 0x07 {
                keys.push(Key::Ctrl("g"));
            } else if cp == 0x16 {
                keys.push(Key::Ctrl("v"));
            } else if cp < 0x20 {
                // Other control characters: ignore.
            } else {
                keys.push(Key::Text(ch.to_string()));
            }
        }
        keys
    }
}

pub fn parse_keys(input: &str) -> Vec<Key> {
    let mut parser = KeyParser::new();
    let mut keys = parser.feed(input);
    keys.extend(parser.flush());
    keys
}

// ---------------------------------------------------------------------------
// Double-Esc interrupt
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, Default)]
pub struct EscInterruptState {
    pub last_esc_at: Option<i64>,
}

pub fn esc_interrupt_step(
    prev: Option<EscInterruptState>,
    now: i64,
    window_ms: i64,
) -> (bool, Option<i64>) {
    let last = prev.and_then(|p| p.last_esc_at);
    if let Some(last) = last {
        if now - last >= 0 && now - last <= window_ms {
            return (true, None);
        }
    }
    (false, Some(now))
}

// ---------------------------------------------------------------------------
// Dispatch context
// ---------------------------------------------------------------------------

pub type NowFn<'a> = Box<dyn Fn() -> i64 + 'a>;

pub struct DispatchContext<'a> {
    pub state: &'a mut ClientState,
    pub client: Arc<RpcClient>,
    pub session_id: String,
    pub exit_requested: bool,
    pub request_dictate: bool,
    pub now: Option<NowFn<'a>>,
    /// Callback invoked to schedule a redraw after async-style local actions.
    pub request_redraw: Option<Box<dyn Fn() + 'a>>,
}

impl<'a> DispatchContext<'a> {
    pub fn new(state: &'a mut ClientState, client: Arc<RpcClient>, session_id: String) -> Self {
        DispatchContext {
            state,
            client,
            session_id,
            exit_requested: false,
            request_dictate: false,
            now: None,
            request_redraw: None,
        }
    }

    pub fn now(&self) -> i64 {
        match &self.now {
            Some(f) => f(),
            None => now_ms(),
        }
    }
}

fn error_message(err: &str) -> String {
    err.to_string()
}

fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_num_to_string(n: f64) -> String {
    if n.is_nan() {
        return "NaN".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity".to_string() } else { "-Infinity".to_string() };
    }
    if n == 0.0 {
        return "0".to_string();
    }
    if n.fract() == 0.0 && n.abs() < 9.007199254740992e15 {
        return format!("{}", n as i64);
    }
    let s = format!("{}", n);
    s
}

fn value_to_js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => js_num_to_string(n.as_f64().unwrap_or(0.0)),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    }
}

fn val_truthy_opt(v: Option<&Value>) -> bool {
    v.map(js_truthy).unwrap_or(false)
}

fn nonempty_trim(v: Option<&Value>) -> String {
    v.and_then(|x| x.as_str()).map(|s| s.trim().to_string()).unwrap_or_default()
}

fn js_string_or(v: Option<&Value>, fallback: &str) -> String {
    match v {
        None | Some(Value::Null) => fallback.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => value_to_js_string(other),
    }
}

fn rpc_failed(res: &Value) -> bool {
    res.is_object() && (res.get("ok") == Some(&Value::Bool(false)) || val_truthy_opt(res.get("error")))
}

fn rpc_error_text(res: &Value, fallback: &str) -> String {
    match res.get("error") {
        None | Some(Value::Null) => fallback.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => value_to_js_string(other),
    }
}

fn set_banner(state: &mut ClientState, level: &str, text: impl Into<String>, ts: i64) {
    state.banner = Some(BannerState {
        level: level.to_string(),
        text: text.into(),
        ts,
    });
}

pub fn interrupt_to_run(ctx: &mut DispatchContext) -> bool {
    let now = ctx.now();
    match ctx.client.call("agent.cancel", Some(json!({"sessionId": ctx.session_id})), None) {
        Ok(res) => {
            if rpc_failed(&res) {
                let err = rpc_error_text(&res, "failed");
                set_banner(ctx.state, "error", format!("interrupt: {}", err), now);
                return false;
            }
            let cancelled = res
                .get("cancelled")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .map(|x| value_to_js_string(x))
                        .collect::<Vec<_>>()
                        .join(", ")
                })
                .unwrap_or_default();
            let text = if !cancelled.is_empty() {
                format!("interrupted TO (cancelled: {})", cancelled)
            } else {
                "interrupted TO's current run".to_string()
            };
            set_banner(ctx.state, "info", text, now);
            true
        }
        Err(err) => {
            set_banner(ctx.state, "error", format!("interrupt: {}", error_message(&err)), now);
            false
        }
    }
}

// ---------------------------------------------------------------------------
// Session tabs and the /sessions picker
// ---------------------------------------------------------------------------

pub fn session_tab_strip_visible(state: &ClientState) -> bool {
    state.tabs.len() >= 2
}

pub fn with_session_tabs(state: &mut ClientState, tabs: Vec<SessionTab>) -> Vec<SessionTab> {
    let list: Vec<SessionTab> = tabs
        .into_iter()
        .filter_map(|t| {
            if t.id.is_empty() {
                return None;
            }
            let title = t.title.trim().to_string();
            let title = if title.is_empty() { t.id.clone() } else { title };
            Some(SessionTab { id: t.id, title })
        })
        .collect();
    state.tabs = list.clone();
    list
}

pub fn active_session_tab_id(state: &ClientState) -> String {
    state.session.id.clone()
}

pub fn move_session_picker(picker: &SessionPickerState, delta: i64) -> SessionPickerState {
    let items = picker.items.clone();
    let n = items.len() as i64;
    if n == 0 {
        return SessionPickerState { items, selected: 0 };
    }
    let cur = (picker.selected as i64).clamp(0, n - 1);
    let selected = (((cur + delta) % n) + n) % n;
    SessionPickerState {
        items,
        selected: selected as usize,
    }
}

pub fn open_session_picker(state: &mut ClientState, list: &[Value], current_id: &str) -> SessionPickerState {
    let mut items: Vec<SessionPickerItem> = Vec::new();
    for raw in list {
        let sess = raw.get("session").unwrap_or(raw);
        let id = {
            let v = sess.get("id").unwrap_or_else(|| raw.get("id").unwrap_or(&Value::Null));
            match v {
                Value::Null => String::new(),
                other => value_to_js_string(other),
            }
        };
        let title = {
            let v = sess.get("title").unwrap_or_else(|| raw.get("title").unwrap_or(&Value::Null));
            match v {
                Value::Null => String::new(),
                other => value_to_js_string(other).trim().to_string(),
            }
        };
        if id.is_empty() {
            continue;
        }
        let title = if title.is_empty() { id.clone() } else { title };
        items.push(SessionPickerItem { id, title, label: None });
    }
    let cur = items.iter().position(|it| it.id == current_id);
    let picker = SessionPickerState {
        items,
        selected: cur.unwrap_or(0),
    };
    state.session_picker = Some(picker.clone());
    picker
}

pub fn next_session_tab(state: &ClientState, dir: i64) -> String {
    let tabs = &state.tabs;
    if tabs.len() < 2 {
        return String::new();
    }
    let live_id = state.session.id.clone();
    let cur = tabs.iter().position(|t| t.id == live_id).map(|i| i as i64);
    let idx = match cur {
        Some(i) => i,
        None => {
            if dir > 0 {
                -1
            } else {
                0
            }
        }
    };
    let n = tabs.len() as i64;
    let next = (((idx + dir) % n) + n) % n;
    let id = tabs.get(next as usize).map(|t| t.id.clone()).unwrap_or_default();
    if !id.is_empty() && id != live_id {
        id
    } else {
        String::new()
    }
}

pub fn session_picker_enter(picker: Option<&SessionPickerState>) -> String {
    let picker = match picker {
        Some(p) => p,
        None => return String::new(),
    };
    let items = &picker.items;
    if items.is_empty() {
        return String::new();
    }
    let idx = picker.selected.min(items.len() - 1);
    items[idx].id.clone()
}

pub fn session_picker_esc(_picker: Option<SessionPickerState>) -> Option<SessionPickerState> {
    None
}

// ---------------------------------------------------------------------------
// /theme picker dialog
// ---------------------------------------------------------------------------

pub fn open_theme_picker_state(current_theme_id: Option<&str>) -> ThemePickerState {
    let active_id = resolve_theme_id(current_theme_id);
    let items: Vec<ThemePickerItem> = theme_ids()
        .into_iter()
        .map(|id| {
            let t = get_theme(Some(id));
            let mut row = ThemePickerItem {
                id: t.id.to_string(),
                name: t.name.to_string(),
                description: t.description.to_string(),
                active: None,
            };
            if t.id == active_id {
                row.active = Some(true);
            }
            row
        })
        .collect();
    let active_idx = items.iter().position(|it| it.active == Some(true));
    ThemePickerState {
        items,
        query: String::new(),
        selected: active_idx.unwrap_or(0),
    }
}

pub fn visible_theme_items(picker: Option<&ThemePickerState>) -> Vec<ThemePickerItem> {
    let picker = match picker {
        Some(p) => p,
        None => return Vec::new(),
    };
    let text = picker.query.trim().to_lowercase();
    if text.is_empty() {
        return picker.items.clone();
    }
    let terms: Vec<&str> = text.split_whitespace().filter(|s| !s.is_empty()).collect();
    picker
        .items
        .iter()
        .filter(|it| {
            let hay = format!("{} {} {}", it.id, it.name, it.description).to_lowercase();
            terms.iter().all(|t| hay.contains(t))
        })
        .cloned()
        .collect()
}

pub fn clamp_theme_picker_selection(picker: &ThemePickerState) -> usize {
    let n = visible_theme_items(Some(picker)).len();
    if n == 0 {
        return 0;
    }
    picker.selected.min(n - 1)
}

pub fn move_theme_picker(picker: &ThemePickerState, delta: i64) -> ThemePickerState {
    let visible = visible_theme_items(Some(picker));
    let n = visible.len() as i64;
    let items = picker.items.clone();
    let query = picker.query.clone();
    if n == 0 {
        return ThemePickerState {
            items,
            query,
            selected: 0,
        };
    }
    let cur = clamp_theme_picker_selection(picker) as i64;
    let selected = (((cur + delta) % n) + n) % n;
    ThemePickerState {
        items,
        query,
        selected: selected as usize,
    }
}

pub fn set_theme_picker_query(picker: &ThemePickerState, query: &str) -> ThemePickerState {
    let q: String = query.chars().take(120).collect();
    ThemePickerState {
        items: picker.items.clone(),
        query: q,
        selected: 0,
    }
}

pub fn append_theme_picker_query(picker: &ThemePickerState, text: &str) -> ThemePickerState {
    set_theme_picker_query(picker, &format!("{}{}", picker.query, text))
}

pub fn backspace_theme_picker_query(picker: &ThemePickerState) -> ThemePickerState {
    let mut cps: Vec<char> = picker.query.chars().collect();
    cps.pop();
    let q: String = cps.into_iter().collect();
    set_theme_picker_query(picker, &q)
}

pub fn selected_theme_item(picker: Option<&ThemePickerState>) -> Option<ThemePickerItem> {
    let picker = picker?;
    let visible = visible_theme_items(Some(picker));
    if visible.is_empty() {
        return None;
    }
    visible.get(clamp_theme_picker_selection(picker)).cloned()
}

pub fn apply_theme_choice(state: &mut ClientState, id: Option<&str>, now: i64) -> String {
    let theme_id = resolve_theme_id(id).to_string();
    state.theme = Some(theme_id.clone());
    match std::panic::catch_unwind(|| save_config(&json!({ "theme": theme_id }))) {
        Ok(_) => set_banner(state, "info", format!("theme: {}", theme_id), now),
        Err(_) => set_banner(
            state,
            "error",
            format!("theme {} applied but not saved: save failed", theme_id),
            now,
        ),
    }
    theme_id
}

pub fn seed_theme_from_config(state: &mut ClientState) -> String {
    let mut id = resolve_theme_id(None).to_string();
    let cfg = load_config();
    let theme_val = cfg.get("theme").cloned();
    id = resolve_theme_id(theme_val.as_ref().and_then(|v| v.as_str())).to_string();
    state.theme = Some(id.clone());
    id
}

// ---------------------------------------------------------------------------
// Model info + model picker actions
// ---------------------------------------------------------------------------

pub fn apply_model_info(state: &mut ClientState, res: &Value) -> bool {
    if !res.is_object() {
        return false;
    }
    let src = match res.get("active") {
        Some(v) if v.is_object() => v,
        _ => res,
    };
    let provider = nonempty_trim(src.get("provider"));
    let model = nonempty_trim(src.get("model"));
    if provider.is_empty() && model.is_empty() {
        return false;
    }
    let mut next = ActiveModelInfo {
        provider,
        model,
        base_url: None,
        source: None,
    };
    if let Some(b) = src.get("baseUrl").and_then(|v| v.as_str()) {
        if !b.trim().is_empty() {
            next.base_url = Some(b.trim().to_string());
        }
    }
    if let Some(s) = src.get("source").and_then(|v| v.as_str()) {
        if !s.trim().is_empty() {
            next.source = Some(s.trim().to_string());
        }
    }
    if let Some(prev) = &state.model_info {
        if prev.provider == next.provider
            && prev.model == next.model
            && prev.base_url == next.base_url
            && prev.source == next.source
        {
            return false;
        }
    }
    state.model_info = Some(next);
    true
}

pub fn refresh_model_info(ctx: &mut DispatchContext) -> bool {
    match ctx.client.call("model.get", None, Some(800)) {
        Ok(res) => {
            if !apply_model_info(ctx.state, &res) {
                return false;
            }
            if let Some(f) = &ctx.request_redraw {
                f();
            }
            true
        }
        Err(_) => false,
    }
}

pub fn select_model_from_picker(ctx: &mut DispatchContext, item: &ModelPickerItem) -> bool {
    let now = ctx.now();
    let active_provider = ctx
        .state
        .model_info
        .as_ref()
        .map(|m| m.provider.to_lowercase())
        .unwrap_or_default();
    let same_provider =
        !active_provider.is_empty() && active_provider == item.provider.to_lowercase();
    let params = if same_provider {
        json!({"model": item.model})
    } else {
        json!({"model": item.model, "provider": item.provider})
    };
    match ctx.client.call("model.set", Some(params), None) {
        Ok(res) => {
            if rpc_failed(&res) {
                let err = rpc_error_text(&res, "failed");
                set_banner(ctx.state, "error", format!("model: {}", err), now);
                return false;
            }
            let provider = {
                let p = nonempty_trim(res.get("provider"));
                if p.is_empty() {
                    item.provider.trim().to_string()
                } else {
                    p
                }
            };
            let model = {
                let m = nonempty_trim(res.get("model"));
                if m.is_empty() {
                    item.model.trim().to_string()
                } else {
                    m
                }
            };
            let mut info = json!({"provider": provider, "model": model});
            if let Some(b) = res.get("baseUrl").and_then(|v| v.as_str()) {
                info["baseUrl"] = Value::String(b.to_string());
            }
            apply_model_info(ctx.state, &info);
            if let Some(picker) = &ctx.state.model_picker {
                let items = mark_active_model(&picker.items, &provider, &model);
                let mut next = picker.clone();
                next.items = items;
                ctx.state.model_picker = Some(next);
            }
            let suffix = if !provider.is_empty() {
                format!(" · {}", provider)
            } else {
                String::new()
            };
            set_banner(ctx.state, "info", format!("model set to {}{}", model, suffix), now);
            true
        }
        Err(err) => {
            set_banner(ctx.state, "error", format!("model: {}", error_message(&err)), now);
            false
        }
    }
}

pub fn attach_session(ctx: &mut DispatchContext, id: &str) -> bool {
    let now = ctx.now();
    match ctx.client.call("session.attach", Some(json!({"sessionId": id})), None) {
        Ok(res) => {
            let has_snap = res.is_object()
                && (res.get("session").is_some()
                    || res.get("agents").map(|v| v.is_array()).unwrap_or(false));
            if has_snap {
                if let Some(fresh) = build_fresh_state(ctx.state, &res, id) {
                    let (tabs, session_picker, theme, model_info, connected, collapsed, map_fullscreen, map_hidden, map_focused, attachments) = {
                        let old: &ClientState = &*ctx.state;
                        (
                            old.tabs.clone(),
                            old.session_picker.clone(),
                            old.theme.clone(),
                            old.model_info.clone(),
                            old.connected,
                            old.collapsed,
                            old.map_fullscreen,
                            old.map_hidden,
                            old.map_focused,
                            old.attachments.clone(),
                        )
                    };
                    let mut next = fresh;
                    next.tabs = tabs;
                    next.session_picker = session_picker;
                    next.model_picker = None;
                    next.theme_picker = None;
                    next.theme = theme;
                    next.model_info = model_info;
                    next.connected = connected;
                    next.collapsed = collapsed;
                    next.map_fullscreen = map_fullscreen;
                    next.map_hidden = map_hidden;
                    next.map_focused = map_focused;
                    next.attachments = attachments;
                    next.input = String::new();
                    next.input_cursor = None;
                    next.palette = None;
                    next.tool_cursor = None;
                    next.expanded_tools.clear();
                    *ctx.state = next;
                }
            } else {
                ctx.state.session.id = id.to_string();
            }
            ctx.state.tool_cursor = None;
            ctx.state.expanded_tools.clear();
            ctx.session_id = id.to_string();
            set_banner(ctx.state, "info", format!("attached to session {}", id), now);
            true
        }
        Err(err) => {
            set_banner(
                ctx.state,
                "error",
                format!("attach {}: {}", id, error_message(&err)),
                now,
            );
            false
        }
    }
}

fn build_fresh_state(old: &ClientState, snap: &Value, id: &str) -> Option<ClientState> {
    let mut merged_session = serde_json::to_value(&old.session).unwrap_or_else(|_| json!({}));
    if let Some(sess) = snap.get("session") {
        if let (Some(dst), Some(src)) = (merged_session.as_object_mut(), sess.as_object()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
    }
    if let Some(obj) = merged_session.as_object_mut() {
        obj.insert("id".to_string(), Value::String(id.to_string()));
    }
    let agents_val = match snap.get("agents") {
        Some(v) if v.is_array() => v.clone(),
        _ => Value::Array(
            old.agents
                .values()
                .filter_map(|a| serde_json::to_value(a).ok())
                .collect(),
        ),
    };
    let logs_val = match snap.get("logs") {
        Some(v) if v.is_object() => v.clone(),
        _ => serde_json::to_value(&old.logs).unwrap_or_else(|_| json!({})),
    };
    let wire_val = match snap.get("wire") {
        Some(v) if v.is_array() => v.clone(),
        _ => json!([]),
    };
    let max_agents_val = match snap.get("maxAgents") {
        Some(Value::Number(n)) => Value::Number(n.clone()),
        _ => Value::from(old.max_agents),
    };
    let slots_val = match snap.get("slots") {
        Some(v) if v.is_object() => v.clone(),
        _ => serde_json::to_value(&old.slots).unwrap_or_else(|_| json!({})),
    };
    let built = json!({
        "session": merged_session,
        "agents": agents_val,
        "logs": logs_val,
        "wire": wire_val,
        "maxAgents": max_agents_val,
        "slots": slots_val,
    });
    let snapshot: SessionSnapshot = serde_json::from_value(built).ok()?;
    let mut fresh = create_client_state(&snapshot);
    fresh.connected = old.connected;
    Some(fresh)
}

// ---------------------------------------------------------------------------
// Client state helpers
// ---------------------------------------------------------------------------

pub fn link_key(a_id: &str, b_id: &str) -> String {
    if a_id < b_id {
        format!("{}|{}", a_id, b_id)
    } else {
        format!("{}|{}", b_id, a_id)
    }
}

fn preview_of(text: &str, width: i64) -> String {
    one_line(text, width, "…")
}

fn wire_preview(msg: &WireMessage) -> String {
    preview_of(&msg.preview, 80)
}

fn extract_wire_message(data: &Value) -> Option<WireMessage> {
    let msg = data.get("message").unwrap_or(data);
    if !msg.is_object() {
        return None;
    }
    let from_id = msg.get("fromId").and_then(|v| v.as_str())?.to_string();
    let to_id = msg.get("toId").and_then(|v| v.as_str())?.to_string();
    let kind = match msg.get("kind").and_then(|v| v.as_str()) {
        Some("result") => MessageKind::Result,
        Some("escalation") => MessageKind::Escalation,
        Some("system") => MessageKind::System,
        _ => MessageKind::Message,
    };
    let session_ids: Vec<String> = match msg.get("sessionIds") {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        _ => Vec::new(),
    };
    Some(WireMessage {
        id: msg
            .get("id")
            .map(value_to_js_string)
            .unwrap_or_default(),
        ts: msg.get("ts").and_then(|v| v.as_f64()).map(|f| f as i64).unwrap_or(0),
        from_id,
        from_name: msg
            .get("fromName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        from_layer: msg.get("fromLayer").and_then(|v| v.as_f64()).map(|f| f as i64).unwrap_or(0),
        to_id,
        to_name: msg
            .get("toName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        to_layer: msg.get("toLayer").and_then(|v| v.as_f64()).map(|f| f as i64).unwrap_or(0),
        kind,
        preview: msg
            .get("preview")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        session_ids,
    })
}

fn apply_wire_to_links(state: &mut ClientState, msg: &WireMessage) {
    let sender_is_a = msg.from_id < msg.to_id;
    let a_id = if sender_is_a { msg.from_id.clone() } else { msg.to_id.clone() };
    let b_id = if sender_is_a { msg.to_id.clone() } else { msg.from_id.clone() };
    let key = format!("{}|{}", a_id, b_id);
    let existing = state.links.get(&key).cloned();
    let is_newer = match &existing {
        None => true,
        Some(e) => msg.ts >= e.last_ts,
    };
    let (mut a_name, mut b_name, mut a_layer, mut b_layer, last_from, last_ts, count, preview) =
        match &existing {
            Some(e) => (
                e.a_name.clone(),
                e.b_name.clone(),
                e.a_layer,
                e.b_layer,
                e.last_from.clone(),
                e.last_ts,
                e.count + 1,
                e.preview.clone(),
            ),
            None => (
                String::new(),
                String::new(),
                0,
                0,
                "a".to_string(),
                msg.ts,
                1,
                String::new(),
            ),
        };
    let existing_a_name_empty = existing.as_ref().map(|e| e.a_name.is_empty()).unwrap_or(true);
    let existing_b_name_empty = existing.as_ref().map(|e| e.b_name.is_empty()).unwrap_or(true);
    if sender_is_a {
        if is_newer || existing_a_name_empty {
            a_name = msg.from_name.clone();
            a_layer = msg.from_layer;
        }
        if is_newer || existing_b_name_empty {
            b_name = msg.to_name.clone();
            b_layer = msg.to_layer;
        }
    } else {
        if is_newer || existing_a_name_empty {
            a_name = msg.to_name.clone();
            a_layer = msg.to_layer;
        }
        if is_newer || existing_b_name_empty {
            b_name = msg.from_name.clone();
            b_layer = msg.from_layer;
        }
    }
    let mut next = LinkState {
        key: key.clone(),
        a_id,
        b_id,
        a_name,
        b_name,
        a_layer,
        b_layer,
        last_from,
        last_ts,
        count,
        preview,
    };
    if is_newer {
        next.last_from = if sender_is_a { "a".to_string() } else { "b".to_string() };
        next.last_ts = msg.ts;
        next.preview = wire_preview(msg);
    }
    state.links.insert(key, next);
}

pub fn prune_links(state: &mut ClientState, now: i64) -> bool {
    let before = state.links.len();
    state.links.retain(|_, link| now - link.last_ts <= LINK_TTL_MS);
    state.links.len() != before
}

pub fn create_client_state(snapshot: &SessionSnapshot) -> ClientState {
    let mut agents: std::collections::BTreeMap<String, AgentSnapshot> = std::collections::BTreeMap::new();
    for a in &snapshot.agents {
        agents.insert(a.def.id.clone(), a.clone());
    }
    let logs = snapshot.logs.clone();
    let session = snapshot.session.clone();
    let root_id = session.root_agent_id.clone();
    let selected_agent_id = if agents.contains_key(&root_id) {
        root_id.clone()
    } else {
        snapshot
            .agents
            .first()
            .map(|a| a.def.id.clone())
            .unwrap_or(root_id)
    };
    let max_agents = snapshot.max_agents;
    let mut slots = snapshot.slots.clone();
    if slots.total_agents == 0 && !agents.is_empty() {
        slots.total_agents = agents.len();
    }
    if slots.sessions == 0 {
        slots.sessions = 1;
    }
    let wire = snapshot.wire.clone();

    let mut state = ClientState {
        session,
        agents,
        logs,
        wire,
        max_agents,
        slots,
        selected_agent_id,
        input: String::new(),
        input_cursor: None,
        links: std::collections::BTreeMap::new(),
        pending: HashMap::new(),
        scroll_offset: 0,
        tick: 0,
        banner: None,
        connected: true,
        palette: None,
        collapsed: false,
        map_fullscreen: false,
        map_hidden: false,
        map_focused: false,
        map_zoom: 1.0,
        map_pan_x: 0.0,
        map_pan_y: 0.0,
        tool_cursor: None,
        expanded_tools: HashSet::new(),
        attachments: Vec::new(),
        daemon_outdated: false,
        daemon_version: None,
        tabs: Vec::new(),
        session_picker: None,
        model_picker: None,
        theme: None,
        theme_picker: None,
        model_info: None,
        pasted_texts: Vec::new(),
        dictating: false,
        dictation_partial: None,
    };
    let wire_clone = state.wire.clone();
    for msg in &wire_clone {
        if msg.from_id.is_empty() || msg.to_id.is_empty() {
            continue;
        }
        apply_wire_to_links(&mut state, msg);
    }
    state
}

fn ignore_scoped(state: &ClientState, event: &str, session_id: Option<&str>) -> bool {
    if event == "slots" || event == "maxagents" {
        return false;
    }
    match session_id {
        Some(sid) => sid != state.session.id,
        None => false,
    }
}

fn merge_agent_snapshot(existing: Option<&AgentSnapshot>, agent: &Value, session_id: &str) -> Option<AgentSnapshot> {
    let mut base = match existing {
        Some(a) => serde_json::to_value(a).unwrap_or_else(|_| json!({})),
        None => json!({}),
    };
    let obj = base.as_object_mut()?;
    if !obj.contains_key("inboxCount") {
        obj.insert("inboxCount".to_string(), json!(0));
    }
    if !obj.contains_key("sessionId") {
        obj.insert("sessionId".to_string(), Value::String(session_id.to_string()));
    }
    if let Some(agent_obj) = agent.as_object() {
        for (k, v) in agent_obj {
            obj.insert(k.clone(), v.clone());
        }
    }
    serde_json::from_value(base).ok()
}

fn merge_session_def(session: &SessionDef, patch: &Value) -> SessionDef {
    let mut base = serde_json::to_value(session).unwrap_or_else(|_| json!({}));
    if let (Some(dst), Some(src)) = (base.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    serde_json::from_value(base).unwrap_or_else(|_| session.clone())
}

pub fn apply_event(state: &mut ClientState, ev: &RuntimeEvent, now: i64) -> bool {
    apply_event_raw(state, &ev.event, ev.session_id.as_deref(), &ev.data, now)
}

pub fn apply_event_raw(
    state: &mut ClientState,
    event: &str,
    session_id: Option<&str>,
    data: &Value,
    now: i64,
) -> bool {
    if event.is_empty() {
        return false;
    }
    if ignore_scoped(state, event, session_id) {
        return false;
    }
    let mut changed = false;
    let empty = json!({});
    let data = if data.is_null() { &empty } else { data };

    match event {
        "agent.update" => {
            let agent = data.get("agent").unwrap_or(data);
            if !agent.is_object() {
                // fall through to prune
            } else if let Some(id) = agent.get("id").and_then(|v| v.as_str()) {
                let sid_ok = match agent.get("sessionId").and_then(|v| v.as_str()) {
                    Some(s) => s == state.session.id,
                    None => true,
                };
                if sid_ok {
                    let existing = state.agents.get(id).cloned();
                    if let Some(next) = merge_agent_snapshot(existing.as_ref(), agent, &state.session.id) {
                        let status = agent.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        state.agents.insert(id.to_string(), next);
                        if !status.is_empty() && status != "running" {
                            state.pending.remove(id);
                        }
                        changed = true;
                    } else {
                        // Even a partial object without an id-deserialisable shape marks change in TS.
                        let status = agent.get("status").and_then(|v| v.as_str()).unwrap_or("");
                        if !status.is_empty() && status != "running" {
                            state.pending.remove(id);
                        }
                        changed = true;
                    }
                }
            }
        }
        "agent.log" => {
            let agent_id = match data.get("agentId").and_then(|v| v.as_str()) {
                Some(s) => s.to_string(),
                None => return prune_links(state, now) || changed,
            };
            let entry_val = data.get("entry");
            let entry: Option<LogEntry> = match entry_val {
                Some(v) if v.is_object() => serde_json::from_value(v.clone()).ok(),
                _ => None,
            };
            if let Some(entry) = entry {
                let list = state.logs.entry(agent_id.clone()).or_default();
                list.push(entry.clone());
                if list.len() > MAX_LOGS_PER_AGENT {
                    let drop_n = list.len() - MAX_LOGS_PER_AGENT;
                    list.drain(0..drop_n);
                }
                if entry.entry_type == LogType::Assistant {
                    state.pending.remove(&agent_id);
                }
                changed = true;
            }
        }
        "agent.delta" => {
            let agent_id = data.get("agentId").and_then(|v| v.as_str()).map(|s| s.to_string());
            let text = data.get("text").and_then(|v| v.as_str()).unwrap_or("");
            if let (Some(agent_id), false) = (agent_id, text.is_empty()) {
                let pending = state
                    .pending
                    .entry(agent_id)
                    .or_insert_with(|| crate::types::PendingStream {
                        content: String::new(),
                        reasoning: String::new(),
                    });
                if data.get("kind").and_then(|v| v.as_str()) == Some("reasoning") {
                    pending.reasoning.push_str(text);
                } else {
                    pending.content.push_str(text);
                }
                changed = true;
            }
        }
        "agent.delta_end" => {
            if let Some(agent_id) = data.get("agentId").and_then(|v| v.as_str()) {
                if state.pending.remove(agent_id).is_some() {
                    changed = true;
                }
            }
        }
        "message" => {
            if let Some(msg) = extract_wire_message(data) {
                if !msg.session_ids.is_empty() && !msg.session_ids.contains(&state.session.id) {
                    return false;
                }
                state.wire.push(msg.clone());
                if state.wire.len() > MAX_WIRE {
                    let drop_n = state.wire.len() - MAX_WIRE;
                    state.wire.drain(0..drop_n);
                }
                apply_wire_to_links(state, &msg);
                changed = true;
            }
        }
        "slots" => {
            if let Some(obj) = data.as_object() {
                if let Some(v) = obj.get("running").and_then(|v| v.as_u64()) {
                    state.slots.running = v as usize;
                }
                if let Some(v) = obj.get("max").and_then(|v| v.as_f64()) {
                    if v.is_finite() {
                        state.slots.max = v.max(0.0).floor() as usize;
                        state.max_agents = state.slots.max;
                    }
                }
                if let Some(v) = obj.get("queued").and_then(|v| v.as_u64()) {
                    state.slots.queued = v as usize;
                }
                if let Some(v) = obj.get("totalAgents").and_then(|v| v.as_u64()) {
                    state.slots.total_agents = v as usize;
                }
                if let Some(v) = obj.get("sessions").and_then(|v| v.as_u64()) {
                    state.slots.sessions = v as usize;
                }
                changed = true;
            }
        }
        "maxagents" => {
            let raw = match data {
                Value::Number(n) => Some(n.as_f64().unwrap_or(f64::NAN)),
                _ => data.get("max").and_then(|v| v.as_f64()),
            };
            if let Some(raw) = raw {
                if raw.is_finite() && raw >= 0.0 {
                    let m = raw.floor() as usize;
                    state.max_agents = m;
                    state.slots.max = m;
                    changed = true;
                }
            }
        }
        "session.update" => {
            let sess = data.get("session").unwrap_or(data);
            if sess.is_object() {
                if let Some(id) = sess.get("id").and_then(|v| v.as_str()) {
                    if id == state.session.id {
                        state.session = merge_session_def(&state.session, sess);
                        changed = true;
                    }
                }
            }
        }
        "notice" => {
            let level = if data.get("level").and_then(|v| v.as_str()) == Some("error") {
                "error"
            } else {
                "info"
            };
            let text = match data.get("text") {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Null) | None => String::new(),
                Some(other) => value_to_js_string(other),
            };
            if !text.is_empty() {
                state.banner = Some(BannerState {
                    level: level.to_string(),
                    text,
                    ts: now,
                });
                changed = true;
            }
        }
        _ => {}
    }

    if prune_links(state, now) {
        changed = true;
    }
    changed
}

// ---------------------------------------------------------------------------
// Selection / scrolling helpers
// ---------------------------------------------------------------------------

pub fn find_agent_by_name(state: &ClientState, name: &str) -> Option<AgentSnapshot> {
    let q = name.trim();
    if q.is_empty() {
        return None;
    }
    let ql = q.to_lowercase();
    let agents: Vec<&AgentSnapshot> = state.agents.values().collect();
    if let Some(a) = agents.iter().find(|a| a.def.id == q) {
        return Some((*a).clone());
    }
    if let Some(a) = agents.iter().find(|a| a.def.name == q) {
        return Some((*a).clone());
    }
    if let Some(a) = agents.iter().find(|a| a.def.name.to_lowercase() == ql) {
        return Some((*a).clone());
    }
    if let Some(a) = agents.iter().find(|a| a.def.id.to_lowercase() == ql) {
        return Some((*a).clone());
    }
    None
}

pub fn switch_pane(state: &mut ClientState) {
    state.tool_cursor = None;
    if state.map_fullscreen {
        state.map_fullscreen = false;
        state.map_focused = false;
    } else {
        state.map_hidden = false;
        state.map_focused = !state.map_focused;
    }
}

pub fn toggle_map_visibility(state: &mut ClientState) {
    state.map_hidden = state.map_fullscreen || !state.map_hidden;
    state.map_fullscreen = false;
    state.map_focused = false;
}

pub fn inspect_tool(state: &mut ClientState, move_: i64) -> bool {
    let mut groups: Vec<String> = Vec::new();
    let mut in_run = false;
    let selected = state.selected_agent_id.clone();
    if let Some(entries) = state.logs.get(&selected) {
        for entry in entries {
            if entry.entry_type == LogType::ToolCall && !in_run {
                groups.push(entry.id.clone());
                in_run = true;
            } else if entry.entry_type != LogType::ToolCall && entry.entry_type != LogType::ToolResult {
                in_run = false;
            }
        }
    }
    if groups.is_empty() {
        return false;
    }
    let index = state
        .tool_cursor
        .as_deref()
        .and_then(|c| groups.iter().position(|g| g == c))
        .map(|i| i as i64)
        .unwrap_or(-1);
    let pick_idx = if index < 0 {
        groups.len() - 1
    } else {
        (index + move_).clamp(0, groups.len() as i64 - 1) as usize
    };
    let id = groups[pick_idx].clone();
    state.tool_cursor = Some(id.clone());
    state.map_focused = false;
    state.map_fullscreen = false;
    state.scroll_offset = 0;
    state.collapsed = true;
    if move_ == 0 {
        if !state.expanded_tools.remove(&id) {
            state.expanded_tools.insert(id);
        }
    }
    true
}

pub fn navigate_pane(state: &mut ClientState, dir: i64) -> bool {
    if state.map_focused || state.map_fullscreen {
        return cycle_agent(state, dir, !state.map_fullscreen);
    }
    if state.tool_cursor.is_some() && inspect_tool(state, dir) {
        return true;
    }
    scroll_transcript(state, -dir * WHEEL_STEP_LINES)
}

pub fn cycle_agent(state: &mut ClientState, dir: i64, live_only: bool) -> bool {
    state.tool_cursor = None;
    let defs: Vec<crate::types::AgentDef> = state.agents.values().map(|a| a.def.clone()).collect();
    let rows = render_tree_rows(&defs, &state.session.root_agent_id, &TreeRenderOptions::default());
    let root_id = state.session.root_agent_id.clone();
    let selected_id = state.selected_agent_id.clone();
    let rows: Vec<_> = rows
        .into_iter()
        .filter(|row| {
            if !live_only || row.agent_id == root_id {
                return true;
            }
            let status = state.agents.get(&row.agent_id).map(|a| a.def.status);
            matches!(
                status,
                Some(crate::types::AgentStatus::Running)
                    | Some(crate::types::AgentStatus::Queued)
                    | Some(crate::types::AgentStatus::Error)
            ) || row.agent_id == selected_id
        })
        .collect();
    if rows.is_empty() {
        return false;
    }
    let n = rows.len() as i64;
    let mut idx = rows
        .iter()
        .position(|r| r.agent_id == state.selected_agent_id)
        .map(|i| i as i64)
        .unwrap_or(-1);
    if idx == -1 {
        idx = if dir > 0 { n - 1 } else { 0 };
    }
    let next_idx = (((idx + dir) % n) + n) % n;
    let next_id = rows[next_idx as usize].agent_id.clone();
    if next_id == state.selected_agent_id {
        state.scroll_offset = 0;
        return false;
    }
    state.selected_agent_id = next_id;
    state.scroll_offset = 0;
    true
}

pub fn scroll_transcript(state: &mut ClientState, delta: i64) -> bool {
    let next = (state.scroll_offset as i64 + delta).clamp(0, MAX_SCROLL);
    if next == state.scroll_offset as i64 {
        return false;
    }
    state.scroll_offset = next as usize;
    true
}

pub fn toggle_collapsed(state: &mut ClientState) -> bool {
    state.collapsed = !state.collapsed;
    state.tool_cursor = None;
    state.expanded_tools.clear();
    state.collapsed
}

pub fn toggle_map_fullscreen(state: &mut ClientState) -> bool {
    state.map_fullscreen = !state.map_fullscreen;
    state.map_focused = false;
    if state.map_fullscreen {
        if state.map_zoom == 0.0 {
            state.map_zoom = 1.0;
        }
        state.map_pan_x = 0.0;
        state.map_pan_y = 0.0;
    }
    state.tool_cursor = None;
    state.map_fullscreen
}

pub fn adjust_map_viewport(state: &mut ClientState, dx: f64, dy: f64, dz: f64) -> bool {
    if !state.map_fullscreen {
        return false;
    }
    let before = format!("{},{},{}", state.map_pan_x, state.map_pan_y, state.map_zoom);
    state.map_pan_x = (state.map_pan_x + dx).max(0.0);
    state.map_pan_y = (state.map_pan_y + dy).max(0.0);
    state.map_zoom = (state.map_zoom + dz).clamp(0.5, 3.0);
    before != format!("{},{},{}", state.map_pan_x, state.map_pan_y, state.map_zoom)
}

// ---------------------------------------------------------------------------
// Image attachments (/image)
// ---------------------------------------------------------------------------

pub const MAX_ATTACHMENTS: usize = 4;
const MAX_ATTACHMENT_BYTES: u64 = 5 * 1024 * 1024;
static IMAGE_EXT_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)\.(png|jpe?g|gif|webp)$").unwrap());

pub fn image_base_name(p: &str) -> String {
    let parts: Vec<&str> = p.split(|c| c == '\\' || c == '/').filter(|s| !s.is_empty()).collect();
    if let Some(last) = parts.last() {
        (*last).to_string()
    } else {
        p.to_string()
    }
}

pub fn pending_attachments(state: &ClientState) -> Vec<String> {
    state
        .attachments
        .iter()
        .filter(|p| !p.trim().is_empty())
        .cloned()
        .collect()
}

fn home_dir() -> String {
    std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_default()
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out: Vec<Component> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                match out.last() {
                    Some(Component::Normal(_)) => {
                        out.pop();
                    }
                    Some(Component::RootDir) | Some(Component::Prefix(_)) => {}
                    _ => out.push(comp),
                }
            }
            other => out.push(other),
        }
    }
    let mut result = PathBuf::new();
    for c in out {
        result.push(c.as_os_str());
    }
    result
}

fn path_resolve(base: &str, p: &str) -> String {
    let pb = Path::new(p);
    let joined = if pb.is_absolute() {
        pb.to_path_buf()
    } else {
        Path::new(base).join(pb)
    };
    lexical_normalize(&joined).to_string_lossy().to_string()
}

fn current_dir_string() -> String {
    std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default()
}

pub fn resolve_image_path(p: &str, cwd: &str) -> String {
    let mut s = p.trim().to_string();
    let home = home_dir();
    if s == "~" {
        s = home;
    } else if s.starts_with("~/") || s.starts_with("~\\") {
        let rest = &s[2..];
        s = Path::new(&home).join(rest).to_string_lossy().to_string();
    }
    let pb = Path::new(&s);
    if pb.is_absolute() {
        path_resolve("/", &s)
    } else {
        let base = if !cwd.is_empty() { cwd.to_string() } else { current_dir_string() };
        path_resolve(&base, &s)
    }
}

fn same_image(a: &str, b: &str, cwd: &str) -> bool {
    if a.trim() == b.trim() {
        return true;
    }
    let ra = resolve_image_path(a, cwd);
    let rb = resolve_image_path(b, cwd);
    if cfg!(windows) {
        ra.to_lowercase() == rb.to_lowercase()
    } else {
        ra == rb
    }
}

pub fn check_image_path(p: &str, cwd: &str) -> Result<String, String> {
    let raw = p.trim().to_string();
    if raw.is_empty() {
        return Err("empty path".to_string());
    }
    if !IMAGE_EXT_RE.is_match(&raw) {
        return Err(format!(
            "unsupported file type (png, jpg, jpeg, gif, webp): {}",
            raw
        ));
    }
    let abs = resolve_image_path(&raw, cwd);
    let st = match std::fs::metadata(&abs) {
        Ok(m) => m,
        Err(_) => return Err(format!("no such file: {}", raw)),
    };
    if !st.is_file() {
        return Err(format!("not a regular file: {}", raw));
    }
    if st.len() > MAX_ATTACHMENT_BYTES {
        return Err(format!("too large (max 5 MB): {}", raw));
    }
    Ok(raw)
}

pub fn clear_composer(state: &mut ClientState) -> bool {
    let had_input = !state.input.is_empty();
    let had_palette = state.palette.is_some();
    let had_images = !pending_attachments(state).is_empty();
    let had_pasted = !state.pasted_texts.is_empty();
    state.input.clear();
    state.input_cursor = None;
    state.palette = None;
    state.pasted_texts.clear();
    if had_images {
        state.attachments.clear();
    }
    had_input || had_palette || had_images || had_pasted
}

// ---------------------------------------------------------------------------
// Clipboard images (/paste) and text
// ---------------------------------------------------------------------------

const NO_IMAGE_EXIT: i32 = 3;
const TEXT_NOT_IMAGE_EXIT: i32 = 4;
pub const CLIPBOARD_TIMEOUT_MS: i64 = 30_000;

static TEXT_NOT_IMAGE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)text, not an image").unwrap());

pub fn is_text_not_image_error(error: Option<&str>) -> bool {
    TEXT_NOT_IMAGE_RE.is_match(error.unwrap_or(""))
}

pub fn clipboard_image_commands(dest: &str) -> Vec<Vec<String>> {
    if cfg!(windows) {
        let safe = dest.replace('\'', "''");
        let ps = [
            "$ProgressPreference='SilentlyContinue';",
            "Add-Type -AssemblyName System.Drawing;",
            "Add-Type -AssemblyName System.Windows.Forms;",
            "$img=[System.Windows.Forms.Clipboard]::GetImage();",
            &format!(
                "if($null -eq $img){{ if([System.Windows.Forms.Clipboard]::ContainsText()){{ exit {} }} exit {} }};",
                TEXT_NOT_IMAGE_EXIT, NO_IMAGE_EXIT
            ),
            &format!(
                "$img.Save('{}',[System.Drawing.Imaging.ImageFormat]::Png);",
                safe
            ),
        ]
        .join(" ");
        vec![vec![
            "powershell.exe".to_string(),
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Sta".to_string(),
            "-Command".to_string(),
            ps,
        ]]
    } else if cfg!(target_os = "macos") {
        vec![
            vec!["pngpaste".to_string(), dest.to_string()],
            vec![
                "osascript".to_string(),
                "-e".to_string(),
                format!(
                    "write (the clipboard as «class PNGf») to (POSIX file \"{}\")",
                    dest
                ),
            ],
        ]
    } else {
        vec![
            vec![
                "wl-paste".to_string(),
                "--type".to_string(),
                "image/png".to_string(),
                "--no-newline".to_string(),
            ],
            vec![
                "xclip".to_string(),
                "-selection".to_string(),
                "clipboard".to_string(),
                "-t".to_string(),
                "image/png".to_string(),
                "-o".to_string(),
            ],
        ]
    }
}

struct ClipRunResult {
    code: i32,
    stdout: Vec<u8>,
    stderr: String,
    missing: bool,
}

fn run_clipboard_command(cmd: &[String], timeout_ms: i64) -> ClipRunResult {
    use std::process::{Command, Stdio};
    if cmd.is_empty() {
        return ClipRunResult {
            code: 127,
            stdout: Vec::new(),
            stderr: "empty argv".to_string(),
            missing: true,
        };
    }
    let mut c = Command::new(&cmd[0]);
    c.args(&cmd[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(err) => {
            return ClipRunResult {
                code: 127,
                stdout: Vec::new(),
                stderr: err.to_string(),
                missing: true,
            };
        }
    };
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stdout_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut p) = stderr_pipe {
            let _ = p.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).to_string()
    });
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(0) as u64);
    let mut timed_out = false;
    let mut code: i32 = 1;
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                code = st.code().unwrap_or(1);
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                code = 1;
                break;
            }
        }
    }
    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    ClipRunResult {
        code: if timed_out { 124 } else { code },
        stdout,
        stderr: if timed_out {
            format!("timed out after {}ms", timeout_ms)
        } else {
            stderr
        },
        missing: false,
    }
}

pub fn clipboard_temp_path(now: i64) -> String {
    std::env::temp_dir()
        .join(format!("inception-paste-{}.png", now))
        .to_string_lossy()
        .to_string()
}

pub fn read_clipboard_image(timeout_ms: Option<i64>) -> Result<String, String> {
    let timeout = timeout_ms.unwrap_or(CLIPBOARD_TIMEOUT_MS);
    let dest = clipboard_temp_path(now_ms());
    let variants = clipboard_image_commands(&dest);
    let mut last_reason = "no image on the clipboard".to_string();
    for cmd in variants {
        let res = run_clipboard_command(&cmd, timeout);
        if res.code == 0 {
            if !res.stdout.is_empty() {
                if let Err(err) = std::fs::write(&dest, &res.stdout) {
                    return Err(err.to_string());
                }
            }
            let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
            if size > 0 {
                return Ok(dest);
            }
            last_reason = "no image on the clipboard".to_string();
            continue;
        }
        if res.code == TEXT_NOT_IMAGE_EXIT {
            return Err("clipboard has text, not an image — use Ctrl+V".to_string());
        }
        if res.code == NO_IMAGE_EXIT {
            last_reason = "no image on the clipboard".to_string();
            continue;
        }
        if res.missing {
            continue;
        }
        let detail = one_line(&res.stderr, 120, "…");
        if !detail.is_empty() {
            last_reason = detail;
        }
    }
    Err(last_reason)
}

pub fn clipboard_text_commands() -> Vec<Vec<String>> {
    if cfg!(windows) {
        vec![vec![
            "powershell.exe".to_string(),
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw".to_string(),
        ]]
    } else if cfg!(target_os = "macos") {
        vec![vec!["pbpaste".to_string()]]
    } else {
        vec![
            vec!["wl-paste".to_string(), "--no-newline".to_string()],
            vec![
                "xclip".to_string(),
                "-selection".to_string(),
                "clipboard".to_string(),
                "-o".to_string(),
            ],
        ]
    }
}

pub fn read_clipboard_text(timeout_ms: Option<i64>) -> Option<String> {
    let timeout = timeout_ms.unwrap_or(CLIPBOARD_TIMEOUT_MS);
    for cmd in clipboard_text_commands() {
        let res = run_clipboard_command(&cmd, timeout);
        if res.code != 0 {
            continue;
        }
        let mut out = String::from_utf8_lossy(&res.stdout).to_string();
        if out.ends_with('\n') {
            out.pop();
            if out.ends_with('\r') {
                out.pop();
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    None
}

#[derive(Default)]
pub struct PasteClipboardOptions {
    pub now: Option<Box<dyn Fn() -> i64>>,
    pub timeout_ms: Option<i64>,
    pub read_image: Option<Box<dyn Fn() -> Result<String, String>>>,
    pub read_text: Option<Box<dyn Fn() -> Option<String>>>,
}

impl PasteClipboardOptions {
    pub fn new() -> Self {
        PasteClipboardOptions::default()
    }
    fn now(&self) -> i64 {
        match &self.now {
            Some(f) => f(),
            None => now_ms(),
        }
    }
}

pub fn paste_clipboard(state: &mut ClientState, opts: &PasteClipboardOptions) -> bool {
    let res: Result<String, String> = match &opts.read_image {
        Some(f) => f(),
        None => read_clipboard_image(opts.timeout_ms),
    };
    if let Ok(path) = res {
        queue_image_attachment(state, &path, opts.now());
        return true;
    }
    let text: Option<String> = match &opts.read_text {
        Some(f) => f(),
        None => read_clipboard_text(opts.timeout_ms),
    };
    if let Some(text) = text {
        if !text.is_empty() && insert_pasted_text(state, &text) {
            state.banner = None;
            return true;
        }
    }
    set_banner(state, "error", "paste: no image on the clipboard", opts.now());
    true
}

pub fn ctrl_v_paste(
    state: &mut ClientState,
    opts: &PasteClipboardOptions,
    is_exiting: Option<&dyn Fn() -> bool>,
    done: Option<&dyn Fn()>,
) -> bool {
    let alive = || !(is_exiting.map(|f| f()).unwrap_or(false));
    set_banner(state, "info", READING_CLIPBOARD_BANNER, opts.now());
    let changed = paste_clipboard(state, opts);
    if !alive() {
        return false;
    }
    if let Some(d) = done {
        d();
    }
    changed
}

// ---------------------------------------------------------------------------
// Slash commands / input submission
// ---------------------------------------------------------------------------

fn is_older_version(daemon: &str, cli: &str) -> bool {
    match (parse_semver(daemon), parse_semver(cli)) {
        (Some(a), Some(b)) => compare_semver(a, b) < 0,
        _ => false,
    }
}

static UNKNOWN_RPC_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)unknown rpc method").unwrap());

fn warn_stale_daemon_rpc(
    state: &mut ClientState,
    what: &str,
    method: &str,
    err: &str,
    ts: i64,
) -> bool {
    if !UNKNOWN_RPC_RE.is_match(err) {
        return false;
    }
    state.daemon_outdated = true;
    set_banner(
        state,
        "error",
        format!(
            "{}: the running daemon is older than this CLI (v{}) and has no {} — restart inception to enable it",
            what, VERSION, method
        ),
        ts,
    );
    true
}

fn finite_or(v: Option<&Value>, fallback: f64) -> f64 {
    let n = match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(f64::NAN),
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Null) | None => 0.0,
        _ => f64::NAN,
    };
    if n.is_finite() {
        n
    } else {
        fallback
    }
}

fn apply_compacted_context(state: &mut ClientState, res: &Value, arg: &str) {
    let after = match res.get("after").and_then(|v| v.as_f64()) {
        Some(v) if v.is_finite() => v,
        _ => return,
    };
    let reported_name = res.get("agent").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let agent_id: Option<String> = {
        let by_reported_id = res
            .get("agentId")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .and_then(|id| state.agents.get(id).map(|_| id.to_string()));
        by_reported_id
            .or_else(|| {
                if !arg.is_empty() {
                    find_agent_by_name(state, arg).map(|a| a.def.id)
                } else {
                    None
                }
            })
            .or_else(|| {
                if !reported_name.is_empty() {
                    find_agent_by_name(state, &reported_name).map(|a| a.def.id)
                } else {
                    None
                }
            })
    };
    let agent_id = match agent_id {
        Some(id) => id,
        None => return,
    };
    if let Some(agent) = state.agents.get_mut(&agent_id) {
        agent.context_tokens = Some(after as i64);
        let limit = agent.context_limit;
        if let Some(limit) = limit {
            if limit > 0 {
                agent.context_percent = Some(((after / limit as f64) * 1000.0).round() / 10.0);
            }
        }
    }
}

fn extract_max(res: &Value, fallback: usize) -> usize {
    if let Value::Number(n) = res {
        if let Some(f) = n.as_f64() {
            if f.is_finite() {
                return f.max(0.0).floor() as usize;
            }
        }
    }
    if res.is_object() {
        if let Some(f) = res.get("max").and_then(|v| v.as_f64()) {
            if f.is_finite() {
                return f.max(0.0).floor() as usize;
            }
        }
        if let Some(f) = res.get("maxAgents").and_then(|v| v.as_f64()) {
            if f.is_finite() {
                return f.max(0.0).floor() as usize;
            }
        }
        if let Some(m) = res.get("slots").and_then(|s| s.get("max")).and_then(|v| v.as_f64()) {
            return m.max(0.0).floor() as usize;
        }
    }
    fallback
}

pub fn sync_command_palette(state: &mut ClientState) {
    let previous = state
        .palette
        .as_ref()
        .and_then(|p| p.items.get(p.selected))
        .map(|it| it.name.clone());
    state.palette = build_palette(&state.input, previous.as_deref());
}

pub fn select_palette_command(state: &mut ClientState, name: &str) -> bool {
    let palette = match &mut state.palette {
        Some(p) => p,
        None => return false,
    };
    match palette.items.iter().position(|it| it.name == name) {
        Some(idx) => {
            palette.selected = idx;
            true
        }
        None => false,
    }
}

pub fn queue_image_attachment(state: &mut ClientState, img_path: &str, now: i64) -> bool {
    let cwd = if !state.session.cwd.is_empty() {
        state.session.cwd.clone()
    } else {
        current_dir_string()
    };
    let queued = pending_attachments(state);
    if queued.iter().any(|q| same_image(q, img_path, &cwd)) {
        set_banner(
            state,
            "info",
            format!(
                "already attached {} ({}/{})",
                image_base_name(img_path),
                queued.len(),
                MAX_ATTACHMENTS
            ),
            now,
        );
        return true;
    }
    if queued.len() >= MAX_ATTACHMENTS {
        set_banner(
            state,
            "error",
            format!("image: max {} attachments per message", MAX_ATTACHMENTS),
            now,
        );
        return false;
    }
    let checked = match check_image_path(img_path, &cwd) {
        Ok(p) => p,
        Err(reason) => {
            set_banner(state, "error", format!("image: {}", reason), now);
            return false;
        }
    };
    let mut next = queued.clone();
    next.push(checked.clone());
    state.attachments = next;
    insert_composer_token(state, PASTED_IMAGE_TOKEN);
    let n = state.attachments.len();
    set_banner(
        state,
        "info",
        format!(
            "attached {} ({}/{}) — it will be sent with your next message",
            image_base_name(&checked),
            n,
            MAX_ATTACHMENTS
        ),
        now,
    );
    true
}

pub fn try_attach_pasted_image(state: &mut ClientState, pasted: &str, now: i64) -> bool {
    let mut text = pasted.trim().to_string();
    if text.is_empty() {
        return false;
    }
    if text.chars().count() > 2 && text.starts_with('"') && text.ends_with('"') {
        let inner: String = text.chars().skip(1).collect();
        let inner: String = inner.chars().take(inner.chars().count() - 1).collect();
        text = inner.trim().to_string();
    }
    let cwd = if !state.session.cwd.is_empty() {
        state.session.cwd.clone()
    } else {
        current_dir_string()
    };
    if check_image_path(&text, &cwd).is_err() {
        return false;
    }
    queue_image_attachment(state, &text, now)
}

static SLASH_LINE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?s)^/([A-Za-z0-9_-]+)(?:\s+(.*))?$").unwrap());
static DIGITS_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^\d+$").unwrap());

fn cmd_failed(res: &Value, prefix: &str, state: &mut ClientState, now: i64) -> bool {
    if rpc_failed(res) {
        let err = rpc_error_text(res, "failed");
        set_banner(state, "error", format!("{}: {}", prefix, err), now);
        true
    } else {
        false
    }
}

pub fn dispatch_slash_command(ctx: &mut DispatchContext, raw_line: &str) -> bool {
    let line = raw_line.trim();
    if !line.starts_with('/') {
        return false;
    }
    let caps = match SLASH_LINE_RE.captures(line) {
        Some(c) => c,
        None => return false,
    };
    let name = caps[1].to_lowercase();
    let arg = caps.get(2).map(|m| m.as_str().trim().to_string()).unwrap_or_default();
    let arg_s = arg.as_str();

    match name.as_str() {
        "maxagents" => {
            if arg.is_empty() {
                match ctx.client.call("maxagents.get", None, None) {
                    Ok(res) => {
                        let max = extract_max(&res, ctx.state.max_agents);
                        ctx.state.max_agents = max;
                        ctx.state.slots.max = max;
                        let now = ctx.now();
                        set_banner(ctx.state, "info", format!("max agents: {}", max), now);
                    }
                    Err(err) => {
                        let now = ctx.now();
                        set_banner(
                            ctx.state,
                            "error",
                            format!("maxagents: {}", error_message(&err)),
                            now,
                        );
                    }
                }
                return true;
            }
            if !DIGITS_RE.is_match(&arg) {
                let now = ctx.now();
                set_banner(
                    ctx.state,
                    "error",
                    "Usage: /maxagents [N] (N is a non-negative integer)",
                    now,
                );
                return true;
            }
            let n: i64 = arg.parse::<i64>().unwrap_or(-1);
            if n < 0 {
                let now = ctx.now();
                set_banner(
                    ctx.state,
                    "error",
                    "Usage: /maxagents [N] (N is a non-negative integer)",
                    now,
                );
                return true;
            }
            match ctx.client.call("maxagents.set", Some(json!({"max": n})), None) {
                Ok(res) => {
                    let now = ctx.now();
                    if cmd_failed(&res, "maxagents", ctx.state, now) {
                        return true;
                    }
                    let max = extract_max(&res, n as usize);
                    ctx.state.max_agents = max;
                    ctx.state.slots.max = max;
                    set_banner(ctx.state, "info", format!("max agents set to {}", max), now);
                }
                Err(err) => {
                    let now = ctx.now();
                    set_banner(
                        ctx.state,
                        "error",
                        format!("maxagents: {}", error_message(&err)),
                        now,
                    );
                }
            }
            true
        }
        "help" => {
            let now = ctx.now();
            set_banner(ctx.state, "info", HELP_TEXT, now);
            true
        }
        "cleanup" => {
            let sid = ctx.session_id.clone();
            match ctx.client.call("wire.clear", Some(json!({"sessionId": sid})), None) {
                Ok(res) => {
                    let now = ctx.now();
                    if cmd_failed(&res, "cleanup", ctx.state, now) {
                        return true;
                    }
                    ctx.state.wire.clear();
                    ctx.state.links.clear();
                    let cleared = match res.get("cleared") {
                        Some(Value::Number(n)) => js_num_to_string(n.as_f64().unwrap_or(0.0)),
                        Some(Value::Null) | None => "0".to_string(),
                        Some(other) => value_to_js_string(other),
                    };
                    set_banner(
                        ctx.state,
                        "info",
                        format!("cleared the round table ({}) messages", cleared),
                        now,
                    );
                }
                Err(err) => {
                    let now = ctx.now();
                    if !warn_stale_daemon_rpc(ctx.state, "cleanup", "wire.clear", &err, now) {
                        set_banner(
                            ctx.state,
                            "error",
                            format!("cleanup: {}", error_message(&err)),
                            now,
                        );
                    }
                }
            }
            true
        }
        "compact" => {
            let sid = ctx.session_id.clone();
            let params = if !arg.is_empty() {
                json!({"sessionId": sid, "agent": arg})
            } else {
                json!({"sessionId": sid})
            };
            match ctx.client.call("agent.compact", Some(params), None) {
                Ok(res) => {
                    let now = ctx.now();
                    if cmd_failed(&res, "compact", ctx.state, now) {
                        return true;
                    }
                    let before = finite_or(res.get("before"), 0.0);
                    let after = finite_or(res.get("after"), 0.0);
                    let msgs_before = finite_or(res.get("messagesBefore"), 0.0);
                    let msgs_after = finite_or(res.get("messagesAfter"), 0.0);
                    let saved = if before > 0.0 {
                        ((1.0 - after / before) * 100.0).round()
                    } else {
                        0.0
                    };
                    let who = match res.get("agent") {
                        Some(Value::String(s)) => s.clone(),
                        _ => {
                            if !arg.is_empty() {
                                arg.clone()
                            } else {
                                "TO".to_string()
                            }
                        }
                    };
                    set_banner(
                        ctx.state,
                        "info",
                        format!(
                            "compacted {}: {} → {} messages, {} → {} tokens (saved {}%)",
                            who,
                            js_num_to_string(msgs_before),
                            js_num_to_string(msgs_after),
                            js_num_to_string(before),
                            js_num_to_string(after),
                            js_num_to_string(saved)
                        ),
                        now,
                    );
                    apply_compacted_context(ctx.state, &res, &arg);
                }
                Err(err) => {
                    let now = ctx.now();
                    if !warn_stale_daemon_rpc(ctx.state, "compact", "agent.compact", &err, now) {
                        set_banner(
                            ctx.state,
                            "error",
                            format!("compact: {}", error_message(&err)),
                            now,
                        );
                    }
                }
            }
            true
        }
        "cancel" => {
            if arg.is_empty() {
                let now = ctx.now();
                set_banner(ctx.state, "error", "Usage: /cancel <name>", now);
                return true;
            }
            let agent = find_agent_by_name(ctx.state, &arg);
            let target = match &agent {
                Some(a) => a.def.id.clone(),
                None => arg.clone(),
            };
            let sid = ctx.session_id.clone();
            match ctx
                .client
                .call("agent.cancel", Some(json!({"sessionId": sid, "target": target})), None)
            {
                Ok(res) => {
                    let now = ctx.now();
                    if rpc_failed(&res) {
                        let err = rpc_error_text(&res, "failed");
                        set_banner(ctx.state, "error", format!("cancel {}: {}", arg, err), now);
                    } else {
                        let cancelled = res
                            .get("cancelled")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .map(value_to_js_string)
                                    .collect::<Vec<_>>()
                                    .join(", ")
                            })
                            .unwrap_or_default();
                        let text = if !cancelled.is_empty() {
                            format!("cancelled: {}", cancelled)
                        } else {
                            let who = agent
                                .as_ref()
                                .map(|a| a.def.name.clone())
                                .unwrap_or_else(|| arg.clone());
                            format!("cancel requested: {}", who)
                        };
                        set_banner(ctx.state, "info", text, now);
                    }
                }
                Err(err) => {
                    let now = ctx.now();
                    set_banner(
                        ctx.state,
                        "error",
                        format!("cancel {}: {}", arg, error_message(&err)),
                        now,
                    );
                }
            }
            true
        }
        "theme" => {
            if arg.is_empty() {
                let picker = open_theme_picker_state(ctx.state.theme.as_deref());
                ctx.state.theme_picker = Some(picker);
                ctx.state.palette = None;
                ctx.state.input.clear();
                ctx.state.input_cursor = None;
                ctx.state.pasted_texts.clear();
                ctx.state.banner = None;
                return true;
            }
            if !is_valid_theme_id(Some(&arg)) {
                let now = ctx.now();
                set_banner(
                    ctx.state,
                    "error",
                    format!(
                        "unknown theme \"{}\" · try: {}",
                        arg,
                        theme_ids().join(" ")
                    ),
                    now,
                );
                return true;
            }
            let now = ctx.now();
            apply_theme_choice(ctx.state, Some(&arg), now);
            true
        }
        "sessions" => {
            match ctx.client.call("session.list", None, None) {
                Ok(res) => {
                    let list: Vec<Value> = if let Some(arr) = res.as_array() {
                        arr.clone()
                    } else if let Some(arr) = res.get("sessions").and_then(|v| v.as_array()) {
                        arr.clone()
                    } else {
                        Vec::new()
                    };
                    let now = ctx.now();
                    if list.is_empty() {
                        set_banner(ctx.state, "info", "sessions: (none)", now);
                        return true;
                    }
                    let shown: Vec<String> = list
                        .iter()
                        .take(6)
                        .map(|item| {
                            let sess = item.get("session").unwrap_or(item);
                            let id = {
                                let v = sess
                                    .get("id")
                                    .filter(|v| !v.is_null())
                                    .or_else(|| item.get("id").filter(|v| !v.is_null()));
                                match v {
                                    Some(x) => value_to_js_string(x),
                                    None => "?".to_string(),
                                }
                            };
                            let title = sess
                                .get("title")
                                .filter(|v| !v.is_null())
                                .or_else(|| item.get("title").filter(|v| !v.is_null()))
                                .map(value_to_js_string)
                                .unwrap_or_default()
                                .trim()
                                .to_string();
                            let count = match item
                                .get("agentCount")
                                .filter(|v| !v.is_null())
                                .or_else(|| item.get("agents").filter(|v| !v.is_null()))
                            {
                                Some(v) => value_to_js_string(v),
                                None => String::new(),
                            };
                            let running = match item.get("running").filter(|v| !v.is_null()) {
                                Some(v) => value_to_js_string(v),
                                None => "0".to_string(),
                            };
                            let queued = match item.get("queued").filter(|v| !v.is_null()) {
                                Some(v) => value_to_js_string(v),
                                None => "0".to_string(),
                            };
                            let label = if id == ctx.session_id {
                                format!("*{}", id)
                            } else {
                                id
                            };
                            let mut stats: Vec<String> = Vec::new();
                            if !title.is_empty() {
                                stats.push(format!("\"{}\"", title));
                            }
                            if !count.is_empty() {
                                stats.push(format!("agents {}", count));
                            }
                            stats.push(format!("running {}", running));
                            stats.push(format!("queued {}", queued));
                            format!("{} {}", label, stats.join(" ")).trim().to_string()
                        })
                        .collect();
                    let more = if list.len() > shown.len() {
                        format!(" · +{} more", list.len() - shown.len())
                    } else {
                        String::new()
                    };
                    set_banner(
                        ctx.state,
                        "info",
                        format!("sessions: {}{}", shown.join(" · "), more),
                        now,
                    );
                    let sid = ctx.session_id.clone();
                    open_session_picker(ctx.state, &list, &sid);
                }
                Err(err) => {
                    let now = ctx.now();
                    set_banner(
                        ctx.state,
                        "error",
                        format!("sessions: {}", error_message(&err)),
                        now,
                    );
                }
            }
            true
        }
        "new" => {
            let params = if !arg.is_empty() {
                json!({"title": arg})
            } else {
                json!({})
            };
            let created_id: String;
            match ctx.client.call("session.create", Some(params), None) {
                Ok(res) => {
                    let sess = res.get("session").unwrap_or(&res);
                    let id = sess
                        .get("id")
                        .filter(|v| !v.is_null())
                        .or_else(|| res.get("sessionId").filter(|v| !v.is_null()))
                        .map(value_to_js_string)
                        .unwrap_or_default();
                    if id.is_empty() {
                        let now = ctx.now();
                        set_banner(
                            ctx.state,
                            "error",
                            "new: session.create returned no session id",
                            now,
                        );
                        return true;
                    }
                    created_id = id;
                }
                Err(err) => {
                    let now = ctx.now();
                    set_banner(ctx.state, "error", format!("new: {}", error_message(&err)), now);
                    return true;
                }
            }
            if attach_session(ctx, &created_id) {
                if !ctx.state.tabs.iter().any(|t| t.id == created_id) {
                    let title = if !arg.is_empty() { arg.clone() } else { created_id.clone() };
                    ctx.state.tabs.push(SessionTab {
                        id: created_id.clone(),
                        title,
                    });
                }
            }
            true
        }
        "version" => {
            let now = ctx.now();
            set_banner(ctx.state, "info", format!("INCEPTION {}", VERSION), now);
            true
        }
        "select" => {
            if arg.is_empty() {
                let now = ctx.now();
                set_banner(ctx.state, "error", "Usage: /select <name>", now);
                return true;
            }
            let agent = find_agent_by_name(ctx.state, &arg);
            match agent {
                None => {
                    let now = ctx.now();
                    set_banner(ctx.state, "error", format!("no agent named {}", arg), now);
                }
                Some(agent) => {
                    ctx.state.selected_agent_id = agent.def.id.clone();
                    ctx.state.tool_cursor = None;
                    ctx.state.scroll_offset = 0;
                    let now = ctx.now();
                    set_banner(
                        ctx.state,
                        "info",
                        format!("selected {} [L{}]", agent.def.name, agent.def.layer),
                        now,
                    );
                }
            }
            true
        }
        "model" => {
            if arg.is_empty() {
                match ctx.client.call("model.get", None, None) {
                    Ok(res) => {
                        apply_model_info(ctx.state, &res);
                        let model_txt = if val_truthy_opt(res.get("model")) {
                            value_to_js_string(res.get("model").unwrap())
                        } else {
                            "(none)".to_string()
                        };
                        let provider_txt = if val_truthy_opt(res.get("provider")) {
                            value_to_js_string(res.get("provider").unwrap())
                        } else {
                            "(none)".to_string()
                        };
                        let head = format!("model: {} · provider: {}", model_txt, provider_txt);
                        let tail: String = match ctx.client.call("models.list", None, None) {
                            Ok(list_res) => {
                                let list: Vec<Value> = list_res
                                    .get("models")
                                    .and_then(|v| v.as_array())
                                    .cloned()
                                    .unwrap_or_default();
                                let source = match list_res.get("source") {
                                    Some(Value::Null) | None => "?".to_string(),
                                    Some(v) => value_to_js_string(v),
                                };
                                if list.is_empty() {
                                    format!("0 models ({})", source)
                                } else {
                                    let shown: Vec<String> = list
                                        .iter()
                                        .take(5)
                                        .map(value_to_js_string)
                                        .collect();
                                    let more = if list.len() > 5 {
                                        format!(" … (+{} more)", list.len() - 5)
                                    } else {
                                        String::new()
                                    };
                                    format!(
                                        "{} models ({}): {}{}",
                                        list.len(),
                                        source,
                                        shown.join(", "),
                                        more
                                    )
                                }
                            }
                            Err(err) => {
                                let base = if val_truthy_opt(res.get("baseUrl")) {
                                    value_to_js_string(res.get("baseUrl").unwrap())
                                } else {
                                    "(no route)".to_string()
                                };
                                let src = if val_truthy_opt(res.get("source")) {
                                    value_to_js_string(res.get("source").unwrap())
                                } else {
                                    "unknown".to_string()
                                };
                                format!("{} ({}) · models unavailable: {}", base, src, error_message(&err))
                            }
                        };
                        let now = ctx.now();
                        set_banner(ctx.state, "info", format!("{} · {}", head, tail), now);
                    }
                    Err(err) => {
                        let now = ctx.now();
                        set_banner(ctx.state, "error", format!("model: {}", error_message(&err)), now);
                    }
                }
            } else {
                match ctx.client.call("model.set", Some(json!({"model": arg})), None) {
                    Ok(res) => {
                        let mut info = if res.is_object() { res.clone() } else { json!({}) };
                        let model_final = match res.get("model") {
                            Some(Value::Null) | None => arg.clone(),
                            Some(v) => value_to_js_string(v),
                        };
                        if let Some(obj) = info.as_object_mut() {
                            obj.insert("model".to_string(), Value::String(model_final.clone()));
                        }
                        apply_model_info(ctx.state, &info);
                        let extra = match res.get("detected") {
                            Some(v) if js_truthy(v) => format!(
                                " (auto-detected from {} models)",
                                value_to_js_string(v)
                            ),
                            _ => String::new(),
                        };
                        let provider_part = if val_truthy_opt(res.get("provider")) {
                            format!(" · provider {}", value_to_js_string(res.get("provider").unwrap()))
                        } else {
                            String::new()
                        };
                        let now = ctx.now();
                        set_banner(
                            ctx.state,
                            "info",
                            format!("model set to {}{}{}", model_final, provider_part, extra),
                            now,
                        );
                    }
                    Err(err) => {
                        let now = ctx.now();
                        set_banner(ctx.state, "error", format!("model: {}", error_message(&err)), now);
                    }
                }
            }
            true
        }
        "models" => {
            let providers_res = ctx.client.call("providers.list", None, None).ok();
            let params = if !arg.is_empty() {
                Some(json!({"provider": arg}))
            } else {
                None
            };
            match ctx.client.call("models.list", params, None) {
                Err(err) => {
                    let now = ctx.now();
                    set_banner(ctx.state, "error", format!("models: {}", error_message(&err)), now);
                }
                Ok(list_res) => {
                    let active: Option<Value> = providers_res
                        .as_ref()
                        .and_then(|pr| {
                            if pr.is_object() && !pr.is_array() {
                                pr.get("active").filter(|a| a.is_object()).cloned()
                            } else {
                                None
                            }
                        });
                    if let Some(active) = &active {
                        apply_model_info(ctx.state, active);
                    } else if list_res
                        .get("provider")
                        .map(|v| v.is_string())
                        .unwrap_or(false)
                    {
                        let provider = list_res.get("provider").cloned().unwrap_or(Value::Null);
                        let model = ctx
                            .state
                            .model_info
                            .as_ref()
                            .map(|m| m.model.clone())
                            .unwrap_or_default();
                        let source = list_res.get("source").cloned().unwrap_or(Value::Null);
                        apply_model_info(
                            ctx.state,
                            &json!({"provider": provider, "model": model, "source": source}),
                        );
                    }
                    let catalog_active: Value = match &active {
                        Some(a) => a.clone(),
                        None => json!({
                            "provider": ctx.state.model_info.as_ref().map(|m| m.provider.clone()).unwrap_or_default(),
                            "model": ctx.state.model_info.as_ref().map(|m| m.model.clone()).unwrap_or_default(),
                            "source": list_res.get("source").cloned().unwrap_or(Value::Null),
                        }),
                    };
                    let is_active_object = catalog_active.is_object();
                    let items = build_model_catalog(BuildModelCatalogOptions {
                        providers_res: providers_res.as_ref(),
                        models_res: Some(&list_res),
                        active: if is_active_object { Some(&catalog_active) } else { None },
                        provider_filter: if arg.is_empty() { None } else { Some(arg_s) },
                    });
                    ctx.state.model_picker = Some(open_model_picker_state(items));
                    ctx.state.palette = None;
                    ctx.state.input.clear();
                    ctx.state.input_cursor = None;
                    ctx.state.pasted_texts.clear();
                    let now = ctx.now();
                    let warning = list_res
                        .get("warning")
                        .and_then(|v| v.as_str())
                        .map(|s| s.trim().to_string())
                        .unwrap_or_default();
                    if !warning.is_empty() {
                        set_banner(ctx.state, "info", format!("models: {}", warning), now);
                    } else {
                        ctx.state.banner = None;
                    }
                }
            }
            true
        }
        "providers" => {
            match ctx.client.call("providers.list", None, None) {
                Ok(res) => {
                    let active = res.get("active").filter(|v| js_truthy(v)).cloned();
                    let names_len = res
                        .get("providers")
                        .and_then(|v| v.as_array())
                        .map(|arr| arr.len())
                        .unwrap_or(0);
                    let text = match active {
                        Some(active) => {
                            let provider = value_to_js_string(
                                active.get("provider").unwrap_or(&Value::Null),
                            );
                            let model = match active.get("model") {
                                Some(v) if js_truthy(v) => value_to_js_string(v),
                                _ => "(none)".to_string(),
                            };
                            format!(
                                "active: {} · model {} · {} providers",
                                provider, model, names_len
                            )
                        }
                        None => format!(
                            "no active provider · {} providers available (inception providers list)",
                            names_len
                        ),
                    };
                    let now = ctx.now();
                    set_banner(ctx.state, "info", text, now);
                }
                Err(err) => {
                    let now = ctx.now();
                    set_banner(
                        ctx.state,
                        "error",
                        format!("providers: {}", error_message(&err)),
                        now,
                    );
                }
            }
            true
        }
        "image" | "img" => {
            let queued = pending_attachments(ctx.state);
            let cwd = if !ctx.state.session.cwd.is_empty() {
                ctx.state.session.cwd.clone()
            } else {
                current_dir_string()
            };
            let sub = arg.to_lowercase();
            if arg.is_empty() {
                let now = ctx.now();
                let text = if queued.is_empty() {
                    "attachments (none) — usage: /image <path>".to_string()
                } else {
                    format!(
                        "attachments ({}): {}",
                        queued.len(),
                        queued
                            .iter()
                            .map(|q| image_base_name(q))
                            .collect::<Vec<_>>()
                            .join(", ")
                    )
                };
                set_banner(ctx.state, "info", text, now);
                return true;
            }
            if sub == "clear" || sub == "-" || sub == "remove" || sub == "detach" {
                ctx.state.attachments.clear();
                let stripped = strip_pasted_image_tokens(&ctx.state.input);
                if stripped != ctx.state.input {
                    ctx.state.input = stripped;
                    ctx.state.input_cursor = None;
                }
                let now = ctx.now();
                set_banner(ctx.state, "info", "cleared attachments", now);
                return true;
            }
            if sub == "rm" || sub.starts_with("rm ") {
                let target = arg.get(2..).unwrap_or("").trim().to_string();
                if target.is_empty() {
                    let now = ctx.now();
                    set_banner(ctx.state, "error", "image: usage: /image rm <path>", now);
                    return true;
                }
                let idx = queued.iter().position(|q| {
                    same_image(q, &target, &cwd)
                        || image_base_name(q) == image_base_name(&target)
                });
                let idx = match idx {
                    Some(i) => i,
                    None => {
                        let now = ctx.now();
                        set_banner(
                            ctx.state,
                            "error",
                            format!("image: not attached: {}", target),
                            now,
                        );
                        return true;
                    }
                };
                let dropped = queued[idx].clone();
                let mut remaining = queued.clone();
                remaining.remove(idx);
                ctx.state.attachments = remaining.clone();
                let next_input = remove_nth_pasted_image_token(&ctx.state.input, idx as i64);
                if next_input != ctx.state.input {
                    ctx.state.input = next_input;
                    ctx.state.input_cursor = None;
                }
                let now = ctx.now();
                set_banner(
                    ctx.state,
                    "info",
                    format!(
                        "removed {} ({}/{})",
                        image_base_name(&dropped),
                        remaining.len(),
                        MAX_ATTACHMENTS
                    ),
                    now,
                );
                return true;
            }
            let now = ctx.now();
            queue_image_attachment(ctx.state, &arg, now);
            true
        }
        "paste" => {
            let result = read_clipboard_image(None);
            let now = ctx.now();
            match result {
                Ok(path) => {
                    queue_image_attachment(ctx.state, &path, now);
                }
                Err(err) => {
                    set_banner(ctx.state, "error", format!("paste: {}", err), now);
                }
            }
            true
        }
        "recall" => {
            if arg.is_empty() {
                let now = ctx.now();
                set_banner(ctx.state, "error", "Usage: /recall <query>", now);
                return true;
            }
            let sid = ctx.session_id.clone();
            match ctx
                .client
                .call("rag.search", Some(json!({"sessionId": sid, "query": arg})), None)
            {
                Ok(res) => {
                    let now = ctx.now();
                    if rpc_failed(&res) {
                        let err = rpc_error_text(&res, "failed");
                        set_banner(ctx.state, "error", format!("recall: {}", err), now);
                        return true;
                    }
                    let mut text = res
                        .get("text")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_default();
                    if text.is_empty() {
                        let hits = res
                            .get("hits")
                            .and_then(|v| v.as_array())
                            .map(|a| a.len())
                            .unwrap_or(0);
                        let total = finite_or(res.get("total"), 0.0);
                        text = format!(
                            "recall: {} of {} archived chunk{} for \"{}\"",
                            hits,
                            js_num_to_string(total),
                            if total == 1.0 { "" } else { "s" },
                            arg
                        );
                    }
                    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
                    let one_line_text = normalized
                        .split('\n')
                        .map(|l| l.trim())
                        .filter(|l| !l.is_empty())
                        .collect::<Vec<_>>()
                        .join(" · ");
                    let clipped: String = one_line_text.chars().take(600).collect();
                    set_banner(ctx.state, "info", clipped, now);
                }
                Err(err) => {
                    let now = ctx.now();
                    if !warn_stale_daemon_rpc(ctx.state, "recall", "rag.search", &err, now) {
                        set_banner(
                            ctx.state,
                            "error",
                            format!("recall: {}", error_message(&err)),
                            now,
                        );
                    }
                }
            }
            true
        }
        "dictate" => {
            ctx.request_dictate = true;
            true
        }
        "quit" | "exit" => {
            ctx.exit_requested = true;
            true
        }
        _ => false,
    }
}

pub fn submit_input(ctx: &mut DispatchContext, raw: &str) -> bool {
    let text = raw.replace("\r\n", "\n").replace('\r', "\n");
    let text = text.trim().to_string();
    let pasted_entries = ctx.state.pasted_texts.clone();
    ctx.state.input.clear();
    ctx.state.input_cursor = None;
    ctx.state.palette = None;
    ctx.state.pasted_texts.clear();
    let attachments = pending_attachments(ctx.state);
    if text.is_empty() && attachments.is_empty() {
        return false;
    }

    if text.starts_with('/') {
        ctx.exit_requested = false;
        let handled = dispatch_slash_command(ctx, &text);
        if handled {
            return ctx.exit_requested;
        }
        let cmd = text
            .split_whitespace()
            .next()
            .filter(|s| !s.is_empty())
            .unwrap_or("/")
            .to_string();
        let now = ctx.now();
        set_banner(
            ctx.state,
            "error",
            format!(
                "Unknown command {} — type / for the command list (message not sent)",
                cmd
            ),
            now,
        );
        return false;
    }

    ctx.state.tool_cursor = None;
    ctx.state.map_focused = false;
    let root_id = ctx.state.session.root_agent_id.clone();
    if !root_id.is_empty() && ctx.state.agents.contains_key(&root_id) {
        ctx.state.selected_agent_id = root_id.clone();
    } else if ctx.state.selected_agent_id.is_empty()
        || !ctx.state.agents.contains_key(&ctx.state.selected_agent_id)
    {
        ctx.state.selected_agent_id = root_id;
    }
    ctx.state.scroll_offset = 0;

    let surface_text = if !attachments.is_empty() {
        strip_pasted_image_tokens(&text)
    } else {
        text.clone()
    };
    let normalize = |s: &str| s.replace("\r\n", "\n").replace('\r', "\n").trim().to_string();
    let display_text = normalize(&surface_text);
    let prompt_text = normalize(&expand_pasted_texts(&surface_text, Some(&pasted_entries)));

    let mut params = json!({
        "sessionId": ctx.session_id,
        "text": prompt_text,
    });
    if display_text != prompt_text {
        params["displayText"] = Value::String(display_text);
    }
    if !attachments.is_empty() {
        params["images"] = json!(attachments);
    }

    match ctx.client.call("session.prompt", Some(params), None) {
        Ok(res) => {
            if rpc_failed(&res) {
                let err = rpc_error_text(&res, "unknown error");
                let now = ctx.now();
                set_banner(ctx.state, "error", format!("prompt failed: {}", err), now);
            } else if !attachments.is_empty() {
                ctx.state.attachments.clear();
            }
        }
        Err(err) => {
            let now = ctx.now();
            if !warn_stale_daemon_rpc(ctx.state, "prompt", "image attachments", &err, now) {
                set_banner(
                    ctx.state,
                    "error",
                    format!("prompt failed: {}", error_message(&err)),
                    now,
                );
            }
        }
    }
    ctx.exit_requested
}

// ---------------------------------------------------------------------------
// Input caret + composer helpers
// ---------------------------------------------------------------------------

fn caret_chars(state: &ClientState) -> Vec<char> {
    clean_input(&state.input).chars().collect()
}

pub fn input_caret_index(state: &ClientState) -> usize {
    let len = caret_chars(state).len();
    match state.input_cursor {
        Some(raw) => raw.min(len),
        None => len,
    }
}

fn write_caret(state: &mut ClientState, index: i64, len: usize) -> bool {
    let clamped = index.clamp(0, len as i64) as usize;
    let next = if clamped >= len { None } else { Some(clamped) };
    if state.input_cursor == next {
        return false;
    }
    state.input_cursor = next;
    true
}

pub fn set_input_caret(state: &mut ClientState, index: i64) -> bool {
    let len = caret_chars(state).len();
    write_caret(state, index, len)
}

pub fn move_input_caret(state: &mut ClientState, delta: i64) -> bool {
    let len = caret_chars(state).len();
    let at = input_caret_index(state) as i64;
    write_caret(state, at + delta, len)
}

pub fn insert_into_input(state: &mut ClientState, text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let mut chars = caret_chars(state);
    let at = input_caret_index(state).min(chars.len());
    let insert: Vec<char> = text.chars().collect();
    let n = insert.len();
    chars.splice(at..at, insert);
    state.input = chars.iter().collect();
    let len = chars.len();
    write_caret(state, (at + n) as i64, len);
    sync_command_palette(state);
    true
}

pub fn insert_soft_newline(state: &mut ClientState) -> bool {
    if state.model_picker.is_some() || state.theme_picker.is_some() || state.session_picker.is_some() {
        return false;
    }
    insert_into_input(state, "\n")
}

pub fn backspace_input(state: &mut ClientState) -> bool {
    let mut chars = caret_chars(state);
    let at = input_caret_index(state);
    if at == 0 || chars.is_empty() {
        return false;
    }
    chars.remove(at - 1);
    state.input = chars.iter().collect();
    let len = chars.len();
    write_caret(state, at as i64 - 1, len);
    sync_command_palette(state);
    true
}

pub fn delete_input_at_caret(state: &mut ClientState) -> bool {
    let mut chars = caret_chars(state);
    let at = input_caret_index(state);
    if at >= chars.len() {
        return false;
    }
    chars.remove(at);
    state.input = chars.iter().collect();
    let len = chars.len();
    write_caret(state, at as i64, len);
    sync_command_palette(state);
    true
}

pub fn sanitize_paste(text: &str) -> String {
    let stripped = strip_ansi(text);
    let mut out = String::with_capacity(stripped.len());
    let chars: Vec<char> = stripped.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\r' {
            if i + 1 < chars.len() && chars[i + 1] == '\n' {
                i += 1;
            }
            out.push(' ');
        } else if c == '\n' {
            out.push(' ');
        } else {
            let cp = c as u32;
            if cp <= 0x1f || cp == 0x7f {
                if c == '\t' {
                    out.push(' ');
                }
            } else {
                out.push(c);
            }
        }
        i += 1;
    }
    out
}

fn insert_composer_token(state: &mut ClientState, token: &str) -> bool {
    let chars = caret_chars(state);
    let at = input_caret_index(state);
    let before = if at > 0 { chars.get(at - 1).copied() } else { None };
    let after = chars.get(at).copied();
    let prefix = match before {
        Some(b) if b != ' ' && b != '\n' => " ",
        _ => "",
    };
    let suffix = match after {
        Some(a) if a != ' ' && a != '\n' => " ",
        _ => "",
    };
    insert_into_input(state, &format!("{}{}{}", prefix, token, suffix))
}

pub fn insert_pasted_text(state: &mut ClientState, raw: &str) -> bool {
    if raw.is_empty() {
        return false;
    }
    if should_compress_pasted_text(raw) {
        let lines = pasted_text_line_count(raw) as i64;
        let token = format_pasted_text_token(lines);
        let text = sanitize_pasted_block(raw);
        if !insert_composer_token(state, &token) {
            return false;
        }
        state.pasted_texts.push(PastedTextEntry { token, text, lines });
        return true;
    }
    let clean = sanitize_paste(raw);
    if clean.is_empty() {
        return false;
    }
    insert_into_input(state, &clean)
}

// ---------------------------------------------------------------------------
// Terminal graphics capability + overlay
// ---------------------------------------------------------------------------

pub const GRAPHICS_PROBE_TIMEOUT_MS: u64 = 120;
pub const GRAPHICS_PROBE_QUERIES: &str = "\x1b[c\x1b[16t";

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GraphicsOverlayCap {
    pub protocol: GraphicsProtocol,
    pub cell: CellSize,
}

pub fn default_cell() -> CellSize {
    CellSize {
        width_px: DEFAULT_CELL_WIDTH_PX,
        height_px: DEFAULT_CELL_HEIGHT_PX,
    }
}

pub fn no_graphics_cap() -> GraphicsOverlayCap {
    GraphicsOverlayCap {
        protocol: GraphicsProtocol::None,
        cell: default_cell(),
    }
}

pub type MapOverlayRenderer = Arc<
    dyn Fn(&ClientState, i64, i64, GraphicsProtocol, CellSize, Option<i64>) -> String + Send + Sync,
>;

static OVERLAY_CAP: Lazy<Mutex<GraphicsOverlayCap>> = Lazy::new(|| Mutex::new(no_graphics_cap()));
static MAP_OVERLAY_RENDERER: Lazy<Mutex<Option<MapOverlayRenderer>>> = Lazy::new(|| Mutex::new(None));

pub fn current_graphics_cap() -> GraphicsOverlayCap {
    *OVERLAY_CAP.lock()
}

pub fn set_graphics_cap(protocol: GraphicsProtocol, cell: Option<CellSize>) -> GraphicsOverlayCap {
    let cap = match protocol {
        GraphicsProtocol::None => no_graphics_cap(),
        other => {
            let c = match cell {
                Some(c) if c.width_px.is_finite() && c.width_px.floor() > 0.0 && c.height_px.is_finite() && c.height_px.floor() > 0.0 => CellSize {
                    width_px: c.width_px.floor(),
                    height_px: c.height_px.floor(),
                },
                _ => default_cell(),
            };
            GraphicsOverlayCap { protocol: other, cell: c }
        }
    };
    *OVERLAY_CAP.lock() = cap;
    cap
}

pub fn set_map_overlay_renderer(fn_: Option<MapOverlayRenderer>) {
    *MAP_OVERLAY_RENDERER.lock() = fn_;
}

pub fn resolve_graphics_mode(env: &HashMap<String, String>, config_graphics: Option<&Value>) -> GraphicsMode {
    let from_env = graphics_enabled(env);
    if from_env != GraphicsMode::Auto {
        return from_env;
    }
    match config_graphics_mode(config_graphics) {
        GraphicsSetting::Off => GraphicsMode::Off,
        GraphicsSetting::Force => GraphicsMode::Force,
        GraphicsSetting::Auto => GraphicsMode::Auto,
    }
}

pub struct GraphicsProbeIo<'a> {
    pub env: Option<&'a HashMap<String, String>>,
    pub stdin_tty: bool,
    pub stdout_tty: bool,
    pub timeout_ms: Option<u64>,
    pub query: Option<&'a dyn Fn(&str, u64) -> String>,
    pub config_graphics: Option<Option<&'a Value>>,
}

pub fn probe_graphics_capability(io: &GraphicsProbeIo) -> GraphicsOverlayCap {
    let env_owned: HashMap<String, String>;
    let env = match io.env {
        Some(e) => e,
        None => {
            env_owned = std::env::vars().collect();
            &env_owned
        }
    };
    let timeout_ms = io.timeout_ms.unwrap_or(GRAPHICS_PROBE_TIMEOUT_MS);
    let cfg_owned: Option<Value>;
    let config_graphics: Option<&Value> = match io.config_graphics {
        Some(c) => c,
        None => {
            cfg_owned = read_graphics_config();
            cfg_owned.as_ref()
        }
    };
    let mode = resolve_graphics_mode(env, config_graphics);
    if mode == GraphicsMode::Off {
        return set_graphics_cap(GraphicsProtocol::None, None);
    }
    if io.query.is_none() && (!io.stdin_tty || !io.stdout_tty) {
        return set_graphics_cap(GraphicsProtocol::None, None);
    }
    let mut detector_env = env.clone();
    if mode == GraphicsMode::Force && graphics_enabled(env) == GraphicsMode::Auto {
        detector_env.insert(crate::graphics::GRAPHICS_ENV.to_string(), "1".to_string());
    }
    if mode == GraphicsMode::Force {
        let cap = detect_graphics(&detector_env, "", "", "");
        return set_graphics_cap(cap.protocol, cap.cell);
    }
    let reply = match io.query {
        Some(q) => q(GRAPHICS_PROBE_QUERIES, timeout_ms),
        None => String::new(),
    };
    let cap = detect_graphics(&detector_env, &reply, &reply, "");
    set_graphics_cap(cap.protocol, cap.cell)
}

pub fn graphics_overlay_for(
    state: &ClientState,
    width: i64,
    height: i64,
    cap: Option<GraphicsOverlayCap>,
    tick: Option<i64>,
    render: Option<&MapOverlayRenderer>,
) -> String {
    let c = cap.unwrap_or_else(current_graphics_cap);
    if c.protocol == GraphicsProtocol::None {
        return String::new();
    }
    let renderer: Option<MapOverlayRenderer> = match render {
        Some(r) => Some(r.clone()),
        None => MAP_OVERLAY_RENDERER.lock().clone(),
    };
    match renderer {
        None => String::new(),
        Some(r) => r(state, width, height, c.protocol, c.cell, tick),
    }
}

// ---------------------------------------------------------------------------
// Redraw-loop contract: idle detection + frame diffing
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct FrameWriteState {
    pub body: String,
    pub overlay: String,
    pub width: i64,
    pub height: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FrameWriteKind {
    None,
    Overlay,
    Full,
}

#[derive(Clone, Copy, Debug)]
pub struct FrameTickPlan {
    pub reencode_overlay: bool,
    pub write: FrameWriteKind,
}

pub fn frame_tick_plan(
    last: Option<&FrameWriteState>,
    body: &str,
    width: i64,
    height: i64,
    clear_first: bool,
    now: i64,
    last_overlay_at: i64,
    overlay_min_refresh_ms: i64,
) -> FrameTickPlan {
    let same_size = match last {
        Some(l) => l.width == width && l.height == height,
        None => false,
    };
    if clear_first || last.is_none() || !same_size {
        return FrameTickPlan {
            reencode_overlay: true,
            write: FrameWriteKind::Full,
        };
    }
    let last = last.unwrap();
    let due = now - last_overlay_at >= overlay_min_refresh_ms;
    if last.body != body {
        return FrameTickPlan {
            reencode_overlay: due,
            write: FrameWriteKind::Full,
        };
    }
    if !due {
        return FrameTickPlan {
            reencode_overlay: false,
            write: FrameWriteKind::None,
        };
    }
    FrameTickPlan {
        reencode_overlay: true,
        write: FrameWriteKind::Overlay,
    }
}

fn add_active_len(size: (i64, i64)) -> (i64, i64) {
    size
}

pub struct TuiOptions {
    pub session_id: String,
    pub client: Arc<RpcClient>,
    pub initial: SessionSnapshot,
}

enum StdinMsg {
    Data(Vec<u8>),
    Eof,
}

struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    fn new() -> Self {
        Utf8Decoder { pending: Vec::new() }
    }

    fn write(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    break;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    if valid > 0 {
                        if let Ok(s) = std::str::from_utf8(&self.pending[..valid]) {
                            out.push_str(s);
                        }
                    }
                    match e.error_len() {
                        Some(n) => {
                            out.push('\u{FFFD}');
                            self.pending.drain(0..valid + n);
                        }
                        None => {
                            self.pending.drain(0..valid);
                            break;
                        }
                    }
                }
            }
        }
        out
    }
}

fn term_size() -> (i64, i64) {
    match crossterm::terminal::size() {
        Ok((cols, rows)) => {
            let c = if cols > 0 { cols as i64 } else { 80 };
            let r = if rows > 0 { rows as i64 } else { 24 };
            (c.max(20), r.max(6))
        }
        Err(_) => (80, 24),
    }
}

static DA1_CHECK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[(\??)[0-9;]+c").unwrap());
static CELL_CHECK_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[\d+;\d+;\d+t").unwrap());

struct CtxOut<R> {
    result: R,
    exit: bool,
    dictate: bool,
    session_id: String,
}

struct Tui {
    state: ClientState,
    client: Arc<RpcClient>,
    session_id: String,
    exiting: bool,
    restored: bool,
    screen_active: bool,
    last_write: Option<FrameWriteState>,
    last_overlay_at: i64,
    last_overlay: String,
    parser: KeyParser,
    esc_state: EscInterruptState,
    pasting: bool,
    dict_rx: Option<mpsc::Receiver<(PreparedDictation, crate::dictation::DictationRunResult)>>,
    event_listener: Option<usize>,
    events_queue: Arc<Mutex<Vec<RpcEvent>>>,
    last_size: (i64, i64),
}

impl Tui {
    fn run_ctx<R>(&mut self, f: impl FnOnce(&mut DispatchContext) -> R) -> CtxOut<R> {
        let mut ctx = DispatchContext::new(&mut self.state, self.client.clone(), self.session_id.clone());
        let result = f(&mut ctx);
        CtxOut {
            result,
            exit: ctx.exit_requested,
            dictate: ctx.request_dictate,
            session_id: ctx.session_id.clone(),
        }
    }

    fn reset_frame_diff(&mut self) {
        self.last_write = None;
        self.last_overlay_at = 0;
        self.last_overlay.clear();
    }

    fn redraw(&mut self, clear_first: bool) {
        if self.exiting || self.restored {
            return;
        }
        let (width, height) = term_size();
        let frame = render_frame(&self.state, width, height);
        let mut lines: Vec<String> = frame.split('\n').map(|s| s.to_string()).collect();
        if lines.len() > height as usize {
            lines.truncate(height as usize);
        }
        let pad = " ".repeat(width.max(0) as usize);
        while lines.len() < height as usize {
            lines.push(pad.clone());
        }
        let body = lines.join("\r\n");

        let plan = frame_tick_plan(
            if clear_first { None } else { self.last_write.as_ref() },
            &body,
            width,
            height,
            clear_first,
            now_ms(),
            self.last_overlay_at,
            OVERLAY_MIN_REFRESH_MS,
        );
        if plan.write == FrameWriteKind::None {
            return;
        }

        let mut overlay = self.last_overlay.clone();
        if plan.reencode_overlay {
            overlay = graphics_overlay_for(
                &self.state,
                width,
                height,
                Some(current_graphics_cap()),
                Some(self.state.tick),
                None,
            );
            self.last_overlay = overlay.clone();
            self.last_overlay_at = now_ms();
        }
        let out = match plan.write {
            FrameWriteKind::Overlay => {
                format!("{}{}{}", ansi::SYNC_ON, overlay, ansi::SYNC_OFF)
            }
            _ => {
                let clear = if clear_first { ansi::CLEAR } else { "" };
                format!(
                    "{}{}{}{}{}{}",
                    clear,
                    ansi::HOME,
                    ansi::SYNC_ON,
                    body,
                    overlay,
                    ansi::SYNC_OFF
                )
            }
        };
        let mut stdout = std::io::stdout();
        let ok = stdout.write_all(out.as_bytes()).and_then(|_| stdout.flush()).is_ok();
        if ok {
            self.last_write = Some(FrameWriteState {
                body,
                overlay,
                width,
                height,
            });
        } else {
            self.last_write = None;
        }
    }

    fn cleanup(&mut self) {
        if self.restored {
            self.exiting = true;
            return;
        }
        release_keep_awake();
        cancel_dictation(Some(&mut self.state));
        self.restored = true;
        self.exiting = true;
        self.reset_frame_diff();
        if let Some(id) = self.event_listener.take() {
            self.client.remove_event_listener(id);
        }
        if std::io::stdin().is_terminal() {
            let _ = crossterm::terminal::disable_raw_mode();
        }
        win_console::restore_vt();
        if self.screen_active {
            let seq = format!(
                "{}{}{}{}{}",
                TUI_RESTORE_KEYBOARD_SEQUENCE,
                ansi::BRACKETED_PASTE_OFF,
                ansi::SHOW_CURSOR,
                ansi::ALT_SCREEN_OFF,
                ansi::RESET
            );
            let mut stdout = std::io::stdout();
            let _ = stdout.write_all(seq.as_bytes());
            let _ = stdout.flush();
            self.screen_active = false;
        }
        self.client.close();
    }

    fn submit_line(&mut self, line: &str) -> bool {
        let out = self.run_ctx(|ctx| submit_input(ctx, line));
        self.session_id = out.session_id;
        let exit = out.exit;
        if out.dictate {
            self.launch_dictation();
        }
        if !self.exiting {
            self.redraw(false);
        }
        exit
    }

    fn attach_to(&mut self, id: &str) {
        let out = self.run_ctx(|ctx| attach_session(ctx, id));
        self.session_id = out.session_id;
        if !self.exiting {
            self.redraw(false);
        }
    }

    fn interrupt(&mut self) {
        let _ = self.run_ctx(|ctx| interrupt_to_run(ctx));
        if !self.exiting {
            self.redraw(false);
        }
    }

    fn select_model(&mut self, item: &ModelPickerItem) {
        let _ = self.run_ctx(|ctx| select_model_from_picker(ctx, item));
        if !self.exiting {
            self.redraw(false);
        }
    }

    fn launch_dictation(&mut self) -> bool {
        if self.state.dictating {
            return false;
        }
        let opts = StartDictationOptions::default();
        let prep = match prepare_dictation(&opts) {
            Ok(p) => p,
            Err(_) => return false,
        };
        self.state.dictating = true;
        let now = now_ms();
        set_banner(&mut self.state, "info", DICTATION_BANNER, now);
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            let res = run_prepared(&prep);
            let _ = tx.send((prep, res));
        });
        self.dict_rx = Some(rx);
        true
    }

    fn poll_dictation(&mut self) -> bool {
        let received = match &self.dict_rx {
            Some(rx) => match rx.try_recv() {
                Ok(v) => Some(v),
                Err(mpsc::TryRecvError::Empty) => None,
                Err(mpsc::TryRecvError::Disconnected) => None,
            },
            None => return false,
        };
        let (prep, res) = match received {
            Some(v) => v,
            None => return false,
        };
        self.dict_rx = None;
        let outcome = complete_dictation(&prep, &res);
        let mut changed = false;
        if self.state.dictating {
            self.state.dictating = false;
            changed = true;
        }
        if outcome.code == Some("cancelled") {
            return changed;
        }
        if outcome.ok {
            if let Some(text) = outcome.text {
                insert_into_input(&mut self.state, &text);
                self.state.banner = None;
                changed = true;
            }
        } else {
            let reason = outcome.reason.unwrap_or_else(|| "dictation: failed".to_string());
            set_banner(&mut self.state, "error", reason, now_ms());
            changed = true;
        }
        changed
    }

    fn tick(&mut self) {
        if self.exiting {
            return;
        }
        let now = now_ms();
        let queued: Vec<RpcEvent> = {
            let mut q = self.events_queue.lock();
            q.drain(..).collect()
        };
        for ev in &queued {
            if self.exiting {
                return;
            }
            let rev = RuntimeEvent::new(&ev.event, ev.session_id.clone(), ev.data.clone());
            apply_event(&mut self.state, &rev, now);
        }
        self.poll_dictation();
        self.state.tick += 1;
        prune_links(&mut self.state, now);
        if let Some(b) = &self.state.banner {
            if now - b.ts > BANNER_TTL_MS {
                self.state.banner = None;
            }
        }
        self.state.connected = self.client.connected();
        let size = term_size();
        if size != self.last_size {
            self.last_size = size;
            self.reset_frame_diff();
            self.redraw(true);
            return;
        }
        self.redraw(false);
    }

    fn process_keys(&mut self, keys: Vec<Key>) {
        let mut needs_redraw = false;
        for key in keys {
            if self.exiting {
                return;
            }
            match key {
                Key::Text(txt) => {
                    if self.state.map_fullscreen
                        && (txt == "+" || txt == "=" || txt == "-" || txt == "0")
                    {
                        let changed = if txt == "0" {
                            let (px, py, z) = (
                                self.state.map_pan_x,
                                self.state.map_pan_y,
                                self.state.map_zoom,
                            );
                            adjust_map_viewport(&mut self.state, -px, -py, 1.0 - z)
                        } else {
                            adjust_map_viewport(
                                &mut self.state,
                                0.0,
                                0.0,
                                if txt == "-" { -0.25 } else { 0.25 },
                            )
                        };
                        if changed {
                            needs_redraw = true;
                        }
                        continue;
                    }
                    if let Some(p) = self.state.model_picker.clone() {
                        self.state.model_picker = Some(append_model_picker_query(&p, &txt));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.theme_picker.clone() {
                        self.state.theme_picker = Some(append_theme_picker_query(&p, &txt));
                        needs_redraw = true;
                        continue;
                    }
                    if insert_into_input(&mut self.state, &txt) {
                        needs_redraw = true;
                    }
                }
                Key::Paste(txt) => {
                    let clean = sanitize_paste(&txt);
                    if clean.is_empty() {
                        continue;
                    }
                    if let Some(p) = self.state.model_picker.clone() {
                        self.state.model_picker = Some(append_model_picker_query(&p, &clean));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.theme_picker.clone() {
                        self.state.theme_picker = Some(append_theme_picker_query(&p, &clean));
                        needs_redraw = true;
                        continue;
                    }
                    if try_attach_pasted_image(&mut self.state, &clean, now_ms()) {
                        needs_redraw = true;
                        continue;
                    }
                    if insert_pasted_text(&mut self.state, &txt) {
                        needs_redraw = true;
                    }
                }
                Key::Backspace => {
                    if let Some(p) = self.state.model_picker.clone() {
                        self.state.model_picker = Some(backspace_model_picker_query(&p));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.theme_picker.clone() {
                        self.state.theme_picker = Some(backspace_theme_picker_query(&p));
                        needs_redraw = true;
                        continue;
                    }
                    if backspace_input(&mut self.state) {
                        needs_redraw = true;
                    }
                }
                Key::Newline => {
                    if insert_soft_newline(&mut self.state) {
                        needs_redraw = true;
                    }
                }
                Key::Enter => {
                    if let Some(p) = self.state.model_picker.clone() {
                        let item = selected_model_item(Some(&p));
                        self.state.model_picker = None;
                        needs_redraw = true;
                        if let Some(item) = item {
                            self.select_model(&item);
                        }
                        continue;
                    }
                    if let Some(p) = self.state.theme_picker.clone() {
                        let chosen = selected_theme_item(Some(&p));
                        self.state.theme_picker = None;
                        needs_redraw = true;
                        if let Some(ch) = chosen {
                            let now = now_ms();
                            apply_theme_choice(&mut self.state, Some(&ch.id), now);
                        }
                        continue;
                    }
                    if let Some(p) = self.state.session_picker.clone() {
                        let pick_id = session_picker_enter(Some(&p));
                        self.state.session_picker = None;
                        needs_redraw = true;
                        if !pick_id.is_empty() {
                            self.attach_to(&pick_id);
                        }
                        continue;
                    }
                    let mut handled_palette = false;
                    if let Some(pal) = self.state.palette.clone() {
                        if !pal.items.is_empty() {
                            handled_palette = true;
                            if is_exact_selected_command(&self.state.input, &pal) {
                                let line = self.state.input.clone();
                                self.state.input.clear();
                                self.state.input_cursor = None;
                                self.state.palette = None;
                                needs_redraw = true;
                                self.submit_line(&line);
                            } else {
                                let input = self.state.input.clone();
                                self.state.input = complete_palette_selection(&input, &pal);
                                self.state.input_cursor = None;
                                self.state.pasted_texts.clear();
                                sync_command_palette(&mut self.state);
                                needs_redraw = true;
                            }
                        }
                    }
                    if handled_palette {
                        continue;
                    }
                    let line = self.state.input.clone();
                    self.state.input.clear();
                    self.state.input_cursor = None;
                    self.state.palette = None;
                    needs_redraw = true;
                    self.submit_line(&line);
                }
                Key::Esc => {
                    if cancel_dictation(Some(&mut self.state)) || self.state.dictating {
                        self.state.dictating = false;
                        self.state.banner = None;
                        needs_redraw = true;
                        continue;
                    }
                    if self.state.model_picker.is_some() {
                        self.state.model_picker = None;
                        needs_redraw = true;
                        continue;
                    }
                    if self.state.theme_picker.is_some() {
                        self.state.theme_picker = None;
                        needs_redraw = true;
                        continue;
                    }
                    if self.state.session_picker.is_some() {
                        self.state.session_picker = None;
                        needs_redraw = true;
                        continue;
                    }
                    if self.state.tool_cursor.is_some() && self.state.palette.is_none() {
                        self.state.tool_cursor = None;
                        needs_redraw = true;
                        continue;
                    }
                    if !self.state.input.is_empty()
                        || self.state.palette.is_some()
                        || !self.state.pasted_texts.is_empty()
                    {
                        self.state.input.clear();
                        self.state.input_cursor = None;
                        self.state.palette = None;
                        self.state.pasted_texts.clear();
                        self.esc_state = EscInterruptState { last_esc_at: None };
                        needs_redraw = true;
                        continue;
                    }
                    let (interrupted, last) =
                        esc_interrupt_step(Some(self.esc_state), now_ms(), ESC_INTERRUPT_WINDOW_MS);
                    self.esc_state = EscInterruptState { last_esc_at: last };
                    if interrupted {
                        self.interrupt();
                    }
                }
                Key::Tab { shift } => {
                    if self.state.model_picker.is_some() || self.state.theme_picker.is_some() {
                        continue;
                    }
                    if let Some(pal) = self.state.palette.clone() {
                        if !pal.items.is_empty() {
                            let input = self.state.input.clone();
                            self.state.input = complete_palette_selection(&input, &pal);
                            self.state.input_cursor = None;
                            self.state.pasted_texts.clear();
                            sync_command_palette(&mut self.state);
                            needs_redraw = true;
                        }
                        continue;
                    }
                    if self.state.session_picker.is_some() {
                        continue;
                    }
                    if shift {
                        cycle_agent(&mut self.state, -1, false);
                    } else {
                        switch_pane(&mut self.state);
                    }
                    needs_redraw = true;
                }
                Key::Up => {
                    if self.state.map_fullscreen
                        && adjust_map_viewport(&mut self.state, 0.0, -3.0, 0.0)
                    {
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.model_picker.clone() {
                        self.state.model_picker = Some(move_model_picker(&p, -1));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.theme_picker.clone() {
                        self.state.theme_picker = Some(move_theme_picker(&p, -1));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.session_picker.clone() {
                        self.state.session_picker = Some(move_session_picker(&p, -1));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(pal) = self.state.palette.clone() {
                        if !pal.items.is_empty() {
                            self.state.palette = Some(move_palette_selection(&pal, -1));
                            needs_redraw = true;
                        }
                        continue;
                    }
                    if navigate_pane(&mut self.state, -1) {
                        needs_redraw = true;
                    }
                }
                Key::Down => {
                    if self.state.map_fullscreen
                        && adjust_map_viewport(&mut self.state, 0.0, 3.0, 0.0)
                    {
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.model_picker.clone() {
                        self.state.model_picker = Some(move_model_picker(&p, 1));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.theme_picker.clone() {
                        self.state.theme_picker = Some(move_theme_picker(&p, 1));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(p) = self.state.session_picker.clone() {
                        self.state.session_picker = Some(move_session_picker(&p, 1));
                        needs_redraw = true;
                        continue;
                    }
                    if let Some(pal) = self.state.palette.clone() {
                        if !pal.items.is_empty() {
                            self.state.palette = Some(move_palette_selection(&pal, 1));
                            needs_redraw = true;
                        }
                        continue;
                    }
                    if navigate_pane(&mut self.state, 1) {
                        needs_redraw = true;
                    }
                }
                Key::PgUp => {
                    let page = (term_size().1 / 2).max(1);
                    if scroll_transcript(&mut self.state, page) {
                        needs_redraw = true;
                    }
                }
                Key::PgDn => {
                    let page = (term_size().1 / 2).max(1);
                    if scroll_transcript(&mut self.state, -page) {
                        needs_redraw = true;
                    }
                }
                Key::Left => {
                    if self.state.map_fullscreen
                        && adjust_map_viewport(&mut self.state, -5.0, 0.0, 0.0)
                    {
                        needs_redraw = true;
                        continue;
                    }
                    if self.state.session_picker.is_some()
                        || self.state.model_picker.is_some()
                        || self.state.theme_picker.is_some()
                    {
                        continue;
                    }
                    if move_input_caret(&mut self.state, -1) {
                        needs_redraw = true;
                    }
                }
                Key::Right => {
                    if self.state.map_fullscreen
                        && adjust_map_viewport(&mut self.state, 5.0, 0.0, 0.0)
                    {
                        needs_redraw = true;
                        continue;
                    }
                    if self.state.session_picker.is_some()
                        || self.state.model_picker.is_some()
                        || self.state.theme_picker.is_some()
                    {
                        continue;
                    }
                    if move_input_caret(&mut self.state, 1) {
                        needs_redraw = true;
                    }
                }
                Key::Home => {
                    if self.state.session_picker.is_some()
                        || self.state.model_picker.is_some()
                        || self.state.theme_picker.is_some()
                    {
                        continue;
                    }
                    if set_input_caret(&mut self.state, 0) {
                        needs_redraw = true;
                    }
                }
                Key::End => {
                    if self.state.session_picker.is_some()
                        || self.state.model_picker.is_some()
                        || self.state.theme_picker.is_some()
                    {
                        continue;
                    }
                    if set_input_caret(&mut self.state, 9_007_199_254_740_991) {
                        needs_redraw = true;
                    }
                }
                Key::Delete => {
                    if self.state.session_picker.is_some()
                        || self.state.model_picker.is_some()
                        || self.state.theme_picker.is_some()
                    {
                        continue;
                    }
                    if delete_input_at_caret(&mut self.state) {
                        needs_redraw = true;
                    }
                }
                Key::Ctrl(k) => {
                    if (k == "e" || k == "b")
                        && (self.state.model_picker.is_some()
                            || self.state.theme_picker.is_some()
                            || self.state.session_picker.is_some()
                            || self.state.palette.is_some())
                    {
                        continue;
                    }
                    match k {
                        "c" => {
                            self.cleanup();
                            return;
                        }
                        "u" => {
                            if let Some(p) = self.state.model_picker.clone() {
                                self.state.model_picker =
                                    Some(set_model_picker_query(&p, ""));
                                needs_redraw = true;
                            } else if let Some(p) = self.state.theme_picker.clone() {
                                self.state.theme_picker =
                                    Some(set_theme_picker_query(&p, ""));
                                needs_redraw = true;
                            } else {
                                let had_images = !pending_attachments(&self.state).is_empty();
                                if clear_composer(&mut self.state) {
                                    if had_images {
                                        set_banner(
                                            &mut self.state,
                                            "info",
                                            "cleared attachments",
                                            now_ms(),
                                        );
                                    }
                                    needs_redraw = true;
                                }
                            }
                        }
                        "l" => self.redraw(true),
                        "b" => {
                            toggle_map_visibility(&mut self.state);
                            needs_redraw = true;
                        }
                        "e" => {
                            if inspect_tool(&mut self.state, 0) {
                                needs_redraw = true;
                            }
                        }
                        "t" => {
                            toggle_collapsed(&mut self.state);
                            needs_redraw = true;
                        }
                        "a" => {
                            toggle_map_fullscreen(&mut self.state);
                            needs_redraw = true;
                        }
                        "n" => {
                            let next = next_session_tab(&self.state, 1);
                            if !next.is_empty() {
                                needs_redraw = true;
                                self.attach_to(&next);
                            }
                        }
                        "g" => {
                            if self.launch_dictation() {
                                needs_redraw = true;
                            }
                        }
                        "v" => {
                            if !self.pasting {
                                self.pasting = true;
                                needs_redraw = true;
                                let now = now_ms();
                                set_banner(
                                    &mut self.state,
                                    "info",
                                    READING_CLIPBOARD_BANNER,
                                    now,
                                );
                                self.redraw(false);
                                paste_clipboard(&mut self.state, &PasteClipboardOptions::new());
                                self.pasting = false;
                                needs_redraw = true;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        if needs_redraw && !self.exiting {
            self.redraw(false);
        }
    }
}

#[cfg(windows)]
mod win_console {
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{
        GetConsoleMode, GetStdHandle, SetConsoleMode, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT,
        ENABLE_PROCESSED_INPUT, ENABLE_VIRTUAL_TERMINAL_INPUT,
        ENABLE_VIRTUAL_TERMINAL_PROCESSING, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };

    static SAVED_IN: AtomicU32 = AtomicU32::new(u32::MAX);
    static SAVED_OUT: AtomicU32 = AtomicU32::new(u32::MAX);

    /// Put the Windows console into the same mode Bun/libuv's raw mode uses:
    /// line/echo/processed input off plus virtual-terminal input so key presses
    /// (including arrows and function keys) arrive as VT sequences, and
    /// virtual-terminal processing on the output so ANSI frames render.
    /// crossterm's enable_raw_mode only clears the input bits; it never enables
    /// the VT flags, which leaves the byte reader with no usable keyboard input.
    pub fn enable_vt() {
        unsafe {
            let hin = GetStdHandle(STD_INPUT_HANDLE);
            if !hin.is_null() && hin != INVALID_HANDLE_VALUE {
                let mut mode: u32 = 0;
                if GetConsoleMode(hin, &mut mode) != 0 {
                    SAVED_IN.store(mode, Ordering::SeqCst);
                    let raw = (mode
                        & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT))
                        | ENABLE_VIRTUAL_TERMINAL_INPUT;
                    SetConsoleMode(hin, raw);
                }
            }
            let hout = GetStdHandle(STD_OUTPUT_HANDLE);
            if !hout.is_null() && hout != INVALID_HANDLE_VALUE {
                let mut mode: u32 = 0;
                if GetConsoleMode(hout, &mut mode) != 0 {
                    SAVED_OUT.store(mode, Ordering::SeqCst);
                    SetConsoleMode(hout, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
                }
            }
        }
    }

    pub fn restore_vt() {
        unsafe {
            let saved_in = SAVED_IN.swap(u32::MAX, Ordering::SeqCst);
            if saved_in != u32::MAX {
                let hin = GetStdHandle(STD_INPUT_HANDLE);
                if !hin.is_null() && hin != INVALID_HANDLE_VALUE {
                    SetConsoleMode(hin, saved_in);
                }
            }
            let saved_out = SAVED_OUT.swap(u32::MAX, Ordering::SeqCst);
            if saved_out != u32::MAX {
                let hout = GetStdHandle(STD_OUTPUT_HANDLE);
                if !hout.is_null() && hout != INVALID_HANDLE_VALUE {
                    SetConsoleMode(hout, saved_out);
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod win_console {
    pub fn enable_vt() {}
    pub fn restore_vt() {}
}

pub fn run_tui(opts: TuiOptions) {
    let session_id = opts.session_id.clone();
    let client = opts.client.clone();
    let mut state = create_client_state(&opts.initial);
    state.connected = client.connected();
    seed_theme_from_config(&mut state);

    let stdin_tty = std::io::stdin().is_terminal();
    let stdout_tty = std::io::stdout().is_terminal();

    if stdin_tty {
        let _ = crossterm::terminal::enable_raw_mode();
    }
    win_console::enable_vt();

    let (tx, rx) = mpsc::channel::<StdinMsg>();
    let reader_tx = tx.clone();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin();
        let mut buf = [0u8; 4096];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) => {
                    let _ = reader_tx.send(StdinMsg::Eof);
                    break;
                }
                Ok(n) => {
                    if reader_tx.send(StdinMsg::Data(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(_) => {
                    let _ = reader_tx.send(StdinMsg::Eof);
                    break;
                }
            }
        }
    });

    // Graphics capability probe, BEFORE the alt screen.
    let env: HashMap<String, String> = std::env::vars().collect();
    let config_graphics = read_graphics_config();
    let mode = resolve_graphics_mode(&env, config_graphics.as_ref());
    if mode == GraphicsMode::Off || !stdin_tty || !stdout_tty {
        set_graphics_cap(GraphicsProtocol::None, None);
    } else if mode == GraphicsMode::Force {
        let mut detector_env = env.clone();
        if graphics_enabled(&env) == GraphicsMode::Auto {
            detector_env.insert(crate::graphics::GRAPHICS_ENV.to_string(), "1".to_string());
        }
        let cap = detect_graphics(&detector_env, "", "", "");
        set_graphics_cap(cap.protocol, cap.cell);
    } else {
        let mut detector_env = env.clone();
        if graphics_enabled(&env) == GraphicsMode::Auto {
            detector_env = env.clone();
        }
        let mut out = std::io::stdout();
        let _ = out.write_all(GRAPHICS_PROBE_QUERIES.as_bytes());
        let _ = out.flush();
        let deadline = Instant::now() + Duration::from_millis(GRAPHICS_PROBE_TIMEOUT_MS);
        let mut buf = String::new();
        loop {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            match rx.recv_timeout(deadline - now) {
                Ok(StdinMsg::Data(bytes)) => {
                    buf.push_str(&String::from_utf8_lossy(&bytes));
                    if DA1_CHECK_RE.is_match(&buf) && CELL_CHECK_RE.is_match(&buf) {
                        break;
                    }
                }
                Ok(StdinMsg::Eof) => break,
                Err(_) => break,
            }
        }
        let cap = detect_graphics(&detector_env, &buf, &buf, "");
        set_graphics_cap(cap.protocol, cap.cell);
    }

    acquire_keep_awake();

    let mut screen_active = false;
    if stdout_tty {
        let seq = format!(
            "{}{}{}{}{}{}",
            TUI_INIT_SEQUENCE,
            ansi::ALT_SCREEN_ON,
            ansi::HIDE_CURSOR,
            ansi::BRACKETED_PASTE_ON,
            ansi::CLEAR,
            ansi::HOME
        );
        let mut out = std::io::stdout();
        let _ = out.write_all(seq.as_bytes());
        let _ = out.flush();
        screen_active = true;
    }

    let events_queue: Arc<Mutex<Vec<RpcEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let listener_id = client.on_event({
        let q = events_queue.clone();
        move |ev: &RpcEvent| {
            q.lock().push(ev.clone());
        }
    });

    let mut tui = Tui {
        state,
        client: client.clone(),
        session_id,
        exiting: false,
        restored: false,
        screen_active,
        last_write: None,
        last_overlay_at: 0,
        last_overlay: String::new(),
        parser: KeyParser::new(),
        esc_state: EscInterruptState::default(),
        pasting: false,
        dict_rx: None,
        event_listener: Some(listener_id),
        events_queue,
        last_size: term_size(),
    };

    tui.redraw(true);

    // Fetch active provider/model once so the prompt bar shows the badge.
    let refreshed = tui.run_ctx(|ctx| refresh_model_info(ctx));
    tui.session_id = refreshed.session_id;
    if refreshed.result && !tui.exiting {
        tui.redraw(false);
    }

    // Warn (non-fatal) if the daemon is older than this CLI.
    if let Ok(ping) = tui.client.call("ping", Some(json!({})), Some(800)) {
        if !tui.exiting {
            let raw = match ping.get("version") {
                Some(v) => value_to_js_string(v),
                None => String::new(),
            };
            let trimmed = raw.trim();
            let dv = trimmed
                .strip_prefix('v')
                .or_else(|| trimmed.strip_prefix('V'))
                .unwrap_or(trimmed)
                .to_string();
            if !dv.is_empty() && is_older_version(&dv, VERSION) {
                tui.state.daemon_outdated = true;
                tui.state.daemon_version = Some(dv.clone());
                let now = now_ms();
                set_banner(
                    &mut tui.state,
                    "info",
                    format!(
                        "daemon v{} is older than this CLI v{} — restart inception to enable new commands",
                        dv, VERSION
                    ),
                    now,
                );
                tui.redraw(false);
            }
        }
    }

    let mut decoder = Utf8Decoder::new();
    let mut next_tick = Instant::now() + Duration::from_millis(TICK_MS);
    let mut esc_flush_at: Option<Instant> = None;

    loop {
        if tui.exiting {
            break;
        }
        let now_i = Instant::now();
        let mut deadline = next_tick;
        if let Some(t) = esc_flush_at {
            if t < deadline {
                deadline = t;
            }
        }
        let wait = deadline.saturating_duration_since(now_i);
        match rx.recv_timeout(wait) {
            Ok(StdinMsg::Data(bytes)) => {
                if tui.exiting {
                    break;
                }
                esc_flush_at = None;
                let text = decoder.write(&bytes);
                if !text.is_empty() {
                    let keys = tui.parser.feed(&text);
                    if !keys.is_empty() {
                        tui.process_keys(keys);
                    }
                    if !tui.exiting && tui.parser.has_pending_escape() {
                        esc_flush_at = Some(Instant::now() + Duration::from_millis(ESC_FLUSH_MS));
                    }
                }
            }
            Ok(StdinMsg::Eof) => {
                tui.cleanup();
                break;
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                tui.cleanup();
                break;
            }
        }
        if tui.exiting {
            break;
        }
        if let Some(t) = esc_flush_at {
            if Instant::now() >= t {
                esc_flush_at = None;
                let flushed = tui.parser.flush();
                if !flushed.is_empty() {
                    tui.process_keys(flushed);
                }
            }
        }
        if tui.exiting {
            break;
        }
        if Instant::now() >= next_tick {
            next_tick = Instant::now() + Duration::from_millis(TICK_MS);
            tui.tick();
        }
    }

    if !tui.restored {
        tui.cleanup();
    }
}

/// The TUI's exported help constant's slash-command list (kept for parity with `export { SLASH_COMMANDS }`).
pub fn slash_command_names() -> Vec<&'static str> {
    SLASH_COMMANDS.iter().map(|c| c.name).collect()
}
