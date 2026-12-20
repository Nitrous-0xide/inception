/**
 * Pure, deterministic ANSI frame renderer for the INCEPTION TUI.
 *
 * `renderFrame(state, width, height)` returns exactly `height` lines
 * (`\n`-separated, no trailing newline). Every line has display width exactly
 * `width` (ANSI-aware) and ends with an SGR reset.
 *
 * Layout (wide terminals):
 *   header  : ≽^•⩊•^≼ INCEPTION · session <id> · <title> · slots r/m · queued q · agents n
 *   body    : [ conversation pane (66%) ] │ [ AGENT MAP / ROUND TABLE ]
 *   rule    : ─────
 *   input   : > <input>█ (wraps to up to 4 lines; the tail is always visible)
 *   footer  : key help + "send → TO" (or banner / disconnected state)
 *
 * Conversation pane (left, 66% of the width):
 *   - title row : selected agent + layer + status (+ collapsed / scroll hints)
 *   - transcript: one block per log entry. Every user / assistant / peer message
 *     gets a two-column speaker bar `▌ ` (coloured by speaker) on ALL of its
 *     lines, a timestamp gutter, an icon and an uppercase speaker label, so it is
 *     obvious who is talking. Tool / info / error rows stay bar-less and
 *     subordinate. One blank line separates entries of different speakers.
 *   - `entry.type === "assistant"` bodies and the streaming `pending.content` are
 *     rendered through `markdownLines()` (bold / italic / code / lists / quote).
 *   - `state.collapsed` (Ctrl+T) folds the streaming "thinking" block to a single
 *     `… thinking (N chars)` line and tool_call / tool_result rows to one line each.
 *
 * Right pane: ONE `◆ AGENT MAP` section (the agent family tree with each active
 * link drawn inline as `══●══⇄══` on its sender's row) above the bottom-anchored
 * `◆ ROUND TABLE` section. Rows come from `renderAgentMap()` in ./mapview, which
 * is pure layout; this module colours the role-tagged spans, applies the
 * selected (`▸ `, bg 236) / talking (bg 235) backgrounds and pads every row.
 *
 * Narrow terminals (< 30 cols) stack the map pane above the conversation.
 * The renderer never reads the clock: animation is driven purely by
 * `state.tick`, so the same state renders the same frame.
 */

import type {
	AgentStatus,
	ClientState,
	LogEntry,
	PendingStream,
	WireMessage,
} from "./types";
import {
	ANSI,
	bg,
	charWidth,
	fg,
	formatShortClock,
	oneLine,
	plainWidth,
	stripAnsi,
	strWidth,
	truncateAnsi,
	truncatePlain,
	wrapText,
} from "./format";
import { CAT_FACE_ONE_LINE, CAT_FACE_ONE_LINE_WIDTH, LOGO_PINK } from "./logo";
import { statusGlyph, statusLabel } from "./tree";
import { markdownLines } from "./markdown";
import {
	renderAgentMap,
	renderRoundMap,
	mapRowText,
	type MapRow,
	type MapSpan,
	type RoundMapNode,
} from "./mapview";
import { clampModelPickerSelection, visibleModelItems } from "./modelpick";
import { countPastedImageTokens } from "./paste";

// ---------------------------------------------------------------------------
// Palette, layout constants & small helpers
// ---------------------------------------------------------------------------

const RESET = ANSI.reset;

/** Share of the body width given to the conversation (left) pane. */
const CONVERSATION_SPLIT = 0.66;

/** Hard cap on how many physical lines the wrapped input box may occupy. */
const INPUT_MAX_LINES = 4;

/**
 * Width budgets for collapsed (single-line) tool rows. Folded rows stay compact
 * instead of filling the whole column: a tool_call keeps only a short gist of
 * its argument payload, while a tool_result keeps enough of its first output
 * line to still be recognisable next to the `… (+N more lines)` marker.
 */
const COLLAPSED_ARGS_W = 26;
const COLLAPSED_RESULT_W = 56;

/** Columns taken by the `"> "` prompt (and by continuation-line indent). */
const INPUT_PROMPT_W = 3;

/** Two-column speaker accent bar drawn at the start of every message line. */
const BAR = "▌ ";
const BAR_W = 2;

/** Live-stream cursor block. */
const STREAM_CURSOR = "▍";

/** Input cursor block. */
const INPUT_CURSOR = "█";

/**
 * 256-color palette per agent layer: ONE cool slate ramp, brightest at the root,
 * so layers read as depth instead of as a rainbow. L0 (TO) is the neutral
 * near-white; L1..L5+ step down the same low-saturation blue-grey family.
 */
const LAYER_COLORS: readonly number[] = [255, 111, 110, 109, 103, 60];

function layerColor(layer: number): number {
	if (!Number.isFinite(layer) || layer < 0) return 245;
	return LAYER_COLORS[Math.floor(layer)] ?? 60;
}

// ---------------------------------------------------------------------------
// Tick-driven animation
//
// `renderFrame()` must stay a pure function of (state, width, height): every
// animation below is derived from `state.tick` alone (the TUI bumps it once per
// 100 ms frame — TICK_MS in src/tui.ts), so the same state always renders the
// same bytes.
//
// R4 (calmer main TUI): the conversation, header, footer and brand marks keep
// their text and colours STATIC across ticks. The live streaming cursor no
// longer blinks; the `◆` brand marks, the inbox badge, the newest round-table
// row, the slot/connection indicators and queued/error status colours no longer
// breathe. What still moves is the map's own animation (orbit dots, the link
// packet and its path wave), the header cat-face palette walk and the running
// status spinner — all of which are deliberate "alive" signals (and test-pinned).
// ---------------------------------------------------------------------------

/** The `●` dot travelling along a link on the round-map canvas. */
const DOT_PULSE: readonly number[] = [110, 111, 111, 110];
/** Steady colour of the live streaming cursor (no blink, no tick dependence). */
const STREAM_CURSOR_COLOR = 110;

/**
 * Orbit dots (layer >= 2 agents) FLASH so a still frame reads as "alive work":
 * 3 ticks bright (the node's layer colour, bold) then 3 ticks dim (grey), i.e. a
 * 6-tick period. Each dot is phase-offset by a hash of its agentId so a group of
 * dots does not blink in lockstep. Only the COLOUR changes — the glyph is the
 * canvas's own, so the plain text is untouched.
 */
const ORBIT_BLINK_PERIOD = 6;
/** Ticks of the 6-tick period during which the dot is bright. */
const ORBIT_BLINK_ON = 3;
// These two numbers and the phase rule (`hash(agentId) % 6`) are PHASE-LOCKED
// with src/mapview.ts's `orbitBlinkOn` / `BLINK_PERIOD` / `BLINK_ON_TICKS`,
// which flips the orbit GLYPH bright/dim on the same schedule. Change them only
// together with Map-View, or a dot will show the dim glyph in a bright colour.
/** Colour of an orbit dot in its dim (off) phase: a grey just below the layer ramp. */
const ORBIT_BLINK_OFF_COLOR = 240;

/** Stable 32-bit FNV-1a hash of a string (phase offsets for per-node animations). */
function hashStr(s: string): number {
	let h = 2166136261 >>> 0;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h >>> 0;
}

/** True while an orbit dot with this blink phase is in the bright half of its blink. */
function orbitBlinkOn(tick: number, phase: number): boolean {
	return animPhase(tick, ORBIT_BLINK_PERIOD, phase) < ORBIT_BLINK_ON;
}

/** Integer tick; a missing/NaN tick behaves like 0. */
function tickOf(state: ClientState): number {
	return Number.isFinite(state.tick) ? Math.floor(state.tick) : 0;
}

/** 0-based frame of a `period`-tick animation (safe for negative ticks). */
function animPhase(tick: unknown, period: number, offset = 0): number {
	const p = Math.max(1, Math.floor(period));
	const t = Number.isFinite(tick as number) ? Math.floor(tick as number) : 0;
	const o = Number.isFinite(offset) ? Math.floor(offset) : 0;
	return (((t + o) % p) + p) % p;
}

/** Colour `colors[phase]` for the given tick. */
function cycleColor(tick: unknown, colors: readonly number[], offset = 0): number {
	if (colors.length === 0) return 245;
	return colors[animPhase(tick, colors.length, offset) % colors.length]!;
}

/**
 * Status colour — steady (R4): running muted green, queued amber-grey, error
 * muted red, cancelled / idle grey. The only status animation is the running
 * spinner glyph itself.
 */
function statusColor(status: AgentStatus, _tick?: number): number {
	switch (status) {
		case "running":
			return 108;
		case "queued":
			return 180;
		case "error":
			return 167;
		case "cancelled":
			return 244;
		case "idle":
		default:
			return 245;
	}
}

/** Speaker accent colours (bar + label) per message type. */
const SPEAKER_BAR: Record<"user" | "assistant" | "message_in" | "message_out", string[]> = {
	user: [ANSI.bold, fg(111)],
	assistant: [ANSI.bold, fg(110)],
	message_in: [ANSI.bold, fg(109)],
	message_out: [ANSI.bold, fg(103)],
};

