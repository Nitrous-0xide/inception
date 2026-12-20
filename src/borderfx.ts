/**
 * Border FX — the "working" animation for the INCEPTION TUI.
 *
 * While work is in flight, a couple of bright square blocks travel around the
 * frame's outer border perimeter, each dragging a long decaying trail behind
 * it (8 lit cells per square, head included, advancing 2 cells per 100 ms
 * tick). Everything here is PURE and DETERMINISTIC: the whole animation derives
 * from a single integer `tick` (the TUI bumps `state.tick` every 100 ms), so
 * the same (lines, width, options) always renders the same bytes. No clock, no
 * randomness, no I/O, no timers.
 *
 * Wiring (one line, at the end of `renderFrame`):
 *
 *     return decorateFrameBorder(frame, W, {
 *         tick: tickOf(state),
 *         active: isWorkingState(state),
 *     }).join("\n");
 *
 * The overlay is ANSI-aware: a "column" is a display column, never a string
 * index. Rows are re-emitted with every original escape sequence intact, and
 * only cells whose plain glyph is a border glyph are ever replaced — so labels
 * sitting on the border (footer hints, dialog titles) are skipped by the
 * squares rather than corrupted, and no row's display width ever changes.
 */

import { ANSI, charWidth, fg, plainWidth, stripAnsi, strWidth } from "./format";

// ---------------------------------------------------------------------------
// Tunables (exported so the renderer / tests can reference them)
// ---------------------------------------------------------------------------

/** Cells the leading square advances per tick. 2 cells / 100 ms = 20 cells/second. */
export const BORDER_FX_ADVANCE = 2;

/** How many squares travel the perimeter. */
export const BORDER_FX_COUNT = 2;

/** Cells lit per square, including the head (head + 7 decaying trail cells). */
export const BORDER_FX_TRAIL = 8;

/**
 * Default trail colour ramp (256-colour codes), brightest (head) first.
 * Must be at least {@link BORDER_FX_TRAIL} long so every trail level gets its
 * own step; a de-saturated blue ramp that darkens monotonically (39 → 19).
 */
export const BORDER_FX_COLORS: readonly number[] = [39, 33, 27, 26, 25, 24, 20, 19];

/**
 * Glyph ramp, indexed by trail level: `█` (head) → `▓` → `▒` → `░`.
 * Every glyph is display width 1 (verified against format.ts charWidth).
 *
 * The ramp is deliberately shorter than the trail: levels 0..3 render
 * `█ ▓ ▒ ░` and levels 4..7 clamp to the last entry (`░`), so the tail of the
 * trail fades through its COLOUR (see {@link BORDER_FX_COLORS}) rather than
 * through more glyph steps. The clamp is `Math.min(level, GLYPHS.length - 1)`.
 */
export const BORDER_FX_GLYPHS: readonly string[] = ["█", "▓", "▒", "░"];

/**
 * Glyphs the overlay is allowed to replace: ONLY straight rails (`─` horizontal,
 * `│` vertical) plus the overlay's own trail glyphs (so re-decorating a frame
 * stays stable). Text is never eligible.
 *
 * Corners (`╭ ╮ ╰ ╯`) and junctions (`├ ┤ ┬ ┴`) are deliberately NOT eligible:
 * they carry the frame's geometry — the silhouette of the header and the joints
 * where the pane divider meets the borders. Repainting one turns a joint into an
 * anonymous block and the frame stops reading as a frame; the animation is meant
 * to travel the rails between those joints, not erase them.
 */
const BORDER_GLYPHS: ReadonlySet<string> = new Set([
	...["─", "│"],
	...BORDER_FX_GLYPHS,
]);

/** Minimum frame size the overlay will touch at all. */
const MIN_SIZE = 4;

