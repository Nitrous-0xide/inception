//! Terminal graphics primitives for INCEPTION. Mirrors src/graphics.ts at v0.1.20.

use std::collections::{HashMap, HashSet};

use base64::Engine as _;
use once_cell::sync::Lazy;
use regex::Regex;

pub const GRAPHICS_ENV: &str = "INCEPTION_GRAPHICS";
const ESC: &str = "\x1b";
const BEL: &str = "\x07";
const ST: &str = "\x1b\\";
pub const DEFAULT_CELL_WIDTH_PX: f64 = 10.0;
pub const DEFAULT_CELL_HEIGHT_PX: f64 = 20.0;
const KITTY_CHUNK: i64 = 4096;
pub const MAX_COLORS: usize = 256;
pub const MAX_DIMENSION: i64 = 4096;
pub const MAX_PIXELS: i64 = 4 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GraphicsProtocol {
    Sixel,
    Kitty,
    Iterm2,
    None,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CellSize {
    pub width_px: f64,
    pub height_px: f64,
}

#[derive(Clone, Debug)]
pub struct GraphicsCapability {
    pub protocol: GraphicsProtocol,
    pub cell: Option<CellSize>,
    pub reason: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GraphicsMode {
    Off,
    Force,
    Auto,
}

fn env_get<'a>(env: &'a HashMap<String, String>, key: &str) -> &'a str {
    env.get(key).map(|s| s.as_str()).unwrap_or("")
}

pub fn graphics_enabled(env: &HashMap<String, String>) -> GraphicsMode {
    let raw = env_get(env, GRAPHICS_ENV).trim().to_lowercase();
    if matches!(raw.as_str(), "0" | "off" | "no" | "none" | "false") {
        return GraphicsMode::Off;
    }
    if matches!(raw.as_str(), "1" | "on" | "yes" | "true" | "force") {
        return GraphicsMode::Force;
    }
    GraphicsMode::Auto
}

static DA1_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:\x1b\[|\u{9b})(\??)([0-9;]*)c").unwrap());
static CELL_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b\[(\d+);(\d+);(\d+)t").unwrap());
static KITTY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\x1b_G([^\x1b]*)\x1b\\").unwrap());
static KITTY_QUERY_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?:^|,)a=q(?:,|$)").unwrap());

#[derive(Clone, Debug, Default)]
pub struct Da1Info {
    pub sixel: bool,
    pub attributes: Vec<f64>,
}

pub fn parse_da1(reply: &str) -> Da1Info {
    let none = Da1Info::default();
    if reply.is_empty() {
        return none;
    }
    for caps in DA1_RE.captures_iter(reply) {
        let params = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let mut attributes: Vec<f64> = Vec::new();
        for part in params.split(';') {
            if part.is_empty() {
                continue;
            }
            if let Ok(n) = part.parse::<f64>() {
                if n.is_finite() && n >= 0.0 {
                    attributes.push(n);
                }
            }
        }
        if attributes.is_empty() {
            continue;
        }
        let sixel = attributes.contains(&4.0);
        return Da1Info { sixel, attributes };
    }
    none
}

pub fn parse_cell_size(reply: &str) -> Option<CellSize> {
    if reply.is_empty() {
        return None;
    }
    let caps = CELL_RE.captures(reply)?;
    let height_px = caps.get(2)?.as_str().parse::<f64>().ok()?;
    let width_px = caps.get(3)?.as_str().parse::<f64>().ok()?;
    if !width_px.is_finite() || !height_px.is_finite() {
        return None;
    }
    if width_px <= 0.0 || height_px <= 0.0 {
        return None;
    }
    Some(CellSize {
        width_px,
        height_px,
    })
}

pub fn parse_kitty_reply(reply: &str) -> bool {
    if reply.is_empty() {
        return false;
    }
    for caps in KITTY_RE.captures_iter(reply) {
        let body = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let semi = match body.find(';') {
            Some(i) => i,
            None => continue,
        };
        if KITTY_QUERY_RE.is_match(&body[..semi]) {
            continue;
        }
        if body[semi + 1..].starts_with("OK") {
            return true;
        }
    }
    false
}

const SIXEL_TERMS: &[&str] = &[
    "xterm-256color",
    "xterm",
    "mlterm",
    "foot",
    "contour",
    "wezterm",
    "konsole",
    "st",
];
const KITTY_PROGRAMS: &[&str] = &["ghostty", "kitty"];
const WINDOWS_TERMINAL_PROGRAMS: &[&str] = &["windows terminal", "windows_terminal", "windowsterminal"];
const NO_SIXEL_PROGRAMS: &[&str] = &["alacritty", "apple_terminal", "vscode", "mintty"];

