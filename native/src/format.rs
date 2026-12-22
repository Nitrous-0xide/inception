//! Terminal formatting helpers: ANSI codes, unicode display width, wrapping,
//! padding and truncation. Mirrors src/format.ts at v0.1.20.

pub mod ansi {
    pub const RESET: &str = "\x1b[0m";
    pub const BOLD: &str = "\x1b[1m";
    pub const DIM: &str = "\x1b[2m";
    pub const ITALIC: &str = "\x1b[3m";
    pub const UNDERLINE: &str = "\x1b[4m";
    pub const BLINK: &str = "\x1b[5m";
    pub const INVERSE: &str = "\x1b[7m";
    pub const STRIKETHROUGH: &str = "\x1b[9m";
    pub const ALT_SCREEN_ON: &str = "\x1b[?1049h";
    pub const ALT_SCREEN_OFF: &str = "\x1b[?1049l";
    pub const HIDE_CURSOR: &str = "\x1b[?25l";
    pub const SHOW_CURSOR: &str = "\x1b[?25h";
    pub const BRACKETED_PASTE_ON: &str = "\x1b[?2004h";
    pub const BRACKETED_PASTE_OFF: &str = "\x1b[?2004l";
    pub const SYNC_ON: &str = "\x1b[?2026h";
    pub const SYNC_OFF: &str = "\x1b[?2026l";
    pub const CLEAR: &str = "\x1b[2J";
    pub const HOME: &str = "\x1b[H";
}

#[derive(Clone, Debug)]
pub enum AnsiColor {
    Idx(u8),
    Raw(String),
}

impl From<u8> for AnsiColor {
    fn from(v: u8) -> Self {
        AnsiColor::Idx(v)
    }
}

impl From<&str> for AnsiColor {
    fn from(v: &str) -> Self {
        AnsiColor::Raw(v.to_string())
    }
}

impl From<String> for AnsiColor {
    fn from(v: String) -> Self {
        AnsiColor::Raw(v)
    }
}

pub fn fg<C: Into<AnsiColor>>(color: C) -> String {
    match color.into() {
        AnsiColor::Raw(s) => s,
        AnsiColor::Idx(n) => format!("\x1b[38;5;{}m", n),
    }
}

pub fn bg<C: Into<AnsiColor>>(color: C) -> String {
    match color.into() {
        AnsiColor::Raw(s) => s,
        AnsiColor::Idx(n) => format!("\x1b[48;5;{}m", n),
    }
}

pub fn sgr(codes: &[&str]) -> String {
    format!("\x1b[{}m", codes.join(";"))
}

// ---------------------------------------------------------------------------
// Width
// ---------------------------------------------------------------------------

/// Number of terminal columns occupied by one unicode code point.
pub fn char_width(cp: u32) -> usize {
    if cp == 0 {
        return 0;
    }
    if cp < 32 || (0x7f..0xa0).contains(&cp) {
        return 0;
    }
    if (0x0300..=0x036f).contains(&cp)
        || (0x1ab0..=0x1aff).contains(&cp)
        || (0x1dc0..=0x1dff).contains(&cp)
        || (0x20d0..=0x20ff).contains(&cp)
        || (0xfe00..=0xfe0f).contains(&cp)
        || (0xfe20..=0xfe2f).contains(&cp)
        || cp == 0x200b
        || cp == 0x200c
        || cp == 0x200d
        || cp == 0xfeff
    {
        return 0;
    }
    if (0x1100..=0x115f).contains(&cp)
        || cp == 0x2329
        || cp == 0x232a
        || ((0x2e80..=0xa4cf).contains(&cp) && cp != 0x303f)
        || (0xac00..=0xd7a3).contains(&cp)
        || (0xf900..=0xfaff).contains(&cp)
        || (0xfe10..=0xfe19).contains(&cp)
        || (0xfe30..=0xfe6f).contains(&cp)
        || (0xff00..=0xff60).contains(&cp)
        || (0xffe0..=0xffe6).contains(&cp)
        || (0x1f300..=0x1f64f).contains(&cp)
        || (0x1f680..=0x1f6ff).contains(&cp)
        || (0x1f900..=0x1f9ff).contains(&cp)
        || (0x1fa70..=0x1faff).contains(&cp)
        || (0x1f780..=0x1f7ff).contains(&cp)
        || (0x1f800..=0x1f8ff).contains(&cp)
        || (0x20000..=0x3fffd).contains(&cp)
    {
        return 2;
    }
    1
}

