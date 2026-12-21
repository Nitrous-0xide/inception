/**
 * test/mapchart.test.ts — THE GUARD FOR THE BOXED GENEALOGY CHART.
 *
 * The AGENT MAP used to be an indented `├─ / └─` list. That grammar is GONE.
 * `src/mapview.ts` now draws a BOXED GENEALOGY CHART (root at the TOP, one
 * horizontal band per generation, orthogonal connectors between the bands):
 *
 *     ┌────────────┐
 *     │ [L0] TO ◉  │          band 0 — the root (TO)
 *     └─────┬──────┘
 *         ┌─┴─┐                 EXACTLY ONE connector row between two bands
 *     ┌───┴───┐  ┌───┴───┐
 *     │ [L1]A │  │ [L1]B │    band 1 — same depth shares one band
 *     └───────┘  └───────┘
 *
 * THE CONTRACT (one `describe` per clause):
 *   1. `boxGlyph(up, down, left, right)` — the 4-bit mask truth table.
 *   2. A box is 3 rows: top border, content, bottom border.
 *   3. Between two bands there is EXACTLY ONE connector row.
 *   4. A parent with ONE child: the connector row is a single `│` on the shared
 *      centre column.
 *   5. Vertical rhythm: EXACTLY 4 rows per generation, the last band has no
 *      trailing connector row.
 *   6. Box geometry: a box's top and bottom borders are the SAME width; the
 *      parent's drop column (`┬`) equals its child's entry column (`┴`) for one
 *      child; for several children the parent is centred over their span.
 *   7. The old `├─ / └─` branch grammar is gone for good.
 *   8. Every row fits the pane width.
 *   9. The chart never throws, never exceeds the height, keeps the selection.
 *  10. The chart is a pure function of its options (byte-identical on re-run).
 *  11. The ROOT is in the TOP band.
 *  12. `includeAll` still switches full-screen (whole family) vs the compact
 *      live-work filter.
 *
 * This file mirrors the role `test/family-tree.test.ts` played for the old list
 * contract: it is the ONE obvious home for the chart's geometry, so a future
 * redesign has to delete an explicit guard rather than silently break a
 * formatting detail somewhere else. The row parsers it uses live in
 * `test/mapchart-helpers.ts` (shared with the other map test files).
 */

import { describe, expect, test } from "bun:test";
import { mapLinkCount, mapRowText, renderFamilyTree, type MapLinkLike, type MapOptions, type MapRow } from "../src/mapview";
import * as mapviewModule from "../src/mapview";
import { plainWidth } from "../src/format";
import type { AgentDef } from "../src/types";
import {
	bands,
	boxes,
	classify,
	connectorRows,
	contentRows,
	glyphSet,
	hasLetters,
	makeAgent,
	showsAgent,
	texts,
} from "./mapchart-helpers";

/**
 * `boxGlyph(up, down, left, right)` is the NEW export of src/mapview.ts. It is
 * resolved through the module namespace instead of a named import ONLY so that
 * this guard file keeps `bun run typecheck` green while the layout rewrite is
 * still landing in the shared working tree. A missing export fails loudly on
 * the first assertion below ("boxGlyph is exported") rather than breaking
 * somebody else's build.
 *
 * TODO(map chart tests): swap to `import { boxGlyph } from "../src/mapview"`
 * once the rewrite is in — then the compiler enforces the export.
 */
type BoxGlyphFn = (up: boolean, down: boolean, left: boolean, right: boolean) => string;
const boxGlyph = (mapviewModule as unknown as { boxGlyph?: BoxGlyphFn }).boxGlyph as BoxGlyphFn;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A lone root: TO, running, no children. Renders as ONE 3-row box. */
function loneRoot(): AgentDef[] {
	return [makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 })];
}

/** Root + exactly ONE child — the connector row must be a single `│`. */
function rootOneKid(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({ id: "a", name: "Alpha", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
	];
}

/** Root + TWO children — the smallest chart with a branching connector. */
function rootTwoKids(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({ id: "a", name: "Alpha", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
		makeAgent({ id: "b", name: "Beta", layer: 1, parentId: "r", status: "running", createdAt: 20 }),
	];
}

/**
 * THREE generations, every agent LIVE work (idle agents are hidden by default):
 * TO -> { Alice -> Gina, Bob -> Zed }.  3 bands x 3 rows + 2 connector = 11 rows.
 */
function threeGen(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
		makeAgent({ id: "g1", name: "Gina", layer: 2, parentId: "c1", status: "queued", createdAt: 20 }),
		makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "running", createdAt: 40 }),
		makeAgent({ id: "g2", name: "Zed", layer: 2, parentId: "c2", status: "error", createdAt: 50 }),
	];
}

/** A family with an IDLE and a CANCELLED agent, for the `includeAll` contrast. */
function mixedFamily(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
		makeAgent({ id: "g1", name: "Gina", layer: 2, parentId: "c1", status: "idle", createdAt: 20 }),
		makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "running", createdAt: 40 }),
		makeAgent({ id: "g3", name: "Carol", layer: 2, parentId: "c2", status: "cancelled", createdAt: 50 }),
	];
}

function makeLink(overrides: Partial<MapLinkLike> = {}): MapLinkLike {
	return {
		key: "r|a",
		aId: "r",
		bId: "a",
		aName: "TO",
		bName: "Alpha",
		aLayer: 0,
		bLayer: 1,
		lastFrom: "a",
		preview: "inspect the repository layout",
		...overrides,
	};
}

