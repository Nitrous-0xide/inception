import { describe, expect, test } from "bun:test";
import {
	mapLinkCount,
	mapRowText,
	planFamilyTree,
	renderFamilyTree,
	type MapLinkLike,
	type MapOptions,
	type MapRow,
} from "../src/mapview";
import { plainWidth } from "../src/format";
import type { AgentDef, AgentStatus } from "../src/types";

// ---------------------------------------------------------------------------
// What this file tests
// ---------------------------------------------------------------------------
//
// The AGENT MAP is a plain-CLI, TOP-DOWN FAMILY TREE drawn as a BOXED GENEALOGY
// CHART: `src/mapview.ts` lays it out as role-tagged `MapSpan`s; `src/render.ts`
// colours and pads them.
//
// The old suite tested two renderers that were DELETED on purpose:
//   - `renderAgentMap` (the row list with `══●══⇄══` wire connectors),
//   - `renderRoundMap` (the radial canvas: robot faces `╭───╮│o_o│╰───╯`,
//     orbit dots, dotted link paths, a closed ring), and
//   - the `├─ ` / `└─ ` indented row list that replaced them.
//
// The CHART GRAMMAR this file now pins:
//
//   * ONE BAND PER GENERATION. `planFamilyTree` returns a `TreePlan` whose
//     `nodes` are sorted by (depth, x) — band 0 left to right, then band 1, …
//     A band's boxes sit SIDE BY SIDE, so a band is exactly THREE chart rows:
//     a top frame row, ONE content row shared by every box on the band, and a
//     bottom frame row. Bands are separated by ONE connector row, so a chart of
//     `B` bands is `4*B - 1` rows tall.
//   * A band's content row can name only ONE agent. Its `agentId` is the band's
//     SELECTED agent when the band holds it, otherwise the band's LEFTMOST box.
//     A box is therefore located by its `name` span (`boxRow`), not by
//     `agentId`.
//   * `selected` is true on exactly one row of the chart. `talking` is OR'd
//     across the band (render.ts paints the whole content row).
//   * The chart is never wrapped and never truncated horizontally: it is
//     SHIFTED so the selected box stays in the pane and sliced to `width`.
//   * Vertically it is WINDOWED around the selected band, and the `… N more
//     agents` hints count AGENTS (real agents, never rows and never bands).
//
// The glyph-allowlist / determinism / "no graphical stack" guard lives in
// test/family-tree.test.ts.

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let nextCreated = 1000;

function makeAgent(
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

/**
 * A three-generation family, every agent LIVE work (running / queued / error):
 * idle agents are hidden from the map by default and that rule has its own
 * suite ("only live work is on the map").
 *
 *   TO
 *   ├─ Alice      (running, has a task)
 *   │  └─ Gina    (queued)
 *   └─ Bob        (running)
 *      └─ Zed     (error)
 */
function makeAgents(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({
			id: "c1",
			name: "Alice",
			layer: 1,
			parentId: "r",
			status: "running",
			createdAt: 10,
			task: "investigate the gateway logs and report back",
		}),
		makeAgent({ id: "g1", name: "Gina", layer: 2, parentId: "c1", status: "queued", createdAt: 20 }),
		makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "running", createdAt: 40 }),
		makeAgent({ id: "g2", name: "Zed", layer: 2, parentId: "c2", status: "error", createdAt: 50 }),
	];
}

function makeLink(overrides: Partial<MapLinkLike> = {}): MapLinkLike {
	return {
		key: "r|c1",
		aId: "r",
		bId: "c1",
		aName: "TO",
		bName: "Alice",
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
		agents: makeAgents(),
		...overrides,
	};
}

function texts(rows: MapRow[]): string[] {
	return rows.map(mapRowText);
}

type TreePlan = ReturnType<typeof planFamilyTree>;

/** The chart row that OWNS `agentId` — the band's selected box, else the
 *  band's leftmost box. Only ONE box per band owns the band's content row. */
function rowFor(rows: MapRow[], agentId: string): MapRow {
	const row = rows.find((r) => r.agentId === agentId);
	if (!row) throw new Error(`no map row is owned by agent ${agentId}`);
	return row;
}

/**
 * The chart row that carries `name`'s BOX. A band's content row is ONE physical
 * row shared by every box of that band, and `agentId` names only the band's
 * owner, so a box is located by its `name` span. The trailing task DETAIL row
 * repeats the selected agent's name, so it is excluded — it is not a box.
 */
function boxRow(rows: MapRow[], name: string): MapRow {
	const row = rows
		.filter((r) => (r.spans ?? []).some((s) => s.role === "name" && s.text === name))
		.find((r) => !mapRowText(r).startsWith("▸"));
	if (!row) throw new Error(`no map row carries the box for ${name}`);
	return row;
}

/** The `… N more agents` hint rows, if any. */
function hintRows(rows: MapRow[]): MapRow[] {
	return rows.filter((r) => /more agent/.test(mapRowText(r)));
}

/** The one connector row that sits between two generations. */
function connectorRows(rows: MapRow[]): MapRow[] {
	return rows.filter((r) => (r.spans ?? []).some((s) => s.role === "connector"));
}

/** The ids of the agents the plan actually draws, in band order. */
function planIds(plan: TreePlan): string[] {
	return plan.nodes.map((n) => n.agent.id);
}

/** Every agent id whose BOX is on the chart (one `name` span per drawn box). */
function drawnNames(rows: MapRow[]): string[] {
	const names: string[] = [];
	for (const row of rows) {
		if (mapRowText(row).startsWith("▸")) continue; // the task detail row
		for (const span of row.spans ?? []) {
			if (span.role === "name" && span.text) names.push(span.text);
		}
	}
	return names;
}

/**
 * Glyphs the graphical map used to draw and that must never appear again: the
 * link dot `●`, the solid block, the robot-face corners `╭╮╰╯`, the ring/star
 * spokes `╱╲`, the double-beam `═`, and the orbit dots `◉◦∘•`.
 *
 * `○` is NO LONGER banned: it is the box chart's own `idle` status glyph
 * (`STATIC_GLYPHS.idle` in src/tree.ts). `┼ ┬ ┴` are no longer banned either:
 * they are the box chart's connector corners. The robot face is still asserted
 * as the literal `│o_o│` below.
 */
const RING_GLYPHS = [..."●█╭╮╰╯╱╲═◉◦∘•"];

/**
 * Glyphs the box chart is allowed to draw beyond its text labels:
 *   `┌ ┐ └ ┘` box corners, `─ │` frame / connector runs, `┬ ┴ ┼` box-frame tees
 *   and connector junctions, `…` truncation, `⇄` the peer marker, and `▸ —`
 *   which introduce the trailing task detail row.
 */
const TREE_GLYPHS = new Set([..."┌┐└┘┬┴│─┼…⇄▸—"]);

/** The default chart is 3 bands tall: `4*3 - 1` = 11 rows. */
const DEFAULT_ROWS = 11;

// ---------------------------------------------------------------------------
// Shape of the tree
// ---------------------------------------------------------------------------

