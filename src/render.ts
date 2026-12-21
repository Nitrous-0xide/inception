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
 * Right pane: ONE `◆ AGENT MAP` section — the BOXED GENEALOGY CHART (a box per
 * agent drawn with `┌ ┐ └ ┘ ─ │ ┬ ┴`, one horizontal band per generation, root
 * at the top, orthogonal connector rows between the bands, `⇄ peer` on a
 * talking sender's row) — above the bottom-anchored `◆ ROUND TABLE` section.
 * The same chart is the map in full screen (Ctrl+A) too; it is the ONLY map
 * renderer. Rows come from `renderFamilyTree()` in ./mapview, which is pure
 * layout; this module colours the role-tagged spans, applies the selection
 * (box frame in `accent` + bold, `selectionBg` band on the box's rows) and
 * talking (`talkingBg()`) backgrounds and pads every row. There is no `▸ `
 * caret on a map row any more — it would shift the box frame.
 *
 * Narrow terminals (< 30 cols) stack the map pane above the conversation.
 * The renderer never reads the clock: animation is driven purely by
 * `state.tick`, so the same state renders the same frame.
 */

import type {
	AgentSnapshot,
	AgentStatus,
	ClientState,
	LinkState,
	LogEntry,
	PendingStream,
	ThemePickerItem,
	ThemePickerState,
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
import { renderFamilyTree, type MapRow, type MapSpan } from "./mapview";
import { clampModelPickerSelection, visibleModelItems } from "./modelpick";
import { renderMenu, type MenuRoles } from "./menu";
import { DEFAULT_THEME_ID, getTheme, resolveThemeId, type Theme, type ThemeRoles } from "./theme";

/**
 * Resolve the active theme from a ClientState.
 *
 * This is the ONE place the renderer asks "which palette am I drawing in".
 * `resolveThemeId`/`getTheme` never throw: an absent, empty or unknown
 * `state.theme` falls back to DEFAULT_THEME_ID (`midnight`), whose roles are
 * the legacy literals this file used to hard-code, so a user who never runs
 * `/theme` sees the identical frame.
 */
export function stateTheme(state?: ClientState | null): Theme {
	return getTheme(resolveThemeId(state?.theme));
}

/** Convenience: just the role bag for a state (what most drawing code wants). */
export function stateRoles(state?: ClientState | null): ThemeRoles {
	return stateTheme(state).roles;
}

/**
 * True while the agent system is busy — the gate for the border animation
 * (src/borderfx.ts). Work is in flight when any agent is `running` (an agent
 * waiting for a free slot is `queued`, so that covers the queue too) or when a
 * streaming assistant reply has pending content. Idle, error and cancelled
 * frames keep the plain, undecorated border.
 */
export function isWorkingState(state: ClientState): boolean {
	if (Object.values(state.agents ?? {}).some((a) => a.status === "running" || a.status === "queued")) {
		return true;
	}
	return Object.values(state.pending ?? {}).some(
		(p) => (p?.content ?? "").length > 0 || (p?.reasoning ?? "").length > 0,
	);
}

// Trail colours for the border animation stay a fixed de-saturated blue ramp
// (BORDER_FX_COLORS: 39 → 19, brightest leading square first) in every theme.
// Deliberately NOT the theme's `layer` ramp: those are agent-identity colours,
// so reusing them would read as "this border cell is agent L3". The border
// redraw exists to signal activity, so it gets its own blue everywhere.

/**
 * True when the resolved theme is the legacy default. Colour plumbing uses this
 * to keep the default frame byte-identical to the pre-theme output.
 */
export function isDefaultTheme(state?: ClientState | null): boolean {
	return stateTheme(state).id === DEFAULT_THEME_ID;
}
import { countPastedImageTokens } from "./paste";
import { decorateFrameBorder } from "./borderfx";

// ---------------------------------------------------------------------------
// Palette, layout constants & small helpers
// ---------------------------------------------------------------------------

const RESET = ANSI.reset;

/**
 * The role bag the internal drawing helpers colour from.
 *
 * `renderFrame` resolves the active theme ONCE (via `stateRoles(state)`) and
 * publishes it here for the duration of the call, restoring the previous bag
 * in a `finally` so a throw cannot leak a stale palette into the next frame.
 * Outside `renderFrame` (a direct call to an exported helper such as
 * `contextGauge` or `renderInputLines` in a unit test) it holds the DEFAULT
 * theme's roles, so single-helper calls keep producing the default numbers.
 *
 * Why a module-level variable rather than a parameter: ~30 internal helpers
 * draw colour, and several of them (`layerColor`, `statusColor`,
 * `mapSpanCodes`, `blockLines`' callers …) are reached from code paths that
 * carry no options bag. Threading one bag keeps every helper's signature — and
 * every existing call site — untouched, and `renderFrame` is (and stays) a pure
 * function of its arguments: the value is written and restored inside the call.
 */
let CURRENT_ROLES: ThemeRoles = getTheme(DEFAULT_THEME_ID).roles;

/**
 * Id of the theme whose roles are published in `CURRENT_ROLES`. Kept beside the
 * bag because memos (the per-entry line cache, the pending-lines memo) must key
 * on the theme IDENTITY: two themes can share a role value, and a `/theme`
 * switch must invalidate a cached row even when only one role moved.
 */
let CURRENT_THEME_ID: string = DEFAULT_THEME_ID;

/** The theme id the current render is colouring for (never throws). */
function currentThemeId(): string {
	return CURRENT_THEME_ID;
}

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
 *
 * The ramp lives in the theme (`roles.layer`) so `/theme` recolours agent
 * identity along with everything else. Midnight's ramp is the legacy
 * [255, 111, 110, 109, 103, 60], so the default frame is unchanged.
 */
/** Defensive last resort if a hand-made roles object carries no usable ramp. */
const FALLBACK_LAYER_RAMP: readonly number[] = [255, 111, 110, 109, 103, 60];

function layerRamp(): readonly number[] {
	const ramp = CURRENT_ROLES?.layer;
	return Array.isArray(ramp) && ramp.length > 0 ? ramp : FALLBACK_LAYER_RAMP;
}

function layerColor(layer: number): number {
	const ramp = layerRamp();
	if (!Number.isFinite(layer) || layer < 0) return CURRENT_ROLES.muted;
	return ramp[Math.floor(layer)] ?? ramp[ramp.length - 1] ?? 60;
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

/**
 * The brand-mark colour ramp: the two accent tones of the active theme, walked
 * by the header cat face (`cycleColor(tick, logoRamp())`) and used as the two
 * tones of the travelling link dot below.
 *
 * In the default theme this is EXACTLY `LOGO_PINK` = [110, 111, 109, 103], which
 * is the slate layer ramp without its L0 white and its L5 tail in that order
 * (ramp[2], ramp[1], ramp[3], ramp[4]) — so the header mark is byte-identical
 * to before while following `/theme`. `src/logo.ts` keeps exporting LOGO_PINK
 * (it is test-pinned and map-view-free), and it is the fallback if a hand-made
 * role bag carries no usable ramp.
 */
function logoRamp(): readonly number[] {
	const ramp = layerRamp();
	if (ramp.length >= 5) return [ramp[2]!, ramp[1]!, ramp[3]!, ramp[4]!];
	return LOGO_PINK;
}

/** First tone of the brand ramp — a safe number even for a degenerate ramp. */
function logoTone(i: number): number {
	const ramp = logoRamp();
	return ramp[i] ?? ramp[0] ?? CURRENT_ROLES.accent;
}
/** Steady colour of the live streaming cursor (no blink, no tick dependence). */
function streamCursorColor(): number {
	return CURRENT_ROLES.accent;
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
	if (colors.length === 0) return CURRENT_ROLES.muted;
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
			return CURRENT_ROLES.ok;
		case "queued":
			return CURRENT_ROLES.warn;
		case "error":
			return CURRENT_ROLES.error;
		case "cancelled":
			return CURRENT_ROLES.muted;
		case "idle":
		default:
			// `idle` has no semantic role: it is the neutral grey sitting between
			// `muted` (244) and `faint` (240), one step lighter than a hint. There
			// is no theme slot for "between muted and faint", so it is derived
			// from the theme's own ramp instead of being a second hard-coded grey.
			return idleGrey();
	}
}

/**
 * The neutral grey of an `idle` agent. Derived from the active theme so it
 * tracks the palette: the default theme's 245 (one step below `muted` 244) is
 * what the legacy literal was, and a light theme gets a dark neutral instead of
 * a near-white one.
 */
function idleGrey(): number {
	// 245 = muted + 1 on midnight; clamped to the SGR range, not the grey ramp
	// (see greyStep — sunset/forest/violet/amber/daylight do not live on it).
	return greyStep(CURRENT_ROLES.muted, 1);
}

/**
 * ---------------------------------------------------------------------------
 * DERIVED GREYS — the handful of literals in src/render.ts that have NO theme
 * role and never will, because they are not colours in their own right: they
 * are "one step off" a real role, used for hints and secondary chrome.
 *
 * Each one is expressed as an OFFSET from the theme's own greys, so `/theme`
 * still moves them (a light theme gets its greys, not the dark theme's) while
 * the default theme reproduces the legacy numbers exactly:
 *   hintGrey()    242 = muted   - 2  · footer / label hints, level chips
 *   hintKeyGrey() 250 = textDim - 5  · key caps ("Tab", "^T", "/help")
 *   taskGrey()    243 = muted   - 1  · an idle/cancelled task row (italic)
 *   talkingBg()   235 = selectionBg - 1 · the map's "talking" row background
 * Every offset is clamped to the valid SGR foreground range (16..255) — NOT to
 * the 232..255 grey ramp, which only midnight and mono live on — so a hand-made
 * role bag cannot produce an out-of-range SGR and a mid-grey theme keeps its
 * greys distinct instead of collapsing five helpers onto 232.
 * ---------------------------------------------------------------------------
 */
function greyStep(base: number, offset: number): number {
	const b = Number.isFinite(base) ? base : 244;
	// Clamp to the valid SGR foreground range (16..255), NOT to the 232-255 grey
	// ramp: only midnight/mono live on that ramp. sunset's `muted` is 180 and
	// forest's is 145, so a 232 floor collapsed idleGrey/hintGrey/hintKeyGrey/
	// taskGrey/talkingBg to one indistinguishable 232 on 5 of the 7 themes.
	// (midnight is untouched by the lower floor: its offsets all land >= 235.)
	return Math.max(16, Math.min(255, Math.floor(b) + offset));
}

/** Secondary hint text / level chips: two steps below `muted` (242 in midnight). */
function hintGrey(): number {
	return greyStep(CURRENT_ROLES.muted, -2);
}

/** Key-cap labels in the footer hint rail: five below `textDim` (250 in midnight). */
function hintKeyGrey(): number {
	if (lightInk()) return CURRENT_ROLES.text;
	return greyStep(CURRENT_ROLES.textDim, -5);
}

/** An idle/cancelled row's italic text: one below `muted` (243 in midnight). */
function taskGrey(): number {
	return greyStep(CURRENT_ROLES.muted, -1);
}

/** The round map's "currently talking" row background: one below `selectionBg`. */
function talkingBg(): number {
	return greyStep(CURRENT_ROLES.selectionBg, -1);
}

/**
 * ---------------------------------------------------------------------------
 * PANEL BACKGROUNDS — the two full-row backgrounds in src/render.ts (the footer
 * banner band and the DISCONNECTED band). `ThemeRoles` has no background role
 * for either and, by TO ruling, will not get one: a new role would be 7 themes'
 * worth of untested numbers, while a DERIVED value cannot drift between themes
 * because it is computed from the role that IS tested.
 *
 * The derivation needs the actual colour behind a palette index, so these two
 * helpers are the only place in src/render.ts that knows the xterm-256 layout.
 * ---------------------------------------------------------------------------
 */

/** The 6x6x6 colour cube's channel steps (indices 16..231). */
const CUBE_STEPS = [0, 95, 135, 175, 215, 255] as const;

/** 256-colour palette index -> 24-bit RGB. */
function paletteRgb(index: number): [number, number, number] {
	const c = Math.max(0, Math.min(255, Math.floor(Number.isFinite(index) ? index : 0)));
	if (c >= 232) {
		// 232..255 is the 24-step grey ramp: 8, 18, ... 238.
		const v = 8 + 10 * (c - 232);
		return [v, v, v];
	}
	if (c >= 16) {
		const cube = c - 16;
		const r = Math.floor(cube / 36);
		const g = Math.floor((cube % 36) / 6);
		const b = cube % 6;
		return [CUBE_STEPS[r]!, CUBE_STEPS[g]!, CUBE_STEPS[b]!];
	}
	// 0..15 are the terminal's own palette; treat as black (never used as a bg).
	return [0, 0, 0];
}

/** Nearest cube channel step, so a darkened RGB maps back onto the cube. */
function snapCubeStep(v: number): number {
	let best: number = CUBE_STEPS[0]!;
	let bestD = Infinity;
	for (const s of CUBE_STEPS) {
		const d = Math.abs(s - v);
		if (d < bestD) {
			bestD = d;
			best = s;
		}
	}
	return best;
}

/** RGB -> 256-colour cube index (16..231). */
function cubeIndex(rgb: [number, number, number]): number {
	const r = CUBE_STEPS.indexOf(snapCubeStep(rgb[0]) as (typeof CUBE_STEPS)[number]);
	const g = CUBE_STEPS.indexOf(snapCubeStep(rgb[1]) as (typeof CUBE_STEPS)[number]);
	const b = CUBE_STEPS.indexOf(snapCubeStep(rgb[2]) as (typeof CUBE_STEPS)[number]);
	return 16 + 36 * r + 6 * g + b;
}

/**
 * The ERROR band background: the theme's `error` role darkened to 60% and
 * snapped back onto the cube. Midnight `error` 167 = (215,95,95) -> (129,57,57)
 * -> (135,95,95) = 95, the legacy band. A theme with a red `error` gets a dark
 * red band, a theme with a grayscale `error` (mono) a dark grey one.
 *
 * The DISCONNECTED band uses the same background: "the daemon is gone" is an
 * error state, so it must read as one in every theme.
 */
function errorPanelBg(): number {
	const [r, g, b] = paletteRgb(CURRENT_ROLES.error);
	return cubeIndex([r * 0.6, g * 0.6, b * 0.6]);
}

/**
 * The INFO banner band: a NEUTRAL, one palette step above the theme's
 * `selectionBg` (midnight 236 -> 237, the legacy band). An informational banner
 * is not an alarm, so it takes the theme's neutral chrome rather than a hue.
 *
 * Routed through `greyStep` rather than a hand-rolled clamp, so there is ONE
 * clamp in this file: the old local `Math.max(232, ...)` floor forced daylight
 * (selectionBg 153) onto 232 and made its banner unreadable.
 */
function infoPanelBg(): number {
	return greyStep(CURRENT_ROLES.selectionBg, 1);
}

/**
 * WCAG relative luminance of a 256-colour palette index (0 = black, 1 = white).
 * Decoded with the same `paletteRgb` the panel backgrounds use — there is no
 * second palette decoder in this file.
 */
function relativeLuminance(index: number): number {
	const [r, g, b] = paletteRgb(index);
	const lin = (v: number): number => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio between two palette indices (1 = identical, 21 = b/w). */
function contrastRatio(a: number, b: number): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	const hi = Math.max(la, lb);
	const lo = Math.min(la, lb);
	return (hi + 0.05) / (lo + 0.05);
}

/**
 * The ink for a full-width banner band: whichever of the theme's `selectionFg`
 * / `selectionBg` reads better ON that band.
 *
 * `selectionFg` is the ink for a selected row, and a band is not a selected
 * row: in a LIGHT theme (daylight) the bands are still dark, so the near-black
 * `selectionFg` 233 on band 52 has a contrast of 1.33 — invisible. Deriving the
 * ink from measured contrast fixes that without a light/dark flag on the
 * registry (there isn't one) and without a per-theme table: midnight keeps
 * `selectionFg` (5.48 / 11.37), daylight picks `selectionFg` on its light info
 * band and `selectionBg` on its dark error band, and the worst pair in the
 * registry is mono's error band at 3.10, which still clears the 3.0 floor for
 * bold/large text.
 */
function bandInk(band: number): number {
	const fgIdx = CURRENT_ROLES.selectionFg;
	const bgIdx = CURRENT_ROLES.selectionBg;
	return contrastRatio(fgIdx, band) >= contrastRatio(bgIdx, band) ? fgIdx : bgIdx;
}

/** The WCAG floor for bold / large text — what a banner band must clear. */
const BAND_MIN_CONTRAST = 3.0;

/**
 * `preferred` if it reads on `band`, otherwise the band's derived ink.
 *
 * The banner's secondary tail ("· daemon unreachable — waiting for reconnect")
 * is drawn in the theme's `text` role, which is correct in six themes (midnight
 * 252 on band 95 = 3.55) but invisible in daylight (235 on 52 = 1.07, because
 * a light theme's body text is near-black). Rather than swap every theme to a
 * derived ink — which would repaint midnight's tail from 252 to 231 — this
 * keeps the role wherever it is legible and only falls back when it is not.
 */
function readableOn(preferred: number, band: number): number {
	return contrastRatio(preferred, band) >= BAND_MIN_CONTRAST ? preferred : bandInk(band);
}

/**
 * Speaker accent codes (bar + label) per message type, resolved from the
 * active theme's roles at call time so `/theme` recolours every speaker.
 *
 * These are FUNCTIONS, not a const table: the role bag only exists for the
 * duration of a `renderFrame` call, so the codes have to be read then.
 */
function speakerBar(kind: "user" | "assistant" | "message_in" | "message_out"): string[] {
	const role =
		kind === "user"
			? CURRENT_ROLES.user
			: kind === "assistant"
				? CURRENT_ROLES.assistant
				: kind === "message_in"
					? CURRENT_ROLES.messageIn
					: CURRENT_ROLES.messageOut;
	return [ANSI.bold, fg(role)];
}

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

	// Keep the title here and the live status in the prompt border.
	const headSegs: Seg[] = [
		// The brand mark: the ASCII cat face, walking through LOGO_PINK.
		{ text: CAT_FACE_ONE_LINE, codes: [ANSI.bold, fg(cycleColor(tick, logoRamp()))] },
		{ text: " ", codes: [] },
		{ text: "INCEPTION", codes: [ANSI.bold, fg(CURRENT_ROLES.brand)] },
	];
	const titleSegs: Seg[] = title
		? [
				{ text: " · ", codes: [fg(CURRENT_ROLES.faint)] },
				{ text: title, codes: [fg(CURRENT_ROLES.text)] },
			]
		: [];
	const rightSegs: Seg[] = state.connected
		? [{ text: " /help ", codes: [fg(hintKeyGrey())] }]
		: [{ text: " ○ offline ", codes: [fg(CURRENT_ROLES.error)] }];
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
	// Drop the title first on small screens.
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
function lightInk(): boolean {
	return CURRENT_THEME_ID === "light" || CURRENT_THEME_ID === "daylight";
}

function bodyFromMarkdown(text: string, wrapW: number, fallbackCodes: string[]): Seg[][] {
	let lines: Seg[][] = [];
	try {
		const raw = markdownLines(text, wrapW);
		if (Array.isArray(raw)) {
			for (const line of raw) {
				const segs: Seg[] = [];
				for (const s of Array.isArray(line) ? line : []) {
					let codes = Array.isArray(s?.codes) && s.codes.length ? s.codes : fallbackCodes;
					if (lightInk() && codes !== fallbackCodes) {
						codes = codes.filter(c => c !== ANSI.dim).map(c => {
							if (c === fg(240) || c === fg(245)) return fg(CURRENT_ROLES.textDim);
							return c.startsWith("\x1b[38;") ? fg(CURRENT_ROLES.info) : c;
						});
					}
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
			if (showTs) segs.push({ text: safeClock(ts) + " ", codes: [fg(CURRENT_ROLES.faint)] });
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
			if (showTs) segs.push({ text: safeClock(ts) + " ", codes: [fg(CURRENT_ROLES.faint)] });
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
	/**
	 * Resolved theme id the rows were coloured for. Part of the identity of a
	 * render: `/theme` must produce fresh lines, not a cached frame in the old
	 * palette. Optional on a ctx a caller builds itself; `entryLines` resolves
	 * it with `ctx.theme ?? currentThemeId()`.
	 */
	theme?: string;
}

/**
 * One-line summary for a run of tool entries (collapsed mode only): counts how
 * many times each tool was called, opencode-style — `⚙ 6 tool calls · shell ×4
 * · read ×2`. Consecutive tool_call / tool_result rows flood the transcript;
 * once a run holds at least ONE call the caller folds the whole run into this
 * single pure row, so a lone `tool_call` + its `tool_result` read
 * `⚙ 1 tool call · read ×1` rather than spilling an args row and a `↳` row.
 * A run that contains a failed tool_result stays folded and carries a
 * `· M failed` suffix.
 *
 * Pure function of the run's entry fields (no state.tick, no clock), built on
 * the same blockLines/fitLine machinery as every other transcript row so the
 * exact-width invariant holds at any pane width.
 */
function toolRunSummary(entries: LogEntry[], w: number, showTs: boolean, selected: boolean): string[] {
	let results = 0;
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
		} else if (entry.type === "tool_result") {
			results++;
			if (entry.ok === false) failed++;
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
	const glyph = failed ? "[✕]" : results < calls ? "[⚙]" : "[✓]";
	const ink = failed ? CURRENT_ROLES.error : results < calls ? CURRENT_ROLES.warn : CURRENT_ROLES.ok;
	const firstPrefix: Seg[] = [
		{ text: `${selected ? "▸ " : ""}${glyph} `, codes: [ANSI.bold, fg(ink)] },
		{ text: `${calls} tool call${calls === 1 ? "" : "s"}`, codes: [ANSI.bold, fg(CURRENT_ROLES.warn)] },
		{ text: " · ", codes: [fg(CURRENT_ROLES.faint)] },
	];
	const suffix: Seg[] | undefined =
		failed > 0 ? [{ text: ` · ${failed} failed`, codes: [ANSI.bold, fg(CURRENT_ROLES.error)] }] : undefined;
	return blockLines({
		w,
		showTs,
		ts,
		firstPrefix,
		contIndent: 2,
		text: summary,
		textCodes: [fg(CURRENT_ROLES.muted)],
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
	/** Resolved theme id the cached lines were coloured for (`/theme` invalidates). */
	theme: string;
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
	const theme = ctx.theme ?? currentThemeId();
	if (!entry || typeof entry !== "object") return entryLinesRaw(entry, ctx);
	// A non-object entry cannot key the WeakMap; it is also never cached.
	const raw = entry as unknown as Record<string, unknown>;
	const slots = ENTRY_LINES_CACHE.get(entry as unknown as object);
	if (slots) {
		for (let i = 0; i < slots.length; i++) {
			const s = slots[i]!;
			if (s.w !== w || s.showTs !== showTs || s.collapsed !== collapsed) continue;
			// A theme switch must never be served a row cached in the old palette.
			if (s.theme !== theme) continue;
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
		theme,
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

// ---------------------------------------------------------------------------
// Collapsed details: agent <-> TO chat traffic
// ---------------------------------------------------------------------------

/**
 * In collapsed-details mode (Ctrl+T) the agent<->TO chat traffic is compressed
 * to ONE header line per message — `← Scout → TO` inbound, `→ TO → Scout`
 * outbound — instead of the wrapped body. The speaker bar (`▌ `), the timestamp
 * gutter and the per-direction accent colour are IDENTICAL to the expanded
 * form; only the body text is dropped.
 *
 * `COLLAPSED_MESSAGE_PREVIEW` appends a dim `· <first 24 chars>…` tail when the
 * pane is wide enough. It is OFF by default: the request was to compress the
 * chats down to the arrow line, nothing more.
 */
const COLLAPSED_MESSAGE_PREVIEW = false;
/** Characters of body kept by the (off-by-default) collapsed preview. */
const COLLAPSED_MESSAGE_PREVIEW_CHARS = 24;
/** Narrowest pane that may carry the collapsed body preview at all. */
const COLLAPSED_MESSAGE_PREVIEW_MIN_W = 44;

/**
 * ONE collapsed row for a message entry: `<arrow> <from> → <to>` in the
 * message's own accent colour, optionally followed by a dim body preview.
 *
 * Pure function of its arguments (no clock, no I/O, no state) and exactly ONE
 * line tall at every pane width: the two endpoints are truncated to the pane
 * budget and the body is dropped entirely unless COLLAPSED_MESSAGE_PREVIEW is
 * on. Built on `blockLines` so the bar / gutter / truncation machinery — and
 * therefore the exact-width invariant — is the same code every other row uses.
 */
function collapsedMessageLines(args: {
	w: number;
	showTs: boolean;
	ts: number;
	bar: string[];
	/** `in` = peer -> this agent (accent 109), `out` = this agent -> peer (accent 103). */
	dir: "in" | "out";
	from: string;
	to: string;
	body: string;
}): string[] {
	const { w, showTs, ts, bar, dir, from, to, body } = args;
	const codes =
		dir === "in"
			? [ANSI.bold, fg(CURRENT_ROLES.messageIn)]
			: [ANSI.bold, fg(CURRENT_ROLES.messageOut)];
	const arrow = dir === "in" ? "← " : "→ ";
	const gutterW = showTs ? TS_WIDTH : 0;
	// Budget for the whole `<from> → <to>` label: the pane minus the speaker
	// bar, the timestamp gutter and the leading direction arrow, so the row can
	// never overflow the pane at any width.
	const labelBudget = Math.max(6, w - BAR_W - gutterW - plainWidth(arrow));
	const fromText = truncatePlain(singleLine(from) || "?", Math.max(0, Math.floor(labelBudget / 2)));
	// `to` gets whatever is left after `from` and the 3-column ` → ` join. A budget
	// of 0 drops the endpoint rather than overflowing the pane (fitLine would
	// truncate the whole row, losing the arrow and with it the direction).
	const toText = truncatePlain(
		singleLine(to) || "?",
		Math.max(0, labelBudget - plainWidth(fromText) - plainWidth(" → ")),
	);
	let text = "";
	if (COLLAPSED_MESSAGE_PREVIEW && w >= COLLAPSED_MESSAGE_PREVIEW_MIN_W) {
		const preview = truncatePlain(singleLine(body), COLLAPSED_MESSAGE_PREVIEW_CHARS);
		const room = labelBudget - plainWidth(fromText) - plainWidth(" → ") - plainWidth(toText) - 4;
		if (preview && room >= 6) text = `· ${preview}`;
	}
	return blockLines({
		w,
		showTs,
		ts,
		bar,
		firstPrefix: [
			{ text: arrow, codes },
			{ text: fromText, codes },
			// The amber-ish join between the two endpoints — the direction is the
			// whole message in collapsed mode, so it gets its own hue.
			{ text: " → ", codes: [ANSI.bold, fg(CURRENT_ROLES.warn)] },
			{ text: toText, codes },
		],
		contIndent: 2,
		text,
		textCodes: [fg(CURRENT_ROLES.faint)],
		maxLines: 1,
		trunc: "ellipsis",
	});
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
				bar: speakerBar("user"),
				firstPrefix: [
					{ text: "❯ ", codes: [ANSI.bold, fg(CURRENT_ROLES.user)] },
					{ text: "YOU: ", codes: [ANSI.bold, fg(CURRENT_ROLES.user)] },
				],
				contIndent: 2,
				text,
				// User body is BOLD and in `textDim` (brightest ink), so it reads
				// brighter and heavier than the assistant's regular-weight `text`
				// body — the structural half of "user and TO blocks look different".
				textCodes: [ANSI.bold, fg(CURRENT_ROLES.textDim)],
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
				bar: speakerBar("assistant"),
				firstPrefix: [
					{ text: "● ", codes: [ANSI.bold, fg(CURRENT_ROLES.assistant)] },
					{ text: `${name}: `, codes: [ANSI.bold, fg(CURRENT_ROLES.assistant)] },
				],
				contIndent: 2,
				text,
				fallbackCodes: [fg(CURRENT_ROLES.text)],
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
					{ text: "⚙ ", codes: [ANSI.bold, fg(CURRENT_ROLES.warn)] },
					{ text: name, codes: [ANSI.bold, fg(CURRENT_ROLES.warn)] },
					{ text: args ? " " : "", codes: [] },
				],
				contIndent: 2,
				text: args,
				textCodes: [fg(CURRENT_ROLES.muted)],
				maxLines: collapsed ? 1 : 8,
				trunc: collapsed ? "ellipsis" : "moreLines",
				bodyCap: collapsed ? COLLAPSED_ARGS_W : undefined,
			});
		}
		case "tool_result": {
			const ok = entry.ok !== false;
			const icon = ok ? "↳ " : "✗ ";
			const iconCodes = ok ? [fg(CURRENT_ROLES.ok)] : [ANSI.bold, fg(CURRENT_ROLES.error)];
			const nameRaw = entry.name ? truncatePlain(clean(entry.name), nameBudget(w)) + " " : "";
			const prefix: Seg[] = [{ text: icon, codes: iconCodes }];
			if (nameRaw) prefix.push({ text: nameRaw, codes: [fg(CURRENT_ROLES.faint)] });
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: prefix,
				contIndent: 2,
				text: text || "(no output)",
				textCodes: [fg(CURRENT_ROLES.muted)],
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
				firstPrefix: [{ text: "· ", codes: [fg(CURRENT_ROLES.muted)] }],
				contIndent: 2,
				text,
				textCodes: [fg(CURRENT_ROLES.muted)],
			});
		case "error":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "✕ ", codes: [ANSI.bold, fg(CURRENT_ROLES.error)] }],
				contIndent: 2,
				text,
				textCodes: [ANSI.bold, fg(CURRENT_ROLES.error)],
			});
		case "message_in": {
			const nm = truncatePlain(singleLine(entry.from ?? entry.name ?? "?") || "?", nameBudget(w));
			if (collapsed) {
				// Collapsed: the body is dropped and the row becomes the header
				// `← Scout → TO`. The runtime logs a `message_in` on the RECIPIENT's
				// transcript with `from: <sender>` and `to: <recipient>`
				// (src/runtime.ts drainPendingInputs), so both endpoints are real
				// data; `to` falls back to `TO` for fixtures that omit it.
				return collapsedMessageLines({
					w,
					showTs,
					ts,
					bar: speakerBar("message_in"),
					dir: "in",
					from: entry.from ?? entry.name ?? "?",
					to: entry.to ?? "TO",
					body: text,
				});
			}
			return blockLines({
				w,
				showTs,
				ts,
				bar: speakerBar("message_in"),
				firstPrefix: [
					{ text: "← ", codes: [ANSI.bold, fg(CURRENT_ROLES.messageIn)] },
					{ text: `${nm}: `, codes: [ANSI.bold, fg(CURRENT_ROLES.messageIn)] },
				],
				contIndent: 2,
				text,
				textCodes: [fg(CURRENT_ROLES.text)],
			});
		}
		case "message_out": {
			const nm = truncatePlain(singleLine(entry.to ?? entry.name ?? "?") || "?", nameBudget(w));
			if (collapsed) {
				// Collapsed: `→ TO → Scout`. The runtime logs a `message_out` on the
				// SENDER's transcript with BOTH endpoints filled — `from: from.def.name`
				// and `to: to.def.name` (src/runtime.ts, the send_message handler) — so
				// the sender is read from `entry.from` and only falls back to `TO`
				// (this client's own outbound leg) when a fixture omits it.
				return collapsedMessageLines({
					w,
					showTs,
					ts,
					bar: speakerBar("message_out"),
					dir: "out",
					from: entry.from ?? "TO",
					to: entry.to ?? entry.name ?? "?",
					body: text,
				});
			}
			return blockLines({
				w,
				showTs,
				ts,
				bar: speakerBar("message_out"),
				firstPrefix: [
					{ text: "→ ", codes: [ANSI.bold, fg(CURRENT_ROLES.messageOut)] },
					{ text: `${nm}: `, codes: [ANSI.bold, fg(CURRENT_ROLES.messageOut)] },
				],
				contIndent: 2,
				text,
				textCodes: [fg(CURRENT_ROLES.text)],
			});
		}
		default:
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "· ", codes: [fg(CURRENT_ROLES.muted)] }],
				contIndent: 2,
				text,
				textCodes: [fg(CURRENT_ROLES.muted)],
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
	/** Resolved theme id the cached lines were coloured for (`/theme` invalidates). */
	theme: string;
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
	const cursorColor = streamCursorColor();
	const theme = currentThemeId();
	const s = pendingSlot;
	if (
		s &&
		s.w === w &&
		s.showTs === showTs &&
		s.running === running &&
		s.collapsed === collapsed &&
		s.theme === theme &&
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
		theme,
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
	const cursorColor = streamCursorColor();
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
					{
						text: `… thinking (${reasoning.length} chars)`,
						codes: [fg(CURRENT_ROLES.muted), ANSI.italic],
					},
				]),
			);
		} else {
			const avail = Math.max(1, w - gutterW - 2);
			for (const ln of wrapText(`… thinking: ${reasoning}`, avail)) {
				out.push(
					renderSegs([
						{ text: " ".repeat(gutterW + 2), codes: [] },
						{ text: ln, codes: [fg(CURRENT_ROLES.muted), ANSI.italic] },
					]),
				);
			}
		}
	}

	if (content.trim()) {
		// bar(2) + gutter + icon(2) + body + cursor(1) must fit exactly in `w`.
		const mdW = Math.max(1, w - BAR_W - gutterW - 2 - 1);
		const body = bodyFromMarkdown(content, mdW, [fg(CURRENT_ROLES.textDim)]);
		for (let i = 0; i < body.length; i++) {
			const segs: Seg[] = [{ text: BAR, codes: speakerBar("assistant") }];
			if (i === 0) {
				segs.push({ text: " ".repeat(gutterW), codes: [] });
				segs.push({ text: "● ", codes: [ANSI.bold, fg(CURRENT_ROLES.assistant)] });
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
			{ text: BAR, codes: speakerBar("assistant") },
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
		{ text: CAT_FACE_ONE_LINE, codes: [ANSI.bold, fg(logoTone(0))] },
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
	if (p >= 95) return [ANSI.bold, fg(CURRENT_ROLES.error)];
	if (p >= 80) return [fg(CURRENT_ROLES.error)];
	if (p >= 60) return [fg(CURRENT_ROLES.warn)];
	return [ANSI.dim, fg(CURRENT_ROLES.ok)];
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
	// Give each transcript block a dedicated breathing row. This keeps user,
	// assistant, and tool activity visually distinct when several blocks share
	// the same viewport.
	const pushBlock = (lines: string[], gap = true): void => {
		if (lines.length === 0) return;
		if (gap && allLines.length > 0 && allLines[allLines.length - 1] !== "") allLines.push("");
		allLines.push(...lines);
	};
	let cursorRow = -1;
	if (agent) {
		const rawEntries = state.logs?.[agentId];
		const entries = Array.isArray(rawEntries) ? rawEntries : [];
		const ctx: EntryCtx = { w, showTs, collapsed, theme: currentThemeId() };
		for (let i = 0; i < entries.length; ) {
			const entry = entries[i];
			if (!entry || typeof entry !== "object") {
				i++;
				continue;
			}
			// Start at a call so an orphan result is still readable on its own.
			if (collapsed && entry.type === "tool_call") {
				let j = i + 1;
				while (entries[j] && speakerBucket(entries[j]!) === "tool") j++;
				const selected = !!state.toolCursor && state.toolCursor === entry.id;
				if (selected) cursorRow = allLines.length;
				const run = entries.slice(i, j);
				pushBlock(toolRunSummary(run, w, showTs, selected));
				if (state.expandedTools?.has(entry.id)) {
					// Reuse the expanded memo slot; cursor styling belongs only to the summary.
					for (const item of run) pushBlock(entryLines(item, { ...ctx, collapsed: false }));
				}
				i = j;
				continue;
			}
			// Clean transcript: entries sit directly on top of each other. The
			// speaker bar + label already separate people, so there are no blank
			// separator rows eating vertical space between speakers.
			pushBlock(entryLines(entry, ctx));
			i++;
		}
		pushBlock(pendingLines(state.pending?.[agentId], w, showTs, agent.status === "running", collapsed, tick));
	}

	const chrome = 1;
	const viewH = Math.max(0, h - chrome);
	const maxOffset = Math.max(0, allLines.length - viewH);
	const off = cursorRow >= 0 && !scrollOffset ? Math.max(0, maxOffset - cursorRow) : Math.min(scrollOffset, maxOffset);

	// ---- Title row
	const collapsedFull = paint(" ⌄ details collapsed (Ctrl+T) ", [
		ANSI.bold,
		fg(CURRENT_ROLES.warn),
	]);
	const collapsedMid = paint(" ⌄ collapsed (Ctrl+T) ", [fg(CURRENT_ROLES.warn)]);
	const collapsedShort = paint(" ⌄ collapsed ", [fg(CURRENT_ROLES.warn)]);
	let title: string;
	if (agent) {
		const lc = layerColor(agent.layer);
		const st = agent.status;
		const segs: Seg[] = [
			{ text: "▸ ", codes: [ANSI.bold, fg(lc)] },
			{ text: prune(agent.name, Math.max(3, Math.min(24, w - 8))), codes: [ANSI.bold, fg(lc)] },
			{ text: ` [L${agent.layer}]`, codes: [fg(CURRENT_ROLES.muted)] },
			{ text: "  ", codes: [] },
			// The running spinner (statusGlyph) already moves with the tick; queued
			// and error glyphs now breathe in colour alongside it.
			{ text: statusGlyph(st, tick), codes: [ANSI.bold, fg(statusColor(st, tick))] },
			{ text: ` ${statusLabel(st)}`, codes: [fg(statusColor(st, tick))] },
		];
		if ((agent.inboxCount ?? 0) > 0) {
			// Unread mail is marked in a steady amber (R4 — no breathing).
			segs.push({ text: `  ✉ ${agent.inboxCount}`, codes: [ANSI.bold, fg(CURRENT_ROLES.warn)] });
		}
		const left = renderSegs(segs);
		const rights: string[] = [];
		if (off > 0 && collapsed) {
			rights.push(
				paint(` ↑ ${off} more · `, [ANSI.bold, fg(CURRENT_ROLES.warn)]) + collapsedShort,
			);
		}
		if (off > 0) {
			rights.push(paint(` ↑ ${off} more (PgDn) `, [ANSI.bold, fg(CURRENT_ROLES.warn)]));
			rights.push(paint(` ↑ ${off} more `, [ANSI.bold, fg(CURRENT_ROLES.warn)]));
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
			{ text: "▸ ", codes: [ANSI.bold, fg(idleGrey())] },
			{ text: "(no agent selected)", codes: [ANSI.bold, fg(idleGrey())] },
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
			renderSegs([{ text: padText, codes: [] }, { text: labelText, codes: [fg(idleGrey())] }]),
			...wrapText(hintText, Math.max(1, w - pad)).map((l) =>
				renderSegs([{ text: padText, codes: [] }, { text: l, codes: [fg(CURRENT_ROLES.faint)] }]),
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
// Right pane: AGENT MAP / ROUND TABLE
// ---------------------------------------------------------------------------

function sectionHeader(title: string, right: string | null, w: number, color: number, _tick = 0): string {
	// Clean section header: steady slate `◆` + the title on the left, and the dim
	// count metadata right-aligned at the pane edge — no decorative `────` ruler
	// competing with the map. If the counts do not fit beside the title they are
	// dropped rather than truncated into noise.
	const left = paint("◆", [ANSI.bold, fg(color)]) + paint(` ${title}`, [ANSI.bold, fg(color)]);
	const lw = strWidth(left);
	if (!right) return fitLine(left, w);
	const rightStr = paint(right, [fg(lightInk() ? CURRENT_ROLES.textDim : 242)]);
	const rw = strWidth(rightStr);
	if (lw + rw + 2 <= w) return fitLine(left + " ".repeat(w - lw - rw) + rightStr, w);
	return fitLine(left, w);
}

/**
 * Map a `MapSpan` role onto ANSI codes (selection-aware).
 *
 * Colours come from the active theme's roles (`CURRENT_ROLES`), never from a
 * literal — so `/theme` recolours the whole map:
 *
 *   `box`        the genealogy box FRAME (`┌ ┐ └ ┘ ─ │ ┬ ┴`) -> `rule`, the role
 *                every other border in the TUI already uses, so a box reads as
 *                chrome rather than as content; the SELECTED box's frame is
 *                `accent` + bold (the caret is gone, this is what says "here").
 *   `connector`  the orthogonal rails between generations -> `accentSoft`, a
 *                colour of its own beside the `rule` frame (as in the reference
 *                where the rails are coloured and the boxes are not).
 *   `layer` / `name` / `status`  the layer ramp and the status colours, through
 *                `layerColor()` / `statusColor()`.
 *   `peer`       `accent` for the `⇄` marker; `task` `textDim` + italic;
 *   `more`       `muted` + italic for the `… N more agents` overflow row.
 *   `prefix` / `wire` / `dot`  legacy roles: no layout emits them any more (the
 *                `├─ ` list and the `══●══` wire rows are gone) but the cases
 *                stay, so an old `MapRow` cannot crash or type-break.
 */
function mapSpanCodes(span: MapSpan, selected: boolean, tick = 0): string[] {
	const layer = typeof span?.layer === "number" && Number.isFinite(span.layer) ? span.layer : 0;
	// The role is read as a plain string on purpose: the `MapRole` union lives in
	// ./mapview and gains `box` / `connector` there. Widening here means this file
	// compiles — and falls through to `default` for anything it does not know —
	// whichever side of that edit lands first.
	const role: string = typeof span?.role === "string" ? span.role : "";
	switch (role) {
		case "box":
			// The boxed genealogy chart's FRAME: structure, not text. `rule` is the
			// role the app's own borders, pane dividers and dialog rails use, and it
			// is deliberately dim (midnight 238, 2.2:1 on black; daylight 249) so a
			// box never out-shouts the agent NAME inside it (bold + the layer ramp).
			// The SELECTED box's frame is `accent` + bold instead: with the `▸ `
			// caret gone, the frame colour is what makes the selection unmistakable
			// (accent on selectionBg: midnight 5.8:1, daylight 4.3:1, mono 8.4:1).
			return selected
				? [ANSI.bold, fg(CURRENT_ROLES.accent)]
				: [fg(CURRENT_ROLES.rule)];
		case "connector":
			// The orthogonal rails between generations: a DISTINCT colour from the
			// box frame. `accentSoft` is the secondary accent (hints, counters) — it
			// has a hue of its own beside `rule` in the five chromatic themes and a
			// clear lightness gap in `mono` (250 vs 238), and it clears 5.6:1 on
			// daylight's white as well as 8.8:1 on midnight's black.
			return [fg(CURRENT_ROLES.accentSoft)];
		case "prefix":
			// Legacy family-tree connector (`├─ ` / `└─ ` / `│  `): structure, not text.
			return [fg(selected ? CURRENT_ROLES.textDim : CURRENT_ROLES.faint)];
		case "layer":
			return [fg(layerColor(layer))];
		case "name":
			return [ANSI.bold, fg(selected ? CURRENT_ROLES.selectionFg : layerColor(layer))];
		case "status":
			return [ANSI.bold, fg(statusColor(span.status ?? "idle", tick))];
		case "wire":
		case "dot":
			// Legacy roles: no renderer emits them any more (the `══●══` wire rows
			// went with the graphical map). Kept so an old MapRow cannot crash.
			return span.text === "⇄" ? [ANSI.bold, fg(CURRENT_ROLES.accentSoft)] : [ANSI.bold, fg(CURRENT_ROLES.accent)];
		case "peer":
			// `⇄ <peer>` — steady (R4): the marker never flickers.
			return [ANSI.bold, fg(CURRENT_ROLES.accent)];
		case "task":
			return [fg(CURRENT_ROLES.textDim), ANSI.italic];
		case "more":
			// The `… N more agents` overflow row: a hint, not an agent.
			return [fg(CURRENT_ROLES.muted), ANSI.italic];
		case "sep":
		case "pad":
		default:
			return [];
	}
}

/**
 * Roles that carry AGENT CONTENT — a row with any of these on it is a real map
 * row, not chart geometry.
 */
const MAP_CONTENT_ROLES: ReadonlySet<string> = new Set([
	"name",
	"layer",
	"status",
	"peer",
	"task",
	"more",
]);

/**
 * True when a map row is a CONNECTOR RAIL — it carries the orthogonal rails
 * between two generations of boxes and no agent content. Such a row is pure
 * geometry: a selection or talking background band across it would paint a
 * stripe through the chart, so `mapRowLine` never puts one there.
 *
 * A rail is recognised by "has a `connector` span AND no content role", not by
 * "every span is `connector`": the layout is free to pad a rail row, and a
 * `pad`/`sep` span must not turn it back into a row that can take a band.
 */
function mapRowIsRail(row: MapRow): boolean {
	const spans = Array.isArray(row?.spans) ? row.spans : [];
	if (spans.length === 0) return false;
	let rail = false;
	for (const s of spans) {
		if (!s) continue;
		const role = String(s.role ?? "");
		if (MAP_CONTENT_ROLES.has(role)) return false;
		if (role === "connector") rail = true;
	}
	return rail;
}

/**
 * How many boxes a map row belongs to. A band can hold SEVERAL boxes side by
 * side, and then one physical row carries all their frames — so a row's
 * `agentId` only names one of them, and lighting the whole row would light the
 * wrong box too. Counting the frame glyphs is the honest way to tell:
 *
 *   top / bottom border row  one `┌` or `└` per box
 *   content row              two `│` per box (the fence on either side)
 *
 * Returns 0 when the row is not box geometry at all.
 */
function mapRowBoxCount(row: MapRow): number {
	const spans = Array.isArray(row?.spans) ? row.spans : [];
	let text = "";
	for (const s of spans) if (s && typeof s.text === "string") text += s.text;
	const opens = (text.match(/[┌└]/g) ?? []).length;
	if (opens > 0) return opens;
	return Math.floor((text.match(/│/g) ?? []).length / 2);
}

/**
 * Colour one `MapRow` of the boxed genealogy chart.
 *
 * SELECTION is carried by COLOUR, not by a caret. The old `▸ ` gutter swap is
 * gone: it was 2 columns wide, and on a box row it would push the frame one
 * column right and break the geometry the layout computed. What marks the
 * selected agent instead is (a) the box FRAME turning `accent` + bold — see the
 * `box` case in `mapSpanCodes` — and (b) the theme's `selectionBg` band on the
 * box's rows. The layout may mark all three rows of the box (frame, content,
 * frame) `selected`; `renderRightPane` also promotes the box's sibling rows by
 * `agentId`, so the whole box lights up either way.
 *
 * Talking rows (an agent with an active link) get the derived `talkingBg()`
 * (one step darker than `selectionBg` — midnight: 235). Both bands come from
 * `CURRENT_ROLES`, so they follow the active theme, like the span foregrounds
 * `mapSpanCodes` paints. Neither band is ever drawn on a connector rail.
 *
 * The row's plain text is untouched — no span is added, dropped or resized —
 * and the result is still `fitLine(..., w)`, so every row is exactly `w` cols.
 */
function mapRowLine(row: MapRow, w: number, tick = 0): string {
	const rail = mapRowIsRail(row);
	const selected = !rail && row?.selected === true;
	const perBox = selected && row.spans.some(span => span.selectedBox);
	const base = perBox ? "" : selected
		? bg(CURRENT_ROLES.selectionBg)
		: !rail && row?.talking
			? bg(talkingBg())
			: "";
	const spans = Array.isArray(row?.spans) ? row.spans : [];
	const segs: Seg[] = [];
	for (const span of spans) {
		if (!span || typeof span.text !== "string" || span.text === "") continue;
		const lit = perBox ? !!span.selectedBox : selected;
		const codes = mapSpanCodes(span, lit, tick);
		if (perBox && lit) codes.unshift(bg(CURRENT_ROLES.selectionBg));
		if (lightInk() && (lit || base) && span.role !== "box") codes.push(fg(CURRENT_ROLES.selectionFg));
		segs.push({ text: span.text, codes });
	}
	return fitLine(renderSegs(segs, base), w);
}

// The ROUND TABLE has no renderer any more: its pane rows, its `wireLine` row
// formatter and the `allocateRight` row splitter are gone, so nothing reserves
// a single row for it. The backend (`state.wire`, the wire events, the
// `wire.clear` RPC) is untouched and keeps running — only the drawing stopped.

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
	// FULL SCREEN (Ctrl+A) draws the WHOLE family: every agent in the session
	// snapshot gets a row — idle, cancelled and dismissed included — and every
	// link is kept, so the hierarchy the user expanded the map to read is the one
	// they actually see. The status filter below stays the split pane's compact
	// live-only view, byte-identical to before.
	let agents: AgentSnapshot[];
	let links: LinkState[];
	if (fullscreen) {
		agents = allAgents;
		links = allLinks;
	} else {
		agents = allAgents.filter((a) => {
			const id = String(a.id ?? "");
			if (id !== "" && id === toId) return true; // never hide TO
			if (a.status === "cancelled") return false; // dismissed: gone, selected or not
			if (a.status === "running" || a.status === "queued" || a.status === "error") return true;
			if (id !== "" && id === selectedId) return true; // the agent on screen stays
			return false;
		});
		const visibleIds = new Set(agents.map((a) => String(a.id ?? "")));
		// A link to a hidden agent would draw a dangling path/dot: drop it too.
		links = allLinks.filter(
			(l) => visibleIds.has(String(l.aId ?? "")) && visibleIds.has(String(l.bId ?? "")),
		);
	}

	// The AGENT MAP owns EVERY row of the pane, full screen or not: the ROUND
	// TABLE is not drawn at all, so nothing is reserved for it and `state.wire`
	// is no longer read here (the backend still fills it — only the drawing
	// stopped).
	const mapH = h;
	const mapOut: string[] = [];

	// ---- AGENT MAP (top)
	if (mapH >= 1) {
		const contentH = Math.max(0, mapH - 1);
		// Counts in the header describe what is actually drawn: visible agents and
		// the links that survive between them.
		const agentsN = agents.length;
		const linksN = links.length;
		const rightText = `${agentsN} agent${agentsN === 1 ? "" : "s"} · ${linksN} link${linksN === 1 ? "" : "s"}`;
		const mapTitle = fullscreen ? "AGENT MAP — full screen (Ctrl+A to exit)" : "AGENT MAP";
		mapOut.push(sectionHeader(mapTitle + (state.mapFocused ? " ▸ ↑↓" : ""), rightText, w, CURRENT_ROLES.accent, tick));
		if (contentH > 0) {
			// "No agents at all" is the only case that shows the placeholder; a session
			// whose agents were all cancelled still renders the TO-only map.
			if (allAgents.length === 0) {
				mapOut.push(fitLine(paint("  (no agents)", [fg(lightInk() ? CURRENT_ROLES.textDim : 240), ANSI.italic]), w));
				for (let i = 1; i < contentH; i++) mapOut.push(fitLine("", w));
			} else {
				const mapOpts = {
					width: w,
					height: contentH,
					tick,
					selectedAgentId: String(state.selectedAgentId ?? ""),
					rootAgentId: rootId,
					showTask: true,
					// Full screen draws the WHOLE family; the split pane keeps the
					// compact live-work filter (`agents`/`links` are already filtered).
					includeAll: fullscreen,
					links,
					agents,
					zoom: fullscreen ? state.mapZoom : 1,
					panX: fullscreen ? state.mapPanX : undefined,
					panY: fullscreen ? state.mapPanY : undefined,
				};
				// The ONLY map renderer: the BOXED GENEALOGY CHART in ./mapview — a
				// box per agent (frame / content / frame) with orthogonal connector
				// rows between the generations, root at the top. It is pure layout;
				// `mapRowLine` colours and pads each row.
				//
				// A connector row is a row of its own, so `rows` is LONGER than the
				// agent count. `contentH` is still the number of PHYSICAL rows the
				// pane can show, so the slice below is unchanged — nothing here
				// assumes one agent per row.
				const body: string[] = [];
				let rows: MapRow[] = [];
				try {
					rows = renderFamilyTree(mapOpts);
				} catch {
					rows = [];
				}
				const top = fullscreen ? Math.max(0, Math.trunc(state.mapPanY ?? 0)) : 0;
				const shown = Array.isArray(rows) ? rows.slice(top, top + contentH) : [];
				// SELECTION SPANS THE WHOLE BOX. The chart marks its selected agent on
				// its content row (and may mark the frame rows too); every visible row
				// that belongs to the selected agent is promoted here, so the frame,
				// the name and the closing rule read as ONE selected object instead of
				// a single lit row inside an unlit frame.
				//
				// Two guards, both about not lighting the WRONG box:
				//   - a connector rail carries no `agentId` (and `mapRowLine` refuses
				//     to band a rail anyway);
				//   - a frame row of a MULTI-box band belongs to every box on that
				//     band at once, so promoting it by `agentId` would light its
				//     neighbours too. `mapRowBoxCount` says how many boxes a row
				//     carries; only a single-box row is promoted. A multi-box band
				//     therefore still shows the selection on its content row, which
				//     is the row the layout tags itself.
				const selectedRowId = String(state.selectedAgentId ?? "");
				const lit = shown.map((row) => {
					if (!row || row.selected === true) return row;
					if (selectedRowId === "" || String(row.agentId ?? "") !== selectedRowId) return row;
					if (mapRowBoxCount(row) > 1) return row;
					return { ...row, selected: true };
				});
				for (const row of lit) body.push(mapRowLine(row, w, tick));
				for (let i = 0; i < contentH; i++) mapOut.push(body[i] ?? fitLine("", w));
			}
		}
	}

	// There is no ROUND TABLE block here any more: no header, no counter, no
	// placeholder, no rows. Every row the pane has goes to the map, and the pane
	// is padded to exactly `h` rows below it so the frame height never moves.
	const out: string[] = [...mapOut];
	while (out.length < h) out.push(fitLine("", w));
	return out.slice(0, h);
}

// ---------------------------------------------------------------------------
// Rule, input, footer
// ---------------------------------------------------------------------------

function renderRule(W: number): string {
	return fitLine(paint("─".repeat(W), [fg(CURRENT_ROLES.rule)]), W);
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
	// The prompt chevron is the USER's ink, so it tracks the `user` role alongside
	// the user's own message rows; the caret turns `error` red when the daemon is
	// not connected (you cannot send).
	const promptCodes = [ANSI.bold, fg(CURRENT_ROLES.user)];
	const cursorCodes = [
		ANSI.bold,
		state.connected ? fg(CURRENT_ROLES.user) : fg(CURRENT_ROLES.error),
	];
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
			if (before) segs.push({ text: before, codes: [fg(CURRENT_ROLES.textDim)] });
			segs.push({ text: INPUT_CURSOR, codes: cursorCodes });
			if (after) segs.push({ text: after, codes: [fg(CURRENT_ROLES.textDim)] });
		} else if (row.text) {
			segs.push({ text: row.text, codes: [fg(CURRENT_ROLES.textDim)] });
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
		{ text: "📎 ", codes: [ANSI.bold, fg(CURRENT_ROLES.user)] },
		{ text: head, codes: [ANSI.bold, fg(CURRENT_ROLES.textDim)] },
		{ text: namesStr, codes: [fg(idleGrey())] },
	];
	if (showTail) segs.push({ text: tail, codes: [fg(CURRENT_ROLES.faint)] });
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
		{ text: BAR, codes: speakerBar("user") },
		{ text: " ".repeat(indent), codes: [] },
		{ text, codes: [ANSI.dim, fg(idleGrey())] },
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
	const fill = fillW > 0 ? paint(fillText, [fg(CURRENT_ROLES.rule)]) : "";
	return fitLine(
		paint(leftCap, [fg(CURRENT_ROLES.rule)]) +
			left +
			fill +
			right +
			paint(rightCap, [fg(CURRENT_ROLES.rule)]),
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
	if (W === 2) return fitLine(paint("├┤", [fg(CURRENT_ROLES.rule)]), W);
	const inner = Math.max(0, W - 2);
	let fill = "─".repeat(inner);
	if (typeof splitCol === "number" && splitCol >= 1 && splitCol <= inner) {
		const offset = splitCol - 1;
		fill = "─".repeat(offset) + "┴" + "─".repeat(inner - offset - 1);
	}
	return fitLine(paint("├" + fill + "┤", [fg(CURRENT_ROLES.rule)]), W);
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
	const rail = paint("│", [fg(CURRENT_ROLES.rule)]);
	return fitLine(rail + line + rail, W);
}

/** Wrap a width-(W-4) dialog row inside the outer frame with one-cell inset. */
function frameInsetRow(line: string, W: number): string {
	if (W <= 4) return fitLine(line, W);
	return fitLine(
		paint("│ ", [fg(CURRENT_ROLES.rule)]) + line + paint(" │", [fg(CURRENT_ROLES.rule)]),
		W,
	);
}

/** Frame already-width-exact input rows inside the prompt bar's side borders. */
function frameInputLines(lines: string[], W: number): string[] {
	const left = paint("│ ", [fg(CURRENT_ROLES.rule)]);
	const right = paint(" │", [fg(CURRENT_ROLES.rule)]);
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
	const alertBorder = (leftSegs: Seg[], base: string, band: number): string => {
		// The closing corner sits ON the derived band, so its ink must be derived
		// from that band too (bandInk), not read from the raw selectionFg role:
		// daylight's near-black selectionFg on the dark error band is 1.33:1.
		// The `─` fill below stays the theme's `rule` role on purpose — it is a
		// box-drawing divider, not text, and repainting it would change the
		// midnight default (rule 238 on band 95 = 1.78).
		const code = [ANSI.bold, fg(bandInk(band))];
		const left = renderSegs(leftSegs, base);
		const right = renderSegs([{ text: "─╯", codes: code }], base);
		const fillW = Math.max(0, W - strWidth(left) - strWidth(right));
		// RULED (TO): the fill stays the theme's `rule` role — box-drawing
		// chrome, not text, so the 3.0 bold-text floor does not apply, and
		// routing it through readableOn would repaint midnight (238 -> 231).
		const fill =
			fillW > 0
				? renderSegs([{ text: "─".repeat(fillW), codes: [fg(CURRENT_ROLES.rule)] }], base)
				: "";
		return fitLine(left + fill + right, W);
	};
	// Banner takes over the footer line when present (colored by level).
	if (state.banner) {
		const isErr = state.banner.level === "error";
		// Bands are derived from the theme's error / selectionBg roles
		// (errorPanelBg / infoPanelBg) — no banner-background role exists.
		const baseIdx = isErr ? errorPanelBg() : infoPanelBg();
		const base = bg(baseIdx);
		const icon = isErr ? "✕" : "●";
		const text = oneLine(clean(state.banner.text ?? ""), Math.max(1, W - (boxed ? 4 : 4)));
		// Ink is derived from measured contrast against the band (bandInk), not
		// hard-wired to selectionFg: daylight's near-black selectionFg is
		// invisible on these dark bands.
		const code = [ANSI.bold, fg(bandInk(baseIdx))];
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
				baseIdx,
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
		const discIdx = errorPanelBg();
		const base = bg(discIdx);
		const discCode = [ANSI.bold, fg(bandInk(discIdx))];
		const discTail = [fg(readableOn(CURRENT_ROLES.text, discIdx))];
		if (boxed) {
			const tailRoom = Math.max(0, W - 21);
			const tailText =
				tailRoom > 0 ? truncatePlain("· daemon unreachable — waiting for reconnect", tailRoom) : "";
			return alertBorder(
				[
					{ text: "╰─ ", codes: discCode },
					{ text: "○", codes: discCode },
					{ text: " DISCONNECTED ", codes: discCode },
					{ text: tailText, codes: discTail },
					{ text: tailText ? " " : "", codes: [] },
				],
				base,
				discIdx,
			);
		}
		const segs: Seg[] = [
			{ text: " ", codes: [] },
			{ text: "○", codes: discCode },
			{ text: " DISCONNECTED ", codes: discCode },
			{
				text: "· daemon unreachable — waiting for reconnect ",
				codes: discTail,
			},
		];
		return fitLine(renderSegs(segs, base), W);
	}

	// Reserve space for status first; show shortcuts only when they fit intact.
	const use = contextUseOf(state.agents?.[state.selectedAgentId]);
	const session = oneLine(clean(state.session?.id || state.session?.title || "—"), 16);
	const hints: Seg[] = [
		{ text: W >= 42 ? "● connected" : "●", codes: [fg(CURRENT_ROLES.ok)] },
		{ text: use ? ` · ctx ${Math.round(use.pct)}%` : " · ctx —", codes: use ? contextGaugeCodes(use.pct) : [fg(hintGrey())] },
	];
	const room = W - segsWidth(hints) - 13;
	const model = truncatePlain(badge || "model —", Math.max(1, Math.floor(room * 0.55)));
	if (room >= 4) hints.push({ text: ` · ${model}`, codes: [ANSI.bold, fg(CURRENT_ROLES.brand)] });
	const remaining = W - segsWidth(hints) - 10;
	if (remaining > 0) {
		const label = remaining >= 16 ? `session ${session}` : session;
		hints.push({ text: ` · ${truncatePlain(label, remaining)}`, codes: [fg(CURRENT_ROLES.text)] });
	}
	const rightSegs: Seg[] = [];
	const actions = state.toolCursor ? ["↑↓ group · ^E toggle · Esc done", "^E toggle", "^E"]
		: state.mapFocused || state.mapFullscreen ? ["↑↓ agent · Tab chat", "↑↓ agent"]
		: ["Tab focus · ^B map · ^T details · ^E group", "Tab focus · ^B map", "Tab focus"];
	const hint = actions.find(text => plainWidth(text) + segsWidth(hints) + 8 <= W);
	if (hint) rightSegs.push({ text: ` ${hint}`, codes: [fg(hintKeyGrey())] });

	if (!boxed) {
		const left = renderSegs([{ text: " ", codes: [] }, ...hints, { text: " ", codes: [] }]);
		const right = renderSegs([...rightSegs, { text: " ", codes: [] }]);
		return fitLine(twoSides(left, right, W, false), W);
	}
	const leftSegs: Seg[] = [
		{ text: "─ ", codes: [fg(CURRENT_ROLES.rule)] },
		...hints,
		{ text: " ", codes: [] },
	];
	const borderRight: Seg[] = [
		...rightSegs,
		{ text: " ", codes: [] },
		{ text: "─", codes: [fg(CURRENT_ROLES.rule)] },
	];
	return composeBorder(leftSegs, borderRight, W, "╰", "╯");
}

// ---------------------------------------------------------------------------
// Overlay dialogs — every one of them draws through the shared menu renderer
// ---------------------------------------------------------------------------
//
// `/` (command palette), `/models`, `/theme` and `/sessions` are all instances of
// ONE dialog: the rounded `renderMenu` frame from src/menu.ts (title + optional
// search slot in the top border, `▸` selection gutter with a full-width
// highlight, an optional `●` active marker, hint + `N/M` counter in the bottom
// border). Keeping the chrome there means a change to the dialog grammar lands
// in every overlay at once, and the dialogs follow `/theme` for free.

/**
 * Role bag for the shared dialog renderer.
 *
 * The active theme supplies every role the dialog has an element for — border
 * `rule`, title/counter `accent`, `selectionBg`/`selectionFg` on the selected
 * row, `ok` for the `●` active dot, `muted`/`faint`/`textDim` for the quiet
 * text — so `/theme` recolours every overlay.
 *
 * The five `…Fg` PINS cover the greys `ThemeRoles` has no role for (the hint
 * line, the `▸ ` gutter, the two-part `provider/model` head). Menu Kit added
 * them for exactly this case: with them the midnight theme renders the dialog
 * byte-for-byte like the bespoke pickers it replaces, so a user who never runs
 * `/theme` sees no change at all.
 */
function dialogRoles(state: ClientState): MenuRoles {
	if (lightInk()) return stateRoles(state);
	return {
		...stateRoles(state),
		hintFg: 242,
		selectedHintFg: 252,
		gutterAccentFg: 111,
		labelAccentFg: 242,
		labelAccentSelectedFg: 245,
	};
}

/** The dialog's bottom-border hint, with the compact fallback on narrow panes. */
function dialogHint(W: number, wide: string): string {
	return W >= 72 ? wide : "↑↓ · Enter · Esc";
}

/**
 * Slash-command palette (autocomplete while typing `/…`):
 *
 *   ╭─ ◆ COMMANDS ──────────────────────────╮
 *   │ ▸ /maxagents [N]  Show or set the …   │
 *   ╰─ ↑/↓ select · Tab complete · Enter … N/M ─╯
 *
 * Not searchable (the composer IS the query), so the top border carries no
 * search slot — `searchable: false` reproduces the legacy border exactly.
 */
function renderCommandPalette(state: ClientState, W: number, rows: number): string[] {
	if (W <= 0 || rows <= 0) return [];
	const pal = state.palette;
	const items = Array.isArray(pal?.items) ? pal!.items : [];
	// Two-column layout: the usage column keeps a fixed share of the dialog and
	// the description gets the rest. `renderMenu` lets a long hint squeeze the
	// label, so the description is pre-truncated to the column it may occupy —
	// that keeps `/model [id|auto]` readable instead of collapsing to `/model …`.
	const contentW = Math.max(0, W - 6);
	const widestLabel = items.reduce(
		(a, it) => Math.max(a, plainWidth(it.usage ?? `/${it.name}`)),
		0,
	);
	const usageW = Math.min(28, Math.max(12, Math.floor(contentW * 0.27), widestLabel));
	const descW = contentW - usageW - 2;
	return renderMenu(
		{
			title: "◆ COMMANDS",
			items: items.map((it) => ({
				id: it.name,
				label: it.usage ?? `/${it.name}`,
				hint: descW >= 8 ? truncatePlain(it.description ?? "", descW) : "",
			})),
			selected: Math.floor(pal?.selected ?? 0),
			searchable: false,
			hint: "↑/↓ select · Tab complete · Enter run · Esc close",
			emptyText: "No matching commands — press Esc to clear",
			roles: dialogRoles(state),
		},
		W,
		rows,
	);
}

/**
 * The searchable model dialog (`/models`, inspired by OpenCode's picker): one
 * row per `provider/model` with the active pair marked `● … active`, windowed
 * around the selection, with the query echoed in the top border.
 */
function renderModelPicker(state: ClientState, W: number, rows: number): string[] {
	const picker = state.modelPicker;
	if (!picker || rows <= 0 || W <= 0) return [];
	const visible = visibleModelItems(picker);
	const selected = clampModelPickerSelection(picker);
	const query = oneLine(clean(picker.query ?? ""), 40).trim();
	return renderMenu(
		{
			title: "Select model",
			items: visible.map((it) => ({
				id: `${it.provider}/${it.model}`,
				label: `${it.provider}/${it.model}`,
				labelAccent: it.provider,
				hint: it.active ? "active" : (it.source ?? ""),
				active: it.active === true,
			})),
			selected,
			query,
			hint: dialogHint(W, "↑↓ select · Enter switch · type to search · Esc close"),
			emptyText: query ? `no models match "${query}"` : "no models available",
			roles: dialogRoles(state),
		},
		W,
		rows,
	);
}

/**
 * Rows visible under the /theme dialog's query: every whitespace-separated term
 * must appear in the row's `id`, `name` or `description` (case-insensitive).
 * Mirrors `visibleThemeItems` in src/tui.ts — duplicated here (5 lines) rather
 * than imported, because src/tui.ts imports `renderFrame` from this module and
 * importing back would create a runtime cycle.
 */
function visibleThemeRows(picker: ThemePickerState): ThemePickerItem[] {
	const items = Array.isArray(picker?.items) ? picker.items : [];
	const text = String(picker?.query ?? "").trim().toLowerCase();
	if (!text) return items.slice();
	const terms = text.split(/\s+/).filter(Boolean);
	return items.filter((it) => {
		if (!it || typeof it !== "object") return false;
		const hay = `${it.id} ${it.name ?? ""} ${it.description ?? ""}`.toLowerCase();
		return terms.every((t) => hay.includes(t));
	});
}

/**
 * The `/theme` picker: one row per theme in registry order, the live theme
 * marked `●`, filterable by typing (`dark`, `night`, `cy`, …).
 */
function renderThemePicker(state: ClientState, W: number, rows: number): string[] {
	const picker = state.themePicker;
	if (!picker || rows <= 0 || W <= 0) return [];
	const visible = visibleThemeRows(picker);
	const selected = visible.length
		? Math.max(0, Math.min(visible.length - 1, Math.trunc(Number(picker.selected) || 0)))
		: 0;
	const query = oneLine(clean(picker.query ?? ""), 40).trim();
	return renderMenu(
		{
			title: "Select theme",
			items: visible.map((t) => ({
				id: t.id,
				label: String(t.name ?? "").trim() || t.id,
				hint: t.description ?? "",
				active: t.active === true,
			})),
			selected,
			query,
			hint: dialogHint(W, "↑↓ select · Enter apply · type to search · Esc close"),
			emptyText: query ? `no themes match "${query}"` : "no themes available",
			roles: dialogRoles(state),
		},
		W,
		rows,
	);
}

/**
 * The `/sessions` picker: one row per session, the session this client is
 * attached to marked `●`. Not searchable — the list is short and Enter/Esc is
 * the whole interaction.
 */
function renderSessionPicker(state: ClientState, W: number, rows: number): string[] {
	const picker = state.sessionPicker;
	if (!picker || rows <= 0 || W <= 0) return [];
	const items = Array.isArray(picker.items) ? picker.items : [];
	const selected = items.length
		? Math.max(0, Math.min(items.length - 1, Math.trunc(Number(picker.selected) || 0)))
		: 0;
	const liveId = String(state.session?.id ?? "");
	return renderMenu(
		{
			title: "Sessions",
			items: items.map((s) => {
				const id = String(s?.id ?? "");
				const title = String(s?.title ?? "").trim();
				const label = String(s?.label ?? "").trim();
				return { id, label: title || label || id, active: liveId !== "" && id === liveId };
			}),
			selected,
			searchable: false,
			hint: dialogHint(W, "↑↓ select · Enter switch · Esc close"),
			emptyText: "no sessions",
			roles: dialogRoles(state),
		},
		W,
		rows,
	);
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

function surface(line: string, rgb?: string): string {
	if (!rgb) return line;
	const base = `\x1b[48;2;${rgb}m` + fg(CURRENT_ROLES.text);
	return base + line.replaceAll(RESET, RESET + base) + RESET;
}

export function renderFrame(state: ClientState, width: number, height: number): string {
	// Publish the active theme's role bag for the duration of this frame, then
	// restore the previous one. `stateRoles` never throws (unknown/absent ids
	// resolve to the default theme), and the `finally` means a throw inside the
	// renderer cannot leak a palette into the next frame.
	const prevRoles = CURRENT_ROLES;
	const prevThemeId = CURRENT_THEME_ID;
	const theme = stateTheme(state);
	CURRENT_ROLES = theme.roles;
	CURRENT_THEME_ID = theme.id;
	try {
		const frame = renderFrameWithRoles(state, width, height);
		return theme.surfaces && frame ? frame.split("\n").map(line => surface(line, theme.surfaces?.frame)).join("\n") : frame;
	} finally {
		CURRENT_ROLES = prevRoles;
		CURRENT_THEME_ID = prevThemeId;
	}
}

/** The body of `renderFrame`, run with `CURRENT_ROLES` already published. */
function renderFrameWithRoles(state: ClientState, width: number, height: number): string {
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
	const surfaces = stateTheme(state).surfaces;
	const split = !fullscreen && !state.mapHidden && W >= 30 && H >= 5 ? paneSplit(W, boxedPrompt) : null;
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

	// ---- overlay dialog: exactly ONE per frame, drawn by the shared renderMenu
	//      dialog and paid for out of the body budget. Precedence matches the
	//      keyboard focus order in src/tui.ts:
	//      /models  >  /theme  >  /sessions  >  `/` command palette.
	let modelPickerH = 0;
	let themePickerH = 0;
	let sessionPickerH = 0;
	let paletteH = 0;
	if (H >= 10) {
		// Rows available to a dialog (borders included): never more than 12, and
		// always leaving the header, one body row, the prompt bar and the footer.
		const maxDialog = Math.max(4, Math.min(12, H - chromeH - inputH - attachH - 2));
		if (state.modelPicker) {
			const visibleCount = visibleModelItems(state.modelPicker).length;
			modelPickerH = Math.min(2 + Math.max(1, Math.min(visibleCount || 1, 8)), maxDialog);
		} else if (state.themePicker) {
			const visibleCount = visibleThemeRows(state.themePicker).length;
			themePickerH = Math.min(2 + Math.max(1, Math.min(visibleCount || 1, 8)), maxDialog);
		} else if (state.sessionPicker) {
			const itemCount = Array.isArray(state.sessionPicker.items)
				? state.sessionPicker.items.length
				: 0;
			sessionPickerH = Math.min(2 + Math.max(1, Math.min(itemCount || 1, 8)), maxDialog);
		} else if (state.palette) {
			const itemCount = Array.isArray(state.palette.items) ? state.palette.items.length : 0;
			// Show the whole command list when there is room; otherwise scroll.
			paletteH = Math.min(2 + Math.max(1, itemCount), maxDialog);
		}
	}
	const bodyH = Math.max(
		0,
		H - chromeH - inputH - paletteH - modelPickerH - themePickerH - sessionPickerH - attachH,
	);

	const pushPane = (line: string, rgb?: string) => {
		const row = surface(line, rgb);
		lines.push(boxedPrompt ? frameBodyRow(row, W) : row);
	};
	if (state.mapHidden && !fullscreen) {
		for (const line of renderConversationPane(state, innerW, bodyH)) pushPane(line, surfaces?.conversation);
	} else if (fullscreen) {
		// Ctrl+A: the AGENT MAP takes the entire body — no conversation pane, no
		// divider, and no ROUND TABLE feed. Header, rails/input/footer and palette
		// keep their rows, so the frame is still exactly H lines of W columns.
		for (const l of renderRightPane(state, innerW, bodyH, true)) {
			pushPane(l, surfaces?.map);
		}
	} else if (W < 30) {
		// Very narrow terminal: stack the map pane above the conversation.
		const rightH = bodyH >= 2 ? Math.max(1, Math.floor(bodyH * 0.55)) : 0;
		const leftH = bodyH - rightH;
		for (const l of renderRightPane(state, innerW, rightH)) {
			pushPane(l, surfaces?.map);
		}
		for (const l of renderConversationPane(state, innerW, leftH)) {
			pushPane(l, surfaces?.conversation);
		}
	} else {
		// Keep the right pane's historical width by taking the two frame columns
		// out of the conversation pane (otherwise narrow maps lose a column).
		const cols = split ?? paneSplit(W, boxedPrompt);
		const left = renderConversationPane(state, cols.leftW, bodyH);
		const right = renderRightPane(state, cols.rightW, bodyH);
		const divider = paint("│", [fg(CURRENT_ROLES.rule)]);
		for (let i = 0; i < bodyH; i++) {
			const l = left[i] ?? fitLine("", cols.leftW);
			const r = right[i] ?? fitLine("", cols.rightW);
			const row = surface(l, surfaces?.conversation) + divider + surface(r, surfaces?.map);
			lines.push(boxedPrompt ? frameBodyRow(row, W) : row);
		}
	}

	// The overlay dialog (at most one, per the precedence above) sits directly
	// above the prompt bar. `dialogW` keeps one column of frame on each side.
	const dialogW = boxedPrompt ? Math.max(1, W - 4) : W;
	const pushDialog = (rows: string[]): void => {
		for (const l of rows) lines.push(boxedPrompt ? frameInsetRow(l, W) : l);
	};
	if (sessionPickerH > 0) pushDialog(renderSessionPicker(state, dialogW, sessionPickerH));
	if (paletteH > 0) pushDialog(renderCommandPalette(state, dialogW, paletteH));
	if (themePickerH > 0) pushDialog(renderThemePicker(state, dialogW, themePickerH));
	if (modelPickerH > 0) pushDialog(renderModelPicker(state, dialogW, modelPickerH));
	if (attachLine) lines.push(attachLine);
	lines.push(boxedPrompt ? renderPromptTop(W, splitCol) : renderRule(W));
	for (const l of shownInput) lines.push(l);
	lines.push(renderFooter(state, W, boxedPrompt));

	// Safety net: guarantees exactly `H` lines and exact widths at every size.
	while (lines.length < H) lines.push(fitLine("", W));
	// "Working" border animation: squares with decaying trails travel the frame
	// perimeter while work is in flight. A no-op on idle/degenerate frames, so
	// the frame is byte-identical to the plain render whenever nothing is running.
	const frame = lines.slice(0, H);
	return decorateFrameBorder(frame, W, {
		tick: tickOf(state),
		active: isWorkingState(state),
	}).join("\n");
}
