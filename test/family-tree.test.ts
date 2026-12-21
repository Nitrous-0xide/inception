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
import { statusGlyph } from "../src/tree";
import type { AgentDef } from "../src/types";

// ---------------------------------------------------------------------------
// What this file guards
// ---------------------------------------------------------------------------
// The AGENT MAP is a plain-CLI, TOP-DOWN FAMILY TREE drawn as a BOXED GENEALOGY
// CHART. This file is the glyph-level / structural guard for it, kept separate
// from test/mapview.test.ts (which pins the layout rules) so the "the graphics
// are gone for good" contract has ONE obvious home.
//
// The contract:
//   1. The map is drawn with BOX-DRAWING glyphs only — no canvas, no robot
//      faces, no ring, no orbit dots, no travelling dot on a wire.
//   2. Layout is a pure function of its inputs (same opts -> same rows, byte
//      for byte; no clock, no randomness, no module-level state).
//   3. Every row fits the pane it was given.
//   4. No visible agent is ever lost, and no agent is drawn twice.
//   5. A link is shown as a steady `⇄ <peer>` marker inside its SENDER's box —
//      one marker per sending row, and it never flickers with the tick.
//
// The CHART GRAMMAR (see test/mapview.test.ts for the full layout rules):
//   * one BAND per generation, boxes side by side on a shared content row;
//   * a band is THREE rows (top frame, content, bottom frame) and bands are
//     separated by ONE connector row, so `B` bands are `4*B - 1` rows tall;
//   * the chart is never wrapped: it is SHIFTED horizontally onto the selected
//     box and WINDOWED vertically onto the selected band;
//   * a band's content row names ONE agent (`agentId` = the band's selected
//     box, else its leftmost box), so a box is found by its `name` span.

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let nextCreated = 5000;

function makeAgent(overrides: Partial<AgentDef> & { id: string; name: string; layer: number }): AgentDef {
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
 * A three-generation family of LIVE work (idle agents are hidden by default):
 *
 *   TO
 *   ├─ Alice      (running, has a task)
 *   │  └─ Gina    (queued)
 *   └─ Bob        (running)
 *      └─ Zed     (error)
 */
function family(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1, task: "Orchestrate the session" }),
		makeAgent({
			id: "c1",
			name: "Alice",
			layer: 1,
			parentId: "r",
			status: "running",
			createdAt: 10,
			task: "investigate the gateway logs",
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
		agents: family(),
		...overrides,
	};
}

/**
 * Every glyph the map is ALLOWED to draw besides ASCII: the box chart's own
 * grammar (`┌ ┐ └ ┘` box corners, `─ │` frame and connector runs, `┬ ┴ ┼` box
 * frame tees and connector junctions), the `⇄` peer marker, the `…` truncation
 * mark and the `▸ —` that introduce the trailing task detail row.
 *
 * The old `├ └` indent grammar is gone: the chart is a box grid, not an
 * indented row list.
 */
const ALLOWED_GLYPHS = [
	"┌", "┐", "└", "┘",
	"─", "│",
	"┬", "┴", "┼",
	"⇄", "…", "▸", "—",
];

/** Status glyphs come from src/tree.ts, so ask it rather than hard-coding them. */
const STATUS_GLYPHS = [
	statusGlyph("running", 0),
	statusGlyph("running", 1),
	statusGlyph("running", 2),
	statusGlyph("running", 3),
	statusGlyph("running"),
	statusGlyph("idle"),
	statusGlyph("queued"),
	statusGlyph("error"),
	statusGlyph("cancelled"),
];

/** Glyphs that belonged to the DELETED canvas / wire renderers. */
const BANNED_GLYPHS = ["o_o", "╭", "╮", "╰", "╯", "●", "═", "·", "◆", "║", "◎", "▣"];

type TreePlan = ReturnType<typeof planFamilyTree>;

/** The ids the plan actually draws, in band order (band 0 left→right, then 1…). */
function planIds(plan: TreePlan): string[] {
	return plan.nodes.map((n) => n.agent.id);
}

/** Every agent NAME whose BOX is on the chart (one `name` span per drawn box). */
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