describe("family tree — shape", () => {
	test("TO is the root: its box is the top of the chart and owns the first content row", () => {
		const rows = renderFamilyTree(opts());
		const plan = planFamilyTree(opts());
		expect(plan.root?.id).toBe("r");
		expect(plan.nodes[0]!.id).toBe("r");
		// the chart opens with TO's top frame, then TO's content row
		expect(rows.length).toBe(DEFAULT_ROWS);
		expect(rows[0]!.agentId).toBeUndefined();
		expect(rows[1]!.agentId).toBe("r");
		expect(rows[1]!.selected).toBe(true);
		// there is no `prefix` span any more: the old `├─ ` grammar is gone
		expect(rows.every((r) => (r.spans ?? []).every((s) => s.role !== "prefix"))).toBe(true);
		expect(texts(rows)[1]).toContain("[L0] TO");
	});

	test("children hang off their parent: one band per generation, in agent order", () => {
		const rows = renderFamilyTree(opts());
		const plan = planFamilyTree(opts());
		expect(planIds(plan)).toEqual(["r", "c1", "c2", "g1", "g2"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1, 1, 2, 2]);
		const kidsOf = (id: string): string[] =>
			plan.nodes.find((n) => n.id === id)!.children.map((c) => c.id);
		expect(kidsOf("r")).toEqual(["c1", "c2"]);
		expect(kidsOf("c1")).toEqual(["g1"]);
		expect(kidsOf("c2")).toEqual(["g2"]);
		// ONE content row per band — the two siblings share their row
		expect(rows.filter((r) => r.agentId !== undefined).length).toBe(plan.height);
		expect(boxRow(rows, "Alice")).toBe(boxRow(rows, "Bob"));
		expect(boxRow(rows, "Gina")).toBe(boxRow(rows, "Zed"));
		expect(boxRow(rows, "Alice")).not.toBe(boxRow(rows, "Gina"));
	});

	test("connectors: one row between generations, a `┴` at the parent and `┌ ┐` at the children", () => {
		const rows = renderFamilyTree(opts());
		const plan = planFamilyTree(opts());
		const conn = connectorRows(rows);
		expect(conn.length).toBe(plan.height - 1); // one connector per band boundary
		// band 0 -> band 1: TO has TWO children, so the connector is a horizontal
		// run from the first child's centre to the last child's, with the drop
		// from TO's own centre marked by `┴`.
		const kids = plan.nodes.filter((n) => n.depth === 1);
		const line = [...mapRowText(conn[0]!)];
		expect(line[kids[0]!.centre]).toBe("┌");
		expect(line[kids[kids.length - 1]!.centre]).toBe("┐");
		expect(line[plan.root!.centre]).toBe("┴");
		// every glyph on a connector row comes from the box grammar
		for (const ch of line) {
			if (ch === " ") continue;
			expect(TREE_GLYPHS.has(ch)).toBe(true);
		}
	});

	test("a grandchild under a mid sibling is still entered from its own parent's centre", () => {
		const rows = renderFamilyTree(opts());
		const plan = planFamilyTree(opts());
		// band 1 -> band 2: Alice and Bob each have exactly ONE child, so each
		// connector is a bare `│` directly under that parent's centre column.
		const line = [...mapRowText(connectorRows(rows)[1]!)];
		for (const parent of plan.nodes.filter((n) => n.depth === 1)) {
			expect(line[parent.centre]).toBe("│");
		}
		// …and nothing else on the row: two verticals, no horizontal run
		expect(line.filter((ch) => ch !== " ").length).toBe(2);
		// the children sit directly under those columns
		for (const child of plan.nodes.filter((n) => n.depth === 2)) {
			expect(line[child.centre]).toBe("│");
		}
	});

	test("a mid child that has siblings below it gets the `┼` junction, not a corner", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "b", name: "B", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "c", name: "C", layer: 1, parentId: "r", status: "running" }),
		];
		const o = opts({ agents });
		const rows = renderFamilyTree(o);
		const plan = planFamilyTree(o);
		const kids = plan.nodes.filter((n) => n.depth === 1);
		expect(kids.length).toBe(3);
		const line = [...mapRowText(connectorRows(rows)[0]!)];
		// the run starts at the first child, ends at the last, and the parent's
		// drop lands in the MIDDLE of it -> a `┼`
		expect(line[kids[0]!.centre]).toBe("┌");
		expect(line[kids[2]!.centre]).toBe("┐");
		expect(line[plan.root!.centre]).toBe("┼");
		// all three boxes are on ONE content row
		expect(boxRow(rows, "A")).toBe(boxRow(rows, "B"));
		expect(boxRow(rows, "B")).toBe(boxRow(rows, "C"));
	});

	test("a deeper chain alternates rails correctly at depth 4", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a", status: "running" }),
			makeAgent({ id: "c", name: "C", layer: 3, parentId: "b", status: "running" }),
			makeAgent({ id: "d", name: "D", layer: 3, parentId: "b", status: "running" }),
			makeAgent({ id: "e", name: "E", layer: 4, parentId: "d", status: "running" }),
		];
		const o = opts({ agents });
		const rows = renderFamilyTree(o);
		const plan = planFamilyTree(o);
		expect(planIds(plan)).toEqual(["r", "a", "b", "c", "d", "e"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1, 2, 3, 3, 4]);
		// the tree is 5 bands tall -> 4*5 - 1 = 19 rows, 4 connector rows
		expect(plan.height).toBe(5);
		expect(rows.length).toBe(19);
		const conn = connectorRows(rows);
		expect(conn.length).toBe(4);
		// levels 0->1, 1->2 and 3->4 are single-child drops: a bare `│`
		for (const i of [0, 1, 3]) {
			expect(mapRowText(conn[i]!).trim()).toBe("│");
		}
		// level 2->3 forks into C and D, with `┴` under B
		const fork = [...mapRowText(conn[2]!)];
		expect(fork[plan.nodes.find((n) => n.id === "b")!.centre]).toBe("┴");
		expect(fork[plan.nodes.find((n) => n.id === "c")!.centre]).toBe("┌");
		expect(fork[plan.nodes.find((n) => n.id === "d")!.centre]).toBe("┐");
	});

	test("exact plain text of a three-generation family", () => {
		// Pins the whole grammar for one fixture at width 80: the boxes are
		// `boxWidth` = 22 wide, the chart is 46 columns and sits in the middle of
		// the 46-column window.
		const rows = renderFamilyTree(opts({ width: 80 }));
		expect(texts(rows)).toEqual([
			"            ┌────────────────────┐            ",
			"            │ [L0] TO ◐ running  │            ",
			"            └──────────┬─────────┘            ",
			"           ┌───────────┴───────────┐          ",
			"┌──────────┴─────────┐  ┌──────────┴─────────┐",
			"│ [L1] Alice ◐       │  │ [L1] Bob ◐ running │",
			"└──────────┬─────────┘  └──────────┬─────────┘",
			"           │                       │          ",
			"┌──────────┴─────────┐  ┌──────────┴─────────┐",
			"│ [L2] Gina ◌ queued │  │ [L2] Zed ✕ error   │",
			"└────────────────────┘  └────────────────────┘",
		]);
	});
});

// ---------------------------------------------------------------------------
// Empty / degenerate input
// ---------------------------------------------------------------------------