/// If an ANSI escape sequence starts at byte offset `i` in `s`, return its
/// byte length. Mirrors the JS regex
/// /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
pub fn ansi_match_at(s: &str, i: usize) -> Option<usize> {
    let b = s.as_bytes();
    if i >= b.len() || b[i] != 0x1b {
        return None;
    }
    let rest = &b[i + 1..];
    if rest.is_empty() {
        return None;
    }
    match rest[0] {
        b'[' => {
            let mut j = 1;
            while j < rest.len() && (rest[j].is_ascii_digit() || rest[j] == b';' || rest[j] == b'?') {
                j += 1;
            }
            if j < rest.len() && rest[j].is_ascii_alphabetic() {
                Some(1 + j + 1)
            } else {
                None
            }
        }
        b']' => {
            // [^\x07]*(?:\x07|\x1b\\)
            let mut j = 1;
            while j < rest.len() && rest[j] != 0x07 {
                // An ESC followed by backslash can terminate (regex backtracking).
                if rest[j] == 0x1b && j + 1 < rest.len() && rest[j + 1] == b'\\' {
                    return Some(1 + j + 2);
                }
                j += 1;
            }
            if j < rest.len() && rest[j] == 0x07 {
                Some(1 + j + 1)
            } else {
                None
            }
        }
        c if (b'@'..=b'Z').contains(&c) || c == b'\\' || (b']'..=b'_').contains(&c) => Some(2),
        _ => None,
    }
}

