//! Pure, deterministic ANSI frame renderer for the INCEPTION TUI. Mirrors src/render.ts at v0.1.20.

use std::cell::RefCell;
use std::collections::HashSet;

use crate::borderfx::{decorate_frame_border, BorderFxOptions};
use crate::format::ansi::{BOLD, DIM, ITALIC, RESET};
use crate::format::{
    bg, char_width, fg, format_short_clock, one_line, plain_width, str_width, strip_ansi,
    truncate_ansi, truncate_plain, wrap_text,
};
use crate::logo::{CAT_FACE_ONE_LINE, CAT_FACE_ONE_LINE_WIDTH, LOGO_PINK};
use crate::mapview::{render_family_tree, MapOptions, MapRole, MapRow};
use crate::markdown::markdown_lines;
use crate::menu::{render_menu, MenuItem, MenuRoles, MenuSpec};
use crate::modelpick::{clamp_model_picker_selection, visible_model_items};
use crate::paste::count_pasted_image_tokens;
use crate::theme::{get_theme, resolve_theme_id, Theme, ThemeRoles, DEFAULT_THEME_ID};
use crate::tree::{status_glyph, status_label};
use crate::types::{
    ActiveModelInfo, AgentDef, AgentSnapshot, AgentStatus, ClientState, LinkState, LogEntry, LogType,
    PendingStream, ThemePickerItem, ThemePickerState,
};

// ---------------------------------------------------------------------------
// Active theme roles (thread-local publication, like the TS module variable)
// ---------------------------------------------------------------------------

thread_local! {
    static CUR_ROLES: RefCell<ThemeRoles> = RefCell::new(get_theme(Some(DEFAULT_THEME_ID)).roles);
    static CUR_THEME_ID: RefCell<&'static str> = RefCell::new(DEFAULT_THEME_ID);
}

fn roles() -> ThemeRoles {
    CUR_ROLES.with(|c| *c.borrow())
}

fn theme_id() -> &'static str {
    CUR_THEME_ID.with(|c| *c.borrow())
}

fn set_current(r: ThemeRoles, id: &'static str) {
    CUR_ROLES.with(|c| *c.borrow_mut() = r);
    CUR_THEME_ID.with(|c| *c.borrow_mut() = id);
}

pub fn state_theme(state: &ClientState) -> &'static Theme {
    get_theme(Some(resolve_theme_id(state.theme.as_deref())))
}

pub fn state_roles(state: &ClientState) -> ThemeRoles {
    state_theme(state).roles
}

pub fn is_working_state(state: &ClientState) -> bool {
    if state
        .agents
        .values()
        .any(|a| a.def.status == AgentStatus::Running || a.def.status == AgentStatus::Queued)
    {
        return true;
    }
    state
        .pending
        .values()
        .any(|p| !p.content.is_empty() || !p.reasoning.is_empty())
}

pub fn is_default_theme(state: &ClientState) -> bool {
    state_theme(state).id == DEFAULT_THEME_ID
}

// ---------------------------------------------------------------------------
// Palette, layout constants & small helpers
// ---------------------------------------------------------------------------

const CONVERSATION_SPLIT: f64 = 0.66;
const INPUT_MAX_LINES: i64 = 4;
const COLLAPSED_ARGS_W: i64 = 26;
const COLLAPSED_RESULT_W: i64 = 56;
const INPUT_PROMPT_W: i64 = 3;
const BAR: &str = "▌ ";
const BAR_W: i64 = 2;
const STREAM_CURSOR: &str = "▍";
const INPUT_CURSOR: &str = "█";
const FALLBACK_LAYER_RAMP: [u8; 6] = [255, 111, 110, 109, 103, 60];

fn pc(s: &str) -> i64 {
    plain_width(s) as i64
}

fn sw(s: &str) -> i64 {
    str_width(s) as i64
}

fn layer_ramp() -> [u8; 6] {
    roles().layer
}

fn layer_color(layer: i64) -> u8 {
    let r = roles();
    let ramp = r.layer;
    if layer < 0 {
        return r.muted;
    }
    ramp.get(layer as usize)
        .copied()
        .unwrap_or_else(|| *ramp.last().unwrap_or(&60))
}

fn logo_ramp() -> Vec<u8> {
    let ramp = layer_ramp();
    if ramp.len() >= 5 {
        vec![ramp[2], ramp[1], ramp[3], ramp[4]]
    } else {
        LOGO_PINK.to_vec()
    }
}

fn logo_tone(i: usize) -> u8 {
    let ramp = logo_ramp();
    ramp.get(i)
        .copied()
        .unwrap_or_else(|| ramp.first().copied().unwrap_or_else(|| roles().accent))
}

fn stream_cursor_color() -> u8 {
    roles().accent
}

fn tick_of(state: &ClientState) -> i64 {
    state.tick
}

fn anim_phase(tick: i64, period: i64, offset: i64) -> i64 {
    let p = period.max(1);
    (((tick + offset) % p) + p) % p
}

fn cycle_color(tick: i64, colors: &[u8], offset: i64) -> u8 {
    if colors.is_empty() {
        return roles().muted;
    }
    let idx = (anim_phase(tick, colors.len() as i64, offset) % colors.len() as i64) as usize;
    colors[idx]
}

fn status_color(status: AgentStatus, _tick: i64) -> u8 {
    let r = roles();
    match status {
        AgentStatus::Running => r.ok,
        AgentStatus::Queued => r.warn,
        AgentStatus::Error => r.error,
        AgentStatus::Cancelled => r.muted,
        AgentStatus::Idle => idle_grey(),
    }
}

fn grey_step(base: i64, offset: i64) -> u8 {
    (base + offset).max(16).min(255) as u8
}

fn idle_grey() -> u8 {
    grey_step(roles().muted as i64, 1)
}

fn hint_grey() -> u8 {
    grey_step(roles().muted as i64, -2)
}

fn hint_key_grey() -> u8 {
    if light_ink() {
        roles().text
    } else {
        grey_step(roles().text_dim as i64, -5)
    }
}

fn task_grey() -> u8 {
    grey_step(roles().muted as i64, -1)
}

fn talking_bg() -> u8 {
    grey_step(roles().selection_bg as i64, -1)
}

const CUBE_STEPS: [f64; 6] = [0.0, 95.0, 135.0, 175.0, 215.0, 255.0];

fn palette_rgb(index: u8) -> (f64, f64, f64) {
    let c = index as i64;
    if c >= 232 {
        let v = (8 + 10 * (c - 232)) as f64;
        return (v, v, v);
    }
    if c >= 16 {
        let cube = c - 16;
        let r = cube / 36;
        let g = (cube % 36) / 6;
        let b = cube % 6;
        return (
            CUBE_STEPS[r as usize],
            CUBE_STEPS[g as usize],
            CUBE_STEPS[b as usize],
        );
    }
    (0.0, 0.0, 0.0)
}

fn snap_cube_step(v: f64) -> f64 {
    let mut best = CUBE_STEPS[0];
    let mut best_d = f64::INFINITY;
    for s in CUBE_STEPS {
        let d = (s - v).abs();
        if d < best_d {
            best_d = d;
            best = s;
        }
    }
    best
}

fn cube_index(rgb: (f64, f64, f64)) -> u8 {
    let idx = |v: f64| CUBE_STEPS.iter().position(|s| *s == snap_cube_step(v)).unwrap_or(0) as i64;
    let r = idx(rgb.0);
    let g = idx(rgb.1);
    let b = idx(rgb.2);
    (16 + 36 * r + 6 * g + b) as u8
}

fn error_panel_bg() -> u8 {
    let (r, g, b) = palette_rgb(roles().error);
    cube_index((r * 0.6, g * 0.6, b * 0.6))
}

fn info_panel_bg() -> u8 {
    grey_step(roles().selection_bg as i64, 1)
}

fn relative_luminance(index: u8) -> f64 {
    let (r, g, b) = palette_rgb(index);
    let lin = |v: f64| -> f64 {
        let s = v / 255.0;
        if s <= 0.03928 {
            s / 12.92
        } else {
            ((s + 0.055) / 1.055).powf(2.4)
        }
    };
    0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

fn contrast_ratio(a: u8, b: u8) -> f64 {
    let la = relative_luminance(a);
    let lb = relative_luminance(b);
    let hi = la.max(lb);
    let lo = la.min(lb);
    (hi + 0.05) / (lo + 0.05)
}

fn band_ink(band: u8) -> u8 {
    let fg_idx = roles().selection_fg;
    let bg_idx = roles().selection_bg;
    if contrast_ratio(fg_idx, band) >= contrast_ratio(bg_idx, band) {
        fg_idx
    } else {
        bg_idx
    }
}

const BAND_MIN_CONTRAST: f64 = 3.0;

fn readable_on(preferred: u8, band: u8) -> u8 {
    if contrast_ratio(preferred, band) >= BAND_MIN_CONTRAST {
        preferred
    } else {
        band_ink(band)
    }
}

fn speaker_bar(kind: &str) -> Vec<String> {
    let r = roles();
    let role = match kind {
        "user" => r.user,
        "assistant" => r.assistant,
        "message_in" => r.message_in,
        _ => r.message_out,
    };
    vec![BOLD.to_string(), fg(role)]
}

// ---------------------------------------------------------------------------
// Text cleaning
// ---------------------------------------------------------------------------

fn clean(s: &str) -> String {
    crate::menu::clean(s)
}

fn clean_multiline(s: &str) -> String {
    let stripped = strip_ansi(s);
    let mut out = String::with_capacity(stripped.len());
    let mut chars = stripped.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
            continue;
        }
        if c == '\t' {
            out.push_str("  ");
            continue;
        }
        let cp = c as u32;
        let drop = cp <= 0x08
            || cp == 0x0b
            || cp == 0x0c
            || (0x0e..=0x1a).contains(&cp)
            || (0x1c..=0x1f).contains(&cp)
            || cp == 0x7f;
        if drop {
            continue;
        }
        out.push(c);
    }
    out
}

pub fn clean_input(s: &str) -> String {
    clean(s)
}