/** Strip user/runtime text of control codes and ANSI escapes so it cannot corrupt the frame. */
function clean(s: unknown): string {
	return stripAnsi(String(s ?? ""))
		.replace(/\r\n?/g, " ")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

/** Same as `clean`, but newlines survive: markdown needs the line structure. */
function cleanMultiline(s: unknown): string {
	return stripAnsi(String(s ?? ""))
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

export function cleanInput(s: unknown): string {
	return clean(s);
}

/** Collapse to a single line of plain text (no ANSI, no control chars). */
function singleLine(s: unknown): string {
	return clean(s).replace(/\s+/g, " ").trim();
}

function prune(text: unknown, maxW: number): string {
	return truncatePlain(clean(text), Math.max(1, maxW));
}

/** HH:MM clock that never emits "NaN:NaN" for invalid/out-of-range timestamps. */
function safeClock(ts: number): string {
	return formatShortClock(Number.isFinite(ts) && Math.abs(ts) < 8.64e15 ? ts : 0);
}

// ---------------------------------------------------------------------------
// ANSI line composition
// ---------------------------------------------------------------------------

interface Seg {
	text: string;
	codes: string[];
}

/**
 * Join styled segments. After every reset, `base` is re-applied so a
 * background colour survives inner colour changes and full-width padding.
 */
function renderSegs(segs: Seg[], base = ""): string {
	let out = base;
	for (const s of segs) {
		if (!s.text) continue;
		out += s.codes.join("") + s.text + RESET + base;
	}
	return out;
}

function paint(text: string, codes: string[], base = ""): string {
	return codes.join("") + text + RESET + base;
}

/**
 * Truncate/pad an ANSI string to exactly `width` display columns and end with
 * a reset. Truncation uses an ellipsis via `truncateAnsi`.
 */
function fitLine(s: string, width: number): string {
	if (width <= 0) return "";
	const w = strWidth(s);
	if (w > width) {
		// `truncateAnsi` is display-width aware, but may leave a spare column when a
		// wide character cannot fit beside the ellipsis; pad that column back.
		const t = truncateAnsi(s, width);
		const tw = strWidth(t);
		return t + (tw < width ? " ".repeat(width - tw) : "") + RESET;
	}
	if (w === width) return s + RESET;
	return s + " ".repeat(width - w) + RESET;
}

/**
 * Place `left` and `right` on one line of width `w`.
 * When both do not fit: keep the whole left (leftFirst) or truncate left to
 * make room for the right. `right` is dropped if even that cannot fit.
 */
function twoSides(left: string, right: string, w: number, leftFirst: boolean): string {
	const lw = strWidth(left);
	const rw = strWidth(right);
	if (rw === 0) return left;
	if (lw + rw + 2 <= w) {
		return left + " ".repeat(w - lw - rw) + right;
	}
	if (leftFirst) return left;
	const avail = w - rw - 2;
	if (avail >= 6) {
		const t = truncateAnsi(left, avail);
		const tw = strWidth(t);
		return t + " ".repeat(Math.max(0, avail - tw)) + "  " + right;
	}
	return left;
}

/**
 * Title variant: try each right-hand label in priority order and use the first
 * one that still leaves room for the whole left title; drop them all otherwise.
 */
function titleWithRights(left: string, rights: string[], w: number): string {
	const lw = strWidth(left);
	for (const right of rights) {
		const rw = strWidth(right);
		if (rw > 0 && lw + rw + 1 <= w) return left + " ".repeat(w - lw - rw) + right;
	}
	return left;
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function segsWidth(segs: readonly Seg[]): number {
	let w = 0;
	for (const s of segs) w += plainWidth(s?.text ?? "");
	return w;
}

function renderHeader(state: ClientState, W: number, splitCol?: number): string {
	const title = oneLine(clean(state.session?.title ?? ""), 40);
	const tick = tickOf(state);

	// Clean rounded top border: only the brand, the session title and the
	// connection state — the session id and counters live in the panes below
	// (or /providers) so the top bar stays calm.
	const headSegs: Seg[] = [
		// The brand mark: the ASCII cat face, walking through LOGO_PINK.
		{ text: CAT_FACE_ONE_LINE, codes: [ANSI.bold, fg(cycleColor(tick, LOGO_PINK))] },
		{ text: " ", codes: [] },
		{ text: "INCEPTION", codes: [ANSI.bold, fg(110)] },
	];
	const titleSegs: Seg[] = title
		? [{ text: " · ", codes: [fg(240)] }, { text: title, codes: [fg(252)] }]
		: [];
	const connSegs: Seg[] = state.connected
		? [
				{ text: "●", codes: [fg(108)] },
				{ text: " connected ", codes: [fg(108)] },
			]
		: [
				{ text: "○", codes: [fg(167)] },
				{ text: " offline ", codes: [fg(167)] },
			];
	const rightSegs: Seg[] = [{ text: " ", codes: [] }, ...connSegs];
	const leftWith: Seg[] = [
		{ text: " ", codes: [] },
		...headSegs,
		...titleSegs,
		{ text: " ", codes: [] },
	];
	const leftWithout: Seg[] = [{ text: " ", codes: [] }, ...headSegs, { text: " ", codes: [] }];
	const inner = Math.max(0, W - 2);
	const lwWith = segsWidth(leftWith);
	const lwWithout = segsWidth(leftWithout);
	const rw = segsWidth(rightSegs);
	// Fit priority: full brand + title + connection, then drop the title, then
	// drop the connection so INCEPTION survives on the narrowest terminals.
	if (lwWith + rw + 1 <= inner) return composeBorder(leftWith, rightSegs, W, "╭", "╮", splitCol);
	if (lwWithout + rw + 1 <= inner) return composeBorder(leftWithout, rightSegs, W, "╭", "╮", splitCol);
	return composeBorder(leftWithout, [], W, "╭", "╮", splitCol);
}

// ---------------------------------------------------------------------------
// Conversation pane (left)
// ---------------------------------------------------------------------------

const TS_WIDTH = 6; // "HH:MM "

/** Truncation marker style used when a block is folded to `maxLines`. */
type TruncStyle = "ellipsis" | "moreLines";

interface BlockOpts {
	w: number;
	showTs: boolean;
	ts: number;
	/** Codes for the `▌ ` accent bar repeated on every line (omit for bar-less rows). */
	bar?: string[];
	firstPrefix: Seg[];
	contIndent: number;
	text: string;
	textCodes: string[];
	/** Fold the body to at most N lines (1 = single line with a truncation marker). */
	maxLines?: number;
	/** Extra cap on the body wrap width (used to keep collapsed rows compact). */
	bodyCap?: number;
	/** How to mark truncated content: a bare `…` or `… (+N more lines)`. */
	trunc?: TruncStyle;
	suffix?: Seg[];
}

/** Fold a body to one physical line, appending a truncation marker when it wraps. */
function collapseToOneLine(text: string, wrapW: number, trunc: TruncStyle): string {
	const wrapped = wrapText(text, wrapW);
	if (wrapped.length <= 1) return wrapped[0] ?? "";
	const hidden = wrapped.length - 1;
	const marker = trunc === "ellipsis" ? " …" : ` … (+${hidden} more lines)`;
	const mw = plainWidth(marker);
	const first = wrapped[0] ?? "";
	if (mw + 8 > wrapW) {
		// Not enough room for the verbose marker: fall back to a bare ellipsis.
		const bare = "…";
		const w1 = Math.max(1, wrapW - plainWidth(bare));
		return truncatePlain(first, w1, "") + bare;
	}
	return truncatePlain(first, wrapW - mw, "") + marker;
}

/** Plain-text body lines for a block, honouring `maxLines` / truncation. */
function bodyFromPlain(
	text: string,
	wrapW: number,
	maxLines: number | undefined,
	trunc: TruncStyle,
	textCodes: string[],
): Seg[][] {
	if (maxLines === 1) {
		return [[{ text: collapseToOneLine(text, wrapW, trunc), codes: textCodes }]];
	}
	let wrapped = wrapText(text, wrapW);
	if (maxLines && maxLines > 1 && wrapped.length > maxLines) {
		const keep = Math.max(0, maxLines - 1);
		const hidden = wrapped.length - keep;
		wrapped = wrapped.slice(0, keep);
		wrapped.push(`… (+${hidden} more lines)`);
	}
	if (wrapped.length === 0) wrapped = [""];
	return wrapped.map((l) => [{ text: l, codes: textCodes }]);
}

/** Markdown body lines for a block; never throws, never exceeds `wrapW`. */
function bodyFromMarkdown(text: string, wrapW: number, fallbackCodes: string[]): Seg[][] {
	let lines: Seg[][] = [];
	try {
		const raw = markdownLines(text, wrapW);
		if (Array.isArray(raw)) {
			for (const line of raw) {
				const segs: Seg[] = [];
				for (const s of Array.isArray(line) ? line : []) {
					const codes = Array.isArray(s?.codes) && s.codes.length ? s.codes : fallbackCodes;
					segs.push({ text: String(s?.text ?? ""), codes });
				}
				lines.push(segs);
			}
		}
	} catch {
		lines = [];
	}
	if (lines.length === 0) lines = [[{ text: clean(text), codes: fallbackCodes }]];
	return lines;
}

/**
 * Wrap a log body under a styled first-line prefix. Continuation lines repeat
 * the speaker bar and indent under the body text.
 */
function blockLines(opts: BlockOpts): string[] {
	const { w, showTs, ts, bar, firstPrefix, contIndent, text, textCodes, maxLines, suffix } = opts;
	const trunc: TruncStyle = opts.trunc ?? "moreLines";
	const barW = bar ? BAR_W : 0;
	const gutterW = showTs ? TS_WIDTH : 0;
	const prefixW = firstPrefix.reduce((a, s) => a + plainWidth(s.text), 0);
	const suffixW = suffix ? suffix.reduce((a, s) => a + plainWidth(s.text), 0) : 0;
	// The wrap budget never exceeds the narrowest fixed part of a line, so neither
	// the first line (icon + label) nor a continuation line can overflow `w`.
	const wrapW = Math.max(1, w - barW - gutterW - prefixW - suffixW);
	// A folded block (maxLines === 1) keeps a compact width so the truncation
	// marker shows up early and the row stays a gist.
	const cap = Number.isFinite(opts.bodyCap) && (opts.bodyCap ?? 0) > 0 ? Math.floor(opts.bodyCap!) : wrapW;
	const bodyW = Math.max(1, Math.min(wrapW, cap));

	const body = bodyFromPlain(clean(text), bodyW, maxLines, trunc, textCodes);

	const out: string[] = [];
	for (let i = 0; i < body.length; i++) {
		const segs: Seg[] = [];
		if (bar) segs.push({ text: BAR, codes: bar });
		if (i === 0) {
			if (showTs) segs.push({ text: safeClock(ts) + " ", codes: [fg(240)] });
			segs.push(...firstPrefix);
		} else {
			segs.push({ text: " ".repeat(gutterW + contIndent), codes: [] });
		}
		for (const s of body[i] ?? []) segs.push(s);
		if (suffix && i === body.length - 1) segs.push(...suffix);
		out.push(renderSegs(segs));
	}
	return out;
}

/**
 * Markdown body block (assistant output). The prefix wraps the body around the
 * gutter + indent — NOT around the icon/label — so the markdown renderer keeps
 * the full column width; continuation lines get the bar plus the same indent.
 */
function markdownBlockLines(opts: {
	w: number;
	showTs: boolean;
	ts: number;
	bar?: string[];
	firstPrefix: Seg[];
	contIndent: number;
	text: string;
	fallbackCodes: string[];
	suffix?: Seg[];
}): string[] {
	const { w, showTs, ts, bar, firstPrefix, contIndent, text, fallbackCodes, suffix } = opts;
	const barW = bar ? BAR_W : 0;
	const gutterW = showTs ? TS_WIDTH : 0;
	const suffixW = suffix ? suffix.reduce((a, s) => a + plainWidth(s.text), 0) : 0;
	// The markdown wrap width must be w - gutterW - contIndent so that no line
	// can ever overflow the pane (the bar eats into it too).
	const wrapW = Math.max(1, w - barW - gutterW - contIndent - suffixW);
	const body = bodyFromMarkdown(cleanMultiline(text), wrapW, fallbackCodes);

	const out: string[] = [];
	for (let i = 0; i < body.length; i++) {
		const segs: Seg[] = [];
		if (bar) segs.push({ text: BAR, codes: bar });
		if (i === 0) {
			if (showTs) segs.push({ text: safeClock(ts) + " ", codes: [fg(240)] });
			segs.push(...firstPrefix);
		} else {
			segs.push({ text: " ".repeat(gutterW + contIndent), codes: [] });
		}
		for (const s of body[i] ?? []) segs.push(s);
		if (suffix && i === body.length - 1) segs.push(...suffix);
		out.push(renderSegs(segs));
	}
	return out;
}

function nameBudget(w: number): number {
	return Math.max(2, Math.min(14, Math.floor(w / 3)));
}

/** Speaker bucket used to decide where a blank separator line goes. */
type SpeakerBucket = "user" | "agent" | "tool" | "meta";

function speakerBucket(entry: LogEntry): SpeakerBucket {
	switch (entry?.type) {
		case "user":
			return "user";
		case "assistant":
		case "message_in":
		case "message_out":
			return "agent";
		case "tool_call":
		case "tool_result":
			return "tool";
		default:
			return "meta";
	}
}

interface EntryCtx {
	w: number;
	showTs: boolean;
	collapsed: boolean;
}

/**
 * One-line summary for a run of tool entries (collapsed mode only): counts how
 * many times each tool was called, opencode-style — `⚙ 6 tool calls · shell ×4
 * · read ×2`. Consecutive tool_call / tool_result rows flood the transcript;
 * once a run holds at least two CALLS the caller folds the whole run into this
 * single pure row. A run that contains a failed tool_result stays folded and
 * carries a `· M failed` suffix.
 *
 * Pure function of the run's entry fields (no state.tick, no clock), built on
 * the same blockLines/fitLine machinery as every other transcript row so the
 * exact-width invariant holds at any pane width.
 */
function toolRunSummary(entries: LogEntry[], w: number, showTs: boolean): string[] {
	const counts = new Map<string, number>();
	let calls = 0;
	let failed = 0;
	let ts = 0;
	let hasTs = false;
	for (const entry of entries) {
		if (!entry || typeof entry !== "object") continue;
		if (!hasTs && Number.isFinite(entry.ts)) {
			ts = entry.ts;
			hasTs = true;
		}
		if (entry.type === "tool_call") {
			calls++;
			const rawName = clean(entry.name ?? "").trim() || "tool";
			counts.set(rawName, (counts.get(rawName) ?? 0) + 1);
		} else if (entry.type === "tool_result" && entry.ok === false) {
			failed++;
		}
	}
	// Same per-name clamp as a single tool_call row, so a pathological tool name
	// can never blow the summary line out of proportion.
	const nameBudget = Math.max(4, Math.min(16, Math.floor(w / 3)));
	const parts: string[] = [];
	for (const [rawName, n] of counts) {
		parts.push(`${truncatePlain(rawName, nameBudget)} ×${n}`);
	}
	const summary = parts.join(" · ");
	const firstPrefix: Seg[] = [
		{ text: "⚙ ", codes: [ANSI.bold, fg(180)] },
		{ text: `${calls} tool call${calls === 1 ? "" : "s"}`, codes: [ANSI.bold, fg(180)] },
		{ text: " · ", codes: [fg(240)] },
	];
	const suffix: Seg[] | undefined =
		failed > 0 ? [{ text: ` · ${failed} failed`, codes: [ANSI.bold, fg(167)] }] : undefined;
	return blockLines({
		w,
		showTs,
		ts,
		firstPrefix,
		contIndent: 2,
		text: summary,
		textCodes: [fg(244)],
		maxLines: 1,
		trunc: "ellipsis",
		...(suffix ? { suffix } : {}),
	});
}

/**
 * Per-entry render memo.
 *
 * `entryLines()` is a pure function of (the entry's FIELDS, w, showTs,
 * collapsed) — it never reads `state.tick`, and its output depends on nothing
 * else. A transcript is re-rendered on EVERY frame (10 fps), so without a memo
 * the same 271 entries are re-wrapped from scratch 10 times a second: that was
 * ~37 ms of a ~40 ms `renderFrame` on a live session.
 *
 * The cache is a WeakMap keyed by the entry OBJECT (so it dies with the state,
 * needs no reset, and cannot leak between tests), holding a small list of
 * renders of that entry — one per (w, showTs, collapsed) shape seen recently.
 *
 * The object identity is only the BUCKET. Correctness comes from re-validating
 * every field `entryLines` reads (`type ts text name args ok from to images`)
 * on each call: a hit is a hit only when all of them are still `===`/same
 * array contents. So an entry mutated IN PLACE (which nothing in this repo
 * does — `applyEvent` pushes a fresh object per event — but which a fixture or
 * a future streaming path might) simply misses and is re-rendered; the memo
 * can never serve a stale line.
 */
interface EntryLinesSlot {
	w: number;
	showTs: boolean;
	collapsed: boolean;
	/** The raw fields the renderer reads, as they were when `lines` was made. */
	type: unknown;
	ts: unknown;
	text: unknown;
	name: unknown;
	args: unknown;
	ok: unknown;
	from: unknown;
	to: unknown;
	/** Shallow copy of `entry.images` (null when it was not an array). */
	images: readonly unknown[] | null;
	lines: string[];
}

/** Entry object -> its recent renders (bounded, FIFO-evicted, see ENTRY_LINES_VARIANTS). */
const ENTRY_LINES_CACHE = new WeakMap<object, EntryLinesSlot[]>();

/**
 * How many distinct (w, showTs, collapsed) renders of ONE entry are kept. A
 * terminal resize fits in 4 shapes; a resize STORM (drag) only evicts the
 * oldest shape, so the steady state after the drag is still cached.
 */
const ENTRY_LINES_VARIANTS = 4;

/** Snapshot of `entry.images` for the memo: a shallow copy, or null. */
function entryImagesCopy(images: unknown): readonly unknown[] | null {
	return Array.isArray(images) ? images.slice() : null;
}

/** True when `entry.images` still has exactly the elements the slot captured. */
function entryImagesMatch(slotImages: readonly unknown[] | null, images: unknown): boolean {
	if (slotImages === null) return !Array.isArray(images);
	if (!Array.isArray(images) || images.length !== slotImages.length) return false;
	for (let i = 0; i < slotImages.length; i++) {
		if (images[i] !== slotImages[i]) return false;
	}
	return true;
}

/** Render one log entry to styled lines, re-using a memoised render when valid. */
function entryLines(entry: LogEntry, ctx: EntryCtx): string[] {
	const { w, showTs, collapsed } = ctx;
	if (!entry || typeof entry !== "object") return entryLinesRaw(entry, ctx);
	// A non-object entry cannot key the WeakMap; it is also never cached.
	const raw = entry as unknown as Record<string, unknown>;
	const slots = ENTRY_LINES_CACHE.get(entry as unknown as object);
	if (slots) {
		for (let i = 0; i < slots.length; i++) {
			const s = slots[i]!;
			if (s.w !== w || s.showTs !== showTs || s.collapsed !== collapsed) continue;
			if (
				s.type === raw.type &&
				Object.is(s.ts, raw.ts) &&
				s.text === raw.text &&
				s.name === raw.name &&
				s.args === raw.args &&
				s.ok === raw.ok &&
				s.from === raw.from &&
				s.to === raw.to &&
				entryImagesMatch(s.images, raw.images)
			) {
				return s.lines;
			}
			// Same shape, different content: the entry changed in place. Drop the
			// stale render and fall through to a fresh one.
			slots.splice(i, 1);
			break;
		}
	}
	const lines = entryLinesRaw(entry, ctx);
	const slot: EntryLinesSlot = {
		w,
		showTs,
		collapsed,
		type: raw.type,
		ts: raw.ts,
		text: raw.text,
		name: raw.name,
		args: raw.args,
		ok: raw.ok,
		from: raw.from,
		to: raw.to,
		images: entryImagesCopy(raw.images),
		lines,
	};
	if (slots) {
		slots.push(slot);
		if (slots.length > ENTRY_LINES_VARIANTS) slots.shift();
	} else {
		ENTRY_LINES_CACHE.set(entry as unknown as object, [slot]);
	}
	return lines;
}

/** Render one log entry to styled lines (each <= the pane width). */
function entryLinesRaw(entry: LogEntry, ctx: EntryCtx): string[] {
	const { w, showTs, collapsed } = ctx;
	const ts = Number.isFinite(entry?.ts) ? entry.ts : 0;
	const text = typeof entry.text === "string" ? entry.text : "";
	switch (entry?.type) {
		case "user": {
			const userBody = blockLines({
				w,
				showTs,
				ts,
				bar: SPEAKER_BAR.user,
				firstPrefix: [
					{ text: "❯ ", codes: [ANSI.bold, fg(111)] },
					{ text: "YOU: ", codes: [ANSI.bold, fg(111)] },
				],
				contIndent: 2,
				text,
				textCodes: [ANSI.bold, fg(255)],
			});
			// Attached images close the same `▌ ` block as one dim line.
			const imgs = Array.isArray(entry.images)
				? entry.images.filter((p) => typeof p === "string" && p.trim().length > 0)
				: [];
			if (imgs.length > 0) userBody.push(userImagesLine(imgs, w, showTs));
			return userBody;
		}
		case "assistant": {
			const raw = singleLine(entry.name ?? "");
			const name = raw ? truncatePlain(raw, nameBudget(w)) : "assistant";
			return markdownBlockLines({
				w,
				showTs,
				ts,
				bar: SPEAKER_BAR.assistant,
				firstPrefix: [
					{ text: "● ", codes: [ANSI.bold, fg(110)] },
					{ text: `${name}: `, codes: [ANSI.bold, fg(110)] },
				],
				contIndent: 2,
				text,
				fallbackCodes: [fg(252)],
			});
		}
		case "tool_call": {
			const rawName = clean(entry.name ?? "").trim() || "tool";
			const name = truncatePlain(rawName, Math.max(4, Math.min(16, Math.floor(w / 3))));
			const args = typeof entry.args === "string" ? entry.args : "";
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [
					{ text: "⚙ ", codes: [ANSI.bold, fg(180)] },
					{ text: name, codes: [ANSI.bold, fg(180)] },
					{ text: args ? " " : "", codes: [] },
				],
				contIndent: 2,
				text: args,
				textCodes: [fg(244)],
				maxLines: collapsed ? 1 : 8,
				trunc: collapsed ? "ellipsis" : "moreLines",
				bodyCap: collapsed ? COLLAPSED_ARGS_W : undefined,
			});
		}
		case "tool_result": {
			const ok = entry.ok !== false;
			const icon = ok ? "↳ " : "✗ ";
			const iconCodes = ok ? [fg(108)] : [ANSI.bold, fg(167)];
			const nameRaw = entry.name ? truncatePlain(clean(entry.name), nameBudget(w)) + " " : "";
			const prefix: Seg[] = [{ text: icon, codes: iconCodes }];
			if (nameRaw) prefix.push({ text: nameRaw, codes: [fg(240)] });
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: prefix,
				contIndent: 2,
				text: text || "(no output)",
				textCodes: [fg(244)],
				maxLines: collapsed ? 1 : 10,
				trunc: "moreLines",
				bodyCap: collapsed ? COLLAPSED_RESULT_W : undefined,
			});
		}
		case "info":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "· ", codes: [fg(244)] }],
				contIndent: 2,
				text,
				textCodes: [fg(244)],
			});
		case "error":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "✕ ", codes: [ANSI.bold, fg(167)] }],
				contIndent: 2,
				text,
				textCodes: [ANSI.bold, fg(167)],
			});
		case "message_in": {
			const nm = truncatePlain(singleLine(entry.from ?? entry.name ?? "?") || "?", nameBudget(w));
			return blockLines({
				w,
				showTs,
				ts,
				bar: SPEAKER_BAR.message_in,
				firstPrefix: [
					{ text: "← ", codes: [ANSI.bold, fg(109)] },
					{ text: `${nm}: `, codes: [ANSI.bold, fg(109)] },
				],
				contIndent: 2,
				text,
				textCodes: [fg(252)],
			});
		}
		case "message_out": {
			const nm = truncatePlain(singleLine(entry.to ?? entry.name ?? "?") || "?", nameBudget(w));
			return blockLines({
				w,
				showTs,
				ts,
				bar: SPEAKER_BAR.message_out,
				firstPrefix: [
					{ text: "→ ", codes: [ANSI.bold, fg(103)] },
					{ text: `${nm}: `, codes: [ANSI.bold, fg(103)] },
				],
				contIndent: 2,
				text,
				textCodes: [fg(252)],
			});
		}
		default:
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "· ", codes: [fg(244)] }],
				contIndent: 2,
				text,
				textCodes: [fg(244)],
			});
	}
}