/** The chart row carrying `name`'s box (a band's ONE content row is shared). */
function boxRow(rows: MapRow[], name: string): MapRow {
	const row = rows
		.filter((r) => (r.spans ?? []).some((s) => s.role === "name" && s.text === name))
		.find((r) => !mapRowText(r).startsWith("▸"));
	if (!row) throw new Error(`no map row carries the box for ${name}`);
	return row;
}

/** The connector rows: one between every pair of generations. */
function connectorRows(rows: MapRow[]): MapRow[] {
	return rows.filter((r) => (r.spans ?? []).some((s) => s.role === "connector"));
}

// ---------------------------------------------------------------------------
// 1. The graphics are gone for good
// ---------------------------------------------------------------------------

describe("family tree: no graphical canvas", () => {
	test("no row of the tree contains a banned canvas glyph", () => {
		for (const width of [40, 80, 120, 200]) {
			for (const showTask of [false, true]) {
				const rows = renderFamilyTree(opts({ width, height: 40, showTask, links: [makeLink()] }));
				const text = rows.map(mapRowText).join("\n");
				for (const glyph of BANNED_GLYPHS) {
					expect(text).not.toContain(glyph);
				}
			}
		}
	});

	test("only connector, arrow and status glyphs are drawn — nothing from a canvas", () => {
		const rows = renderFamilyTree(opts({ width: 120, height: 40, showTask: true, links: [makeLink()] }));
		const text = rows.map(mapRowText).join("\n");
		const allowed = [...ALLOWED_GLYPHS, ...STATUS_GLYPHS];
		// Every non-ASCII, non-emoji-ish glyph in the tree must be on the allowlist.
		const exotic = [...text].filter((ch) => ch.codePointAt(0)! > 0x2000 && !allowed.includes(ch));
		expect(exotic).toEqual([]);
		// …and the allowlist is not vacuous: the chart really does draw box glyphs.
		for (const glyph of ["┌", "┐", "└", "┘", "─", "│"]) {
			expect(text).toContain(glyph);
		}
	});

	test("no wire is drawn under a sender: the link is a `⇄ peer` marker instead", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink()] }));
		const text = rows.map(mapRowText).join("\n");
		expect(text).not.toContain("═");
		expect(text).not.toContain("●");
		expect(text).toContain("⇄ Alice");
	});

	test("no ring, no orbit dot, no robot face anywhere in the tree", () => {
		const rows = renderFamilyTree(opts({ width: 80, height: 24 }));
		const text = rows.map(mapRowText).join("\n");
		for (const glyph of ["╭", "╮", "╰", "╯", "o_o", "·"]) {
			expect(text).not.toContain(glyph);
		}
	});
});

// ---------------------------------------------------------------------------
// 2. Determinism — the map is a pure function of its inputs
// ---------------------------------------------------------------------------