fn single_line(s: &str) -> String {
    clean(s)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn prune(text: &str, max_w: i64) -> String {
    truncate_plain(&clean(text), max_w.max(1), "…")
}

fn safe_clock(ts: i64) -> String {
    format_short_clock(if ts.abs() < 8_640_000_000_000_000 { ts } else { 0 })
}

// ---------------------------------------------------------------------------
// ANSI line composition
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Seg {
    text: String,
    codes: Vec<String>,
}

fn seg(text: impl Into<String>, codes: Vec<String>) -> Seg {
    Seg {
        text: text.into(),
        codes,
    }
}

fn render_segs(segs: &[Seg], base: &str) -> String {
    let mut out = String::from(base);
    for s in segs {
        if s.text.is_empty() {
            continue;
        }
        for c in &s.codes {
            out.push_str(c);
        }
        out.push_str(&s.text);
        out.push_str(RESET);
        out.push_str(base);
    }
    out
}

fn paint(text: &str, codes: &[String], base: &str) -> String {
    let mut out = String::new();
    for c in codes {
        out.push_str(c);
    }
    out.push_str(text);
    out.push_str(RESET);
    out.push_str(base);
    out
}

fn fit_line(s: &str, width: i64) -> String {
    if width <= 0 {
        return String::new();
    }
    let w = sw(s);
    if w > width {
        let t = truncate_ansi(s, width, "…");
        let tw = sw(&t);
        let mut out = t;
        if tw < width {
            out.push_str(&" ".repeat((width - tw) as usize));
        }
        out.push_str(RESET);
        return out;
    }
    if w == width {
        let mut out = s.to_string();
        out.push_str(RESET);
        return out;
    }
    let mut out = s.to_string();
    out.push_str(&" ".repeat((width - w) as usize));
    out.push_str(RESET);
    out
}

fn two_sides(left: &str, right: &str, w: i64, left_first: bool) -> String {
    let lw = sw(left);
    let rw = sw(right);
    if rw == 0 {
        return left.to_string();
    }
    if lw + rw + 2 <= w {
        return format!(
            "{}{}{}",
            left,
            " ".repeat((w - lw - rw) as usize),
            right
        );
    }
    if left_first {
        return left.to_string();
    }
    let avail = w - rw - 2;
    if avail >= 6 {
        let t = truncate_ansi(left, avail, "…");
        let tw = sw(&t);
        return format!(
            "{}{}  {}",
            t,
            " ".repeat((avail - tw).max(0) as usize),
            right
        );
    }
    left.to_string()
}

fn title_with_rights(left: &str, rights: &[String], w: i64) -> String {
    let lw = sw(left);
    for right in rights {
        let rw = sw(right);
        if rw > 0 && lw + rw + 1 <= w {
            return format!(
                "{}{}{}",
                left,
                " ".repeat((w - lw - rw) as usize),
                right
            );
        }
    }
    left.to_string()
}

fn segs_width(segs: &[Seg]) -> i64 {
    let mut w = 0;
    for s in segs {
        w += pc(&s.text);
    }
    w
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

fn render_header(state: &ClientState, w: i64, split_col: Option<i64>) -> String {
    let title = one_line(&clean(&state.session.title), 40, "…");
    let tick = tick_of(state);
    let r = roles();

    let head_segs: Vec<Seg> = vec![
        seg(
            CAT_FACE_ONE_LINE,
            vec![BOLD.to_string(), fg(cycle_color(tick, &logo_ramp(), 0))],
        ),
        seg(" ", Vec::new()),
        seg(
            "INCEPTION",
            vec![BOLD.to_string(), fg(r.brand)],
        ),
    ];
    let mut title_segs: Vec<Seg> = Vec::new();
    if !title.is_empty() {
        title_segs.push(seg(" · ", vec![fg(r.faint)]));
        title_segs.push(seg(title, vec![fg(r.text)]));
    }
    let right_segs: Vec<Seg> = if state.connected {
        vec![seg(" /help ", vec![fg(hint_key_grey())])]
    } else {
        vec![seg(" ○ offline ", vec![fg(r.error)])]
    };
    let mut left_with: Vec<Seg> = Vec::new();
    left_with.push(seg(" ", Vec::new()));
    left_with.extend(head_segs.clone());
    left_with.extend(title_segs);
    left_with.push(seg(" ", Vec::new()));
    let mut left_without: Vec<Seg> = Vec::new();
    left_without.push(seg(" ", Vec::new()));
    left_without.extend(head_segs);
    left_without.push(seg(" ", Vec::new()));
    let inner = (w - 2).max(0);
    let lw_with = segs_width(&left_with);
    let lw_without = segs_width(&left_without);
    let rw = segs_width(&right_segs);
    if lw_with + rw + 1 <= inner {
        return compose_border(&left_with, &right_segs, w, "╭", "╮", split_col);
    }
    if lw_without + rw + 1 <= inner {
        return compose_border(&left_without, &right_segs, w, "╭", "╮", split_col);
    }
    compose_border(&left_without, &[], w, "╭", "╮", split_col)
}

// ---------------------------------------------------------------------------
// Conversation pane helpers
// ---------------------------------------------------------------------------

const TS_WIDTH: i64 = 6;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TruncStyle {
    Ellipsis,
    MoreLines,
}

struct BlockOpts {
    w: i64,
    show_ts: bool,
    ts: i64,
    bar: Option<Vec<String>>,
    first_prefix: Vec<Seg>,
    cont_indent: i64,
    text: String,
    text_codes: Vec<String>,
    max_lines: Option<i64>,
    body_cap: Option<i64>,
    trunc: Option<TruncStyle>,
    suffix: Option<Vec<Seg>>,
}

impl BlockOpts {
    fn new(
        w: i64,
        show_ts: bool,
        ts: i64,
        first_prefix: Vec<Seg>,
        text: String,
        text_codes: Vec<String>,
    ) -> Self {
        BlockOpts {
            w,
            show_ts,
            ts,
            bar: None,
            first_prefix,
            cont_indent: 2,
            text,
            text_codes,
            max_lines: None,
            body_cap: None,
            trunc: None,
            suffix: None,
        }
    }
}

fn collapse_to_one_line(text: &str, wrap_w: i64, trunc: TruncStyle) -> String {
    let wrapped = wrap_text(text, wrap_w);
    if wrapped.len() <= 1 {
        return wrapped.first().cloned().unwrap_or_default();
    }
    let hidden = wrapped.len() as i64 - 1;
    let marker = match trunc {
        TruncStyle::Ellipsis => " …".to_string(),
        TruncStyle::MoreLines => format!(" … (+{} more lines)", hidden),
    };
    let mw = pc(&marker);
    let first = wrapped.first().cloned().unwrap_or_default();
    if mw + 8 > wrap_w {
        let bare = "…";
        let w1 = (wrap_w - pc(bare)).max(1);
        return format!("{}{}", truncate_plain(&first, w1, ""), bare);
    }
    format!("{}{}", truncate_plain(&first, wrap_w - mw, ""), marker)
}

fn body_from_plain(
    text: &str,
    wrap_w: i64,
    max_lines: Option<i64>,
    trunc: TruncStyle,
    text_codes: &[String],
) -> Vec<Vec<Seg>> {
    if max_lines == Some(1) {
        return vec![vec![seg(
            collapse_to_one_line(text, wrap_w, trunc),
            text_codes.to_vec(),
        )]];
    }
    let mut wrapped = wrap_text(text, wrap_w);
    if let Some(m) = max_lines {
        if m > 1 && wrapped.len() as i64 > m {
            let keep = (m - 1).max(0) as usize;
            let hidden = wrapped.len() as i64 - keep as i64;
            wrapped.truncate(keep);
            wrapped.push(format!("… (+{} more lines)", hidden));
        }
    }
    if wrapped.is_empty() {
        wrapped.push(String::new());
    }
    wrapped
        .into_iter()
        .map(|l| vec![seg(l, text_codes.to_vec())])
        .collect()
}

fn light_ink() -> bool {
    theme_id() == "light" || theme_id() == "daylight"
}

fn body_from_markdown(text: &str, wrap_w: i64, fallback_codes: &[String]) -> Vec<Vec<Seg>> {
    let raw = markdown_lines(text, wrap_w);
    let mut lines: Vec<Vec<Seg>> = Vec::new();
    for line in raw {
        let mut segs: Vec<Seg> = Vec::new();
        for s in line {
            let from_fallback = s.codes.is_empty();
            let mut codes: Vec<String> = if from_fallback {
                fallback_codes.to_vec()
            } else {
                s.codes.clone()
            };
            if light_ink() && !from_fallback {
                let r = roles();
                let c240 = fg(240u8);
                let c245 = fg(245u8);
                codes = codes
                    .into_iter()
                    .filter(|c| *c != DIM)
                    .map(|c| {
                        if c == c240 || c == c245 {
                            fg(r.text_dim)
                        } else if c.starts_with("\x1b[38;") {
                            fg(r.info)
                        } else {
                            c
                        }
                    })
                    .collect();
            }
            segs.push(seg(s.text, codes));
        }
        lines.push(segs);
    }
    if lines.is_empty() {
        lines = vec![vec![seg(clean(text), fallback_codes.to_vec())]];
    }
    lines
}

fn block_lines(opts: &BlockOpts) -> Vec<String> {
    let r = roles();
    let trunc = opts.trunc.unwrap_or(TruncStyle::MoreLines);
    let bar_w = if opts.bar.is_some() { BAR_W } else { 0 };
    let gutter_w = if opts.show_ts { TS_WIDTH } else { 0 };
    let prefix_w: i64 = opts.first_prefix.iter().map(|s| pc(&s.text)).sum();
    let suffix_w: i64 = opts
        .suffix
        .as_ref()
        .map(|s| s.iter().map(|x| pc(&x.text)).sum())
        .unwrap_or(0);
    let wrap_w = (opts.w - bar_w - gutter_w - prefix_w - suffix_w).max(1);
    let cap = match opts.body_cap {
        Some(bc) if bc > 0 => bc,
        _ => wrap_w,
    };
    let body_w = wrap_w.min(cap).max(1);

    let body = body_from_plain(
        &clean(&opts.text),
        body_w,
        opts.max_lines,
        trunc,
        &opts.text_codes,
    );

    let mut out: Vec<String> = Vec::new();
    for (i, body_line) in body.iter().enumerate() {
        let mut segs: Vec<Seg> = Vec::new();
        if let Some(bar) = &opts.bar {
            segs.push(seg(BAR, bar.clone()));
        }
        if i == 0 {
            if opts.show_ts {
                segs.push(seg(
                    format!("{} ", safe_clock(opts.ts)),
                    vec![fg(r.faint)],
                ));
            }
            segs.extend(opts.first_prefix.iter().cloned());
        } else {
            segs.push(seg(
                " ".repeat((gutter_w + opts.cont_indent) as usize),
                Vec::new(),
            ));
        }
        segs.extend(body_line.iter().cloned());
        if i + 1 == body.len() {
            if let Some(suffix) = &opts.suffix {
                segs.extend(suffix.iter().cloned());
            }
        }
        out.push(render_segs(&segs, ""));
    }
    out
}

struct MarkdownBlockOpts {
    w: i64,
    show_ts: bool,
    ts: i64,
    bar: Option<Vec<String>>,
    first_prefix: Vec<Seg>,
    cont_indent: i64,
    text: String,
    fallback_codes: Vec<String>,
    suffix: Option<Vec<Seg>>,
}

fn markdown_block_lines(opts: &MarkdownBlockOpts) -> Vec<String> {
    let r = roles();
    let bar_w = if opts.bar.is_some() { BAR_W } else { 0 };
    let gutter_w = if opts.show_ts { TS_WIDTH } else { 0 };
    let suffix_w: i64 = opts
        .suffix
        .as_ref()
        .map(|s| s.iter().map(|x| pc(&x.text)).sum())
        .unwrap_or(0);
    let wrap_w = (opts.w - bar_w - gutter_w - opts.cont_indent - suffix_w).max(1);
    let body = body_from_markdown(&clean_multiline(&opts.text), wrap_w, &opts.fallback_codes);

    let mut out: Vec<String> = Vec::new();
    for (i, body_line) in body.iter().enumerate() {
        let mut segs: Vec<Seg> = Vec::new();
        if let Some(bar) = &opts.bar {
            segs.push(seg(BAR, bar.clone()));
        }
        if i == 0 {
            if opts.show_ts {
                segs.push(seg(
                    format!("{} ", safe_clock(opts.ts)),
                    vec![fg(r.faint)],
                ));
            }
            segs.extend(opts.first_prefix.iter().cloned());
        } else {
            segs.push(seg(
                " ".repeat((gutter_w + opts.cont_indent) as usize),
                Vec::new(),
            ));
        }
        segs.extend(body_line.iter().cloned());
        if i + 1 == body.len() {
            if let Some(suffix) = &opts.suffix {
                segs.extend(suffix.iter().cloned());
            }
        }
        out.push(render_segs(&segs, ""));
    }
    out
}

fn name_budget(w: i64) -> i64 {
    (w / 3).max(2).min(14)
}

fn speaker_bucket(entry: &LogEntry) -> &'static str {
    match entry.entry_type {
        LogType::User => "user",
        LogType::Assistant | LogType::MessageIn | LogType::MessageOut => "agent",
        LogType::ToolCall | LogType::ToolResult => "tool",
        _ => "meta",
    }
}

#[derive(Clone)]
struct EntryCtx {
    w: i64,
    show_ts: bool,
    collapsed: bool,
    theme: String,
}

fn tool_run_summary(entries: &[LogEntry], w: i64, show_ts: bool, selected: bool) -> Vec<String> {
    let r = roles();
    let mut results = 0i64;
    let mut counts: Vec<(String, i64)> = Vec::new();
    let mut calls = 0i64;
    let mut failed = 0i64;
    let mut ts = 0i64;
    let mut has_ts = false;
    for entry in entries {
        if !has_ts {
            ts = entry.ts;
            has_ts = true;
        }
        match entry.entry_type {
            LogType::ToolCall => {
                calls += 1;
                let raw = clean(entry.name.as_deref().unwrap_or(""))
                    .trim()
                    .to_string();
                let raw_name = if raw.is_empty() {
                    "tool".to_string()
                } else {
                    raw
                };
                if let Some(pair) = counts.iter_mut().find(|(n, _)| *n == raw_name) {
                    pair.1 += 1;
                } else {
                    counts.push((raw_name, 1));
                }
            }
            LogType::ToolResult => {
                results += 1;
                if entry.ok == Some(false) {
                    failed += 1;
                }
            }
            _ => {}
        }
    }
    let nb = 4.max(16.min(w / 3));
    let parts: Vec<String> = counts
        .iter()
        .map(|(raw, n)| format!("{} ×{}", truncate_plain(raw, nb, "…"), n))
        .collect();
    let summary = parts.join(" · ");
    let glyph = if failed > 0 {
        "[✕]"
    } else if results < calls {
        "[⚙]"
    } else {
        "[✓]"
    };
    let ink = if failed > 0 {
        r.error
    } else if results < calls {
        r.warn
    } else {
        r.ok
    };
    let first_prefix = vec![
        seg(
            format!("{}{} ", if selected { "▸ " } else { "" }, glyph),
            vec![BOLD.to_string(), fg(ink)],
        ),
        seg(
            format!(
                "{} tool call{}",
                calls,
                if calls == 1 { "" } else { "s" }
            ),
            vec![BOLD.to_string(), fg(r.warn)],
        ),
        seg(" · ", vec![fg(r.faint)]),
    ];
    let suffix = if failed > 0 {
        Some(vec![seg(
            format!(" · {} failed", failed),
            vec![BOLD.to_string(), fg(r.error)],
        )])
    } else {
        None
    };
    let mut opts = BlockOpts::new(
        w,
        show_ts,
        ts,
        first_prefix,
        summary,
        vec![fg(r.muted)],
    );
    opts.cont_indent = 2;
    opts.max_lines = Some(1);
    opts.trunc = Some(TruncStyle::Ellipsis);
    opts.suffix = suffix;
    block_lines(&opts)
}

fn collapsed_message_lines(
    w: i64,
    show_ts: bool,
    ts: i64,
    bar: Vec<String>,
    dir_in: bool,
    from: &str,
    to: &str,
    _body: &str,
) -> Vec<String> {
    let r = roles();
    let codes = if dir_in {
        vec![BOLD.to_string(), fg(r.message_in)]
    } else {
        vec![BOLD.to_string(), fg(r.message_out)]
    };
    let arrow = if dir_in { "← " } else { "→ " };
    let gutter_w = if show_ts { TS_WIDTH } else { 0 };
    let label_budget = (w - BAR_W - gutter_w - pc(arrow)).max(6);
    let from_sl = {
        let v = single_line(from);
        if v.is_empty() {
            "?".to_string()
        } else {
            v
        }
    };
    let from_text = truncate_plain(&from_sl, (label_budget / 2).max(0), "…");
    let to_sl = {
        let v = single_line(to);
        if v.is_empty() {
            "?".to_string()
        } else {
            v
        }
    };
    let to_text = truncate_plain(
        &to_sl,
        (label_budget - pc(&from_text) - pc(" → ")).max(0),
        "…",
    );
    let first_prefix = vec![
        seg(arrow, codes.clone()),
        seg(from_text, codes.clone()),
        seg(" → ", vec![BOLD.to_string(), fg(r.warn)]),
        seg(to_text, codes),
    ];
    let mut opts = BlockOpts::new(w, show_ts, ts, first_prefix, String::new(), vec![fg(r.faint)]);
    opts.bar = Some(bar);
    opts.cont_indent = 2;
    opts.max_lines = Some(1);
    opts.trunc = Some(TruncStyle::Ellipsis);
    block_lines(&opts)
}

fn entry_lines_raw(entry: &LogEntry, ctx: &EntryCtx) -> Vec<String> {
    let r = roles();
    let w = ctx.w;
    let show_ts = ctx.show_ts;
    let collapsed = ctx.collapsed;
    let ts = entry.ts;
    let text = entry.text.clone();
    match entry.entry_type {
        LogType::User => {
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                vec![
                    seg("❯ ", vec![BOLD.to_string(), fg(r.user)]),
                    seg("YOU: ", vec![BOLD.to_string(), fg(r.user)]),
                ],
                text,
                vec![BOLD.to_string(), fg(r.text_dim)],
            );
            opts.bar = Some(speaker_bar("user"));
            opts.cont_indent = 2;
            let mut user_body = block_lines(&opts);
            let imgs: Vec<String> = entry
                .images
                .as_ref()
                .map(|v| {
                    v.iter()
                        .filter(|p| !p.trim().is_empty())
                        .cloned()
                        .collect()
                })
                .unwrap_or_default();
            if !imgs.is_empty() {
                user_body.push(user_images_line(&imgs, w, show_ts));
            }
            user_body
        }
        LogType::Assistant => {
            let raw = single_line(entry.name.as_deref().unwrap_or(""));
            let name = if !raw.is_empty() {
                truncate_plain(&raw, name_budget(w), "…")
            } else {
                "assistant".to_string()
            };
            let opts = MarkdownBlockOpts {
                w,
                show_ts,
                ts,
                bar: Some(speaker_bar("assistant")),
                first_prefix: vec![
                    seg("● ", vec![BOLD.to_string(), fg(r.assistant)]),
                    seg(
                        format!("{}: ", name),
                        vec![BOLD.to_string(), fg(r.assistant)],
                    ),
                ],
                cont_indent: 2,
                text,
                fallback_codes: vec![fg(r.text)],
                suffix: None,
            };
            markdown_block_lines(&opts)
        }
        LogType::ToolCall => {
            let cleaned = clean(entry.name.as_deref().unwrap_or(""));
            let trimmed = cleaned.trim();
            let raw_name = if trimmed.is_empty() { "tool" } else { trimmed };
            let name = truncate_plain(raw_name, 4.max(16.min(w / 3)), "…");
            let args = entry.args.clone().unwrap_or_default();
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                vec![
                    seg("⚙ ", vec![BOLD.to_string(), fg(r.warn)]),
                    seg(name, vec![BOLD.to_string(), fg(r.warn)]),
                    seg(if !args.is_empty() { " " } else { "" }, Vec::new()),
                ],
                args,
                vec![fg(r.muted)],
            );
            opts.cont_indent = 2;
            opts.max_lines = Some(if collapsed { 1 } else { 8 });
            opts.trunc = Some(if collapsed {
                TruncStyle::Ellipsis
            } else {
                TruncStyle::MoreLines
            });
            opts.body_cap = if collapsed {
                Some(COLLAPSED_ARGS_W)
            } else {
                None
            };
            block_lines(&opts)
        }
        LogType::ToolResult => {
            let ok = entry.ok != Some(false);
            let icon = if ok { "↳ " } else { "✗ " };
            let icon_codes = if ok {
                vec![fg(r.ok)]
            } else {
                vec![BOLD.to_string(), fg(r.error)]
            };
            let name_raw = match entry.name.as_deref() {
                Some(n) if !n.is_empty() => {
                    format!("{} ", truncate_plain(&clean(n), name_budget(w), "…"))
                }
                _ => String::new(),
            };
            let mut prefix: Vec<Seg> = vec![seg(icon, icon_codes)];
            if !name_raw.is_empty() {
                prefix.push(seg(name_raw, vec![fg(r.faint)]));
            }
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                prefix,
                if text.is_empty() {
                    "(no output)".to_string()
                } else {
                    text
                },
                vec![fg(r.muted)],
            );
            opts.cont_indent = 2;
            opts.max_lines = Some(if collapsed { 1 } else { 10 });
            opts.trunc = Some(TruncStyle::MoreLines);
            opts.body_cap = if collapsed {
                Some(COLLAPSED_RESULT_W)
            } else {
                None
            };
            block_lines(&opts)
        }
        LogType::Info => {
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                vec![seg("· ", vec![fg(r.muted)])],
                text,
                vec![fg(r.muted)],
            );
            opts.cont_indent = 2;
            block_lines(&opts)
        }
        LogType::Error => {
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                vec![seg("✕ ", vec![BOLD.to_string(), fg(r.error)])],
                text,
                vec![BOLD.to_string(), fg(r.error)],
            );
            opts.cont_indent = 2;
            block_lines(&opts)
        }
        LogType::MessageIn => {
            let src = entry
                .from
                .clone()
                .or_else(|| entry.name.clone())
                .unwrap_or_else(|| "?".to_string());
            let sl = single_line(&src);
            let sl = if sl.is_empty() { "?".to_string() } else { sl };
            let nm = truncate_plain(&sl, name_budget(w), "…");
            if collapsed {
                return collapsed_message_lines(
                    w,
                    show_ts,
                    ts,
                    speaker_bar("message_in"),
                    true,
                    entry
                        .from
                        .as_deref()
                        .or(entry.name.as_deref())
                        .unwrap_or("?"),
                    entry.to.as_deref().unwrap_or("TO"),
                    &text,
                );
            }
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                vec![
                    seg("← ", vec![BOLD.to_string(), fg(r.message_in)]),
                    seg(
                        format!("{}: ", nm),
                        vec![BOLD.to_string(), fg(r.message_in)],
                    ),
                ],
                text,
                vec![fg(r.text)],
            );
            opts.bar = Some(speaker_bar("message_in"));
            opts.cont_indent = 2;
            block_lines(&opts)
        }
        LogType::MessageOut => {
            let src = entry
                .to
                .clone()
                .or_else(|| entry.name.clone())
                .unwrap_or_else(|| "?".to_string());
            let sl = single_line(&src);
            let sl = if sl.is_empty() { "?".to_string() } else { sl };
            let nm = truncate_plain(&sl, name_budget(w), "…");
            if collapsed {
                return collapsed_message_lines(
                    w,
                    show_ts,
                    ts,
                    speaker_bar("message_out"),
                    false,
                    entry.from.as_deref().unwrap_or("TO"),
                    entry
                        .to
                        .as_deref()
                        .or(entry.name.as_deref())
                        .unwrap_or("?"),
                    &text,
                );
            }
            let mut opts = BlockOpts::new(
                w,
                show_ts,
                ts,
                vec![
                    seg("→ ", vec![BOLD.to_string(), fg(r.message_out)]),
                    seg(
                        format!("{}: ", nm),
                        vec![BOLD.to_string(), fg(r.message_out)],
                    ),
                ],
                text,
                vec![fg(r.text)],
            );
            opts.bar = Some(speaker_bar("message_out"));
            opts.cont_indent = 2;
            block_lines(&opts)
        }
    }
}