/**
 * Streaming (pending) reasoning + content with a live cursor block.
 * The content stream is markdown-rendered and carries the assistant speaker bar,
 * so a live answer looks like the committed one.
 */
interface PendingLinesSlot {
	w: number;
	showTs: boolean;
	running: boolean;
	collapsed: boolean;
	/** The two tick-derived values the body actually branches on. */
	cursorOn: boolean;
	cursorColor: number;
	content: unknown;
	reasoning: unknown;
	lines: string[];
}

/**
 * One-entry memo for the streaming (pending) block. `pending` is mutated IN
 * PLACE by `applyEvent` ("agent.delta" does `pending.content += text`), so the
 * key is the CONTENT, not the object: a delta produces a new string and misses,
 * which is exactly what we want. The cursor is steady (R4: no blink, no tick
 * colour), so the render depends only on the stream content and view options.
 */
let pendingSlot: PendingLinesSlot | null = null;

/** Memoised `pendingLines`: same output, one markdown render per changed stream. */
function pendingLines(
	pending: PendingStream | undefined,
	w: number,
	showTs: boolean,
	running: boolean,
	collapsed: boolean,
	_tick = 0,
): string[] {
	if (!pending) {
		pendingSlot = null;
		return [];
	}
	const cursorOn = true;
	const cursorColor = STREAM_CURSOR_COLOR;
	const s = pendingSlot;
	if (
		s &&
		s.w === w &&
		s.showTs === showTs &&
		s.running === running &&
		s.collapsed === collapsed &&
		s.cursorOn === cursorOn &&
		s.cursorColor === cursorColor &&
		s.content === pending.content &&
		s.reasoning === pending.reasoning
	) {
		return s.lines;
	}
	const lines = pendingLinesRaw(pending, w, showTs, running, collapsed);
	pendingSlot = {
		w,
		showTs,
		running,
		collapsed,
		cursorOn,
		cursorColor,
		content: pending.content,
		reasoning: pending.reasoning,
		lines,
	};
	return lines;
}

function pendingLinesRaw(
	pending: PendingStream | undefined,
	w: number,
	showTs: boolean,
	running: boolean,
	collapsed: boolean,
): string[] {
	if (!pending) return [];
	// Streaming cursor: a steady block at the end of the live answer (R4 — no
	// blink, no tick-dependent colour; the growing text is the animation).
	const cursorOn = true;
	const cursorColor = STREAM_CURSOR_COLOR;
	const reasoning = singleLine(pending.reasoning ?? "");
	const content = cleanMultiline(pending.content ?? "");
	if (!reasoning && !content.trim() && !running) return [];

	const gutterW = showTs ? TS_WIDTH : 0;
	const out: string[] = [];

	if (reasoning) {
		if (collapsed) {
			// Folded: a single dim italic summary line instead of the whole block.
			out.push(
				renderSegs([
					{ text: " ".repeat(gutterW + 2), codes: [] },
					{ text: `… thinking (${reasoning.length} chars)`, codes: [fg(244), ANSI.italic] },
				]),
			);
		} else {
			const avail = Math.max(1, w - gutterW - 2);
			for (const ln of wrapText(`… thinking: ${reasoning}`, avail)) {
				out.push(
					renderSegs([
						{ text: " ".repeat(gutterW + 2), codes: [] },
						{ text: ln, codes: [fg(244), ANSI.italic] },
					]),
				);
			}
		}
	}

	if (content.trim()) {
		// bar(2) + gutter + icon(2) + body + cursor(1) must fit exactly in `w`.
		const mdW = Math.max(1, w - BAR_W - gutterW - 2 - 1);
		const body = bodyFromMarkdown(content, mdW, [fg(255)]);
		for (let i = 0; i < body.length; i++) {
			const segs: Seg[] = [{ text: BAR, codes: SPEAKER_BAR.assistant }];
			if (i === 0) {
				segs.push({ text: " ".repeat(gutterW), codes: [] });
				segs.push({ text: "● ", codes: [ANSI.bold, fg(110)] });
			} else {
				segs.push({ text: " ".repeat(gutterW + 2), codes: [] });
			}
			for (const s of body[i] ?? []) segs.push(s);
			if (i === body.length - 1 && cursorOn) {
				segs.push({ text: STREAM_CURSOR, codes: [ANSI.bold, fg(cursorColor)] });
			}
			out.push(renderSegs(segs));
		}
	} else {
		// Reasoning only, or waiting for the first token: show a cursor line.
		const waitSegs: Seg[] = [
			{ text: BAR, codes: SPEAKER_BAR.assistant },
			{ text: " ".repeat(gutterW + 2), codes: [] },
		];
		if (cursorOn) waitSegs.push({ text: STREAM_CURSOR, codes: [ANSI.bold, fg(cursorColor)] });
		out.push(renderSegs(waitSegs));
	}
	return out;
}

// ---------------------------------------------------------------------------
// Empty-pane splash: the ASCII cat logo in the slate accent
// ---------------------------------------------------------------------------

/**
 * The accent-coloured splash for an empty conversation pane: the cat face
 * (`CAT_FACE_ONE_LINE`, 7 columns), centred in `w` columns. R4: the splash is
 * STEADY in the first LOGO_PINK tone — it no longer pulses with the tick (the
 * header mark keeps its palette walk; the conversation pane stays calm).
 *
 * There is no multi-line art: the face IS the logo, in the header, in the
 * splash and in the no-agent-selected pane.
 *
 * Returns null — meaning "there is no room for the face, use the bare hint" —
 * when the pane is narrower than the face plus a 1-column gutter on each side
 * (`CAT_FACE_ONE_LINE_WIDTH + 2`), or when `viewH` cannot hold the face plus
 * `extraRows` rows of hint text and one blank separator.
 */
function faceSplash(w: number, viewH: number, _tick: number, extraRows: number, _offset = 0): string | null {
	if (w < CAT_FACE_ONE_LINE_WIDTH + 2) return null;
	if (viewH < 1 + extraRows + 1) return null;
	const pad = Math.max(0, Math.floor((w - CAT_FACE_ONE_LINE_WIDTH) / 2));
	return renderSegs([
		{ text: " ".repeat(pad), codes: [] },
		{ text: CAT_FACE_ONE_LINE, codes: [ANSI.bold, fg(LOGO_PINK[0] ?? 110)] },
	]);
}

/**
 * The context-use fields the runtime attaches to every agent snapshot through a
 * cast: they are NOT declared on `AgentSnapshot` in src/types.ts (another agent
 * owns that file). All three are optional — a snapshot without them shows no
 * gauge at all.
 */
interface AgentContextUse {
	contextTokens?: number;
	contextLimit?: number;
	contextPercent?: number;
}

/** A resolved context gauge: `pct` is 0..100, the only number drawn. */
export interface ContextGauge {
	pct: number;
}

/**
 * Read the context use off one agent snapshot; null when it carries no usable
 * number, so the caller simply omits the gauge.
 *
 * `contextTokens` + `contextLimit` win (they are the ground truth); the
 * pre-computed `contextPercent` is the fallback. The runtime sends all three
 * together, so the fallback only guards odd fixtures.
 */
export function contextUseOf(agent: unknown): ContextGauge | null {
	if (!agent || typeof agent !== "object") return null;
	const a = agent as AgentContextUse;
	const tokens = a.contextTokens;
	const limit = a.contextLimit;
	let pct: number;
	if (
		typeof tokens === "number" &&
		Number.isFinite(tokens) &&
		tokens >= 0 &&
		typeof limit === "number" &&
		Number.isFinite(limit) &&
		limit > 0
	) {
		pct = (tokens / limit) * 100;
	} else if (typeof a.contextPercent === "number" && Number.isFinite(a.contextPercent)) {
		pct = a.contextPercent;
	} else {
		return null;
	}
	if (!Number.isFinite(pct)) return null;
	return { pct: Math.max(0, Math.min(100, pct)) };
}

/**
 * Gauge colour by fill level: < 60% dim muted green (108), 60-80% muted
 * amber-grey (180), >= 80% muted red (167), >= 95% bold muted red (167 + bold).
 */
export function contextGaugeCodes(pct: number): string[] {
	const p = Number.isFinite(pct) ? pct : 0;
	if (p >= 95) return [ANSI.bold, fg(167)];
	if (p >= 80) return [fg(167)];
	if (p >= 60) return [fg(180)];
	return [ANSI.dim, fg(108)];
}

/** Cells inside the `[███░░░░░]` context bar (the brackets add 2 columns). */
const CONTEXT_BAR_CELLS = 8;

/**
 * Narrowest conversation pane that may carry a context gauge at all. Below
 * this the title row is already truncating the agent name, so the gauge goes.
 */
const CONTEXT_GAUGE_MIN_W = 40;

/**
 * The coloured context gauge for the conversation title row: ` ctx 42%` with a
 * small `[███░░░░░]` bar when it fits, the bare percentage when it does not,
 * and null when not even that fits (the gauge is the first thing dropped).
 *
 * Tick-stable by construction: nothing here reads `state.tick`, so the gauge is
 * byte-identical on every frame — no animation.
 */
export function contextGauge(agent: unknown, room: number): string | null {
	const use = contextUseOf(agent);
	if (!use) return null;
	// One number drives BOTH the text and the colour, so the row can never read
	// `ctx 60%` in the green of the 59.x band.
	const pct = Math.round(use.pct);
	const codes = contextGaugeCodes(pct);
	const label = ` ctx ${pct}%`;
	const filled = Math.max(
		0,
		Math.min(CONTEXT_BAR_CELLS, Math.round((pct / 100) * CONTEXT_BAR_CELLS)),
	);
	const bar = "[" + "█".repeat(filled) + "░".repeat(CONTEXT_BAR_CELLS - filled) + "]";
	const withBar = renderSegs([
		{ text: label, codes },
		{ text: " " + bar, codes },
	]);
	if (strWidth(withBar) <= room) return withBar;
	const plain = renderSegs([{ text: label, codes }]);
	if (strWidth(plain) <= room) return plain;
	return null;
}