fn norm_env(value: &str) -> String {
    value.trim().to_lowercase()
}

fn sixel_denied(term_program: &str, term: &str) -> bool {
    if NO_SIXEL_PROGRAMS.contains(&term_program) {
        return true;
    }
    for name in NO_SIXEL_PROGRAMS {
        if term.contains(name) {
            return true;
        }
    }
    false
}

pub fn detect_graphics(
    env: &HashMap<String, String>,
    da1: &str,
    cell: &str,
    kitty: &str,
) -> GraphicsCapability {
    let mode = graphics_enabled(env);
    let cell_px = parse_cell_size(cell);
    let term = norm_env(env_get(env, "TERM"));
    let term_program = norm_env(env_get(env, "TERM_PROGRAM"));
    let lc_terminal = norm_env(env_get(env, "LC_TERMINAL"));
    let da1_info = parse_da1(da1);

    if mode == GraphicsMode::Off {
        let raw = env
            .get(GRAPHICS_ENV)
            .map(|s| s.as_str())
            .unwrap_or("undefined");
        return GraphicsCapability {
            protocol: GraphicsProtocol::None,
            cell: cell_px,
            reason: format!("{}={} (user disabled)", GRAPHICS_ENV, raw),
        };
    }

    let kitty_hint = if !env_get(env, "KITTY_WINDOW_ID").is_empty() {
        "KITTY_WINDOW_ID set".to_string()
    } else if term == "xterm-kitty" {
        "TERM=xterm-kitty".to_string()
    } else if KITTY_PROGRAMS.contains(&term_program.as_str()) {
        format!("TERM_PROGRAM={}", env_get(env, "TERM_PROGRAM"))
    } else if parse_kitty_reply(kitty) {
        "kitty query replied OK".to_string()
    } else {
        String::new()
    };
    if !kitty_hint.is_empty() {
        return GraphicsCapability {
            protocol: GraphicsProtocol::Kitty,
            cell: cell_px,
            reason: kitty_hint,
        };
    }

    if da1_info.sixel {
        return GraphicsCapability {
            protocol: GraphicsProtocol::Sixel,
            cell: cell_px,
            reason: "DA1 attribute 4 (sixel)".to_string(),
        };
    }
    let wt_env = if !env_get(env, "WT_SESSION").is_empty() {
        "WT_SESSION set".to_string()
    } else if WINDOWS_TERMINAL_PROGRAMS.contains(&term_program.as_str()) {
        format!("TERM_PROGRAM={}", env_get(env, "TERM_PROGRAM"))
    } else {
        String::new()
    };
    if !wt_env.is_empty() {
        return GraphicsCapability {
            protocol: GraphicsProtocol::Sixel,
            cell: cell_px,
            reason: format!(
                "{} implies sixel (conhost DA1 lacks attribute 4)",
                wt_env
            ),
        };
    }

    if term_program == "iterm.app" || lc_terminal == "iterm2" {
        return GraphicsCapability {
            protocol: GraphicsProtocol::Iterm2,
            cell: cell_px,
            reason: if term_program == "iterm.app" {
                "TERM_PROGRAM=iTerm.app".to_string()
            } else {
                "LC_TERMINAL=iTerm2".to_string()
            },
        };
    }

    if da1_info.attributes.is_empty()
        && SIXEL_TERMS.contains(&term.as_str())
        && !sixel_denied(&term_program, &term)
    {
        return GraphicsCapability {
            protocol: GraphicsProtocol::Sixel,
            cell: cell_px,
            reason: format!("no DA1 reply, TERM={} implies sixel", term),
        };
    }

    if mode == GraphicsMode::Force {
        return GraphicsCapability {
            protocol: GraphicsProtocol::Sixel,
            cell: Some(cell_px.unwrap_or(CellSize {
                width_px: DEFAULT_CELL_WIDTH_PX,
                height_px: DEFAULT_CELL_HEIGHT_PX,
            })),
            reason: format!(
                "{} forces graphics on and nothing was detected; assuming sixel",
                GRAPHICS_ENV
            ),
        };
    }
    let reason = if sixel_denied(&term_program, &term) {
        format!(
            "{} has no sixel support",
            if !term_program.is_empty() {
                term_program
            } else {
                term
            }
        )
    } else if !da1_info.attributes.is_empty() {
        "DA1 reply without attribute 4 and no known sixel terminal".to_string()
    } else {
        "no graphics capability detected".to_string()
    };
    GraphicsCapability {
        protocol: GraphicsProtocol::None,
        cell: cell_px,
        reason,
    }
}