function opts(overrides: Partial<MapOptions> = {}): MapOptions {
	return {
		width: 120,
		height: 40,
		tick: 0,
		selectedAgentId: "r",
		rootAgentId: "r",
		showTask: false,
		links: [],
		agents: threeGen(),
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// 1. `boxGlyph` — the 4-bit connection mask truth table
// ---------------------------------------------------------------------------

describe("map chart: boxGlyph truth table", () => {
	// mask order: up, down, left, right
	const TABLE: Array<[boolean, boolean, boolean, boolean, string]> = [
		[false, false, false, false, " "],
		[false, false, false, true, "─"],
		[false, false, true, false, "─"],
		[false, false, true, true, "─"],
		[false, true, false, false, "│"],
		[false, true, false, true, "┌"],
		[false, true, true, false, "┐"],
		[false, true, true, true, "┬"],
		[true, false, false, false, "│"],
		[true, false, false, true, "└"],
		[true, false, true, false, "┘"],
		[true, false, true, true, "┴"],
		[true, true, false, false, "│"],
		[true, true, false, true, "├"],
		[true, true, true, false, "┤"],
		[true, true, true, true, "┼"],
	];

	test("boxGlyph is exported from src/mapview", () => {
		expect(typeof boxGlyph).toBe("function");
	});

	test("all 16 masks map to the right box-drawing glyph", () => {
		expect(TABLE).toHaveLength(16);
		for (const [up, down, left, right, glyph] of TABLE) {
			expect(boxGlyph(up, down, left, right), `${up}${down}${left}${right}`).toBe(glyph);
		}
	});

	test("the named cases from the contract", () => {
		expect(boxGlyph(false, true, false, false)).toBe("│");
		expect(boxGlyph(false, true, false, true)).toBe("┌");
		expect(boxGlyph(true, false, true, false)).toBe("┘");
		expect(boxGlyph(false, true, true, true)).toBe("┬");
		expect(boxGlyph(true, true, true, true)).toBe("┼");
		expect(boxGlyph(false, false, false, false)).toBe(" ");
	});

	test("every glyph is exactly one display column wide", () => {
		for (const [up, down, left, right, glyph] of TABLE) {
			expect(plainWidth(boxGlyph(up, down, left, right)), glyph).toBe(1);
		}
	});

	test("mirroring the mask mirrors the glyph", () => {
		expect(boxGlyph(false, true, false, true)).toBe("┌");
		expect(boxGlyph(false, true, true, false)).toBe("┐");
		expect(boxGlyph(true, false, false, true)).toBe("└");
		expect(boxGlyph(true, false, true, false)).toBe("┘");
		expect(boxGlyph(true, true, false, true)).toBe("├");
		expect(boxGlyph(true, true, true, false)).toBe("┤");
	});
});

// ---------------------------------------------------------------------------
// 2. A lone root: ONE 3-row box, no connector row
// ---------------------------------------------------------------------------

describe("map chart: a single root with no children", () => {
	const rows = renderFamilyTree(opts({ agents: loneRoot(), selectedAgentId: "r" }));
	const lines = texts(rows);

	test("renders as exactly 3 rows: top border, content, bottom border", () => {
		expect(rows).toHaveLength(3);
		expect(classify(rows)).toEqual(["top", "content", "bottom"]);
		expect(lines[0]).toContain("┌");
		expect(lines[0]).toContain("┐");
		expect(lines[1]).toContain("TO");
		expect(lines[2]).toContain("└");
		expect(lines[2]).toContain("┘");
	});

	test("no connector row is drawn at all", () => {
		expect(connectorRows(rows)).toEqual([]);
		// a leaf has no drop leaving its bottom border
		expect(lines[2]).not.toContain("┬");
		expect(lines[0]).not.toContain("┴");
	});

	test("the box is a real box: the content row is fenced by `│` on the border columns", () => {
		const found = boxes(rows);
		expect(found).toHaveLength(1);
		const box = found[0]!;
		expect(lines[1]![box.left]).toBe("│");
		expect(lines[1]![box.right]).toBe("│");
		expect(box.topRow).toBe(0);
		expect(box.bottomRow).toBe(2);
	});

	test("the single box is a proper rectangle: top width === bottom width", () => {
		const box = boxes(rows)[0]!;
		expect(box.width).toBe(box.bottomWidth);
		// wide enough to hold `│` + a label + `│`, and never wider than the pane
		expect(box.width).toBeGreaterThanOrEqual(5);
		expect(box.width).toBeLessThanOrEqual(120);
	});
});

// ---------------------------------------------------------------------------
// 3. Root + 2 children: 7 rows, ONE connector row between the bands
// ---------------------------------------------------------------------------

describe("map chart: a root with 2 children", () => {
	const rows = renderFamilyTree(opts({ agents: rootTwoKids(), selectedAgentId: "r" }));
	const lines = texts(rows);

	test("the chart is exactly 7 rows: 3 + 1 + 3", () => {
		expect(rows).toHaveLength(7);
	});

	test("rows 0-2 are the root box, row 3 is the connector, rows 4-6 are the child boxes", () => {
		expect(classify(rows)).toEqual(["top", "content", "bottom", "connector", "top", "content", "bottom"]);
		expect(lines[1]).toContain("TO");
		expect(lines[5]).toContain("Alpha");
		expect(lines[5]).toContain("Beta");
	});

	test("the connector row is the ONLY row between the two bands", () => {
		expect(connectorRows(rows)).toEqual([3]);
	});

	test("the connector row contains `┌`, `┐` and `─`, and no letters", () => {
		const connector = lines[3]!;
		expect(connector).toContain("┌");
		expect(connector).toContain("┐");
		expect(connector).toContain("─");
		expect(hasLetters(connector)).toBe(false);
	});

	test("the connector row's glyphs all come from the box-drawing set", () => {
		for (const ch of glyphSet(lines[3]!)) {
			expect([..."┌┐└┘┬┴├┤┼─│"]).toContain(ch);
		}
	});

	test("the two children share ONE band, side by side, in agent order", () => {
		const found = bands(rows);
		expect(found).toHaveLength(2);
		const kids = found[1]!;
		expect(kids).toHaveLength(2);
		expect(kids[0]!.left).toBeLessThan(kids[1]!.left);
		expect(kids[0]!.content).toContain("Alpha");
		expect(kids[1]!.content).toContain("Beta");
		// the two boxes do not overlap
		expect(kids[0]!.right).toBeLessThan(kids[1]!.left);
	});
});

// ---------------------------------------------------------------------------
// 4. A parent with exactly ONE child: a single `│` on the shared centre column
// ---------------------------------------------------------------------------

describe("map chart: a parent with exactly ONE child", () => {
	const rows = renderFamilyTree(opts({ agents: rootOneKid(), selectedAgentId: "r" }));
	const lines = texts(rows);

	test("the chart is exactly 7 rows: 3 + 1 + 3", () => {
		expect(rows).toHaveLength(7);
	});

	test("the connector row's non-space glyph set is exactly {│}", () => {
		expect(glyphSet(lines[3]!)).toEqual(["│"]);
	});

	test("the `│` sits on the shared centre column of parent and child", () => {
		const found = boxes(rows);
		expect(found).toHaveLength(2);
		const parent = found.find((b) => b.topRow === 0)!;
		const child = found.find((b) => b.topRow === 4)!;
		expect(parent).toBeDefined();
		expect(child).toBeDefined();
		// the parent's drop column (`┬`) and the child's entry column (`┴`) agree
		expect(parent.dropCol).toBeGreaterThanOrEqual(0);
		expect(child.entryCol).toBeGreaterThanOrEqual(0);
		expect(parent.dropCol).toBe(child.entryCol);
		// …and the single `│` of the connector row is drawn on that column
		expect(lines[3]!.indexOf("│")).toBe(parent.dropCol);
	});

	test("the two boxes are stacked, not side by side", () => {
		const found = boxes(rows);
		expect(found).toHaveLength(2);
		expect(found[1]!.topRow).toBeGreaterThan(found[0]!.bottomRow);
	});
});

// ---------------------------------------------------------------------------
// 5. Vertical rhythm: 4 rows per generation
// ---------------------------------------------------------------------------

describe("map chart: vertical rhythm", () => {
	test("a 3-generation family is exactly 11 rows: 3 + 1 + 3 + 1 + 3", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		expect(rows).toHaveLength(11);
		expect(rows).toHaveLength(3 + 1 + 3 + 1 + 3);
	});

	test("the row classes are top/content/bottom/connector repeated, ending on a bottom", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		expect(classify(rows)).toEqual([
			"top", "content", "bottom", "connector",
			"top", "content", "bottom", "connector",
			"top", "content", "bottom",
		]);
	});

	test("every band's boxes are 3 rows tall and separated by ONE connector row", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const found = bands(rows);
		expect(found).toHaveLength(3);
		expect(found.map((b) => b[0]!.topRow)).toEqual([0, 4, 8]);
		for (const box of boxes(rows)) {
			expect(box.bottomRow - box.topRow).toBe(2); // 3 rows: top, content, bottom
		}
		expect(connectorRows(rows)).toEqual([3, 7]);
	});

	test("the LAST band has no trailing connector row", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		expect(classify(rows)[10]).toBe("bottom");
		expect(connectorRows(rows)).not.toContain(10);
	});

	test("each generation gets its own band, root at the top", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const lines = texts(rows);
		expect(lines[1]).toContain("TO");
		expect(lines[5]).toContain("Alice");
		expect(lines[5]).toContain("Bob");
		expect(lines[9]).toContain("Gina");
		expect(lines[9]).toContain("Zed");
	});

	test("a 4-generation chain is 15 rows: 4 bands x 3 + 3 connector rows", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "n1", name: "N1", layer: 1, parentId: "r", status: "running", createdAt: 2 }),
			makeAgent({ id: "n2", name: "N2", layer: 2, parentId: "n1", status: "running", createdAt: 3 }),
			makeAgent({ id: "n3", name: "N3", layer: 3, parentId: "n2", status: "running", createdAt: 4 }),
		];
		const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r" }));
		expect(rows).toHaveLength(3 + 1 + 3 + 1 + 3 + 1 + 3);
		expect(rows).toHaveLength(15);
		expect(connectorRows(rows)).toEqual([3, 7, 11]);
	});
});