describe("family tree: determinism", () => {
	test("the same opts render byte-identical rows twice", () => {
		const o = opts({ width: 100, height: 20, showTask: true, links: [makeLink()] });
		const a = renderFamilyTree(o).map(mapRowText);
		const b = renderFamilyTree(o).map(mapRowText);
		expect(b).toEqual(a);
	});

	test("the tick only moves the running spinner, never the structure", () => {
		// `running` boxes animate; every other byte of every row must be identical.
		// The fixture's running agents are TO (band 0), Alice and Bob (band 1); the
		// queued Gina and the errored Zed must not move at all.
		const base = renderFamilyTree(opts({ tick: 0 })).map(mapRowText);
		for (const tick of [1, 2, 3, 7]) {
			const later = renderFamilyTree(opts({ tick })).map(mapRowText);
			expect(later.length).toBe(base.length);
			// band 2 holds only non-running agents: its content row is byte-stable
			const band2 = boxRow(renderFamilyTree(opts({ tick })), "Gina");
			expect(later[base.indexOf(mapRowText(band2))]).toBe(
				base[base.indexOf(mapRowText(band2))],
			);
			// and every row differs ONLY by a spinner glyph
			later.forEach((line, i) => {
				expect(line.replace(/[◐◓◑◒]/g, "◐")).toBe(base[i]!.replace(/[◐◓◑◒]/g, "◐"));
			});
		}
	});

	test("the tick never changes the connector rows or the box geometry", () => {
		// There is no `prefix` span any more — the connectors are their own ROWS —
		// so compare those rows outright, plus every row's width.
		const at = (tick: number): { conn: string[]; widths: number[] } => {
			const rows = renderFamilyTree(opts({ tick }));
			return {
				conn: connectorRows(rows).map(mapRowText),
				widths: rows.map((r) => plainWidth(mapRowText(r))),
			};
		};
		const a = at(0);
		expect(a.conn.length).toBe(2); // 3 bands -> 2 connector rows
		for (const tick of [1, 2, 3, 7]) {
			expect(at(tick)).toEqual(a);
		}
	});

	test("the map does not mutate the agent or link arrays it is given", () => {
		const agents = family();
		const links = [makeLink()];
		const snapshot = JSON.stringify({ agents, links });
		renderFamilyTree(opts({ agents, links }));
		expect(JSON.stringify({ agents, links })).toBe(snapshot);
	});

	test("planFamilyTree is stable across repeated calls", () => {
		const o = opts();
		// `planFamilyTree` returns the WHOLE chart (a `TreePlan` object), not a bare
		// row list: root id, box geometry and every node's band/column. Layout is a
		// pure function of its inputs, so two calls must be byte-identical.
		const digest = (p: TreePlan): string =>
			JSON.stringify({
				rootId: p.rootId,
				boxWidth: p.boxWidth,
				width: p.width,
				height: p.height,
				leafCount: p.leafCount,
				nodes: p.nodes.map((n) => [n.id, n.depth, n.x, n.centre]),
			});
		const a = digest(planFamilyTree(o));
		const b = digest(planFamilyTree(o));
		expect(b).toBe(a);
	});
});

// ---------------------------------------------------------------------------
// 3. Structure — a top-down chart, one band per generation
// ---------------------------------------------------------------------------