fn entry_lines(entry: &LogEntry, ctx: &EntryCtx) -> Vec<String> {
    entry_lines_raw(entry, ctx)
}

fn pending_lines_raw(
    pending: Option<&PendingStream>,
    w: i64,
    show_ts: bool,
    running: bool,
    collapsed: bool,
) -> Vec<String> {
    let pending = match pending {
        Some(p) => p,
        None => return Vec::new(),
    };
    let r = roles();
    let cursor_on = true;
    let cursor_color = stream_cursor_color();
    let reasoning = single_line(&pending.reasoning);
    let content = clean_multiline(&pending.content);
    if reasoning.is_empty() && content.trim().is_empty() && !running {
        return Vec::new();
    }
    let gutter_w = if show_ts { TS_WIDTH } else { 0 };
    let mut out: Vec<String> = Vec::new();

    if !reasoning.is_empty() {
        if collapsed {
            let chars = reasoning.encode_utf16().count();
            out.push(render_segs(
                &[
                    seg(" ".repeat((gutter_w + 2) as usize), Vec::new()),
                    seg(
                        format!("… thinking ({} chars)", chars),
                        vec![fg(r.muted), ITALIC.to_string()],
                    ),
                ],
                "",
            ));
        } else {
            let avail = (w - gutter_w - 2).max(1);
            for ln in wrap_text(&format!("… thinking: {}", reasoning), avail) {
                out.push(render_segs(
                    &[
                        seg(" ".repeat((gutter_w + 2) as usize), Vec::new()),
                        seg(ln, vec![fg(r.muted), ITALIC.to_string()]),
                    ],
                    "",
                ));
            }
        }
    }

    if !content.trim().is_empty() {
        let md_w = (w - BAR_W - gutter_w - 2 - 1).max(1);
        let body = body_from_markdown(&content, md_w, &[fg(r.text_dim)]);
        let last_idx = body.len().saturating_sub(1);
        for (i, body_line) in body.iter().enumerate() {
            let mut segs: Vec<Seg> = vec![seg(BAR, speaker_bar("assistant"))];
            if i == 0 {
                segs.push(seg(" ".repeat(gutter_w as usize), Vec::new()));
                segs.push(seg(
                    "● ",
                    vec![BOLD.to_string(), fg(r.assistant)],
                ));
            } else {
                segs.push(seg(" ".repeat((gutter_w + 2) as usize), Vec::new()));
            }
            segs.extend(body_line.iter().cloned());
            if i == last_idx && cursor_on {
                segs.push(seg(
                    STREAM_CURSOR,
                    vec![BOLD.to_string(), fg(cursor_color)],
                ));
            }
            out.push(render_segs(&segs, ""));
        }
    } else {
        let mut wait_segs: Vec<Seg> = vec![
            seg(BAR, speaker_bar("assistant")),
            seg(" ".repeat((gutter_w + 2) as usize), Vec::new()),
        ];
        if cursor_on {
            wait_segs.push(seg(
                STREAM_CURSOR,
                vec![BOLD.to_string(), fg(cursor_color)],
            ));
        }
        out.push(render_segs(&wait_segs, ""));
    }
    out
}

