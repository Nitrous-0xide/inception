//! Markdown → styled terminal lines. Mirrors src/markdown.ts at v0.1.20.

use once_cell::sync::Lazy;

use crate::format::ansi::{BOLD, DIM, ITALIC, STRIKETHROUGH};
use crate::format::{char_width, fg, plain_width};

#[derive(Clone, Debug, Default, PartialEq)]
pub struct MdSeg {
    pub text: String,
    pub codes: Vec<String>,
}

#[derive(Clone, Debug, Default)]
struct Run {
    text: String,
    codes: Vec<String>,
    soft: bool,
}

static C_H1: Lazy<String> = Lazy::new(|| fg(111u8));
static C_H2: Lazy<String> = Lazy::new(|| fg(110u8));
static C_H3: Lazy<String> = Lazy::new(|| fg(109u8));
static C_CODE: Lazy<String> = Lazy::new(|| fg(109u8));
static C_LINK: Lazy<String> = Lazy::new(|| fg(110u8));
static C_URL: Lazy<String> = Lazy::new(|| fg(245u8));
static C_MARKER: Lazy<String> = Lazy::new(|| fg(109u8));
static C_ORDER: Lazy<String> = Lazy::new(|| fg(245u8));
static C_QUOTE: Lazy<String> = Lazy::new(|| fg(245u8));
static C_RULE: Lazy<String> = Lazy::new(|| fg(240u8));
static C_GUTTER: Lazy<String> = Lazy::new(|| fg(240u8));
static C_BOX: Lazy<String> = Lazy::new(|| fg(240u8));

const BULLET: &str = "•";
const GUTTER: &str = "│";
const QUOTE_BAR: &str = "▏";
const RULE_CHAR: &str = "─";

const ESCAPABLE: &str = "\\`*_{}[]()#+-.!~|>";

fn same_codes(a: &[String], b: &[String]) -> bool {
    a == b
}

fn append_run(out: &mut Vec<Run>, text: &str, codes: &[String], soft: bool) {
    if text.is_empty() {
        return;
    }
    if let Some(last) = out.last_mut() {
        if same_codes(&last.codes, codes) && last.soft == soft {
            last.text.push_str(text);
            return;
        }
    }
    out.push(Run {
        text: text.to_string(),
        codes: codes.to_vec(),
        soft,
    });
}

fn append_char(out: &mut Vec<Run>, ch: char, codes: &[String], soft: bool) {
    if let Some(last) = out.last_mut() {
        if last.soft == soft && same_codes(&last.codes, codes) {
            last.text.push(ch);
            return;
        }
    }
    out.push(Run {
        text: ch.to_string(),
        codes: codes.to_vec(),
        soft,
    });
}

fn append_runs(out: &mut Vec<Run>, runs: &[Run]) {
    for r in runs {
        append_run(out, &r.text, &r.codes, r.soft);
    }
}

fn runs_width(runs: &[Run]) -> i64 {
    let mut w: i64 = 0;
    for r in runs {
        w += plain_width(&r.text) as i64;
    }
    w
}

fn trim_runs(runs: &[Run]) -> Vec<Run> {
    let mut out: Vec<Run> = runs.to_vec();
    while let Some(last) = out.last() {
        if last.soft {
            break;
        }
        let trimmed = last.text.trim_end_matches(' ');
        if trimmed.len() == last.text.len() {
            break;
        }
        if !trimmed.is_empty() {
            let mut nl = last.clone();
            nl.text = trimmed.to_string();
            let n = out.len();
            out[n - 1] = nl;
            break;
        }
        out.pop();
    }
    out
}

fn truncate_runs(runs: &[Run], cols: i64) -> Vec<Run> {
    if cols <= 0 {
        return Vec::new();
    }
    let mut out: Vec<Run> = Vec::new();
    let mut w: i64 = 0;
    for r in runs {
        let mut text = String::new();
        let mut stopped = false;
        for ch in r.text.chars() {
            let cw = char_width(ch as u32) as i64;
            if w + cw > cols {
                stopped = true;
                break;
            }
            text.push(ch);
            w += cw;
        }
        append_run(&mut out, &text, &r.codes, r.soft);
        if stopped {
            break;
        }
    }
    out
}

fn combine_runs(a: &[Run], b: &[Run], width: i64) -> Vec<Run> {
    let mut out: Vec<Run> = Vec::new();
    append_runs(&mut out, a);
    append_runs(&mut out, b);
    truncate_runs(&out, width)
}

struct FittedPrefixes {
    first: Vec<Run>,
    cont: Vec<Run>,
    inner_width: i64,
}

fn fit_prefixes(first: &[Run], cont: &[Run], width: i64) -> FittedPrefixes {
    let need = runs_width(first).max(runs_width(cont));
    if need < width {
        FittedPrefixes {
            first: first.to_vec(),
            cont: cont.to_vec(),
            inner_width: (width - need).max(1),
        }
    } else {
        FittedPrefixes {
            first: Vec::new(),
            cont: Vec::new(),
            inner_width: width.max(1),
        }
    }
}