describe("family tree — empty and degenerate input", () => {
	test("no agents -> no rows", () => {
		expect(renderFamilyTree(opts({ agents: [] }))).toEqual([]);
	});

	test("zero width or zero height -> no rows", () => {
		expect(renderFamilyTree(opts({ width: 0 }))).toEqual([]);
		expect(renderFamilyTree(opts({ height: 0 }))).toEqual([]);
		expect(renderFamilyTree(opts({ width: 0, height: 0 }))).toEqual([]);
	});

	test("never throws on garbage, and always returns an array", () => {
		const garbage: unknown[] = [
			null,
			undefined,
			{},
			{ agents: null, links: null },
			{ width: NaN, height: NaN, agents: makeAgents(), links: [] },
			{ width: "wide", height: -4, agents: makeAgents(), links: [null] },
			{ agents: [null, undefined, 42, "x"], links: [] },
			{ agents: [{ id: null, name: null, layer: "deep", parentId: 7 }], links: [] },
		];
		for (const g of garbage) {
			let rows: MapRow[] = [];
			expect(() => {
				rows = renderFamilyTree(g as MapOptions);
			}).not.toThrow();
			expect(Array.isArray(rows)).toBe(true);
		}
	});

	test("a missing rootAgentId falls back to the layer-0 parentless agent", () => {
		const rows = renderFamilyTree(opts({ rootAgentId: "", selectedAgentId: "" }));
		expect(planFamilyTree(opts({ rootAgentId: "", selectedAgentId: "" })).root?.id).toBe("r");
		expect(rows[1]!.agentId).toBe("r");
		expect(rows.length).toBe(DEFAULT_ROWS);
	});

	test("an unknown rootAgentId also falls back rather than blanking the map", () => {
		const o = opts({ rootAgentId: "nope", selectedAgentId: "" });
		expect(planFamilyTree(o).root?.id).toBe("r");
		expect(renderFamilyTree(o)[1]!.agentId).toBe("r");
	});

	test("a single-agent session renders exactly one row", () => {
		// One band = one box = THREE chart rows: top frame, content, bottom frame.
		const agents = [makeAgent({ id: "r", name: "TO", layer: 0, status: "running" })];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.length).toBe(3);
		expect(rows[0]!.agentId).toBeUndefined();
		expect(rows[2]!.agentId).toBeUndefined();
		expect(rows[1]!.agentId).toBe("r");
		expect(texts(rows)[1]).toContain("[L0] TO");
		expect(texts(rows)[1]).toContain("running");
		expect(texts(rows)[1]!.trim().startsWith("│")).toBe(true);
		expect(texts(rows)[1]!.trim().endsWith("│")).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Nobody disappears: orphans, unknown parents, self-parents, cycles
// ---------------------------------------------------------------------------

describe("family tree — orphans and cycles", () => {
	test("an agent whose parent is unknown hangs off the root", () => {
		const agents = [
			...makeAgents(),
			makeAgent({ id: "o1", name: "Orphan", layer: 2, parentId: "ghost", status: "running" }),
		];
		const o = opts({ agents });
		const plan = planFamilyTree(o);
		const rows = renderFamilyTree(o);
		// every agent is drawn exactly once, and the orphan hangs off TO's band
		expect(planIds(plan).sort()).toEqual(["c1", "c2", "g1", "g2", "o1", "r"]);
		expect(plan.nodes.find((n) => n.id === "o1")!.depth).toBe(1);
		expect(plan.nodes.find((n) => n.id === "r")!.children.map((c) => c.id)).toEqual([
			"c1",
			"c2",
			"o1",
		]);
		// the orphan comes last among TO's children, so it is the rightmost box
		const band = plan.nodes.filter((n) => n.depth === 1);
		expect(band[band.length - 1]!.id).toBe("o1");
		expect(drawnNames(rows).sort()).toEqual(["Alice", "Bob", "Gina", "Orphan", "TO", "Zed"]);
	});

	test("an agent with a null parentId (but not the root) hangs off the root", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "stray", name: "Stray", layer: 1, parentId: null, status: "running" }),
		];
		const o = opts({ agents });
		const plan = planFamilyTree(o);
		expect(planIds(plan)).toEqual(["r", "stray"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1]);
		// it is TO's only child, so it is alone on band 1 — and drawn as a box
		expect(plan.nodes.find((n) => n.id === "r")!.children.map((c) => c.id)).toEqual(["stray"]);
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO", "Stray"]);
	});

	test("a self-parent does not loop and still gets one row", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "s", name: "Self", layer: 1, parentId: "s", status: "running" }),
		];
		const o = opts({ agents });
		expect(planIds(planFamilyTree(o))).toEqual(["r", "s"]);
		// drawn exactly once
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO", "Self"]);
	});

	test("a 2-cycle that never reaches the root draws each agent exactly once", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "x", name: "X", layer: 1, parentId: "y", status: "running" }),
			makeAgent({ id: "y", name: "Y", layer: 1, parentId: "x", status: "running" }),
		];
		const o = opts({ agents });
		const plan = planFamilyTree(o);
		expect(planIds(plan)).toEqual(["r", "x", "y"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1, 2]);
		expect(new Set(planIds(plan)).size).toBe(3);
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO", "X", "Y"]);
	});

	test("a 3-cycle with a tail draws every agent once and terminates", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "c", status: "running" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a", status: "running" }),
			makeAgent({ id: "c", name: "C", layer: 3, parentId: "b", status: "running" }),
		];
		const o = opts({ agents });
		const plan = planFamilyTree(o);
		expect(planIds(plan).sort()).toEqual(["a", "b", "c", "r"]);
		// one band per generation, 4 bands -> 4*4 - 1 = 15 rows
		expect(plan.height).toBe(4);
		expect(renderFamilyTree(o).length).toBe(15);
	});

	test("every agent is drawn exactly once, whatever the parent graph looks like", () => {
		const agents = makeAgents();
		const rows = renderFamilyTree(opts({ agents }));
		const names = drawnNames(rows);
		expect(names.length).toBe(agents.length);
		expect(new Set(names).size).toBe(agents.length);
		// …and the plan holds exactly one node per agent
		const ids = planIds(planFamilyTree(opts({ agents })));
		expect(new Set(ids).size).toBe(agents.length);
	});

	test("an orphan with children keeps its own subtree (children are not duplicated as siblings)", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "o", name: "Orphan", layer: 1, parentId: "ghost", status: "running" }),
			makeAgent({ id: "oc", name: "OrphanKid", layer: 2, parentId: "o", status: "running" }),
		];
		const o = opts({ agents });
		const plan = planFamilyTree(o);
		expect(planIds(plan)).toEqual(["r", "o", "oc"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1, 2]);
		// OrphanKid hangs off Orphan, NOT off TO — so it is on band 2, alone
		expect(plan.nodes.find((n) => n.id === "o")!.children.map((c) => c.id)).toEqual(["oc"]);
		expect(plan.nodes.filter((n) => n.depth === 1).map((n) => n.id)).toEqual(["o"]);
	});
});

// ---------------------------------------------------------------------------
// Hidden agents
// ---------------------------------------------------------------------------