function renderConversationPane(state: ClientState, w: number, h: number): string[] {
	if (h <= 0) return [];
	if (w <= 0) return Array.from({ length: h }, () => "");

	const tick = tickOf(state);
	const collapsed = state.collapsed === true;
	const agentId = state.selectedAgentId;
	const agent = agentId ? state.agents?.[agentId] : undefined;
	// Clean transcript: no per-row HH:MM gutter. The round table keeps its
	// timestamps; the conversation reads as a tight stream of bar-marked speakers
	// and dim tool rows, with the full 6 columns available to the text.
	const showTs = false;
	const scrollRaw = Number.isFinite(state.scrollOffset) ? Math.floor(state.scrollOffset) : 0;
	const scrollOffset = Math.max(0, scrollRaw);

	const allLines: string[] = [];
	if (agent) {
		const rawEntries = state.logs?.[agentId];
		const entries = Array.isArray(rawEntries) ? rawEntries : [];
		const ctx: EntryCtx = { w, showTs, collapsed };
		for (let i = 0; i < entries.length; ) {
			const entry = entries[i];
			if (!entry || typeof entry !== "object") {
				i++;
				continue;
			}
			const bucket = speakerBucket(entry);
			// R1: in collapsed mode a run of >= 2 consecutive tool CALLS folds into
			// ONE counted summary row. A lone call (+ its result) still renders as
			// the per-entry collapsed rows; expanded mode never folds.
			if (collapsed && bucket === "tool") {
				let j = i;
				let calls = 0;
				while (j < entries.length) {
					const e = entries[j];
					if (!e || typeof e !== "object") {
						j++;
						continue;
					}
					if (speakerBucket(e) !== "tool") break;
					if (e.type === "tool_call") calls++;
					j++;
				}
				if (calls >= 2) {
					allLines.push(...toolRunSummary(entries.slice(i, j), w, showTs));
					i = j;
					continue;
				}
			}
			// Clean transcript: entries sit directly on top of each other. The
			// speaker bar + label already separate people, so there are no blank
			// separator rows eating vertical space between speakers.
			allLines.push(...entryLines(entry, ctx));
			i++;
		}
		allLines.push(
			...pendingLines(state.pending?.[agentId], w, showTs, agent.status === "running", collapsed, tick),
		);
	}

	const chrome = 1;
	const viewH = Math.max(0, h - chrome);
	const maxOffset = Math.max(0, allLines.length - viewH);
	const off = Math.min(scrollOffset, maxOffset);

	// ---- Title row
	const collapsedFull = paint(" ⌄ details collapsed (Ctrl+T) ", [ANSI.bold, fg(180)]);
	const collapsedMid = paint(" ⌄ collapsed (Ctrl+T) ", [fg(180)]);
	const collapsedShort = paint(" ⌄ collapsed ", [fg(180)]);
	let title: string;
	if (agent) {
		const lc = layerColor(agent.layer);
		const st = agent.status;
		const segs: Seg[] = [
			{ text: "▸ ", codes: [ANSI.bold, fg(lc)] },
			{ text: prune(agent.name, Math.max(3, Math.min(24, w - 8))), codes: [ANSI.bold, fg(lc)] },
			{ text: ` [L${agent.layer}]`, codes: [fg(244)] },
			{ text: "  ", codes: [] },
			// The running spinner (statusGlyph) already moves with the tick; queued
			// and error glyphs now breathe in colour alongside it.
			{ text: statusGlyph(st, tick), codes: [ANSI.bold, fg(statusColor(st, tick))] },
			{ text: ` ${statusLabel(st)}`, codes: [fg(statusColor(st, tick))] },
		];
		if ((agent.inboxCount ?? 0) > 0) {
			// Unread mail is marked in a steady amber (R4 — no breathing).
			segs.push({ text: `  ✉ ${agent.inboxCount}`, codes: [ANSI.bold, fg(180)] });
		}
		const left = renderSegs(segs);
		const rights: string[] = [];
		if (off > 0 && collapsed) {
			rights.push(paint(` ↑ ${off} more · `, [ANSI.bold, fg(180)]) + collapsedShort);
		}
		if (off > 0) {
			rights.push(paint(` ↑ ${off} more (PgDn) `, [ANSI.bold, fg(180)]));
			rights.push(paint(` ↑ ${off} more `, [ANSI.bold, fg(180)]));
		}
		if (collapsed) rights.push(collapsedFull, collapsedMid, collapsedShort);
		// R2: the title row no longer repeats the Tab-to-switch hint — the footer
		// owns it once (`Tab switch`), so the title stays quiet and uncluttered.
		// Context gauge: appended LAST on the left run, and only after the right-hand
		// label the row would otherwise show has been paid for — so it is the FIRST
		// thing dropped when the row runs out of width (bar first, then the whole
		// gauge), and it never pushes the switch-agent hint out of the row.
		let leftWithGauge = left;
		let lwWithGauge = strWidth(left);
		if (w >= CONTEXT_GAUGE_MIN_W) {
			// The right-hand label the row will show keeps a column of padding.
			let reserve = 0;
			for (const r of rights) {
				const rw = strWidth(r);
				if (rw > 0 && lwWithGauge + rw + 1 <= w) {
					reserve = rw + 1;
					break;
				}
			}
			const gauge = contextGauge(agent, w - lwWithGauge - reserve);
			if (gauge) {
				// `titleWithRights` needs one blank column between the two runs: a
				// gauge that would swallow it is traded for the bare percentage.
				const room = w - lwWithGauge - reserve - 1;
				const fitted = strWidth(gauge) <= room ? gauge : contextGauge(agent, room);
				if (fitted) {
					leftWithGauge = left + fitted;
					lwWithGauge += strWidth(fitted);
				}
			}
		}
		title = titleWithRights(leftWithGauge, rights, w);
	} else {
		const left = renderSegs([
			{ text: "▸ ", codes: [ANSI.bold, fg(245)] },
			{ text: "(no agent selected)", codes: [ANSI.bold, fg(245)] },
		]);
		const rights: string[] = [];
		if (collapsed) rights.push(collapsedFull, collapsedMid, collapsedShort);
		title = titleWithRights(left, rights, w);
	}

	// R2: one title row, then the transcript — the redundant `─` rubric under the
	// title is gone, giving the conversation one extra row at every height.
	const rows: string[] = [fitLine(title, w)];

	// ---- Transcript
	const view: string[] = [];
	/** Put a finished block in the pane, vertically centred when there is slack. */
	const placeBlock = (block: string[]): void => {
		const top = Math.max(0, Math.floor((viewH - block.length) / 2));
		for (let i = 0; i < top; i++) view.push("");
		view.push(...block);
	};
	/** The two-space-indented placeholder rows used in the empty states. */
	const placeholder = (labelText: string, hintText: string): string[] => {
		// Keep the label legible on tiny panes: drop the two-space indent when it
		// would force the last character to truncate.
		const pad = w >= plainWidth(labelText) + 2 ? 2 : 0;
		const padText = " ".repeat(pad);
		return [
			renderSegs([{ text: padText, codes: [] }, { text: labelText, codes: [fg(245)] }]),
			...wrapText(hintText, Math.max(1, w - pad)).map((l) =>
				renderSegs([{ text: padText, codes: [] }, { text: l, codes: [fg(240)] }]),
			),
		];
	};
	if (!agent) {
		// No agent selected: the cat face in the accent above the hint when it fits.
		const text = placeholder("No agent selected.", "Press Tab to pick an agent on the map.");
		const extra = 1 + text.length; // blank separator + the hint rows
		const face = faceSplash(w, viewH, tick, extra, 2);
		if (face) placeBlock([face, "", ...text]);
		else view.push(...text);
	} else if (allLines.length === 0) {
		// Empty transcript: the same accent face as the header mark, above the hint.
		const text = placeholder(
			"No transcript yet.",
			`Type below and press Enter to message ${clean(agent.name)}.`,
		);
		const extra = 1 + text.length;
		const face = faceSplash(w, viewH, tick, extra);
		if (face) placeBlock([face, "", ...text]);
		else view.push(...text);
	} else {
		const end = allLines.length - off;
		const start = Math.max(0, end - viewH);
		const visible = allLines.slice(start, end);
		const padTop = Math.max(0, viewH - visible.length); // bottom-align chat
		for (let i = 0; i < padTop; i++) view.push("");
		for (const l of visible) view.push(l);
	}
	while (view.length < viewH) view.push("");
	for (let i = 0; i < viewH; i++) rows.push(fitLine(view[i] ?? "", w));

	return rows.slice(0, h);
}

// ---------------------------------------------------------------------------
// Round map canvas colouring
// ---------------------------------------------------------------------------

/**
 * `renderRoundMap()` returns a plain-text canvas (no ANSI) plus `nodes[]`
 * describing where each agent ended up. This module turns that into one styled
 * line per row: cells inside a node's robot-face box, or inside its label run,
 * take that node's layer colour (bold + fg 231 + bg 236 when selected); an orbit
 * node is a single dot cell coloured the same way; the animated `●` link dot is
 * highlighted; communication paths stay dim. The plain text of the result is
 * identical to the canvas line, so widths never change.
 *
 * Colouring precedence (later passes never overwrite an earlier one):
 * robot-face boxes > orbit dot cells > label runs > link dot > path > structure.
 */

/**
 * Structure glyphs the canvas may draw that are never text: the STAR SPOKES are
 * drawn with `─ │ ╲ ╱`, and the robot faces themselves contain `─ │ ╭ ╮ ╰ ╯`.
 * Faces are resolved through `nodes[]` first (a `kind: "face"` zone owns its
 * 5x3 box), so only unclaimed cells fall through to this dim-structure colour
 * (fg 238, no bold). `·` and `●` are handled separately (path body / link dot).
 */
const ROUND_RING_GLYPHS = new Set([..."─│╱╲╭╮╰╯┼┬┴├┤┌┐└┘═"]);
/** Dotted communication path body. */
const ROUND_PATH_GLYPH = "·";
/** Animated dot travelling along a path. */
const ROUND_DOT_GLYPH = "●";
/**
 * Orbit glyphs: a layer >= 2 agent is drawn as a single dot circling its
 * supervisor's face (`o` at the cardinals, `∘` on the diagonals, `•` elsewhere).
 *
 * They are ONLY ever located through `nodes[]` (a `kind: "orbit"` node is a 1x1
 * cell at its `(x, y)`), never by glyph: `·` is also the path body, and "o" is an
 * ordinary letter that appears inside labels such as `◒Scout`. Kept here purely
 * as documentation of the canvas vocabulary.
 */
const ROUND_ORBIT_GLYPHS = new Set([..."o∘•"]);
/** Robot face block: `╭───╮` / `│o_o│` / `╰───╯`. */
const ROUND_ICON_W = 5;
const ROUND_ICON_H = 3;
/**
 * How far a text run may sit from a face's label anchor and still be claimed by
 * it. In the star layout every face label sits directly under its box, centred
 * on it (measured deviation <= 0.5 columns over 120 faces at 10 pane sizes), so
 * this is a small margin only: anything further is resolved by the NAME matcher
 * instead (which is also what picks up orbit agents' labels, since those have no
 * anchor at all). A wide reach used to let a neighbouring face steal the hub's
 * label and colour it with the wrong layer hue.
 */
const ROUND_LABEL_REACH = 6;

/** Rows between a face box's top and its label: the 3-row box, label below it. */
const ROUND_LABEL_DY = 3;

interface RoundZone {
	layer: number;
	selected: boolean;
	/** The agent's id — seeds the orbit blink phase so dots do not lockstep. */
	agentId: string;
	/** 0..ORBIT_BLINK_PERIOD-1 blink phase for an orbit dot (0 for faces). */
	blinkPhase: number;
	/** The agent's display name, as the canvas drew it (used to find orbit labels). */
	name: string;
	/**
	 * "face" → a 5x3 robot face at (col, iconRow) with a label;
	 * "orbit" → a SINGLE dot cell at (col, iconRow); no box, no label.
	 */
	kind: "face" | "orbit";
	/** Icon box: rows [iconRow, iconRow + ROUND_ICON_H - 1], columns [col, col + ROUND_DOT_W - 1]. */
	iconRow: number;
	col: number;
	/** Row carrying the node's name/status label, and the column it is centred on. */
	labelRow: number;
	labelCol: number;
}

/** Width of the box a node's icon occupies: a face is 5 wide, an orbit dot 1. */
const ROUND_DOT_W = 1;

/** One canvas cell: its text, its start column and its display width. */
interface RoundCell {
	text: string;
	col: number;
	w: number;
}

function roundCells(line: string): RoundCell[] {
	const out: RoundCell[] = [];
	let col = 0;
	for (const ch of line) {
		const cw = charWidth(ch.codePointAt(0)!);
		out.push({ text: ch, col, w: cw });
		col += cw;
	}
	return out;
}

function isRoundStructure(text: string): boolean {
	return ROUND_RING_GLYPHS.has(text) || text === ROUND_PATH_GLYPH || text === ROUND_DOT_GLYPH;
}

/** Width of a zone's icon footprint: 5 columns for a face, 1 cell for an orbit dot. */
function roundZoneW(zone: RoundZone): number {
	return zone.kind === "orbit" ? ROUND_DOT_W : ROUND_ICON_W;
}

/** Height of a zone's icon footprint: 3 rows for a face, 1 row for an orbit dot. */
function roundZoneH(zone: RoundZone): number {
	return zone.kind === "orbit" ? 1 : ROUND_ICON_H;
}

/**
 * Does a canvas text run belong to this node?
 *
 * Face labels are located geometrically (they sit on a known row). An ORBIT
 * agent is only a single dot cell — its label is placed wherever the canvas has
 * room, so the only reliable handle is the agent's own name. The canvas may
 * prefix the run with a status glyph (`◒Scout`) and may truncate it with an
 * ellipsis (`测试者-…`), so compare on the bare letters too.
 */
function roundRunMatches(zone: RoundZone, runText: string): boolean {
	const name = zone.name;
	if (!name) return false;
	const variants = [runText, runText.replace(/^[^\p{L}\p{N}]+/u, "")];
	for (const raw of variants) {
		if (!raw) continue;
		const bare = raw.replace(/[… ]+$/u, "");
		if (!bare) continue;
		if (name === bare || name === raw) return true;
		if (name.startsWith(bare)) return true; // truncated with an ellipsis
		// A 1-2 character name would match far too much inside other words.
		if (bare.length >= 3 && name.length >= 3 && raw.includes(name)) return true;
	}
	return false;
}

