/**
 * Terminal graphics primitives for INCEPTION.
 *
 * This module is a PURE library: no `node:fs`, no `process.stdout`, no
 * `Date.now`, no `Math.random`, and no `process.env` read at module scope (the
 * environment is always passed in as an explicit parameter, so tests stay
 * deterministic). The impure half of the feature — the DA1 / `CSI 16t` probe
 * that has to talk to a live TTY — lives elsewhere.
 *
 * What is here:
 *
 *   1. Capability parsing + selection: `parseDa1`, `parseCellSize`,
 *      `parseKittyReply`, `detectGraphics`, `graphicsEnabled`.
 *   2. Image encoders: `encodeSixel` (DCS — Windows Terminal, xterm, mlterm,
 *      foot, contour, Konsole…), `encodeKitty` (APC — kitty, ghostty,
 *      wezterm), `encodeIterm2` (OSC 1337 inline PNG — iTerm2), plus the
 *      `encodeImage` dispatcher.
 *   3. A tiny rasterizer: an ARGB canvas with a Xiaolin Wu anti-aliased line,
 *      so a straight pixel line at any angle is a continuous smooth stroke.
 *      `toRaster(canvas)` converts a canvas into a `RasterImage` (≤256 colours).
 *
 * Reference facts (verified — see C:\Users\elliot\gfx-sixel-design.md):
 *   - Windows Terminal ≥ v1.22 implements sixel, always on, no setting at all.
 *   - Its DA1 reply carries attribute 4 (Sixel): ESC[?61;4;6;7;14;…;52c
 *   - `CSI 16t` answers with the cell pixel size: ESC[6;20;10t (row;height;width)
 *     and Windows Terminal's sixel parser hardcodes exactly 10×20.
 *   - Writing text over a sixel image ERASES the image pixels (the image lives
 *     in the text buffer as an ImageSlice), so an overlay must be emitted
 *     AFTER the text frame. That is why nothing here may ever be concatenated
 *     into a rendered line: the payload stays in its own string.
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Environment variable that force-enables / force-disables graphics. */
export const GRAPHICS_ENV = "INCEPTION_GRAPHICS";

const ESC = "\x1b";
const BEL = "\x07";
const ST = "\x1b\\"; // 7-bit string terminator — used for DCS and APC

/** Cell size in pixels assumed when `CSI 16t` gave us nothing (WT's own value). */
export const DEFAULT_CELL = { widthPx: 10, heightPx: 20 } as const;

/** kitty's maximum payload chunk, in base64 bytes (= 3072 raw bytes). */
const KITTY_CHUNK = 4096;

/** Maximum number of palette entries any encoder here supports. */
export const MAX_COLORS = 256;

/**
 * Largest image dimension (per side) any encoder or canvas here will accept.
 * Absurd or non-finite dimensions are a hard error inside the encoders
 * (Buffer.alloc/typed-array RangeErrors, or a literal "Infinity" on the
 * wire), so they degrade to an empty 0x0 image instead.
 */
export const MAX_DIMENSION = 4096;

/** Largest total pixel count (width*height) accepted; above this → 0x0. */
export const MAX_PIXELS = 4 * 1024 * 1024;

// ---------------------------------------------------------------------------
// 1. Capability detection
// ---------------------------------------------------------------------------

/** Graphics protocol families INCEPTION knows how to speak. */
export type GraphicsProtocol = "sixel" | "kitty" | "iterm2" | "none";

/** Result of the (pure) capability decision. */
export interface GraphicsCapability {
	protocol: GraphicsProtocol;
	/** Cell pixel size from `CSI 16t`, or null when the terminal did not say. */
	cell: { widthPx: number; heightPx: number } | null;
	/** Short human-readable explanation of why this protocol was chosen. */
	reason: string;
}

/** Tri-state of the `INCEPTION_GRAPHICS` override. */
export type GraphicsMode = "off" | "force" | "auto";

/**
 * Read the `INCEPTION_GRAPHICS` tri-state out of an env map.
 *
 *   `0|off|no|none|false` → "off"    (never emit graphics)
 *   `1|on|yes|true|force` → "force"  (skip the "terminal says none" outcome)
 *   anything else         → "auto"   (believe the terminal)
 */
export function graphicsEnabled(env: Record<string, string | undefined>): GraphicsMode {
	const raw = (env[GRAPHICS_ENV] ?? "").trim().toLowerCase();
	if (raw === "0" || raw === "off" || raw === "no" || raw === "none" || raw === "false") return "off";
	if (raw === "1" || raw === "on" || raw === "yes" || raw === "true" || raw === "force") return "force";
	return "auto";
}

/**
 * Parse a primary device attributes (DA1) reply.
 *
 * Accepts the real thing (`ESC[?61;4;6;7;14;21;22;23;24;28;32;42;52c`) and
 * tolerates a missing `?`, a missing CSI prefix, trailing junk, and an
 * empty/undefined reply. Attribute 4 means "Sixel Graphics".
 */
export function parseDa1(reply: string | undefined | null): { sixel: boolean; attributes: number[] } {
	const none = { sixel: false, attributes: [] as number[] };
	if (!reply) return none;
	const s = String(reply);
	// CSI … 'c' device-attributes report: ESC [ [?] <params> c — or the 8-bit
	// CSI (0x9B) spelling. GLOBAL, and empty-parameter matches are skipped: a
	// raw capture usually contains our OWN echoed query (ESC[c, no parameters)
	// before the terminal's answer, and taking the first match made
	// parseDa1("ESC[c ESC[?61;4c") report "no attributes" and lose the sixel bit.
	const re = /(?:\x1b\[|\x9b)(\??)([0-9;]*)c/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		const params = m[2] ?? "";
		const attributes: number[] = [];
		for (const part of params.split(";")) {
			if (part === "") continue;
			const n = Number(part);
			if (Number.isFinite(n) && n >= 0) attributes.push(n);
		}
		if (attributes.length === 0) continue; // an echoed query, not a reply
		return { sixel: attributes.includes(4), attributes };
	}
	return none;
}

/**
 * Parse a `CSI 16 t` reply (character cell size in pixels).
 *
 * The reply order is `CSI <row>;<cell-height>;<cell-width> t`, e.g.
 * `ESC[6;20;10t` → { heightPx: 20, widthPx: 10 }. Garbage, a missing reply and
 * zero dimensions all return null.
 */