// ---------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------

fn emph_candidates(ch: char) -> &'static [(&'static str, &'static [&'static str])] {
    static STAR: &[(&str, &[&str])] = &[
        ("***", &[BOLD, ITALIC]),
        ("**", &[BOLD]),
        ("*", &[ITALIC]),
    ];
    static UNDER: &[(&str, &[&str])] = &[
        ("___", &[BOLD, ITALIC]),
        ("__", &[BOLD]),
        ("_", &[ITALIC]),
    ];
    static TILDE: &[(&str, &[&str])] = &[("~~", &[STRIKETHROUGH])];
    match ch {
        '*' => STAR,
        '_' => UNDER,
        '~' => TILDE,
        _ => &[],
    }
}

fn is_word_char(ch: Option<char>) -> bool {
    match ch {
        Some(c) => c.is_ascii_alphanumeric(),
        None => false,
    }
}

fn run_len(s: &[char], i: usize, ch: char) -> usize {
    let mut n = 0;
    while i + n < s.len() && s[i + n] == ch {
        n += 1;
    }
    n
}

fn find_code_close(s: &[char], from: usize, ticks: usize) -> Option<usize> {
    let mut k = from;
    while k < s.len() {
        if s[k] != '`' {
            k += 1;
            continue;
        }
        let run = run_len(s, k, '`');
        if run == ticks {
            return Some(k);
        }
        k += run;
    }
    None
}

fn find_emph_close(s: &[char], from: usize, m: usize, ch: char) -> Option<usize> {
    let mut k = from;
    while k < s.len() {
        let c = s[k];
        if c == '\\' && k + 1 < s.len() {
            k += 2;
            continue;
        }
        if c == '`' {
            let ticks = run_len(s, k, '`');
            let close = find_code_close(s, k + ticks, ticks);
            k = match close {
                Some(cl) if cl > k + ticks => cl + ticks,
                _ => k + ticks,
            };
            continue;
        }
        if c == ch {
            let run = run_len(s, k, ch);
            let next = s.get(k + m).copied();
            let closes = run == m
                && k > from
                && s[k - 1] != ' '
                && !(ch == '_' && is_word_char(next));
            if closes {
                return Some(k);
            }
            k += run;
            continue;
        }
        k += 1;
    }
    None
}

struct LinkMatch {
    label: String,
    url: String,
    end: usize,
}

fn match_link(s: &[char], i: usize) -> Option<LinkMatch> {
    let mut j = i + 1;
    let mut depth: i64 = 0;
    while j < s.len() {
        let c = s[j];
        if c == '\\' {
            j += 2;
            continue;
        }
        if c == '`' {
            let ticks = run_len(s, j, '`');
            let close = find_code_close(s, j + ticks, ticks);
            j = match close {
                Some(cl) if cl > j + ticks => cl + ticks,
                _ => j + ticks,
            };
            continue;
        }
        if c == '[' {
            depth += 1;
        }
        if c == ']' {
            if depth == 0 {
                break;
            }
            depth -= 1;
        }
        j += 1;
    }
    if j >= s.len() {
        return None;
    }
    if s.get(j + 1).copied() != Some('(') {
        return None;
    }

    let label: String = s[i + 1..j].iter().collect();
    let mut k = j + 2;
    let mut parens: i64 = 1;
    while k < s.len() {
        let c = s[k];
        if c == '\\' {
            k += 2;
            continue;
        }
        if c == '(' {
            parens += 1;
        } else if c == ')' {
            parens -= 1;
            if parens == 0 {
                break;
            }
        }
        k += 1;
    }
    if parens != 0 || k >= s.len() {
        return None;
    }

    let raw: String = s[j + 2..k].iter().collect();
    let raw = raw.trim();
    let url = raw.split_whitespace().next().unwrap_or("").to_string();
    Some(LinkMatch {
        label,
        url,
        end: k + 1,
    })
}

