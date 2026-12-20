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
// The AGENT MAP is a plain-CLI, TOP-DOWN FAMILY TREE. This file is the
// glyph-level / structural guard for it, kept separate from test/mapview.test.ts
// (which pins the layout rules) so the "the graphics are gone for good" contract
// has ONE obvious home.
//
// The contract:
//   1. The map is drawn with box-drawing CONNECTORS only — no canvas, no robot
//      faces, no ring, no orbit dots, no travelling dot on a wire.
//   2. Layout is a pure function of its inputs (same opts -> same rows, byte
//      for byte; no clock, no randomness, no module-level state).
//   3. Every row fits the pane it was given.
//   4. No visible agent is ever lost, and no agent is drawn twice.
//   5. A link is shown as a steady `⇄ <peer>` marker on the SENDER's row — one
//      marker per sending row, and it never flickers with the tick.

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

/** Every glyph the map is ALLOWED to draw besides ASCII: connectors + arrow + status. */
const ALLOWED_GLYPHS = ["├", "─", "└", "│", "⇄", "…", "▸", "—"];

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
		// `running` rows animate; every other byte of every row must be identical.
		const base = renderFamilyTree(opts({ tick: 0 })).map(mapRowText);
		for (const tick of [1, 2, 3, 7]) {
			const later = renderFamilyTree(opts({ tick })).map(mapRowText);
			expect(later.length).toBe(base.length);
			later.forEach((line, i) => {
				const running = family()[i]?.status === "running";
				if (!running) expect(line).toBe(base[i]!);
			});
		}
	});

	test("the tick never changes the connector prefix of any row", () => {
		const prefixOf = (rows: MapRow[]): string[] =>
			rows.map((row) => {
				const span = row.spans.find((s) => s.role === "prefix");
				return span?.text ?? "";
			});
		const a = prefixOf(renderFamilyTree(opts({ tick: 0 })));
		const b = prefixOf(renderFamilyTree(opts({ tick: 3 })));
		expect(b).toEqual(a);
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
		const a = planFamilyTree(o).map((p) => `${p.prefix}${p.agent.name}`);
		const b = planFamilyTree(o).map((p) => `${p.prefix}${p.agent.name}`);
		expect(b).toEqual(a);
	});
});

// ---------------------------------------------------------------------------
// 3. Structure — a top-down tree, root first, connectors per level
// ---------------------------------------------------------------------------

describe("family tree: structure", () => {
	test("the root is row 0, has no connector, and carries its layer chip", () => {
		const rows = renderFamilyTree(opts());
		expect(rows.length).toBeGreaterThan(0);
		const root = mapRowText(rows[0]!);
		expect(root).toContain("[L0] TO");
		expect(root).not.toContain("├─");
		expect(root).not.toContain("└─");
		expect(root).not.toContain("│");
	});

	test("children are depth-first under their parent with `├─ ` / `└─ ` connectors", () => {
		const rows = renderFamilyTree(opts()).map(mapRowText);
		// TO -> Alice (mid) -> Gina (last) -> Bob (last) -> Zed (last)
		expect(rows[1]).toContain("├─ [L1] Alice");
		expect(rows[2]).toContain("│  └─ [L2] Gina");
		expect(rows[3]).toContain("└─ [L1] Bob");
		expect(rows[4]).toContain("   └─ [L2] Zed");
	});

	test("a grandchild's rail comes from the PARENT's last-ness, not its own", () => {
		// Gina is Alice's LAST child but Alice is NOT the root's last child, so the
		// rail under Alice must stay alive (`│  └─ `), never collapse to `   └─ `.
		const rows = renderFamilyTree(opts()).map(mapRowText);
		expect(rows[2]).toContain("│  └─ [L2] Gina");
		expect(rows[2]).not.toContain("   └─ [L2] Gina");
	});

	test("every visible agent appears exactly once", () => {
		const rows = renderFamilyTree(opts({ height: 40 })).map(mapRowText);
		for (const name of ["TO", "Alice", "Gina", "Bob", "Zed"]) {
			const hits = rows.filter((line) => line.includes(`] ${name}`)).length;
			expect(hits).toBe(1);
		}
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
		const rows = renderFamilyTree(opts({ width: 120, height: 3, selectedAgentId: "g2" }));
		const selected = rows.filter((r) => r.selected === true).map(mapRowText);
		expect(selected.length).toBe(1);
		expect(selected[0]).toContain("] Zed");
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
	});

	test("the marker never flickers with the tick", () => {
		// Compare the `peer` SPAN, not the whole row: the row also carries the
		// running spinner, which is the one thing the tick is allowed to move.
		const at = (tick: number): string[] =>
			renderFamilyTree(opts({ tick, links: [makeLink()] })).flatMap((row) =>
				row.spans.filter((s) => s.role === "peer").map((s) => s.text),
			);
		expect(at(0)).toEqual(["  ⇄ Alice"]);
		expect(at(1)).toEqual(at(0));
		expect(at(5)).toEqual(at(0));
	});

	test("two links from the same sender list both peers on ONE marker", () => {
		// The marker is per ROW, not per link: `⇄ Alice, Bob` is one `⇄`.
		const links = [makeLink(), makeLink({ key: "r|c2", bId: "c2", bName: "Bob", bLayer: 1 })];
		const rows = renderFamilyTree(opts({ links }));
		expect(mapLinkCount(rows)).toBe(1);
		expect(rows.map(mapRowText).join("\n")).toContain("⇄ Alice, Bob");
	});

	test("links from two different senders draw two markers", () => {
		const links = [
			makeLink({ key: "r|c1", lastFrom: "a" }),
			makeLink({ key: "c1|r", aId: "c1", bId: "r", aName: "Alice", bName: "TO", aLayer: 1, bLayer: 0, lastFrom: "a" }),
		];
		const rows = renderFamilyTree(opts({ links }));
		expect(mapLinkCount(rows)).toBe(2);
	});

	test("a peer is listed once even when the link repeats", () => {
		const links = [makeLink(), makeLink({ key: "r|c1#2" })];
		const rows = renderFamilyTree(opts({ links }));
		const line = rows.map(mapRowText).find((l) => l.includes("⇄")) ?? "";
		expect(line).toContain("⇄ Alice");
		expect(line).not.toContain("Alice, Alice");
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
	});

	test("with showTask the snippet is printed after an em dash", () => {
		const on = renderFamilyTree(opts({ width: 120, showTask: true })).map(mapRowText).join("\n");
		expect(on).toContain("— Orchestrate the session");
	});

	test("a multi-line task is flattened onto one line", () => {
		const agents = family().map((a) => (a.id === "r" ? { ...a, task: "line one\nline two\tline three" } : a));
		const rows = renderFamilyTree(opts({ agents, showTask: true, links: [] })).map(mapRowText);
		expect(rows.length).toBe(5);
		expect(rows[0]).not.toContain("\n");
		expect(rows[0]).not.toContain("\t");
	});
});