export function parseCellSize(reply: string | undefined | null): { widthPx: number; heightPx: number } | null {
	if (!reply) return null;
	const s = String(reply);
	const m = /\x1b\[(\d+);(\d+);(\d+)t/.exec(s);
	if (!m) return null;
	const heightPx = Number(m[2]);
	const widthPx = Number(m[3]);
	if (!Number.isFinite(widthPx) || !Number.isFinite(heightPx)) return null;
	if (widthPx <= 0 || heightPx <= 0) return null;
	return { widthPx, heightPx };
}

/**
 * Parse a kitty graphics-protocol reply, an APC string:
 * `ESC _ G <control>;<message> ESC \` — the message starts with "OK" when the
 * terminal accepted the command; an error message starts with something else
 * (e.g. "ENOENT:…").
 */
export function parseKittyReply(reply: string | undefined | null): { ok: boolean } {
	if (!reply) return { ok: false };
	const s = String(reply);
	// Scan EVERY APC sequence, not just the first: a capture normally also
	// holds our own echoed query (ESC _ G a=q,i=1; ESC \) ahead of the answer,
	// and inspecting only the first one turned a perfectly good reply into
	// { ok: false }. Queries (a=q) are skipped; any "OK…" message wins.
	const re = /\x1b_G([^\x1b]*)\x1b\\/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s)) !== null) {
		const body = m[1] ?? "";
		const semi = body.indexOf(";");
		if (semi < 0) continue;
		if (/(?:^|,)a=q(?:,|$)/.test(body.slice(0, semi))) continue; // echoed query
		if (body.slice(semi + 1).startsWith("OK")) return { ok: true };
	}
	return { ok: false };
}

/** TERM values that ship sixel support in the base install. */
const SIXEL_TERMS = new Set(["xterm-256color", "xterm", "mlterm", "foot", "contour", "wezterm", "konsole", "st"]);

/** TERM_PROGRAM values that implement the kitty graphics protocol. */
const KITTY_PROGRAMS = new Set(["ghostty", "kitty"]);

/** The spellings Windows Terminal uses for TERM_PROGRAM (the Store build sets
 *  the underscore form). Compared lowercased. */
const WINDOWS_TERMINAL_PROGRAMS = new Set(["windows terminal", "windows_terminal", "windowsterminal"]);

/**
 * Terminals KNOWN to have no sixel support. Without a DA1 reply the TERM
 * fallback below would hand sixel to every one of these — alacritty, Apple's
 * Terminal.app, the VS Code terminal and mintty all export
 * TERM=xterm-256color — so they must veto it explicitly.
 */
const NO_SIXEL_PROGRAMS = new Set(["alacritty", "apple_terminal", "vscode", "mintty"]);

/**
 * Trim + lowercase — the ONE normalisation used for TERM, TERM_PROGRAM and
 * LC_TERMINAL. Previously TERM_PROGRAM was lowercased in one branch and
 * exact-matched against "Windows Terminal" / "iTerm.app" in two others, so
 * TERM_PROGRAM=Ghostty worked while TERM_PROGRAM="  Windows Terminal  " and
 * TERM_PROGRAM=WINDOWS TERMINAL did not.
 */
