/**
 * test/mapchart-helpers.ts — shared parsers for the BOXED GENEALOGY CHART.
 *
 * NOT a test file (no `*.test.ts` suffix), so `bun test` never runs it. It is
 * the one place that knows how to read the chart's geometry back out of the
 * rendered `MapRow[]`, so test/mapchart.test.ts, test/family-tree.test.ts and
 * test/mapview.test.ts all assert the SAME contract instead of three slightly
 * different re-implementations of it.
 *
 * The grammar being parsed (see src/mapview.ts):
 *
 *     ┌──────┬──────┐      top border    — `┬` only where a drop leaves upward
 *     │ [L1] A ◉    │      content row   — has letters
 *     └──────┴──────┘      bottom border — `┴` only where a drop leaves downward
 *           │              connector row — ONE between two bands
 *
 * Wait — the two glyphs read the other way round on a real chart:
 *
 *     ┌────────┐
 *     │ [L0]   │           the parent's bottom border carries `┬` (drop down)
 *     └───┬────┘
 *     ┌───┴────┐           the connector row: `┌`…`┴`…`┐`
 *     ┌───┴────┐  ┌──┴───┐ the child's top border carries `┴` (entry from above)
 *     │ [L1] A │  │ [L1] B│
 *     └────────┘  └───────┘
 *
 * A row is classified by SHAPE, never by a private field of the layout:
 *   - "top"       a row that is the top border of at least one real box
 *                 (a `┌`/`┐` pair with a matching `└`/`┘` pair two rows down and
 *                 a lettered content row between them);
 *   - "bottom"    the matching bottom border;
 *   - "content"   a row with letters/digits in it (a box's text row, or the
 *                 `… N more agents` overflow hint);
 *   - "connector" a box-drawing-only row that is NOT part of any box;
 *   - "blank"     nothing drawn.
 */

import { mapRowText, type MapRow } from "../src/mapview";
import type { AgentDef } from "../src/types";

// ---------------------------------------------------------------------------
// Fixture factory (same shape as test/family-tree.test.ts / test/mapview.test.ts)
// ---------------------------------------------------------------------------

let nextCreated = 7000;

