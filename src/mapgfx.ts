/**
 * RADIAL MAP PIXEL RENDERER â€” a terminal-graphics overlay for the AGENT MAP.
 *
 * The AGENT MAP pane in `src/render.ts` is a character canvas: TO in the middle,
 * a ring of 5x3 robot faces, orbit dots for the deeper layers, spokes for
 * "who reports to whom" and dotted paths for the pairs that are talking.  This
 * module paints the SAME picture at real pixel resolution and hands it to the
 * terminal as a sixel / kitty / iTerm2 image, so the same pane can glow.
 *
 *   renderMapOverlay(state, width, height, opts) -> "" | CUP(row,col) + image
 *
 * Contract
 * --------
 *   - PURE and DETERMINISTIC: no clock, no randomness, no I/O, no globals.  The
 *     same arguments always produce the same bytes, so the caller may compare or
 *     cache the string.
 *   - NEVER THROWS.  Every failure path (bad state, tiny pane, a fallback map, a
 *     throw inside a primitive, an unsupported protocol) returns "".
 *   - "" means "do not draw": the caller then leaves the character map alone.
 *   - Otherwise the return value is EXACTLY
 *         ESC [ <row> ; <col> H   +   encodeImage(raster, protocol)
 *     i.e. one CUP to the map pane's top-left CONTENT cell (1-based) followed by
 *     the encoder's complete stream.  Nothing else: no trailing home, no reset,
 *     no newline â€” the caller appends its own cursor anchor.
 *
 * Geometry (mirrors src/render.ts EXACTLY, so the picture always sits on the
 * character map it replaces)
 * -------------------------------------------------------------------------
 *   rows 1..H   : header(1) + body + [palette] + [attachments] + rule + input
 *                 + footer.  The body starts on frame row 2 and the first body
 *                 row of the right pane is the "AGENT MAP" section header, so
 *                 the map CONTENT starts on frame row 3.
 *   bodyH       = H - 3 (chrome) - inputH - paletteH - attachH
 *   framed      : W >= 12 → outer side rails at cols 1..W, interior W-2 wide
 *                 starting at col 2; otherwise legacy unframed width W at col 1
 *   fullscreen  : pane = interior width, contentH = bodyH - 1, col = interior start
 *   W < 30      : stacked; pane = interior width, rightH = floor(bodyH*0.55),
 *                 contentH = mapH - 1, col = interior start
 *   W >= 30     : leftW = floor(interiorW*0.66), pane = interiorW-1-leftW,
 *                 col = interior start + leftW + 1 (past the divider)
 *   mapH        : allocateRight(paneH, visibleAgents, wire.length).mapH
 *   contentH    = mapH - 1
 *
 * Gates (any of these â†’ "")
 * -----------------------------------------
 *   - protocol not one of "sixel" | "kitty" | "iterm2"
 *   - H <= 4 (renderFrame's short paths draw no body at all) or bodyH <= 0
 *   - no agents at all (the pane shows the "(no agents)" placeholder)
 *   - renderRoundMap() returns fallback: true (pane too small for the ring, more
 *     faces than the slot cap, no face to anchor the ring â€¦) â€” the character map
 *     fell back to the row map, so there is nothing radial to draw
 *   - pane smaller than the round map's own minimum (30 x 10)
 *   - the pixel canvas would exceed the cost budget (MAX_PANE_CELLS)
 *
 * Imports: only the pure exports of ./graphics, ./mapview, ./format and types
 * from ./types.  Nothing here touches the filesystem, the process or the clock.
 */

import type { AgentDef, ClientState, LinkState } from "./types";
import { renderRoundMap, type MapLinkLike, type MapOptions, type RoundMapNode } from "./mapview";
import { charWidth, stripAnsi } from "./format";
import { countPastedImageTokens } from "./paste";
import {
	createCanvas,
	DEFAULT_CELL,
	drawCircle,
	drawDisc,
	drawLine,
	drawRect,
	encodeImage,
	fillRect,
	plotBlend,
	rgba,
	toRaster,
	type Canvas,
	type GraphicsProtocol,
	type RasterImage,
} from "./graphics";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The state this renderer reads.  The TUI's frame state is `ClientState`; this
 * alias exists so callers can name the parameter type the way the design doc
 * does (`UiState`) without a second, drifting definition.
 */
export type UiState = ClientState;

export interface MapOverlayOpts {
	/** Terminal graphics protocol; anything but sixel/kitty/iterm2 draws nothing. */
	protocol: GraphicsProtocol;
	/** Cell size in pixels from the CSI 16t reply. Defaults to DEFAULT_CELL (10x20). */
	cell?: { widthPx: number; heightPx: number };
	/** Animation tick; falls back to `state.tick` when absent/NaN. */
	tick?: number;
}

/** Where the map pane's CONTENT area sits, in cells. Row/col are 1-based. */
export interface MapPaneGeometry {
	row: number;
	col: number;
	/** Content width in columns. */
	width: number;
	/** Content height in rows. */
	height: number;
}

// ---------------------------------------------------------------------------
// Constants (phase-locked with src/render.ts and src/mapview.ts)
// ---------------------------------------------------------------------------