fn pending_lines(
    pending: Option<&PendingStream>,
    w: i64,
    show_ts: bool,
    running: bool,
    collapsed: bool,
    _tick: i64,
) -> Vec<String> {
    pending_lines_raw(pending, w, show_ts, running, collapsed)
}

fn face_splash(w: i64, view_h: i64, _tick: i64, extra_rows: i64, _offset: i64) -> Option<String> {
    if w < CAT_FACE_ONE_LINE_WIDTH as i64 + 2 {
        return None;
    }
    if view_h < 1 + extra_rows + 1 {
        return None;
    }
    let pad = ((w - CAT_FACE_ONE_LINE_WIDTH as i64) / 2).max(0);
    Some(render_segs(
        &[
            seg(" ".repeat(pad as usize), Vec::new()),
            seg(
                CAT_FACE_ONE_LINE,
                vec![BOLD.to_string(), fg(logo_tone(0))],
            ),
        ],
        "",
    ))
}

// ---------------------------------------------------------------------------
// Context gauge
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
pub struct ContextGauge {
    pub pct: f64,
}

pub fn context_use_of(agent: Option<&AgentSnapshot>) -> Option<ContextGauge> {
    let a = agent?;
    let mut from_tokens: Option<f64> = None;
    if let (Some(tokens), Some(limit)) = (a.context_tokens, a.context_limit) {
        let tokens = tokens as f64;
        let limit = limit as f64;
        if tokens.is_finite() && tokens >= 0.0 && limit.is_finite() && limit > 0.0 {
            from_tokens = Some((tokens / limit) * 100.0);
        }
    }
    let pct: f64 = match from_tokens {
        Some(p) => p,
        None => match a.context_percent {
            Some(p) if p.is_finite() => p,
            _ => return None,
        },
    };
    if !pct.is_finite() {
        return None;
    }
    Some(ContextGauge {
        pct: pct.max(0.0).min(100.0),
    })
}

pub fn context_gauge_codes(pct: f64) -> Vec<String> {
    let r = roles();
    let p = if pct.is_finite() { pct } else { 0.0 };
    if p >= 95.0 {
        return vec![BOLD.to_string(), fg(r.error)];
    }
    if p >= 80.0 {
        return vec![fg(r.error)];
    }
    if p >= 60.0 {
        return vec![fg(r.warn)];
    }
    vec![DIM.to_string(), fg(r.ok)]
}

const CONTEXT_BAR_CELLS: i64 = 8;
const CONTEXT_GAUGE_MIN_W: i64 = 40;

pub fn context_gauge(agent: Option<&AgentSnapshot>, room: i64) -> Option<String> {
    let use_ = context_use_of(agent)?;
    let pct = (use_.pct + 0.5).floor() as i64;
    let codes = context_gauge_codes(pct as f64);
    let label = format!(" ctx {}%", pct);
    let filled = ((pct as f64 / 100.0) * CONTEXT_BAR_CELLS as f64 + 0.5)
        .floor()
        .max(0.0)
        .min(CONTEXT_BAR_CELLS as f64) as i64;
    let bar = format!(
        "[{}{}]",
        "█".repeat(filled as usize),
        "░".repeat((CONTEXT_BAR_CELLS - filled) as usize)
    );
    let with_bar = render_segs(
        &[
            seg(label.clone(), codes.clone()),
            seg(format!(" {}", bar), codes.clone()),
        ],
        "",
    );
    if sw(&with_bar) <= room {
        return Some(with_bar);
    }
    let plain = render_segs(&[seg(label, codes)], "");
    if sw(&plain) <= room {
        return Some(plain);
    }
    None
}

// ---------------------------------------------------------------------------
// Conversation pane
// ---------------------------------------------------------------------------

fn push_block(all: &mut Vec<String>, lines: &[String], gap: bool) {
    if lines.is_empty() {
        return;
    }
    if gap && !all.is_empty() && all.last().map(|s| !s.is_empty()).unwrap_or(false) {
        all.push(String::new());
    }
    all.extend(lines.iter().cloned());
}

fn render_conversation_pane(state: &ClientState, w: i64, h: i64) -> Vec<String> {
    if h <= 0 {
        return Vec::new();
    }
    if w <= 0 {
        return vec![String::new(); h as usize];
    }

    let r = roles();
    let tick = tick_of(state);
    let collapsed = state.collapsed;
    let agent_id = state.selected_agent_id.clone();
    let agent: Option<&AgentSnapshot> = if !agent_id.is_empty() {
        state.agents.get(&agent_id)
    } else {
        None
    };
    let show_ts = false;
    let scroll_offset: i64 = state.scroll_offset as i64;

    let mut all_lines: Vec<String> = Vec::new();
    let mut cursor_row: i64 = -1;
    if let Some(agent) = agent {
        let empty: Vec<LogEntry> = Vec::new();
        let entries: &[LogEntry] = state.logs.get(&agent_id).unwrap_or(&empty);
        let ctx = EntryCtx {
            w,
            show_ts,
            collapsed,
            theme: theme_id().to_string(),
        };
        let mut i = 0usize;
        while i < entries.len() {
            let entry = &entries[i];
            if collapsed && entry.entry_type == LogType::ToolCall {
                let mut j = i + 1;
                while j < entries.len() && speaker_bucket(&entries[j]) == "tool" {
                    j += 1;
                }
                let selected = state
                    .tool_cursor
                    .as_deref()
                    .map(|t| !t.is_empty() && t == entry.id)
                    .unwrap_or(false);
                if selected {
                    cursor_row = all_lines.len() as i64;
                }
                let run = &entries[i..j];
                let summary = tool_run_summary(run, w, show_ts, selected);
                push_block(&mut all_lines, &summary, true);
                if state.expanded_tools.contains(&entry.id) {
                    let mut expanded_ctx = ctx.clone();
                    expanded_ctx.collapsed = false;
                    for item in run {
                        let lines = entry_lines(item, &expanded_ctx);
                        push_block(&mut all_lines, &lines, true);
                    }
                }
                i = j;
                continue;
            }
            let lines = entry_lines(entry, &ctx);
            push_block(&mut all_lines, &lines, true);
            i += 1;
        }
        let pending = state.pending.get(&agent_id);
        let lines = pending_lines(
            pending,
            w,
            show_ts,
            agent.def.status == AgentStatus::Running,
            collapsed,
            tick,
        );
        push_block(&mut all_lines, &lines, true);
    }

    let chrome = 1;
    let view_h = (h - chrome).max(0);
    let max_offset = (all_lines.len() as i64 - view_h).max(0);
    let off = if cursor_row >= 0 && scroll_offset == 0 {
        (max_offset - cursor_row).max(0)
    } else {
        scroll_offset.min(max_offset)
    };

    // ---- Title row
    let collapsed_full = paint(
        " ⌄ details collapsed (Ctrl+T) ",
        &[BOLD.to_string(), fg(r.warn)],
        "",
    );
    let collapsed_mid = paint(" ⌄ collapsed (Ctrl+T) ", &[fg(r.warn)], "");
    let collapsed_short = paint(" ⌄ collapsed ", &[fg(r.warn)], "");
    let title: String;
    if let Some(agent) = agent {
        let lc = layer_color(agent.def.layer);
        let st = agent.def.status;
        let mut segs: Vec<Seg> = vec![
            seg("▸ ", vec![BOLD.to_string(), fg(lc)]),
            seg(
                prune(&agent.def.name, 24.min(w - 8).max(3)),
                vec![BOLD.to_string(), fg(lc)],
            ),
            seg(format!(" [L{}]", agent.def.layer), vec![fg(r.muted)]),
            seg("  ", Vec::new()),
            seg(
                status_glyph(st, Some(tick)),
                vec![BOLD.to_string(), fg(status_color(st, tick))],
            ),
            seg(
                format!(" {}", status_label(st)),
                vec![fg(status_color(st, tick))],
            ),
        ];
        if agent.inbox_count > 0 {
            segs.push(seg(
                format!("  ✉ {}", agent.inbox_count),
                vec![BOLD.to_string(), fg(r.warn)],
            ));
        }
        let left = render_segs(&segs, "");
        let mut rights: Vec<String> = Vec::new();
        if off > 0 && collapsed {
            rights.push(format!(
                "{}{}",
                paint(
                    &format!(" ↑ {} more · ", off),
                    &[BOLD.to_string(), fg(r.warn)],
                    ""
                ),
                collapsed_short
            ));
        }
        if off > 0 {
            rights.push(paint(
                &format!(" ↑ {} more (PgDn) ", off),
                &[BOLD.to_string(), fg(r.warn)],
                "",
            ));
            rights.push(paint(
                &format!(" ↑ {} more ", off),
                &[BOLD.to_string(), fg(r.warn)],
                "",
            ));
        }
        if collapsed {
            rights.push(collapsed_full.clone());
            rights.push(collapsed_mid.clone());
            rights.push(collapsed_short.clone());
        }
        let mut left_with_gauge = left.clone();
        let mut lw_with_gauge = sw(&left);
        if w >= CONTEXT_GAUGE_MIN_W {
            let mut reserve = 0i64;
            for rr in &rights {
                let rw = sw(rr);
                if rw > 0 && lw_with_gauge + rw + 1 <= w {
                    reserve = rw + 1;
                    break;
                }
            }
            let gauge = context_gauge(Some(agent), w - lw_with_gauge - reserve);
            if let Some(g) = gauge {
                let room = w - lw_with_gauge - reserve - 1;
                let fitted = if sw(&g) <= room {
                    Some(g)
                } else {
                    context_gauge(Some(agent), room)
                };
                if let Some(f) = fitted {
                    lw_with_gauge += sw(&f);
                    left_with_gauge.push_str(&f);
                }
            }
        }
        title = title_with_rights(&left_with_gauge, &rights, w);
    } else {
        let left = render_segs(
            &[
                seg("▸ ", vec![BOLD.to_string(), fg(idle_grey())]),
                seg(
                    "(no agent selected)",
                    vec![BOLD.to_string(), fg(idle_grey())],
                ),
            ],
            "",
        );
        let mut rights: Vec<String> = Vec::new();
        if collapsed {
            rights.push(collapsed_full.clone());
            rights.push(collapsed_mid.clone());
            rights.push(collapsed_short.clone());
        }
        title = title_with_rights(&left, &rights, w);
    }

    let mut rows: Vec<String> = vec![fit_line(&title, w)];

    // ---- Transcript
    let mut view: Vec<String> = Vec::new();
    let place_block = |view: &mut Vec<String>, block: &[String]| {
        let top = ((view_h - block.len() as i64) / 2).max(0);
        for _ in 0..top {
            view.push(String::new());
        }
        view.extend(block.iter().cloned());
    };
    let placeholder = |label_text: &str, hint_text: &str| -> Vec<String> {
        let pad = if w >= pc(label_text) + 2 { 2 } else { 0 };
        let pad_text = " ".repeat(pad as usize);
        let mut out: Vec<String> = vec![render_segs(
            &[
                seg(pad_text.clone(), Vec::new()),
                seg(label_text, vec![fg(idle_grey())]),
            ],
            "",
        )];
        for l in wrap_text(hint_text, (w - pad).max(1)) {
            out.push(render_segs(
                &[
                    seg(pad_text.clone(), Vec::new()),
                    seg(l, vec![fg(r.faint)]),
                ],
                "",
            ));
        }
        out
    };
    if agent.is_none() {
        let text = placeholder("No agent selected.", "Press Tab to pick an agent on the map.");
        let extra = 1 + text.len() as i64;
        let face = face_splash(w, view_h, tick, extra, 2);
        if let Some(face) = face {
            let mut block = vec![face, String::new()];
            block.extend(text);
            place_block(&mut view, &block);
        } else {
            view.extend(text);
        }
    } else if all_lines.is_empty() {
        let agent_name = clean(&agent.unwrap().def.name);
        let text = placeholder(
            "No transcript yet.",
            &format!("Type below and press Enter to message {}.", agent_name),
        );
        let extra = 1 + text.len() as i64;
        let face = face_splash(w, view_h, tick, extra, 0);
        if let Some(face) = face {
            let mut block = vec![face, String::new()];
            block.extend(text);
            place_block(&mut view, &block);
        } else {
            view.extend(text);
        }
    } else {
        let end = (all_lines.len() as i64 - off).max(0) as usize;
        let end = end.min(all_lines.len());
        let start = ((end as i64) - view_h).max(0) as usize;
        let start = start.min(end);
        let visible = &all_lines[start..end];
        let pad_top = (view_h - visible.len() as i64).max(0);
        for _ in 0..pad_top {
            view.push(String::new());
        }
        view.extend(visible.iter().cloned());
    }
    while (view.len() as i64) < view_h {
        view.push(String::new());
    }
    for i in 0..view_h as usize {
        rows.push(fit_line(view.get(i).map(|s| s.as_str()).unwrap_or(""), w));
    }
    rows.truncate(h.max(0) as usize);
    rows
}