// ---------------------------------------------------------------------------
// 6. Box alignment
// ---------------------------------------------------------------------------

describe("map chart: box alignment", () => {
	test("every box's top and bottom borders are the SAME width", () => {
		for (const [label, agents] of [
			["lone root", loneRoot()],
			["root + 1", rootOneKid()],
			["root + 2", rootTwoKids()],
			["3 generations", threeGen()],
		] as Array<[string, AgentDef[]]>) {
			const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r" }));
			const found = boxes(rows);
			expect(found.length, label).toBeGreaterThan(0);
			for (const box of found) {
				expect(box.bottomWidth, `${label}: box at row ${box.topRow}`).toBe(box.width);
			}
		}
	});

	test("every box's borders start and end on the same columns, and the content is fenced", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const lines = texts(rows);
		for (const box of boxes(rows)) {
			const top = lines[box.topRow]!;
			const bottom = lines[box.bottomRow]!;
			expect(top.indexOf("┌")).toBe(bottom.indexOf("└"));
			expect(top.lastIndexOf("┐")).toBe(bottom.lastIndexOf("┘"));
			const content = lines[box.contentRow]!;
			expect(content[box.left]).toBe("│");
			expect(content[box.right]).toBe("│");
		}
	});

	test("with ONE child the parent's `┬` column equals the child's `┴` column", () => {
		const rows = renderFamilyTree(opts({ agents: rootOneKid(), selectedAgentId: "r" }));
		const found = boxes(rows);
		const parent = found.find((b) => b.topRow === 0)!;
		const child = found.find((b) => b.topRow === 4)!;
		expect(parent.dropCol).toBeGreaterThanOrEqual(0);
		expect(child.entryCol).toBeGreaterThanOrEqual(0);
		expect(parent.dropCol).toBe(child.entryCol);
	});

	test("with several children the parent is centred over the span of its children", () => {
		const rows = renderFamilyTree(opts({ agents: rootTwoKids(), selectedAgentId: "r" }));
		const found = boxes(rows);
		const parent = found.find((b) => b.topRow === 0)!;
		const kids = found.filter((b) => b.topRow === 4).sort((x, y) => x.left - y.left);
		expect(kids).toHaveLength(2);
		const first = kids[0]!;
		const last = kids[kids.length - 1]!;
		expect(first.entryCol).toBeGreaterThanOrEqual(0);
		expect(last.entryCol).toBeGreaterThanOrEqual(0);
		const midpoint = (first.entryCol + last.entryCol) / 2;
		// integer columns: the parent's centre is the midpoint, rounded by at most 1
		expect(Math.abs(parent.dropCol - midpoint)).toBeLessThanOrEqual(1);
	});

	test("the parent's drop column lies inside the span of its children's entry columns", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const found = boxes(rows);
		const parent = found.find((b) => b.topRow === 0)!;
		const kids = found.filter((b) => b.topRow === 4);
		expect(kids.length).toBeGreaterThanOrEqual(2);
		const entries = kids.map((k) => k.entryCol).filter((c) => c >= 0);
		expect(entries.length).toBe(kids.length);
		expect(parent.dropCol).toBeGreaterThanOrEqual(Math.min(...entries));
		expect(parent.dropCol).toBeLessThanOrEqual(Math.max(...entries));
	});

	test("boxes on one band never overlap and are separated by at least one column", () => {
		for (const agents of [rootTwoKids(), threeGen()]) {
			const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r" }));
			for (const band of bands(rows)) {
				for (let i = 1; i < band.length; i++) {
					expect(band[i]!.left).toBeGreaterThan(band[i - 1]!.right);
				}
			}
		}
	});

	test("a box's centre column lies strictly inside the box", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		for (const box of boxes(rows)) {
			expect(box.centre).toBeGreaterThan(box.left);
			expect(box.centre).toBeLessThan(box.right);
		}
	});

	test("an internal node's drop column is the centre of its own box", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		for (const box of boxes(rows)) {
			if (box.dropCol < 0) continue;
			expect(box.dropCol).toBe(box.centre);
		}
	});
});

