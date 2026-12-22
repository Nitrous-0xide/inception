//! Prompt-composer paste compression helpers. Mirrors src/paste.ts at v0.1.20.

use crate::format::strip_ansi;
use crate::types::PastedTextEntry;

pub const PASTED_IMAGE_TOKEN: &str = "[Pasted image]";
pub const PASTED_TEXT_MIN_LINES: usize = 4;
pub const PASTED_TEXT_MIN_CHARS: usize = 280;

fn normalize_newlines(raw: &str) -> String {
    raw.replace("\r\n", "\n").replace('\r', "\n")
}

pub fn pasted_text_line_count(raw: &str) -> usize {
    let norm = normalize_newlines(raw);
    let lines = norm.split('\n').count();
    if lines > 1 {
        return lines;
    }
    let len = norm.chars().count();
    ((len + 79) / 80).max(1)
}

pub fn should_compress_pasted_text(raw: &str) -> bool {
    let norm = normalize_newlines(raw);
    if norm.is_empty() {
        return false;
    }
    let lines = norm.split('\n').count();
    lines >= PASTED_TEXT_MIN_LINES || norm.chars().count() >= PASTED_TEXT_MIN_CHARS
}

pub fn format_pasted_text_token(lines: i64) -> String {
    let n = if lines >= 1 { lines } else { 1 };
    format!("[Pasted text ~{} lines]", n)
}

pub fn sanitize_pasted_block(raw: &str) -> String {
    let stripped = strip_ansi(raw)
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\t', "  ");
    stripped
        .chars()
        .filter(|&c| {
            let cp = c as u32;
            !(cp <= 0x08 || cp == 0x0b || cp == 0x0c || (0x0e..=0x1f).contains(&cp) || cp == 0x7f)
        })
        .collect()
}