// ---------------------------------------------------------------------------
// Right pane: AGENT MAP
// ---------------------------------------------------------------------------

fn section_header(title: &str, right: Option<&str>, w: i64, color: u8, _tick: i64) -> String {
    let r = roles();
    let left = format!(
        "{}{}",
        paint("◆", &[BOLD.to_string(), fg(color)], ""),
        paint(
            &format!(" {}", title),
            &[BOLD.to_string(), fg(color)],
            ""
        )
    );
    let lw = sw(&left);
    let right = match right {
        Some(rr) => rr,
        None => return fit_line(&left, w),
    };
    let right_str = paint(
        right,
        &[fg(if light_ink() { r.text_dim } else { 242 })],
        "",
    );
    let rw = sw(&right_str);
    if lw + rw + 2 <= w {
        return fit_line(
            &format!(
                "{}{}{}",
                left,
                " ".repeat((w - lw - rw) as usize),
                right_str
            ),
            w,
        );
    }
    fit_line(&left, w)
}

fn map_span_codes(span: &crate::mapview::MapSpan, selected: bool, tick: i64) -> Vec<String> {
    let r = roles();
    let layer = span.layer.unwrap_or(0);
    match span.role {
        MapRole::Box => {
            if selected {
                vec![BOLD.to_string(), fg(r.accent)]
            } else {
                vec![fg(r.rule)]
            }
        }
        MapRole::Connector => vec![fg(r.accent_soft)],
        MapRole::Prefix => vec![fg(if selected { r.text_dim } else { r.faint })],
        MapRole::Layer => vec![fg(layer_color(layer))],
        MapRole::Name => vec![
            BOLD.to_string(),
            fg(if selected {
                r.selection_fg
            } else {
                layer_color(layer)
            }),
        ],
        MapRole::Status => vec![
            BOLD.to_string(),
            fg(status_color(span.status.unwrap_or(AgentStatus::Idle), tick)),
        ],
        MapRole::Wire | MapRole::Dot => {
            if span.text == "⇄" {
                vec![BOLD.to_string(), fg(r.accent_soft)]
            } else {
                vec![BOLD.to_string(), fg(r.accent)]
            }
        }
        MapRole::Peer => vec![BOLD.to_string(), fg(r.accent)],
        MapRole::Task => vec![fg(r.text_dim), ITALIC.to_string()],
        MapRole::More => vec![fg(r.muted), ITALIC.to_string()],
        MapRole::Sep | MapRole::Pad => Vec::new(),
    }
}

fn is_map_content_role(role: MapRole) -> bool {
    matches!(
        role,
        MapRole::Name | MapRole::Layer | MapRole::Status | MapRole::Peer | MapRole::Task | MapRole::More
    )
}

fn map_row_is_rail(row: &MapRow) -> bool {
    let spans = &row.spans;
    if spans.is_empty() {
        return false;
    }
    let mut rail = false;
    for s in spans {
        if is_map_content_role(s.role) {
            return false;
        }
        if s.role == MapRole::Connector {
            rail = true;
        }
    }
    rail
}

fn map_row_box_count(row: &MapRow) -> i64 {
    let mut text = String::new();
    for s in &row.spans {
        text.push_str(&s.text);
    }
    let opens = text.chars().filter(|c| *c == '┌' || *c == '└').count() as i64;
    if opens > 0 {
        return opens;
    }
    (text.chars().filter(|c| *c == '│').count() as i64) / 2
}

fn map_row_line(row: &MapRow, w: i64, tick: i64) -> String {
    let r = roles();
    let rail = map_row_is_rail(row);
    let selected = !rail && row.selected;
    let per_box = selected && row.spans.iter().any(|s| s.selected_box);
    let base = if per_box {
        String::new()
    } else if selected {
        bg(r.selection_bg)
    } else if !rail && row.talking {
        bg(talking_bg())
    } else {
        String::new()
    };
    let mut segs: Vec<Seg> = Vec::new();
    for span in &row.spans {
        if span.text.is_empty() {
            continue;
        }
        let lit = if per_box { span.selected_box } else { selected };
        let mut codes = map_span_codes(span, lit, tick);
        if per_box && lit {
            codes.insert(0, bg(r.selection_bg));
        }
        if light_ink() && (lit || !base.is_empty()) && span.role != MapRole::Box {
            codes.push(fg(r.selection_fg));
        }
        segs.push(seg(span.text.clone(), codes));
    }
    fit_line(&render_segs(&segs, &base), w)
}

fn render_right_pane(state: &ClientState, w: i64, h: i64, fullscreen: bool) -> Vec<String> {
    if h <= 0 {
        return Vec::new();
    }
    if w <= 0 {
        return vec![String::new(); h as usize];
    }

    let r = roles();
    let tick = tick_of(state);

    let all_agents: Vec<AgentDef> = state.agents.values().map(|a| a.def.clone()).collect();
    let root_id = state.session.root_agent_id.clone();
    let all_links: Vec<LinkState> = state.links.values().cloned().collect();

    let mut to_id = root_id.clone();
    if !(!root_id.is_empty() && all_agents.iter().any(|a| a.id == root_id)) {
        if let Some(f) = all_agents
            .iter()
            .find(|a| a.layer == 0 && a.parent_id.is_none())
        {
            to_id = f.id.clone();
        }
    }
    let selected_id = state.selected_agent_id.as_str();

    let agents: Vec<AgentDef>;
    let links: Vec<LinkState>;
    if fullscreen {
        agents = all_agents.clone();
        links = all_links.clone();
    } else {
        agents = all_agents
            .iter()
            .filter(|a| {
                let id = a.id.as_str();
                if !id.is_empty() && id == to_id {
                    return true;
                }
                if a.status == AgentStatus::Cancelled {
                    return false;
                }
                if matches!(
                    a.status,
                    AgentStatus::Running | AgentStatus::Queued | AgentStatus::Error
                ) {
                    return true;
                }
                if !id.is_empty() && id == selected_id {
                    return true;
                }
                false
            })
            .cloned()
            .collect();
        let visible_ids: HashSet<String> = agents.iter().map(|a| a.id.clone()).collect();
        links = all_links
            .iter()
            .filter(|l| visible_ids.contains(&l.a_id) && visible_ids.contains(&l.b_id))
            .cloned()
            .collect();
    }

    let map_h = h;
    let mut map_out: Vec<String> = Vec::new();
    if map_h >= 1 {
        let content_h = (map_h - 1).max(0);
        let agents_n = agents.len() as i64;
        let links_n = links.len() as i64;
        let right_text = format!(
            "{} agent{} · {} link{}",
            agents_n,
            if agents_n == 1 { "" } else { "s" },
            links_n,
            if links_n == 1 { "" } else { "s" }
        );
        let map_title = if fullscreen {
            "AGENT MAP — full screen (Ctrl+A to exit)"
        } else {
            "AGENT MAP"
        };
        let title = format!(
            "{}{}",
            map_title,
            if state.map_focused { " ▸ ↑↓" } else { "" }
        );
        map_out.push(section_header(
            &title,
            Some(&right_text),
            w,
            r.accent,
            tick,
        ));
        if content_h > 0 {
            if all_agents.is_empty() {
                map_out.push(fit_line(
                    &paint(
                        "  (no agents)",
                        &[
                            fg(if light_ink() { r.text_dim } else { 240 }),
                            ITALIC.to_string(),
                        ],
                        "",
                    ),
                    w,
                ));
                for _ in 1..content_h {
                    map_out.push(fit_line("", w));
                }
            } else {
                let map_opts = MapOptions {
                    width: w,
                    height: content_h,
                    tick,
                    selected_agent_id: state.selected_agent_id.clone(),
                    root_agent_id: root_id.clone(),
                    show_task: true,
                    include_all: fullscreen,
                    links,
                    agents,
                    zoom: if fullscreen {
                        Some(state.map_zoom)
                    } else {
                        None
                    },
                    pan_x: if fullscreen {
                        Some(state.map_pan_x)
                    } else {
                        None
                    },
                    pan_y: if fullscreen {
                        Some(state.map_pan_y)
                    } else {
                        None
                    },
                };
                let rows = render_family_tree(&map_opts);
                let top: i64 = if fullscreen {
                    let v = state.map_pan_y;
                    if v.is_finite() {
                        (v.trunc() as i64).max(0)
                    } else {
                        0
                    }
                } else {
                    0
                };
                let top_u = top as usize;
                let shown: &[MapRow] = if top_u >= rows.len() {
                    &[]
                } else {
                    let end = (top_u + content_h as usize).min(rows.len());
                    &rows[top_u..end]
                };
                let selected_row_id = state.selected_agent_id.as_str();
                let lit: Vec<MapRow> = shown
                    .iter()
                    .map(|row| {
                        if row.selected {
                            return row.clone();
                        }
                        if selected_row_id.is_empty() {
                            return row.clone();
                        }
                        if row.agent_id.as_deref() != Some(selected_row_id) {
                            return row.clone();
                        }
                        if map_row_box_count(row) > 1 {
                            return row.clone();
                        }
                        let mut rr = row.clone();
                        rr.selected = true;
                        rr
                    })
                    .collect();
                let body: Vec<String> = lit
                    .iter()
                    .map(|row| map_row_line(row, w, tick))
                    .collect();
                for i in 0..content_h as usize {
                    map_out.push(
                        body.get(i)
                            .cloned()
                            .unwrap_or_else(|| fit_line("", w)),
                    );
                }
            }
        }
    }
    let mut out = map_out;
    while (out.len() as i64) < h {
        out.push(fit_line("", w));
    }
    out.truncate(h.max(0) as usize);
    out
}

// ---------------------------------------------------------------------------
// Rule, input, footer
// ---------------------------------------------------------------------------