// ---------------------------------------------------------------------------
// 7. The old `├─ / └─` branch grammar is gone for good
// ---------------------------------------------------------------------------

describe("map chart: the old branch grammar is gone", () => {
	test("no rendered row of any fixture contains `├─` or `└─`", () => {
		const fixtures: Array<[string, MapOptions]> = [
			["lone root", opts({ agents: loneRoot() })],
			["root + 1", opts({ agents: rootOneKid() })],
			["root + 2", opts({ agents: rootTwoKids() })],
			["3 generations", opts({ agents: threeGen() })],
			["3 generations, narrow", opts({ agents: threeGen(), width: 20 })],
			["3 generations, wide", opts({ agents: threeGen(), width: 200 })],
			["3 generations, showTask", opts({ agents: threeGen(), showTask: true })],
			["3 generations, links", opts({ agents: threeGen(), links: [makeLink()] })],
			["mixed family, includeAll", opts({ agents: mixedFamily(), includeAll: true })],
			["mixed family, compact", opts({ agents: mixedFamily() })],
		];
		for (const [label, o] of fixtures) {
			const text = texts(renderFamilyTree(o)).join("\n");
			// `├` / `┤` are NOT box-frame glyphs: `boxGlyph()` emits them only for
			// a vertical tee (up+down+right / up+down+left), which a top-down chart
			// never draws. So `├─` or `┤─` can only be the old branch lead.
			expect(text, label).not.toMatch(/[├┤]─/);
			// `└─ ` (with the trailing SPACE) can only be the old `└─ Name` branch
			// lead: a box corner is always followed by `─`, never by a space. The
			// bare substring `└─` is NOT a valid guard — a lone root legitimately
			// draws its own bottom border `└─────┘`, which contains `└─`.
			expect(text, label).not.toMatch(/└─ /);
		}
	});

	test("the old `prefix` / `dot` / `wire` roles are no longer emitted", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), links: [makeLink()] }));
		for (const row of rows) {
			for (const span of row.spans) {
				expect(span.role).not.toBe("prefix");
				expect(span.role).not.toBe("dot");
				expect(span.role).not.toBe("wire");
			}
		}
	});

	test("the new `box` / `connector` roles are the ones actually used", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const roles = new Set<string>(
			rows.flatMap((r) => r.spans.map((s) => s.role as string)),
		);
		expect(roles.has("box") || roles.has("connector")).toBe(true);
	});

	test("a lone root draws no branch junction at all (`├`, `┤`, `┼` never appear)", () => {
		const text = texts(renderFamilyTree(opts({ agents: loneRoot(), selectedAgentId: "r" }))).join("\n");
		expect(text).not.toContain("├");
		expect(text).not.toContain("┤");
		expect(text).not.toContain("┼");
	});

	test("the deleted graphical stack is still gone: no robot face, ring, wire or dot", () => {
		const text = texts(
			renderFamilyTree(opts({ agents: threeGen(), links: [makeLink()], showTask: true, width: 200 })),
		).join("\n");
		for (const glyph of ["o_o", "╭", "╮", "╰", "╯", "═", "●", "·"]) {
			expect(text, glyph).not.toContain(glyph);
		}
	});
});

// ---------------------------------------------------------------------------
// 8. Width invariant
// ---------------------------------------------------------------------------

