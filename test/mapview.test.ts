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
// The AGENT MAP is a plain-CLI, TOP-DOWN FAMILY TREE. `src/mapview.ts` lays it
// out as role-tagged `MapSpan`s; `src/render.ts` colours and pads them.
//
// The old suite tested two renderers that were DELETED on purpose:
//   - `renderAgentMap` (the row list with `══●══⇄══` wire connectors), and
//   - `renderRoundMap` (the radial canvas: robot faces `╭───╮│o_o│╰───╯`,
//     orbit dots, dotted link paths, a closed ring).
// Those describes are gone wholesale rather than ported: the data structures
// they asserted on do not exist any more. What survives below are the
// invariants that still hold for the family tree.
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

function rowFor(rows: MapRow[], agentId: string): MapRow {
	const row = rows.find((r) => r.agentId === agentId);
	if (!row) throw new Error(`no map row for agent ${agentId}`);
	return row;
}

/** The tree connector that leads to a row, e.g. `├─ ` / `│  └─ ` / `` (root). */
function prefixOf(row: MapRow): string {
	return (row.spans ?? [])
		.filter((s) => s.role === "prefix")
		.map((s) => s.text)
		.join("");
}

/**
 * Glyphs the graphical map used to draw and that must never appear again: the
 * link dot `●`, the solid block, the robot-face corners `╭╮╰╯`, the ring/star
 * spokes `╱╲┼┬┴`, the double-beam `═`, and the orbit dots `○◉◦∘•`.
 * (`─ │ ├ └` are shared with the tree's own connectors, so they are NOT here —
 * the robot face is asserted as the literal `│o_o│` below instead.)
 */
const RING_GLYPHS = [..."●█╭╮╰╯╱╲┼┬┴═○◉◦∘•"];
/** Glyphs the family tree is allowed to draw beyond its text labels. */
const TREE_GLYPHS = new Set([..."├└│─…⇄"]);

// ---------------------------------------------------------------------------
// Shape of the tree
// ---------------------------------------------------------------------------