fn parse_inline(input: &str, base: &[String]) -> Vec<Run> {
    let s: Vec<char> = input.chars().collect();
    let mut out: Vec<Run> = Vec::new();
    let mut buf = String::new();
    let mut i: usize = 0;

    macro_rules! flush_buf {
        () => {
            if !buf.is_empty() {
                append_run(&mut out, &buf, base, false);
                buf.clear();
            }
        };
    }

    while i < s.len() {
        let ch = s[i];

        if ch == '\\' && i + 1 < s.len() && ESCAPABLE.contains(s[i + 1]) {
            buf.push(s[i + 1]);
            i += 2;
            continue;
        }

        if ch == '!' && s.get(i + 1).copied() == Some('[') {
            if let Some(link) = match_link(&s, i + 1) {
                flush_buf!();
                append_run(&mut out, &link.label, base, false);
                i = link.end;
                continue;
            }
            buf.push(ch);
            i += 1;
            continue;
        }

        if ch == '`' {
            let ticks = run_len(&s, i, '`');
            let close = find_code_close(&s, i + ticks, ticks);
            if let Some(close) = close {
                if close > i + ticks {
                    flush_buf!();
                    let text: String = s[i + ticks..close].iter().collect();
                    let mut codes = base.to_vec();
                    codes.push(C_CODE.clone());
                    append_run(&mut out, &text, &codes, true);
                    i = close + ticks;
                    continue;
                }
            }
            let piece: String = s[i..i + ticks].iter().collect();
            buf.push_str(&piece);
            i += ticks;
            continue;
        }

        if ch == '[' {
            if let Some(link) = match_link(&s, i) {
                flush_buf!();
                let mut codes = base.to_vec();
                codes.push(BOLD.to_string());
                codes.push(C_LINK.clone());
                let inner = parse_inline(&link.label, &codes);
                append_runs(&mut out, &inner);
                if !link.url.is_empty() {
                    let mut codes2 = base.to_vec();
                    codes2.push(DIM.to_string());
                    codes2.push(C_URL.clone());
                    append_run(&mut out, &format!(" ({})", link.url), &codes2, false);
                }
                i = link.end;
                continue;
            }
            buf.push(ch);
            i += 1;
            continue;
        }

        let cands = emph_candidates(ch);
        if !cands.is_empty() {
            if ch == '_' && is_word_char(if i > 0 { Some(s[i - 1]) } else { None }) {
                buf.push(ch);
                i += 1;
                continue;
            }
            let mut matched = false;
            for (marker, cand_codes) in cands {
                let marker_chars: Vec<char> = marker.chars().collect();
                let mlen = marker_chars.len();
                if i + mlen > s.len() || s[i..i + mlen] != marker_chars[..] {
                    continue;
                }
                let start = i + mlen;
                if start >= s.len() || s[start] == ' ' {
                    continue;
                }
                let close = match find_emph_close(&s, start, mlen, ch) {
                    Some(c) => c,
                    None => continue,
                };
                flush_buf!();
                let mut codes = base.to_vec();
                for c in cand_codes.iter() {
                    codes.push((*c).to_string());
                }
                let inner_text: String = s[start..close].iter().collect();
                let inner = parse_inline(&inner_text, &codes);
                append_runs(&mut out, &inner);
                i = close + mlen;
                matched = true;
                break;
            }
            if matched {
                continue;
            }
            let run = run_len(&s, i, ch);
            let piece: String = s[i..i + run].iter().collect();
            buf.push_str(&piece);
            i += run;
            continue;
        }

        buf.push(ch);
        i += 1;
    }

    flush_buf!();
    out
}

// ---------------------------------------------------------------------------
// Wrapping styled runs
// ---------------------------------------------------------------------------

struct StyledTok {
    space: bool,
    runs: Vec<Run>,
}

fn push_tok(out: &mut Vec<StyledTok>, cur: &mut Vec<Run>, cur_space: Option<bool>) {
    if let Some(space) = cur_space {
        if !cur.is_empty() {
            out.push(StyledTok {
                space,
                runs: std::mem::take(cur),
            });
            return;
        }
    }
    cur.clear();
}

fn tokenize_runs(runs: &[Run]) -> Vec<StyledTok> {
    let mut out: Vec<StyledTok> = Vec::new();
    let mut cur: Vec<Run> = Vec::new();
    let mut cur_space: Option<bool> = None;

    for r in runs {
        if r.soft {
            push_tok(&mut out, &mut cur, cur_space);
            cur_space = Some(false);
            append_run(&mut cur, &r.text, &r.codes, true);
            push_tok(&mut out, &mut cur, cur_space);
            cur_space = None;
            continue;
        }
        for ch in r.text.chars() {
            let is_space = ch == ' ' || ch == '\t';
            if cur_space.is_some() && cur_space != Some(is_space) {
                push_tok(&mut out, &mut cur, cur_space);
            }
            cur_space = Some(is_space);
            append_char(&mut cur, ch, &r.codes, false);
        }
    }
    push_tok(&mut out, &mut cur, cur_space);
    out
}

fn flush_line(lines: &mut Vec<Vec<Run>>, cur: &mut Vec<Run>, cur_w: &mut i64) {
    lines.push(trim_runs(cur));
    cur.clear();
    *cur_w = 0;
}