describe("map chart: width invariant", () => {
	test("every row fits the pane at widths 12, 20, 40, 80 and 120", () => {
		for (const width of [12, 20, 40, 80, 120]) {
			for (const agents of [loneRoot(), rootOneKid(), rootTwoKids(), threeGen()]) {
				const rows = renderFamilyTree(opts({ agents, width, height: 40, selectedAgentId: "r" }));
				for (const row of rows) {
					expect(plainWidth(mapRowText(row)), `width ${width}`).toBeLessThanOrEqual(width);
				}
			}
		}
	});

	test("the width invariant also holds with tasks and links turned on", () => {
		for (const width of [12, 20, 40, 80, 120]) {
			const rows = renderFamilyTree(
				opts({ agents: threeGen(), width, height: 40, showTask: true, links: [makeLink()] }),
			);
			for (const row of rows) {
				expect(plainWidth(mapRowText(row)), `width ${width}`).toBeLessThanOrEqual(width);
			}
		}
	});

	test("a narrow pane still names the agents (the name is never dropped)", () => {
		// The chart is NEVER wrapped and never truncated: when it is wider than the
		// pane it is HORIZONTALLY WINDOWED (shifted), so the pane shows a slice of
		// the same chart. This 3-generation fixture is 46 columns wide, so:
		//
		//   * at width >= 20 the whole chart fits and every full name is visible
		//     (measured: 20 is the exact minimum width at which all five names are
		//     on screen, for every possible selection);
		//   * below that the pane is a slice, so an off-pane agent's name is
		//     legitimately out of view — what must NEVER happen is a box being
		//     drawn without its agent's name (the name is the highest-priority
		//     content, dropped last, and only ever `…`-truncated).
		//
		// The previous version of this test asserted all five full names at width
		// 12, which is a 12-column slice of a 46-column chart: an unsatisfiable
		// expectation, not a product bug.
		for (const width of [20, 40, 120]) {
			const text = texts(
				renderFamilyTree(opts({ agents: threeGen(), width, height: 40, selectedAgentId: "r" })),
			).join("\n");
			for (const name of ["TO", "Alice", "Bob", "Gina", "Zed"]) {
				expect(text, `width ${width}`).toContain(name);
			}
		}

		// In a narrow pane the SELECTED agent is what the user is reading, and the
		// window is shifted to keep it on screen: at every width from the minimum
		// box width (8) upward, some prefix of the selected agent's name is drawn.
		for (const width of [8, 12, 16, 19]) {
			for (const [id, name] of [["r", "TO"], ["c1", "Alice"], ["c2", "Bob"], ["g1", "Gina"], ["g2", "Zed"]] as Array<[string, string]>) {
				const text = texts(
					renderFamilyTree(opts({ agents: threeGen(), width, height: 40, selectedAgentId: id })),
				).join("\n");
				expect(text.includes(name.slice(0, 2)), `width ${width}, selected ${name}`).toBe(true);
			}
		}

		// No box is ever drawn EMPTY of its agent: every box names exactly one of
		// the family. Width 8 is deliberately NOT in this list: an 8-column slice
		// cuts BOTH vertical borders, so the rows are right (`"──────┐ "`,
		// `" TO ◐ │ "`) but no `│...│` box is reconstructible and `boxes()` finds
		// none — the loop would be vacuous there. Width 8 is covered by the
		// selected-name assertion above, which is its strongest case (5/5 missed
		// when the window is clipped instead of shifted).
		const names = ["TO", "Alice", "Bob", "Gina", "Zed"];
		for (const width of [12, 16, 19, 20, 40, 120]) {
			const rows = renderFamilyTree(opts({ agents: threeGen(), width, height: 40, selectedAgentId: "r" }));
			// non-vacuity guard: a box MUST exist at this width, or the loop below
			// would silently assert nothing (measured: 12 -> 1, 16 -> 3, 19+ -> 5).
			expect(boxes(rows).length, `width ${width}`).toBeGreaterThan(0);
			for (const box of boxes(rows)) {
				const hits = names.filter((n) => box.content.includes(n.slice(0, 2)));
				expect(hits, `width ${width}, box content ${JSON.stringify(box.content)}`).toHaveLength(1);
			}
		}

		// Windowing SHIFTS, it never re-flows: the row count is width-independent.
		for (const width of [4, 8, 12, 16, 19, 20, 40, 46, 120]) {
			expect(
				renderFamilyTree(opts({ agents: threeGen(), width, height: 40, selectedAgentId: "r" })),
				`width ${width}`,
			).toHaveLength(11);
		}
	});

	test("a box is never wider than the pane, however generous the pane", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), width: 200, height: 40 }));
		for (const box of boxes(rows)) {
			expect(box.width).toBeGreaterThanOrEqual(5);
			expect(box.width).toBeLessThanOrEqual(200);
		}
	});
});

// ---------------------------------------------------------------------------
// 9. Height invariant
// ---------------------------------------------------------------------------