describe("family tree: structure", () => {
	test("the root sits at the top of the chart, alone on band 0, and carries its layer chip", () => {
		// The chart opens with TO's TOP FRAME row, then TO's content row: the frame
		// rows never claim an agent, the content row does.
		const o = opts();
		const rows = renderFamilyTree(o);
		const plan = planFamilyTree(o);
		expect(rows.length).toBe(4 * plan.height - 1); // 3 bands -> 11 rows
		expect(rows[0]!.agentId).toBeUndefined();
		expect(rows[1]!.agentId).toBe("r");
		const root = mapRowText(rows[1]!);
		expect(root).toContain("[L0] TO");
		// band 0 holds ONE box, so no sibling corner glyph sits on TO's own row
		expect(root).not.toContain("├─");
		expect(root).not.toContain("└─");
		// the old indented-row grammar is gone: no row has a `prefix` span
		expect(rows.every((r) => (r.spans ?? []).every((s) => s.role !== "prefix"))).toBe(true);
		// TO is the plan's root and the first node, on band 0
		expect(plan.root?.id).toBe("r");
		expect(plan.nodes[0]!.id).toBe("r");
		expect(plan.nodes[0]!.depth).toBe(0);
	});

	test("children are drawn under their parent, one BAND per generation", () => {
		const o = opts();
		const rows = renderFamilyTree(o);
		const plan = planFamilyTree(o);
		// band 0: TO | band 1: Alice, Bob | band 2: Gina, Zed
		expect(planIds(plan)).toEqual(["r", "c1", "c2", "g1", "g2"]);
		expect(plan.nodes.map((n) => n.depth)).toEqual([0, 1, 1, 2, 2]);
		const kidsOf = (id: string): string[] =>
			plan.nodes.find((n) => n.id === id)!.children.map((c) => c.id);
		expect(kidsOf("r")).toEqual(["c1", "c2"]);
		expect(kidsOf("c1")).toEqual(["g1"]);
		expect(kidsOf("c2")).toEqual(["g2"]);
		// siblings SHARE one content row, and the generations are on separate rows
		expect(boxRow(rows, "Alice")).toBe(boxRow(rows, "Bob"));
		expect(boxRow(rows, "Gina")).toBe(boxRow(rows, "Zed"));
		expect(boxRow(rows, "Alice")).not.toBe(boxRow(rows, "Gina"));
		expect(connectorRows(rows).length).toBe(plan.height - 1);
	});

	test("a grandchild is entered from ITS OWN parent's centre, not the root's", () => {
		// The band 1 -> band 2 connector is a bare `│` under each of Alice and Bob
		// (each has exactly ONE child, so the drop collapses to a single vertical),
		// and each child's box sits on that same column. The root's centre is NOT
		// involved: that is the "the hierarchy is real, not a re-parenting" proof.
		const o = opts();
		const rows = renderFamilyTree(o);
		const plan = planFamilyTree(o);
		const line = [...mapRowText(connectorRows(rows)[1]!)];
		for (const parent of plan.nodes.filter((n) => n.depth === 1)) {
			expect(line[parent.centre]).toBe("│");
		}
		for (const child of plan.nodes.filter((n) => n.depth === 2)) {
			expect(line[child.centre]).toBe("│");
		}
		// exactly two verticals on the row — no horizontal run, no stray junction
		expect(line.filter((ch) => ch !== " ").length).toBe(2);
		expect(line[plan.root!.centre]).not.toBe("│");
	});

	test("every visible agent appears exactly once", () => {
		const rows = renderFamilyTree(opts({ height: 40 })).map(mapRowText);
		for (const name of ["TO", "Alice", "Gina", "Bob", "Zed"]) {
			const hits = rows.filter((line) => line.includes(`] ${name}`)).length;
			expect(hits).toBe(1);
		}
		// …and the plan holds exactly one node per agent, so nothing is duplicated
		const ids = planIds(planFamilyTree(opts({ height: 40 })));
		expect(new Set(ids).size).toBe(5);
	});

	test("an empty family renders no rows at all", () => {
		expect(renderFamilyTree(opts({ agents: [] }))).toEqual([]);
	});

	test("a zero-size pane renders no rows instead of throwing", () => {
		expect(renderFamilyTree(opts({ width: 0 }))).toEqual([]);
		expect(renderFamilyTree(opts({ height: 0 }))).toEqual([]);
	});

	test("a cycle of parents cannot spin or duplicate a row", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "x", name: "X", layer: 1, parentId: "y", status: "running" }),
			makeAgent({ id: "y", name: "Y", layer: 1, parentId: "x", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents, links: [] })).map(mapRowText);
		expect(rows.filter((l) => l.includes("] X")).length).toBe(1);
		expect(rows.filter((l) => l.includes("] Y")).length).toBe(1);
		// one box per agent on the chart, too
		const names = drawnNames(renderFamilyTree(opts({ agents, links: [] })));
		expect(names.length).toBe(3);
		expect(new Set(names).size).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// 4. Fitting the pane
// ---------------------------------------------------------------------------

describe("family tree: fits its pane", () => {
	test("no row is wider than the pane at any width", () => {
		for (const width of [24, 40, 60, 80, 120, 200]) {
			for (const showTask of [false, true]) {
				const rows = renderFamilyTree(opts({ width, height: 40, showTask, links: [makeLink()] }));
				for (const row of rows) {
					expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(width);
				}
			}
		}
	});

	test("the row count never exceeds the height", () => {
		for (const height of [1, 2, 3, 5, 10, 40]) {
			const rows = renderFamilyTree(opts({ width: 120, height }));
			expect(rows.length).toBeLessThanOrEqual(Math.max(1, height));
		}
	});

	test("an overflow pane reports the cut with a `… N more agents` hint row", () => {
		const rows = renderFamilyTree(opts({ width: 120, height: 3 })).map(mapRowText);
		expect(rows.join("\n")).toContain("…");
		expect(rows.join("\n")).toMatch(/more agents?/);
	});

	test("the selected row survives the overflow window", () => {
		// A 3-row pane keeps the selected agent's BAND and hints away the rest:
		// band 2 is the selected band, so its content row — the one carrying Zed —
		// is the row the window shows, and it is the only selected row.
		const rows = renderFamilyTree(opts({ width: 120, height: 3, selectedAgentId: "g2" }));
		const selected = rows.filter((r) => r.selected === true).map(mapRowText);
		expect(selected.length).toBe(1);
		expect(selected[0]).toContain("] Zed");
		// …and the rows that were cut are counted in AGENTS: band 0 has 1 agent and
		// band 1 has 2, so 3 of the 5 agents are missing.
		const all = rows.map(mapRowText).join("\n");
		expect(all).toContain("… 3 more agents");
	});
});