export function makeAgent(
	overrides: Partial<AgentDef> & { id: string; name: string; layer: number },
): AgentDef {
	nextCreated += 10;
	return {
		sessionId: "s1",
		parentId: null,
		cwd: "/tmp",
		task: "",
		context: null,
		status: "idle",
		createdAt: nextCreated,
		updatedAt: nextCreated,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

export function texts(rows: MapRow[]): string[] {
	return rows.map(mapRowText);
}

/** True when the line carries letters or digits (a content row, not geometry). */
export function hasLetters(line: string): boolean {
	return /[\p{L}\p{N}]/u.test(line);
}

/** Every box-drawing glyph the chart is allowed to draw. */
export const CHART_GLYPHS = [..."┌┐└┘┬┴├┤┼─│"] as const;

/** True when the line is nothing but box-drawing glyphs and spaces. */
export function isGeometryOnly(line: string): boolean {
	if (hasLetters(line)) return false;
	return [...line].some((ch) => (CHART_GLYPHS as readonly string[]).includes(ch));
}

/** The distinct non-space glyphs of a line, sorted for a stable comparison. */
export function glyphSet(line: string): string[] {
	return [...new Set([...line].filter((ch) => ch !== " "))].sort();
}

// ---------------------------------------------------------------------------
// Box geometry
// ---------------------------------------------------------------------------

export interface Box {
	/** Row index of the top border. */
	topRow: number;
	/** Row index of the content row (always topRow + 1). */
	contentRow: number;
	/** Row index of the bottom border (always topRow + 2). */
	bottomRow: number;
	/** Column of the `┌`. */
	left: number;
	/** Column of the `┐`. */
	right: number;
	/** Width of the top border in columns. */
	width: number;
	/** Width of the bottom border in columns (must equal `width`). */
	bottomWidth: number;
	/** Column of the `┬` on the bottom border (the drop), or -1 for a leaf. */
	dropCol: number;
	/** Column of the `┴` on the top border (the entry), or -1 for the root. */
	entryCol: number;
	/** Plain text of the content row, sliced to THIS box (rails included). */
	content: string;
	/** The box's CENTRE column: where the drop/entry sits, else the middle. */
	centre: number;
}

/** Every `open`…`close` pair in a line, as [left, right] column indices. */
function edges(line: string, open: string, close: string): Array<[number, number]> {
	const chars = [...line];
	const out: Array<[number, number]> = [];
	let left = -1;
	for (let i = 0; i < chars.length; i++) {
		const ch = chars[i]!;
		if (ch === open) {
			left = i;
			continue;
		}
		if (ch === close && left >= 0) {
			out.push([left, i]);
			left = -1;
		}
	}
	return out;
}

/** A candidate top border: a `┌`/`┐` pair, box-drawing only, no rails. */
function looksLikeTop(line: string): boolean {
	if (hasLetters(line)) return false;
	if (line.includes("│") || line.includes("└") || line.includes("┘")) return false;
	return line.includes("┌") && line.includes("┐");
}

/** A candidate bottom border: a `└`/`┘` pair, box-drawing only, no rails. */
function looksLikeBottom(line: string): boolean {
	if (hasLetters(line)) return false;
	if (line.includes("│") || line.includes("┌") || line.includes("┐")) return false;
	return line.includes("└") && line.includes("┘");
}

/** First index of `needle` inside `line[from..to]`, or -1. */
function indexIn(line: string, needle: string, from: number, to: number): number {
	const chars = [...line];
	for (let i = from; i <= to && i < chars.length; i++) {
		if (chars[i] === needle) return i;
	}
	return -1;
}

/**
 * Parse every 3-row box out of the rendered rows, in row order, left to right
 * within a band. A box is ONLY recognised when the whole 3-row group is there
 * (top border, lettered content row, bottom border) — so a `… N more agents`
 * hint row or a half-cut band can never be mistaken for a box.
 */
export function boxes(rows: MapRow[]): Box[] {
	const lines = texts(rows);
	const out: Box[] = [];
	for (let i = 0; i + 2 < lines.length; i++) {
		const top = lines[i]!;
		if (!looksLikeTop(top)) continue;
		const bottom = lines[i + 2]!;
		if (!looksLikeBottom(bottom)) continue;
		const content = lines[i + 1]!;
		if (!hasLetters(content)) continue;
		const tops = edges(top, "┌", "┐");
		const bottoms = edges(bottom, "└", "┘");
		if (tops.length === 0 || tops.length !== bottoms.length) continue;
		for (let k = 0; k < tops.length; k++) {
			const [left, right] = tops[k]!;
			const [bleft, bright] = bottoms[k]!;
			const dropCol = indexIn(bottom, "┬", left, right);
			const entryCol = indexIn(top, "┴", left, right);
			out.push({
				topRow: i,
				contentRow: i + 1,
				bottomRow: i + 2,
				left,
				right,
				width: right - left + 1,
				bottomWidth: bright - bleft + 1,
				dropCol,
				entryCol,
				content: [...content].slice(left, right + 1).join(""),
				centre: dropCol >= 0 ? dropCol : entryCol >= 0 ? entryCol : Math.floor((left + right) / 2),
			});
		}
	}
	return out;
}

export type RowKind = "top" | "content" | "bottom" | "connector" | "blank" | "other";

/**
 * Classify every rendered row. The classification is derived from the boxes
 * that were actually found, so a connector row that happens to look like a top
 * border (`┌───┴───┐`) is still reported as a connector, not as a border.
 */
export function classify(rows: MapRow[]): RowKind[] {
	const lines = texts(rows);
	const kinds: RowKind[] = lines.map((line) => {
		if (line.trim() === "") return "blank";
		if (hasLetters(line)) return "content";
		return "other";
	});
	for (const box of boxes(rows)) {
		kinds[box.topRow] = "top";
		kinds[box.contentRow] = "content";
		kinds[box.bottomRow] = "bottom";
	}
	for (let i = 0; i < lines.length; i++) {
		if (kinds[i] !== "other") continue;
		if (isGeometryOnly(lines[i]!)) kinds[i] = "connector";
	}
	return kinds;
}

/** Indices of the rows classified as connector rows. */
export function connectorRows(rows: MapRow[]): number[] {
	const kinds = classify(rows);
	return kinds.map((k, i) => (k === "connector" ? i : -1)).filter((i) => i >= 0);
}

/** Indices of the rows classified as content rows. */
export function contentRows(rows: MapRow[]): number[] {
	const kinds = classify(rows);
	return kinds.map((k, i) => (k === "content" ? i : -1)).filter((i) => i >= 0);
}

/** True when some row mentions the agent (by row id or by its `] Name` label). */
export function showsAgent(rows: MapRow[], id: string, name: string): boolean {
	return rows.some((r) => r.agentId === id || mapRowText(r).includes(`] ${name}`));
}

/** Group boxes by their band (their top row). */
export function bands(rows: MapRow[]): Box[][] {
	const byBand = new Map<number, Box[]>();
	for (const box of boxes(rows)) {
		const list = byBand.get(box.topRow) ?? [];
		list.push(box);
		byBand.set(box.topRow, list);
	}
	return [...byBand.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, list]) => list.sort((x, y) => x.left - y.left));
}