describe("map chart: height invariant", () => {
	test("heights 1..12 never throw and never exceed the height", () => {
		for (let height = 1; height <= 12; height++) {
			for (const selected of ["r", "g1"]) {
				let rows: MapRow[] = [];
				expect(() => {
					rows = renderFamilyTree(opts({ agents: threeGen(), height, selectedAgentId: selected }));
				}, `height ${height}`).not.toThrow();
				expect(Array.isArray(rows)).toBe(true);
				expect(rows.length, `height ${height}`).toBeLessThanOrEqual(height);
			}
		}
	});

	test("the whole chart is returned when the height is generous", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), height: 40, selectedAgentId: "r" }));
		expect(rows).toHaveLength(11);
	});

	test("a pane of exactly the chart height is not cut at all (no overflow hint)", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), height: 11, selectedAgentId: "r" }));
		expect(rows).toHaveLength(11);
		expect(texts(rows).join("\n")).not.toContain("more agent");
	});

	test("the selected agent's row is present when it fits", () => {
		for (const height of [11, 12, 20, 40]) {
			const rows = renderFamilyTree(opts({ agents: threeGen(), height, selectedAgentId: "g2" }));
			expect(rows.some((r) => r.selected === true), `height ${height}`).toBe(true);
			expect(showsAgent(rows, "g2", "Zed"), `height ${height}`).toBe(true);
		}
	});

	test("the selected agent is never scrolled out of a short pane", () => {
		// The window follows the selection: whatever the height, the agent the user
		// is reading is still drawn.
		//
		// KNOWN RED — height 2, reported to TO as a src/mapview.ts height-window
		// bug (NOT a stale pin; this assertion is the documented contract, see the
		// module header "windowed around the SELECTED agent's BAND — the selected
		// box stays visible"). Measured, selection-independent:
		//   height 1 -> `… 3 more agents` only
		//   height 2 -> chart row 0 (`┌──…──┐`) + `… 3 more agents`  <-- same for
		//               EVERY selection: r / c1 / g1 / g2 all render identically,
		//               so the window never moves to the selected band at all
		//   height 3..11 -> the selected agent is visible (correct)
		// Cause: with `height = 2` the candidate loop reserves a row for the hint
		// above AND one for the hint below, so every candidate that starts at the
		// selected band collapses to `end <= start` and is skipped; the only
		// surviving candidate is start 0. Do not weaken this to 3..11 — that would
		// bury the bug.
		for (let height = 2; height <= 11; height++) {
			const rows = renderFamilyTree(opts({ agents: threeGen(), height, selectedAgentId: "g2" }));
			expect(showsAgent(rows, "g2", "Zed"), `height ${height}`).toBe(true);
		}
	});

	test("an overflow pane reports the cut with a `… N more agents` hint row", () => {
		// a 3-generation chart needs 11 rows; a 5-row pane cannot hold it
		const text = texts(renderFamilyTree(opts({ agents: threeGen(), height: 5 }))).join("\n");
		expect(text).toContain("…");
		expect(text).toMatch(/more agents?/);
	});

	test("the `… N more agents` counts ADD UP to the agents actually cut", () => {
		// KNOWN RED — reported to TO as a src/mapview.ts counting bug. The module
		// header (src/mapview.ts:93-98) is explicit: "N is the number of agents
		// ACTUALLY cut on that side (an agent counts as cut when its content row
		// is outside the window)". Measured for this 5-agent fixture:
		//   height 5 -> hint says `… 2 more agents`, but 3 agents are cut
		//               (TO, Alice, Bob); only Gina + Zed are on screen
		//   height 1 -> hint says `… 3 more agents`, but all 5 are cut
		//   height 11 -> no hint, all 5 visible -> consistent
		// Two independent miscounts in src/mapview.ts:
		//   * line 1087 `const totalAgents = bands.length` — that is the number of
		//     BANDS (3), not agents (5), and it is what the `!best` hint prints;
		//   * the `above` / `below` tallies (lines ~1153-1160) increment once per
		//     CONTENT ROW, but one content row can carry several boxes (row 5
		//     holds both Alice and Bob), so it under-counts.
		// The invariant that catches both, without pinning a particular window:
		// sum of every hint's N === total agents - agents whose name is on screen.
		for (const height of [1, 2, 3, 5, 8, 10, 11]) {
			const rows = renderFamilyTree(opts({ agents: threeGen(), height, selectedAgentId: "g2" }));
			const lines = texts(rows).map((l) => l.trim());
			const visible = ["TO", "Alice", "Bob", "Gina", "Zed"].filter((n) =>
				lines.some((l) => l.includes(n)),
			).length;
			const claimed = lines
				.filter((l) => /more agents?/.test(l))
				.map((l) => Number(/(\d+) more agent/.exec(l)![1]!))
				.reduce((a, b) => a + b, 0);
			expect(claimed, `height ${height}: hints claim ${claimed}, ${5 - visible} agents are off-pane`).toBe(
				5 - visible,
			);
		}
	});

	test("the overflow hint row carries no agent id", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), height: 5 }));
		const hint = rows.find((r) => mapRowText(r).includes("more agent"));
		expect(hint).toBeDefined();
		expect(hint!.agentId).toBeUndefined();
	});

	test("every row still fits the pane when the height forces an overflow row", () => {
		for (const width of [12, 20, 40, 80]) {
			for (const height of [1, 2, 3, 5]) {
				const rows = renderFamilyTree(opts({ agents: threeGen(), width, height }));
				for (const row of rows) {
					expect(plainWidth(mapRowText(row)), `w${width} h${height}`).toBeLessThanOrEqual(width);
				}
			}
		}
	});

	test("zero size, an empty family and garbage never throw and always return an array", () => {
		// a 0-wide / 0-tall pane has nothing to draw in
		expect(renderFamilyTree(opts({ width: 0 }))).toEqual([]);
		expect(renderFamilyTree(opts({ height: 0 }))).toEqual([]);
		// a rootless family still shows the (windowed) whole family rather than
		// exploding, and never exceeds the height
		expect(renderFamilyTree(opts({ agents: [] })).length).toBeLessThanOrEqual(40);
		const garbage: unknown[] = [
			null,
			undefined,
			{},
			{ agents: null, links: null },
			{ width: NaN, height: NaN, agents: threeGen(), links: [] },
			{ width: "wide", height: -4, agents: threeGen(), links: [null] },
		];
		for (const g of garbage) {
			let rows: MapRow[] = [];
			expect(() => {
				rows = renderFamilyTree(g as MapOptions);
			}).not.toThrow();
			expect(Array.isArray(rows)).toBe(true);
		}
	});
});

// ---------------------------------------------------------------------------
// 10. Determinism
// ---------------------------------------------------------------------------