function normEnv(value: string | undefined): string {
	return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** True when the environment names a terminal we know lacks sixel. */
function sixelDenied(termProgram: string, term: string): boolean {
	if (NO_SIXEL_PROGRAMS.has(termProgram)) return true;
	for (const name of NO_SIXEL_PROGRAMS) if (term.includes(name)) return true;
	return false;
}

/**
 * Decide which graphics protocol to use, from the already-collected probe
 * replies and the environment map. PURE — the caller does the probing.
 *
 * Order of precedence (first match wins):
 *   a. INCEPTION_GRAPHICS=off → 'none'; =force → never 'none' (falls back to sixel)
 *   b. kitty  (KITTY_WINDOW_ID, TERM=xterm-kitty, TERM_PROGRAM=ghostty|kitty,
 *              or a positive kitty query reply)
 *   c. sixel  (DA1 attribute 4; or a Windows-Terminal-shaped env)
 *   d. iterm2 (TERM_PROGRAM=iTerm.app, or LC_TERMINAL=iTerm2) — BEFORE the
 *              TERM fallback below, because iTerm2 exports TERM=xterm-256color
 *   e. sixel  when there was NO DA1 reply at all, on a sixel-capable TERM and
 *              only if the environment does not deny sixel (alacritty,
 *              Apple_Terminal, vscode, mintty)
 *   f. 'none'
 *
 * Every env value compared here goes through `normEnv()` (trim + lowercase).
 *
 * KNOWN GOTCHA (measured — do NOT "simplify" this away):
 * in a non-TTY / conhost-attached shell the DA1 reply comes from the in-box
 * conhost.exe, which does NOT advertise attribute 4 even when the surrounding
 * Windows Terminal *does* support sixel. So the absence of attribute 4 may only
 * be used as a NEGATIVE verdict (→ 'none') when we have no Windows-Terminal
 * environment hint: if WT_SESSION / TERM_PROGRAM=Windows Terminal says we are
 * in Windows Terminal, sixel wins regardless of what the DA1 said. Conversely,
 * when there is no DA1 reply at all, a sixel-capable TERM is enough.
 *
 * `cell` is filled in only when the `CSI 16t` reply parsed — callers should
 * fall back to `DEFAULT_CELL` when it is null.
 */
export function detectGraphics(
	env: Record<string, string | undefined>,
	da1: string,
	cell: string,
	kitty: string,
): GraphicsCapability {
	const mode = graphicsEnabled(env);
	const cellPx = parseCellSize(cell);
	const term = normEnv(env.TERM);
	const termProgram = normEnv(env.TERM_PROGRAM);
	const lcTerminal = normEnv(env.LC_TERMINAL);
	const da1Info = parseDa1(da1);

	if (mode === "off") {
		return { protocol: "none", cell: cellPx, reason: `${GRAPHICS_ENV}=${env[GRAPHICS_ENV]} (user disabled)` };
	}

	// b. kitty graphics protocol.
	const kittyHint =
		(env.KITTY_WINDOW_ID ?? "") !== ""
			? "KITTY_WINDOW_ID set"
			: term === "xterm-kitty"
				? "TERM=xterm-kitty"
				: KITTY_PROGRAMS.has(termProgram)
					? `TERM_PROGRAM=${env.TERM_PROGRAM}`
					: parseKittyReply(kitty).ok
						? "kitty query replied OK"
						: "";
	if (kittyHint !== "") return { protocol: "kitty", cell: cellPx, reason: kittyHint };

	// c. sixel.
	if (da1Info.sixel) return { protocol: "sixel", cell: cellPx, reason: "DA1 attribute 4 (sixel)" };
	const wtEnv =
		(env.WT_SESSION ?? "") !== ""
			? "WT_SESSION set"
			: WINDOWS_TERMINAL_PROGRAMS.has(termProgram)
				? `TERM_PROGRAM=${env.TERM_PROGRAM}`
				: "";
	if (wtEnv !== "") {
		// GOTCHA: skip the "DA1 lacked attribute 4" veto — a conhost-attached
		// shell answers DA1 without attribute 4. Windows Terminal has sixel on
		// unconditionally since v1.22, so the env hint outranks the reply.
		return { protocol: "sixel", cell: cellPx, reason: `${wtEnv} implies sixel (conhost DA1 lacks attribute 4)` };
	}

	// d. iTerm2 inline images (OSC 1337). macOS-only platform.
	// Deliberately evaluated BEFORE the "no DA1 reply, TERM looks sixelly"
	// fallback below: iTerm2 exports TERM=xterm-256color, so that fallback used
	// to swallow it whenever the DA1 probe came back empty.
	if (termProgram === "iterm.app" || lcTerminal === "iterm2") {
		return {
			protocol: "iterm2",
			cell: cellPx,
			reason: termProgram === "iterm.app" ? "TERM_PROGRAM=iTerm.app" : "LC_TERMINAL=iTerm2",
		};
	}

	if (da1Info.attributes.length === 0 && SIXEL_TERMS.has(term) && !sixelDenied(termProgram, term)) {
		// No DA1 reply at all (non-TTY probe): trust the TERM hint — unless the
		// environment names a terminal that has no sixel at all (deny-list).
		return { protocol: "sixel", cell: cellPx, reason: `no DA1 reply, TERM=${term} implies sixel` };
	}

	// e. nothing detected — unless the user forced graphics on.
	if (mode === "force") {
		return {
			protocol: "sixel",
			cell: cellPx ?? { ...DEFAULT_CELL },
			reason: `${GRAPHICS_ENV} forces graphics on and nothing was detected; assuming sixel`,
		};
	}
	return {
		protocol: "none",
		cell: cellPx,
		reason: sixelDenied(termProgram, term)
			? `${termProgram || term} has no sixel support`
			: da1Info.attributes.length > 0
				? "DA1 reply without attribute 4 and no known sixel terminal"
				: "no graphics capability detected",
	};
}

// ---------------------------------------------------------------------------
// 2. Image type + encoders
// ---------------------------------------------------------------------------

/**
 * An indexed raster image: a palette of up to 256 `[r,g,b]` triples (0..255)
 * plus one palette index per pixel, row-major, `pixels.length === width*height`.
 */
export interface RasterImage {
	width: number;
	height: number;
	/** palette, each [r,g,b] 0..255 */
	palette: Array<[number, number, number]>;
	/** one palette index per pixel, row-major, length = width*height */
	pixels: Uint8Array | number[];
}

/** Clamp to 0..255 and round. */
function clamp255(v: number): number {
	const n = Number(v);
	if (!Number.isFinite(n)) return 0;
	return n < 0 ? 0 : n > 255 ? 255 : Math.round(n);
}

/**
 * Palette index for pixel `i`, clamped into the ENCODER's range.
 *
 * The clamp is MAX_COLORS - 1, not palette.length - 1: every encoder defines at
 * most 256 colours, so with a >256-entry palette an index of e.g. 299 produced
 * three different wrong answers — a sixel `#299` that was never
 * defined, a Uint8Array index that wrapped to 43, and a PNG byte masked with
 * `& 0xff` to 43. Clamping to 255 keeps all three sinks agreed.
 */
function pixelAt(img: RasterImage, i: number): number {
	const ci = Math.floor(Number(img.pixels[i] ?? 0));
	const max = MAX_COLORS - 1;
	if (!Number.isFinite(ci) || ci < 0) return 0;
	return ci > max ? max : ci;
}

/**
 * Normalise one image dimension: floor, and treat anything non-finite or
 * non-positive as 0. `Number.isFinite` is load-bearing — `Infinity` is
 * TRUTHY, so the old `Math.floor(Number(v)) || 0` let Infinity straight
 * through into the sixel raster attributes and into typed-array allocations.
 */
function dim(v: number): number {
	const n = Math.floor(Number(v));
	if (!Number.isFinite(n) || n <= 0 || n > MAX_DIMENSION) return 0;
	return n;
}

/**
 * Normalise a width/height pair. ANY unusable input — a zero side, a negative
 * side, a non-finite side, a side above MAX_DIMENSION, or a total pixel count
 * above MAX_PIXELS — degrades the WHOLE image to 0x0. Never a throw, never a
 * clamp, never a partially-valid image: `createCanvas(1e5, 1e5)` used to raise
 * a RangeError out of the typed-array constructor, and `toRaster({width: 3e9})`
 * used to truncate 3e9 through `| 0` into a silently empty raster.
 */
function dims(width: number, height: number): { width: number; height: number } {
	const w = dim(width);
	const h = dim(height);
	if (w <= 0 || h <= 0 || w * h > MAX_PIXELS) return { width: 0, height: 0 };
	return { width: w, height: h };
}

/** The RGB triple a palette index resolves to (black when out of range). */
function rgbAt(img: RasterImage, ci: number): [number, number, number] {
	const c = img.palette[ci];
	if (!c) return [0, 0, 0];
	return [clamp255(c[0]), clamp255(c[1]), clamp255(c[2])];
}

/**
 * Run-length compress a sixel band string with `!Pn<char>`.
 * A repeat is emitted only when `Pn >= 4` (`!3A` is 4 bytes, the same as
 * `AAA`, so it buys nothing).
 */
function sixelRle(s: string): string {
	let out = "";
	let i = 0;
	while (i < s.length) {
		const ch = s[i]!;
		let n = 1;
		while (i + n < s.length && s[i + n] === ch) n++;
		if (n >= 4) out += `!${n}${ch}`;
		else for (let k = 0; k < n; k++) out += ch;
		i += n;
	}
	return out;
}

/**
 * Encode a `RasterImage` as a sixel DCS stream:
 *
 *   ESC P 0;1;0 q
 *   "1;1;<w>;<h>                     raster attributes (square pixels, true size)
 *   #i;2;r;g;b                       one per palette entry, 0..100 percent
 *   #i<sixel data> [$ #i<data> …] - #i<data> …
 *   ESC \                            ST
 *
 * Rules implemented (DEC VT340 ch.14 + Windows Terminal's SixelParser):
 *   - data chars are 0x3F..0x7E, `value = code - 0x3F`; one char = one column
 *     of 6 vertical pixels; the LSB is the TOP pixel of the band;
 *   - `$` returns to x=0 inside the same band, `-` moves to the next band;
 *   - `#Pc` precedes each run whose colour changes;
 *   - NEVER a trailing `-` after the last band (a defect in the scratch
 *     prototype: it leaves the terminal's sixel cursor 6 px below the image);
 *   - the last used column of each band's run is trimmed; zeros *between*
 *     painted columns of a band are kept (the raster attributes declare the
 *     true size, so no trailing padding is needed);
 *   - an image with no pixels still yields a valid, minimal sequence
 *     (envelope + raster attributes + palette + ST, no band data).
 *
 * `P2 = 1` = unset bits keep the current background, which is what we want:
 * we never paint pixels we do not own.
 *
 * The protocol carries colour as integer 0..100 percent, so a 0..255 channel is
 * quantised on the way out: `Math.round(v * 100 / 255)` (255→100, 0→0, 128→50).
 */
export function encodeSixel(img: RasterImage): string {
	const { width, height } = dims(img.width, img.height);
	const colorCount = Math.min(Math.max(img.palette.length, 0), MAX_COLORS);

	const out: string[] = [];
	// DCS introducer — DO NOT touch the middle parameter (P2 must stay 1).
	// P2 selects the background behaviour for pixel positions specified as 0:
	// 1 = they keep the terminal's current colour, 0 or 2 (the DEC default) =
	// they are painted with the background colour instead. Replaying this
	// module's own output with P2=0 mismatches 5 of 36 pixels on a 6x6 3-colour
	// image, because one colour's run would blank the gaps another colour needs.
	out.push(`${ESC}P0;1;0q`);
	out.push(`"1;1;${width};${height}`);

	for (let i = 0; i < colorCount; i++) {
		const [r, g, b] = rgbAt(img, i);
		const pr = Math.round((r * 100) / 255);
		const pg = Math.round((g * 100) / 255);
		const pb = Math.round((b * 100) / 255);
		out.push(`#${i};2;${pr};${pg};${pb}`);
	}

	const pixels = img.pixels;
	if (width > 0 && height > 0 && colorCount > 0 && pixels.length >= width * height) {
		const bands = Math.ceil(height / 6);
		// One pass per band. `masks[ci * width + x]` accumulates the 6-bit column
		// mask for colour `ci`; colours are then emitted in ASCENDING index order
		// (the order the pinned byte vectors in test/graphics.test.ts expect), and
		// each band's most recent column per colour is tracked so the emitted row
		// still stops at the last painted column. Exactly the bytes the old
		// per-colour full-band rescan produced, with one pass over the pixels.
		const masks = new Uint8Array(MAX_COLORS * width);
		const seen = new Uint8Array(MAX_COLORS);
		const lastCol = new Int32Array(MAX_COLORS);
		for (let band = 0; band < bands; band++) {
			const y0 = band * 6;
			for (let dy = 0; dy < 6; dy++) {
				const y = y0 + dy;
				if (y >= height) break;
				const base = y * width;
				const bit = 1 << dy; // LSB = TOP pixel of the band
				for (let x = 0; x < width; x++) {
					const ci = pixelAt(img, base + x);
					const at = ci * width + x;
					masks[at] = masks[at]! | bit;
					seen[ci] = 1;
					if (x > lastCol[ci]!) lastCol[ci] = x;
				}
			}
			const runs: string[] = [];
			for (let ci = 0; ci < MAX_COLORS; ci++) {
				if (seen[ci] === 0) continue;
				const off = ci * width;
				const lastPainted = lastCol[ci]!;
				let chars = "";
				for (let x = 0; x <= lastPainted; x++) {
					const v = masks[off + x]!;
					chars += String.fromCharCode(0x3f + v);
					masks[off + x] = 0; // reset for the next band
				}
				runs.push(`#${ci}${sixelRle(chars)}`);
				seen[ci] = 0;
				lastCol[ci] = 0;
			}
			if (runs.length > 0) out.push(runs.join("$"));
			// '-' separates bands; the LAST band must never be followed by one.
			if (band < bands - 1) out.push("-");
		}
	}

	out.push(ST);
	return out.join("");
}

/** Standard base64 of raw bytes. */
function toBase64(bytes: Uint8Array | number[]): string {
	return Buffer.from(bytes as Uint8Array).toString("base64");
}

/**
 * Encode a `RasterImage` for the kitty graphics protocol.
 *
 *   ESC _ G a=T,f=24,s=<w>,v=<h>,m=<0|1>[;<base64 chunk>] ESC \
 *
 * - `a=T` transmit and display; `f=24` = 24-bit raw RGB payload, for which the
 *   spec REQUIRES `s` and `v`; the payload is the palette-resolved RGB triples.
 * - Chunks are at most 4096 base64 bytes (a multiple of 4); every chunk but the
 *   last carries `m=1`, the last carries `m=0`. Only the first chunk carries
 *   the other control keys, as the spec requires.
 * - Deliberately minimal key set: `a`, `f`, `s`, `v`, `m`. No `i=` (an image id
 *   would make the terminal answer us), no `q=`, no `C=1` — the caller owns the
 *   cursor.
 */
export function encodeKitty(img: RasterImage, opts?: { chunkSize?: number }): string {
	const { width, height } = dims(img.width, img.height);
	const count = width * height;
	const limit = Math.min(count, img.pixels.length);

	const raw = new Uint8Array(Math.max(0, count) * 3);
	for (let i = 0; i < limit; i++) {
		const [r, g, b] = rgbAt(img, pixelAt(img, i));
		raw[i * 3] = r;
		raw[i * 3 + 1] = g;
		raw[i * 3 + 2] = b;
	}
	const payload = toBase64(raw);

	// Chunk size must be a positive multiple of 4 and never above 4096.
	let chunk = Math.floor(Number(opts?.chunkSize ?? KITTY_CHUNK));
	if (!Number.isFinite(chunk) || chunk <= 0) chunk = KITTY_CHUNK;
	chunk = Math.min(KITTY_CHUNK, Math.max(4, chunk - (chunk % 4)));

	const parts: string[] = [];
	const firstKeys = `a=T,f=24,s=${width},v=${height}`;
	for (let off = 0; off < payload.length; off += chunk) {
		const last = off + chunk >= payload.length;
		const slice = payload.slice(off, off + chunk);
		const keys = off === 0 ? `${firstKeys},m=${last ? 0 : 1}` : `m=${last ? 0 : 1}`;
		parts.push(`${ESC}_G${keys};${slice}${ST}`);
	}
	if (parts.length === 0) parts.push(`${ESC}_G${firstKeys},m=0;${ST}`); // empty payload: keys, no data
	return parts.join("");
}

/**
 * Encode a `RasterImage` as an iTerm2 inline image:
 *
 *   ESC ] 1337 ; File=inline=1;width=<w>px;height=<h>px;preserveAspectRatio=0:<b64 png> BEL
 *
 * The payload is a real PNG (8-bit indexed, 256-entry RGB palette, single IDAT,
 * stored-deflate, one filter byte 0 per scanline, CRC32 per chunk). Stored
 * deflate keeps this module dependency-free — no `node:zlib` import — while
 * still being a byte-exact valid zlib stream.
 *
 * BEL terminates: iTerm2 accepts BEL or ST, and BEL is the documented `imgcat`
 * form used in the wild.
 */
export function encodeIterm2(img: RasterImage): string {
	const { width, height } = dims(img.width, img.height);
	// A PNG cannot express a zero dimension: W3C PNG 3rd ed. — width/height
	// "Zero is an invalid value", and the old code happily wrote IHDR 0x0.
	// With nothing to show, emit nothing at all (sixel and kitty stay benign
	// and still emit their minimal envelope for a 0x0 image).
	if (width === 0 || height === 0) return "";
	const png = encodePng(img, width, height);
	return (
		`${ESC}]1337;File=inline=1;width=${width}px;height=${height}px;` +
		`preserveAspectRatio=0:${toBase64(png)}${BEL}`
	);
}

/** Dispatch to the encoder for the given protocol ('' for 'none'). */
export function encodeImage(img: RasterImage, protocol: GraphicsProtocol): string {
	switch (protocol) {
		case "sixel":
			return encodeSixel(img);
		case "kitty":
			return encodeKitty(img);
		case "iterm2":
			return encodeIterm2(img);
		default:
			return "";
	}
}

// ---------------------------------------------------------------------------
// PNG (for the iTerm2 encoder)
// ---------------------------------------------------------------------------

const CRC_TABLE: Uint32Array = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

/** CRC32 over a list of byte slices (PNG chunks: type + data). */
function crc32(parts: Uint8Array[]): number {
	let c = 0xffffffff;
	for (const p of parts) {
		for (let i = 0; i < p.length; i++) c = (CRC_TABLE[(c ^ p[i]!) & 0xff]! ^ (c >>> 8)) >>> 0;
	}
	return (c ^ 0xffffffff) >>> 0;
}

/** Adler32 — the zlib (RFC 1950) trailer of a stored-deflate stream. */
function adler32(bytes: Uint8Array): number {
	let a = 1;
	let b = 0;
	for (let i = 0; i < bytes.length; i++) {
		a = (a + bytes[i]!) % 65521;
		b = (b + a) % 65521;
	}
	return ((b << 16) | a) >>> 0;
}

/** Big-endian uint32. */
function u32be(v: number): Buffer {
	const b = Buffer.alloc(4);
	b.writeUInt32BE(v >>> 0, 0);
	return b;
}

/** One PNG chunk: length, type, data, CRC32(type + data). */
function pngChunk(type: string, data: Uint8Array): Buffer {
	const typeBytes = Buffer.from(type, "latin1");
	return Buffer.concat([u32be(data.length), typeBytes, Buffer.from(data), u32be(crc32([typeBytes, data]))]);
}

/**
 * A zlib stream whose deflate payload is stored (uncompressed) blocks:
 * 0x78 0x01 header, blocks of ≤65535 bytes with BFINAL/BTYPE in the header
 * byte, then the Adler32 of the uncompressed data.
 */
function zlibStored(data: Uint8Array): Buffer {
	const out: Buffer[] = [Buffer.from([0x78, 0x01])];
	if (data.length === 0) {
		out.push(Buffer.from([0x01, 0x00, 0x00, 0xff, 0xff]));
	} else {
		for (let off = 0; off < data.length; off += 0xffff) {
			const len = Math.min(0xffff, data.length - off);
			const final = off + len >= data.length ? 1 : 0;
			const head = Buffer.alloc(5);
			head[0] = final; // BFINAL | BTYPE=00 (stored)
			head.writeUInt16LE(len, 1);
			head.writeUInt16LE(~len & 0xffff, 3);
			out.push(head, Buffer.from(data.subarray(off, off + len)));
		}
	}
	out.push(u32be(adler32(data)));
	return Buffer.concat(out);
}

/**
 * A minimal 8-bit indexed PNG (colour type 3, bit depth 8, 256-entry RGB
 * palette). Filter byte 0 on every scanline. The palette is the image's own
 * palette padded to 256 entries with black, so the pixel indices map 1:1 with
 * no re-quantisation.
 */
function encodePng(img: RasterImage, width: number, height: number): Buffer {
	const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width >>> 0, 0);
	ihdr.writeUInt32BE(height >>> 0, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 3; // colour type: indexed
	ihdr[10] = 0; // compression: deflate
	ihdr[11] = 0; // filter method 0
	ihdr[12] = 0; // no interlace

	const plte = Buffer.alloc(256 * 3);
	for (let i = 0; i < Math.min(img.palette.length, MAX_COLORS); i++) {
		const [r, g, b] = rgbAt(img, i);
		plte[i * 3] = r;
		plte[i * 3 + 1] = g;
		plte[i * 3 + 2] = b;
	}

	// Raw scanlines: filter byte 0 (None) then one index byte per pixel.
	const raw = Buffer.alloc(height * (width + 1));
	for (let y = 0; y < height; y++) {
		const dst = y * (width + 1);
		raw[dst] = 0;
		const src = y * width;
		for (let x = 0; x < width; x++) raw[dst + 1 + x] = pixelAt(img, src + x) & 0xff;
	}

	return Buffer.concat([
		sig,
		pngChunk("IHDR", ihdr),
		pngChunk("PLTE", plte),
		pngChunk("IDAT", zlibStored(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]);
}

// ---------------------------------------------------------------------------
// 3. Rasterizer
// ---------------------------------------------------------------------------

/**
 * A tiny ARGB canvas: `pixels` holds one `0xAARRGGBB` value per pixel,
 * row-major; alpha 0 means "unset" (transparent). Each drawing function is a
 * pure function of its arguments — the only thing it mutates is the canvas you
 * hand it. No floating-point state survives a call, so results are fully
 * deterministic.
 */
export interface Canvas {
	width: number;
	height: number;
	pixels: Uint32Array; /* 0xAARRGGBB */
}

/** Allocate an empty (fully transparent) canvas. */
export function createCanvas(width: number, height: number): Canvas {
	const { width: w, height: h } = dims(width, height);
	return { width: w, height: h, pixels: new Uint32Array(w * h) };
}

/**
 * Pack a colour: alpha 0..1 and rgb 0..255 → 0xAARRGGBB.
 *
 * TOTAL: the alpha goes through the same `clamp255` as the RGB channels, so a
 * NaN or non-finite alpha degrades to 0 instead of leaking NaN into the word.
 * `rgba(255,255,255,NaN)` is therefore fully transparent — and because every
 * primitive treats an alpha-0 colour as a no-op, it can never erase a pixel.
 */
export function rgba(r: number, g: number, b: number, a = 1): number {
	const aa = clamp255(Number(a) * 255);
	return ((aa << 24) | (clamp255(r) << 16) | (clamp255(g) << 8) | clamp255(b)) >>> 0;
}

/**
 * Replace a pixel (no blending). Out-of-bounds writes are ignored, and a colour
 * with alpha 0 is a NO-OP — the one alpha-0 semantic shared with `plotBlend`
 * and `fillRect` (it used to write the transparent colour verbatim, i.e. it
 * erased, while plotBlend ignored the very same colour).
 *
 * Coordinates go through `roundHalf`, not `Math.round`: `Math.round(-0.4)`
 * is -0, which passed every `< 0` / `>= width` guard and wrote pixel 0.
 */
export function setPixel(canvas: Canvas, x: number, y: number, color: number): void {
	const xi = roundHalf(Number(x));
	const yi = roundHalf(Number(y));
	if (!Number.isFinite(xi) || !Number.isFinite(yi)) return;
	// `roundHalf(-0.4)` is -0, and -0 < 0 is FALSE (and -0 >= width too), so the
	// plain guard below let a negative coordinate in (-0.5, 0) write pixel 0.
	// Test the SIGN BIT explicitly. (roundHalf only turns -0.5 into -1.)
	if (Object.is(xi, -0) || Object.is(yi, -0)) return;
	if (xi < 0 || yi < 0 || xi >= canvas.width || yi >= canvas.height) return;
	if (((color >>> 24) & 0xff) === 0) return;
	canvas.pixels[yi * canvas.width + xi] = color >>> 0;
}

/**
 * Alpha-blend `color` (its own alpha scaled by `coverage` 0..1) over the pixel
 * at (x,y). Straight source-over; no gamma correction, deterministic.
 */
export function plotBlend(canvas: Canvas, x: number, y: number, color: number, coverage = 1): void {
	const xi = roundHalf(Number(x));
	const yi = roundHalf(Number(y));
	if (!Number.isFinite(xi) || !Number.isFinite(yi)) return;
	if (Object.is(xi, -0) || Object.is(yi, -0)) return; // see setPixel: -0 < 0 is false
	if (xi < 0 || yi < 0 || xi >= canvas.width || yi >= canvas.height) return;
	const cov = Math.max(0, Math.min(1, coverage));
	// `!(cov > 0)` — NOT `cov <= 0`: NaN coverage makes `<= 0` FALSE, so the
	// old guard fell through and the NaN ran into the alpha maths, producing
	// Math.round(NaN) & 0xff === 0 and annihilating the destination to
	// 0x00000000. Same idiom as the `if (cov > 0)` guards in drawDisc/drawCircle.
	if (!(cov > 0)) return;
	const srcA = ((color >>> 24) & 0xff) / 255;
	const a = srcA * cov;
	if (!(a > 0)) return;
	const sr = (color >>> 16) & 0xff;
	const sg = (color >>> 8) & 0xff;
	const sb = color & 0xff;
	const idx = yi * canvas.width + xi;
	const dst = canvas.pixels[idx]!;
	const dstA = ((dst >>> 24) & 0xff) / 255;
	if (dstA <= 0) {
		// Nothing underneath: the result is the source at the scaled alpha.
		canvas.pixels[idx] = (((Math.round(a * 255) & 0xff) << 24) | (sr << 16) | (sg << 8) | sb) >>> 0;
		return;
	}
	const dr = (dst >>> 16) & 0xff;
	const dg = (dst >>> 8) & 0xff;
	const db = dst & 0xff;
	// outA is always > 0 here: a > 0 (guard above) and dstA > 0 (branch above),
	// so a + dstA*(1-a) >= a > 0. The old `if (outA <= 0)` branch was unreachable
	// (brute force over 9.2M (srcA, dstA, cov) triples: 0 hits) and has gone;
	// the `& 0xff` on the alpha below is likewise insurance only.
	const outA = a + dstA * (1 - a);
	const r = Math.round((sr * a + dr * dstA * (1 - a)) / outA);
	const g = Math.round((sg * a + dg * dstA * (1 - a)) / outA);
	const b = Math.round((sb * a + db * dstA * (1 - a)) / outA);
	canvas.pixels[idx] =
		(((Math.round(outA * 255) & 0xff) << 24) | (clamp255(r) << 16) | (clamp255(g) << 8) | clamp255(b)) >>> 0;
}

/** Round half away from zero (Math.round rounds -0.5 towards +∞). */
function roundHalf(v: number): number {
	return v < 0 ? -Math.round(-v) : Math.round(v);
}

function fpart(v: number): number {
	return v - Math.floor(v);
}

function rfpart(v: number): number {
	return 1 - fpart(v);
}

/**
 * Clip a segment to an axis-aligned box (Liang–Barsky), returning the surviving
 * endpoints — null when the segment misses the box entirely. Clipping keeps the
 * original slope, which a naive "clamp the endpoints into the box" would not.
 */
function clipSegment(
	x0: number,
	y0: number,
	x1: number,
	y1: number,
	minX: number,
	minY: number,
	maxX: number,
	maxY: number,
): [number, number, number, number] | null {
	const dx = x1 - x0;
	const dy = y1 - y0;
	let t0 = 0;
	let t1 = 1;
	const p = [-dx, dx, -dy, dy];
	const q = [x0 - minX, maxX - x0, y0 - minY, maxY - y0];
	for (let i = 0; i < 4; i++) {
		const pi = p[i]!;
		const qi = q[i]!;
		if (pi === 0) {
			if (qi < 0) return null; // parallel to this edge, and outside it
			continue;
		}
		const r = qi / pi;
		if (pi < 0) {
			if (r > t1) return null;
			if (r > t0) t0 = r;
		} else {
			if (r < t0) return null;
			if (r < t1) t1 = r;
		}
	}
	if (t0 > t1) return null;
	return [x0 + t0 * dx, y0 + t0 * dy, x0 + t1 * dx, y0 + t1 * dy];
}

/**
 * Coverage multiplier for an endpoint column. Wu's textbook `rfpart(x + 0.5)`
 * is 0.5 for an integer endpoint, which is why every line here was drawn with
 * half-intensity ends and no `drawRect` corner could ever reach 255: both lines
 * that meet at a corner wrote it at coverage 0.5 → 1 - 0.5*0.5 = 0.75 → 192.
 * A line that stops exactly ON a pixel centre covers that pixel fully, so say so.
 */
function endGap(x: number, first: boolean): number {
	if (fpart(x) === 0) return 1;
	return first ? rfpart(x + 0.5) : fpart(x + 0.5);
}

/**
 * Xiaolin Wu anti-aliased line: every pixel the line passes near is blended by
 * the fraction of coverage it gets, so a stroke at ANY angle is continuous
 * (no staircase gaps) and smooth. Coordinates are rounded to integers first,
 * so the result is integer-safe.
 *
 * The segment is clipped to the canvas before the sweep runs (see below), and
 * a zero-length line is a single fully opaque pixel.
 */
export function drawLine(canvas: Canvas, x0: number, y0: number, x1: number, y1: number, color: number): void {
	let ax = roundHalf(Number(x0));
	let ay = roundHalf(Number(y0));
	let bx = roundHalf(Number(x1));
	let by = roundHalf(Number(y1));
	if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(bx) || !Number.isFinite(by)) return;

	// BOUNDING-BOX CLAMP. The per-column loop at the end walks from the first
	// to the last column unconditionally, so one bad coordinate hangs the render
	// tick: drawLine(0,0,1e8,0) on a 20x20 canvas wrote ZERO pixels and burned
	// 326 ms, and 1e12 would take ~5.5 hours. fillRect/drawDisc already clamp
	// the same way; the box gets one pixel of slack for the anti-aliased edge.
	const clipped = clipSegment(ax, ay, bx, by, -1, -1, canvas.width + 1, canvas.height + 1);
	if (!clipped) return;
	ax = clipped[0];
	ay = clipped[1];
	bx = clipped[2];
	by = clipped[3];

	// Zero-length line → ONE fully opaque pixel. It used to blend the same pixel
	// twice at coverage 0.5, so a dot drawn with drawLine peaked at α=192.
	if (Math.abs(bx - ax) < 1e-9 && Math.abs(by - ay) < 1e-9) {
		plotBlend(canvas, roundHalf(ax), roundHalf(ay), color, 1);
		return;
	}

	const steep = Math.abs(by - ay) > Math.abs(bx - ax);
	if (steep) {
		// Work in the shallow case, then un-swap when plotting.
		let t = ax;
		ax = ay;
		ay = t;
		t = bx;
		bx = by;
		by = t;
	}
	if (ax > bx) {
		let t = ax;
		ax = bx;
		bx = t;
		t = ay;
		ay = by;
		by = t;
	}

	const dx = bx - ax;
	const dy = by - ay;
	const gradient = dx === 0 ? 1 : dy / dx;

	// First endpoint.
	let xEnd = Math.round(ax);
	let yEnd = ay + gradient * (xEnd - ax);
	const xGap1 = endGap(ax, true);
	const yPixel1 = Math.floor(yEnd);
	if (steep) {
		plotBlend(canvas, yPixel1, xEnd, color, rfpart(yEnd) * xGap1);
		plotBlend(canvas, yPixel1 + 1, xEnd, color, fpart(yEnd) * xGap1);
	} else {
		plotBlend(canvas, xEnd, yPixel1, color, rfpart(yEnd) * xGap1);
		plotBlend(canvas, xEnd, yPixel1 + 1, color, fpart(yEnd) * xGap1);
	}
	let intery = yEnd + gradient;

	// Second endpoint.
	xEnd = Math.round(bx);
	yEnd = by + gradient * (xEnd - bx);
	const xGap2 = endGap(bx, false);
	const yPixel2 = Math.floor(yEnd);
	if (steep) {
		plotBlend(canvas, yPixel2, xEnd, color, rfpart(yEnd) * xGap2);
		plotBlend(canvas, yPixel2 + 1, xEnd, color, fpart(yEnd) * xGap2);
	} else {
		plotBlend(canvas, xEnd, yPixel2, color, rfpart(yEnd) * xGap2);
		plotBlend(canvas, xEnd, yPixel2 + 1, color, fpart(yEnd) * xGap2);
	}

	// Main loop: one column (or row, when steep) at a time — no gaps possible.
	const first = Math.round(ax);
	const last = Math.round(bx);
	for (let x = first + 1; x < last; x++) {
		const y = Math.floor(intery);
		const frac = rfpart(intery);
		if (steep) {
			plotBlend(canvas, y, x, color, frac);
			plotBlend(canvas, y + 1, x, color, 1 - frac);
		} else {
			plotBlend(canvas, x, y, color, frac);
			plotBlend(canvas, x, y + 1, color, 1 - frac);
		}
		intery += gradient;
	}
}

/** Filled axis-aligned rectangle; the right/bottom edge is exclusive. */
export function fillRect(canvas: Canvas, x: number, y: number, w: number, h: number, color: number): void {
	// Alpha 0 is a no-op in every primitive — setPixel/plotBlend/fillRect must
	// agree (see setPixel). Returns are ignored, so a transparent colour cannot
	// erase what is already on the canvas.
	if (((color >>> 24) & 0xff) === 0) return;
	const x0 = Math.max(0, roundHalf(x));
	const y0 = Math.max(0, roundHalf(y));
	const x1 = Math.min(canvas.width, roundHalf(x + w));
	const y1 = Math.min(canvas.height, roundHalf(y + h));
	for (let yy = y0; yy < y1; yy++) {
		for (let xx = x0; xx < x1; xx++) canvas.pixels[yy * canvas.width + xx] = color >>> 0;
	}
}

/** Rectangle outline drawn with the anti-aliased line primitive. */
export function drawRect(canvas: Canvas, x: number, y: number, w: number, h: number, color: number): void {
	const x1 = roundHalf(x + w) - 1;
	const y1 = roundHalf(y + h) - 1;
	drawLine(canvas, x, y, x1, y, color);
	drawLine(canvas, x, y1, x1, y1, color);
	drawLine(canvas, x, y, x, y1, color);
	drawLine(canvas, x1, y, x1, y1, color);
}

/**
 * Filled circle (disc) with a 1-pixel anti-aliased edge.
 *
 * `Math.abs(r)` is deliberate, not an oversight: a negative radius draws the
 * same disc as its magnitude (measured: drawDisc(12,12,-5) lights the same 97
 * pixels as r=+5), so the guard below can only fire for r === 0 or a
 * non-numeric radius — never for a sign error. `drawCircle` does the same.
 */
export function drawDisc(canvas: Canvas, cx: number, cy: number, r: number, color: number): void {
	const radius = Math.abs(Number(r));
	if (!Number.isFinite(radius) || radius <= 0) return;
	const x0 = Math.max(0, Math.floor(cx - radius) - 1);
	const x1 = Math.min(canvas.width - 1, Math.ceil(cx + radius) + 1);
	const y0 = Math.max(0, Math.floor(cy - radius) - 1);
	const y1 = Math.min(canvas.height - 1, Math.ceil(cy + radius) + 1);
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const d = Math.hypot(x - cx, y - cy);
			const cov = Math.max(0, Math.min(1, radius - d + 0.5));
			if (cov > 0) plotBlend(canvas, x, y, color, cov);
		}
	}
}