// ---------------------------------------------------------------------------
// Raster image type + encoders
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct RasterImage {
    pub width: i64,
    pub height: i64,
    pub palette: Vec<[i64; 3]>,
    pub pixels: Vec<u8>,
}

fn clamp255(v: f64) -> i64 {
    if !v.is_finite() {
        return 0;
    }
    if v < 0.0 {
        0
    } else if v > 255.0 {
        255
    } else {
        (v + 0.5).floor() as i64
    }
}

fn pixel_at(img: &RasterImage, i: usize) -> usize {
    let ci = img.pixels.get(i).copied().unwrap_or(0) as i64;
    let max = MAX_COLORS as i64 - 1;
    if ci < 0 {
        0
    } else if ci > max {
        max as usize
    } else {
        ci as usize
    }
}

fn dim_i64(v: i64) -> i64 {
    if v <= 0 || v > MAX_DIMENSION {
        0
    } else {
        v
    }
}

fn dims(width: i64, height: i64) -> (usize, usize) {
    let w = dim_i64(width);
    let h = dim_i64(height);
    if w <= 0 || h <= 0 || w.saturating_mul(h) > MAX_PIXELS {
        return (0, 0);
    }
    (w as usize, h as usize)
}

fn dim_f64(v: f64) -> i64 {
    let n = v.floor();
    if !n.is_finite() || n <= 0.0 || n > MAX_DIMENSION as f64 {
        0
    } else {
        n as i64
    }
}

fn dims_f64(width: f64, height: f64) -> (usize, usize) {
    let w = dim_f64(width);
    let h = dim_f64(height);
    if w <= 0 || h <= 0 || w.saturating_mul(h) > MAX_PIXELS {
        return (0, 0);
    }
    (w as usize, h as usize)
}

fn rgb_at(img: &RasterImage, ci: usize) -> [i64; 3] {
    match img.palette.get(ci) {
        Some(c) => [clamp255(c[0] as f64), clamp255(c[1] as f64), clamp255(c[2] as f64)],
        None => [0, 0, 0],
    }
}

fn js_round(v: f64) -> i64 {
    if !v.is_finite() {
        return 0;
    }
    (v + 0.5).floor() as i64
}

fn sixel_rle(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        let mut n = 1usize;
        while i + n < chars.len() && chars[i + n] == ch {
            n += 1;
        }
        if n >= 4 {
            out.push_str(&format!("!{}{}", n, ch));
        } else {
            for _ in 0..n {
                out.push(ch);
            }
        }
        i += n;
    }
    out
}

pub fn encode_sixel(img: &RasterImage) -> String {
    let (width, height) = dims(img.width, img.height);
    let color_count = img.palette.len().min(MAX_COLORS);

    let mut out: Vec<String> = Vec::new();
    out.push(format!("{}P0;1;0q", ESC));
    out.push(format!("\"1;1;{};{}", width, height));

    for i in 0..color_count {
        let [r, g, b] = rgb_at(img, i);
        let pr = js_round(r as f64 * 100.0 / 255.0);
        let pg = js_round(g as f64 * 100.0 / 255.0);
        let pb = js_round(b as f64 * 100.0 / 255.0);
        out.push(format!("#{};2;{};{};{}", i, pr, pg, pb));
    }

    let count = width * height;
    if width > 0 && height > 0 && color_count > 0 && img.pixels.len() >= count {
        let bands = (height + 5) / 6;
        let mut masks = vec![0u8; MAX_COLORS * width];
        let mut seen = vec![0u8; MAX_COLORS];
        let mut last_col = vec![0i64; MAX_COLORS];
        for band in 0..bands {
            let y0 = band * 6;
            for dy in 0..6usize {
                let y = y0 + dy;
                if y >= height {
                    break;
                }
                let base = y * width;
                let bit = 1u8 << dy;
                for x in 0..width {
                    let ci = pixel_at(img, base + x);
                    let at = ci * width + x;
                    masks[at] |= bit;
                    seen[ci] = 1;
                    if (x as i64) > last_col[ci] {
                        last_col[ci] = x as i64;
                    }
                }
            }
            let mut runs: Vec<String> = Vec::new();
            for ci in 0..MAX_COLORS {
                if seen[ci] == 0 {
                    continue;
                }
                let off = ci * width;
                let last_painted = last_col[ci];
                let mut chars = String::new();
                let mut x: i64 = 0;
                while x <= last_painted {
                    let v = masks[off + x as usize];
                    chars.push((0x3f + v) as char);
                    masks[off + x as usize] = 0;
                    x += 1;
                }
                runs.push(format!("#{}{}", ci, sixel_rle(&chars)));
                seen[ci] = 0;
                last_col[ci] = 0;
            }
            if !runs.is_empty() {
                out.push(runs.join("$"));
            }
            if band + 1 < bands {
                out.push("-".to_string());
            }
        }
    }

    out.push(ST.to_string());
    out.concat()
}