/**
 * Where each node's icon and label live, derived from `nodes[]`.
 *
 * `node.kind` (when the canvas emits it) is the discriminator: "orbit" is a
 * single dot cell with no box and no label, "face" is a 5x3 robot face. Older
 * canvases without `kind` are treated as faces, which is what they all were.
 */
function roundZones(nodes: RoundMapNode[]): RoundZone[] {
	const zones: RoundZone[] = [];
	for (const node of Array.isArray(nodes) ? nodes : []) {
		if (!node || typeof node !== "object") continue;
		const col = Math.trunc(Number(node.x));
		const iconRow = Math.trunc(Number(node.y));
		if (!Number.isFinite(col) || !Number.isFinite(iconRow)) continue;
		const layer = Number.isFinite(node.layer) ? node.layer : 0;
		const kind: "face" | "orbit" = (node as { kind?: string }).kind === "orbit" ? "orbit" : "face";
		if (kind === "orbit") {
			// A 1x1 dot circling its supervisor's face: no box, no label row.
			zones.push({
				layer,
				selected: node.selected === true,
				agentId: String(node.agentId ?? ""),
				blinkPhase: 0, // resolved below, once every orbit zone is known
				name: String(node.name ?? ""),
				kind,
				iconRow,
				col,
				labelRow: Number.NaN,
				labelCol: Number.NaN,
			});
			continue;
		}
		// The star layout puts EVERY face label in the same place: `ROUND_LABEL_DY`
		// rows below the box's top and centred under it. The hub (ring 0, slot -1)
		// is no exception — it used to carry its label to the right on the box's
		// middle row, which is why the anchor must NOT branch on `slot` any more:
		// with the star geometry that branch mis-anchored TO's label, so a
		// neighbouring face's anchor claimed the run and coloured it with the wrong
		// layer hue (and dropped the selection background).
		zones.push({
			layer,
			selected: node.selected === true,
			agentId: String(node.agentId ?? ""),
			blinkPhase: 0,
			name: String(node.name ?? ""),
			kind,
			iconRow,
			col,
			labelRow: iconRow + ROUND_LABEL_DY,
			labelCol: col + Math.floor(ROUND_ICON_W / 2),
		});
	}
	// Blink phases: EXACTLY `hash(agentId) % ORBIT_BLINK_PERIOD`, with no
	// spreading. mapview's own `orbitBlinkOn(agentId, tick)` uses the same
	// predicate (it flips the orbit GLYPH bright/dim), so the two must stay
	// phase-locked or a dot would show a dim glyph in a bright colour. Two agents
	// whose hashes collide therefore blink together — that is intended.
	for (const zone of zones) {
		if (zone.kind !== "orbit") continue;
		zone.blinkPhase = hashStr(zone.agentId) % ORBIT_BLINK_PERIOD;
	}
	return zones;
}

/** Style one plain canvas line: same characters, same width, colours added. */
function colourRoundLine(line: string, row: number, zones: RoundZone[], w: number, tick = 0): string {
	const cells = roundCells(String(line ?? ""));
	// 1. Cells that fall inside a node's footprint: a 5x3 face box, or the single
	//    cell of an orbit dot. Faces win over orbit dots when they overlap.
	const iconZone = new Array<number>(cells.length).fill(-1);
	for (let pass = 0; pass < 2; pass++) {
		const wantKind: "face" | "orbit" = pass === 0 ? "face" : "orbit";
		for (let i = 0; i < cells.length; i++) {
			if (iconZone[i] !== -1) continue;
			const c = cells[i]!;
			if (c.text === " " || c.w <= 0) continue;
			for (let z = 0; z < zones.length; z++) {
				const zone = zones[z]!;
				if (zone.kind !== wantKind) continue;
				if (
					row >= zone.iconRow &&
					row < zone.iconRow + roundZoneH(zone) &&
					c.col >= zone.col &&
					c.col < zone.col + roundZoneW(zone)
				) {
					iconZone[i] = z;
					break;
				}
			}
		}
	}
	// 2. Runs of free text (labels, names, status glyphs) and the node they belong to.
	const runZone = new Array<number>(cells.length).fill(-1);
	let i = 0;
	while (i < cells.length) {
		const c = cells[i]!;
		if (iconZone[i] !== -1 || c.text === " " || isRoundStructure(c.text)) {
			i++;
			continue;
		}
		let j = i;
		while (j + 1 < cells.length) {
			const n = cells[j + 1]!;
			if (iconZone[j + 1] !== -1 || n.text === " " || isRoundStructure(n.text)) break;
			j++;
		}
		const from = c.col;
		const to = cells[j]!.col + cells[j]!.w - 1;
		const centre = (from + to) / 2;
		let best = -1;
		let bestD = Infinity;
		for (let z = 0; z < zones.length; z++) {
			const zone = zones[z]!;
			if (zone.kind !== "face") continue; // orbit dots carry no label
			if (zone.labelRow !== row) continue;
			const d = Math.abs(centre - zone.labelCol);
			if (d <= ROUND_LABEL_REACH && d < bestD) {
				bestD = d;
				best = z;
			}
		}
		if (best === -1) {
			// No face label on this row: it may be an orbit agent's label (or a
			// status glyph attached to one). Fall back to matching the node name.
			let text = "";
			for (let k = i; k <= j; k++) text += cells[k]!.text;
			for (let z = 0; z < zones.length; z++) {
				if (roundRunMatches(zones[z]!, text)) {
					best = z;
					break;
				}
			}
		}
		for (let k = i; k <= j; k++) runZone[k] = best;
		i = j + 1;
	}
	// 3. Emit one coloured segment per run of identical styling.
	const segs: Seg[] = [];
	let buf = "";
	let bufKey: string | null = null;
	let bufCodes: string[] = [];
	const flush = () => {
		if (buf) segs.push({ text: buf, codes: bufCodes });
		buf = "";
		bufKey = null;
		bufCodes = [];
	};
	const push = (text: string, codes: string[]) => {
		const key = codes.join("");
		if (bufKey === key) {
			buf += text;
			return;
		}
		flush();
		buf = text;
		bufKey = key;
		bufCodes = codes;
	};
	for (let k = 0; k < cells.length; k++) {
		const c = cells[k]!;
		const iz = iconZone[k]!;
		const rz = runZone[k]!;
		let codes: string[];
		if (iz >= 0 || rz >= 0) {
			const zone = zones[iz >= 0 ? iz : rz]!;
			if (zone.selected) {
				codes = [ANSI.bold, fg(231), bg(236)];
			} else if (iz >= 0 && zone.kind === "orbit") {
				// An orbit DOT: flash bright (layer colour) / dim grey on a 6-tick
				// period, phase-offset per agent so dots never blink in lockstep.
				codes = orbitBlinkOn(tick, zone.blinkPhase)
					? [ANSI.bold, fg(layerColor(zone.layer))]
					: [fg(ORBIT_BLINK_OFF_COLOR)];
			} else if (iz < 0 && zone.kind === "face") {
				// R3: a non-selected agent's NAME carries a gentle, phase-offset
				// shimmer (a travelling brightness swell on a 4-tick period) so the
				// map stays visibly alive even when only face nodes exist and no
				// links are talking. The highlight of the selected node stays fixed.
				const base = layerColor(zone.layer);
				const ramp =
					base >= 250
						? [base, base - 2, base - 4, base - 3]
						: [base, Math.min(231, base + 8), Math.min(231, base + 4), Math.min(231, base + 6)];
				codes = [ANSI.bold, fg(cycleColor(tick, ramp, hashStr(zone.agentId) % ramp.length))];
			} else {
				codes = [ANSI.bold, fg(layerColor(zone.layer))];
			}
		} else if (c.text === " ") {
			codes = [];
		} else if (c.text === ROUND_DOT_GLYPH) {
			// The travelling dot brightens one accent step per tick (same hue throughout).
			codes = [ANSI.bold, fg(cycleColor(tick, DOT_PULSE))];
		} else if (c.text === ROUND_PATH_GLYPH) {
			// Ping along every dotted path: a two-cell bright front that slides one
			// column per tick (offset by the row so the wave reads as movement).
			// Plain text is unchanged, so the canvas geometry is untouched.
			const wave = animPhase(tick, 8, -(c.col + row * 2));
			codes = wave === 0 ? [ANSI.bold, fg(110)] : wave === 1 ? [ANSI.bold, fg(109)] : [fg(240)];
		} else if (ROUND_RING_GLYPHS.has(c.text)) {
			codes = [fg(238)];
		} else {
			codes = [fg(252)];
		}
		push(c.text, codes);
	}
	flush();
	return fitLine(renderSegs(segs), w);
}

// ---------------------------------------------------------------------------
// Right pane: AGENT MAP / ROUND TABLE
// ---------------------------------------------------------------------------

function sectionHeader(title: string, right: string | null, w: number, color: number, _tick = 0): string {
	// Clean section header: steady slate `◆` + the title on the left, and the dim
	// count metadata right-aligned at the pane edge — no decorative `────` ruler
	// competing with the map. If the counts do not fit beside the title they are
	// dropped rather than truncated into noise.
	const left = paint("◆", [ANSI.bold, fg(110)]) + paint(` ${title}`, [ANSI.bold, fg(color)]);
	const lw = strWidth(left);
	if (!right) return fitLine(left, w);
	const rightStr = paint(right, [fg(242)]);
	const rw = strWidth(rightStr);
	if (lw + rw + 2 <= w) return fitLine(left + " ".repeat(w - lw - rw) + rightStr, w);
	return fitLine(left, w);
}

/** Map a `MapSpan` role onto ANSI codes (selection-aware). */
function mapSpanCodes(span: MapSpan, selected: boolean, tick = 0): string[] {
	const layer = typeof span?.layer === "number" && Number.isFinite(span.layer) ? span.layer : 0;
	switch (span?.role) {
		case "prefix":
			return [fg(selected ? 250 : 240)];
		case "layer":
			return [fg(layerColor(layer))];
		case "name":
			return [ANSI.bold, fg(selected ? 231 : layerColor(layer))];
		case "status":
			return [ANSI.bold, fg(statusColor(span.status ?? "idle", tick))];
		case "wire":
			return [fg(240)];
		case "dot":
			// Steady colours (R4): the `●` still travels cell by cell with the tick,
			// but neither it nor the `⇄` marker flickers.
			return span.text === "⇄" ? [ANSI.bold, fg(109)] : [ANSI.bold, fg(110)];
		case "peer":
			return [ANSI.bold, fg(110)];
		case "task":
			return [fg(243), ANSI.italic];
		case "sep":
		case "pad":
		default:
			return [];
	}
}

/**
 * Colour one `MapRow`. Selection highlights the whole row (bg 236) and marks it
 * with a `▸ ` in place of the leading two-column pad; talking rows get bg 235.
 */
function mapRowLine(row: MapRow, w: number, tick = 0): string {
	const selected = row?.selected === true;
	const base = selected ? bg(236) : row?.talking ? bg(235) : "";
	const spans = Array.isArray(row?.spans) ? row.spans : [];
	const segs: Seg[] = [];
	for (const span of spans) {
		if (!span || typeof span.text !== "string" || span.text === "") continue;
		segs.push({ text: span.text, codes: mapSpanCodes(span, selected, tick) });
	}

	// The map layout does not carry the selection marker itself: put `▸ ` in the
	// leading two-column pad (same width), or prepend it if there is no pad.
	let alreadyMarked = false;
	try {
		alreadyMarked = mapRowText(row).trimStart().startsWith("▸");
	} catch {
		alreadyMarked = false;
	}
	if (selected && !alreadyMarked) {
		const first = segs[0];
		if (first && plainWidth(first.text) === 2 && first.text.trim() === "") {
			segs[0] = { text: "▸ ", codes: [ANSI.bold, fg(111)] };
		} else {
			segs.unshift({ text: "▸ ", codes: [ANSI.bold, fg(111)] });
		}
	}
	return fitLine(renderSegs(segs, base), w);
}

/** One ROUND TABLE row: `HH:MM A[L1] → B[L2]: preview`. */
function wireLine(msg: WireMessage, w: number, tick = 0, newest = false): string {
	const showChips = w >= 38;
	const ts = safeClock(msg.ts) + " ";
	const fromName = clean(msg.fromName ?? "?");
	const toName = clean(msg.toName ?? "?");
	const fl = Number.isFinite(msg.fromLayer) ? Math.floor(msg.fromLayer) : 0;
	const tl = Number.isFinite(msg.toLayer) ? Math.floor(msg.toLayer) : 0;
	const chipW = showChips ? 8 : 0;
	const fixed = 6 + chipW + 3 + 2; // clock, chips, " → ", ": "
	const each = Math.max(2, Math.min(12, Math.floor(Math.max(4, w - fixed - 6) / 2)));
	const from = truncatePlain(fromName, Math.min(plainWidth(fromName), each));
	const to = truncatePlain(toName, Math.min(plainWidth(toName), each));
	const used = fixed + plainWidth(from) + plainWidth(to);
	const previewW = w - used;

	// R4: every round-table row is steady — no shimmering "newest" row; the
	// newest entry is simply the last one at the bottom.
	const segs: Seg[] = [
		{ text: ts, codes: [fg(240)] },
		{ text: from, codes: [ANSI.bold, fg(layerColor(fl))] },
	];
	if (showChips) segs.push({ text: `[L${fl}]`, codes: [fg(242)] });
	segs.push({ text: " → ", codes: [fg(244)] });
	segs.push({ text: to, codes: [ANSI.bold, fg(layerColor(tl))] });
	if (showChips) segs.push({ text: `[L${tl}]`, codes: [fg(242)] });
	if (previewW >= 2) {
		const pv = oneLine(clean(msg.preview ?? ""), previewW);
		if (pv) segs.push({ text: `: ${pv}`, codes: [fg(245)] });
	}
	return fitLine(renderSegs(segs), w);
}

interface RightAlloc {
	mapH: number;
	wireH: number;
}

/**
 * Split the right-pane rows between the AGENT MAP (the lion's share) and the
 * bottom-anchored ROUND TABLE. The map keeps every row the table does not need,
 * so the round table always hugs the bottom edge of the pane.
 */