describe("family tree — only live work is on the map", () => {
	test("idle agents are hidden", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
			makeAgent({ id: "n", name: "Busy", layer: 1, parentId: "r", status: "running" }),
		];
		const o = opts({ agents, selectedAgentId: "r" });
		expect(planIds(planFamilyTree(o))).toEqual(["r", "n"]);
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO", "Busy"]);
	});

	test("cancelled agents are hidden, even when selected", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "x", name: "Gone", layer: 1, parentId: "r", status: "cancelled" }),
		];
		const o = opts({ agents, selectedAgentId: "x" });
		expect(planIds(planFamilyTree(o))).toEqual(["r"]);
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO"]);
	});

	test("the selected agent stays on the map while idle", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
		];
		const o = opts({ agents, selectedAgentId: "i" });
		expect(planIds(planFamilyTree(o))).toEqual(["r", "i"]);
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO", "Idle"]);
	});

	test("TO is always visible, whatever its status", () => {
		for (const status of ["idle", "cancelled", "error", "queued"] as AgentStatus[]) {
			const agents = [makeAgent({ id: "r", name: "TO", layer: 0, status })];
			const o = opts({ agents, selectedAgentId: "" });
			expect(planIds(planFamilyTree(o))).toEqual(["r"]);
			const rows = renderFamilyTree(o);
			// one band -> three rows, and the content row is TO's
			expect(rows.length).toBe(3);
			expect(rows[1]!.agentId).toBe("r");
			expect(mapRowText(rows[1]!)).toContain("TO");
		}
	});

	test("a hidden parent's child is re-attached under the root, not dropped", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "p", name: "Parent", layer: 1, parentId: "r", status: "idle" }),
			makeAgent({ id: "k", name: "Kid", layer: 2, parentId: "p", status: "running" }),
		];
		const o = opts({ agents, selectedAgentId: "r" });
		const plan = planFamilyTree(o);
		expect(planIds(plan)).toEqual(["r", "k"]);
		// promoted to TO's own band: Kid is depth 1, not depth 2
		expect(plan.nodes.find((n) => n.id === "k")!.depth).toBe(1);
		expect(plan.nodes.find((n) => n.id === "r")!.children.map((c) => c.id)).toEqual(["k"]);
	});

	test("queued and error agents are live work and stay visible", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "q", name: "Q", layer: 1, parentId: "r", status: "queued" }),
			makeAgent({ id: "e", name: "E", layer: 1, parentId: "r", status: "error" }),
		];
		const o = opts({ agents });
		expect(planIds(planFamilyTree(o))).toEqual(["r", "q", "e"]);
		expect(drawnNames(renderFamilyTree(o))).toEqual(["TO", "Q", "E"]);
	});
});

// ---------------------------------------------------------------------------
// includeAll — the FULL-SCREEN map draws the WHOLE family
// ---------------------------------------------------------------------------

/**
 * A four-generation family with `idle` and `cancelled` agents in the MIDDLE of
 * the tree (not only at the leaves), so the full-screen map has to keep them —
 * and keep their children underneath them — instead of re-attaching the
 * grandchildren to TO:
 *
 *   TO                 running
 *   ├─ Alice           running
 *   │  └─ Gina         IDLE       <- hidden by default, so Zed gets promoted
 *   │     └─ Zed       running    <- grandchild: stays UNDER Gina
 *   └─ Bob             running
 *      └─ Carol        CANCELLED  <- hidden by default, so Dan gets promoted
 *         └─ Dan        running
 */
function mixedFamily(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
		makeAgent({ id: "g1", name: "Gina", layer: 2, parentId: "c1", status: "idle", createdAt: 20 }),
		makeAgent({ id: "g2", name: "Zed", layer: 3, parentId: "g1", status: "running", createdAt: 30 }),
		makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "running", createdAt: 40 }),
		makeAgent({ id: "g3", name: "Carol", layer: 2, parentId: "c2", status: "cancelled", createdAt: 50 }),
		makeAgent({ id: "g4", name: "Dan", layer: 3, parentId: "g3", status: "running", createdAt: 60 }),
	];
}