describe("family tree — shape", () => {
	test("TO is the first row and is NOT prefixed", () => {
		const rows = renderFamilyTree(opts());
		expect(rows.length).toBe(5);
		expect(rowFor(rows, "r").spans.some((s) => s.role === "prefix")).toBe(false);
		expect(rows[0]!.agentId).toBe("r");
		expect(texts(rows)[0]).toContain("[L0] TO");
	});

	test("children hang off their parent, depth-first, in agent order", () => {
		const rows = renderFamilyTree(opts());
		expect(rows.map((r) => r.agentId)).toEqual(["r", "c1", "g1", "c2", "g2"]);
	});

	test("connectors are `├─ ` for a mid sibling and `└─ ` for the last", () => {
		const rows = renderFamilyTree(opts());
		expect(prefixOf(rowFor(rows, "c1"))).toBe("├─ ");
		expect(prefixOf(rowFor(rows, "c2"))).toBe("└─ ");
	});

	test("a grandchild under a mid sibling keeps the `│  ` rail alive", () => {
		const rows = renderFamilyTree(opts());
		expect(prefixOf(rowFor(rows, "g1"))).toBe("│  └─ ");
		// Bob was the LAST child of TO, so his subtree has bare space, not a rail.
		expect(prefixOf(rowFor(rows, "g2"))).toBe("   └─ ");
	});

	test("a mid child that has siblings below it keeps its own branch mid, not last", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "b", name: "B", layer: 1, parentId: "r", status: "running" }),
			makeAgent({ id: "c", name: "C", layer: 1, parentId: "r", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.map(prefixOf)).toEqual(["", "├─ ", "├─ ", "└─ "]);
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
		const rows = renderFamilyTree(opts({ agents }));
		expect(prefixOf(rowFor(rows, "b"))).toBe("   └─ ");
		expect(prefixOf(rowFor(rows, "c"))).toBe("      ├─ ");
		expect(prefixOf(rowFor(rows, "d"))).toBe("      └─ ");
		// `e` hangs off `d`, which was the LAST child of `b` -> all blank rails.
		expect(prefixOf(rowFor(rows, "e"))).toBe("         └─ ");
	});

	test("exact plain text of a three-generation family", () => {
		const rows = renderFamilyTree(opts({ width: 80 }));
		expect(texts(rows)).toEqual([
			"  [L0] TO  ◐ running",
			"  ├─ [L1] Alice  ◐ running",
			"  │  └─ [L2] Gina  ◌ queued",
			"  └─ [L1] Bob  ◐ running",
			"     └─ [L2] Zed  ✕ error",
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
		expect(rows[0]!.agentId).toBe("r");
		expect(rows.length).toBe(5);
	});

	test("an unknown rootAgentId also falls back rather than blanking the map", () => {
		const rows = renderFamilyTree(opts({ rootAgentId: "nope", selectedAgentId: "" }));
		expect(rows[0]!.agentId).toBe("r");
	});

	test("a single-agent session renders exactly one row", () => {
		const agents = [makeAgent({ id: "r", name: "TO", layer: 0, status: "running" })];
		const rows = renderFamilyTree(opts({ agents }));
		expect(texts(rows)).toEqual(["  [L0] TO  ◐ running"]);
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
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.length).toBe(6);
		expect(rowFor(rows, "o1").agentId).toBe("o1");
		// orphan comes last among TO's children, so it is the `└─ ` one
		expect(prefixOf(rowFor(rows, "o1"))).toBe("└─ ");
		expect(prefixOf(rowFor(rows, "c2"))).toBe("├─ ");
	});

	test("an agent with a null parentId (but not the root) hangs off the root", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "stray", name: "Stray", layer: 1, parentId: null, status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "stray"]);
		expect(prefixOf(rowFor(rows, "stray"))).toBe("└─ ");
	});

	test("a self-parent does not loop and still gets one row", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "s", name: "Self", layer: 1, parentId: "s", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "s"]);
	});

	test("a 2-cycle that never reaches the root draws each agent exactly once", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "x", name: "X", layer: 1, parentId: "y", status: "running" }),
			makeAgent({ id: "y", name: "Y", layer: 1, parentId: "x", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "x", "y"]);
		expect(new Set(rows.map((r) => r.agentId)).size).toBe(3);
	});

	test("a 3-cycle with a tail draws every agent once and terminates", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "c", status: "running" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a", status: "running" }),
			makeAgent({ id: "c", name: "C", layer: 3, parentId: "b", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.map((r) => r.agentId).sort()).toEqual(["a", "b", "c", "r"]);
		expect(rows.length).toBe(4);
	});

	test("every agent is drawn exactly once, whatever the parent graph looks like", () => {
		const agents = makeAgents();
		const rows = renderFamilyTree(opts({ agents }));
		const ids = rows.map((r) => r.agentId);
		expect(new Set(ids).size).toBe(agents.length);
	});

	test("an orphan with children keeps its own subtree (children are not duplicated as siblings)", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "o", name: "Orphan", layer: 1, parentId: "ghost", status: "running" }),
			makeAgent({ id: "oc", name: "OrphanKid", layer: 2, parentId: "o", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "o", "oc"]);
		expect(prefixOf(rowFor(rows, "oc"))).toBe("   └─ ");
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
		expect(renderFamilyTree(opts({ agents, selectedAgentId: "r" })).map((r) => r.agentId)).toEqual([
			"r",
			"n",
		]);
	});

	test("cancelled agents are hidden, even when selected", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "x", name: "Gone", layer: 1, parentId: "r", status: "cancelled" }),
		];
		expect(
			renderFamilyTree(opts({ agents, selectedAgentId: "x" })).map((r) => r.agentId),
		).toEqual(["r"]);
	});

	test("the selected agent stays on the map while idle", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "i", name: "Idle", layer: 1, parentId: "r", status: "idle" }),
		];
		expect(renderFamilyTree(opts({ agents, selectedAgentId: "i" })).map((r) => r.agentId)).toEqual([
			"r",
			"i",
		]);
	});

	test("TO is always visible, whatever its status", () => {
		for (const status of ["idle", "cancelled", "error", "queued"] as AgentStatus[]) {
			const agents = [makeAgent({ id: "r", name: "TO", layer: 0, status })];
			const rows = renderFamilyTree(opts({ agents, selectedAgentId: "" }));
			expect(rows.length).toBe(1);
			expect(rows[0]!.agentId).toBe("r");
		}
	});

	test("a hidden parent's child is re-attached under the root, not dropped", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "p", name: "Parent", layer: 1, parentId: "r", status: "idle" }),
			makeAgent({ id: "k", name: "Kid", layer: 2, parentId: "p", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r" }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "k"]);
	});

	test("queued and error agents are live work and stay visible", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "q", name: "Q", layer: 1, parentId: "r", status: "queued" }),
			makeAgent({ id: "e", name: "E", layer: 1, parentId: "r", status: "error" }),
		];
		expect(renderFamilyTree(opts({ agents })).map((r) => r.agentId)).toEqual(["r", "q", "e"]);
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
		const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r", includeAll: true }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "c1", "g1", "g2", "c2", "g3", "g4"]);
		const all = texts(rows).join("\n");
		expect(all).toContain("Gina");
		expect(all).toContain("Carol");
		// …and the default map still hides exactly those two (the compact view)
		const live = renderFamilyTree(opts({ agents, selectedAgentId: "r" })).map((r) => r.agentId);
		expect(live).not.toContain("g1");
		expect(live).not.toContain("g3");
	});

	test("includeAll:true keeps the hierarchy intact: children stay under their idle/cancelled parent", () => {
		const plan = planFamilyTree(opts({ agents: mixedFamily(), includeAll: true }));
		expect(plan.map((p) => p.agent.id)).toEqual(["r", "c1", "g1", "g2", "c2", "g3", "g4"]);
		expect(plan.map((p) => p.prefix)).toEqual([
			"",
			"├─ ",
			"│  └─ ",
			"│     └─ ",
			"└─ ",
			"   └─ ",
			"      └─ ",
		]);
	});

	test("the default map DOES promote those grandchildren to the root — the contrast", () => {
		// Same fixture, includeAll off: Gina and Carol are hidden, so their kids
		// hang off TO. That promotion is the old behaviour and must not change.
		const plan = planFamilyTree(opts({ agents: mixedFamily(), selectedAgentId: "r" }));
		expect(plan.map((p) => p.agent.id)).toEqual(["r", "c1", "c2", "g2", "g4"]);
		expect(plan.map((p) => p.prefix)).toEqual(["", "├─ ", "├─ ", "├─ ", "└─ "]);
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
		const rows = renderFamilyTree(
			opts({ agents, rootAgentId: "l0", selectedAgentId: "l0", includeAll: true, width: 160 }),
		);
		expect(rows.map((r) => r.agentId)).toEqual(["l0", "l1", "l2", "l3", "l4", "l5"]);
		// a pure chain: every node is its parent's LAST child, so no `│  ` rail
		// survives — each level just indents by one `   ` block.
		expect(rows.map((r) => prefixOf(r))).toEqual([
			"",
			"└─ ",
			"   └─ ",
			"      └─ ",
			"         └─ ",
			"            └─ ",
		]);
	});

	test("includeAll:true never draws an agent twice, even with a cycle", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running" }),
			makeAgent({ id: "a", name: "A", layer: 1, parentId: "r", status: "idle" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a", status: "cancelled" }),
		];
		// close the cycle: a's parent is its own child
		agents[1] = { ...agents[1]!, parentId: "b" };
		const rows = renderFamilyTree(opts({ agents, includeAll: true }));
		const ids = rows.map((r) => r.agentId);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.length).toBe(3);
	});

	test("includeAll:true respects the row budget and reports the true remainder", () => {
		// 40 agents (root + 39 idle/cancelled children) in a 10-row pane: the
		// overflow row must count every agent that did not get a row, so
		// drawn + more === 40.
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
		const rows = renderFamilyTree(opts({ agents, selectedAgentId: "r", includeAll: true, height: 10 }));
		expect(rows.length).toBe(10);
		const moreText = mapRowText(rows[rows.length - 1]!);
		expect(moreText).toContain("… 31 more agents");
		const drawn = rows.filter((r) => r.agentId !== undefined).length;
		expect(drawn).toBe(9);
		expect(drawn + 31).toBe(40);
		// every row still fits the width
		for (const row of rows) expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(120);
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
		expect(mapRowText(rowFor(rows, "c1"))).not.toContain("⇄");
	});

	test("a link sent from the other side marks the other row", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink({ lastFrom: "b" })] }));
		expect(mapRowText(rowFor(rows, "c1"))).toContain("⇄ TO");
		expect(mapRowText(rowFor(rows, "r"))).not.toContain("⇄");
	});

	test("a talking row is flagged `talking`, and a non-talking one is not", () => {
		const rows = renderFamilyTree(opts({ links: [makeLink()] }));
		expect(rowFor(rows, "r").talking).toBe(true);
		expect(rowFor(rows, "c2").talking).toBe(false);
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
		const rows = renderFamilyTree(opts({ links }));
		const line = mapRowText(rowFor(rows, "r"));
		expect(line).toContain("⇄ Alice, Bob");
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
		const rows = renderFamilyTree(opts({ width: 20, selectedAgentId: "" }));
		const to = mapRowText(rowFor(rows, "r"));
		expect(plainWidth(to)).toBeLessThanOrEqual(20);
		expect(to).toContain("[L0] TO");
	});

	test("a connector prefix too deep for the pane is elided from the LEFT", () => {
		const chain = [makeAgent({ id: "r", name: "TO", layer: 0, status: "running" })];
		let parent = "r";
		for (let i = 1; i <= 6; i++) {
			const id = `n${i}`;
			chain.push(makeAgent({ id, name: `N${i}`, layer: i, parentId: parent, status: "running" }));
			parent = id;
		}
		const rows = renderFamilyTree(opts({ agents: chain, width: 20, selectedAgentId: "" }));
		const deepest = mapRowText(rowFor(rows, "n6"));
		expect(plainWidth(deepest)).toBeLessThanOrEqual(20);
		expect(deepest).toContain("…");
		expect(deepest).toContain("N6");
	});

	test("the task snippet only appears when it fits, and is dropped otherwise", () => {
		const wide = renderFamilyTree(opts({ width: 120, showTask: true }));
		expect(mapRowText(rowFor(wide, "c1"))).toContain("investigate the gateway");
		const narrow = renderFamilyTree(opts({ width: 30, showTask: true }));
		for (const row of narrow) {
			expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(30);
		}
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
		const rows = renderFamilyTree(opts({ height: 3 }));
		expect(rows.length).toBe(3);
		const last = mapRowText(rows[2]!);
		expect(last).toContain("…");
		expect(last).toContain("3 more agents");
		expect(rows[2]!.agentId).toBeUndefined();
	});

	test("the overflow row counts the agents that did NOT fit", () => {
		// 6 agents in a 5-row pane: 4 rows kept, the 5th is the overflow row, so 2
		// agents were cut. (The overflow row itself costs a slot, so the count is
		// always >= 2 whenever anything is cut at all.)
		const agents = [
			...makeAgents(),
			makeAgent({ id: "extra", name: "Extra", layer: 1, parentId: "r", status: "running" }),
		];
		const rows = renderFamilyTree(opts({ agents, height: 5 }));
		expect(rows.length).toBe(5);
		expect(mapRowText(rows[4]!)).toContain("… 2 more agents");
	});

	test("nothing is cut when the tree exactly fits, so no overflow row appears", () => {
		const rows = renderFamilyTree(opts({ height: 5 }));
		expect(rows.length).toBe(5);
		expect(texts(rows).join("\n")).not.toContain("more agent");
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
	});

	test("the last kept agent is the one just above the overflow row", () => {
		const rows = renderFamilyTree(opts({ height: 5 }));
		// 5 agents in 5 rows -> the last row is Zed, not `… N more agents`
		expect(mapRowText(rows[4]!)).toContain("Zed");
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
		// the row structure is unchanged: same prefixes, names and status labels
		expect(a.map((t) => t.replace(/[◐◓◑◒]/g, "◐"))).toEqual(
			b.map((t) => t.replace(/[◐◓◑◒]/g, "◐")),
		);
	});
});

// ---------------------------------------------------------------------------
// planFamilyTree + mapRowText + glyph vocabulary
// ---------------------------------------------------------------------------

describe("planFamilyTree", () => {
	test("returns one plan entry per drawn agent with its connector prefix", () => {
		const plan = planFamilyTree(opts());
		expect(plan.map((p) => p.agent.id)).toEqual(["r", "c1", "g1", "c2", "g2"]);
		expect(plan.map((p) => p.prefix)).toEqual(["", "├─ ", "│  └─ ", "└─ ", "   └─ "]);
	});

	test("carries the peers each agent is talking to", () => {
		const plan = planFamilyTree(opts({ links: [makeLink()] }));
		expect(plan.find((p) => p.agent.id === "r")!.peers).toEqual(["Alice"]);
		expect(plan.find((p) => p.agent.id === "c2")!.peers).toEqual([]);
	});

	test("empty input plans nothing", () => {
		expect(planFamilyTree(opts({ agents: [] }))).toEqual([]);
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
		const rows = renderFamilyTree(opts({ width: 60, showTask: false, links: [makeLink()] }));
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