/** Rows the frame chrome always spends: header + rule + footer. */
const CHROME_H = 3;
/** The input box wraps to at most this many rows (render.ts INPUT_MAX_LINES). */
const INPUT_MAX_LINES = 4;
/** Width of the "> " input prompt, in columns. */
const INPUT_PROMPT_W = 3;
/** Conversation/map split for wide terminals (render.ts CONVERSATION_SPLIT). */
const CONVERSATION_SPLIT = 0.66;
/** Below this width the frame stacks the map above the conversation. */
const NARROW_W = 30;
/** The round map's own minimum canvas (mapview ROUND_MIN_W / ROUND_MIN_H). */
const ROUND_MIN_W = 30;
const ROUND_MIN_H = 10;
/** Robot face box in cells (mapview ROBOT_W / ROBOT_H). */
const ROBOT_W = 5;
const ROBOT_H = 3;
/** Orbit-dot blink: 6-tick period, bright for the first 3 (mapview BLINK_*). */
const BLINK_PERIOD = 6;
const BLINK_ON_TICKS = 3;
/** Ticks for one full travel of a link packet. */
const PACKET_PERIOD = 8;
/** Frame row of the map content (header row 1, section header row 2). */
const CONTENT_ROW = 3;

/** Cost budget: cells of pane area we are willing to turn into pixels. */
const MAX_PANE_CELLS = 15000;
/** Cell-size clamp, so a bogus CSI 16t reply cannot explode the canvas. */
const MIN_CELL_PX = 4;
const MAX_CELL_PX = 64;
/** Hard ceiling on the pixel canvas (width * height). */
const MAX_CANVAS_PIXELS = 3_000_000;

/** Palette the finished raster is snapped to: one accent, else cool greys. */
/**
 * The 16 colours every pixel is snapped to before encoding (see snapRaster).
 * Kept TINY on purpose: each sixel band re-scans the width once per colour it
 * contains, so the encoder's cost is linear in the palette size — 16 entries
 * instead of 50 is the difference between ~8 ms and ~2 ms per frame.
 */
const SNAP_PALETTE: Array<[number, number, number]> = [
	[9, 12, 18], //  0  background
	[18, 24, 36], //  1  background inset
	[30, 40, 56], //  2  grid / ring
	[48, 62, 86], //  3  spoke
	[68, 88, 118], //  4  dim
	[98, 118, 148], //  5  dim bright
	[134, 152, 178], //  6  neutral
	[178, 192, 212], //  7  light
	[238, 242, 250], //  8  white (TO / hub)
	[255, 138, 120], //  9  accent (active link, running badge)
	[168, 88, 78], // 10  accent dim
	[122, 174, 242], // 11  layer 1
	[108, 196, 214], // 12  layer 2
	[116, 206, 176], // 13  layer 3
	[158, 206, 152], // 14  layer 4
	[194, 198, 140], // 15  layer 5
];

/** Node colours, indexed by layer 0..5 (the render.ts layer ramp, in RGB). */
const LAYER_RGB: Array<[number, number, number]> = [
	[238, 242, 250], // 0 â€” TO / the hub: white
	[122, 174, 242], // 1 â€” sky blue
	[108, 196, 214], // 2 â€” cyan
	[116, 206, 176], // 3 â€” teal
	[158, 206, 152], // 4 â€” green
	[194, 198, 140], // 5 â€” olive
];

const COL = {
	bg: rgba(9, 12, 18, 1),
	bgInset: rgba(14, 19, 28, 1),
	grid: rgba(34, 45, 62, 1),
	gridSoft: rgba(34, 45, 62, 0.55),
	spoke: rgba(60, 78, 104, 0.9),
	dim: rgba(96, 116, 146, 1),
	dimSoft: rgba(96, 116, 146, 0.45),
	neutral: rgba(178, 192, 212, 1),
	white: rgba(238, 242, 250, 1),
	accent: rgba(255, 138, 120, 1),
	accentSoft: rgba(255, 138, 120, 0.55),
	faceFill: rgba(22, 28, 40, 1),
	faceFillHub: rgba(34, 43, 60, 1),
};

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function num(v: unknown, fallback: number): number {
	const n = Number(v);
	return Number.isFinite(n) ? n : fallback;
}

function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
	const n = Math.floor(num(v, fallback));
	if (n < lo) return lo;
	if (n > hi) return hi;
	return n;
}

function mod(n: number, m: number): number {
	if (!Number.isFinite(n) || m <= 0) return 0;
	return ((Math.floor(n) % m) + m) % m;
}

/** Stable 32-bit FNV-1a â€” same hash mapview/render use to phase animations. */
function hashStr(s: string): number {
	let h = 2166136261 >>> 0;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h >>> 0;
}

/** Layer colour as an ARGB value, clamped into the ramp. */
function layerColor(layer: unknown, alpha = 1): number {
	const idx = clampInt(layer, 0, LAYER_RGB.length - 1, 0);
	const c = LAYER_RGB[idx]!;
	return rgba(c[0], c[1], c[2], alpha);
}

/**
 * The blink state of an orbit dot: bright for BLINK_ON_TICKS of every
 * BLINK_PERIOD ticks, phase-offset per agent â€” the SAME arithmetic as
 * mapview's `orbitBlinkOn` so the pixel dot and the glyph flash together.
 */