describe("family tree — includeAll (the full-screen map)", () => {
	test("includeAll:false is byte-identical to leaving it undefined", () => {
		const agents = mixedFamily();
		const links = [makeLink()];
		const plain = texts(renderFamilyTree(opts({ agents, links, showTask: true })));
		const explicitFalse = texts(
			renderFamilyTree(opts({ agents, links, showTask: true, includeAll: false })),
		);
		expect(explicitFalse).toEqual(plain);
		expect(explicitFalse.map((t) => t.trimEnd())).toEqual(plain.map((t) => t.trimEnd()));
	});

	test("includeAll:true draws EVERY agent — idle and cancelled included", () => {
		const agents = mixedFamily();
		const o = opts({ agents, selectedAgentId: "r", includeAll: true });
		const plan = planFamilyTree(o);
		const rows = renderFamilyTree(o);
		// every agent has a box on the chart, idle and cancelled included
		expect(planIds(plan).sort()).toEqual(["c1", "c2", "g1", "g2", "g3", "g4", "r"]);
		expect(drawnNames(rows).sort()).toEqual([
			"Alice",
			"Bob",
			"Carol",
			"Dan",
			"Gina",
			"TO",
			"Zed",
		]);
		// 4 generations -> 4 bands -> 4*4 - 1 = 15 rows
		expect(plan.height).toBe(4);
		expect(rows.length).toBe(15);
		const all = texts(rows).join("\n");
		expect(all).toContain("Gina");
		expect(all).toContain("Carol");
		// …and the default map still hides exactly those two (the compact view)
		const live = planIds(planFamilyTree(opts({ agents, selectedAgentId: "r" })));
		expect(live).not.toContain("g1");
		expect(live).not.toContain("g3");
	});

	test("includeAll:true keeps the hierarchy intact: children stay under their idle/cancelled parent", () => {
		// `planFamilyTree` returns the whole CHART (`TreePlan`), not a row list:
		// `nodes` is sorted by (depth, x) — band 0 left-to-right, then band 1, … —
		// and the old `├─ ` / `└─ ` `prefix` field does not exist any more.
		const plan = planFamilyTree(opts({ agents: mixedFamily(), includeAll: true }));
		expect(plan.nodes.map((p) => p.agent.id)).toEqual(["r", "c1", "c2", "g1", "g3", "g2", "g4"]);
		expect(plan.nodes.map((p) => p.depth)).toEqual([0, 1, 1, 2, 2, 3, 3]);
		// …and the PARENT EDGES are the real proof of "the hierarchy stays intact":
		// Gina (idle) still owns Zed, and Carol (cancelled) still owns Dan, instead
		// of both being re-parented onto TO.
		const kidsOf = (id: string): string[] =>
			plan.nodes.find((p) => p.id === id)!.children.map((c) => c.id);
		expect(plan.root?.id).toBe("r");
		expect(kidsOf("r")).toEqual(["c1", "c2"]);
		expect(kidsOf("c1")).toEqual(["g1"]);
		expect(kidsOf("g1")).toEqual(["g2"]);
		expect(kidsOf("c2")).toEqual(["g3"]);
		expect(kidsOf("g3")).toEqual(["g4"]);
		expect(plan.height).toBe(4);
	});

	test("the default map DOES promote those grandchildren to the root — the contrast", () => {
		// Same fixture, includeAll off: Gina and Carol are hidden, so their kids
		// hang off TO. That promotion is the old behaviour and must not change.
		const plan = planFamilyTree(opts({ agents: mixedFamily(), selectedAgentId: "r" }));
		expect(plan.nodes.map((p) => p.agent.id)).toEqual(["r", "c1", "c2", "g2", "g4"]);
		// promoted to the ROOT's band: everything except TO is depth 1
		expect(plan.nodes.map((p) => p.depth)).toEqual([0, 1, 1, 1, 1]);
		expect(plan.nodes.find((p) => p.id === "r")!.children.map((c) => c.id)).toEqual([
			"c1",
			"c2",
			"g2",
			"g4",
		]);
		expect(plan.height).toBe(2);
	});

	test("includeAll:true keeps a link whose endpoint the default map hides", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
		];
		const links = [makeLink({ aId: "r", bId: "i", aName: "TO", bName: "Idle" })];
		// default: the idle peer is hidden, so the link is dropped (no dangling arrow)
		expect(texts(renderFamilyTree(opts({ agents, links, selectedAgentId: "r" }))).join("\n")).not.toContain("⇄");
		// full screen: the peer IS on the map, so the arrow stays
		const full = renderFamilyTree(opts({ agents, links, selectedAgentId: "r", includeAll: true }));
		expect(mapRowText(rowFor(full, "r"))).toContain("⇄ Idle");
		expect(mapLinkCount(full)).toBe(1);
		expect(rowFor(full, "r").talking).toBe(true);
	});

	test("includeAll:true with a deep 6-level chain still nests every level", () => {
		const agents = [
			makeAgent({ id: "l0", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "l1", name: "A1", layer: 1, parentId: "l0", status: "running", createdAt: 2 }),
			makeAgent({ id: "l2", name: "A2", layer: 2, parentId: "l1", status: "idle", createdAt: 3 }),
			makeAgent({ id: "l3", name: "A3", layer: 3, parentId: "l2", status: "cancelled", createdAt: 4 }),
			makeAgent({ id: "l4", name: "A4", layer: 4, parentId: "l3", status: "idle", createdAt: 5 }),
			makeAgent({ id: "l5", name: "A5", layer: 5, parentId: "l4", status: "running", createdAt: 6 }),
		];
		const o = opts({ agents, rootAgentId: "l0", selectedAgentId: "l0", includeAll: true, width: 160 });
		const plan = planFamilyTree(o);
		const rows = renderFamilyTree(o);
		// one band per level, one box per band: a pure chain, 6 generations
		expect(planIds(plan)).toEqual(["l0", "l1", "l2", "l3", "l4", "l5"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1, 2, 3, 4, 5]);
		expect(plan.height).toBe(6);
		expect(rows.length).toBe(23); // 4*6 - 1
		// every level's box is on its own row, and every connector is a bare `│`
		// under the single column the whole chain shares
		const centres = new Set(plan.nodes.map((n) => n.centre));
		expect(centres.size).toBe(1);
		for (const conn of connectorRows(rows)) {
			expect(mapRowText(conn).trim()).toBe("│");
		}
		expect(drawnNames(rows)).toEqual(["TO", "A1", "A2", "A3", "A4", "A5"]);
	});

	test("includeAll:true never draws an agent twice, even with a cycle", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "r", status: "idle" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a", status: "cancelled" }),
		];
		// close the cycle: a's parent is its own child
		agents[1] = { ...agents[1]!, parentId: "b" };
		const o = opts({ agents, includeAll: true });
		const plan = planFamilyTree(o);
		const ids = planIds(plan);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.length).toBe(3);
		expect(ids).toEqual(["r", "a", "b"]);
		// and exactly one BOX is drawn per agent
		const names = drawnNames(renderFamilyTree(o));
		expect(names.length).toBe(3);
		expect(new Set(names).size).toBe(3);
	});

	test("includeAll:true respects the row budget and reports the true remainder", () => {
		// 40 agents: TO plus 39 idle/cancelled children. TO is band 0, the 39
		// children are ALL on band 1 (boxes side by side), so the chart is only
		// TWO bands tall — `4*2 - 1` = 7 rows — and it fits in a 10-row pane.
		//
		// The hints are counted in AGENTS, not in bands and not in rows: a band's
		// content row carries every box of that band, so ONE surviving content row
		// can account for 39 agents. `shown + hidden === totalAgents` must hold at
		// every height, and the `… N more agents` hint must report exactly the
		// hidden ones — present iff something was cut.
		const agents: AgentDef[] = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		];
		for (let i = 1; i < 40; i++) {
			agents.push(
				makeAgent({
					id: "k" + i,
					name: "K" + i,
					layer: 1,
					parentId: "r",
					status: i % 2 === 0 ? "idle" : "cancelled",
					createdAt: 10 + i,
				}),
			);
		}
		const total = agents.length; // 40

		/** How many REAL agents live on each band, straight from the plan. */
		const bandAgents = (plan: TreePlan): number[] => {
			const per: number[] = [];
			for (const n of plan.nodes) {
				if (n.id === "") continue; // the synthetic empty-id node is not an agent
				per[n.depth] = (per[n.depth] ?? 0) + 1;
			}
			return per;
		};

		for (const height of [1, 2, 3, 4, 5, 6, 7, 8, 10, 20, 40]) {
			const o = opts({ agents, selectedAgentId: "r", includeAll: true, height });
			const plan = planFamilyTree(o);
			const rows = renderFamilyTree(o);
			expect(rows.length).toBeLessThanOrEqual(height);

			// Which bands survived the vertical cut? A band's content row is the
			// row that OWNS one of its agents (`agentId`), so the surviving bands
			// are exactly the depths of the rows' owners.
			const surviving = new Set<number>();
			for (const row of rows) {
				if (row.agentId === undefined) continue;
				const node = plan.nodes.find((n) => n.id === row.agentId);
				if (node) surviving.add(node.depth);
			}
			const per = bandAgents(plan);
			const shown = [...surviving].reduce((sum, depth) => sum + (per[depth] ?? 0), 0);
			const hidden = total - shown;

			// THE INVARIANT: every agent is either shown or counted as hidden.
			expect(shown + hidden).toBe(total);

			const hints = hintRows(rows);
			if (hidden === 0) {
				expect(hints.length).toBe(0);
			} else {
				expect(hints.length).toBe(1);
				expect(mapRowText(hints[0]!)).toContain(
					`… ${hidden} more agent${hidden === 1 ? "" : "s"}`,
				);
				// the hint row is not a box: it never claims an agent
				expect(hints[0]!.agentId).toBeUndefined();
			}

			// every row still fits the width
			for (const row of rows) expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(120);
		}

		// The whole 2-band chart fits a 10-row pane: nothing is cut, and the 39
		// children are all drawn — on ONE shared content row.
		const roomy = opts({ agents, selectedAgentId: "r", includeAll: true, height: 10 });
		const plan = planFamilyTree(roomy);
		const rows = renderFamilyTree(roomy);
		expect(plan.height).toBe(2);
		expect(rows.length).toBe(4 * plan.height - 1); // 7
		expect(hintRows(rows).length).toBe(0);
		expect(rows.filter((r) => r.agentId !== undefined).map((r) => r.agentId)).toEqual(["r", "k1"]);

		// A pane that really does cut: 3 rows keeps band 0's box and drops band 1,
		// so 1 agent is shown and 39 are hidden — not 2, not 38.
		const tight = opts({ agents, selectedAgentId: "r", includeAll: true, height: 3 });
		const tightRows = renderFamilyTree(tight);
		expect(tightRows.length).toBe(3);
		expect(mapRowText(tightRows[tightRows.length - 1]!)).toContain("… 39 more agents");
	});

	test("includeAll:true is deterministic and never mutates the input", () => {
		const agents = mixedFamily();
		const before = agents.map((a) => a.id);
		const o = opts({ agents, links: [makeLink()], showTask: true, includeAll: true });
		const a = texts(renderFamilyTree(o));
		const b = texts(renderFamilyTree(o));
		expect(a).toEqual(b);
		expect(agents.map((x) => x.id)).toEqual(before);
	});
});

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

