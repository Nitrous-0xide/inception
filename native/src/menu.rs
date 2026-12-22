//! Shared dialog/menu renderer for the INCEPTION TUI. Mirrors src/menu.ts at v0.1.20.

use crate::format::ansi::{BOLD, ITALIC};
use crate::format::{
    bg, fg, one_line, plain_width, str_width, strip_ansi, truncate_plain,
};
use crate::theme::ThemeRoles;

pub const DEFAULT_MENU_HINT: &str = "↑↓ select · Enter choose · type to search · Esc close";
pub const DEFAULT_MENU_HINT_NOSEARCH: &str = "↑↓ select · Enter choose · Esc close";
const SHORT_MENU_HINT: &str = "↑↓ · Enter · Esc";
const DEFAULT_EMPTY_TEXT: &str = "nothing to show";
const GROUP_MIN_WIDTH: i64 = 24;
const WIDE_HINT_WIDTH: i64 = 72;

#[derive(Clone, Debug, Default)]
pub struct MenuItem {
    pub label: String,
    pub hint: Option<String>,
    pub group: Option<String>,
    pub active: Option<bool>,
    pub label_accent: Option<String>,
    pub id: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct MenuRoles {
    pub rule: Option<u8>,
    pub accent: Option<u8>,
    pub brand: Option<u8>,
    pub accent_soft: Option<u8>,
    pub faint: Option<u8>,
    pub text_dim: Option<u8>,
    pub muted: Option<u8>,
    pub selection_fg: Option<u8>,
    pub selection_bg: Option<u8>,
    pub ok: Option<u8>,
    pub hint_fg: Option<u8>,
    pub selected_hint_fg: Option<u8>,
    pub gutter_accent_fg: Option<u8>,
    pub label_accent_fg: Option<u8>,
    pub label_accent_selected_fg: Option<u8>,
}

impl MenuRoles {
    pub fn from_theme(roles: &ThemeRoles) -> Self {
        MenuRoles {
            rule: Some(roles.rule),
            accent: Some(roles.accent),
            brand: Some(roles.brand),
            accent_soft: Some(roles.accent_soft),
            faint: Some(roles.faint),
            text_dim: Some(roles.text_dim),
            muted: Some(roles.muted),
            selection_fg: Some(roles.selection_fg),
            selection_bg: Some(roles.selection_bg),
            ok: Some(roles.ok),
            hint_fg: None,
            selected_hint_fg: None,
            gutter_accent_fg: None,
            label_accent_fg: None,
            label_accent_selected_fg: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct MenuSpec {
    pub title: String,
    pub items: Vec<MenuItem>,
    pub selected: i64,
    pub query: Option<String>,
    pub hint: Option<String>,
    pub empty_text: Option<String>,
    pub searchable: Option<bool>,
    pub roles: Option<MenuRoles>,
}

#[derive(Clone, Debug)]
struct Seg {
    text: String,
    codes: Vec<String>,
}

#[derive(Clone, Copy)]
struct ResolvedRoles {
    rule: u8,
    accent: u8,
    faint: u8,
    text_dim: u8,
    muted: u8,
    selection_fg: u8,
    selection_bg: u8,
    ok: u8,
    hint_fg: u8,
    selected_hint_fg: u8,
    gutter_accent_fg: u8,
    label_accent_fg: u8,
    label_accent_selected_fg: u8,
}

fn resolve_roles(roles: Option<&MenuRoles>) -> ResolvedRoles {
    let r = roles;
    ResolvedRoles {
        rule: r.and_then(|x| x.rule).unwrap_or(238),
        accent: r
            .and_then(|x| x.accent)
            .or_else(|| r.and_then(|x| x.brand))
            .unwrap_or(110),
        faint: r.and_then(|x| x.faint).unwrap_or(240),
        text_dim: r.and_then(|x| x.text_dim).unwrap_or(255),
        muted: r.and_then(|x| x.muted).unwrap_or(244),
        selection_fg: r.and_then(|x| x.selection_fg).unwrap_or(231),
        selection_bg: r.and_then(|x| x.selection_bg).unwrap_or(236),
        ok: r.and_then(|x| x.ok).unwrap_or(108),
        hint_fg: r
            .and_then(|x| x.hint_fg)
            .or_else(|| r.and_then(|x| x.accent_soft))
            .unwrap_or(242),
        selected_hint_fg: r
            .and_then(|x| x.selected_hint_fg)
            .or_else(|| r.and_then(|x| x.selection_fg))
            .unwrap_or(252),
        gutter_accent_fg: r
            .and_then(|x| x.gutter_accent_fg)
            .or_else(|| r.and_then(|x| x.accent))
            .unwrap_or(111),
        label_accent_fg: r
            .and_then(|x| x.label_accent_fg)
            .or_else(|| r.and_then(|x| x.muted))
            .unwrap_or(242),
        label_accent_selected_fg: r
            .and_then(|x| x.label_accent_selected_fg)
            .or_else(|| r.and_then(|x| x.text_dim))
            .unwrap_or(245),
    }
}

// ---------------------------------------------------------------------------
// Text cleaning and ANSI line composition
// ---------------------------------------------------------------------------

pub fn clean(s: &str) -> String {
    let stripped = strip_ansi(s);
    let mut out = String::with_capacity(stripped.len());
    let mut chars = stripped.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push(' ');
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
        out.push_str(crate::format::ansi::RESET);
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
    out.push_str(crate::format::ansi::RESET);
    out.push_str(base);
    out
}

fn fit_line(s: &str, width: i64) -> String {
    if width <= 0 {
        return String::new();
    }
    let w = str_width(s) as i64;
    if w > width {
        let t = crate::format::truncate_ansi(s, width, "…");
        let tw = str_width(&t) as i64;
        let mut out = t;
        if tw < width {
            out.push_str(&" ".repeat((width - tw) as usize));
        }
        out.push_str(crate::format::ansi::RESET);
        return out;
    }
    if w == width {
        let mut out = s.to_string();
        out.push_str(crate::format::ansi::RESET);
        return out;
    }
    let mut out = s.to_string();
    out.push_str(&" ".repeat((width - w) as usize));
    out.push_str(crate::format::ansi::RESET);
    out
}

fn compose_border(
    left_segs: &[Seg],
    right_segs: &[Seg],
    w: i64,
    left_cap: &str,
    right_cap: &str,
    rule: u8,
) -> String {
    let inner = (w - 2).max(0);
    let mut left = render_segs(left_segs, "");
    let mut right = render_segs(right_segs, "");
    let mut lw = str_width(&left) as i64;
    let mut rw = str_width(&right) as i64;
    if lw + rw + 1 > inner {
        if rw + 1 <= inner {
            let keep = inner - rw - 1;
            left = if keep > 0 {
                crate::format::truncate_ansi(&left, keep, "…")
            } else {
                String::new()
            };
            lw = str_width(&left) as i64;
        } else {
            left = String::new();
            lw = 0;
            right = if inner > 1 {
                crate::format::truncate_ansi(&right, inner - 1, "…")
            } else {
                String::new()
            };
            rw = str_width(&right) as i64;
        }
    }
    let fill_w = (inner - lw - rw).max(0);
    let fill = if fill_w > 0 {
        paint(&"─".repeat(fill_w as usize), &[fg(rule)], "")
    } else {
        String::new()
    };
    let mut line = paint(left_cap, &[fg(rule)], "");
    line.push_str(&left);
    line.push_str(&fill);
    line.push_str(&right);
    line.push_str(&paint(right_cap, &[fg(rule)], ""));
    fit_line(&line, w)
}

fn full_width_line(segs: &[Seg], base: &str, w: i64) -> String {
    if w <= 0 {
        return String::new();
    }
    let rendered = render_segs(segs, base);
    let width = str_width(&rendered) as i64;
    let padded = if width < w {
        format!("{}{}{}", rendered, " ".repeat((w - width) as usize), crate::format::ansi::RESET)
    } else {
        rendered
    };
    fit_line(&padded, w)
}

fn box_content_row(segs: &[Seg], base: &str, w: i64, rule: u8) -> String {
    let inner_w = (w - 4).max(0);
    let mut used: i64 = 0;
    let mut fitted: Vec<Seg> = Vec::new();
    for s in segs {
        if s.text.is_empty() {
            continue;
        }
        let sw = plain_width(&s.text) as i64;
        if used + sw <= inner_w {
            fitted.push(s.clone());
            used += sw;
            continue;
        }
        let room = inner_w - used;
        if room > 0 {
            let t = truncate_plain(&s.text, room, "…");
            used += plain_width(&t) as i64;
            fitted.push(Seg {
                text: t,
                codes: s.codes.clone(),
            });
        }
        break;
    }
    let pad = " ".repeat((inner_w - used).max(0) as usize);
    let mut all: Vec<Seg> = Vec::with_capacity(fitted.len() + 3);
    all.push(Seg {
        text: "│ ".to_string(),
        codes: vec![fg(rule)],
    });
    all.extend(fitted);
    all.push(Seg {
        text: format!("{} ", pad),
        codes: Vec::new(),
    });
    all.push(Seg {
        text: "│".to_string(),
        codes: vec![fg(rule)],
    });
    full_width_line(&all, base, w)
}

// ---------------------------------------------------------------------------
// Selection window
// ---------------------------------------------------------------------------

pub fn clamp_menu_selection(selected: i64, item_count: i64) -> i64 {
    let n = item_count.max(0);
    if n == 0 {
        return 0;
    }
    selected.max(0).min(n - 1)
}

pub fn menu_window(item_count: i64, selected: i64, item_rows: i64) -> (i64, i64) {
    let n = item_count.max(0);
    let rows = item_rows.max(1);
    if n == 0 {
        return (0, 0);
    }
    let sel = clamp_menu_selection(selected, n);
    let start = if n <= rows {
        0
    } else {
        (sel - rows / 2).max(0).min(n - rows)
    };
    let end = n.min(rows.min(n) + start);
    (start, end)
}

#[derive(Clone, Debug)]
enum PlannedRow {
    Group(String),
    Item,
}

fn plan_rows(items: &[MenuItem], start: i64, item_rows: i64, show_groups: bool) -> Vec<PlannedRow> {
    let mut rows: Vec<PlannedRow> = Vec::new();
    let mut i = start.max(0) as usize;
    while i < items.len() && (rows.len() as i64) < item_rows {
        let it = &items[i];
        let group = if show_groups {
            clean(it.group.as_deref().unwrap_or("")).trim().to_string()
        } else {
            String::new()
        };
        let prev_group = if show_groups && i > 0 {
            clean(items[i - 1].group.as_deref().unwrap_or(""))
                .trim()
                .to_string()
        } else {
            String::new()
        };
        if !group.is_empty() && group != prev_group && (rows.len() as i64) + 1 < item_rows {
            rows.push(PlannedRow::Group(group));
        }
        if (rows.len() as i64) < item_rows {
            rows.push(PlannedRow::Item);
        }
        i += 1;
    }
    rows
}

fn planned_item_indexes(rows: &[PlannedRow], start: i64) -> Vec<i64> {
    let mut out: Vec<i64> = Vec::with_capacity(rows.len());
    let mut next = start;
    for r in rows {
        match r {
            PlannedRow::Group(_) => out.push(-1),
            PlannedRow::Item => {
                out.push(next);
                next += 1;
            }
        }
    }
    out
}

fn shows_selection(rows: &[PlannedRow], start: i64, selected: i64) -> bool {
    planned_item_indexes(rows, start).contains(&selected)
}

// ---------------------------------------------------------------------------
// Row builders
// ---------------------------------------------------------------------------

fn label_accent_head(label: &str, label_accent: Option<&str>) -> String {
    let accent = match label_accent {
        Some(a) => clean(a),
        None => String::new(),
    };
    if accent.is_empty() {
        return String::new();
    }
    let cut = match label.rfind('/') {
        Some(c) if c > 0 => c,
        _ => return String::new(),
    };
    let head = &label[..cut];
    if head == accent {
        head.to_string()
    } else {
        String::new()
    }
}

fn push_seg(segs: &mut Vec<Seg>, used: &mut i64, text: &str, codes: Vec<String>) {
    if text.is_empty() {
        return;
    }
    segs.push(Seg {
        text: text.to_string(),
        codes,
    });
    *used += plain_width(text) as i64;
}

fn item_segs(
    item: &MenuItem,
    is_sel: bool,
    inner_w: i64,
    reserve_dot: bool,
    rr: &ResolvedRoles,
) -> Vec<Seg> {
    let mut segs: Vec<Seg> = Vec::new();
    let mut used: i64 = 0;

    if inner_w >= 4 {
        push_seg(
            &mut segs,
            &mut used,
            if is_sel { "▸ " } else { "  " },
            vec![
                BOLD.to_string(),
                fg(if is_sel { rr.gutter_accent_fg } else { rr.faint }),
            ],
        );
    }
    let active = item.active == Some(true);
    if reserve_dot && inner_w - used >= 3 {
        push_seg(
            &mut segs,
            &mut used,
            if active { "● " } else { "  " },
            vec![
                BOLD.to_string(),
                fg(if active { rr.ok } else { rr.faint }),
            ],
        );
    }

    let label = clean(&item.label);
    let hint = clean(item.hint.as_deref().unwrap_or(""));
    let remaining = (inner_w - used).max(0);
    let label_w = plain_width(&label) as i64;
    let hint_w = plain_width(&hint) as i64;
    let mut hint_text = String::new();
    let mut label_budget = remaining;
    if hint_w > 0 {
        let sep = 2;
        let room = remaining - sep - label_w.min(8);
        if room >= 1 {
            hint_text = truncate_plain(&hint, hint_w.min(room), "…");
            label_budget = (remaining - sep - plain_width(&hint_text) as i64).max(0);
        }
    }

    let label_shown = truncate_plain(&label, label_budget, "…");
    let label_fg = if is_sel { rr.selection_fg } else { rr.text_dim };
    let head = label_accent_head(&label, item.label_accent.as_deref());
    if !head.is_empty()
        && label_shown.starts_with(&format!("{}/", head))
        && label_shown.chars().count() > head.chars().count() + 1
    {
        push_seg(
            &mut segs,
            &mut used,
            &head,
            vec![fg(if is_sel {
                rr.label_accent_selected_fg
            } else {
                rr.label_accent_fg
            })],
        );
        push_seg(&mut segs, &mut used, "/", vec![fg(rr.faint)]);
        push_seg(
            &mut segs,
            &mut used,
            &label_shown[head.len() + 1..],
            vec![BOLD.to_string(), fg(label_fg)],
        );
    } else {
        push_seg(
            &mut segs,
            &mut used,
            &label_shown,
            vec![BOLD.to_string(), fg(label_fg)],
        );
    }
    if !hint_text.is_empty() {
        push_seg(&mut segs, &mut used, "  ", Vec::new());
        push_seg(
            &mut segs,
            &mut used,
            &hint_text,
            vec![fg(if is_sel { rr.selected_hint_fg } else { rr.muted })],
        );
    }
    segs
}

fn group_segs(group: &str, inner_w: i64, rr: &ResolvedRoles) -> Vec<Seg> {
    let text = truncate_plain(group, (inner_w - 2).max(0), "…");
    if text.is_empty() {
        return Vec::new();
    }
    vec![
        Seg {
            text: "  ".to_string(),
            codes: Vec::new(),
        },
        Seg {
            text,
            codes: vec![fg(rr.hint_fg)],
        },
    ]
}

fn empty_segs(text: &str, rr: &ResolvedRoles) -> Vec<Seg> {
    vec![Seg {
        text: format!("  {}", clean(text)),
        codes: vec![fg(rr.muted), ITALIC.to_string()],
    }]
}

// ---------------------------------------------------------------------------
// renderMenu
// ---------------------------------------------------------------------------

pub fn render_menu(spec: &MenuSpec, width: i64, rows: i64) -> Vec<String> {
    let w = width;
    let r = rows;
    if r <= 0 {
        return Vec::new();
    }
    if w <= 0 {
        return vec![String::new(); r as usize];
    }

    let items = &spec.items;
    let rr = resolve_roles(spec.roles.as_ref());

    // ---- top border
    let title_text = clean(&spec.title);
    let mut title_segs: Vec<Seg> = vec![Seg {
        text: "─ ".to_string(),
        codes: vec![fg(rr.rule)],
    }];
    if !title_text.is_empty() {
        title_segs.push(Seg {
            text: title_text,
            codes: vec![BOLD.to_string(), fg(rr.accent)],
        });
        title_segs.push(Seg {
            text: " ".to_string(),
            codes: Vec::new(),
        });
    }
    let searchable = spec.searchable != Some(false);
    let query = one_line(&clean(spec.query.as_deref().unwrap_or("")), 40, "…")
        .trim()
        .to_string();
    let search_segs: Vec<Seg> = if searchable {
        vec![
            Seg {
                text: if !query.is_empty() {
                    format!(" search: {} ", query)
                } else {
                    " search… ".to_string()
                },
                codes: vec![fg(if !query.is_empty() { rr.text_dim } else { rr.faint })],
            },
            Seg {
                text: "─".to_string(),
                codes: vec![fg(rr.rule)],
            },
        ]
    } else {
        Vec::new()
    };
    let title_w: i64 = title_segs.iter().map(|s| plain_width(&s.text) as i64).sum();
    let search_w: i64 = search_segs.iter().map(|s| plain_width(&s.text) as i64).sum();
    let top_right: &[Seg] = if !search_segs.is_empty() && title_w + search_w + 1 <= w - 2 {
        &search_segs
    } else {
        &[]
    };
    let top = compose_border(&title_segs, top_right, w, "╭", "╮", rr.rule);

    // ---- body
    let item_rows = (r - 2).max(1);
    let mut body: Vec<String> = Vec::new();
    let mut selected: i64 = 0;

    if items.is_empty() {
        let raw = clean(spec.empty_text.as_deref().unwrap_or(""));
        let text = if raw.trim().is_empty() {
            DEFAULT_EMPTY_TEXT
        } else {
            &raw
        };
        body.push(box_content_row(&empty_segs(text, &rr), "", w, rr.rule));
    } else {
        selected = clamp_menu_selection(spec.selected, items.len() as i64);
        let inner_w = (w - 4).max(0);
        let show_groups = w >= GROUP_MIN_WIDTH;
        let mut start = menu_window(items.len() as i64, selected, item_rows).0;
        let mut plan = plan_rows(items, start, item_rows, show_groups);
        while !shows_selection(&plan, start, selected) && start < selected {
            start += 1;
            plan = plan_rows(items, start, item_rows, show_groups);
        }
        if !shows_selection(&plan, start, selected) {
            start = selected;
            plan = plan_rows(items, start, item_rows, false);
        }

        let indexes = planned_item_indexes(&plan, start);
        let reserve_dot = indexes.iter().any(|i| {
            *i >= 0 && items.get(*i as usize).map(|it| it.active == Some(true)).unwrap_or(false)
        });
        for (k, row) in plan.iter().enumerate() {
            let idx = indexes[k];
            match row {
                PlannedRow::Group(text) => {
                    body.push(box_content_row(
                        &group_segs(text, inner_w, &rr),
                        "",
                        w,
                        rr.rule,
                    ));
                }
                PlannedRow::Item => {
                    let it = items.get(idx as usize);
                    let is_sel = idx == selected;
                    let segs = match it {
                        Some(it) => item_segs(it, is_sel, inner_w, reserve_dot, &rr),
                        None => Vec::new(),
                    };
                    let base = if is_sel {
                        bg(rr.selection_bg)
                    } else {
                        String::new()
                    };
                    body.push(box_content_row(&segs, &base, w, rr.rule));
                }
            }
        }
    }
    while (body.len() as i64) < item_rows {
        body.push(box_content_row(&[], "", w, rr.rule));
    }
    body.truncate(item_rows.max(0) as usize);

    // ---- bottom border
    let total = items.len() as i64;
    let pos = if total > 0 {
        format!("{}/{}", selected + 1, total)
    } else {
        "0/0".to_string()
    };
    let custom_hint = clean(spec.hint.as_deref().unwrap_or(""))
        .trim()
        .to_string();
    let default_hint = if searchable {
        if w >= WIDE_HINT_WIDTH {
            DEFAULT_MENU_HINT
        } else {
            SHORT_MENU_HINT
        }
    } else if w >= WIDE_HINT_WIDTH {
        DEFAULT_MENU_HINT_NOSEARCH
    } else {
        SHORT_MENU_HINT
    };
    let hint_text = if !custom_hint.is_empty() {
        custom_hint.as_str()
    } else {
        default_hint
    };
    let hint_segs = vec![
        Seg {
            text: "─ ".to_string(),
            codes: vec![fg(rr.rule)],
        },
        Seg {
            text: format!("{} ", hint_text),
            codes: vec![fg(rr.hint_fg)],
        },
    ];
    let count_segs = vec![
        Seg {
            text: format!(" {} ", pos),
            codes: vec![BOLD.to_string(), fg(rr.accent)],
        },
        Seg {
            text: "─".to_string(),
            codes: vec![fg(rr.rule)],
        },
    ];
    let bottom = compose_border(&hint_segs, &count_segs, w, "╰", "╯", rr.rule);

    let mut lines: Vec<String> = Vec::with_capacity(body.len() + 2);
    lines.push(top);
    lines.extend(body);
    lines.push(bottom);
    if lines.len() as i64 > r {
        if r == 1 {
            return vec![lines[0].clone()];
        }
        if r == 2 {
            let last = lines[lines.len() - 1].clone();
            return vec![lines[0].clone(), last];
        }
        lines.truncate(r as usize);
    }
    lines
}