function orbitBlinkOn(agentId: string, tick: number): boolean {
	const phase = hashStr(String(agentId ?? "")) % BLINK_PERIOD;
	return mod(tick + phase, BLINK_PERIOD) < BLINK_ON_TICKS;
}

// ---------------------------------------------------------------------------
// Frame geometry â€” an exact re-derivation of src/render.ts's row arithmetic
// ---------------------------------------------------------------------------

/** Strip the input the way render.ts's cleanInput does (control codes gone). */
function cleanInputText(s: unknown): string {
	return stripAnsi(String(s ?? ""))
		.replace(/\r\n?/g, " ")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

/**
 * Line count `renderInputLines` produces, i.e. how many rows the input box
 * spends. Mirrors render.ts's wrapInputLines (break at the last space, else
 * hard-break, explicit newlines break too) but only counts rows.
 */
function inputLineCount(state: ClientState, W: number): number {
	if (W <= 3) return 1;
	const width = Math.max(1, W - INPUT_PROMPT_W);
	const text = cleanInputText(state?.input ?? "");
	let lines = 1;
	let curW = 0;
	let lastSpaceW = -1;

	for (const ch of text) {
		if (ch === "\n" || ch === "\r") {
			lines++;
			curW = 0;
			lastSpaceW = -1;
			continue;
		}
		const cw = charWidth(ch.codePointAt(0)!);
		if (curW + cw > width) {
			if (lastSpaceW >= 0) {
				lines++;
				curW -= lastSpaceW;
			} else if (curW > 0) {
				lines++;
				curW = 0;
			}
			lastSpaceW = -1;
			if (cw > width) {
				lines++;
				continue;
			}
		}
		curW += cw;
		if (ch === " ") lastSpaceW = curW;
	}
	return Math.max(1, lines);
}

/**
 * Rows the attachment strip takes: 1 only when at least one queued image is NOT
 * already represented inline in the prompt input as a `[Pasted image]` token
 * (mirrors render.ts renderAttachmentsLine).
 */
function attachRows(state: ClientState): number {
	const list = Array.isArray(state?.attachments) ? state.attachments : [];
	const valid = list.filter((p) => typeof p === "string" && p.trim().length > 0);
	if (valid.length === 0) return 0;
	return valid.length > countPastedImageTokens(state?.input ?? "") ? 1 : 0;
}

/** Rows the slash-command palette takes (mirrors render.ts's paletteH). */
function paletteRows(state: ClientState, H: number, inputH: number, attachH: number): number {
	const pal = state?.palette;
	if (!pal || (state as { modelPicker?: unknown }).modelPicker || H < 10) return 0;
	const items = Array.isArray((pal as { items?: unknown[] }).items)
		? ((pal as { items?: unknown[] }).items as unknown[]).length
		: 0;
	const wanted = 2 + Math.max(1, items);
	const maxPal = Math.max(4, Math.min(12, H - CHROME_H - inputH - attachH - 2));
	return Math.min(wanted, maxPal);
}

/** mapview's roundSlotCap â€” the sanity ceiling on how many faces may share a ring. */
function roundSlotCap(w: number, h: number): number {
	const ww = Math.max(0, Math.trunc(num(w, 0)));
	const hh = Math.max(0, Math.trunc(num(h, 0)));
	const area = (ww * Math.max(0, hh - 4)) / 220;
	return Math.min(20, Math.max(8, Math.floor(area)));
}

/** render.ts allocateRight â€” the map keeps every row the round table does not need. */
function allocateRight(h: number, mapN: number, wireN: number): { mapH: number; wireH: number } {
	if (h <= 0) return { mapH: 0, wireH: 0 };
	const hasW = wireN > 0;
	const wantWire = hasW ? 1 + wireN : h >= 12 ? 2 : 0;
	const wireMin = hasW ? (wireN >= 2 ? 3 : 2) : 0;
	const mapMin = 2;
	if (h <= mapMin) return { mapH: h, wireH: 0 };

	let wireH = 0;
	if (wantWire > 0) {
		const cap = Math.max(wireMin, Math.floor(h * 0.4));
		wireH = Math.min(wantWire, cap, Math.max(0, h - mapMin));
		if (wireH < wireMin) wireH = Math.min(wireMin, Math.max(0, h - mapMin));
	}
	wireH = Math.max(0, Math.min(wireH, Math.max(0, h - mapMin)));
	if (wireH === 1) wireH = 0;
	return { mapH: h - wireH, wireH };
}

/** The agents the map shows â€” render.ts renderRightPane's visibility rule. */
function visibleAgents(state: ClientState): { agents: AgentDef[]; toId: string } {
	const all = (Object.values(state?.agents ?? {}) as unknown[]).filter(
		(a) => !!a && typeof a === "object",
	) as AgentDef[];
	const rootId = String(state?.session?.rootAgentId ?? "");
	let toId = rootId;
	if (!all.some((a) => String(a.id ?? "") === rootId && rootId !== "")) {
		const fallbackTo = all.find(
			(a) => Number(a.layer) === 0 && (a.parentId === null || a.parentId === undefined),
		);
		if (fallbackTo) toId = String(fallbackTo.id ?? "");
	}
	const selectedId = String(state?.selectedAgentId ?? "");
	const agents = all.filter((a) => {
		const id = String(a.id ?? "");
		if (id !== "" && id === toId) return true; // TO is never hidden
		if (a.status === "cancelled") return false;
		if (a.status === "running" || a.status === "queued" || a.status === "error") return true;
		if (id !== "" && id === selectedId) return true;
		return false;
	});
	return { agents, toId };
}

/** Links that survive between the visible agents only. */
function visibleLinks(state: ClientState, agents: AgentDef[]): LinkState[] {
	const ids = new Set(agents.map((a) => String(a.id ?? "")));
	const all = Object.values(state?.links ?? {}).filter(Boolean) as LinkState[];
	return all.filter((l) => ids.has(String(l.aId ?? "")) && ids.has(String(l.bId ?? "")));
}

/**
 * Where the map pane's content sits, in cells, for a `width` x `height`
 * terminal. Returns null when the frame shows no map content at all.
 */
export function mapPaneGeometry(state: ClientState, width: number, height: number): MapPaneGeometry | null {
	const W = Math.max(1, Math.floor(num(width, 0)));
	const H = Math.max(0, Math.floor(num(height, 0)));
	if (H <= 4) return null; // renderFrame draws no body at these heights

	const attachH = attachRows(state);
	const inputH = Math.max(1, Math.min(inputLineCount(state, W), Math.max(1, H - CHROME_H - attachH - 1)));
	const paletteH = paletteRows(state, H, inputH, attachH);
	const bodyH = Math.max(0, H - CHROME_H - inputH - paletteH - attachH);
	if (bodyH <= 0) return null;

	const { agents } = visibleAgents(state);
	const wireN = Array.isArray(state?.wire) ? state.wire.length : 0;
	const fullscreen = (state as { mapFullscreen?: boolean } | undefined)?.mapFullscreen === true;

	const framed = W >= 12; // renderFrame's boxedPrompt width gate (H > 4 here)
	const interiorW = framed ? Math.max(1, W - 2) : W;
	const interiorCol0 = framed ? 1 : 0; // 0-based column where the interior starts
	const interiorCol = interiorCol0 + 1; // 1-based column

	let paneW: number;
	let col: number;
	let paneH: number;

	if (fullscreen) {
		paneW = interiorW;
		col = interiorCol;
		paneH = bodyH;
	} else if (W < NARROW_W) {
		paneW = interiorW;
		col = interiorCol;
		paneH = bodyH >= 2 ? Math.max(1, Math.floor(bodyH * 0.55)) : 0;
	} else {
		const leftW = Math.max(
			1,
			Math.min(interiorW - 1, Math.floor(W * CONVERSATION_SPLIT) - (framed ? 2 : 0)),
		);
		paneW = Math.max(1, interiorW - 1 - leftW);
		col = interiorCol0 + leftW + 2; // past the divider
		paneH = bodyH;
	}
	if (paneH <= 0) return null;

	const alloc = fullscreen ? { mapH: paneH, wireH: 0 } : allocateRight(paneH, agents.length, wireN);
	const contentH = Math.max(0, alloc.mapH - 1); // minus the "AGENT MAP" header row
	if (contentH <= 0) return null;

	return { row: CONTENT_ROW, col, width: paneW, height: contentH };
}

// ---------------------------------------------------------------------------
// Canvas side: coordinates, snapping
// ---------------------------------------------------------------------------

interface CellSize {
	widthPx: number;
	heightPx: number;
}

function resolveCell(cell: MapOverlayOpts["cell"]): CellSize {
	const w = clampInt(cell?.widthPx, MIN_CELL_PX, MAX_CELL_PX, DEFAULT_CELL.widthPx);
	const h = clampInt(cell?.heightPx, MIN_CELL_PX, MAX_CELL_PX, DEFAULT_CELL.heightPx);
	return { widthPx: w, heightPx: h };
}

/** Pixel centre of a node: the middle of its 5x3 box (face) or of its cell (dot). */
function nodeCenter(node: RoundMapNode, cell: CellSize): { x: number; y: number } {
	if (node.kind === "orbit") {
		return {
			x: (num(node.x, 0) + 0.5) * cell.widthPx,
			y: (num(node.y, 0) + 0.5) * cell.heightPx,
		};
	}
	return {
		x: (num(node.x, 0) + ROBOT_W / 2) * cell.widthPx,
		y: (num(node.y, 0) + ROBOT_H / 2) * cell.heightPx,
	};
}

/** Nearest entry of a fixed palette (squared RGB distance, ties â†’ lowest index). */
function nearestPaletteIndex(palette: Array<[number, number, number]>, rgb: [number, number, number]): number {
	let best = 0;
	let bestD = Number.POSITIVE_INFINITY;
	for (let i = 0; i < palette.length; i++) {
		const c = palette[i]!;
		const dr = c[0] - rgb[0];
		const dg = c[1] - rgb[1];
		const db = c[2] - rgb[2];
		const d = dr * dr + dg * dg + db * db;
		if (d < bestD) {
			bestD = d;
			best = i;
		}
	}
	return best;
}

/**
 * Snap a raster to a small fixed palette so the encoder's colour registers stay
 * few: each sixel band re-scans the full width once per colour it contains, so
 * palette size drives both the byte count and the CPU cost.
 *
 * Every source palette entry is mapped to its nearest SNAP_PALETTE entry, then
 * IDENTICAL targets are collapsed, so the output palette never holds two
 * entries with the same RGB. The output palette is rebuilt in first-seen pixel
 * order (exactly like `toRaster`), so the result is deterministic; pixel
 * geometry is untouched — same width, same height, one index per pixel.
 */
function snapPalette(srcPalette: Array<[number, number, number]>): number[] {
	return srcPalette.map((c) => nearestPaletteIndex(SNAP_PALETTE, [num(c?.[0], 0), num(c?.[1], 0), num(c?.[2], 0)]));
}

/** Rewrite a raster's pixels through `targetOf` (source index → snap index). */
function applySnap(targetOf: number[], img: RasterImage): RasterImage {
	const target = targetOf;
	const remap: number[] = new Array(target.length).fill(-1);
	const outPalette: Array<[number, number, number]> = [];
	const count = img.width * img.height;
	const outPixels = new Uint8Array(count);
	for (let i = 0; i < count; i++) {
		let ci = Math.floor(Number(img.pixels[i] ?? 0));
		if (!Number.isFinite(ci) || ci < 0) ci = 0;
		if (ci >= target.length) ci = Math.max(0, target.length - 1);
		const t = target[ci] ?? 0;
		let mapped = remap[t]!;
		if (mapped < 0) {
			mapped = outPalette.length;
			outPalette.push(SNAP_PALETTE[t] ?? SNAP_PALETTE[0]!);
			remap[t] = mapped;
		}
		outPixels[i] = mapped;
	}
	if (outPalette.length === 0) outPalette.push(SNAP_PALETTE[0]!);
	return { width: img.width, height: img.height, palette: outPalette, pixels: outPixels };
}
// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

interface Ctx {
	canvas: Canvas;
	cell: CellSize;
	tick: number;
}

/** Dotted straight path between two pixel points, plus a travelling packet. */
function drawLinkPath(
	ctx: Ctx,
	ax: number,
	ay: number,
	bx: number,
	by: number,
	phaseSeed: number,
	reverse: boolean,
): void {
	const dx = bx - ax;
	const dy = by - ay;
	const len = Math.hypot(dx, dy);
	if (!(len > 1)) return;

	// Dots every ~10 px along the path, skipping both endpoints (they are nodes).
	const step = 10;
	const dots = Math.max(1, Math.floor(len / step));
	for (let i = 1; i < dots; i++) {
		const t = i / dots;
		const x = ax + dx * t;
		const y = ay + dy * t;
		drawDisc(ctx.canvas, x, y, 1.6, COL.accentSoft);
	}

	// One bright packet per link, travelling start â†’ end each PACKET_PERIOD ticks.
	const p = mod(ctx.tick + phaseSeed, PACKET_PERIOD) / PACKET_PERIOD;
	const t = reverse ? 1 - p : p;
	const px = ax + dx * t;
	const py = ay + dy * t;
	const r = Math.max(2.5, ctx.cell.widthPx * 0.22);
	drawDisc(ctx.canvas, px, py, r * 2.4, COL.accentSoft);
	drawDisc(ctx.canvas, px, py, r, COL.accent);
}

/**
 * Ring outline with the SAME pixels as graphics.drawCircle, but without walking
 * the whole bounding box.
 *
 * drawCircle loops every pixel of the (2r+2)^2 box and calls Math.hypot on each
 * one. On the fullscreen 160x45 map the depth rings have r = 145 ... 608, so the
 * box of the outermost ring alone is ~1.5M pixels while only the 1.5px-wide
 * annulus (|dist - r| < 1.5 -- the sole region where cov > 0) can ever blend:
 * measured 2.74M hypot() calls per frame for ~28k blended pixels, i.e. 3.3x the
 * whole 1280x640 canvas, nearly all of it off-band.
 *
 * Here the annulus is solved per scanline (dx^2 < (r+1.5)^2 - dy^2) and each row
 * visits only the two x-intervals that can hold a covered pixel. Coverage is
 * then computed with the SAME expression as drawCircle (Math.hypot, clamp into
 * 0..1, `cov > 0` guard) and drawn with the SAME exported plotBlend, in the same
 * y-then-x order, so the output is bit-identical: no new maths, only a tighter
 * iteration set. The interval bounds are padded by a pixel and act purely as a
 * filter -- the `cov > 0` guard stays the authority on what gets drawn.
 */
function drawRing(canvas: Canvas, cx: number, cy: number, r: number, color: number): void {
	const radius = Math.abs(Number(r));
	if (!Number.isFinite(radius) || radius <= 0) return;
	const outer = radius + 1.5;
	const outer2 = outer * outer;
	const inner = radius - 1.5;
	const inner2 = inner > 0 ? inner * inner : -1;
	const y0 = Math.max(0, Math.floor(cy - outer) - 1);
	const y1 = Math.min(canvas.height - 1, Math.ceil(cy + outer) + 1);
	const xMin = Math.max(0, Math.floor(cx - outer) - 1);
	const xMax = Math.min(canvas.width - 1, Math.ceil(cx + outer) + 1);
	for (let y = y0; y <= y1; y++) {
		const dy = y - cy;
		const hi2 = outer2 - dy * dy;
		if (!(hi2 > 0)) continue;
		const hi = Math.sqrt(hi2);
		const lo2 = inner2 - dy * dy;
		if (lo2 > 0) {
			// This row crosses the hole: the annulus is two separate x-intervals.
			const lo = Math.sqrt(lo2);
			const l0 = Math.max(xMin, Math.floor(cx - hi) - 1);
			const l1 = Math.min(xMax, Math.ceil(cx - lo) + 1);
			const r0 = Math.max(xMin, Math.floor(cx + lo) - 1);
			const r1 = Math.min(xMax, Math.ceil(cx + hi) + 1);
			if (l1 >= r0) {
				// The pad (or clamping) merged the arcs: one pass, no double blend.
				for (let x = l0; x <= r1; x++) blendRingPixel(canvas, x, y, cx, cy, radius, color);
			} else {
				for (let x = l0; x <= l1; x++) blendRingPixel(canvas, x, y, cx, cy, radius, color);
				for (let x = r0; x <= r1; x++) blendRingPixel(canvas, x, y, cx, cy, radius, color);
			}
		} else {
			const a = Math.max(xMin, Math.floor(cx - hi) - 1);
			const b = Math.min(xMax, Math.ceil(cx + hi) + 1);
			for (let x = a; x <= b; x++) blendRingPixel(canvas, x, y, cx, cy, radius, color);
		}
	}
}

/** One candidate pixel of a ring: drawCircle's exact coverage maths, verbatim. */
function blendRingPixel(canvas: Canvas, x: number, y: number, cx: number, cy: number, radius: number, color: number): void {
	const d = Math.abs(Math.hypot(x - cx, y - cy) - radius);
	const cov = Math.max(0, Math.min(1, 1 - d + 0.5));
	if (cov > 0) plotBlend(canvas, x, y, color, cov);
}

/** A robot face: rounded box, two eyes, a mouth and an antenna. */
function drawFace(ctx: Ctx, node: RoundMapNode, isHub: boolean): void {
	const { canvas, cell } = ctx;
	const bx = num(node.x, 0) * cell.widthPx;
	const by = num(node.y, 0) * cell.heightPx;
	const bw = ROBOT_W * cell.widthPx;
	const bh = ROBOT_H * cell.heightPx;
	const layer = clampInt(node.layer, 0, LAYER_RGB.length - 1, 0);
	const body = isHub ? COL.faceFillHub : COL.faceFill;
	const line = layerColor(layer, isHub ? 1 : 0.95);
	const stroke = Math.max(1, Math.round(Math.min(cell.widthPx, cell.heightPx) * 0.08));

	// Antenna: a stem from the top-centre and a tip dot.
	const midX = bx + bw / 2;
	const stemTop = by - bh * 0.22;
	if (stemTop > 1) {
		drawLine(canvas, midX, by + 2, midX, stemTop, layerColor(layer, 0.75));
		drawDisc(canvas, midX, stemTop, Math.max(1.6, cell.widthPx * 0.14), isHub ? COL.accent : line);
	}

	// Body: a filled plate with a two-pixel inset so the stroke reads as an edge.
	fillRect(canvas, bx + stroke, by + stroke, bw - stroke * 2, bh - stroke * 2, body);
	drawRect(canvas, bx + stroke, by + stroke, bw - stroke * 2, bh - stroke * 2, line);

	// Eyes: two bright discs in the layer colour (they "look at" the viewer).
	const eyeR = Math.max(2, Math.min(bh * 0.13, bw * 0.11));
	const eyeY = by + bh * 0.42;
	const eyeColour = isHub ? COL.white : line;
	drawDisc(canvas, bx + bw * 0.32, eyeY, eyeR, eyeColour);
	drawDisc(canvas, bx + bw * 0.68, eyeY, eyeR, eyeColour);
	// A dim pupil keeps the eyes from reading as featureless blobs.
	drawDisc(canvas, bx + bw * 0.32, eyeY, eyeR * 0.42, COL.bg);
	drawDisc(canvas, bx + bw * 0.68, eyeY, eyeR * 0.42, COL.bg);

	// Mouth: a short bar.
	drawLine(canvas, bx + bw * 0.36, by + bh * 0.72, bx + bw * 0.64, by + bh * 0.72, layerColor(layer, 0.6));

	// Status badge in the top-right corner of the box.
	const status = String(node.status ?? "");
	const badgeR = Math.max(2, cell.widthPx * 0.16);
	if (status === "running" || status === "error") {
		drawDisc(canvas, bx + bw - badgeR * 1.2, by + badgeR * 1.2, badgeR, COL.accent);
	} else if (status === "queued") {
		drawDisc(canvas, bx + bw - badgeR * 1.2, by + badgeR * 1.2, badgeR, COL.neutral);
	}

	// Selection: a halo ring around the box, plus a gentle expanding pulse ring
	// (R3 — more map animation). The pulse period is 6 ticks, a divisor of the
	// pixel overlay's 24-tick period (lcm(6, 8)), so the memo/cadence contract
	// in perf-mapgfx-memo is unchanged.
	if (node.selected) {
		const haloR = Math.max(bw, bh) * 0.62;
		drawCircle(canvas, midX, by + bh / 2, haloR, COL.accent);
		const pulse = mod(ctx.tick, 6) / 6;
		drawCircle(canvas, midX, by + bh / 2, haloR * (1 + pulse * 0.38), COL.accentSoft);
	}
}

/** An orbit dot on one of the deeper rings, blinking with its agent's phase. */
function drawOrbitDot(ctx: Ctx, node: RoundMapNode, tick: number): void {
	const c = nodeCenter(node, ctx.cell);
	const on = orbitBlinkOn(String(node.agentId ?? ""), tick);
	const layer = clampInt(node.layer, 0, LAYER_RGB.length - 1, 0);
	const r = Math.max(1.8, Math.min(ctx.cell.widthPx, ctx.cell.heightPx) * 0.2);
	if (on) {
		drawDisc(ctx.canvas, c.x, c.y, r * 2.2, layerColor(layer, 0.28));
		drawDisc(ctx.canvas, c.x, c.y, r, layerColor(layer, 1));
	} else {
		drawDisc(ctx.canvas, c.x, c.y, r * 0.85, COL.dim);
	}
	if (node.selected) drawCircle(ctx.canvas, c.x, c.y, r * 2.6, COL.accent);
}

/** The whole picture, on a fresh canvas sized exactly to the pane's content. */
function paintMap(
	nodes: RoundMapNode[],
	links: MapLinkLike[],
	paneW: number,
	paneH: number,
	cell: CellSize,
	tick: number,
	toId: string,
): Canvas {
	const w = paneW * cell.widthPx;
	const h = paneH * cell.heightPx;
	const canvas = createCanvas(w, h);
	const ctx: Ctx = { canvas, cell, tick };

	// 1. Background plate + a 1px inner frame.
	fillRect(canvas, 0, 0, w, h, COL.bg);
	fillRect(canvas, 1, 1, w - 2, h - 2, COL.bgInset);
	drawRect(canvas, 0.5, 0.5, w, h, COL.gridSoft);

	// The hub: TO (ring 0) or the node the round map anchored on.
	const hub =
		nodes.find((n) => Number(n.ring) === 0) ??
		nodes.find((n) => String(n.agentId ?? "") === toId) ??
		nodes.find((n) => Number(n.layer) === 0) ??
		null;
	const hubCentre = hub
		? nodeCenter(hub, cell)
		: { x: (paneW / 2) * cell.widthPx, y: (paneH / 2) * cell.heightPx };

	// 2. Depth rings: one faint circle per ring index present.
	const ringRadii = new Map<number, number>();
	for (const n of nodes) {
		const ring = Number(n.ring);
		if (!Number.isFinite(ring) || ring < 1) continue;
		const c = nodeCenter(n, cell);
		const d = Math.hypot(c.x - hubCentre.x, c.y - hubCentre.y);
		const prev = ringRadii.get(ring);
		if (prev === undefined || d > prev) ringRadii.set(ring, d);
	}
	for (const [, r] of [...ringRadii.entries()].sort((a, b) => a[0] - b[0])) {
		if (r > 4) drawRing(canvas, hubCentre.x, hubCentre.y, r, COL.grid);
	}

	// 3. Spokes: every node to its supervisor (or to the hub when it has none).
	const byId = new Map<string, RoundMapNode>();
	for (const n of nodes) byId.set(String(n.agentId ?? ""), n);
	for (const n of nodes) {
		if (n === hub) continue;
		const sup = String(n.supervisorId ?? "");
		const target = (sup !== "" ? byId.get(sup) : undefined) ?? hub;
		const a = target ? nodeCenter(target, cell) : hubCentre;
		const b = nodeCenter(n, cell);
		if (Math.hypot(b.x - a.x, b.y - a.y) < 2) continue;
		drawLine(canvas, a.x, a.y, b.x, b.y, COL.spoke);
	}

	// 4. Talking links: dotted path + one travelling packet each.
	for (const l of links) {
		const na = byId.get(String(l.aId ?? ""));
		const nb = byId.get(String(l.bId ?? ""));
		if (!na || !nb) continue;
		const a = nodeCenter(na, cell);
		const b = nodeCenter(nb, cell);
		const key = String(l.key ?? `${l.aId ?? ""}|${l.bId ?? ""}`);
		drawLinkPath(ctx, a.x, a.y, b.x, b.y, hashStr(key) % PACKET_PERIOD, l.lastFrom === "b");
	}

	// 5. Nodes on top: orbit dots first, faces last (the hub above everything).
	const dots = nodes.filter((n) => n.kind === "orbit");
	const faces = nodes.filter((n) => n.kind !== "orbit" && n !== hub);
	for (const n of dots) drawOrbitDot(ctx, n, tick);
	for (const n of faces) drawFace(ctx, n, false);
	if (hub) {
		// A soft glow behind the hub, then the hub face on top of it.
		drawRing(canvas, hubCentre.x, hubCentre.y, Math.max(ROBOT_W * cell.widthPx, ROBOT_H * cell.heightPx) * 0.72, COL.grid);
		drawFace(ctx, hub, true);
	}

	return canvas;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Render the AGENT MAP pane as a terminal image.
 *
 * Returns "" when it must not (or cannot) draw, otherwise
 * `CUP(row,col) + encodeImage(raster, protocol)`. Never throws.
 */
export function renderMapOverlay(
	state: UiState,
	width: number,
	height: number,
	opts: MapOverlayOpts,
): string {
	try {
		const protocol = (opts ?? ({} as MapOverlayOpts)).protocol;
		if (protocol !== "sixel" && protocol !== "kitty" && protocol !== "iterm2") return "";

		// Every geometry gate, the character map and the pixels all live in
		// renderMapRaster; this function only adds the protocol check, the
		// encode and the CUP the caller asked for.
		const built = renderMapRaster(state, width, height, opts);
		if (!built) return "";

		const encoded = encodeImage(built.raster, protocol);
		if (typeof encoded !== "string" || encoded.length === 0) return "";

		return `\x1b[${built.geometry.row};${built.geometry.col}H${encoded}`;
	} catch {
		return "";
	}
}

// ---------------------------------------------------------------------------
// Introspection (for tests and for the caller's own diagnostics)
// ---------------------------------------------------------------------------

export interface MapRasterResult {
	/** The snapped, encoder-ready image (same pixels renderMapOverlay encodes). */
	raster: RasterImage;
	/** Where the pane sat on screen, in cells (1-based row/col, size in cells). */
	geometry: MapPaneGeometry;
	/** The character map's nodes — the coordinates the picture was painted from. */
	nodes: RoundMapNode[];
	/** Cell size actually used, after the clamp applied to `opts.cell`. */
	cell: { widthPx: number; heightPx: number };
	/** The animation tick actually used (opts.tick, else state.tick, else 0). */
	tick: number;
}

/**
 * The raster `renderMapOverlay` would encode, WITHOUT encoding it — the same
 * gates apply. Returns null whenever `renderMapOverlay` would return "".
 * Handy for tests and for callers that want to inspect the picture.
 */
export function renderMapRaster(
	state: UiState,
	width: number,
	height: number,
	opts?: { cell?: { widthPx: number; heightPx: number }; tick?: number },
): MapRasterResult | null {
	try {
		if (!state || typeof state !== "object") return null;
		const geo = mapPaneGeometry(state, width, height);
		if (!geo) return null;
		if (geo.width < ROUND_MIN_W || geo.height < ROUND_MIN_H) return null;
		if (geo.width * geo.height > MAX_PANE_CELLS) return null;

		const { agents, toId } = visibleAgents(state);
		if (agents.length === 0) return null;
		if (agents.filter((a) => Number(a.layer) <= 1).length > roundSlotCap(geo.width, geo.height)) return null;

		const links = visibleLinks(state, agents);
		const tickArg = Number(opts?.tick);
		const tick = Number.isFinite(tickArg)
			? Math.floor(tickArg)
			: Number.isFinite(Number(state.tick))
				? Math.floor(Number(state.tick))
				: 0;

		const mapOpts: MapOptions = {
			width: geo.width,
			height: geo.height,
			tick,
			selectedAgentId: String(state.selectedAgentId ?? ""),
			rootAgentId: String(state.session?.rootAgentId ?? ""),
			showTask: true,
			links: links as MapLinkLike[],
			agents,
		};
		const round = renderRoundMap(mapOpts);
		if (!round || round.fallback === true) return null;
		const nodes = Array.isArray(round.nodes) ? round.nodes.filter((n) => n && typeof n === "object") : [];
		if (nodes.length === 0) return null;

		const cell = resolveCell(opts?.cell);
		const pixelsW = geo.width * cell.widthPx;
		const pixelsH = geo.height * cell.heightPx;
		if (pixelsW <= 0 || pixelsH <= 0 || pixelsW * pixelsH > MAX_CANVAS_PIXELS) return null;

		const canvas = paintMap(nodes, links as MapLinkLike[], geo.width, geo.height, cell, tick, toId);
		const raw = toRaster(canvas);
		const raster = applySnap(snapPalette(raw.palette), raw);
		if (raster.width !== pixelsW || raster.height !== pixelsH) return null;

		return { raster, geometry: geo, nodes, cell, tick };
	} catch {
		return null;
	}
}

/**
 * Pure internals exposed for tests only. These are the bits of the animation
 * and colour model that must stay in lockstep with src/mapview.ts (the
 * character map): the blink clock and the FNV-1a id hash. Do not use them as
 * API - they are an implementation detail of this module.
 */
export const __mapGfxInternals = {
	hashStr,
	orbitBlinkOn,
	nearestPaletteIndex,
	mod,
	BLINK_PERIOD,
	BLINK_ON: BLINK_ON_TICKS,
	PACKET_PERIOD,
	MAX_PANE_CELLS,
	MAX_CANVAS_PIXELS,
	ROUND_MIN_W,
	ROUND_MIN_H,
	SNAP_PALETTE_SIZE: SNAP_PALETTE.length,
};

export default renderMapOverlay;