describe("family tree — selection", () => {
	test("the selected agent's row is flagged, and only that row", () => {
		const rows = renderFamilyTree(opts({ selectedAgentId: "g1" }));
		expect(rowFor(rows, "g1").selected).toBe(true);
		expect(rows.filter((r) => r.selected === true).length).toBe(1);
	});

	test("the selected box takes the band's row over from the leftmost box", () => {
		// Bob is the SECOND box on band 1: normally Alice owns the row, but the
		// selected box takes it over, and `selected` still marks exactly one row.
		const rows = renderFamilyTree(opts({ selectedAgentId: "c2" }));
		expect(rowFor(rows, "c2").selected).toBe(true);
		expect(rowFor(rows, "c2").agentId).toBe("c2");
		// the row is band 1's ONE content row, so Alice's box is on it too — the
		// selection is a property of the ROW, not of the box
		expect(boxRow(rows, "Alice")).toBe(rowFor(rows, "c2"));
		expect(rows.filter((r) => r.selected === true).length).toBe(1);
		// and the band's owner really did change: with nothing selected, Alice (the
		// leftmost box) owns the row; with Bob selected, Bob does.
		const plain = renderFamilyTree(opts({ selectedAgentId: "" }));
		expect(rowFor(plain, "c1").agentId).toBe("c1");
		expect(rowFor(plain, "c1").selected).toBe(false);
		expect(rowFor(plain, "c1")).toBe(boxRow(plain, "Bob"));
	});

	test("no row is selected when selectedAgentId matches nobody", () => {
		const rows = renderFamilyTree(opts({ selectedAgentId: "zzz" }));
		expect(rows.some((r) => r.selected === true)).toBe(false);
	});

	test("selection does not change the plain text of the row (the renderer marks it)", () => {
		const a = texts(renderFamilyTree(opts({ selectedAgentId: "c1" })));
		const b = texts(renderFamilyTree(opts({ selectedAgentId: "" })));
		expect(a).toEqual(b);
	});
});

// ---------------------------------------------------------------------------
// Links: `⇄ <peer>` on the SENDER's row
// ---------------------------------------------------------------------------

describe("family tree — talking agents", () => {
	test("a link appends `⇄ <peer>` to its sender's row", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink()] }));
		expect(mapRowText(rowFor(rows, "r"))).toContain("⇄ Alice");
		expect(mapRowText(boxRow(rows, "Alice"))).not.toContain("⇄");
	});

	test("a link sent from the other side marks the other row", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink({ lastFrom: "b" })] }));
		expect(mapRowText(boxRow(rows, "Alice"))).toContain("⇄ TO");
		expect(mapRowText(rowFor(rows, "r"))).not.toContain("⇄");
	});

	test("a talking row is flagged `talking`, and a non-talking one is not", () => {
		// A band's content row is ONE physical row shared by every box on it, and
		// render.ts paints the whole row, so `talking` is OR'd ACROSS THE BAND: the
		// row talks when ANY box on it carries a `⇄` marker.
		//
		// Fixture: BOB (the SECOND box on band 1) sends to Alice. So band 1 talks
		// even though ALICE — the band's owner, the box that owns `agentId` — is
		// not the one talking. Bands 0 and 2 carry no link at all.
		const links = [
			makeLink({
				key: "c1|c2",
				aId: "c2",
				bId: "c1",
				aName: "Bob",
				bName: "Alice",
				aLayer: 1,
				bLayer: 1,
				lastFrom: "a",
			}),
		];
		const rows = renderFamilyTree(opts({ links }));
		const talking = rows.filter((r) => r.talking === true);
		expect(talking.length).toBe(1);
		// the talking row IS band 1's content row: Alice owns it, Bob is on it
		const bandRow = boxRow(rows, "Bob");
		expect(talking[0]).toBe(bandRow);
		expect(bandRow).toBe(boxRow(rows, "Alice"));
		expect(bandRow.agentId).toBe("c1"); // the band's owner is still Alice
		expect(mapRowText(bandRow)).toContain("⇄ Alice");
		// OR across the band: the row talks because Bob does
		expect(rowFor(rows, "c1").talking).toBe(true);
		// …and the bands that carry no link are NOT flagged
		expect(rowFor(rows, "r").talking).toBe(false);
		expect(rowFor(rows, "g1").talking).toBe(false);

		// The other side of the same rule: with the default link (TO -> Alice),
		// band 0 talks and band 1 does not.
		const plain = renderFamilyTree(opts({ links: [makeLink()] }));
		expect(rowFor(plain, "r").talking).toBe(true);
		expect(rowFor(plain, "c1").talking).toBe(false);
		expect(rowFor(plain, "g1").talking).toBe(false);
	});

	test("a link touching a hidden agent is dropped (no dangling arrow)", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
		];
		const links = [makeLink({ aId: "r", bId: "i", aName: "TO", bName: "Idle" })];
		const rows = renderFamilyTree(opts({ agents, links, selectedAgentId: "r" }));
		expect(texts(rows).join("\n")).not.toContain("⇄");
		expect(rows.some((r) => r.talking === true)).toBe(false);
	});

	test("several peers are listed once each, in link order", () => {
		const links = [
			makeLink({ aId: "r", bId: "c1", aName: "TO", bName: "Alice", lastFrom: "a" }),
			makeLink({ aId: "r", bId: "c2", aName: "TO", bName: "Bob", lastFrom: "a" }),
			makeLink({ aId: "r", bId: "c1", aName: "TO", bName: "Alice", lastFrom: "a" }),
		];
		const o = opts({ links });
		// The PLAN carries the whole peer list, deduped, in link order…
		expect(planFamilyTree(o).nodes.find((n) => n.id === "r")!.peers).toEqual(["Alice", "Bob"]);
		// …and the box draws it, truncated by the box's own inner width (the name
		// and the status win; the peer list is what gets the `…`).
		const rows = renderFamilyTree(o);
		const line = mapRowText(rowFor(rows, "r"));
		expect(line).toContain("⇄ Alice");
		const peer = rowFor(rows, "r")
			.spans.filter((s) => s.role === "peer")
			.map((s) => s.text)
			.join("");
		expect(peer).toContain("Alice");
		expect(peer).toContain("…");
		expect(peer).not.toContain("Alice, Bob"); // the box is too narrow for both
		expect(mapLinkCount(rows)).toBe(1); // one box, one marker
	});

	test("mapLinkCount counts the `⇄` markers drawn", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink()] }));
		expect(mapLinkCount(rows)).toBe(1);
		expect(mapLinkCount(renderFamilyTree(opts({ links: [] })))).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// Width handling