// ---------------------------------------------------------------------------
// 5. Links — one steady `⇄ <peer>` marker per sending row
// ---------------------------------------------------------------------------

describe("family tree: links", () => {
	test("a link draws exactly one `⇄` marker, on its sender's row", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink({ lastFrom: "a" })] }));
		expect(mapLinkCount(rows)).toBe(1);
		const text = rows.map(mapRowText).join("\n");
		expect(text).toContain("⇄ Alice");
	});

	test("the marker sits on the sender: `lastFrom: b` moves it to the other row", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink({ lastFrom: "b" })] }));
		const text = rows.map(mapRowText).join("\n");
		expect(text).toContain("⇄ TO");
		// …and the box that carries it is Alice's, not TO's
		expect(mapRowText(boxRow(rows, "Alice"))).toContain("⇄ TO");
		expect(mapRowText(boxRow(rows, "TO"))).not.toContain("⇄");
	});

	test("the marker never flickers with the tick", () => {
		// Compare the `peer` SPAN, not the whole row: the row also carries the
		// running spinner, which is the one thing the tick is allowed to move.
		const at = (tick: number): string[] =>
			renderFamilyTree(opts({ tick, links: [makeLink()] })).flatMap((row) =>
				row.spans.filter((s) => s.role === "peer").map((s) => s.text),
			);
		expect(at(0)).toEqual([" ⇄ Alice"]);
		expect(at(1)).toEqual(at(0));
		expect(at(5)).toEqual(at(0));
	});

	test("two links from the same sender list both peers on ONE marker", () => {
		// The marker is per ROW, not per link: one `⇄`, and the plan carries BOTH
		// peers in link order. The box is only so wide, so the drawn marker is
		// truncated with `…` — the peer LIST is what loses, never the name/status.
		const links = [makeLink(), makeLink({ key: "r|c2", bId: "c2", bName: "Bob", bLayer: 1 })];
		const o = opts({ links });
		const rows = renderFamilyTree(o);
		expect(mapLinkCount(rows)).toBe(1);
		// the plan knows both peers, deduped, in link order
		expect(planFamilyTree(o).nodes.find((n) => n.id === "r")!.peers).toEqual(["Alice", "Bob"]);
		// the box draws one `⇄` marker that starts with the first peer
		const peer = boxRow(rows, "TO")
			.spans.filter((s) => s.role === "peer")
			.map((s) => s.text)
			.join("");
		expect(peer).toContain("⇄ Alice");
		expect(peer).toContain("…");
		expect(peer).not.toContain("Alice, Bob"); // the box is too narrow for both
		// the truncation budget is spent on the PEER LIST: the layer chip, the name
		// and the status GLYPH all survive, and it is the status WORD that goes.
		const toRow = mapRowText(boxRow(rows, "TO"));
		expect(toRow).toContain("[L0] TO");
		expect(toRow).toContain("◐");
		expect(toRow).not.toContain("running");
		expect(plainWidth(toRow)).toBeLessThanOrEqual(120);
	});

	test("links from two different senders draw two markers", () => {
		const links = [
			makeLink({ key: "r|c1", lastFrom: "a" }),
			makeLink({ key: "c1|r", aId: "c1", bId: "r", aName: "Alice", bName: "TO", aLayer: 1, bLayer: 0, lastFrom: "a" }),
		];
		const rows = renderFamilyTree(opts({ links }));
		expect(mapLinkCount(rows)).toBe(2);
		// one on band 0 (TO) and one on band 1 (Alice's box, which shares the row
		// with Bob) — two different rows
		expect(mapRowText(boxRow(rows, "TO"))).toContain("⇄ Alice");
		expect(mapRowText(boxRow(rows, "Alice"))).toContain("⇄ TO");
		expect(boxRow(rows, "TO")).not.toBe(boxRow(rows, "Alice"));
	});

	test("a peer is listed once even when the link repeats", () => {
		const links = [makeLink(), makeLink({ key: "r|c1#2" })];
		const o = opts({ links });
		const rows = renderFamilyTree(o);
		const line = rows.map(mapRowText).find((l) => l.includes("⇄")) ?? "";
		expect(line).toContain("⇄ Alice");
		expect(line).not.toContain("Alice, Alice");
		// the dedup happens in the plan, before anything is drawn
		expect(planFamilyTree(o).nodes.find((n) => n.id === "r")!.peers).toEqual(["Alice"]);
		expect(mapLinkCount(rows)).toBe(1);
	});

	test("no links means no `⇄` anywhere", () => {
		const rows = renderFamilyTree(opts({ links: [] }));
		expect(mapLinkCount(rows)).toBe(0);
		expect(rows.map(mapRowText).join("\n")).not.toContain("⇄");
	});

	test("a link touching a HIDDEN (idle) agent is dropped, not drawn", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
		];
		const links = [makeLink({ aId: "r", bId: "i", aName: "TO", bName: "Idle" })];
		const rows = renderFamilyTree(opts({ agents, links }));
		expect(mapLinkCount(rows)).toBe(0);
		expect(rows.map(mapRowText).join("\n")).not.toContain("⇄");
		expect(rows.map(mapRowText).join("\n")).not.toContain("Idle");
	});
});