fn wrap_runs(runs: &[Run], width: i64) -> Vec<Vec<Run>> {
    let w = width.max(1);
    let toks = tokenize_runs(runs);
    let mut lines: Vec<Vec<Run>> = Vec::new();
    let mut cur: Vec<Run> = Vec::new();
    let mut cur_w: i64 = 0;

    for t in &toks {
        let tw = runs_width(&t.runs);
        if t.space {
            if cur_w == 0 {
                continue;
            }
            if cur_w + tw <= w {
                append_runs(&mut cur, &t.runs);
                cur_w += tw;
            } else {
                flush_line(&mut lines, &mut cur, &mut cur_w);
            }
            continue;
        }
        if cur_w > 0 && cur_w + tw > w {
            flush_line(&mut lines, &mut cur, &mut cur_w);
        }
        if tw <= w {
            append_runs(&mut cur, &t.runs);
            cur_w += tw;
            continue;
        }
        for r in &t.runs {
            for ch in r.text.chars() {
                let cw = char_width(ch as u32) as i64;
                if cur_w > 0 && cur_w + cw > w {
                    flush_line(&mut lines, &mut cur, &mut cur_w);
                }
                append_char(&mut cur, ch, &r.codes, r.soft);
                cur_w += cw;
            }
        }
    }

    if !cur.is_empty() || lines.is_empty() {
        lines.push(trim_runs(&cur));
    }
    lines
}

fn break_plain(line: &str, width: i64) -> Vec<String> {
    let w = width.max(1);
    if line.is_empty() {
        return vec![String::new()];
    }
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_w: i64 = 0;
    for ch in line.chars() {
        let cw = char_width(ch as u32) as i64;
        if cur_w > 0 && cur_w + cw > w {
            out.push(std::mem::take(&mut cur));
            cur_w = 0;
        }
        cur.push(ch);
        cur_w += cw;
    }
    out.push(cur);
    out
}

// ---------------------------------------------------------------------------
// Block parsing
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Align {
    Left,
    Center,
    Right,
}

#[derive(Clone)]
struct Fence {
    ch: char,
    len: usize,
}

#[derive(Clone)]
enum Block {
    Blank,
    Rule,
    Paragraph { lines: Vec<String> },
    Heading { level: usize, text: String },
    Code { lines: Vec<String> },
    Quote { lines: Vec<String> },
    Item { marker: String, ordered: bool, lines: Vec<String> },
    Table {
        align: Vec<Align>,
        header: Vec<String>,
        rows: Vec<Vec<String>>,
        source: Vec<String>,
    },
}

struct TableBlock {
    align: Vec<Align>,
    header: Vec<String>,
    rows: Vec<Vec<String>>,
    source: Vec<String>,
}

fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else if c == '\t' {
            out.push_str("  ");
        } else {
            out.push(c);
        }
    }
    out
}

fn leading_spaces(line: &str) -> usize {
    let mut n = 0;
    for b in line.bytes() {
        if b == b' ' {
            n += 1;
        } else {
            break;
        }
    }
    n
}

fn is_blank(line: &str) -> bool {
    line.trim().is_empty()
}

fn match_fence_open(line: &str) -> Option<Fence> {
    let spaces = leading_spaces(line).min(3);
    // Leading spaces beyond 3 mean the fence is indented too far.
    if leading_spaces(line) > 3 {
        return None;
    }
    let rest = &line[spaces..];
    let first = rest.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let len = rest.chars().take_while(|c| *c == first).count();
    if len < 3 {
        return None;
    }
    let after = &rest[len..];
    if first == '`' && after.contains('`') {
        return None;
    }
    Some(Fence { ch: first, len })
}

fn match_fence_close(line: &str, fence: &Fence) -> bool {
    if leading_spaces(line) > 3 {
        return false;
    }
    let spaces = leading_spaces(line);
    let rest = &line[spaces..];
    let first = match rest.chars().next() {
        Some(c) if c == '`' || c == '~' => c,
        _ => return false,
    };
    let len = rest.chars().take_while(|c| *c == first).count();
    let after = &rest[len..];
    if !after.chars().all(|c| c == ' ') {
        return false;
    }
    first == fence.ch && len >= fence.len
}