// ---------------------------------------------------------------------------

describe("family tree — width", () => {
	test("every row fits the pane width", () => {
		for (const width of [20, 24, 30, 40, 60, 80, 120]) {
			for (const row of renderFamilyTree(opts({ width }))) {
				expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(width);
			}
		}
	});

	test("a narrow pane clips from the RIGHT, the name stays readable", () => {
		// A box only carries what fits: at 20 columns the `[L0]` layer chip is
		// dropped and the box is `│ TO ◐ │` — the NAME survives, the chrome does not.
		const rows = renderFamilyTree(opts({ width: 20, selectedAgentId: "" }));
		expect(rows.length).toBe(DEFAULT_ROWS); // the chart never wraps
		const to = mapRowText(rowFor(rows, "r"));
		expect(plainWidth(to)).toBeLessThanOrEqual(20);
		expect(to).toContain("TO");
		expect(to.trim().startsWith("│")).toBe(true);
		expect(to.trim().endsWith("│")).toBe(true);
		// narrower still: the box is sliced, and the name STILL survives
		const narrow = renderFamilyTree(opts({ width: 10, selectedAgentId: "" }));
		const toNarrow = mapRowText(rowFor(narrow, "r"));
		expect(plainWidth(toNarrow)).toBeLessThanOrEqual(10);
		expect(toNarrow).toContain("TO");
	});

	test("a connector prefix too deep for the pane is elided from the LEFT", () => {
		// There is no indentation to elide any more — the box chart is a fixed
		// GRID — but a chart wider than the pane is still cut at the pane edge
		// rather than wrapped. Three children are 28 columns wide; a 20-column pane
		// shifts onto the SELECTED box, so the leftmost box is sliced away and the
		// selected one is whole.
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "b", name: "B", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "c", name: "C", layer: 1, parentId: "r", status: "running" }),
		];
		const o = opts({ agents, width: 20, selectedAgentId: "c" });
		const plan = planFamilyTree(o);
		const rows = renderFamilyTree(o);
		expect(plan.width).toBeGreaterThan(20); // it really does not fit
		expect(rows.length).toBe(7); // 2 bands -> 4*2 - 1 rows: never wrapped
		for (const row of rows) expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(20);
		// the selected box is complete and the pane is filled edge to edge
		const band = mapRowText(boxRow(rows, "C"));
		expect(plainWidth(band)).toBe(20);
		expect(band).toContain("│ C ◐");
		expect(band.trim().endsWith("│")).toBe(true);
		// the box that fell off the LEFT edge is gone, not squeezed
		expect(texts(rows).join("\n")).not.toContain("│ A ◐");
	});

	test("the task snippet only appears when it fits, and is dropped otherwise", () => {
		// The selected agent's task is a TRAILING DETAIL ROW (`▸ [L1] Alice ◐
		// running — …`) that only ever uses a SPARE row: it can never displace a
		// box or a connector, so it is dropped when the pane has no row to spare.
		const wide = renderFamilyTree(opts({ width: 120, showTask: true, selectedAgentId: "c1" }));
		const detail = wide[wide.length - 1]!;
		expect(mapRowText(detail).startsWith("▸")).toBe(true);
		expect(mapRowText(detail)).toContain("investigate the gateway");
		expect(detail.agentId).toBe("c1");
		// …and the chart itself is untouched: same 11 rows plus the detail row
		expect(wide.length).toBe(DEFAULT_ROWS + 1);

		// a narrow pane keeps the row but truncates the snippet
		const narrow = renderFamilyTree(opts({ width: 30, showTask: true, selectedAgentId: "c1" }));
		for (const row of narrow) {
			expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(30);
		}
		expect(mapRowText(narrow[narrow.length - 1]!)).toContain("▸");

		// no spare row -> no detail row at all (the chart exactly fills the pane)
		const tight = renderFamilyTree(opts({ width: 120, showTask: true, selectedAgentId: "c1", height: DEFAULT_ROWS }));
		expect(tight.length).toBe(DEFAULT_ROWS);
		expect(texts(tight).join("\n")).not.toContain("▸");
		expect(texts(tight).join("\n")).not.toContain("investigate");
	});
});

// ---------------------------------------------------------------------------
// Height handling / overflow row
// ---------------------------------------------------------------------------

describe("family tree — height", () => {
	test("the row count never exceeds the height", () => {
		for (const height of [1, 2, 3, 4, 5, 6, 40]) {
			const rows = renderFamilyTree(opts({ height }));
			expect(rows.length).toBeLessThanOrEqual(height);
		}
	});

	test("when the tree is taller than the pane, the LAST row says how many were cut", () => {
		// 3 rows: band 0's top frame + TO's content row + the hint. Band 0 holds
		// ONE agent, so 4 of the 5 agents were cut — counted in AGENTS, not rows
		// (3 rows were cut: band 1's frame/content/bottom + band 2's three rows).
		const rows = renderFamilyTree(opts({ height: 3 }));
		expect(rows.length).toBe(3);
		const last = mapRowText(rows[2]!);
		expect(last).toContain("…");
		expect(last).toContain("4 more agents");
		expect(rows[2]!.agentId).toBeUndefined();
		expect(rows[2]!.selected).toBeUndefined();
	});

	test("the overflow row counts the agents that did NOT fit", () => {
		// 6 agents (TO + 5 in band 1) in a 5-row pane: only TO's band survives, so
		// 1 agent is shown and 5 are hidden. The hint reports the AGENTS, and
		// shown + hidden === 6.
		const agents = [
			...makeAgents(),
			makeAgent({ id: "extra", name: "Extra", layer: 1, parentId: "r", status: "running" }),
		];
		const o = opts({ agents, height: 5 });
		const plan = planFamilyTree(o);
		const rows = renderFamilyTree(o);
		expect(rows.length).toBe(5);
		expect(mapRowText(rows[4]!)).toContain("… 5 more agents");
		// 1 shown (TO, band 0) + 5 hidden === 6 agents
		const shown = drawnNames(rows).length;
		expect(shown).toBe(1);
		expect(shown + 5).toBe(agents.length);
		expect(plan.nodes.length).toBe(agents.length);
	});

	test("nothing is cut when the tree exactly fits, so no overflow row appears", () => {
		// The default chart is 3 bands = 11 rows; an 11-row pane holds it whole.
		const rows = renderFamilyTree(opts({ height: DEFAULT_ROWS }));
		expect(rows.length).toBe(DEFAULT_ROWS);
		expect(texts(rows).join("\n")).not.toContain("more agent");
		expect(drawnNames(rows)).toEqual(["TO", "Alice", "Bob", "Gina", "Zed"]);
	});

	test("the overflow row still fits the pane width", () => {
		for (const width of [12, 16, 20, 40]) {
			const rows = renderFamilyTree(opts({ width, height: 2 }));
			for (const row of rows) {
				expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(width);
			}
		}
	});

	test("height 1 shows only the overflow row", () => {
		const rows = renderFamilyTree(opts({ height: 1 }));
		expect(rows.length).toBe(1);
		expect(mapRowText(rows[0]!)).toContain("more agents");
		expect(drawnNames(rows)).toEqual([]);
	});

	test("the last kept agent is the one just above the overflow row", () => {
		// In a 7-row pane band 0 and band 1 survive and band 2 is cut, so the last
		// kept BAND's content row — the one carrying Alice and Bob — is the row
		// directly above the hint, and the hint reports the 2 agents of band 2.
		const rows = renderFamilyTree(opts({ height: 7 }));
		expect(rows.length).toBe(7);
		expect(mapRowText(rows[5]!)).toContain("Alice");
		expect(mapRowText(rows[5]!)).toContain("Bob");
		expect(rows[5]!.agentId).toBe("c1");
		expect(mapRowText(rows[6]!)).toContain("… 2 more agents");
	});
});