const ESC_RE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/y;
const SGR_RE = /^\x1b\[[0-9;]*m$/;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface BorderFxOptions {
	/** Advance the animation by this many frames (the TUI bumps state.tick every 100 ms). */
	tick: number;
	/** True only while work is in flight; when false the frame is returned untouched. */
	active: boolean;
	/** 256-colour codes for the trail, brightest (leading square) first. Optional — default to a blue ramp. */
	colors?: readonly number[];
	/** How many squares travel the perimeter (default {@link BORDER_FX_COUNT}). */
	count?: number;
	/** Cells lit per square, head included (default {@link BORDER_FX_TRAIL}). */
	trail?: number;
}

/**
 * Pure helper: the perimeter cell order of a width x height frame, as {row,col} pairs.
 *
 * Walks the outer rectangle clockwise as a closed loop with no duplicated
 * corners: top edge left→right, right edge top→bottom, bottom edge
 * right→left, left edge bottom→top. Length is `2*(W+H) - 4` for W,H >= 2;
 * degenerate sizes collapse to the single row / column they can express.
 */
export function perimeterCells(width: number, height: number): Array<{ row: number; col: number }> {
	const w = Math.floor(width);
	const h = Math.floor(height);
	if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return [];

	const cells: Array<{ row: number; col: number }> = [];
	if (h === 1) {
		for (let c = 0; c < w; c++) cells.push({ row: 0, col: c });
		return cells;
	}
	if (w === 1) {
		for (let r = 0; r < h; r++) cells.push({ row: r, col: 0 });
		return cells;
	}
	for (let c = 0; c < w; c++) cells.push({ row: 0, col: c }); // top edge, left -> right
	for (let r = 1; r < h; r++) cells.push({ row: r, col: w - 1 }); // right edge, top -> bottom
	for (let c = w - 2; c >= 0; c--) cells.push({ row: h - 1, col: c }); // bottom edge, right -> left
	for (let r = h - 2; r >= 1; r--) cells.push({ row: r, col: 0 }); // left edge, bottom -> top
	return cells;
}

/**
 * Pure helper: which cells are lit at this tick, and how bright (index into colors).
 *
 * `count` heads sit at evenly spaced offsets around the loop (so with the
 * default of 2 they are half a perimeter apart, guaranteeing at least one is
 * always visible). Each head advances `BORDER_FX_ADVANCE` cells per tick, and
 * is followed by a decaying trail: level 0 is the head, level `d` sits `d`
 * cells behind it. Where two trails overlap the brighter level wins; the
 * result is deduplicated and sorted by ascending index (deterministic).
 */
export function trailCells(
	tick: number,
	perimeterLength: number,
	options: { count?: number; trail?: number } = {},
): Array<{ index: number; level: number }> {
	const len = Math.floor(perimeterLength);
	if (!Number.isFinite(len) || len < 1) return [];

	const count = Math.max(1, Math.floor(options.count ?? BORDER_FX_COUNT));
	const trail = Math.max(1, Math.floor(options.trail ?? BORDER_FX_TRAIL));
	const t = Number.isFinite(tick) ? Math.floor(tick) : 0;
	const span = Math.min(trail, len);

	const best = new Map<number, number>();
	for (let k = 0; k < count; k++) {
		const offset = Math.floor((k * len) / count);
		const head = mod(t * BORDER_FX_ADVANCE + offset, len);
		for (let d = 0; d < span; d++) {
			const index = mod(head - d, len);
			const seen = best.get(index);
			if (seen === undefined || d < seen) best.set(index, d);
		}
	}

	return [...best.entries()]
		.sort((a, b) => a[0] - b[0] || a[1] - b[1])
		.map(([index, level]) => ({ index, level }));
}

/**
 * Overlay the travelling squares onto a rendered frame.
 * `lines` are complete rendered rows, ANSI-styled, each of display width `width`,
 * exactly as renderFrame() builds them. Returns a NEW array of the same length
 * and the same display widths.
 *
 * When `active` is false (or the frame is too small to carry a perimeter) the
 * input lines are returned untouched, so an idle frame is byte-identical to
 * the pre-animation output.
 */
export function decorateFrameBorder(
	lines: string[],
	width: number,
	options: BorderFxOptions,
): string[] {
	if (!options || options.active !== true) return lines;

	const height = lines.length;
	const w = Math.floor(width);
	if (!Number.isFinite(w) || w < MIN_SIZE || height < MIN_SIZE) return lines;
	if (!lines.every((l) => typeof l === "string")) return lines;

	// The squares run along the RAILS. The four corners are joints, not track:
	// they carry the frame's silhouette (and the `┬ ┴` where the pane divider
	// meets the border), so they are excluded from the loop entirely. That keeps
	// the lit count constant — a square never blinks out as it rounds a corner —
	// and leaves the frame's geometry untouched at every tick.
	const cells = perimeterCells(w, height).filter(
		(c) => !((c.row === 0 || c.row === height - 1) && (c.col === 0 || c.col === w - 1)),
	);
	if (cells.length < 1) return lines;

	const colors =
		options.colors && options.colors.length > 0 ? options.colors : BORDER_FX_COLORS;
	const lit = trailCells(options.tick, cells.length, {
		count: options.count,
		trail: options.trail,
	});

	// Group the lit perimeter cells by rendered row, then by display column.
	const targets = new Map<number, Map<number, { level: number; color: number }>>();
	for (const { index, level } of lit) {
		const cell = cells[index];
		if (!cell) continue;
		const color = colors[Math.min(level, colors.length - 1)]!;
		let rowMap = targets.get(cell.row);
		if (!rowMap) {
			rowMap = new Map();
			targets.set(cell.row, rowMap);
		}
		rowMap.set(cell.col, { level, color });
	}

	const out = lines.slice();
	for (const [rowIndex, rowTargets] of targets) {
		const row = lines[rowIndex];
		if (row === undefined) continue;
		const patched = overlayRow(row, rowTargets, w);
		if (patched !== null) out[rowIndex] = patched;
	}
	return out;
}

// ---------------------------------------------------------------------------
// ANSI-aware cell surgery
// ---------------------------------------------------------------------------

/**
 * Replace the glyph at each target display column in one rendered row.
 * Returns the patched row, or `null` if the width re-assertion failed (in which
 * case the caller keeps the original row byte-for-byte).
 *
 * A row whose measured width disagrees with the frame's declared `width` is
 * malformed: its display columns do not line up with the perimeter geometry,
 * so it is left completely untouched rather than decorated at the wrong cells.
 */
function overlayRow(
	row: string,
	targets: Map<number, { level: number; color: number }>,
	expectedWidth: number,
): string | null {
	if (strWidth(row) !== expectedWidth) return null;

	let out = "";
	// Original SGR state since the last reset, replayed after each square so the
	// rest of the border keeps the styling it had before the overlay.
	let style = "";
	let i = 0;
	let col = 0;

	while (i < row.length) {
		if (row[i] === "\x1b") {
			ESC_RE.lastIndex = i;
			const m = ESC_RE.exec(row);
			if (m && m.index === i) {
				out += m[0];
				if (isResetSgr(m[0])) style = "";
				else if (SGR_RE.test(m[0])) style += m[0];
				i += m[0].length;
				continue;
			}
		}

		const cp = row.codePointAt(i)!;
		const glyph = String.fromCodePoint(cp);
		const cw = charWidth(cp);
		const target = cw === 1 ? targets.get(col) : undefined;

		if (target && BORDER_GLYPHS.has(glyph)) {
			const ramp = BORDER_FX_GLYPHS[Math.min(target.level, BORDER_FX_GLYPHS.length - 1)]!;
			out +=
				ANSI.reset +
				fg(target.color) +
				(target.level === 0 ? ANSI.bold : "") +
				ramp +
				ANSI.reset +
				style;
		} else {
			out += glyph;
		}

		col += cw;
		i += glyph.length;
	}

	// Never change a row's display width, glyph count or styling frame.
	if (strWidth(out) !== strWidth(row)) return null;
	if (plainWidth(stripAnsi(out)) !== plainWidth(stripAnsi(row))) return null;
	if (stripAnsi(out).length !== stripAnsi(row).length) return null;
	return out;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function mod(n: number, m: number): number {
	return ((n % m) + m) % m;
}

function isResetSgr(seq: string): boolean {
	if (seq === ANSI.reset || seq === "\x1b[m") return true;
	return /^\x1b\[0*(?:;0*)*m$/.test(seq);
}