fn match_heading(line: &str) -> Option<(usize, String)> {
    let spaces = leading_spaces(line);
    if spaces > 3 {
        return None;
    }
    let rest = &line[spaces..];
    let hashes = rest.chars().take_while(|c| *c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let after = &rest[hashes..];
    let raw = if after.is_empty() {
        ""
    } else {
        let mut it = after.chars();
        if it.next() != Some(' ') {
            return None;
        }
        // Consume all spaces after the hashes.
        after.trim_start_matches(' ')
    };
    // Strip a closing run of `#` preceded by spaces, then trailing spaces.
    let mut text = raw.to_string();
    {
        // /[ ]+#+[ ]*$/
        let trimmed_end = text.trim_end_matches(' ');
        if let Some(without_hash) = trimmed_end.strip_suffix('#') {
            let core = without_hash.trim_end_matches('#');
            if core.len() < without_hash.len() {
                if core.ends_with(' ') {
                    text = core.trim_end_matches(' ').to_string();
                }
            } else if without_hash.ends_with(' ') {
                // A single trailing '#' preceded by a space.
                text = without_hash.trim_end_matches(' ').to_string();
            }
        }
    }
    text = text.trim_end_matches(' ').to_string();
    Some((hashes, text))
}

fn is_rule(line: &str) -> bool {
    let t: String = line.chars().filter(|c| *c != ' ').collect();
    if t.chars().count() < 3 {
        return false;
    }
    t.chars().all(|c| c == '-') || t.chars().all(|c| c == '*') || t.chars().all(|c| c == '_')
}

fn is_quote(line: &str) -> bool {
    let spaces = leading_spaces(line);
    if spaces > 3 {
        return false;
    }
    line[spaces..].starts_with('>')
}

fn strip_quote_marker(line: &str) -> String {
    let spaces = leading_spaces(line);
    if spaces > 3 {
        return line.to_string();
    }
    let rest = &line[spaces..];
    if let Some(r) = rest.strip_prefix('>') {
        if let Some(r2) = r.strip_prefix(' ') {
            return r2.to_string();
        }
        return r.to_string();
    }
    line.to_string()
}

struct ItemMatch {
    marker: String,
    ordered: bool,
    content: String,
    content_indent: usize,
}

fn match_list_item(line: &str) -> Option<ItemMatch> {
    let indent = leading_spaces(line);
    let rest = &line[indent..];
    let first = rest.chars().next()?;
    if first == '-' || first == '*' || first == '+' {
        let after = &rest[first.len_utf8()..];
        let sp = after.chars().take_while(|c| *c == ' ').count();
        if sp == 0 {
            return None;
        }
        let content = after[sp..].to_string();
        return Some(ItemMatch {
            marker: format!("{} ", BULLET),
            ordered: false,
            content,
            content_indent: indent + 1 + sp,
        });
    }
    let digits = rest.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 9 {
        return None;
    }
    let after_digits = &rest[digits..];
    let delim = after_digits.chars().next()?;
    if delim != '.' && delim != ')' {
        return None;
    }
    let after_delim = &after_digits[1..];
    let sp = after_delim.chars().take_while(|c| *c == ' ').count();
    if sp == 0 {
        return None;
    }
    let content = after_delim[sp..].to_string();
    Some(ItemMatch {
        marker: format!("{}{} ", &rest[..digits], delim),
        ordered: true,
        content,
        content_indent: indent + digits + 1 + sp,
    })
}

fn is_block_start(line: &str) -> bool {
    match_fence_open(line).is_some()
        || match_heading(line).is_some()
        || is_rule(line)
        || is_quote(line)
        || line.trim_start().starts_with('|')
}

fn dedent_code(lines: &[String]) -> Vec<String> {
    let mut min: Option<usize> = None;
    for l in lines {
        if l.trim().is_empty() {
            continue;
        }
        let n = leading_spaces(l);
        min = Some(match min {
            Some(m) if m <= n => m,
            _ => n,
        });
    }
    match min {
        None | Some(0) => lines.to_vec(),
        Some(m) => lines
            .iter()
            .map(|l| {
                let cut = m.min(leading_spaces(l));
                l[cut..].to_string()
            })
            .collect(),
    }
}

// ---------------------------------------------------------------------------
// GFM pipe tables
// ---------------------------------------------------------------------------

fn split_table_row(line: &str) -> Option<Vec<String>> {
    let s: Vec<char> = line.chars().collect();
    let mut cells: Vec<String> = Vec::new();
    let mut buf = String::new();
    let mut saw_delim = false;
    let mut i: usize = 0;
    while i < s.len() {
        let ch = s[i];
        if ch == '\\' && s.get(i + 1).copied() == Some('|') {
            buf.push('|');
            i += 2;
            continue;
        }
        if ch == '\\' && s.get(i + 1).copied() == Some('\\') {
            buf.push_str("\\\\");
            i += 2;
            continue;
        }
        if ch == '`' {
            let ticks = run_len(&s, i, '`');
            let close = find_code_close(&s, i + ticks, ticks);
            if let Some(close) = close {
                if close > i + ticks {
                    let piece: String = s[i..close + ticks].iter().collect();
                    buf.push_str(&piece);
                    i = close + ticks;
                    continue;
                }
            }
            let piece: String = s[i..i + ticks].iter().collect();
            buf.push_str(&piece);
            i += ticks;
            continue;
        }
        if ch == '|' {
            saw_delim = true;
            cells.push(std::mem::take(&mut buf));
            i += 1;
            continue;
        }
        buf.push(ch);
        i += 1;
    }
    if !saw_delim {
        return None;
    }
    cells.push(buf);
    if cells.len() > 1 && cells[0].trim().is_empty() {
        cells.remove(0);
    }
    if cells.len() > 1 && cells[cells.len() - 1].trim().is_empty() {
        cells.pop();
    }
    Some(cells.into_iter().map(|c| c.trim().to_string()).collect())
}

fn parse_table_delimiter(line: &str) -> Option<Vec<Align>> {
    let cells = split_table_row(line)?;
    if cells.is_empty() {
        return None;
    }
    let mut align: Vec<Align> = Vec::new();
    for cell in &cells {
        let mut t: &str = cell;
        let left = t.starts_with(':');
        if left {
            t = &t[1..];
        }
        let right = t.ends_with(':');
        if right {
            t = &t[..t.len() - 1];
        }
        if t.is_empty() || !t.chars().all(|c| c == '-') {
            return None;
        }
        align.push(if left && right {
            Align::Center
        } else if right {
            Align::Right
        } else {
            Align::Left
        });
    }
    Some(align)
}

fn match_table(lines: &[String], i: usize) -> Option<TableBlock> {
    if i + 1 >= lines.len() {
        return None;
    }
    let header = split_table_row(&lines[i])?;
    if header.is_empty() {
        return None;
    }
    let align = parse_table_delimiter(&lines[i + 1])?;
    if align.len() != header.len() {
        return None;
    }
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut source: Vec<String> = vec![lines[i].trim().to_string(), lines[i + 1].trim().to_string()];
    let mut k = i + 2;
    while k < lines.len() {
        let l = &lines[k];
        if is_blank(l) {
            break;
        }
        if match_fence_open(l).is_some()
            || match_heading(l).is_some()
            || is_rule(l)
            || is_quote(l)
            || match_list_item(l).is_some()
        {
            break;
        }
        let cells = match split_table_row(l) {
            Some(c) => c,
            None => break,
        };
        let mut row: Vec<String> = Vec::new();
        for c in 0..header.len() {
            row.push(cells.get(c).cloned().unwrap_or_default());
        }
        rows.push(row);
        source.push(l.trim().to_string());
        k += 1;
    }
    Some(TableBlock {
        align,
        header,
        rows,
        source,
    })
}

fn parse_blocks(lines: &[String]) -> Vec<Block> {
    let mut blocks: Vec<Block> = Vec::new();
    let mut para: Vec<String> = Vec::new();
    let mut i = 0;

    macro_rules! flush_para {
        () => {
            if !para.is_empty() {
                blocks.push(Block::Paragraph {
                    lines: std::mem::take(&mut para),
                });
            }
        };
    }

    while i < lines.len() {
        let line = &lines[i];

        if is_blank(line) {
            flush_para!();
            blocks.push(Block::Blank);
            i += 1;
            continue;
        }

        if let Some(fence) = match_fence_open(line) {
            flush_para!();
            let mut body: Vec<String> = Vec::new();
            i += 1;
            while i < lines.len() && !match_fence_close(&lines[i], &fence) {
                body.push(lines[i].clone());
                i += 1;
            }
            if i < lines.len() {
                i += 1;
            }
            blocks.push(Block::Code {
                lines: dedent_code(&body),
            });
            continue;
        }

        if let Some((level, text)) = match_heading(line) {
            flush_para!();
            blocks.push(Block::Heading { level, text });
            i += 1;
            continue;
        }

        if is_rule(line) {
            flush_para!();
            blocks.push(Block::Rule);
            i += 1;
            continue;
        }

        if is_quote(line) {
            flush_para!();
            let mut body: Vec<String> = Vec::new();
            while i < lines.len() && is_quote(&lines[i]) {
                body.push(strip_quote_marker(&lines[i]));
                i += 1;
            }
            blocks.push(Block::Quote { lines: body });
            continue;
        }

        if let Some(item) = match_list_item(line) {
            flush_para!();
            let mut body: Vec<String> = vec![item.content];
            let ci = item.content_indent;
            i += 1;
            while i < lines.len() {
                let l = &lines[i];
                if is_blank(l) {
                    break;
                }
                let ind = leading_spaces(l);
                let nested = match_list_item(l);
                if nested.is_some() && ind < ci {
                    break;
                }
                if ind >= ci {
                    body.push(l[ci..].to_string());
                    i += 1;
                    continue;
                }
                if is_block_start(l) {
                    break;
                }
                body.push(l.trim_start_matches(' ').to_string());
                i += 1;
            }
            blocks.push(Block::Item {
                marker: item.marker,
                ordered: item.ordered,
                lines: body,
            });
            continue;
        }

        if let Some(table) = match_table(lines, i) {
            flush_para!();
            let n = table.source.len();
            blocks.push(Block::Table {
                align: table.align,
                header: table.header,
                rows: table.rows,
                source: table.source,
            });
            i += n;
            continue;
        }

        if line.trim_start().starts_with('|') {
            flush_para!();
            blocks.push(Block::Paragraph {
                lines: vec![line.trim().to_string()],
            });
            i += 1;
            continue;
        }

        para.push(
            line.trim_start_matches(' ')
                .trim_end_matches(' ')
                .to_string(),
        );
        i += 1;
    }

    flush_para!();
    blocks
}

// ---------------------------------------------------------------------------
// Block rendering
// ---------------------------------------------------------------------------

const TABLE_MIN_COL: i64 = 4;
const TABLE_PAD: i64 = 1;

fn ellipsize_runs(runs: &[Run], cols: i64) -> Vec<Run> {
    if runs_width(runs) <= cols {
        return runs.to_vec();
    }
    if cols <= 0 {
        return Vec::new();
    }
    if cols == 1 {
        return vec![Run {
            text: "…".to_string(),
            codes: Vec::new(),
            soft: false,
        }];
    }
    let mut head = trim_runs(&truncate_runs(runs, cols - 1));
    let last_codes: Vec<String> = head.last().map(|r| r.codes.clone()).unwrap_or_default();
    append_run(&mut head, "…", &last_codes, false);
    head
}

fn fit_table_columns(natural: &[i64], avail: i64) -> Option<Vec<i64>> {
    let n = natural.len();
    if n == 0 {
        return None;
    }
    if avail < (n as i64) * TABLE_MIN_COL {
        return None;
    }
    let mut widths: Vec<i64> = natural.iter().map(|w| (*w).max(1)).collect();
    let sum: i64 = widths.iter().sum();
    if sum <= avail {
        return Some(widths);
    }

    let mut lo = TABLE_MIN_COL;
    let mut hi = widths.iter().copied().max().unwrap_or(lo).max(lo);
    while lo < hi {
        let mid = (lo + hi + 1) / 2;
        let mut s: i64 = 0;
        for w in &widths {
            s += TABLE_MIN_COL.max((*w).min(mid));
        }
        if s <= avail {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    let cap = lo;
    let mut out: Vec<i64> = widths
        .iter()
        .map(|w| TABLE_MIN_COL.max((*w).min(cap)))
        .collect();
    let mut used: i64 = out.iter().sum();
    for i in 0..n {
        if used >= avail {
            break;
        }
        if out[i] < widths[i] && out[i] == cap {
            out[i] += 1;
            used += 1;
        }
    }
    let _ = &mut widths;
    Some(out)
}

fn render_table(b: &TableBlock, w: i64) -> Option<Vec<Vec<Run>>> {
    let n = b.header.len();
    if n == 0 {
        return None;
    }
    let measure = |text: &str| -> i64 { runs_width(&parse_inline(text, &[])) };
    let mut natural: Vec<i64> = vec![1; n];
    for c in 0..n {
        let h = measure(b.header.get(c).map(|s| s.as_str()).unwrap_or(""));
        if h > natural[c] {
            natural[c] = h;
        }
        for row in &b.rows {
            let v = measure(row.get(c).map(|s| s.as_str()).unwrap_or(""));
            if v > natural[c] {
                natural[c] = v;
            }
        }
    }

    let widths = fit_table_columns(&natural, w - (3 * (n as i64) + 1))?;

    let box_codes: Vec<String> = vec![C_BOX.clone()];
    let border = |l: &str, m: &str, r: &str| -> Vec<Run> {
        let mut text = String::new();
        text.push_str(l);
        for (idx, wd) in widths.iter().enumerate() {
            if idx > 0 {
                text.push_str(m);
            }
            for _ in 0..(*wd + 2 * TABLE_PAD) {
                text.push_str(RULE_CHAR);
            }
        }
        text.push_str(r);
        vec![Run {
            text,
            codes: box_codes.clone(),
            soft: false,
        }]
    };

    let row_line = |cells: &[String], base: &[String]| -> Vec<Run> {
        let mut line: Vec<Run> = Vec::new();
        for c in 0..n {
            let wd = widths[c];
            let cell_text = cells.get(c).map(|s| s.as_str()).unwrap_or("");
            let runs = ellipsize_runs(&parse_inline(cell_text, base), wd);
            let pad = (wd - runs_width(&runs)).max(0);
            let a = b.align.get(c).copied().unwrap_or(Align::Left);
            let left = match a {
                Align::Right => pad,
                Align::Center => pad / 2,
                Align::Left => 0,
            };
            let right = pad - left;
            append_run(&mut line, "│", &box_codes, false);
            append_run(&mut line, &" ".repeat((TABLE_PAD + left) as usize), &[], false);
            append_runs(&mut line, &runs);
            append_run(&mut line, &" ".repeat((right + TABLE_PAD) as usize), &[], false);
        }
        append_run(&mut line, "│", &box_codes, false);
        line
    };

    let mut out: Vec<Vec<Run>> = Vec::new();
    out.push(border("╭", "┬", "╮"));
    out.push(row_line(&b.header, &[BOLD.to_string()]));
    if !b.rows.is_empty() {
        out.push(border("├", "┼", "┤"));
        for row in &b.rows {
            out.push(row_line(row, &[]));
        }
    }
    out.push(border("╰", "┴", "╯"));
    Some(out)
}

fn heading_color(level: usize) -> String {
    if level <= 1 {
        C_H1.clone()
    } else if level == 2 {
        C_H2.clone()
    } else {
        C_H3.clone()
    }
}

fn render_blocks(blocks: &[Block], width: i64) -> Vec<Vec<Run>> {
    let w = width.max(1);
    let mut out: Vec<Vec<Run>> = Vec::new();

    for b in blocks {
        match b {
            Block::Blank => out.push(Vec::new()),
            Block::Rule => out.push(vec![Run {
                text: RULE_CHAR.repeat(w as usize),
                codes: vec![C_RULE.clone()],
                soft: false,
            }]),
            Block::Paragraph { lines } => {
                let src = lines.join(" ");
                let src = src.trim();
                if src.is_empty() {
                    out.push(Vec::new());
                    continue;
                }
                let runs = parse_inline(src, &[]);
                for l in wrap_runs(&runs, w) {
                    out.push(combine_runs(&[], &l, w));
                }
            }
            Block::Heading { level, text } => {
                let style = vec![BOLD.to_string(), heading_color(*level)];
                let src = text.trim();
                if src.is_empty() {
                    out.push(Vec::new());
                    continue;
                }
                let runs = parse_inline(src, &style);
                for l in wrap_runs(&runs, w) {
                    out.push(combine_runs(&[], &l, w));
                }
            }
            Block::Code { lines } => {
                let gutter = vec![Run {
                    text: format!("{} ", GUTTER),
                    codes: vec![C_GUTTER.clone()],
                    soft: false,
                }];
                let fit = fit_prefixes(&gutter, &gutter, w);
                let bare: Vec<Run> = if !fit.first.is_empty() {
                    vec![Run {
                        text: GUTTER.to_string(),
                        codes: vec![C_GUTTER.clone()],
                        soft: false,
                    }]
                } else {
                    Vec::new()
                };
                for line in lines {
                    for piece in break_plain(line, fit.inner_width) {
                        if piece.is_empty() {
                            out.push(combine_runs(&bare, &[], w));
                        } else {
                            let piece_run = vec![Run {
                                text: piece,
                                codes: Vec::new(),
                                soft: false,
                            }];
                            out.push(combine_runs(&fit.first, &piece_run, w));
                        }
                    }
                }
            }
            Block::Quote { lines } => {
                let prefix = vec![Run {
                    text: format!("{} ", QUOTE_BAR),
                    codes: vec![ITALIC.to_string(), DIM.to_string(), C_QUOTE.clone()],
                    soft: false,
                }];
                let fit = fit_prefixes(&prefix, &prefix, w);
                let inner_blocks = parse_blocks(lines);
                let mut inner = render_blocks(&inner_blocks, fit.inner_width);
                if inner.is_empty() {
                    inner.push(Vec::new());
                }
                for line in &inner {
                    out.push(combine_runs(&fit.first, line, w));
                }
            }
            Block::Table {
                align,
                header,
                rows,
                source,
            } => {
                let tb = TableBlock {
                    align: align.clone(),
                    header: header.clone(),
                    rows: rows.clone(),
                    source: source.clone(),
                };
                if let Some(rendered) = render_table(&tb, w) {
                    for line in &rendered {
                        out.push(combine_runs(&[], line, w));
                    }
                } else {
                    for src in source {
                        let runs = parse_inline(src, &[]);
                        for l in wrap_runs(&runs, w) {
                            out.push(combine_runs(&[], &l, w));
                        }
                    }
                }
            }
            Block::Item {
                marker,
                ordered,
                lines,
            } => {
                let marker_codes = if *ordered {
                    vec![C_ORDER.clone()]
                } else {
                    vec![C_MARKER.clone()]
                };
                let marker_runs = vec![Run {
                    text: marker.clone(),
                    codes: marker_codes,
                    soft: false,
                }];
                let cont_runs = vec![Run {
                    text: " ".repeat(plain_width(marker)),
                    codes: Vec::new(),
                    soft: false,
                }];
                let fit = fit_prefixes(&marker_runs, &cont_runs, w);
                let inner_blocks = parse_blocks(lines);
                let mut inner = render_blocks(&inner_blocks, fit.inner_width);
                if inner.is_empty() {
                    inner.push(Vec::new());
                }
                for (k, line) in inner.iter().enumerate() {
                    let prefix = if k == 0 { &fit.first } else { &fit.cont };
                    out.push(combine_runs(prefix, line, w));
                }
            }
        }
    }

    out
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

pub fn markdown_lines(text: &str, width: i64) -> Vec<Vec<MdSeg>> {
    let w = width.max(1);
    let src = normalize(text);
    let raw: Vec<String> = src.split('\n').map(|s| s.to_string()).collect();
    let blocks = parse_blocks(&raw);
    let mut runs = render_blocks(&blocks, w);
    if runs.is_empty() {
        runs.push(Vec::new());
    }
    let mut out: Vec<Vec<MdSeg>> = Vec::with_capacity(runs.len());
    for line in &runs {
        let truncated = truncate_runs(&trim_runs(line), w);
        out.push(
            truncated
                .into_iter()
                .map(|r| MdSeg {
                    text: r.text,
                    codes: r.codes,
                })
                .collect(),
        );
    }
    out
}

pub fn markdown_to_plain(text: &str, width: i64) -> Vec<String> {
    markdown_lines(text, width)
        .into_iter()
        .map(|line| line.into_iter().map(|s| s.text).collect::<String>())
        .collect()
}