/** Circle outline (ring) with a 1-pixel anti-aliased stroke. */
export function drawCircle(canvas: Canvas, cx: number, cy: number, r: number, color: number): void {
	const radius = Math.abs(Number(r));
	if (!Number.isFinite(radius) || radius <= 0) return;
	const x0 = Math.max(0, Math.floor(cx - radius) - 1);
	const x1 = Math.min(canvas.width - 1, Math.ceil(cx + radius) + 1);
	const y0 = Math.max(0, Math.floor(cy - radius) - 1);
	const y1 = Math.min(canvas.height - 1, Math.ceil(cy + radius) + 1);
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const d = Math.abs(Math.hypot(x - cx, y - cy) - radius);
			const cov = Math.max(0, Math.min(1, 1 - d + 0.5));
			if (cov > 0) plotBlend(canvas, x, y, color, cov);
		}
	}
}

// ---------------------------------------------------------------------------
// Canvas → RasterImage
// ---------------------------------------------------------------------------

/**
 * Deterministically reduce a colour to a fixed 6×6×6 colour cube (216) plus a
 * 40-step grey ramp — 256 entries in total — keeping the alpha byte untouched.
 * Only used by `toRaster` when a canvas holds more than 256 distinct colours.
 *
 * LOSSY BY DESIGN — this is a posterising quantiser, and "≤256 colours" is not
 * "lossless". Measured over the whole 2^24 RGB space: worst-case euclid error
 * 43.30 (#19197f → #000066), worst single-channel error 37 (#194b4d → #3e3e3e),
 * mean ≈24. The ≤256 guarantee itself is exact (216 cube + 40 grey, 0 overlap).
 */