function allocateRight(h: number, mapN: number, wireN: number): RightAlloc {
	if (h <= 0) return { mapH: 0, wireH: 0 };
	const hasW = wireN > 0;
	const wantWire = hasW ? 1 + wireN : h >= 12 ? 2 : 0;
	const wireMin = hasW ? (wireN >= 2 ? 3 : 2) : 0;
	const mapMin = 2;

	if (h <= mapMin) return { mapH: h, wireH: 0 };

	let wireH = 0;
	if (wantWire > 0) {
		// The round table never takes more than 40% of the pane.
		const cap = Math.max(wireMin, Math.floor(h * 0.4));
		wireH = Math.min(wantWire, cap, Math.max(0, h - mapMin));
		if (wireH < wireMin) wireH = Math.min(wireMin, Math.max(0, h - mapMin));
	}
	wireH = Math.max(0, Math.min(wireH, Math.max(0, h - mapMin)));
	// A section header without any content row looks broken: drop the table then.
	if (wireH === 1) wireH = 0;
	const mapH = h - wireH;
	return { mapH, wireH };
}

function renderRightPane(state: ClientState, w: number, h: number, fullscreen = false): string[] {
	if (h <= 0) return [];
	if (w <= 0) return Array.from({ length: h }, () => "");

	const tick = tickOf(state);

	// Every known agent, before any filtering: this decides whether the pane shows
	// the "no agents" placeholder at all.
	const allAgents = Object.values(state.agents ?? {}).filter((a) => a && typeof a === "object");
	const rootId = state.session?.rootAgentId ?? "";
	const allLinks = Object.values(state.links ?? {}).filter(Boolean);

	// The map shows LIVE work only — finished and dismissed agents leave it.
	//  - TO (the root of the session) is ALWAYS visible, whatever its status, so
	//    the map still renders after TO itself is cancelled;
	//  - another agent is visible only while it is running, queued or in error;
	//  - `idle` and `cancelled` are hidden, EXCEPT the currently selected agent is
	//    kept even when idle (the conversation pane may be showing its transcript)
	//    — cancelled still wins for it.
	// mapview resolves TO the same way when `rootAgentId` is missing or unknown.
	let toId = rootId;
	if (!allAgents.some((a) => String(a.id ?? "") === rootId && rootId !== "")) {
		const fallbackTo = allAgents.find(
			(a) => Number(a.layer) === 0 && (a.parentId === null || a.parentId === undefined),
		);
		if (fallbackTo) toId = String(fallbackTo.id ?? "");
	}
	const selectedId = String(state.selectedAgentId ?? "");
	const agents = allAgents.filter((a) => {
		const id = String(a.id ?? "");
		if (id !== "" && id === toId) return true; // never hide TO
		if (a.status === "cancelled") return false; // dismissed: gone, selected or not
		if (a.status === "running" || a.status === "queued" || a.status === "error") return true;
		if (id !== "" && id === selectedId) return true; // the agent on screen stays
		return false;
	});
	const visibleIds = new Set(agents.map((a) => String(a.id ?? "")));
	// A link to a hidden agent would draw a dangling path/dot: drop it too.
	const links = allLinks.filter(
		(l) => visibleIds.has(String(l.aId ?? "")) && visibleIds.has(String(l.bId ?? "")),
	);

	const wire = [...(Array.isArray(state.wire) ? state.wire : [])]
		.filter(Boolean)
		.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0) || String(a.id ?? "").localeCompare(String(b.id ?? "")));

	// Full screen (Ctrl+A): the map owns the whole body and the ROUND TABLE feed
	// is not shown at all — every row goes to the map.
	const { mapH, wireH } = fullscreen
		? { mapH: h, wireH: 0 }
		: allocateRight(h, agents.length, wire.length); // visible agents only
	const mapOut: string[] = [];
	const wireOut: string[] = [];

	// ---- AGENT MAP (top)
	if (mapH >= 1) {
		const contentH = Math.max(0, mapH - 1);
		// Counts in the header describe what is actually drawn: visible agents and
		// the links that survive between them.
		const agentsN = agents.length;
		const linksN = links.length;
		const rightText = `${agentsN} agent${agentsN === 1 ? "" : "s"} · ${linksN} link${linksN === 1 ? "" : "s"}`;
		const mapTitle = fullscreen ? "AGENT MAP — full screen (Ctrl+A to exit)" : "AGENT MAP";
		mapOut.push(sectionHeader(mapTitle, rightText, w, 110, tick));
		if (contentH > 0) {
			// "No agents at all" is the only case that shows the placeholder; a session
			// whose agents were all cancelled still renders the TO-only map.
			if (allAgents.length === 0) {
				mapOut.push(fitLine(paint("  (no agents)", [fg(240), ANSI.italic]), w));
				for (let i = 1; i < contentH; i++) mapOut.push(fitLine("", w));
			} else {
				const mapOpts = {
					width: w,
					height: contentH,
					tick,
					selectedAgentId: String(state.selectedAgentId ?? ""),
					rootAgentId: rootId,
					showTask: true,
					links,
					agents,
				};
				// PRIMARY: the radial round-table canvas (a closed ring with a robot icon
				// per agent, TO outside it, dotted paths for the talking pairs). Falls
				// back to the row/tree map when the pane is too small for the ring, when
				// there are more agents than the ring has slots, or if it throws.
				let body: string[] = [];
				try {
					const round = renderRoundMap(mapOpts);
					if (round && round.fallback !== true && Array.isArray(round.lines) && round.lines.length > 0) {
						const zones = roundZones(Array.isArray(round.nodes) ? round.nodes : []);
						const canvas = round.lines.slice(0, contentH);
						for (let i = 0; i < canvas.length; i++) {
							body.push(colourRoundLine(canvas[i]!, i, zones, w, tick));
						}
					}
				} catch {
					body = [];
				}
				if (body.length === 0) {
					let rows: MapRow[] = [];
					try {
						rows = renderAgentMap(mapOpts);
					} catch {
						rows = [];
					}
					const shown = Array.isArray(rows) ? rows.slice(0, contentH) : [];
					for (const row of shown) body.push(mapRowLine(row, w, tick));
				}
				for (let i = 0; i < contentH; i++) mapOut.push(body[i] ?? fitLine("", w));
			}
		}
	}

	// ---- ROUND TABLE (anchored to the bottom of the pane)
	if (wireH >= 1) {
		const count = wire.length > 0 ? `${wire.length} msg${wire.length === 1 ? "" : "s"}` : "empty";
		wireOut.push(sectionHeader("ROUND TABLE", count, w, 109, tick));
		const rows = Math.max(0, wireH - 1);
		if (rows > 0) {
			if (wire.length === 0) {
				wireOut.push(fitLine(paint("  (no messages yet)", [fg(240), ANSI.italic]), w));
				for (let i = 1; i < rows; i++) wireOut.push(fitLine("", w));
			} else {
				const shown = wire.slice(Math.max(0, wire.length - rows)); // newest at bottom
				for (let i = 0; i < rows - shown.length; i++) wireOut.push(fitLine("", w));
				for (let i = 0; i < shown.length; i++) {
					wireOut.push(wireLine(shown[i]!, w, tick, i === shown.length - 1));
				}
			}
		}
	}

	// Any spare vertical room becomes a gap between the map and the round table,
	// so the table keeps hugging the bottom of the pane.
	const used = mapOut.length + wireOut.length;
	const gap = Math.max(0, h - used);
	const out: string[] = [...mapOut];
	for (let i = 0; i < gap; i++) out.push(fitLine("", w));
	for (const l of wireOut) out.push(l);
	while (out.length < h) out.push(fitLine("", w));
	return out.slice(0, h);
}

// ---------------------------------------------------------------------------
// Rule, input, footer
// ---------------------------------------------------------------------------

function renderRule(W: number): string {
	return fitLine(paint("─".repeat(W), [fg(238)]), W);
}

/**
 * Wrap the raw input text for display WITHOUT dropping a single character.
 *
 * `wrapText` from ./format trims trailing whitespace on every line (correct for
 * transcript prose, fatal for a text field), which made trailing spaces
 * invisible: the cursor block did not move until the next visible glyph arrived.
 * This wrapper keeps every space — leading, interior, trailing — while still
 * preferring to break at a space so words stay whole.
 *
 * Break rule: characters accumulate one by one; when the next character would
 * exceed `width` the line is flushed at the LAST space it contains (that space
 * stays at the END of the finished line, so no character is lost and the next
 * line starts with the word that overflowed); if the line holds no space the
 * break is hard, at the width boundary. Always returns at least one line.
 */
interface WrappedInputRow {
	/** The row's display text, exactly as it is shown (no prompt, no indent). */
	text: string;
	/** UTF-16 offset in the wrapped string of this row's first character. */
	start: number;
}

function wrapInputLines(raw: string, width: number): WrappedInputRow[] {
	const W = Math.max(1, Math.floor(Number.isFinite(width) ? width : 1));
	const text = String(raw ?? "");
	const out: WrappedInputRow[] = [];
	let cur = "";
	let curW = 0;
	let curStart = 0; // UTF-16 offset in `text` of `cur[0]`
	let lastSpaceIdx = -1; // index in `cur` of the last space character
	let lastSpaceW = 0; // display width of `cur` up to and including that space

	const flushAtLastSpace = () => {
		const head = cur.slice(0, lastSpaceIdx + 1); // the space stays at the END
		const tail = cur.slice(lastSpaceIdx + 1);
		out.push({ text: head, start: curStart });
		curStart += lastSpaceIdx + 1;
		cur = tail;
		curW -= lastSpaceW;
		lastSpaceIdx = -1;
		lastSpaceW = 0;
		// The tail may still contain a space (a later break opportunity).
		for (let i = 0; i < cur.length; i++) {
			if (cur[i] === " ") {
				lastSpaceIdx = i;
				lastSpaceW = plainWidth(cur.slice(0, i + 1));
			}
		}
	};

	let pos = 0; // UTF-16 offset in `text` of the character being consumed
	for (const ch of text) {
		const chLen = ch.length; // 1, or 2 for an astral code point
		if (ch === "\n" || ch === "\r") {
			// Explicit newline: hard break, the newline itself is not content.
			out.push({ text: cur, start: curStart });
			pos += chLen;
			curStart = pos;
			cur = "";
			curW = 0;
			lastSpaceIdx = -1;
			lastSpaceW = 0;
			continue;
		}
		const cw = charWidth(ch.codePointAt(0)!);
		if (curW + cw > W) {
			if (lastSpaceIdx >= 0) {
				flushAtLastSpace();
			} else if (cur.length > 0) {
				out.push({ text: cur, start: curStart });
				curStart = pos;
				cur = "";
				curW = 0;
				lastSpaceIdx = -1;
				lastSpaceW = 0;
			}
			// A single glyph wider than the line still has to go somewhere.
			if (cw > W) {
				out.push({ text: ch, start: pos });
				pos += chLen;
				curStart = pos;
				continue;
			}
		}
		cur += ch;
		curW += cw;
		pos += chLen;
		if (ch === " ") {
			lastSpaceIdx = cur.length - 1;
			lastSpaceW = curW;
		}
	}
	out.push({ text: cur, start: curStart });
	return out.length > 0 ? out : [{ text: "", start: 0 }];
}

/** ClientState plus the optional caret field (a CODEPOINT index into the CLEANED input). */
type InputCursorCarrier = { inputCursor?: number };

/**
 * The caret index to draw, in CODEPOINTS over the cleaned input, clamped to
 * `0..len`. A missing / non-finite / out-of-range value means "at the end".
 *
 * The field lives on ClientState (`inputCursor?: number`, owned by src/tui.ts);
 * it is optional so every state that never sets it renders exactly as before.
 */
function inputCaretIndex(state: ClientState, len: number): number {
	const raw = (state as ClientState & InputCursorCarrier).inputCursor;
	const n = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : len;
	if (n < 0) return 0;
	if (n > len) return len;
	return n;
}

/** UTF-16 offset in the cleaned input of code-point `index` (0 <= index <= cps.length). */
function utf16IndexOfCodePoint(cps: readonly string[], index: number): number {
	const n = Math.min(Math.max(0, index), cps.length);
	let off = 0;
	for (let i = 0; i < n; i++) off += cps[i]!.length;
	return off;
}

/**
 * Render the input box as 1..`INPUT_MAX_LINES` wrapped lines.
 *
 * Layout: the prompt `"> "` (3 columns) sits on the first SHOWN line, every
 * other shown line is indented by `INPUT_PROMPT_W` (3) spaces. The cursor block
 * `█` is drawn at the caret's INSERTION POINT: the text before it stays left of
 * the block, the text after it moves right of it. When the wrapped input is
 * taller than the cap, a window of at most `INPUT_MAX_LINES` rows is shown that
 * CONTAINS the caret row (which degenerates to the old tail window whenever the
 * caret sits at the end, the default).
 *
 * The caret comes from `state.inputCursor` — a codepoint index into the CLEANED
 * input; `undefined` == at the end. Nothing here reads the clock or
 * `state.tick`: the block is steady (it does not blink) so the frame stays a pure
 * function of state.
 *
 * Wrapping uses `wrapInputLines`, which preserves every character including
 * trailing spaces, so pressing space visibly advances the cursor.
 */
export function renderInputLines(state: ClientState, W: number): string[] {
	if (W <= 0) return [""];
	const promptCodes = [ANSI.bold, fg(111)];
	const cursorCodes = [ANSI.bold, state.connected ? fg(111) : fg(167)];
	const prompt = paint("> ", promptCodes);
	const cursor = paint(INPUT_CURSOR, cursorCodes);
	if (W === 1) return [fitLine(paint(">", promptCodes), W)];
	if (W === 2) return [fitLine(prompt + cursor, W)];
	if (W === 3) return [fitLine(prompt + cursor, W)];

	const inputW = Math.max(1, W - INPUT_PROMPT_W);
	const raw = cleanInput(state.input ?? "");
	const rows = wrapInputLines(raw, inputW);

	// Caret -> (row, column), both in UTF-16 units against the wrapped rows.
	const cps = Array.from(raw);
	const caretCp = inputCaretIndex(state, cps.length);
	const caretOff = utf16IndexOfCodePoint(cps, caretCp);
	let caretRow = rows.length - 1;
	for (let r = 0; r < rows.length; r++) {
		const row = rows[r]!;
		if (caretOff <= row.start + row.text.length) {
			caretRow = r;
			break;
		}
	}
	const caretCol = Math.max(0, Math.min(caretOff - rows[caretRow]!.start, rows[caretRow]!.text.length));

	// Window follows the caret: at most INPUT_MAX_LINES rows that include it.
	// With the caret on the last row this is exactly the old tail window.
	const maxStart = Math.max(0, rows.length - INPUT_MAX_LINES);
	const windowStart = Math.max(0, Math.min(caretRow - INPUT_MAX_LINES + 1, maxStart));
	const shown = rows.slice(windowStart, windowStart + INPUT_MAX_LINES);

	const out: string[] = [];
	for (let i = 0; i < shown.length; i++) {
		const row = shown[i]!;
		const segs: Seg[] = [];
		if (i === 0) segs.push({ text: "> ", codes: promptCodes });
		else segs.push({ text: " ".repeat(INPUT_PROMPT_W), codes: [] });
		if (windowStart + i === caretRow) {
			// The caret row: the block occupies one column, so the text budget
			// for that row shrinks by exactly one. Trim the text (never the
			// block) by the overflow: first the part BEFORE the caret if the
			// caret itself is past the edge, then the part after it.
			let before = row.text.slice(0, caretCol);
			let after = row.text.slice(caretCol);
			if (plainWidth(before) + 1 > inputW) before = truncatePlain(before, Math.max(0, inputW - 1), "");
			const avail = Math.max(0, inputW - plainWidth(before) - 1);
			if (plainWidth(after) > avail) after = truncatePlain(after, avail, "");
			if (before) segs.push({ text: before, codes: [fg(255)] });
			segs.push({ text: INPUT_CURSOR, codes: cursorCodes });
			if (after) segs.push({ text: after, codes: [fg(255)] });
		} else if (row.text) {
			segs.push({ text: row.text, codes: [fg(255)] });
		}
		out.push(fitLine(renderSegs(segs), W));
	}
	if (out.length === 0) out.push(fitLine(prompt + cursor, W));
	return out;
}