pub fn strip_ansi(s: &str) -> String {
    if !s.contains('\x1b') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let b = s.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == 0x1b {
            if let Some(len) = ansi_match_at(s, i) {
                i += len;
                continue;
            }
        }
        // copy one UTF-8 char
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Display width of a string, ignoring ANSI escape sequences.
pub fn str_width(s: &str) -> usize {
    let plain = strip_ansi(s);
    plain_width(&plain)
}

/// Width of plain (already stripped) text.
pub fn plain_width(s: &str) -> usize {
    s.chars().map(|ch| char_width(ch as u32)).sum()
}

// ---------------------------------------------------------------------------
// Truncation / padding (ANSI-aware)
// ---------------------------------------------------------------------------

pub fn truncate_plain(s: &str, width: i64, ellipsis: &str) -> String {
    if width <= 0 {
        return String::new();
    }
    let width = width as usize;
    if plain_width(s) <= width {
        return s.to_string();
    }
    let ell_w = plain_width(ellipsis);
    if width <= ell_w {
        return ellipsis.chars().take(width).collect();
    }
    let limit = width - ell_w;
    let mut out = String::new();
    let mut w = 0usize;
    for ch in s.chars() {
        let cw = char_width(ch as u32);
        if w + cw > limit {
            break;
        }
        out.push(ch);
        w += cw;
    }
    out.push_str(ellipsis);
    out
}

pub fn truncate_ansi(s: &str, width: i64, ellipsis: &str) -> String {
    if width <= 0 {
        return String::new();
    }
    let width = width as usize;
    if str_width(s) <= width {
        return s.to_string();
    }
    let ell_w = plain_width(ellipsis);
    if width <= ell_w {
        return ellipsis.chars().take(width).collect();
    }
    let limit = width - ell_w;
    let mut out = String::new();
    let mut w = 0usize;
    let b = s.as_bytes();
    let mut i = 0usize;
    while i < b.len() {
        if b[i] == 0x1b {
            if let Some(len) = ansi_match_at(s, i) {
                out.push_str(&s[i..i + len]);
                i += len;
                continue;
            }
        }
        let ch = s[i..].chars().next().unwrap();
        let cw = char_width(ch as u32);
        if w + cw > limit {
            break;
        }
        out.push(ch);
        w += cw;
        i += ch.len_utf8();
    }
    out.push_str(ellipsis);
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Right,
    Center,
}

pub fn pad_ansi(s: &str, width: i64, align: Align) -> String {
    let truncated = truncate_ansi(s, width, "…");
    let gap = (width - str_width(&truncated) as i64).max(0) as usize;
    if gap == 0 {
        return truncated;
    }
    match align {
        Align::Right => format!("{}{}", " ".repeat(gap), truncated),
        Align::Center => {
            let left = gap / 2;
            format!("{}{}{}", " ".repeat(left), truncated, " ".repeat(gap - left))
        }
        Align::Left => format!("{}{}", truncated, " ".repeat(gap)),
    }
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

fn js_is_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{FEFF}'
}

/// Word-wrap plain text to a display width. Preserves explicit newlines and
/// blank lines. Long words are broken by display width. Returns at least one
/// line (empty input -> [""]).
pub fn wrap_text(text: &str, width: i64) -> Vec<String> {
    let w = width.max(1) as usize;
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n").replace('\t', "  ");
    let paragraphs: Vec<&str> = normalized.split('\n').collect();
    let mut out: Vec<String> = Vec::new();

    for para in paragraphs {
        if para.is_empty() {
            out.push(String::new());
            continue;
        }
        // Tokenize into runs of whitespace and non-whitespace.
        let mut tokens: Vec<&str> = Vec::new();
        let mut tok_start: Option<usize> = None;
        let mut tok_is_space = false;
        for (idx, ch) in para.char_indices() {
            let sp = js_is_space(ch);
            match tok_start {
                None => {
                    tok_start = Some(idx);
                    tok_is_space = sp;
                }
                Some(s) => {
                    if sp != tok_is_space {
                        tokens.push(&para[s..idx]);
                        tok_start = Some(idx);
                        tok_is_space = sp;
                    }
                }
            }
        }
        if let Some(s) = tok_start {
            tokens.push(&para[s..]);
        }

        let mut line = String::new();
        let mut line_w = 0usize;
        let flush = |out: &mut Vec<String>, line: &mut String, line_w: &mut usize| {
            let trimmed = line.trim_end_matches(js_is_space);
            out.push(trimmed.to_string());
            line.clear();
            *line_w = 0;
        };

        for token in tokens {
            let is_ws = token.chars().all(js_is_space);
            if is_ws {
                if line_w == 0 {
                    continue;
                }
                let sw = plain_width(token);
                if line_w + sw <= w {
                    line.push_str(token);
                    line_w += sw;
                } else {
                    flush(&mut out, &mut line, &mut line_w);
                }
                continue;
            }
            let tw = plain_width(token);
            if line_w > 0 && line_w + tw > w {
                flush(&mut out, &mut line, &mut line_w);
            }
            if tw <= w {
                line.push_str(token);
                line_w += tw;
            } else {
                for ch in token.chars() {
                    let cw = char_width(ch as u32);
                    if line_w > 0 && line_w + cw > w {
                        flush(&mut out, &mut line, &mut line_w);
                    }
                    line.push(ch);
                    line_w += cw;
                }
            }
        }
        let trimmed = line.trim_end_matches(js_is_space).to_string();
        out.push(trimmed);
    }
    if out.is_empty() {
        vec![String::new()]
    } else {
        out
    }
}

// ---------------------------------------------------------------------------
// Misc formatting
// ---------------------------------------------------------------------------

pub fn pad2(n: i64) -> String {
    if n < 10 {
        format!("0{}", n)
    } else {
        format!("{}", n)
    }
}

fn local_hms(ts_ms: i64) -> (i64, i64, i64) {
    use chrono::{Local, TimeZone};
    match Local.timestamp_millis_opt(ts_ms) {
        chrono::LocalResult::Single(dt) => {
            use chrono::Timelike;
            (dt.hour() as i64, dt.minute() as i64, dt.second() as i64)
        }
        chrono::LocalResult::Ambiguous(dt, _) => {
            use chrono::Timelike;
            (dt.hour() as i64, dt.minute() as i64, dt.second() as i64)
        }
        chrono::LocalResult::None => (0, 0, 0),
    }
}

pub fn format_clock(ts_ms: i64) -> String {
    let (h, m, s) = local_hms(ts_ms);
    format!("{}:{}:{}", pad2(h), pad2(m), pad2(s))
}

pub fn format_short_clock(ts_ms: i64) -> String {
    let (h, m, _) = local_hms(ts_ms);
    format!("{}:{}", pad2(h), pad2(m))
}

pub fn format_duration(ms: f64) -> String {
    if !ms.is_finite() || ms < 0.0 {
        return "0s".to_string();
    }
    let s = (ms / 1000.0).floor() as i64;
    if s < 60 {
        return format!("{}s", s);
    }
    let m = s / 60;
    if m < 60 {
        return format!("{}m{}s", m, s % 60);
    }
    let h = m / 60;
    format!("{}h{}m", h, m % 60)
}

/// Collapse whitespace/newlines into a single line, truncated to width.
pub fn one_line(text: &str, width: i64, ellipsis: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_plain(&collapsed, width, ellipsis)
}

pub fn indent_lines(text: &str, prefix: &str) -> String {
    text.split('\n')
        .map(|l| {
            if !l.is_empty() {
                format!("{}{}", prefix, l)
            } else {
                prefix.trim_end().to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn widths() {
        assert_eq!(char_width('a' as u32), 1);
        assert_eq!(char_width('中' as u32), 2);
        assert_eq!(char_width(0x300), 0);
        assert_eq!(str_width("\x1b[31mhi\x1b[0m"), 2);
        assert_eq!(plain_width("≽^•⩊•^≼"), 7);
    }

    #[test]
    fn truncation() {
        assert_eq!(truncate_plain("abcdef", 4, "…"), "abc…");
        assert_eq!(truncate_plain("abc", 4, "…"), "abc");
        assert_eq!(truncate_ansi("\x1b[31mabcdef\x1b[0m", 4, "…"), "\x1b[31mabc…");
        assert_eq!(pad_ansi("ab", 5, Align::Center), " ab  ");
    }

    #[test]
    fn wrap() {
        assert_eq!(wrap_text("hello world", 5), vec!["hello", "world"]);
        assert_eq!(wrap_text("", 5), vec![""]);
        assert_eq!(wrap_text("a\n\nb", 5), vec!["a", "", "b"]);
        assert_eq!(wrap_text("abcdef", 3), vec!["abc", "def"]);
    }

    #[test]
    fn misc() {
        assert_eq!(pad2(3), "03");
        assert_eq!(format_duration(65_000.0), "1m5s");
        assert_eq!(format_duration(3_725_000.0), "1h2m");
        assert_eq!(one_line("a   b\n c", 10, "…"), "a b c");
        assert_eq!(indent_lines("a\n\nb", "> "), "> a\n>\n> b");
    }
}