// ---------------------------------------------------------------------------
// 6. Task snippets
// ---------------------------------------------------------------------------

describe("family tree: task snippets", () => {
	test("the task is hidden unless showTask is set", () => {
		const off = renderFamilyTree(opts({ showTask: false })).map(mapRowText).join("\n");
		expect(off).not.toContain("— Orchestrate");
		// …and no detail row is emitted at all: 3 bands = 11 chart rows
		expect(renderFamilyTree(opts({ showTask: false })).length).toBe(11);
	});

	test("with showTask the snippet is printed after an em dash", () => {
		// The snippet is a TRAILING DETAIL ROW for the selected agent, appended
		// after the chart: `▸ [L0] TO ◐ running — Orchestrate the session`.
		const rows = renderFamilyTree(opts({ width: 120, showTask: true }));
		const on = rows.map(mapRowText).join("\n");
		expect(on).toContain("— Orchestrate the session");
		const detail = rows[rows.length - 1]!;
		expect(mapRowText(detail).startsWith("▸")).toBe(true);
		expect(mapRowText(detail)).toContain("[L0] TO");
		expect(mapRowText(detail)).toContain("— Orchestrate the session");
		// it costs ONE extra row and is the only row that carries the task
		expect(rows.length).toBe(12);
		expect(rows.filter((r) => mapRowText(r).includes("— Orchestrate")).length).toBe(1);
		// the chart rows themselves are untouched
		expect(textsWithoutDetail(rows)).toEqual(textsWithoutDetail(renderFamilyTree(opts({ width: 120 }))));
	});

	test("a multi-line task is flattened onto one line", () => {
		const agents = family().map((a) => (a.id === "r" ? { ...a, task: "line one\nline two\tline three" } : a));
		const rows = renderFamilyTree(opts({ agents, showTask: true, links: [] }));
		expect(rows.length).toBe(12); // 11 chart rows + the detail row
		for (const row of rows) {
			expect(mapRowText(row)).not.toContain("\n");
			expect(mapRowText(row)).not.toContain("\t");
		}
		// the whole task is on the ONE detail row, in order
		const detail = mapRowText(rows[rows.length - 1]!);
		expect(detail).toContain("line one line two line three");
	});
});

/** Every chart row's text except the trailing `▸ …` task detail row. */
function textsWithoutDetail(rows: MapRow[]): string[] {
	return rows.map(mapRowText).filter((t) => !t.startsWith("▸"));
}