fn to_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn encode_kitty(img: &RasterImage, chunk_size: Option<i64>) -> String {
    let (width, height) = dims(img.width, img.height);
    let count = width * height;
    let limit = count.min(img.pixels.len());

    let mut raw = vec![0u8; count * 3];
    for i in 0..limit {
        let [r, g, b] = rgb_at(img, pixel_at(img, i));
        raw[i * 3] = r as u8;
        raw[i * 3 + 1] = g as u8;
        raw[i * 3 + 2] = b as u8;
    }
    let payload = to_base64(&raw);

    let mut chunk = chunk_size.unwrap_or(KITTY_CHUNK);
    if chunk <= 0 {
        chunk = KITTY_CHUNK;
    }
    chunk = KITTY_CHUNK.min((chunk - (chunk % 4)).max(4));

    let mut parts: Vec<String> = Vec::new();
    let first_keys = format!("a=T,f=24,s={},v={}", width, height);
    let payload_bytes = payload.as_bytes();
    let mut off = 0usize;
    let chunk_u = chunk as usize;
    while off < payload_bytes.len() {
        let last = off + chunk_u >= payload_bytes.len();
        let end = (off + chunk_u).min(payload_bytes.len());
        let slice = &payload[off..end];
        let keys = if off == 0 {
            format!("{},m={}", first_keys, if last { 0 } else { 1 })
        } else {
            format!("m={}", if last { 0 } else { 1 })
        };
        parts.push(format!("{}_G{};{}{}", ESC, keys, slice, ST));
        off += chunk_u;
    }
    if parts.is_empty() {
        parts.push(format!("{}_G{},m=0;{}", ESC, first_keys, ST));
    }
    parts.concat()
}

pub fn encode_iterm2(img: &RasterImage) -> String {
    let (width, height) = dims(img.width, img.height);
    if width == 0 || height == 0 {
        return String::new();
    }
    let png = encode_png(img, width, height);
    format!(
        "{}]1337;File=inline=1;width={}px;height={}px;preserveAspectRatio=0:{}{}",
        ESC,
        width,
        height,
        to_base64(&png),
        BEL
    )
}