fn render_rule(w: i64) -> String {
    let r = roles();
    fit_line(
        &paint(&"─".repeat(w.max(0) as usize), &[fg(r.rule)], ""),
        w,
    )
}

#[derive(Clone, Debug)]
struct WrappedInputRow {
    text: String,
    start: i64,
}

fn utf16_len(s: &str) -> i64 {
    s.encode_utf16().count() as i64
}

fn utf16_slice(s: &str, start: i64, end: i64) -> String {
    let start = start.max(0) as usize;
    let end = end.max(0) as usize;
    let mut out = String::new();
    let mut off = 0usize;
    for ch in s.chars() {
        let l = ch.len_utf16();
        let next = off + l;
        if off >= start && next <= end {
            out.push(ch);
        }
        off = next;
        if off >= end {
            break;
        }
    }
    out
}

fn last_space_in(cur: &str) -> (i64, i64) {
    match cur.rfind(' ') {
        Some(pos) => (
            utf16_len(&cur[..pos]),
            pc(&cur[..pos + 1]),
        ),
        None => (-1, 0),
    }
}

fn wrap_input_lines(raw: &str, width: i64) -> Vec<WrappedInputRow> {
    let w = width.max(1);
    let mut out: Vec<WrappedInputRow> = Vec::new();
    let mut cur = String::new();
    let mut cur_w: i64 = 0;
    let mut cur_start: i64 = 0;
    let mut last_space_idx: i64 = -1;
    let mut last_space_w: i64 = 0;
    let mut pos: i64 = 0;

    macro_rules! flush_at_last_space {
        () => {
            let head = utf16_slice(&cur, 0, last_space_idx + 1);
            let tail = utf16_slice(&cur, last_space_idx + 1, utf16_len(&cur));
            out.push(WrappedInputRow {
                text: head,
                start: cur_start,
            });
            cur_start += last_space_idx + 1;
            cur = tail;
            cur_w -= last_space_w;
            let (idx, ww) = last_space_in(&cur);
            last_space_idx = idx;
            last_space_w = ww;
        };
    }

    for ch in raw.chars() {
        let ch_len = ch.len_utf16() as i64;
        if ch == '\n' || ch == '\r' {
            out.push(WrappedInputRow {
                text: std::mem::take(&mut cur),
                start: cur_start,
            });
            pos += ch_len;
            cur_start = pos;
            cur_w = 0;
            last_space_idx = -1;
            last_space_w = 0;
            continue;
        }
        let cw = char_width(ch as u32) as i64;
        if cur_w + cw > w {
            if last_space_idx >= 0 {
                flush_at_last_space!();
            } else if !cur.is_empty() {
                out.push(WrappedInputRow {
                    text: std::mem::take(&mut cur),
                    start: cur_start,
                });
                cur_start = pos;
                cur_w = 0;
                last_space_idx = -1;
                last_space_w = 0;
            }
            if cw > w {
                out.push(WrappedInputRow {
                    text: ch.to_string(),
                    start: pos,
                });
                pos += ch_len;
                cur_start = pos;
                continue;
            }
        }
        cur.push(ch);
        cur_w += cw;
        pos += ch_len;
        if ch == ' ' {
            last_space_idx = utf16_len(&cur) - 1;
            last_space_w = cur_w;
        }
    }
    out.push(WrappedInputRow {
        text: cur,
        start: cur_start,
    });
    if out.is_empty() {
        out.push(WrappedInputRow {
            text: String::new(),
            start: 0,
        });
    }
    out
}

fn input_caret_index(state: &ClientState, len: i64) -> i64 {
    let n = match state.input_cursor {
        Some(v) => v as i64,
        None => len,
    };
    if n < 0 {
        return 0;
    }
    if n > len {
        return len;
    }
    n
}

fn utf16_index_of_code_point(cps: &[char], index: i64) -> i64 {
    let n = index.max(0).min(cps.len() as i64) as usize;
    let mut off = 0i64;
    for c in &cps[..n] {
        off += c.len_utf16() as i64;
    }
    off
}

pub fn render_input_lines(state: &ClientState, w: i64) -> Vec<String> {
    if w <= 0 {
        return vec![String::new()];
    }
    let r = roles();
    let prompt_codes = vec![BOLD.to_string(), fg(r.user)];
    let cursor_codes = vec![
        BOLD.to_string(),
        fg(if state.connected { r.user } else { r.error }),
    ];
    let prompt = paint("> ", &prompt_codes, "");
    let cursor = paint(INPUT_CURSOR, &cursor_codes, "");
    if w == 1 {
        return vec![fit_line(&paint(">", &prompt_codes, ""), w)];
    }
    if w == 2 || w == 3 {
        return vec![fit_line(&format!("{}{}", prompt, cursor), w)];
    }

    let input_w = (w - INPUT_PROMPT_W).max(1);
    let raw = clean_input(&state.input);
    let rows = wrap_input_lines(&raw, input_w);

    let cps: Vec<char> = raw.chars().collect();
    let caret_cp = input_caret_index(state, cps.len() as i64);
    let caret_off = utf16_index_of_code_point(&cps, caret_cp);
    let mut caret_row = rows.len().saturating_sub(1);
    for (ri, row) in rows.iter().enumerate() {
        if caret_off <= row.start + utf16_len(&row.text) {
            caret_row = ri;
            break;
        }
    }
    let caret_row_data = &rows[caret_row];
    let caret_col = (caret_off - caret_row_data.start)
        .max(0)
        .min(utf16_len(&caret_row_data.text));

    let max_start = (rows.len() as i64 - INPUT_MAX_LINES).max(0);
    let window_start = (caret_row as i64 - INPUT_MAX_LINES + 1)
        .max(0)
        .min(max_start) as usize;
    let window_end = (window_start + INPUT_MAX_LINES as usize).min(rows.len());
    let shown = &rows[window_start..window_end];

    let mut out: Vec<String> = Vec::new();
    for (i, row) in shown.iter().enumerate() {
        let mut segs: Vec<Seg> = Vec::new();
        if i == 0 {
            segs.push(seg("> ", prompt_codes.clone()));
        } else {
            segs.push(seg(" ".repeat(INPUT_PROMPT_W as usize), Vec::new()));
        }
        if window_start + i == caret_row {
            let mut before = utf16_slice(&row.text, 0, caret_col);
            let mut after = utf16_slice(&row.text, caret_col, utf16_len(&row.text));
            if pc(&before) + 1 > input_w {
                before = truncate_plain(&before, (input_w - 1).max(0), "");
            }
            let avail = (input_w - pc(&before) - 1).max(0);
            if pc(&after) > avail {
                after = truncate_plain(&after, avail, "");
            }
            if !before.is_empty() {
                segs.push(seg(before, vec![fg(r.text_dim)]));
            }
            segs.push(seg(INPUT_CURSOR, cursor_codes.clone()));
            if !after.is_empty() {
                segs.push(seg(after, vec![fg(r.text_dim)]));
            }
        } else if !row.text.is_empty() {
            segs.push(seg(row.text.clone(), vec![fg(r.text_dim)]));
        }
        out.push(fit_line(&render_segs(&segs, ""), w));
    }
    if out.is_empty() {
        out.push(fit_line(&format!("{}{}", prompt, cursor), w));
    }
    out
}

fn image_name(p: &str) -> String {
    let s = clean(p);
    let parts: Vec<&str> = s
        .split(|c| c == '\\' || c == '/')
        .filter(|x| !x.is_empty())
        .collect();
    if let Some(last) = parts.last() {
        (*last).to_string()
    } else {
        s
    }
}

fn render_attachments_line(state: &ClientState, w: i64) -> Option<String> {
    let r = roles();
    let queued: Vec<String> = state
        .attachments
        .iter()
        .filter(|p| !p.trim().is_empty())
        .cloned()
        .collect();
    if queued.is_empty() {
        return None;
    }
    let inline = count_pasted_image_tokens(&state.input);
    let skip = inline.min(queued.len());
    let list = &queued[skip..];
    if list.is_empty() {
        return None;
    }
    let n = list.len();
    let head = format!("{} attached: ", n);
    let names = list
        .iter()
        .map(|p| image_name(p))
        .collect::<Vec<_>>()
        .join(", ");
    let tail = "  (Ctrl+U clears)";
    let names_budget = (w - 1 - pc("📎 ") - pc(&head)).max(1);
    let mut names_str = names.clone();
    let mut show_tail = false;
    if pc(&names) + pc(tail) <= names_budget {
        show_tail = true;
    } else {
        names_str = truncate_plain(&names, names_budget, "…");
    }
    let mut segs: Vec<Seg> = vec![
        seg(" ", Vec::new()),
        seg("📎 ", vec![BOLD.to_string(), fg(r.user)]),
        seg(head, vec![BOLD.to_string(), fg(r.text_dim)]),
        seg(names_str, vec![fg(idle_grey())]),
    ];
    if show_tail {
        segs.push(seg(tail, vec![fg(r.faint)]));
    }
    Some(fit_line(&render_segs(&segs, ""), w))
}

fn user_images_line(images: &[String], w: i64, show_ts: bool) -> String {
    let r = roles();
    let indent = (if show_ts { TS_WIDTH } else { 0 }) + 2;
    let avail = (w - BAR_W - indent).max(1);
    let label = format!(
        "🖼 {} image{}: ",
        images.len(),
        if images.len() == 1 { "" } else { "s" }
    );
    let joined = images
        .iter()
        .map(|p| image_name(p))
        .collect::<Vec<_>>()
        .join(", ");
    let text = truncate_plain(&format!("{}{}", label, joined), avail, "…");
    render_segs(
        &[
            seg(BAR, speaker_bar("user")),
            seg(" ".repeat(indent as usize), Vec::new()),
            seg(text, vec![DIM.to_string(), fg(idle_grey())]),
        ],
        "",
    )
}

fn model_badge_text(info: Option<&ActiveModelInfo>) -> String {
    let info = match info {
        Some(i) => i,
        None => return String::new(),
    };
    let provider = one_line(&clean(&info.provider), 24, "…")
        .trim()
        .to_string();
    let model = one_line(&clean(&info.model), 48, "…")
        .trim()
        .to_string();
    if !provider.is_empty() && !model.is_empty() {
        format!("{}/{}", provider, model)
    } else if !model.is_empty() {
        model
    } else {
        provider
    }
}

fn compose_border(
    left_segs: &[Seg],
    right_segs: &[Seg],
    w: i64,
    left_cap: &str,
    right_cap: &str,
    split_col: Option<i64>,
) -> String {
    let r = roles();
    let inner = (w - 2).max(0);
    let mut left = render_segs(left_segs, "");
    let mut right = render_segs(right_segs, "");
    let mut lw = sw(&left);
    let mut rw = sw(&right);
    if lw + rw + 1 > inner {
        if rw + 1 <= inner {
            let keep = inner - rw - 1;
            left = if keep > 0 {
                truncate_ansi(&left, keep, "…")
            } else {
                String::new()
            };
            lw = sw(&left);
        } else {
            left = String::new();
            lw = 0;
            right = if inner > 1 {
                truncate_ansi(&right, inner - 1, "…")
            } else {
                String::new()
            };
            rw = sw(&right);
        }
    }
    let fill_w = (inner - lw - rw).max(0);
    let mut fill_text = "─".repeat(fill_w as usize);
    if fill_w > 0 {
        if let Some(sc) = split_col {
            let offset = sc - (1 + lw);
            if offset >= 0 && offset < fill_w {
                fill_text = format!(
                    "{}┬{}",
                    "─".repeat(offset as usize),
                    "─".repeat((fill_w - offset - 1) as usize)
                );
            }
        }
    }
    let fill = if fill_w > 0 {
        paint(&fill_text, &[fg(r.rule)], "")
    } else {
        String::new()
    };
    let line = format!(
        "{}{}{}{}{}",
        paint(left_cap, &[fg(r.rule)], ""),
        left,
        fill,
        right,
        paint(right_cap, &[fg(r.rule)], "")
    );
    fit_line(&line, w)
}