describe("map chart: determinism", () => {
	test("two calls with the same opts produce byte-identical output", () => {
		for (const o of [
			opts({ agents: threeGen() }),
			opts({ agents: threeGen(), links: [makeLink()], showTask: true }),
			opts({ agents: mixedFamily(), includeAll: true }),
			opts({ agents: rootTwoKids(), width: 40 }),
		]) {
			const a = renderFamilyTree(o).map(mapRowText);
			const b = renderFamilyTree(o).map(mapRowText);
			expect(b).toEqual(a);
		}
	});

	test("the animation tick never moves the geometry", () => {
		const widths = (tick: number): number[] =>
			renderFamilyTree(opts({ agents: threeGen(), tick })).map((r) => plainWidth(mapRowText(r)));
		const base = widths(0);
		for (const tick of [1, 2, 3, 7]) {
			expect(widths(tick)).toEqual(base);
		}
	});

	test("the tick never changes which box a row belongs to", () => {
		// Reduce every row to its box-drawing SKELETON: box glyphs and spaces are
		// kept verbatim, everything else (labels, digits, the animating status
		// glyph, `▸`, `⇄`, `…`) collapses to one column of "x". The skeleton —
		// borders, rails, junctions, columns, row count — must be byte-identical
		// across ticks.
		const SKELETON = new Set<string>([..."┌┐└┘┬┴├┤┼─│ "]);
		const shape = (tick: number): string[] =>
			texts(renderFamilyTree(opts({ agents: threeGen(), tick }))).map((l) =>
				[...l].map((ch) => (SKELETON.has(ch) ? ch : "x")).join(""),
			);
		const base = shape(0);
		for (const tick of [1, 2, 3, 5]) {
			expect(shape(tick)).toEqual(base);
		}
	});

	test("the chart does not mutate the agents or links it is given", () => {
		const agents = threeGen();
		const links = [makeLink()];
		const snapshot = JSON.stringify({ agents, links });
		renderFamilyTree(opts({ agents, links }));
		expect(JSON.stringify({ agents, links })).toBe(snapshot);
	});
});

// ---------------------------------------------------------------------------
// 11. The ROOT is in the TOP band
// ---------------------------------------------------------------------------

describe("map chart: the root is in the TOP band", () => {
	test("the first content row of the chart belongs to the root agent", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const content = contentRows(rows);
		expect(content.length).toBeGreaterThan(0);
		const first = mapRowText(rows[content[0]!]!);
		expect(first).toContain("TO");
		for (const other of ["Alice", "Bob", "Gina", "Zed"]) {
			expect(first, other).not.toContain(other);
		}
		// the root's box is the topmost box in the chart
		const found = boxes(rows);
		expect(found[0]!.topRow).toBe(0);
		expect(found[0]!.content).toContain("TO");
	});

	test("no agent is drawn above the root, and every other agent is below it", () => {
		const lines = texts(renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" })));
		const rootIdx = lines.findIndex((l) => l.includes("TO"));
		expect(rootIdx).toBeGreaterThanOrEqual(0);
		for (const name of ["Alice", "Bob", "Gina", "Zed"]) {
			expect(lines.findIndex((l) => l.includes(name)), name).toBeGreaterThan(rootIdx);
		}
	});

	test("descendants are strictly BELOW their ancestors (the chart is not upside down)", () => {
		const lines = texts(renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" })));
		const at = (name: string): number => lines.findIndex((l) => l.includes(name));
		expect(at("Alice")).toBeGreaterThan(at("TO"));
		expect(at("Gina")).toBeGreaterThan(at("Alice"));
		expect(at("Bob")).toBeGreaterThan(at("TO"));
		expect(at("Zed")).toBeGreaterThan(at("Bob"));
		// same-depth agents share one band
		expect(at("Alice")).toBe(at("Bob"));
		expect(at("Gina")).toBe(at("Zed"));
	});

	test("the root's box is the ONLY box on the top band, and nothing enters its top border", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const top = bands(rows)[0]!;
		expect(top).toHaveLength(1);
		expect(top[0]!.content).toContain("TO");
		expect(top[0]!.entryCol).toBe(-1);
	});
});

// ---------------------------------------------------------------------------
// 12. `includeAll` still switches full-screen vs split pane
// ---------------------------------------------------------------------------

