//! Border FX — the "working" animation for the INCEPTION TUI.
//! Mirrors src/borderfx.ts at v0.1.20. Pure and deterministic.

use std::collections::{BTreeMap, HashMap};

use crate::format::ansi::{BOLD, RESET};
use crate::format::{ansi_match_at, char_width, fg, plain_width, strip_ansi, str_width};

pub const BORDER_FX_ADVANCE: i64 = 2;
pub const BORDER_FX_COUNT: i64 = 2;
pub const BORDER_FX_TRAIL: i64 = 8;
pub const BORDER_FX_COLORS: [u8; 8] = [39, 33, 27, 26, 25, 24, 20, 19];
pub const BORDER_FX_GLYPHS: [&str; 4] = ["█", "▓", "▒", "░"];

fn is_border_glyph(ch: &str) -> bool {
    ch == "─" || ch == "│" || BORDER_FX_GLYPHS.contains(&ch)
}

const MIN_SIZE: i64 = 4;

#[derive(Clone, Debug, Default)]
pub struct BorderFxOptions {
    pub tick: i64,
    pub active: bool,
    pub colors: Option<Vec<u8>>,
    pub count: Option<i64>,
    pub trail: Option<i64>,
}

pub fn perimeter_cells(width: f64, height: f64) -> Vec<(usize, usize)> {
    let w = width.floor();
    let h = height.floor();
    if !w.is_finite() || !h.is_finite() || w < 1.0 || h < 1.0 {
        return Vec::new();
    }
    let w = w as i64;
    let h = h as i64;
    let mut cells = Vec::new();
    if h == 1 {
        for c in 0..w {
            cells.push((0usize, c as usize));
        }
        return cells;
    }
    if w == 1 {
        for r in 0..h {
            cells.push((r as usize, 0usize));
        }
        return cells;
    }
    for c in 0..w {
        cells.push((0, c as usize));
    }
    for r in 1..h {
        cells.push((r as usize, (w - 1) as usize));
    }
    let mut c = w - 2;
    while c >= 0 {
        cells.push(((h - 1) as usize, c as usize));
        c -= 1;
    }
    let mut r = h - 2;
    while r >= 1 {
        cells.push((r as usize, 0));
        r -= 1;
    }
    cells
}

fn mod_i(n: i64, m: i64) -> i64 {
    ((n % m) + m) % m
}

pub fn trail_cells(tick: f64, perimeter_length: f64, count: Option<i64>, trail: Option<i64>) -> Vec<(usize, usize)> {
    let len_f = perimeter_length.floor();
    if !len_f.is_finite() || len_f < 1.0 {
        return Vec::new();
    }
    let len = len_f as i64;
    let count = count.unwrap_or(BORDER_FX_COUNT).max(1);
    let trail = trail.unwrap_or(BORDER_FX_TRAIL).max(1);
    let t = if tick.is_finite() { tick.floor() as i64 } else { 0 };
    let span = trail.min(len);
    let mut best: BTreeMap<i64, i64> = BTreeMap::new();
    for k in 0..count {
        let offset = (k * len) / count;
        let head = mod_i(t * BORDER_FX_ADVANCE + offset, len);
        for d in 0..span {
            let index = mod_i(head - d, len);
            let entry = best.entry(index).or_insert(d);
            if d < *entry {
                *entry = d;
            }
        }
    }
    best.into_iter().map(|(i, l)| (i as usize, l as usize)).collect()
}

fn is_reset_sgr(seq: &str) -> bool {
    if seq == RESET || seq == "\x1b[m" {
        return true;
    }
    if !seq.starts_with("\x1b[") || !seq.ends_with('m') {
        return false;
    }
    let inner = &seq[2..seq.len() - 1];
    inner.chars().all(|c| c == '0' || c == ';')
}

fn is_sgr(seq: &str) -> bool {
    if !seq.starts_with("\x1b[") || !seq.ends_with('m') {
        return false;
    }
    let inner = &seq[2..seq.len() - 1];
    inner.chars().all(|c| c.is_ascii_digit() || c == ';')
}

fn overlay_row(
    row: &str,
    targets: &HashMap<usize, (usize, u8)>,
    expected_width: i64,
) -> Option<String> {
    if str_width(row) as i64 != expected_width {
        return None;
    }
    let mut out = String::new();
    let mut style = String::new();
    let bytes = row.as_bytes();
    let mut i = 0usize;
    let mut col = 0usize;
    while i < row.len() {
        if bytes[i] == 0x1b {
            if let Some(len) = ansi_match_at(row, i) {
                let seq = &row[i..i + len];
                out.push_str(seq);
                if is_reset_sgr(seq) {
                    style.clear();
                } else if is_sgr(seq) {
                    style.push_str(seq);
                }
                i += len;
                continue;
            }
        }
        let ch = row[i..].chars().next().unwrap();
        let cp = ch as u32;
        let cw = char_width(cp);
        let glyph = ch.to_string();
        let target = if cw == 1 { targets.get(&col) } else { None };
        if let Some((level, color)) = target {
            if is_border_glyph(&glyph) {
                let ramp = BORDER_FX_GLYPHS[(*level).min(BORDER_FX_GLYPHS.len() - 1)];
                out.push_str(RESET);
                out.push_str(&fg(*color));
                if *level == 0 {
                    out.push_str(BOLD);
                }
                out.push_str(ramp);
                out.push_str(RESET);
                out.push_str(&style);
            } else {
                out.push_str(&glyph);
            }
        } else {
            out.push_str(&glyph);
        }
        col += cw;
        i += glyph.len();
    }
    if str_width(&out) != str_width(row) {
        return None;
    }
    let out_plain = strip_ansi(&out);
    let row_plain = strip_ansi(row);
    if plain_width(&out_plain) != plain_width(&row_plain) {
        return None;
    }
    if out_plain.chars().count() != row_plain.chars().count() {
        return None;
    }
    Some(out)
}

pub fn decorate_frame_border(lines: &[String], width: f64, options: &BorderFxOptions) -> Vec<String> {
    if !options.active {
        return lines.to_vec();
    }
    let height = lines.len() as i64;
    let w = width.floor();
    if !w.is_finite() || w < MIN_SIZE as f64 || height < MIN_SIZE {
        return lines.to_vec();
    }
    let w = w as i64;
    let cells: Vec<(usize, usize)> = perimeter_cells(w as f64, height as f64)
        .into_iter()
        .filter(|(row, col)| {
            !((*row as i64 == 0 || *row as i64 == height - 1)
                && (*col as i64 == 0 || *col as i64 == w - 1))
        })
        .collect();
    if cells.is_empty() {
        return lines.to_vec();
    }
    let colors: Vec<u8> = match &options.colors {
        Some(c) if !c.is_empty() => c.clone(),
        _ => BORDER_FX_COLORS.to_vec(),
    };
    let lit = trail_cells(options.tick as f64, cells.len() as f64, options.count, options.trail);
    let mut targets: BTreeMap<usize, HashMap<usize, (usize, u8)>> = BTreeMap::new();
    for (index, level) in lit {
        let cell = match cells.get(index) {
            Some(c) => *c,
            None => continue,
        };
        let color = colors[level.min(colors.len() - 1)];
        targets.entry(cell.0).or_default().insert(cell.1, (level, color));
    }
    let mut out = lines.to_vec();
    for (row_index, row_targets) in targets {
        if row_index >= lines.len() {
            continue;
        }
        let row = &lines[row_index];
        if let Some(patched) = overlay_row(row, &row_targets, w) {
            out[row_index] = patched;
        }
    }
    out
}