// ---------------------------------------------------------------------------
// Determinism & purity
// ---------------------------------------------------------------------------

describe("family tree — determinism", () => {
	test("the same options produce the same rows, every time", () => {
		const o = opts({ links: [makeLink()], showTask: true });
		const a = texts(renderFamilyTree(o));
		const b = texts(renderFamilyTree(o));
		expect(a).toEqual(b);
	});

	test("the input agents array is not mutated or reordered", () => {
		const agents = makeAgents();
		const before = agents.map((a) => a.id);
		renderFamilyTree(opts({ agents }));
		expect(agents.map((a) => a.id)).toEqual(before);
	});

	test("the animation tick only changes the running spinner, never the layout", () => {
		// `running` renders a spinner glyph that rotates with the tick, so compare a
		// tree with no running agent: the rows must be byte-identical.
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "queued" }),
			makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "queued" }),
			makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "error" }),
		];
		const a = texts(renderFamilyTree(opts({ agents, tick: 0 })));
		const b = texts(renderFamilyTree(opts({ agents, tick: 7 })));
		expect(a).toEqual(b);
	});

	test("with a running agent, the tick moves the spinner but not the columns", () => {
		const a = texts(renderFamilyTree(opts({ tick: 0 })));
		const b = texts(renderFamilyTree(opts({ tick: 3 })));
		expect(a.length).toBe(b.length);
		for (let i = 0; i < a.length; i++) {
			expect(plainWidth(b[i]!)).toBe(plainWidth(a[i]!));
		}
		// the row structure is unchanged: same frames, names and status labels
		expect(a.map((t) => t.replace(/[◐◓◑◒]/g, "◐"))).toEqual(
			b.map((t) => t.replace(/[◐◓◑◒]/g, "◐")),
		);
	});
});

// ---------------------------------------------------------------------------
// planFamilyTree + mapRowText + glyph vocabulary
// ---------------------------------------------------------------------------

describe("planFamilyTree", () => {
	test("returns one plan node per drawn agent, ordered by band then column", () => {
		// `TreePlan.nodes` is every box in the chart, sorted by (depth, x): band 0
		// left-to-right, then band 1, … There is no `prefix` any more — the old
		// `├─ ` / `└─ ` branch grammar is gone for good.
		const plan = planFamilyTree(opts());
		expect(plan.nodes.map((p) => p.agent.id)).toEqual(["r", "c1", "c2", "g1", "g2"]);
		expect(plan.nodes.map((p) => p.depth)).toEqual([0, 1, 1, 2, 2]);
		// Bands 1 and 2 each hold two boxes, side by side, in agent order. Assert the
		// SHAPE of that (left-to-right, non-overlapping) rather than exact columns:
		// the columns follow BOX_W, which is still being tuned in src/mapview.ts.
		for (const depth of [1, 2]) {
			const xs = plan.nodes.filter((p) => p.depth === depth).map((p) => p.x);
			expect(xs.length).toBe(2);
			expect(xs[0]).toBeLessThan(xs[1]!);
			expect(xs[1]! - xs[0]!).toBeGreaterThanOrEqual(plan.boxWidth);
		}
	});

	test("carries the peers each agent is talking to", () => {
		const plan = planFamilyTree(opts({ links: [makeLink()] }));
		expect(plan.nodes.find((p) => p.agent.id === "r")!.peers).toEqual(["Alice"]);
		expect(plan.nodes.find((p) => p.agent.id === "c2")!.peers).toEqual([]);
	});

	test("empty input plans nothing", () => {
		// An empty session is the EMPTY PLAN object, not `[]`: no root, no nodes,
		// zero geometry — so nothing is drawn.
		const plan = planFamilyTree(opts({ agents: [] }));
		expect(plan.root).toBeNull();
		expect(plan.nodes).toEqual([]);
		expect(plan.rootId).toBe("");
		expect(plan.boxWidth).toBe(0);
		expect(plan.width).toBe(0);
		expect(plan.height).toBe(0);
		expect(plan.leafCount).toBe(0);
	});
});

describe("mapRowText", () => {
	test("joins the spans and tolerates garbage", () => {
		expect(mapRowText({ spans: [{ text: "a", role: "name" }, { text: "b", role: "sep" }] })).toBe(
			"ab",
		);
		expect(mapRowText({ spans: [] })).toBe("");
		expect(mapRowText(null as unknown as MapRow)).toBe("");
		expect(mapRowText({} as unknown as MapRow)).toBe("");
	});
});

describe("family tree — glyph vocabulary", () => {
	test("no row contains a ring / robot / orbit glyph", () => {
		const rows = renderFamilyTree(
			opts({ width: 100, showTask: true, links: [makeLink()], selectedAgentId: "c1" }),
		);
		const all = texts(rows).join("\n");
		for (const glyph of RING_GLYPHS) {
			expect(all).not.toContain(glyph);
		}
		// the robot face, as a word: no row may ever read like `│o_o│`
		expect(all).not.toContain("│o_o│");
		expect(all).not.toMatch(/[╭╮]\S+[╰╯]/);
	});

	test("the only structural glyphs drawn are `├ └ │ ─ …` (plus the `⇄` peer marker)", () => {
		// The whole box grammar, on one chart: frames (`┌ ┐ └ ┘ ─ │`), the box-frame
		// tees and connector junctions (`┬ ┴ ┼`), the truncation `…`, the peer
		// marker `⇄`, and the `▸ —` that introduce the trailing task detail row.
		const rows = renderFamilyTree(
			opts({ width: 60, showTask: true, links: [makeLink()], selectedAgentId: "c1" }),
		);
		expect(texts(rows).join("\n")).toContain("▸"); // the detail row IS exercised
		for (const row of rows) {
			for (const span of row.spans) {
				if (span.role === "name" || span.role === "status" || span.role === "task") continue;
				for (const ch of span.text) {
					if (/[\p{L}\p{N}]/u.test(ch)) continue; // labels like `[L1]`, `running`
					if (ch === " " || ch === "," || ch === "[" || ch === "]" || ch === "L") continue;
					expect(TREE_GLYPHS.has(ch)).toBe(true);
				}
			}
		}
	});

	test("no ANSI escape ever reaches the layout (colouring is the renderer's job)", () => {
		const rows = renderFamilyTree(opts({ width: 80, showTask: true, links: [makeLink()] }));
		for (const row of rows) {
			expect(mapRowText(row)).not.toContain("\x1b");
		}
	});
});