export function quantizeColor(color: number): number {
	const c = color >>> 0;
	const alpha = (c >>> 24) & 0xff;
	const r = (c >>> 16) & 0xff;
	const g = (c >>> 8) & 0xff;
	const b = c & 0xff;
	// 6×6×6 cube: channel levels 0, 51, 102, 153, 204, 255.
	const cr = Math.round((r * 5) / 255) * 51;
	const cg = Math.round((g * 5) / 255) * 51;
	const cb = Math.round((b * 5) / 255) * 51;
	// 40-step grey ramp: 8..242 in steps of 6 (8 + 39*6 = 242 — 238 is never
	// emitted), the step nearest the mean channel.
	// The 0..39 CLAMP IS LOAD-BEARING — do not "simplify" it away. Measured:
	// 5456 inputs give a raw index > 39 and 680 give < 0; dropping the clamp
	// produces three extra greys (0x020202, 0xf8f8f8, 0xfefefe) → 259 distinct
	// colours, which breaks the ≤256 guarantee and wakes the defensive branch in
	// toRaster (palette slot >= MAX_COLORS), silently collapsing colours to black.
	const greyIdx = Math.max(0, Math.min(39, Math.round(((r + g + b) / 3 - 8) / 6)));
	const gv = 8 + greyIdx * 6;
	const dCube = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
	const dGrey = (r - gv) ** 2 + (g - gv) ** 2 + (b - gv) ** 2;
	const [qr, qg, qb] = dGrey < dCube ? [gv, gv, gv] : [cr, cg, cb];
	return ((alpha << 24) | (qr << 16) | (qg << 8) | qb) >>> 0;
}