/** Last path segment of an attachment path (tolerant of both separators). */
function imageName(p: unknown): string {
	const s = clean(p);
	const parts = s.split(/[\\/]/).filter((x) => x.length > 0);
	return parts.length > 0 ? parts[parts.length - 1] : s;
}

/**
 * One line for the images queued on the next prompt, drawn directly above the
 * input rule: `📎 2 attached: a.png, b.jpg  (Ctrl+U clears)`.
 * Returns null when nothing is attached (the caller then spends no row).
 */
function renderAttachmentsLine(state: ClientState, W: number): string | null {
	const raw = state.attachments;
	const queued = Array.isArray(raw)
		? raw.filter((p) => typeof p === "string" && p.trim().length > 0)
		: [];
	if (queued.length === 0) return null;
	// Images represented inline in the prompt input as `[Pasted image]` need no
	// extra strip; any leftover attachments (e.g. after the user deleted a
	// token, or a direct state fixture) still get this one-line fallback.
	const inline = countPastedImageTokens(state.input ?? "");
	const list = queued.slice(Math.min(queued.length, inline));
	if (list.length === 0) return null;
	const n = list.length;
	const head = `${n} attached: `;
	const names = list.map(imageName).join(", ");
	const tail = "  (Ctrl+U clears)";
	// The paperclip emoji is double-width in ./format, so measure — never count chars.
	const namesBudget = Math.max(1, W - 1 - plainWidth("📎 ") - plainWidth(head));
	let namesStr = names;
	let showTail = false;
	if (plainWidth(names) + plainWidth(tail) <= namesBudget) showTail = true;
	else namesStr = truncatePlain(names, namesBudget, "…");
	const segs: Seg[] = [
		{ text: " ", codes: [] },
		{ text: "📎 ", codes: [ANSI.bold, fg(111)] },
		{ text: head, codes: [ANSI.bold, fg(255)] },
		{ text: namesStr, codes: [fg(245)] },
	];
	if (showTail) segs.push({ text: tail, codes: [fg(240)] });
	return fitLine(renderSegs(segs), W);
}

/**
 * The dim `🖼 2 images: a.png, b.jpg` line that closes a user message block when
 * the entry carries `images`. Keeps the speaker bar and the continuation indent,
 * and never exceeds the pane width (the caller pads with fitLine).
 */
function userImagesLine(images: string[], w: number, showTs: boolean): string {
	const indent = (showTs ? TS_WIDTH : 0) + 2;
	const avail = Math.max(1, w - BAR_W - indent);
	const label = `🖼 ${images.length} image${images.length === 1 ? "" : "s"}: `;
	const text = truncatePlain(label + images.map(imageName).join(", "), avail, "…");
	return renderSegs([
		{ text: BAR, codes: SPEAKER_BAR.user },
		{ text: " ".repeat(indent), codes: [] },
		{ text, codes: [ANSI.dim, fg(245)] },
	]);
}


/** `provider/model` badge for the prompt-bar bottom border (empty when unknown). */
function modelBadgeText(info?: { provider?: string; model?: string } | null): string {
	if (!info || typeof info !== "object") return "";
	const provider = oneLine(clean(info.provider ?? ""), 24).trim();
	const model = oneLine(clean(info.model ?? ""), 48).trim();
	if (provider && model) return `${provider}/${model}`;
	return model || provider;
}

/**
 * Compose one bordered line: leftCap + left + fill `─` + right + rightCap,
 * exactly W columns. When content overflows, the right side is kept (it
 * carries the model/status and send target) and the left side is truncated;
 * only when right alone cannot fit is it cut too.
 */
function composeBorder(
	leftSegs: Seg[],
	rightSegs: Seg[],
	W: number,
	leftCap: string,
	rightCap: string,
	splitCol?: number,
): string {
	const inner = Math.max(0, W - 2);
	let left = renderSegs(leftSegs);
	let right = renderSegs(rightSegs);
	let lw = strWidth(left);
	let rw = strWidth(right);
	if (lw + rw + 1 > inner) {
		if (rw + 1 <= inner) {
			const keep = inner - rw - 1;
			left = keep > 0 ? truncateAnsi(left, keep) : "";
			lw = strWidth(left);
		} else {
			left = "";
			lw = 0;
			right = inner > 1 ? truncateAnsi(right, inner - 1) : "";
			rw = strWidth(right);
		}
	}
	const fillW = Math.max(0, inner - lw - rw);
	let fillText = "─".repeat(fillW);
	if (fillW > 0 && typeof splitCol === "number") {
		// Join the conversation/map divider to the top border with a T junction
		// when the divider column falls inside the border fill (never over text).
		const offset = splitCol - (1 + lw);
		if (offset >= 0 && offset < fillW) {
			fillText = "─".repeat(offset) + "┬" + "─".repeat(fillW - offset - 1);
		}
	}
	const fill = fillW > 0 ? paint(fillText, [fg(238)]) : "";
	return fitLine(
		paint(leftCap, [fg(238)]) + left + fill + right + paint(rightCap, [fg(238)]),
		W,
	);
}

/**
 * Prompt-bar top edge joined to the outer frame with T connectors:
 * `├────────┤`. The outer side rails run down from the header top border
 * to here, then the prompt box's own sides continue to the bottom corners.
 * When `splitCol` is given, the pane divider meets this border with `┴`.
 */
function renderPromptTop(W: number, splitCol?: number): string {
	if (W <= 1) return fitLine("─", W);
	if (W === 2) return fitLine(paint("├┤", [fg(238)]), W);
	const inner = Math.max(0, W - 2);
	let fill = "─".repeat(inner);
	if (typeof splitCol === "number" && splitCol >= 1 && splitCol <= inner) {
		const offset = splitCol - 1;
		fill = "─".repeat(offset) + "┴" + "─".repeat(inner - offset - 1);
	}
	return fitLine(paint("├" + fill + "┤", [fg(238)]), W);
}

/** Split geometry shared by the frame body and its pane-divider connectors. */
function paneSplit(W: number, boxedPrompt: boolean): {
	innerW: number;
	leftW: number;
	rightW: number;
	dividerCol: number;
} {
	const innerW = boxedPrompt ? Math.max(1, W - 2) : W;
	const leftW = Math.max(
		1,
		Math.min(innerW - 1, Math.floor(W * CONVERSATION_SPLIT) - (boxedPrompt ? 2 : 0)),
	);
	const rightW = Math.max(1, innerW - 1 - leftW);
	return { innerW, leftW, rightW, dividerCol: boxedPrompt ? 1 + leftW : leftW };
}

/** Wrap a width-(W-2) body row between the outer frame's side rails. */
function frameBodyRow(line: string, W: number): string {
	if (W <= 2) return fitLine(line, W);
	const rail = paint("│", [fg(238)]);
	return fitLine(rail + line + rail, W);
}

/** Wrap a width-(W-4) dialog row inside the outer frame with one-cell inset. */
function frameInsetRow(line: string, W: number): string {
	if (W <= 4) return fitLine(line, W);
	return fitLine(paint("│ ", [fg(238)]) + line + paint(" │", [fg(238)]), W);
}

/** Frame already-width-exact input rows inside the prompt bar's side borders. */
function frameInputLines(lines: string[], W: number): string[] {
	const left = paint("│ ", [fg(238)]);
	const right = paint(" │", [fg(238)]);
	return lines.map((line) => fitLine(left + line + right, W));
}

/**
 * Bottom edge of the prompt bar (also the footer row): `╰─ hints ─── model ─╯`.
 * Carries the concise key hints on the left and `send → TO · provider/model`
 * on the right; banners and the disconnected state take over the same row.
 * `boxed=false` is the degenerate tiny-height path (H <= 3) with plain rows.
 */
function renderFooter(state: ClientState, W: number, boxed = false): string {
	const badge = modelBadgeText(state.modelInfo);
	// Colored bottom-border row for banners / disconnected state: the whole row
	// keeps the alert background and the closing corner sits at column W.
	const alertBorder = (leftSegs: Seg[], base: string): string => {
		const code = [ANSI.bold, fg(231)];
		const left = renderSegs(leftSegs, base);
		const right = renderSegs([{ text: "─╯", codes: code }], base);
		const fillW = Math.max(0, W - strWidth(left) - strWidth(right));
		const fill = fillW > 0 ? renderSegs([{ text: "─".repeat(fillW), codes: [fg(238)] }], base) : "";
		return fitLine(left + fill + right, W);
	};
	// Banner takes over the footer line when present (colored by level).
	if (state.banner) {
		const isErr = state.banner.level === "error";
		const base = isErr ? bg(95) : bg(237);
		const icon = isErr ? "✕" : "●";
		const text = oneLine(clean(state.banner.text ?? ""), Math.max(1, W - (boxed ? 4 : 4)));
		const code = [ANSI.bold, fg(231)];
		if (boxed) {
			const alertText = oneLine(clean(state.banner.text ?? ""), Math.max(1, W - 13));
			return alertBorder(
				[
					{ text: "╰─ ", codes: code },
					{ text: icon, codes: code },
					{ text: " ", codes: [] },
					{ text: alertText, codes: code },
					{ text: " ", codes: [] },
				],
				base,
			);
		}
		const segs: Seg[] = [
			{ text: " ", codes: [] },
			{ text: icon, codes: code },
			{ text: " ", codes: [] },
			{ text: text, codes: code },
		];
		return fitLine(renderSegs(segs, base), W);
	}

	if (!state.connected) {
		const base = bg(95);
		if (boxed) {
			const tailRoom = Math.max(0, W - 21);
			const tailText =
				tailRoom > 0 ? truncatePlain("· daemon unreachable — waiting for reconnect", tailRoom) : "";
			return alertBorder(
				[
					{ text: "╰─ ", codes: [ANSI.bold, fg(231)] },
					{ text: "○", codes: [ANSI.bold, fg(231)] },
					{ text: " DISCONNECTED ", codes: [ANSI.bold, fg(231)] },
					{ text: tailText, codes: [fg(252)] },
					{ text: tailText ? " " : "", codes: [] },
				],
				base,
			);
		}
		const segs: Seg[] = [
			{ text: " ", codes: [] },
			{ text: "○", codes: [ANSI.bold, fg(231)] },
			{ text: " DISCONNECTED ", codes: [ANSI.bold, fg(231)] },
			{ text: "· daemon unreachable — waiting for reconnect ", codes: [fg(252)] },
		];
		return fitLine(renderSegs(segs, base), W);
	}

	// Clean footer: the three hints people actually reach for, plus the send
	// target and the active model badge. Scroll keys, quit and the rest live in
	// /help and HELP_TEXT.
	const hints: Seg[] = [
		{ text: "Tab", codes: [ANSI.bold, fg(250)] },
		{ text: " switch", codes: [fg(242)] },
		{ text: " · ", codes: [fg(242)] },
		{ text: "^T", codes: [ANSI.bold, fg(250)] },
		{ text: " details", codes: [fg(242)] },
		{ text: " · ", codes: [fg(242)] },
		{ text: "/help", codes: [ANSI.bold, fg(250)] },
	];
	const rightSegs: Seg[] = [{ text: " send → TO", codes: [ANSI.bold, fg(108)] }];
	if (badge) rightSegs.push({ text: ` · ${badge}`, codes: [ANSI.bold, fg(110)] });

	if (!boxed) {
		const left = renderSegs([{ text: " ", codes: [] }, ...hints, { text: " ", codes: [] }]);
		const right = renderSegs([...rightSegs, { text: " ", codes: [] }]);
		return fitLine(twoSides(left, right, W, false), W);
	}
	const leftSegs: Seg[] = [
		{ text: "─ ", codes: [fg(238)] },
		...hints,
		{ text: " ", codes: [] },
	];
	const borderRight: Seg[] = [
		...rightSegs,
		{ text: " ", codes: [] },
		{ text: "─", codes: [fg(238)] },
	];
	return composeBorder(leftSegs, borderRight, W, "╰", "╯");
}

// ---------------------------------------------------------------------------
// Slash-command palette (autocomplete while typing `/…`)
// ---------------------------------------------------------------------------

function fullWidthLine(segs: Seg[], base: string, W: number): string {
	if (W <= 0) return "";
	const rendered = renderSegs(segs, base);
	const w = strWidth(rendered);
	const padded = w < W ? rendered + " ".repeat(W - w) + RESET : rendered;
	return fitLine(padded, W);
}