describe("map chart: includeAll", () => {
	test("full screen shows idle and cancelled agents; the split pane does not", () => {
		const agents = mixedFamily();
		const full = texts(renderFamilyTree(opts({ agents, includeAll: true, selectedAgentId: "r" }))).join("\n");
		expect(full).toContain("Gina");
		expect(full).toContain("Carol");

		const compact = texts(renderFamilyTree(opts({ agents, selectedAgentId: "r" }))).join("\n");
		expect(compact).toContain("TO");
		expect(compact).toContain("Alice");
		expect(compact).toContain("Bob");
		expect(compact).not.toContain("Gina");
		expect(compact).not.toContain("Carol");
	});

	test("includeAll:true draws every agent exactly once", () => {
		const agents = mixedFamily();
		const rows = renderFamilyTree(opts({ agents, includeAll: true, selectedAgentId: "r" }));
		for (const name of ["TO", "Alice", "Gina", "Bob", "Carol"]) {
			expect(texts(rows).filter((l) => l.includes(`] ${name}`)).length, name).toBeLessThanOrEqual(1);
		}
		const ids = rows.map((r) => r.agentId).filter((id): id is string => id !== undefined);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("includeAll:true keeps the idle/cancelled agents on their OWN generation band", () => {
		const agents = mixedFamily();
		const rows = renderFamilyTree(opts({ agents, includeAll: true, selectedAgentId: "r" }));
		const lines = texts(rows);
		const at = (name: string): number => lines.findIndex((l) => l.includes(`] ${name}`));
		// Alice and Bob share band 1; Gina (idle, Alice's child) and Carol
		// (cancelled, Bob's child) share band 2 — nobody gets re-parented upward.
		expect(at("Alice")).toBe(at("Bob"));
		expect(at("Gina")).toBe(at("Carol"));
		expect(at("Gina")).toBeGreaterThan(at("Alice"));
	});

	test("includeAll:false is byte-identical to leaving it undefined", () => {
		const agents = mixedFamily();
		const links = [makeLink()];
		const plain = texts(renderFamilyTree(opts({ agents, links, showTask: true })));
		const explicitFalse = texts(renderFamilyTree(opts({ agents, links, showTask: true, includeAll: false })));
		expect(explicitFalse).toEqual(plain);
	});

	test("the compact view keeps every live agent and loses none", () => {
		const text = texts(renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }))).join("\n");
		for (const name of ["TO", "Alice", "Bob", "Gina", "Zed"]) {
			expect(text).toContain(name);
		}
	});

	test("TO is always drawn, whatever its status", () => {
		for (const status of ["idle", "cancelled", "error", "queued", "running"] as const) {
			const agents = [makeAgent({ id: "r", name: "TO", layer: 0, status })];
			const rows = renderFamilyTree(opts({ agents, selectedAgentId: "" }));
			expect(texts(rows).join("\n"), status).toContain("TO");
			expect(rows.length, status).toBe(3);
		}
	});

	test("the chart is deterministic in both modes", () => {
		const agents = mixedFamily();
		for (const includeAll of [false, true]) {
			const o = opts({ agents, includeAll, links: [makeLink()], showTask: true });
			expect(texts(renderFamilyTree(o))).toEqual(texts(renderFamilyTree(o)));
		}
	});
});

// ---------------------------------------------------------------------------
// Box content + links (behaviour that must survive the redesign)
// ---------------------------------------------------------------------------

describe("map chart: box content and links", () => {
	test("the name and the status ride inside the box", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "r" }));
		const root = bands(rows)[0]![0]!;
		expect(root.content).toContain("TO");
		expect(root.content).toContain("running");
		// The content is fenced by the box rails. NOTE: `root.content` is the box's
		// own slice of the content row — its column 0 IS the box's left rail and
		// its last column IS the right rail. `root.left` / `root.right` are the
		// box's columns in the FULL ROW, which are only the same numbers while the
		// chart is not horizontally windowed; indexing the slice with them made
		// this assertion depend on the pane width (`root.left` was 12 on the
		// default 120-wide pane, so `content[12]` was the `r` of "running").
		const boxChars = [...root.content];
		expect(boxChars).toHaveLength(root.width);
		expect(boxChars[0]).toBe("│");
		expect(boxChars[boxChars.length - 1]).toBe("│");
		// …and the SAME rails are the box's own columns in the rendered row.
		const row = texts(rows)[root.contentRow]!;
		expect([...row][root.left]).toBe("│");
		expect([...row][root.right]).toBe("│");
	});

	test("a link draws its `⇄ <peer>` marker on the sender's box", () => {
		const rows = renderFamilyTree(opts({ agents: rootTwoKids(), links: [makeLink()] }));
		expect(mapLinkCount(rows)).toBe(1);
		const text = texts(rows).join("\n");
		expect(text).toContain("⇄ Alpha");
	});

	test("the peer marker sits on the sender, not on the peer", () => {
		const rows = renderFamilyTree(opts({ agents: rootTwoKids(), links: [makeLink()] }));
		const toBox = bands(rows)[0]![0]!;
		expect(toBox.content).toContain("⇄ Alpha");
		const kidBoxes = bands(rows)[1]!;
		for (const box of kidBoxes) expect(box.content).not.toContain("⇄");
	});

	test("no links means no `⇄` anywhere", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), links: [] }));
		expect(mapLinkCount(rows)).toBe(0);
		expect(texts(rows).join("\n")).not.toContain("⇄");
	});

	test("a link touching a hidden (idle) agent is dropped, not drawn", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
		];
		const links = [makeLink({ aId: "r", bId: "i", aName: "TO", bName: "Idle" })];
		const rows = renderFamilyTree(opts({ agents, links, selectedAgentId: "r" }));
		expect(mapLinkCount(rows)).toBe(0);
		const text = texts(rows).join("\n");
		expect(text).not.toContain("⇄");
		expect(text).not.toContain("Idle");
	});

	test("the layer chip is dropped before the name when the box is too narrow", () => {
		const wide = texts(renderFamilyTree(opts({ agents: rootOneKid(), width: 120 }))).join("\n");
		expect(wide).toContain("[L0] TO");
		const narrow = texts(renderFamilyTree(opts({ agents: rootOneKid(), width: 12 }))).join("\n");
		expect(narrow).toContain("TO");
	});

	test("the selected agent's content row is flagged, and only that row", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), selectedAgentId: "g1" }));
		const selected = rows.filter((r) => r.selected === true);
		expect(selected).toHaveLength(1);
		expect(mapRowText(selected[0]!)).toContain("Gina");
	});

	test("every agent is drawn at most once, whatever the parent graph looks like", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "x", name: "X", layer: 1, parentId: "y", status: "running" }),
			makeAgent({ id: "y", name: "Y", layer: 1, parentId: "x", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r" }));
		const ids = rows.map((r) => r.agentId).filter((id): id is string => id !== undefined);
		expect(new Set(ids).size).toBe(ids.length);
		expect(new Set(ids).size).toBe(3);
	});

	test("no ANSI escape ever reaches the layout", () => {
		const rows = renderFamilyTree(opts({ agents: threeGen(), links: [makeLink()], showTask: true }));
		for (const row of rows) {
			expect(mapRowText(row)).not.toContain("\x1b");
		}
	});
});