fn render_prompt_top(w: i64, split_col: Option<i64>) -> String {
    let r = roles();
    if w <= 1 {
        return fit_line("─", w);
    }
    if w == 2 {
        return fit_line(&paint("├┤", &[fg(r.rule)], ""), w);
    }
    let inner = (w - 2).max(0);
    let mut fill = "─".repeat(inner as usize);
    if let Some(sc) = split_col {
        if sc >= 1 && sc <= inner {
            let offset = sc - 1;
            fill = format!(
                "{}┴{}",
                "─".repeat(offset as usize),
                "─".repeat((inner - offset - 1) as usize)
            );
        }
    }
    fit_line(&paint(&format!("├{}┤", fill), &[fg(r.rule)], ""), w)
}

#[derive(Clone, Copy, Debug)]
struct PaneSplit {
    inner_w: i64,
    left_w: i64,
    right_w: i64,
    divider_col: i64,
}

fn pane_split(w: i64, boxed_prompt: bool) -> PaneSplit {
    let inner_w = if boxed_prompt { (w - 2).max(1) } else { w };
    let left_w = 1.max(
        (inner_w - 1).min(
            (w as f64 * CONVERSATION_SPLIT).floor() as i64 - if boxed_prompt { 2 } else { 0 },
        ),
    );
    let right_w = 1.max(inner_w - 1 - left_w);
    PaneSplit {
        inner_w,
        left_w,
        right_w,
        divider_col: if boxed_prompt { 1 + left_w } else { left_w },
    }
}

fn frame_body_row(line: &str, w: i64) -> String {
    if w <= 2 {
        return fit_line(line, w);
    }
    let rail = paint("│", &[fg(roles().rule)], "");
    fit_line(&format!("{}{}{}", rail, line, rail), w)
}

fn frame_inset_row(line: &str, w: i64) -> String {
    if w <= 4 {
        return fit_line(line, w);
    }
    fit_line(
        &format!(
            "{}{}{}",
            paint("│ ", &[fg(roles().rule)], ""),
            line,
            paint(" │", &[fg(roles().rule)], "")
        ),
        w,
    )
}

fn frame_input_lines(lines: &[String], w: i64) -> Vec<String> {
    let left = paint("│ ", &[fg(roles().rule)], "");
    let right = paint(" │", &[fg(roles().rule)], "");
    lines
        .iter()
        .map(|line| fit_line(&format!("{}{}{}", left, line, right), w))
        .collect()
}

fn alert_border(left_segs: &[Seg], base: &str, band: u8, w: i64) -> String {
    let r = roles();
    let code = vec![BOLD.to_string(), fg(band_ink(band))];
    let left = render_segs(left_segs, base);
    let right = render_segs(&[seg("─╯", code)], base);
    let fill_w = (w - sw(&left) - sw(&right)).max(0);
    let fill = if fill_w > 0 {
        render_segs(
            &[seg("─".repeat(fill_w as usize), vec![fg(r.rule)])],
            base,
        )
    } else {
        String::new()
    };
    fit_line(&format!("{}{}{}", left, fill, right), w)
}

fn render_footer(state: &ClientState, w: i64, boxed: bool) -> String {
    let r = roles();
    let badge = model_badge_text(state.model_info.as_ref());

    if let Some(banner) = &state.banner {
        let is_err = banner.level == "error";
        let base_idx = if is_err {
            error_panel_bg()
        } else {
            info_panel_bg()
        };
        let base = bg(base_idx);
        let icon = if is_err { "✕" } else { "●" };
        let text = one_line(&clean(&banner.text), (w - 4).max(1), "…");
        let code = vec![BOLD.to_string(), fg(band_ink(base_idx))];
        if boxed {
            let alert_text = one_line(&clean(&banner.text), (w - 13).max(1), "…");
            return alert_border(
                &[
                    seg("╰─ ", code.clone()),
                    seg(icon, code.clone()),
                    seg(" ", Vec::new()),
                    seg(alert_text, code.clone()),
                    seg(" ", Vec::new()),
                ],
                &base,
                base_idx,
                w,
            );
        }
        let segs = vec![
            seg(" ", Vec::new()),
            seg(icon, code.clone()),
            seg(" ", Vec::new()),
            seg(text, code),
        ];
        return fit_line(&render_segs(&segs, &base), w);
    }

    if !state.connected {
        let disc_idx = error_panel_bg();
        let base = bg(disc_idx);
        let disc_code = vec![BOLD.to_string(), fg(band_ink(disc_idx))];
        let disc_tail = vec![fg(readable_on(r.text, disc_idx))];
        if boxed {
            let tail_room = (w - 21).max(0);
            let tail_text = if tail_room > 0 {
                truncate_plain("· daemon unreachable — waiting for reconnect", tail_room, "…")
            } else {
                String::new()
            };
            return alert_border(
                &[
                    seg("╰─ ", disc_code.clone()),
                    seg("○", disc_code.clone()),
                    seg(" DISCONNECTED ", disc_code.clone()),
                    seg(tail_text.clone(), disc_tail.clone()),
                    seg(if !tail_text.is_empty() { " " } else { "" }, Vec::new()),
                ],
                &base,
                disc_idx,
                w,
            );
        }
        let segs = vec![
            seg(" ", Vec::new()),
            seg("○", disc_code.clone()),
            seg(" DISCONNECTED ", disc_code.clone()),
            seg(
                "· daemon unreachable — waiting for reconnect ",
                disc_tail,
            ),
        ];
        return fit_line(&render_segs(&segs, &base), w);
    }

    let use_ctx = context_use_of(state.agents.get(&state.selected_agent_id));
    let sess_raw = if !state.session.id.is_empty() {
        state.session.id.clone()
    } else if !state.session.title.is_empty() {
        state.session.title.clone()
    } else {
        "—".to_string()
    };
    let session = one_line(&clean(&sess_raw), 16, "…");
    let mut hints: Vec<Seg> = vec![
        seg(
            if w >= 42 { "● connected" } else { "●" },
            vec![fg(r.ok)],
        ),
        match use_ctx {
            Some(u) => seg(
                format!(" · ctx {}%", (u.pct + 0.5).floor() as i64),
                context_gauge_codes(u.pct),
            ),
            None => seg(" · ctx —", vec![fg(hint_grey())]),
        },
    ];
    let room = w - segs_width(&hints) - 13;
    let model = truncate_plain(
        if !badge.is_empty() { &badge } else { "model —" },
        ((room as f64 * 0.55).floor() as i64).max(1),
        "…",
    );
    if room >= 4 {
        hints.push(seg(
            format!(" · {}", model),
            vec![BOLD.to_string(), fg(r.brand)],
        ));
    }
    let remaining = w - segs_width(&hints) - 10;
    if remaining > 0 {
        let label = if remaining >= 16 {
            format!("session {}", session)
        } else {
            session.clone()
        };
        hints.push(seg(
            format!(" · {}", truncate_plain(&label, remaining, "…")),
            vec![fg(r.text)],
        ));
    }
    let mut right_segs: Vec<Seg> = Vec::new();
    let tool_cursor_active = state
        .tool_cursor
        .as_deref()
        .map(|s| !s.is_empty())
        .unwrap_or(false);
    let actions: [&str; 3] = if tool_cursor_active {
        [
            "↑↓ group · ^E toggle · Esc done",
            "^E toggle",
            "^E",
        ]
    } else if state.map_focused || state.map_fullscreen {
        ["↑↓ agent · Tab chat", "↑↓ agent", "↑↓ agent"]
    } else {
        [
            "Tab focus · ^B map · ^T details · ^E group",
            "Tab focus · ^B map",
            "Tab focus",
        ]
    };
    if let Some(hint) = actions
        .iter()
        .find(|text| pc(text) + segs_width(&hints) + 8 <= w)
    {
        right_segs.push(seg(
            format!(" {}", hint),
            vec![fg(hint_key_grey())],
        ));
    }

    if !boxed {
        let mut left_segs: Vec<Seg> = vec![seg(" ", Vec::new())];
        left_segs.extend(hints);
        left_segs.push(seg(" ", Vec::new()));
        let left = render_segs(&left_segs, "");
        let mut rr = right_segs;
        rr.push(seg(" ", Vec::new()));
        let right = render_segs(&rr, "");
        return fit_line(&two_sides(&left, &right, w, false), w);
    }
    let mut left_segs: Vec<Seg> = vec![seg("─ ", vec![fg(r.rule)])];
    left_segs.extend(hints);
    left_segs.push(seg(" ", Vec::new()));
    let mut border_right = right_segs;
    border_right.push(seg(" ", Vec::new()));
    border_right.push(seg("─", vec![fg(r.rule)]));
    compose_border(&left_segs, &border_right, w, "╰", "╯", None)
}

// ---------------------------------------------------------------------------
// Overlay dialogs
// ---------------------------------------------------------------------------

fn dialog_roles(state: &ClientState) -> MenuRoles {
    let mut rr = MenuRoles::from_theme(&state_roles(state));
    if !light_ink() {
        rr.hint_fg = Some(242);
        rr.selected_hint_fg = Some(252);
        rr.gutter_accent_fg = Some(111);
        rr.label_accent_fg = Some(242);
        rr.label_accent_selected_fg = Some(245);
    }
    rr
}

fn dialog_hint(w: i64, wide: &str) -> String {
    if w >= 72 {
        wide.to_string()
    } else {
        "↑↓ · Enter · Esc".to_string()
    }
}

fn render_command_palette(state: &ClientState, w: i64, rows: i64) -> Vec<String> {
    if w <= 0 || rows <= 0 {
        return Vec::new();
    }
    let pal = state.palette.as_ref();
    let items = pal.map(|p| p.items.as_slice()).unwrap_or(&[]);
    let content_w = (w - 6).max(0);
    let label_of = |it: &crate::types::SlashCommandSuggestion| -> String {
        if !it.usage.is_empty() {
            it.usage.clone()
        } else {
            format!("/{}", it.name)
        }
    };
    let widest_label = items
        .iter()
        .map(|it| pc(&label_of(it)))
        .max()
        .unwrap_or(0);
    let usage_w = 28
        .min(12.max((content_w as f64 * 0.27).floor() as i64).max(widest_label));
    let desc_w = content_w - usage_w - 2;
    let menu_items: Vec<MenuItem> = items
        .iter()
        .map(|it| MenuItem {
            label: label_of(it),
            hint: Some(if desc_w >= 8 {
                truncate_plain(&it.description, desc_w, "…")
            } else {
                String::new()
            }),
            group: None,
            active: None,
            label_accent: None,
            id: Some(it.name.clone()),
        })
        .collect();
    let spec = MenuSpec {
        title: "◆ COMMANDS".to_string(),
        items: menu_items,
        selected: pal.map(|p| p.selected as i64).unwrap_or(0),
        query: None,
        hint: Some("↑/↓ select · Tab complete · Enter run · Esc close".to_string()),
        empty_text: Some("No matching commands — press Esc to clear".to_string()),
        searchable: Some(false),
        roles: Some(dialog_roles(state)),
    };
    render_menu(&spec, w, rows)
}

fn render_model_picker(state: &ClientState, w: i64, rows: i64) -> Vec<String> {
    let picker = match state.model_picker.as_ref() {
        Some(p) => p,
        None => return Vec::new(),
    };
    if rows <= 0 || w <= 0 {
        return Vec::new();
    }
    let visible = visible_model_items(Some(picker));
    let selected = clamp_model_picker_selection(picker) as i64;
    let query = one_line(&clean(&picker.query), 40, "…")
        .trim()
        .to_string();
    let menu_items: Vec<MenuItem> = visible
        .iter()
        .map(|it| MenuItem {
            label: format!("{}/{}", it.provider, it.model),
            hint: Some(if it.active == Some(true) {
                "active".to_string()
            } else {
                it.source.clone().unwrap_or_default()
            }),
            group: None,
            active: it.active,
            label_accent: Some(it.provider.clone()),
            id: Some(format!("{}/{}", it.provider, it.model)),
        })
        .collect();
    let spec = MenuSpec {
        title: "Select model".to_string(),
        items: menu_items,
        selected,
        query: Some(query.clone()),
        hint: Some(dialog_hint(
            w,
            "↑↓ select · Enter switch · type to search · Esc close",
        )),
        empty_text: Some(if !query.is_empty() {
            format!("no models match \"{}\"", query)
        } else {
            "no models available".to_string()
        }),
        searchable: None,
        roles: Some(dialog_roles(state)),
    };
    render_menu(&spec, w, rows)
}