/// Replace visible pasted-text tokens with their stored full text, in order.
/// Handles tokens matching `\[Pasted text ~(\d+) lines?\]`.
pub fn expand_pasted_texts(input: &str, entries: Option<&[PastedTextEntry]>) -> String {
    let list = match entries {
        Some(l) if !l.is_empty() && !input.is_empty() => l,
        _ => return input.to_string(),
    };
    let mut queues: Vec<(String, Vec<String>)> = Vec::new();
    for e in list {
        if e.token.is_empty() {
            continue;
        }
        if let Some(q) = queues.iter_mut().find(|(t, _)| *t == e.token) {
            q.1.push(e.text.clone());
        } else {
            queues.push((e.token.clone(), vec![e.text.clone()]));
        }
    }
    if queues.is_empty() {
        return input.to_string();
    }
    let mut out = String::new();
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if input[i..].starts_with("[Pasted text ~") {
            if let Some((end, token)) = match_pasted_token(input, i) {
                if let Some(pos) = queues.iter().position(|(t, q)| *t == token && !q.is_empty()) {
                    let queue = &mut queues[pos].1;
                    let text = queue.remove(0);
                    out.push_str(&text);
                    i = end;
                    continue;
                }
                // A token with no queued expansion stays as-is.
                out.push_str(&input[i..end]);
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn match_pasted_token(s: &str, start: usize) -> Option<(usize, String)> {
    let rest = &s[start..];
    let prefix = "[Pasted text ~";
    if !rest.starts_with(prefix) {
        return None;
    }
    let after = &rest[prefix.len()..];
    let digits_len = after.chars().take_while(|c| c.is_ascii_digit()).count();
    if digits_len == 0 {
        return None;
    }
    let mut pos = prefix.len() + digits_len;
    let after_digits = &rest[pos..];
    if after_digits.starts_with(" lines]") {
        pos += " lines]".len();
    } else if after_digits.starts_with(" line]") {
        pos += " line]".len();
    } else {
        return None;
    }
    Some((start + pos, rest[..pos].to_string()))
}

pub fn count_pasted_image_tokens(input: &str) -> usize {
    input.matches(PASTED_IMAGE_TOKEN).count()
}

fn tidy_after_image_token_removal(text: &str) -> String {
    // .replace(/[ \t]{2,}/g, " ")
    let mut step1 = String::new();
    {
        let mut chars = text.chars().peekable();
        while let Some(c) = chars.next() {
            if c == ' ' || c == '\t' {
                let mut run = String::new();
                run.push(c);
                while let Some(&n) = chars.peek() {
                    if n == ' ' || n == '\t' {
                        run.push(n);
                        chars.next();
                    } else {
                        break;
                    }
                }
                if run.len() >= 2 {
                    step1.push(' ');
                } else {
                    step1.push_str(&run);
                }
            } else {
                step1.push(c);
            }
        }
    }
    // .replace(/[ \t]+\n/g, "\n")
    let step2 = replace_runs_before_newline(&step1);
    // .replace(/\n[ \t]+/g, "\n")
    let step3 = replace_newline_then_runs(&step2);
    // .replace(/\n{2,}/g, "\n")
    let mut step4 = String::new();
    let mut prev_nl = false;
    for c in step3.chars() {
        if c == '\n' {
            if !prev_nl {
                step4.push('\n');
            }
            prev_nl = true;
        } else {
            prev_nl = false;
            step4.push(c);
        }
    }
    // trim leading/trailing spaces, tabs, newlines
    step4
        .trim_matches(|c| c == ' ' || c == '\t' || c == '\n')
        .to_string()
}

fn replace_runs_before_newline(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut pending_ws = false;
    for c in s.chars() {
        if c == ' ' || c == '\t' {
            pending_ws = true;
        } else if c == '\n' {
            pending_ws = false;
            out.push('\n');
        } else {
            if pending_ws {
                out.push(' ');
                pending_ws = false;
            }
            out.push(c);
        }
    }
    if pending_ws {
        // trailing spaces at end of string are preserved as-is in JS regex (no \n follows)
        out.push(' ');
    }
    out
}

fn replace_newline_then_runs(s: &str) -> String {
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\n' {
            out.push('\n');
            while let Some(&n) = chars.peek() {
                if n == ' ' || n == '\t' {
                    chars.next();
                } else {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Remove every `[Pasted image]` placeholder from the input, leaving the rest intact and tidying gaps.
pub fn strip_pasted_image_tokens(input: &str) -> String {
    if !input.contains(PASTED_IMAGE_TOKEN) {
        return input.to_string();
    }
    let joined = input.replace(PASTED_IMAGE_TOKEN, "");
    tidy_after_image_token_removal(&joined)
}

/// Remove one specific `[Pasted image]` occurrence (0-based, in input order).
pub fn remove_nth_pasted_image_token(input: &str, index: i64) -> String {
    if index < 0 || !input.contains(PASTED_IMAGE_TOKEN) {
        return input.to_string();
    }
    let target = index as usize;
    let mut seen = 0usize;
    let mut out = String::new();
    let mut rest = input;
    let mut removed = false;
    while !rest.is_empty() {
        match rest.find(PASTED_IMAGE_TOKEN) {
            None => {
                out.push_str(rest);
                break;
            }
            Some(at) => {
                out.push_str(&rest[..at]);
                rest = &rest[at + PASTED_IMAGE_TOKEN.len()..];
                if seen == target && !removed {
                    removed = true;
                } else {
                    out.push_str(PASTED_IMAGE_TOKEN);
                }
                seen += 1;
            }
        }
    }
    if removed {
        tidy_after_image_token_removal(&out)
    } else {
        input.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compression_rules() {
        assert!(!should_compress_pasted_text("hello"));
        assert!(should_compress_pasted_text("a\nb\nc\nd"));
        assert!(should_compress_pasted_text(&"x".repeat(280)));
        assert_eq!(pasted_text_line_count("a\nb"), 2);
        assert_eq!(format_pasted_text_token(3), "[Pasted text ~3 lines]");
    }

    #[test]
    fn expansion() {
        let entries = vec![PastedTextEntry {
            token: "[Pasted text ~2 lines]".into(),
            text: "a\nb".into(),
            lines: 2,
        }];
        assert_eq!(
            expand_pasted_texts("pre [Pasted text ~2 lines] post", Some(&entries)),
            "pre a\nb post"
        );
    }

    #[test]
    fn image_tokens() {
        let s = format!("look {} here", PASTED_IMAGE_TOKEN);
        assert_eq!(strip_pasted_image_tokens(&s), "look here");
        assert_eq!(count_pasted_image_tokens(&s), 1);
    }
}