pub fn encode_image(img: &RasterImage, protocol: GraphicsProtocol) -> String {
    match protocol {
        GraphicsProtocol::Sixel => encode_sixel(img),
        GraphicsProtocol::Kitty => encode_kitty(img, None),
        GraphicsProtocol::Iterm2 => encode_iterm2(img),
        GraphicsProtocol::None => String::new(),
    }
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

static CRC_TABLE: Lazy<[u32; 256]> = Lazy::new(|| {
    let mut table = [0u32; 256];
    for n in 0..256u32 {
        let mut c = n;
        for _ in 0..8 {
            c = if c & 1 != 0 {
                0xedb88320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
        table[n as usize] = c;
    }
    table
});

fn crc32(parts: &[&[u8]]) -> u32 {
    let table = &*CRC_TABLE;
    let mut c: u32 = 0xffffffff;
    for p in parts {
        for b in *p {
            c = table[((c ^ (*b as u32)) & 0xff) as usize] ^ (c >> 8);
        }
    }
    c ^ 0xffffffff
}

fn adler32(bytes: &[u8]) -> u32 {
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for x in bytes {
        a = (a + *x as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn u32be(v: u32) -> [u8; 4] {
    v.to_be_bytes()
}

fn png_chunk(type_: &str, data: &[u8]) -> Vec<u8> {
    let type_bytes = type_.as_bytes();
    let mut out = Vec::with_capacity(12 + data.len());
    out.extend_from_slice(&u32be(data.len() as u32));
    out.extend_from_slice(type_bytes);
    out.extend_from_slice(data);
    out.extend_from_slice(&u32be(crc32(&[type_bytes, data])));
    out
}

fn zlib_stored(data: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = vec![0x78, 0x01];
    if data.is_empty() {
        out.extend_from_slice(&[0x01, 0x00, 0x00, 0xff, 0xff]);
    } else {
        let mut off = 0usize;
        while off < data.len() {
            let len = 0xffffusize.min(data.len() - off);
            let final_bit: u8 = if off + len >= data.len() { 1 } else { 0 };
            out.push(final_bit);
            out.extend_from_slice(&(len as u16).to_le_bytes());
            out.extend_from_slice(&((!(len as u16)) & 0xffff).to_le_bytes());
            out.extend_from_slice(&data[off..off + len]);
            off += 0xffff;
        }
    }
    out.extend_from_slice(&u32be(adler32(data)));
    out
}

fn encode_png(img: &RasterImage, width: usize, height: usize) -> Vec<u8> {
    let sig: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&u32be(width as u32));
    ihdr[4..8].copy_from_slice(&u32be(height as u32));
    ihdr[8] = 8;
    ihdr[9] = 3;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    let mut plte = vec![0u8; 256 * 3];
    for i in 0..img.palette.len().min(MAX_COLORS) {
        let [r, g, b] = rgb_at(img, i);
        plte[i * 3] = r as u8;
        plte[i * 3 + 1] = g as u8;
        plte[i * 3 + 2] = b as u8;
    }

    let mut raw = vec![0u8; height * (width + 1)];
    for y in 0..height {
        let dst = y * (width + 1);
        raw[dst] = 0;
        let src = y * width;
        for x in 0..width {
            raw[dst + 1 + x] = pixel_at(img, src + x) as u8;
        }
    }

    let mut out: Vec<u8> = Vec::new();
    out.extend_from_slice(&sig);
    out.extend_from_slice(&png_chunk("IHDR", &ihdr));
    out.extend_from_slice(&png_chunk("PLTE", &plte));
    out.extend_from_slice(&png_chunk("IDAT", &zlib_stored(&raw)));
    out.extend_from_slice(&png_chunk("IEND", &[]));
    out
}

// ---------------------------------------------------------------------------
// Rasterizer
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default)]
pub struct Canvas {
    pub width: usize,
    pub height: usize,
    pub pixels: Vec<u32>,
}

pub fn create_canvas(width: f64, height: f64) -> Canvas {
    let (w, h) = dims_f64(width, height);
    Canvas {
        width: w,
        height: h,
        pixels: vec![0u32; w * h],
    }
}

pub fn rgba(r: f64, g: f64, b: f64, a: f64) -> u32 {
    let aa = clamp255(a * 255.0) as u32;
    let rr = clamp255(r) as u32;
    let gg = clamp255(g) as u32;
    let bb = clamp255(b) as u32;
    (aa << 24) | (rr << 16) | (gg << 8) | bb
}

fn round_half(v: f64) -> f64 {
    if v < 0.0 {
        -(js_round(-v) as f64)
    } else {
        js_round(v) as f64
    }
}

fn neg_zero(v: f64) -> bool {
    v == 0.0 && v.is_sign_negative()
}

pub fn set_pixel(canvas: &mut Canvas, x: f64, y: f64, color: u32) {
    let xi = round_half(x);
    let yi = round_half(y);
    if !xi.is_finite() || !yi.is_finite() {
        return;
    }
    if neg_zero(xi) || neg_zero(yi) {
        return;
    }
    if xi < 0.0 || yi < 0.0 || xi >= canvas.width as f64 || yi >= canvas.height as f64 {
        return;
    }
    if ((color >> 24) & 0xff) == 0 {
        return;
    }
    let idx = yi as usize * canvas.width + xi as usize;
    if idx < canvas.pixels.len() {
        canvas.pixels[idx] = color;
    }
}

pub fn plot_blend(canvas: &mut Canvas, x: f64, y: f64, color: u32, coverage: f64) {
    let xi = round_half(x);
    let yi = round_half(y);
    if !xi.is_finite() || !yi.is_finite() {
        return;
    }
    if neg_zero(xi) || neg_zero(yi) {
        return;
    }
    if xi < 0.0 || yi < 0.0 || xi >= canvas.width as f64 || yi >= canvas.height as f64 {
        return;
    }
    let cov = if coverage.is_nan() {
        f64::NAN
    } else {
        coverage.max(0.0).min(1.0)
    };
    if !(cov > 0.0) {
        return;
    }
    let src_a = (((color >> 24) & 0xff) as f64) / 255.0;
    let a = src_a * cov;
    if !(a > 0.0) {
        return;
    }
    let sr = (color >> 16) & 0xff;
    let sg = (color >> 8) & 0xff;
    let sb = color & 0xff;
    let idx = yi as usize * canvas.width + xi as usize;
    if idx >= canvas.pixels.len() {
        return;
    }
    let dst = canvas.pixels[idx];
    let dst_a = (((dst >> 24) & 0xff) as f64) / 255.0;
    if dst_a <= 0.0 {
        let alpha = ((js_round(a * 255.0) as u32) & 0xff) << 24;
        canvas.pixels[idx] = alpha | (sr << 16) | (sg << 8) | sb;
        return;
    }
    let dr = (dst >> 16) & 0xff;
    let dg = (dst >> 8) & 0xff;
    let db = dst & 0xff;
    let out_a = a + dst_a * (1.0 - a);
    let r = js_round((sr as f64 * a + dr as f64 * dst_a * (1.0 - a)) / out_a) as f64;
    let g = js_round((sg as f64 * a + dg as f64 * dst_a * (1.0 - a)) / out_a) as f64;
    let b = js_round((sb as f64 * a + db as f64 * dst_a * (1.0 - a)) / out_a) as f64;
    let alpha = ((js_round(out_a * 255.0) as u32) & 0xff) << 24;
    canvas.pixels[idx] = alpha
        | ((clamp255(r) as u32) << 16)
        | ((clamp255(g) as u32) << 8)
        | (clamp255(b) as u32);
}

fn fpart(v: f64) -> f64 {
    v - v.floor()
}

fn rfpart(v: f64) -> f64 {
    1.0 - fpart(v)
}

fn clip_segment(
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    min_x: f64,
    min_y: f64,
    max_x: f64,
    max_y: f64,
) -> Option<[f64; 4]> {
    let dx = x1 - x0;
    let dy = y1 - y0;
    let mut t0 = 0.0f64;
    let mut t1 = 1.0f64;
    let p = [-dx, dx, -dy, dy];
    let q = [x0 - min_x, max_x - x0, y0 - min_y, max_y - y0];
    for i in 0..4 {
        let pi = p[i];
        let qi = q[i];
        if pi == 0.0 {
            if qi < 0.0 {
                return None;
            }
            continue;
        }
        let r = qi / pi;
        if pi < 0.0 {
            if r > t1 {
                return None;
            }
            if r > t0 {
                t0 = r;
            }
        } else {
            if r < t0 {
                return None;
            }
            if r < t1 {
                t1 = r;
            }
        }
    }
    if t0 > t1 {
        return None;
    }
    Some([
        x0 + t0 * dx,
        y0 + t0 * dy,
        x0 + t1 * dx,
        y0 + t1 * dy,
    ])
}

fn end_gap(x: f64, first: bool) -> f64 {
    if fpart(x) == 0.0 {
        return 1.0;
    }
    if first {
        rfpart(x + 0.5)
    } else {
        fpart(x + 0.5)
    }
}

pub fn draw_line(canvas: &mut Canvas, x0: f64, y0: f64, x1: f64, y1: f64, color: u32) {
    let mut ax = round_half(x0);
    let mut ay = round_half(y0);
    let mut bx = round_half(x1);
    let mut by = round_half(y1);
    if !ax.is_finite() || !ay.is_finite() || !bx.is_finite() || !by.is_finite() {
        return;
    }
    let clipped = clip_segment(
        ax,
        ay,
        bx,
        by,
        -1.0,
        -1.0,
        canvas.width as f64 + 1.0,
        canvas.height as f64 + 1.0,
    );
    let clipped = match clipped {
        Some(c) => c,
        None => return,
    };
    ax = clipped[0];
    ay = clipped[1];
    bx = clipped[2];
    by = clipped[3];

    if (bx - ax).abs() < 1e-9 && (by - ay).abs() < 1e-9 {
        plot_blend(canvas, round_half(ax), round_half(ay), color, 1.0);
        return;
    }

    let steep = (by - ay).abs() > (bx - ax).abs();
    if steep {
        std::mem::swap(&mut ax, &mut ay);
        std::mem::swap(&mut bx, &mut by);
    }
    if ax > bx {
        std::mem::swap(&mut ax, &mut bx);
        std::mem::swap(&mut ay, &mut by);
    }

    let dx = bx - ax;
    let dy = by - ay;
    let gradient = if dx == 0.0 { 1.0 } else { dy / dx };

    let mut x_end = js_round(ax) as f64;
    let mut y_end = ay + gradient * (x_end - ax);
    let x_gap1 = end_gap(ax, true);
    let y_pixel1 = y_end.floor();
    if steep {
        plot_blend(canvas, y_pixel1, x_end, color, rfpart(y_end) * x_gap1);
        plot_blend(canvas, y_pixel1 + 1.0, x_end, color, fpart(y_end) * x_gap1);
    } else {
        plot_blend(canvas, x_end, y_pixel1, color, rfpart(y_end) * x_gap1);
        plot_blend(canvas, x_end, y_pixel1 + 1.0, color, fpart(y_end) * x_gap1);
    }
    let mut intery = y_end + gradient;

    x_end = js_round(bx) as f64;
    y_end = by + gradient * (x_end - bx);
    let x_gap2 = end_gap(bx, false);
    let y_pixel2 = y_end.floor();
    if steep {
        plot_blend(canvas, y_pixel2, x_end, color, rfpart(y_end) * x_gap2);
        plot_blend(canvas, y_pixel2 + 1.0, x_end, color, fpart(y_end) * x_gap2);
    } else {
        plot_blend(canvas, x_end, y_pixel2, color, rfpart(y_end) * x_gap2);
        plot_blend(canvas, x_end, y_pixel2 + 1.0, color, fpart(y_end) * x_gap2);
    }

    let first = js_round(ax);
    let last = js_round(bx);
    let mut x = first + 1;
    while x < last {
        let y = intery.floor();
        let frac = rfpart(intery);
        if steep {
            plot_blend(canvas, y, x as f64, color, frac);
            plot_blend(canvas, y + 1.0, x as f64, color, 1.0 - frac);
        } else {
            plot_blend(canvas, x as f64, y, color, frac);
            plot_blend(canvas, x as f64, y + 1.0, color, 1.0 - frac);
        }
        intery += gradient;
        x += 1;
    }
}

pub fn fill_rect(canvas: &mut Canvas, x: f64, y: f64, w: f64, h: f64, color: u32) {
    if ((color >> 24) & 0xff) == 0 {
        return;
    }
    let x0f = 0.0f64.max(round_half(x));
    let y0f = 0.0f64.max(round_half(y));
    let x1f = (canvas.width as f64).min(round_half(x + w));
    let y1f = (canvas.height as f64).min(round_half(y + h));
    if !x0f.is_finite() || !y0f.is_finite() || !x1f.is_finite() || !y1f.is_finite() {
        return;
    }
    let x0 = x0f as i64;
    let y0 = y0f as i64;
    let x1 = x1f as i64;
    let y1 = y1f as i64;
    let mut yy = y0;
    while yy < y1 {
        let mut xx = x0;
        while xx < x1 {
            let idx = yy as usize * canvas.width + xx as usize;
            if idx < canvas.pixels.len() {
                canvas.pixels[idx] = color;
            }
            xx += 1;
        }
        yy += 1;
    }
}

pub fn draw_rect(canvas: &mut Canvas, x: f64, y: f64, w: f64, h: f64, color: u32) {
    let x1 = round_half(x + w) - 1.0;
    let y1 = round_half(y + h) - 1.0;
    draw_line(canvas, x, y, x1, y, color);
    draw_line(canvas, x, y1, x1, y1, color);
    draw_line(canvas, x, y, x, y1, color);
    draw_line(canvas, x1, y, x1, y1, color);
}

pub fn draw_disc(canvas: &mut Canvas, cx: f64, cy: f64, r: f64, color: u32) {
    let radius = r.abs();
    if !radius.is_finite() || radius <= 0.0 {
        return;
    }
    if !cx.is_finite() || !cy.is_finite() {
        return;
    }
    let x0f = 0.0f64.max((cx - radius).floor() - 1.0);
    let x1f = (canvas.width as f64 - 1.0).min((cx + radius).ceil() + 1.0);
    let y0f = 0.0f64.max((cy - radius).floor() - 1.0);
    let y1f = (canvas.height as f64 - 1.0).min((cy + radius).ceil() + 1.0);
    if !x0f.is_finite() || !y0f.is_finite() || !x1f.is_finite() || !y1f.is_finite() {
        return;
    }
    let x0 = x0f as i64;
    let x1 = x1f as i64;
    let y0 = y0f as i64;
    let y1 = y1f as i64;
    let mut y = y0;
    while y <= y1 {
        let mut x = x0;
        while x <= x1 {
            let d = ((x as f64 - cx).powi(2) + (y as f64 - cy).powi(2)).sqrt();
            let cov = (radius - d + 0.5).max(0.0).min(1.0);
            if cov > 0.0 {
                plot_blend(canvas, x as f64, y as f64, color, cov);
            }
            x += 1;
        }
        y += 1;
    }
}

pub fn draw_circle(canvas: &mut Canvas, cx: f64, cy: f64, r: f64, color: u32) {
    let radius = r.abs();
    if !radius.is_finite() || radius <= 0.0 {
        return;
    }
    if !cx.is_finite() || !cy.is_finite() {
        return;
    }
    let x0f = 0.0f64.max((cx - radius).floor() - 1.0);
    let x1f = (canvas.width as f64 - 1.0).min((cx + radius).ceil() + 1.0);
    let y0f = 0.0f64.max((cy - radius).floor() - 1.0);
    let y1f = (canvas.height as f64 - 1.0).min((cy + radius).ceil() + 1.0);
    if !x0f.is_finite() || !y0f.is_finite() || !x1f.is_finite() || !y1f.is_finite() {
        return;
    }
    let x0 = x0f as i64;
    let x1 = x1f as i64;
    let y0 = y0f as i64;
    let y1 = y1f as i64;
    let mut y = y0;
    while y <= y1 {
        let mut x = x0;
        while x <= x1 {
            let d = (((x as f64 - cx).powi(2) + (y as f64 - cy).powi(2)).sqrt() - radius).abs();
            let cov = (1.0 - d + 0.5).max(0.0).min(1.0);
            if cov > 0.0 {
                plot_blend(canvas, x as f64, y as f64, color, cov);
            }
            x += 1;
        }
        y += 1;
    }
}

pub fn quantize_color(color: u32) -> u32 {
    let c = color;
    let alpha = (c >> 24) & 0xff;
    let r = (c >> 16) & 0xff;
    let g = (c >> 8) & 0xff;
    let b = c & 0xff;
    let cr = (js_round(r as f64 * 5.0 / 255.0) * 51) as u32;
    let cg = (js_round(g as f64 * 5.0 / 255.0) * 51) as u32;
    let cb = (js_round(b as f64 * 5.0 / 255.0) * 51) as u32;
    let mean = (r as f64 + g as f64 + b as f64) / 3.0;
    let grey_idx = js_round((mean - 8.0) / 6.0).max(0).min(39) as u32;
    let gv = 8 + grey_idx * 6;
    let d_cube = ((r as i64 - cr as i64).pow(2)
        + (g as i64 - cg as i64).pow(2)
        + (b as i64 - cb as i64).pow(2)) as f64;
    let d_grey = ((r as i64 - gv as i64).pow(2)
        + (g as i64 - gv as i64).pow(2)
        + (b as i64 - gv as i64).pow(2)) as f64;
    let (qr, qg, qb) = if d_grey < d_cube {
        (gv, gv, gv)
    } else {
        (cr, cg, cb)
    };
    (alpha << 24) | (qr << 16) | (qg << 8) | qb
}

pub fn to_raster(canvas: &Canvas) -> RasterImage {
    let (width, height) = dims(canvas.width as i64, canvas.height as i64);
    let count = width * height;

    let mut flat = vec![0u32; count];
    let mut seen: HashSet<u32> = HashSet::new();
    for i in 0..count {
        let c = canvas.pixels.get(i).copied().unwrap_or(0);
        let a = (((c >> 24) & 0xff) as f64) / 255.0;
        let r = js_round((((c >> 16) & 0xff) as f64) * a) as u32;
        let g = js_round((((c >> 8) & 0xff) as f64) * a) as u32;
        let b = js_round(((c & 0xff) as f64) * a) as u32;
        let packed = (r << 16) | (g << 8) | b;
        flat[i] = packed;
        seen.insert(packed);
    }

    if seen.len() > MAX_COLORS {
        seen.clear();
        for i in 0..count {
            flat[i] = quantize_color(flat[i]) & 0x00ffffff;
            seen.insert(flat[i]);
        }
    }

    let mut palette: Vec<[i64; 3]> = Vec::new();
    let mut index: HashMap<u32, usize> = HashMap::new();
    for c in &flat {
        if index.contains_key(c) {
            continue;
        }
        let slot = palette.len();
        if slot >= MAX_COLORS {
            continue;
        }
        index.insert(*c, slot);
        palette.push([
            ((*c >> 16) & 0xff) as i64,
            ((*c >> 8) & 0xff) as i64,
            (*c & 0xff) as i64,
        ]);
    }
    if palette.is_empty() {
        palette.push([0, 0, 0]);
    }

    let pixels: Vec<u8> = flat
        .iter()
        .map(|c| index.get(c).copied().unwrap_or(0) as u8)
        .collect();

    RasterImage {
        width: width as i64,
        height: height as i64,
        palette,
        pixels,
    }
}