fn visible_theme_rows(picker: &ThemePickerState) -> Vec<ThemePickerItem> {
    let items = &picker.items;
    let text = picker.query.trim().to_lowercase();
    if text.is_empty() {
        return items.clone();
    }
    let terms: Vec<&str> = text.split_whitespace().filter(|t| !t.is_empty()).collect();
    items
        .iter()
        .filter(|it| {
            let hay = format!("{} {} {}", it.id, it.name, it.description).to_lowercase();
            terms.iter().all(|t| hay.contains(t))
        })
        .cloned()
        .collect()
}

fn render_theme_picker(state: &ClientState, w: i64, rows: i64) -> Vec<String> {
    let picker = match state.theme_picker.as_ref() {
        Some(p) => p,
        None => return Vec::new(),
    };
    if rows <= 0 || w <= 0 {
        return Vec::new();
    }
    let visible = visible_theme_rows(picker);
    let selected = if visible.is_empty() {
        0
    } else {
        picker.selected.min(visible.len() - 1) as i64
    };
    let query = one_line(&clean(&picker.query), 40, "…")
        .trim()
        .to_string();
    let menu_items: Vec<MenuItem> = visible
        .iter()
        .map(|t| {
            let name = t.name.trim();
            MenuItem {
                label: if !name.is_empty() {
                    name.to_string()
                } else {
                    t.id.clone()
                },
                hint: Some(t.description.clone()),
                group: None,
                active: t.active,
                label_accent: None,
                id: Some(t.id.clone()),
            }
        })
        .collect();
    let spec = MenuSpec {
        title: "Select theme".to_string(),
        items: menu_items,
        selected,
        query: Some(query.clone()),
        hint: Some(dialog_hint(
            w,
            "↑↓ select · Enter apply · type to search · Esc close",
        )),
        empty_text: Some(if !query.is_empty() {
            format!("no themes match \"{}\"", query)
        } else {
            "no themes available".to_string()
        }),
        searchable: None,
        roles: Some(dialog_roles(state)),
    };
    render_menu(&spec, w, rows)
}

fn render_session_picker(state: &ClientState, w: i64, rows: i64) -> Vec<String> {
    let picker = match state.session_picker.as_ref() {
        Some(p) => p,
        None => return Vec::new(),
    };
    if rows <= 0 || w <= 0 {
        return Vec::new();
    }
    let items = &picker.items;
    let selected = if items.is_empty() {
        0
    } else {
        picker.selected.min(items.len() - 1) as i64
    };
    let live_id = state.session.id.clone();
    let menu_items: Vec<MenuItem> = items
        .iter()
        .map(|s| {
            let id = s.id.clone();
            let title = s.title.trim();
            let label = s.label.as_deref().unwrap_or("").trim();
            let label_out = if !title.is_empty() {
                title.to_string()
            } else if !label.is_empty() {
                label.to_string()
            } else {
                id.clone()
            };
            MenuItem {
                label: label_out,
                hint: None,
                group: None,
                active: Some(!live_id.is_empty() && id == live_id),
                label_accent: None,
                id: Some(id),
            }
        })
        .collect();
    let spec = MenuSpec {
        title: "Sessions".to_string(),
        items: menu_items,
        selected,
        query: None,
        hint: Some(dialog_hint(w, "↑↓ select · Enter switch · Esc close")),
        empty_text: Some("no sessions".to_string()),
        searchable: Some(false),
        roles: Some(dialog_roles(state)),
    };
    render_menu(&spec, w, rows)
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

fn surface(line: &str, rgb: Option<&str>) -> String {
    let rgb = match rgb {
        Some(r) => r,
        None => return line.to_string(),
    };
    let base = format!("\x1b[48;2;{}m{}", rgb, fg(roles().text));
    let replaced = line.replace(RESET, &format!("{}{}", RESET, base));
    format!("{}{}{}", base, replaced, RESET)
}

pub fn render_frame(state: &ClientState, width: i64, height: i64) -> String {
    let prev_roles = roles();
    let prev_theme_id = theme_id();
    let theme = state_theme(state);
    set_current(theme.roles, theme.id);
    let frame = render_frame_with_roles(state, width, height);
    let out = match theme.surfaces.as_ref() {
        Some(s) if !frame.is_empty() => frame
            .split('\n')
            .map(|line| surface(line, Some(s.frame)))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => frame,
    };
    set_current(prev_roles, prev_theme_id);
    out
}

fn push_pane(lines: &mut Vec<String>, line: &str, rgb: Option<&str>, boxed: bool, w: i64) {
    let row = surface(line, rgb);
    lines.push(if boxed {
        frame_body_row(&row, w)
    } else {
        row
    });
}

fn render_frame_with_roles(state: &ClientState, width: i64, height: i64) -> String {
    let w = width.max(1);
    let h = height.max(0);
    if h <= 0 {
        return String::new();
    }
    let boxed_prompt = h >= 4 && w >= 12;
    let inner_w = if boxed_prompt { (w - 2).max(1) } else { w };
    let fullscreen = state.map_fullscreen;
    let theme = state_theme(state);
    let surfaces = theme.surfaces.as_ref();
    let split = if !fullscreen && !state.map_hidden && w >= 30 && h >= 5 {
        Some(pane_split(w, boxed_prompt))
    } else {
        None
    };
    let split_col = split.map(|s| s.divider_col);
    let input_w = if boxed_prompt { (w - 4).max(1) } else { w };
    let input_lines_raw = render_input_lines(state, input_w);
    let input_lines = if boxed_prompt {
        frame_input_lines(&input_lines_raw, w)
    } else {
        input_lines_raw
    };
    let tail_input = input_lines
        .last()
        .cloned()
        .unwrap_or_else(|| fit_line("", w));
    let attach_raw = render_attachments_line(state, inner_w);
    let attach_line = attach_raw.map(|l| {
        if boxed_prompt {
            frame_body_row(&l, w)
        } else {
            l
        }
    });
    let attach_h: i64 = if attach_line.is_some() { 1 } else { 0 };

    let mut lines: Vec<String> = vec![render_header(state, w, split_col)];
    if h == 1 {
        return lines.join("\n");
    }
    if h == 2 {
        lines.push(tail_input);
        return lines.join("\n");
    }
    if h == 3 {
        lines.push(tail_input);
        lines.push(render_footer(state, w, false));
        return lines.join("\n");
    }
    if h == 4 {
        lines.push(if boxed_prompt {
            render_prompt_top(w, None)
        } else {
            render_rule(w)
        });
        lines.push(tail_input);
        lines.push(render_footer(state, w, boxed_prompt));
        return lines.join("\n");
    }

    let chrome_h: i64 = 3;
    let input_h = 1.max(
        (input_lines.len() as i64).min((h - chrome_h - attach_h - 1).max(1)),
    );
    let shown_input: Vec<String> = input_lines[(input_lines.len() as i64 - input_h).max(0) as usize..]
        .to_vec();

    let mut model_picker_h: i64 = 0;
    let mut theme_picker_h: i64 = 0;
    let mut session_picker_h: i64 = 0;
    let mut palette_h: i64 = 0;
    if h >= 10 {
        let max_dialog = 4.max(12.min(h - chrome_h - input_h - attach_h - 2));
        if state.model_picker.is_some() {
            let visible_count = visible_model_items(state.model_picker.as_ref()).len() as i64;
            model_picker_h = (2 + 1.max(visible_count.max(1).min(8))).min(max_dialog);
        } else if state.theme_picker.is_some() {
            let visible_count = visible_theme_rows(state.theme_picker.as_ref().unwrap()).len() as i64;
            theme_picker_h = (2 + 1.max(visible_count.max(1).min(8))).min(max_dialog);
        } else if let Some(sp) = state.session_picker.as_ref() {
            let item_count = sp.items.len() as i64;
            session_picker_h = (2 + 1.max(item_count.max(1).min(8))).min(max_dialog);
        } else if let Some(pal) = state.palette.as_ref() {
            let item_count = pal.items.len() as i64;
            palette_h = (2 + 1.max(item_count)).min(max_dialog);
        }
    }
    let body_h = (h
        - chrome_h
        - input_h
        - palette_h
        - model_picker_h
        - theme_picker_h
        - session_picker_h
        - attach_h)
        .max(0);

    if state.map_hidden && !fullscreen {
        for line in render_conversation_pane(state, inner_w, body_h) {
            push_pane(
                &mut lines,
                &line,
                surfaces.map(|s| s.conversation),
                boxed_prompt,
                w,
            );
        }
    } else if fullscreen {
        for l in render_right_pane(state, inner_w, body_h, true) {
            push_pane(&mut lines, &l, surfaces.map(|s| s.map), boxed_prompt, w);
        }
    } else if w < 30 {
        let right_h = if body_h >= 2 {
            ((body_h as f64 * 0.55).floor() as i64).max(1)
        } else {
            0
        };
        let left_h = body_h - right_h;
        for l in render_right_pane(state, inner_w, right_h, false) {
            push_pane(&mut lines, &l, surfaces.map(|s| s.map), boxed_prompt, w);
        }
        for l in render_conversation_pane(state, inner_w, left_h) {
            push_pane(
                &mut lines,
                &l,
                surfaces.map(|s| s.conversation),
                boxed_prompt,
                w,
            );
        }
    } else {
        let cols = split.unwrap_or_else(|| pane_split(w, boxed_prompt));
        let left = render_conversation_pane(state, cols.left_w, body_h);
        let right = render_right_pane(state, cols.right_w, body_h, false);
        let divider = paint("│", &[fg(roles().rule)], "");
        for i in 0..body_h as usize {
            let l = left
                .get(i)
                .cloned()
                .unwrap_or_else(|| fit_line("", cols.left_w));
            let r = right
                .get(i)
                .cloned()
                .unwrap_or_else(|| fit_line("", cols.right_w));
            let row = format!(
                "{}{}{}",
                surface(&l, surfaces.map(|s| s.conversation)),
                divider,
                surface(&r, surfaces.map(|s| s.map))
            );
            lines.push(if boxed_prompt {
                frame_body_row(&row, w)
            } else {
                row
            });
        }
    }

    let dialog_w = if boxed_prompt { (w - 4).max(1) } else { w };
    let push_dialog = |lines: &mut Vec<String>, rows: Vec<String>| {
        for l in rows {
            lines.push(if boxed_prompt {
                frame_inset_row(&l, w)
            } else {
                l
            });
        }
    };
    if session_picker_h > 0 {
        push_dialog(
            &mut lines,
            render_session_picker(state, dialog_w, session_picker_h),
        );
    }
    if palette_h > 0 {
        push_dialog(
            &mut lines,
            render_command_palette(state, dialog_w, palette_h),
        );
    }
    if theme_picker_h > 0 {
        push_dialog(
            &mut lines,
            render_theme_picker(state, dialog_w, theme_picker_h),
        );
    }
    if model_picker_h > 0 {
        push_dialog(
            &mut lines,
            render_model_picker(state, dialog_w, model_picker_h),
        );
    }
    if let Some(al) = attach_line {
        lines.push(al);
    }
    lines.push(if boxed_prompt {
        render_prompt_top(w, split_col)
    } else {
        render_rule(w)
    });
    for l in shown_input {
        lines.push(l);
    }
    lines.push(render_footer(state, w, boxed_prompt));

    while (lines.len() as i64) < h {
        lines.push(fit_line("", w));
    }
    let frame: Vec<String> = lines.into_iter().take(h as usize).collect();
    let decorated = decorate_frame_border(
        &frame,
        w as f64,
        &BorderFxOptions {
            tick: tick_of(state),
            active: is_working_state(state),
            colors: None,
            count: None,
            trail: None,
        },
    );
    decorated.join("\n")
}