function renderCommandPalette(state: ClientState, W: number, rows: number): string[] {
	if (W <= 0 || rows <= 0) return [];
	const pal = state.palette;
	const items = Array.isArray(pal?.items) ? pal!.items : [];
	const selected = items.length ? Math.max(0, Math.min(items.length - 1, Math.floor(pal?.selected ?? 0))) : 0;
	const countText = items.length ? `${selected + 1}/${items.length}` : "0";
	const out: string[] = [];

	// Softer bordered dialog matching the model picker and the prompt bar:
	//   ╭─ ◆ COMMANDS ───────────────────────────╮
	//   │ ▸ /maxagents [N]  Show or set …        │
	//   ╰─ ↑/↓ select · Tab complete · Enter …  N/M ─╯
	const titleSegs: Seg[] = [
		{ text: "─ ", codes: [fg(238)] },
		{ text: "◆", codes: [ANSI.bold, fg(110)] },
		{ text: " COMMANDS ", codes: [ANSI.bold, fg(110)] },
	];
	out.push(composeBorder(titleSegs, [], W, "╭", "╮"));

	const itemRows = Math.max(1, rows - 2);
	if (items.length === 0) {
		out.push(
			boxContentRow(
				[{ text: "  No matching commands — press Esc to clear", codes: [fg(242), ANSI.italic] }],
				"",
				W,
			),
		);
		for (let i = 1; i < itemRows; i++) out.push(boxContentRow([], "", W));
	} else {
		const start =
			items.length <= itemRows
				? 0
				: Math.max(0, Math.min(items.length - itemRows, selected - Math.floor(itemRows / 2)));
		const end = Math.min(items.length, start + itemRows);
		const contentW = Math.max(0, W - 6);
		const usageW = Math.min(28, Math.max(12, Math.floor(contentW * 0.27)));
		const descW = contentW - usageW - 2;
		for (let i = start; i < end; i++) {
			const item = items[i]!;
			const isSel = i === selected;
			const base = isSel ? bg(236) : "";
			const usageText = truncatePlain(clean(item.usage ?? `/${item.name}`), usageW);
			const segs: Seg[] = [
				{ text: isSel ? "▸ " : "  ", codes: [ANSI.bold, fg(isSel ? 111 : 240)] },
				{ text: usageText, codes: [ANSI.bold, fg(isSel ? 231 : 110)] },
			];
			if (descW >= 8) {
				const descText = truncatePlain(clean(item.description ?? ""), descW);
				segs.push({ text: "  ", codes: [] });
				segs.push({ text: descText, codes: [isSel ? fg(252) : fg(244)] });
			}
			out.push(boxContentRow(segs, base, W));
		}
		for (let k = end - start; k < itemRows; k++) out.push(boxContentRow([], "", W));
	}

	const hintSegs: Seg[] = [
		{ text: "─ ", codes: [fg(238)] },
		{ text: "↑/↓ select · Tab complete · Enter run · Esc close ", codes: [fg(242)] },
	];
	const countSegs: Seg[] = [
		{ text: ` ${countText} `, codes: [ANSI.bold, fg(110)] },
		{ text: "─", codes: [fg(238)] },
	];
	out.push(composeBorder(hintSegs, countSegs, W, "╰", "╯"));
	return out.slice(0, rows);
}

// ---------------------------------------------------------------------------
// OpenCode-style model picker dialog
// ---------------------------------------------------------------------------

/** One row inside the picker dialog's side borders, padded to exact width W. */
function boxContentRow(segs: Seg[], base: string, W: number): string {
	const innerW = Math.max(0, W - 4);
	let used = 0;
	const fitted: Seg[] = [];
	for (const s of segs) {
		const text = String(s?.text ?? "");
		if (!text) continue;
		const sw = plainWidth(text);
		if (used + sw <= innerW) {
			fitted.push({ text, codes: Array.isArray(s.codes) ? s.codes : [] });
			used += sw;
			continue;
		}
		const room = innerW - used;
		if (room > 0) {
			const t = truncatePlain(text, room);
			fitted.push({ text: t, codes: Array.isArray(s.codes) ? s.codes : [] });
			used += plainWidth(t);
		}
		break;
	}
	const pad = " ".repeat(Math.max(0, innerW - used));
	return fullWidthLine(
		[
			{ text: "│ ", codes: [fg(238)] },
			...fitted,
			{ text: pad + " ", codes: [] },
			{ text: "│", codes: [fg(238)] },
		],
		base,
		W,
	);
}

/**
 * The searchable model dialog (inspired by OpenCode's model picker): a rounded
 * panel above the prompt bar with a title/search border, one row per
 * provider/model (`provider/model` with the active one marked `● … active`),
 * a windowed selection with full-width highlight, and a bottom hint border with
 * the visible position count. Exactly `rows` lines, every line W columns.
 */
function renderModelPicker(state: ClientState, W: number, rows: number): string[] {
	const picker = state.modelPicker;
	if (!picker || rows <= 0 || W <= 0) return [];
	const visible = visibleModelItems(picker);
	const selected = clampModelPickerSelection(picker);
	const query = oneLine(clean(picker.query ?? ""), 40).trim();
	const out: string[] = [];

	const titleSegs: Seg[] = [
		{ text: "─ ", codes: [fg(238)] },
		{ text: "Select model", codes: [ANSI.bold, fg(110)] },
		{ text: " ", codes: [] },
	];
	const searchSegs: Seg[] = [
		{ text: query ? ` search: ${query} ` : " search… ", codes: [query ? fg(255) : fg(240)] },
		{ text: "─", codes: [fg(238)] },
	];
	const titleW = titleSegs.reduce((a, s) => a + plainWidth(s.text), 0);
	const searchW = searchSegs.reduce((a, s) => a + plainWidth(s.text), 0);
	// On narrow panes keep the full "Select model" title and drop the search hint
	// rather than truncating the title.
	out.push(composeBorder(titleSegs, titleW + searchW + 1 <= W - 2 ? searchSegs : [], W, "╭", "╮"));

	const itemRows = Math.max(1, rows - 2);
	if (visible.length === 0) {
		out.push(
			boxContentRow(
				[
					{
						text: query ? `  no models match "${query}"` : "  no models available",
						codes: [fg(244), ANSI.italic],
					},
				],
				"",
				W,
			),
		);
		for (let i = 1; i < itemRows; i++) out.push(boxContentRow([], "", W));
	} else {
		const start = Math.max(
			0,
			Math.min(Math.max(0, visible.length - itemRows), selected - Math.floor(itemRows / 2)),
		);
		const shown = visible.slice(start, start + itemRows);
		const providerCap = Math.max(4, Math.min(18, Math.floor(W / 4)));
		for (let k = 0; k < shown.length; k++) {
			const item = shown[k]!;
			const isSel = start + k === selected;
			const base = isSel ? bg(236) : "";
			const providerTxt = truncatePlain(clean(item.provider), providerCap);
			const segs: Seg[] = [
				{ text: isSel ? "▸ " : "  ", codes: [ANSI.bold, fg(isSel ? 111 : 240)] },
				{ text: item.active ? "● " : "  ", codes: [ANSI.bold, fg(item.active ? 108 : 240)] },
				{ text: providerTxt, codes: [fg(isSel ? 245 : 242)] },
				{ text: "/", codes: [fg(240)] },
				{ text: clean(item.model), codes: [ANSI.bold, fg(isSel ? 231 : 255)] },
			];
			if (item.active) segs.push({ text: "  active", codes: [fg(108)] });
			else if (item.source) segs.push({ text: `  ${item.source}`, codes: [fg(240)] });
			out.push(boxContentRow(segs, base, W));
		}
		for (let k = shown.length; k < itemRows; k++) out.push(boxContentRow([], "", W));
	}

	const total = visible.length;
	const pos = total ? `${selected + 1}/${total}` : "0/0";
	const hintText =
		W >= 72 ? "↑↓ select · Enter switch · type to search · Esc close" : "↑↓ · Enter · Esc";
	const hintSegs: Seg[] = [
		{ text: "─ ", codes: [fg(238)] },
		{ text: `${hintText} `, codes: [fg(242)] },
	];
	const countSegs: Seg[] = [
		{ text: ` ${pos} `, codes: [ANSI.bold, fg(110)] },
		{ text: "─", codes: [fg(238)] },
	];
	out.push(composeBorder(hintSegs, countSegs, W, "╰", "╯"));
	return out.slice(0, rows);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Render a full TUI frame. Pure and deterministic: depends only on `state`,
 * `width` and `height` (animation comes from `state.tick`).
 *
 * Returns exactly `height` lines joined by "\n" (no trailing newline); each
 * line has display width exactly `width` and ends with an SGR reset.
 */
/**
 * True when Ctrl+A has expanded the AGENT MAP to the whole body. Read
 * defensively so a state without the field (an older caller, a test fixture)
 * simply means "off".
 */
function isMapFullscreen(state: ClientState): boolean {
	return (state as ClientState & { mapFullscreen?: boolean }).mapFullscreen === true;
}

export function renderFrame(state: ClientState, width: number, height: number): string {
	const W = Math.max(1, Math.floor(Number.isFinite(width) ? width : 80));
	const H = Math.max(0, Math.floor(Number.isFinite(height) ? height : 24));
	if (H <= 0) return "";

	// Complete soft frame: the header's rounded top border flows into side rails
	// (`│`) that enclose the body, attach strip, dialogs and prompt box, then meet
	// the prompt bar's top border at T connectors (`├ … ┤`). Degenerate tiny frames
	// fall back to plain rows so H <= 3 stays sane.
	const boxedPrompt = H >= 4 && W >= 12;
	const innerW = boxedPrompt ? Math.max(1, W - 2) : W;
	// The conversation/map divider exists only in the wide, non-fullscreen body.
	// Its column gets T junctions on both horizontal borders so it joins the frame.
	const fullscreen = isMapFullscreen(state);
	const split = !fullscreen && W >= 30 && H >= 5 ? paneSplit(W, boxedPrompt) : null;
	const splitCol = split?.dividerCol;
	const inputW = boxedPrompt ? Math.max(1, W - 4) : W;
	const inputLinesRaw = renderInputLines(state, inputW);
	const inputLines = boxedPrompt ? frameInputLines(inputLinesRaw, W) : inputLinesRaw;
	// Degenerate tiny heights show only the newest (cursor-bearing) input line.
	const tailInput = inputLines[inputLines.length - 1] ?? fitLine("", W);
	// Pending image attachments: ONE line directly above the input rule. It is
	// paid for out of the body budget below, so the frame stays exactly H lines.
	const attachRaw = renderAttachmentsLine(state, innerW);
	const attachLine = attachRaw ? (boxedPrompt ? frameBodyRow(attachRaw, W) : attachRaw) : null;
	const attachH = attachLine ? 1 : 0;

	const lines: string[] = [renderHeader(state, W, splitCol)];
	if (H === 1) return lines.join("\n");
	if (H === 2) {
		lines.push(tailInput);
		return lines.join("\n");
	}
	if (H === 3) {
		lines.push(tailInput);
		lines.push(renderFooter(state, W, false));
		return lines.join("\n");
	}
	if (H === 4) {
		lines.push(boxedPrompt ? renderPromptTop(W) : renderRule(W));
		lines.push(tailInput);
		lines.push(renderFooter(state, W, boxedPrompt));
		return lines.join("\n");
	}

	// ---- vertical budget: header(1) + top border(1) + bottom border/footer(1)
	//      + input + palette/picker + body
	const chromeH = 3;
	// The wrapped input may take up to INPUT_MAX_LINES rows, but always leave at
	// least one body row for the panes.
	const inputH = Math.max(1, Math.min(inputLines.length, Math.max(1, H - chromeH - attachH - 1)));
	const shownInput = inputLines.slice(inputLines.length - inputH);

	// Model picker dialog (OpenCode-style) sits directly above the prompt bar,
	// taking rows out of the body budget; the command palette is closed while it is open.
	let modelPickerH = 0;
	if (state.modelPicker && H >= 10) {
		const visibleCount = visibleModelItems(state.modelPicker).length;
		const wanted = 2 + Math.max(1, Math.min(visibleCount || 1, 8));
		const maxPick = Math.max(4, Math.min(12, H - chromeH - inputH - attachH - 2));
		modelPickerH = Math.min(wanted, maxPick);
	}
	// Slash-command palette sits directly above the input line, reducing body height.
	let paletteH = 0;
	if (state.palette && !state.modelPicker && H >= 10) {
		const itemCount = Array.isArray(state.palette.items) ? state.palette.items.length : 0;
		const wanted = 2 + Math.max(1, itemCount);
		// Show the whole command list when there is room (up to 12 rows incl. borders); otherwise scroll.
		const maxPal = Math.max(4, Math.min(12, H - chromeH - inputH - attachH - 2));
		paletteH = Math.min(wanted, maxPal);
	}
	const bodyH = Math.max(0, H - chromeH - inputH - paletteH - modelPickerH - attachH);

	if (fullscreen) {
		// Ctrl+A: the AGENT MAP takes the entire body — no conversation pane, no
		// divider, and no ROUND TABLE feed. Header, rails/input/footer and palette
		// keep their rows, so the frame is still exactly H lines of W columns.
		for (const l of renderRightPane(state, innerW, bodyH, true)) {
			lines.push(boxedPrompt ? frameBodyRow(l, W) : l);
		}
	} else if (W < 30) {
		// Very narrow terminal: stack the map pane above the conversation.
		const rightH = bodyH >= 2 ? Math.max(1, Math.floor(bodyH * 0.55)) : 0;
		const leftH = bodyH - rightH;
		for (const l of renderRightPane(state, innerW, rightH)) {
			lines.push(boxedPrompt ? frameBodyRow(l, W) : l);
		}
		for (const l of renderConversationPane(state, innerW, leftH)) {
			lines.push(boxedPrompt ? frameBodyRow(l, W) : l);
		}
	} else {
		// Keep the right pane's historical width by taking the two frame columns
		// out of the conversation pane (otherwise narrow maps lose a column).
		const cols = split ?? paneSplit(W, boxedPrompt);
		const left = renderConversationPane(state, cols.leftW, bodyH);
		const right = renderRightPane(state, cols.rightW, bodyH);
		const divider = paint("│", [fg(238)]);
		for (let i = 0; i < bodyH; i++) {
			const l = left[i] ?? fitLine("", cols.leftW);
			const r = right[i] ?? fitLine("", cols.rightW);
			const row = l + divider + r;
			lines.push(boxedPrompt ? frameBodyRow(row, W) : row);
		}
	}

	if (paletteH > 0) {
		const dialogW = boxedPrompt ? Math.max(1, W - 4) : W;
		for (const l of renderCommandPalette(state, dialogW, paletteH)) {
			lines.push(boxedPrompt ? frameInsetRow(l, W) : l);
		}
	}
	if (modelPickerH > 0) {
		const dialogW = boxedPrompt ? Math.max(1, W - 4) : W;
		for (const l of renderModelPicker(state, dialogW, modelPickerH)) {
			lines.push(boxedPrompt ? frameInsetRow(l, W) : l);
		}
	}
	if (attachLine) lines.push(attachLine);
	lines.push(boxedPrompt ? renderPromptTop(W, splitCol) : renderRule(W));
	for (const l of shownInput) lines.push(l);
	lines.push(renderFooter(state, W, boxedPrompt));

	// Safety net: guarantees exactly `H` lines and exact widths at every size.
	while (lines.length < H) lines.push(fitLine("", W));
	return lines.slice(0, H).join("\n");
}