/**
 * Convert a canvas to a `RasterImage` with at most 256 palette entries.
 *
 * - Every pixel is composited over solid black first (so transparent canvas
 *   areas become black, palette entry 0 being the first colour seen).
 * - Palette entries are taken in first-seen (row-major) order, so the result is
 *   deterministic.
 * - If the canvas holds more than 256 distinct colours, each colour is first
 *   collapsed with `quantizeColor()` — a deterministic 6×6×6 colour cube plus a
 *   40-step grey ramp — which guarantees ≤256 entries with no randomness and no
 *   dependence on iteration order.
 */
export function toRaster(canvas: Canvas): RasterImage {
	// `dims` rather than `| 0`: `3e9 | 0` truncates to a NEGATIVE number,
	// so the old code turned {width: 3e9} into a silently empty 0-wide raster
	// while claiming success. Non-finite / absurd sizes now degrade to 0x0.
	const { width, height } = dims(canvas.width, canvas.height);
	const count = width * height;

	// Composite over black → opaque 0x00RRGGBB values.
	const flat = new Uint32Array(count);
	const seen = new Set<number>();
	for (let i = 0; i < count; i++) {
		const c = canvas.pixels[i] ?? 0;
		const a = ((c >>> 24) & 0xff) / 255;
		const r = Math.round(((c >>> 16) & 0xff) * a);
		const g = Math.round(((c >>> 8) & 0xff) * a);
		const b = Math.round((c & 0xff) * a);
		const packed = ((r << 16) | (g << 8) | b) >>> 0;
		flat[i] = packed;
		seen.add(packed);
	}

	if (seen.size > MAX_COLORS) {
		seen.clear();
		for (let i = 0; i < count; i++) {
			flat[i] = quantizeColor(flat[i]!) & 0x00ffffff;
			seen.add(flat[i]!);
		}
	}

	const palette: Array<[number, number, number]> = [];
	const index = new Map<number, number>();
	for (let i = 0; i < count; i++) {
		const c = flat[i]!;
		if (index.has(c)) continue;
		const slot = palette.length;
		if (slot >= MAX_COLORS) continue; // defensive: unreachable after quantisation
		index.set(c, slot);
		palette.push([(c >>> 16) & 0xff, (c >>> 8) & 0xff, c & 0xff]);
	}
	if (palette.length === 0) palette.push([0, 0, 0]);

	const pixels = new Uint8Array(count);
	for (let i = 0; i < count; i++) pixels[i] = index.get(flat[i]!) ?? 0;

	return { width, height, palette, pixels };
}
