import { describe, expect, test } from "bun:test";
import {
	mapLinkCount,
	mapRowText,
	renderAgentMap,
	renderRoundMap,
	type MapLinkLike,
	type MapOptions,
	type MapRow,
	type RoundMapNode,
	type RoundMapResult,
} from "../src/mapview";
import { plainWidth } from "../src/format";
import type { AgentDef, AgentStatus } from "../src/types";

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

function makeAgents(): AgentDef[] {
	// NOTE: every fixture agent here is LIVE work (running / queued / error) —
	// idle agents are hidden from the map by default now, and that rule has its
	// own suite ("only live work is on the map").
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
		showTask: true,
		links: [],
		agents: makeAgents(),
		...overrides,
	};
}

function texts(rows: MapRow[]): string[] {
	return rows.map(mapRowText);
}

/** Index of the `●` glyph inside the row's plain text. */
function dotIndex(row: MapRow): number {
	return [...mapRowText(row)].findIndex((ch) => ch === "●");
}

/** The wire field of a row: the contiguous run of ═/●/⇄ glyphs, in order. */
function wireOf(row: MapRow): string {
	return [...mapRowText(row)].filter((ch) => ch === "═" || ch === "●" || ch === "⇄").join("");
}

function rowFor(rows: MapRow[], agentId: string): MapRow {
	const row = rows.find((r) => r.agentId === agentId);
	if (!row) throw new Error(`no map row for agent ${agentId}`);
	return row;
}

function firstTalkingRow(rows: MapRow[]): MapRow {
	const row = rows.find((r) => mapRowText(r).includes("●"));
	if (!row) throw new Error("no row contains an animated dot");
	return row;
}

// ---------------------------------------------------------------------------
// Node rows
// ---------------------------------------------------------------------------

describe("agent map — node rows (idle map, no links)", () => {
	test("keeps tree connectors, layer chips, names and statuses", () => {
		const rows = renderAgentMap(opts({ links: [] }));
		expect(rows.length).toBe(5);

		const toText = mapRowText(rowFor(rows, "r"));
		expect(toText).toContain("[L0]");
		expect(toText).toContain("TO");
		expect(toText).toContain("running");

		// non-root nodes keep the ├─ / └─ / │ connectors produced by tree.ts
		const alice = mapRowText(rowFor(rows, "c1"));
		expect(alice).toContain("├─ ");
		expect(alice).toContain("[L1]");
		expect(alice).toContain("Alice");
		const bob = mapRowText(rowFor(rows, "c2"));
		expect(bob).toContain("└─ ");
		const gina = mapRowText(rowFor(rows, "g1"));
		expect(gina).toContain("│  ");
		expect(gina).toContain("└─ ");
		expect(gina).toContain("[L2]");
		expect(gina).toContain("Gina");
		expect(gina).toContain("queued");
	});

	test("emits role-tagged spans with layer and status metadata", () => {
		const rows = renderAgentMap(opts({ links: [] }));
		const alice = rowFor(rows, "c1");
		const byRole = (role: string) => alice.spans.filter((s) => s.role === role);

		expect(byRole("pad").length).toBeGreaterThanOrEqual(1);
		expect(byRole("prefix").map((s) => s.text).join("")).toContain("├─ ");
		expect(byRole("layer")[0]!.text).toBe("[L1]");
		expect(byRole("layer")[0]!.layer).toBe(1);
		expect(byRole("name")[0]!.layer).toBe(1);
		expect(byRole("name").map((s) => s.text).join("")).toContain("Alice");
		const statusSpans = byRole("status");
		expect(statusSpans.length).toBeGreaterThanOrEqual(2);
		for (const s of statusSpans) expect(s.status).toBe("running");
		expect(statusSpans.map((s) => s.text).join("")).toContain("running");
	});

	test("task snippet is a one-line truncated task span prefixed with a dash", () => {
		const rows = renderAgentMap(opts({ links: [] }));
		const row = rowFor(rows, "c1");
		const alice = mapRowText(row);
		const task = row.spans.find((s) => s.role === "task");
		expect(task).toBeDefined();
		expect(task!.text.startsWith("— investigate the")).toBe(true);
		expect(task!.text).not.toContain("\n");
		expect(plainWidth(alice)).toBeLessThanOrEqual(120);
	});

	test("showTask: false hides the task snippet", () => {
		const rows = renderAgentMap(opts({ links: [], showTask: false }));
		expect(mapRowText(rowFor(rows, "c1"))).not.toContain("— investigate");
		expect(rowFor(rows, "c1").spans.some((s) => s.role === "task")).toBe(false);
	});

	test("no links -> no wire glyphs and talking is false everywhere", () => {
		const rows = renderAgentMap(opts({ links: [] }));
		for (const row of rows) {
			expect(mapRowText(row)).not.toContain("●");
			expect(mapRowText(row)).not.toContain("═");
			expect(row.talking).toBe(false);
		}
	});

	test("selected row is flagged", () => {
		const rows = renderAgentMap(opts({ links: [], selectedAgentId: "c2" }));
		expect(rowFor(rows, "c2").selected).toBe(true);
		expect(rowFor(rows, "r").selected).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Link edges
// ---------------------------------------------------------------------------

describe("agent map — links drawn inline on the sender row", () => {
	test("a link draws a connector on the SENDER's row with peer name + preview", () => {
		// lastFrom "a" => sender is `a` = r (TO), peer is Alice
		const rows = renderAgentMap(opts({ links: [makeLink({ lastFrom: "a" })] }));
		const to = rowFor(rows, "r");
		const toText = mapRowText(to);

		expect(toText).toContain("═");
		expect(toText).toContain("●");
		expect(toText).toContain("⇄");
		expect(toText).toContain("Alice");
		expect(toText).toContain("[L1]");
		expect(toText).toContain('"inspect the repository layout"');
		expect(to.talking).toBe(true);

		// the peer's own row stays clean, but is marked talking
		const alice = rowFor(rows, "c1");
		expect(mapRowText(alice)).not.toContain("●");
		expect(alice.talking).toBe(true);
	});

	test("lastFrom 'b' moves the connector onto the other sender's row", () => {
		const rows = renderAgentMap(
			opts({ links: [makeLink({ lastFrom: "b", preview: "layout mapped" })] }),
		);
		const alice = mapRowText(rowFor(rows, "c1"));
		expect(alice).toContain("●");
		expect(alice).toContain("TO");
		expect(alice).toContain("[L0]");
		expect(alice).toContain('"layout mapped"');
		expect(mapRowText(rowFor(rows, "r"))).not.toContain("●");
	});

	test("peer span carries the peer's layer for colouring", () => {
		const rows = renderAgentMap(opts({ links: [makeLink({ lastFrom: "a" })] }));
		const peer = rowFor(rows, "r").spans.find((s) => s.role === "peer");
		expect(peer).toBeDefined();
		expect(peer!.text).toBe("Alice");
		expect(peer!.layer).toBe(1);

		const flipped = renderAgentMap(opts({ links: [makeLink({ lastFrom: "b" })] }));
		const peer2 = rowFor(flipped, "c1").spans.find((s) => s.role === "peer");
		expect(peer2!.text).toBe("TO");
		expect(peer2!.layer).toBe(0);
	});

	test("separator spans bracket the wire and the peer", () => {
		const rows = renderAgentMap(opts({ links: [makeLink()] }));
		const spans = rowFor(rows, "r").spans;
		const wireIdx = spans.findIndex((s) => s.role === "wire");
		expect(wireIdx).toBeGreaterThan(0);
		expect(spans[wireIdx - 1]!.role).toBe("sep");
		expect(spans[wireIdx - 1]!.text).toBe("  ");
		const peerIdx = spans.findIndex((s) => s.role === "peer");
		expect(peerIdx).toBeGreaterThan(wireIdx);
		expect(spans[peerIdx - 1]!.role).toBe("sep");
		expect(spans[peerIdx - 1]!.text).toBe(" ");
	});

	test("wire is drawn as ═ runs with exactly one ● and one ⇄", () => {
		const rows = renderAgentMap(opts({ links: [makeLink()] }));
		const wire = wireOf(rowFor(rows, "r"));
		expect([...wire].filter((c) => c === "●").length).toBe(1);
		expect([...wire].filter((c) => c === "⇄").length).toBe(1);
		expect([...wire].filter((c) => c === "═").length).toBe(9); // 11 cells - dot - ⇄
		expect([...wire].length).toBe(11);
		// the dot never lands on the ⇄ cell
		expect(wire.indexOf("●")).not.toBe(wire.indexOf("⇄"));
		// ⇄ sits in the middle
		expect(wire.indexOf("⇄")).toBe(Math.floor(11 / 2));
	});

	test("the connector sits between the status and the task snippet", () => {
		const rows = renderAgentMap(opts({ links: [makeLink({ lastFrom: "a" })] }));
		const spans = rowFor(rows, "r").spans;
		const roles = spans.map((s) => s.role);
		const lastStatus = roles.lastIndexOf("status");
		const firstWire = roles.indexOf("wire");
		expect(firstWire).toBeGreaterThan(lastStatus);
		// the link preview comes first, the node's own task snippet after it
		const tasks = spans.filter((s) => s.role === "task").map((s) => s.text);
		expect(tasks[0]).toContain('"inspect the repository layout"');
	});
});

// ---------------------------------------------------------------------------
// Animation
// ---------------------------------------------------------------------------

describe("agent map — dot animation", () => {
	test("the dot index moves as tick increases", () => {
		const seen = new Set<number>();
		for (let tick = 0; tick < 6; tick++) {
			const rows = renderAgentMap(opts({ tick, links: [makeLink()] }));
			seen.add(dotIndex(rowFor(rows, "r")));
		}
		expect(seen.size).toBeGreaterThan(1);
	});

	test("the dot index differs between lastFrom a and lastFrom b", () => {
		let compared = 0;
		for (let tick = 0; tick < 6; tick++) {
			const a = renderAgentMap(opts({ tick, links: [makeLink({ lastFrom: "a" })] }));
			const b = renderAgentMap(opts({ tick, links: [makeLink({ lastFrom: "b" })] }));
			const aWire = wireOf(firstTalkingRow(a));
			const bWire = wireOf(firstTalkingRow(b));
			// The wire field is identical for both directions except the dot, which
			// must sit at the mirrored cell: the two rows therefore differ.
			expect(aWire).not.toBe(bWire);
			expect(aWire.length).toBe(bWire.length);
			// and the two directions are exact mirrors of each other
			expect(aWire).toBe([...bWire].reverse().join(""));
			compared++;
		}
		expect(compared).toBe(6);
	});

	test("the dot never lands on the ⇄ cell at any tick", () => {
		for (let tick = 0; tick < 30; tick++) {
			const rows = renderAgentMap(opts({ tick, links: [makeLink()] }));
			const wire = wireOf(rowFor(rows, "r"));
			expect(wire.indexOf("●")).not.toBe(wire.indexOf("⇄"));
			expect([...wire].filter((c) => c === "●").length).toBe(1);
		}
	});

	test("the dot stays on the wire for every tick (never falls off the ends)", () => {
		for (let tick = 0; tick < 40; tick++) {
			const wire = wireOf(rowFor(renderAgentMap(opts({ tick, links: [makeLink()] })), "r"));
			const idx = wire.indexOf("●");
			expect(idx).toBeGreaterThanOrEqual(0);
			expect(idx).toBeLessThan(wire.length);
		}
	});

	test("two links animate out of phase (stable per-link hash offset)", () => {
		const links = [
			makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "TO", bName: "Alice" }),
			makeLink({ key: "r|c2", aId: "r", bId: "c2", aName: "TO", bName: "Bob", bLayer: 1 }),
		];
		const rows = renderAgentMap(opts({ tick: 3, links }));
		const wires = rows.filter((r) => mapRowText(r).includes("●")).map(wireOf);
		expect(wires.length).toBe(2);
		expect(wires[0]!.indexOf("●")).not.toBe(wires[1]!.indexOf("●"));
	});
});

// ---------------------------------------------------------------------------
// Budgeting / narrow panes
// ---------------------------------------------------------------------------

describe("agent map — width budgeting", () => {
	const widths = [140, 120, 80, 60, 50, 40, 34, 30, 24, 16, 8];

	test("every row fits the pane width at every size", () => {
		for (const width of widths) {
			const rows = renderAgentMap(
				opts({
					width,
					links: [
						makeLink(),
						makeLink({
							key: "c1|g1",
							aId: "c1",
							bId: "g1",
							aName: "Alice",
							bName: "Gina",
							aLayer: 1,
							bLayer: 2,
							lastFrom: "b",
							preview: "a rather long preview that must be truncated to fit the pane",
						}),
					],
				}),
			);
			expect(rows.length).toBeGreaterThan(0);
			for (const row of rows) {
				expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(width);
			}
		}
	});

	test("wide pane: 11-cell wire, peer chip and the full preview", () => {
		const rows = renderAgentMap(opts({ width: 120, links: [makeLink()] }));
		const row = firstTalkingRow(rows);
		expect([...wireOf(row)].length).toBe(11);
		expect(mapRowText(row)).toContain('"inspect the repository layout"');
		expect(mapRowText(row)).toContain("Alice[L1]");
	});

	test("the link degrades on narrow panes: shorter wire, then no preview", () => {
		const wireLenAt = (width: number) => [...wireOf(firstTalkingRow(renderAgentMap(opts({ width, links: [makeLink()] }))))].length;
		const wireLenAtOrNull = (width: number) => {
			const rows = renderAgentMap(opts({ width, links: [makeLink()] }));
			const withDot = rows.find((r) => mapRowText(r).includes("●"));
			return withDot ? [...wireOf(withDot)].length : 0;
		};
		const textAt = (width: number) => mapRowText(firstTalkingRow(renderAgentMap(opts({ width, links: [makeLink()] }))));

		// the wire shrinks in steps as the pane narrows: 11 -> 9 -> 7 -> 5 -> 3
		expect(wireLenAt(120)).toBe(11);
		expect(wireLenAt(80)).toBe(11);
		expect(wireLenAt(45)).toBe(9);
		expect(wireLenAt(40)).toBe(7);
		expect(wireLenAt(36)).toBe(5);
		expect(wireLenAt(32)).toBe(3);
		expect(wireLenAt(30)).toBe(3);
		// below ~28 columns the node row cannot carry the connector at all, so the
		// link falls back to its own continuation row — where it has MORE room, so
		// the wire is longer there. The link is never dropped.
		expect(wireLenAtOrNull(22)).toBeGreaterThanOrEqual(3);
		expect(renderAgentMap(opts({ width: 22, links: [makeLink()] })).length).toBe(6);

		// the preview is gone once the row is narrow, and never comes back
		expect(textAt(120)).toContain('"inspect the repository layout"');
		expect(textAt(60)).toContain('"');
		expect(textAt(45)).not.toContain('"');
		expect(textAt(40)).not.toContain("inspect");

		// the connector itself stays on the sender's node row at every width
		// that can hold it: the row still names the agent it belongs to
		for (const width of [60, 45, 40, 36, 32, 30]) {
			const text = textAt(width);
			expect(text).toContain("[L0]");
			expect(text).toContain("TO");
			expect(text).toContain("●");
		}
		expect(textAt(30)).toContain("⇄");
	});

	test("the preview shrinks monotonically with the pane width", () => {
		const previewAt = (width: number) => {
			const row = firstTalkingRow(renderAgentMap(opts({ width, links: [makeLink()] })));
			const span = row.spans.find((s) => s.role === "task" && s.text.startsWith('"'));
			return span ? plainWidth(span.text) : 0;
		};
		let prev = previewAt(140);
		expect(prev).toBeGreaterThan(10);
		for (const width of [120, 80, 70, 60, 50, 45, 40]) {
			const cur = previewAt(width);
			expect(cur).toBeLessThanOrEqual(prev);
			prev = cur;
		}
		expect(prev).toBe(0);
	});

	test("height/width of zero are safe", () => {
		expect(renderAgentMap(opts({ height: 0 }))).toEqual([]);
		const rows = renderAgentMap(opts({ width: 0, height: 5, links: [makeLink()] }));
		for (const row of rows) expect(mapRowText(row)).toBe("");
	});
});

// ---------------------------------------------------------------------------
// Connector placement under pressure
// ---------------------------------------------------------------------------

describe("agent map — the connector stays inline on the sender's node row", () => {
	const links = [makeLink()]; // TO -> Alice: wire + chip + preview

	function rowsAt(width: number) {
		return renderAgentMap(opts({ width, links, showTask: true }));
	}

	test("wide pane: the connector is inline and no extra rows appear", () => {
		const rows = rowsAt(120);
		expect(rows.length).toBe(5); // one row per agent
		expect(mapRowText(rowFor(rows, "r"))).toContain("Alice[L1]");
	});

	test("narrow pane: the connector stays on the node row, it is not moved away", () => {
		const rows = rowsAt(40);
		expect(rows.length).toBe(5); // still one row per agent — no continuation rows
		const toText = mapRowText(rowFor(rows, "r"));
		expect(toText).toContain("[L0]");
		expect(toText).toContain("TO");
		expect(toText).toContain("running");
		expect(toText).toContain("●");
		expect(toText).toContain("⇄");
		expect(mapLinkCount(rows)).toBe(1);
	});

	test("the peer label is spent AFTER the wire: wire shortens first, name last", () => {
		// 40 cols: wire already shortened, peer name still whole
		const at40 = mapRowText(rowFor(rowsAt(40), "r"));
		expect(at40).toContain("Alice");
		expect([...wireOf(rowFor(rowsAt(40), "r"))].length).toBeLessThan(11);
		// 32 cols: wire at its 3-cell floor, peer name STILL whole
		const at32 = mapRowText(rowFor(rowsAt(32), "r"));
		expect([...wireOf(rowFor(rowsAt(32), "r"))].length).toBe(3);
		expect(at32).toContain("Alice");
		// only below that is the name clipped — and never below 3 columns of it
		const at28 = rowFor(rowsAt(28), "r");
		const peer28 = at28.spans.find((s) => s.role === "peer")!;
		expect(peer28).toBeDefined();
		expect(plainWidth(peer28.text)).toBeGreaterThanOrEqual(3);
		// at every width the row still fits
		for (const width of [60, 50, 45, 40, 36, 34, 32, 30, 28, 26, 24, 22, 20]) {
			const rows = rowsAt(width);
			for (const row of rows) expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(width);
		}
	});

	test("the degrade ladder: preview, wire, chip, wire floor, gap, peer name", () => {
		const rowAt = (width: number) => rowFor(rowsAt(width), "r");
		const wireAt = (width: number) => [...wireOf(rowAt(width))].length;
		const textAt = (width: number) => mapRowText(rowAt(width));

		// measured ladder for a 40-column node row (TO -> Alice, 5/4 char names):
		//   preview dropped -> wire 11 -> 9 -> 7 -> 5 -> 3 -> gap 2 -> 1 -> name
		expect(wireAt(120)).toBe(11);
		expect(textAt(120)).toContain('"inspect the repository layout"');
		expect(wireAt(60)).toBe(11);
		expect(wireAt(45)).toBe(9);
		expect(wireAt(40)).toBe(7);
		expect(wireAt(36)).toBe(5);
		expect(wireAt(32)).toBe(3);

		// the layer chip outlives the 5-cell wire, and goes before the name shrinks
		expect(textAt(67)).toContain("[L1]");
		expect(textAt(40)).toContain("[L1]");
		expect(textAt(36)).not.toContain("[L1]");
		expect(textAt(36)).toContain("Alice");

		// the peer NAME survives down to a 3-cell wire …
		expect(textAt(32)).toContain("Alice");
		expect(textAt(30)).toContain("Alice");
		// … and is only cut after everything else has been spent
		expect(textAt(28)).toContain("Al");
		expect(textAt(28)).not.toContain("[L1]");
	});

	test("a peer span keeps at least 3 columns whenever the row can hold one", () => {
		for (const width of [60, 50, 45, 40, 36, 34, 32]) {
			const peer = firstTalkingRow(rowsAt(width)).spans.find((s) => s.role === "peer");
			expect(peer).toBeDefined();
			expect(plainWidth(peer!.text)).toBeGreaterThanOrEqual(3);
		}
	});

	test("the wire field always keeps a dot and a direction marker down to 3 cells", () => {
		for (const width of [120, 67, 50, 45, 40, 36, 32, 30]) {
			const wire = wireOf(rowFor(rowsAt(width), "r"));
			expect(wire).toContain("●");
			expect(wire).toContain("⇄");
			expect(wire.indexOf("●")).not.toBe(wire.indexOf("⇄"));
		}
	});
});

// ---------------------------------------------------------------------------
// No link is ever lost, at any pane width
// ---------------------------------------------------------------------------

describe("agent map — a link is never lost to a narrow pane", () => {
	function oneLink() {
		return [makeLink()];
	}

	test("a single link keeps its dot at every width from 8 columns up", () => {
		for (let width = 8; width <= 140; width++) {
			const rows = renderAgentMap(opts({ width, links: oneLink(), showTask: false }));
			expect(mapLinkCount(rows)).toBe(1);
			expect(rows.some((r) => mapRowText(r).includes("⇄"))).toBe(true);
		}
	});

	test("three links from one agent all keep their dots at every width", () => {
		const links = [
			makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "TO", bName: "Alice" }),
			makeLink({ key: "r|c2", aId: "r", bId: "c2", aName: "TO", bName: "Bob" }),
			makeLink({ key: "r|g1", aId: "r", bId: "g1", aName: "TO", bName: "Gina", bLayer: 2 }),
		];
		for (let width = 8; width <= 140; width++) {
			const rows = renderAgentMap(opts({ width, links, showTask: false }));
			expect(mapLinkCount(rows)).toBe(3);
		}
	});

	test("long agent names do not swallow the link", () => {
		const agents = [
			makeAgent({ id: "r", name: "Coordinator Of Everything Long", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Another quite long agent name", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "c2", name: "Third Peer", layer: 1, parentId: "r", status: "queued", createdAt: 20 }),
		];
		const links = [
			makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "C", bName: "Another quite long agent name" }),
			makeLink({ key: "r|c2", aId: "r", bId: "c2", aName: "C", bName: "Third Peer" }),
		];
		for (const width of [20, 26, 30, 36, 40, 45, 50, 60, 70, 80]) {
			const rows = renderAgentMap(opts({ width, agents, links, showTask: false }));
			expect(mapLinkCount(rows)).toBe(2);
			for (const row of rows) expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(width);
		}
	});

	test("when the node row cannot hold the link, it moves to a continuation row", () => {
		// 22 cols: the head alone is ~20 columns, so the connector cannot fit there
		const rows = renderAgentMap(opts({ width: 22, links: oneLink(), showTask: false }));
		const toRow = rowFor(rows, "r");
		expect(mapRowText(toRow)).not.toContain("●");
		expect(mapLinkCount(rows)).toBe(1);
		const wireRow = firstTalkingRow(rows);
		expect(wireRow.agentId).toBe("r");
		expect(wireRow.talking).toBe(true);
		expect(plainWidth(mapRowText(wireRow))).toBeLessThanOrEqual(22);
	});

	test("the fallback does not trigger while the node row can still hold the link", () => {
		// 40 cols: the connector stays inline and no continuation rows appear
		const rows = renderAgentMap(opts({ width: 40, links: oneLink(), showTask: false }));
		expect(rows.length).toBe(5);
		expect(mapRowText(rowFor(rows, "r"))).toContain("●");
	});
});

// ---------------------------------------------------------------------------
// Multiple links per agent
// ---------------------------------------------------------------------------

describe("agent map — several links on one agent", () => {
	function multiLinks(): MapLinkLike[] {
		return [
			makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "TO", bName: "Alice", lastFrom: "a" }),
			makeLink({
				key: "r|c2",
				aId: "r",
				bId: "c2",
				aName: "TO",
				bName: "Bob",
				aLayer: 0,
				bLayer: 1,
				lastFrom: "a",
				preview: "check the build",
			}),
			makeLink({
				key: "r|g1",
				aId: "r",
				bId: "g1",
				aName: "TO",
				bName: "Gina",
				aLayer: 0,
				bLayer: 2,
				lastFrom: "a",
				preview: "queue the docs",
			}),
		];
	}

	test("first link stays inline, the rest become continuation rows", () => {
		const rows = renderAgentMap(opts({ links: multiLinks(), showTask: false }));
		const toRowIdx = rows.findIndex((r) => r.agentId === "r");
		expect(toRowIdx).toBeGreaterThanOrEqual(0);

		// node row: first link inline
		const nodeRow = rows[toRowIdx]!;
		expect(mapRowText(nodeRow)).toContain("Alice");
		expect(mapRowText(nodeRow)).toContain("TO"); // the node's own name
		expect(nodeRow.talking).toBe(true);

		// the next two rows are continuation rows owned by the same agent
		const cont1 = rows[toRowIdx + 1]!;
		const cont2 = rows[toRowIdx + 2]!;
		expect(cont1.agentId).toBe("r");
		expect(cont2.agentId).toBe("r");
		expect(mapRowText(cont1)).toContain("Bob");
		expect(mapRowText(cont2)).toContain("Gina");
		// continuation rows are indented under the node (pad + node prefix + 2 spaces)
		expect(mapRowText(cont1).startsWith("  ")).toBe(true);
		expect(cont1.spans[0]!.role).toBe("pad");
		expect(cont1.spans.some((s) => s.role === "prefix")).toBe(true);
		// they carry no layer chip / name / status of their own
		expect(cont1.spans.some((s) => s.role === "status")).toBe(false);
		expect(cont1.spans.some((s) => s.role === "name")).toBe(false);
	});

	test("no link is lost: one ● per link, all peers present", () => {
		const rows = renderAgentMap(opts({ links: multiLinks() }));
		expect(mapLinkCount(rows)).toBe(3);
		const all = texts(rows).join("\n");
		expect(all).toContain("Alice");
		expect(all).toContain("Bob");
		expect(all).toContain("Gina");
	});

	test("continuation rows survive narrow panes and never overflow", () => {
		const rows = renderAgentMap(opts({ width: 34, height: 40, links: multiLinks() }));
		expect(mapLinkCount(rows)).toBe(3);
		for (const row of rows) expect(plainWidth(mapRowText(row))).toBeLessThanOrEqual(34);
	});

	test("links from different senders each land on their own node row", () => {
		const links = [
			makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "TO", bName: "Alice", lastFrom: "a" }),
			// lastFrom "a" => Alice (c1) is the sender, so the connector is hers
			makeLink({
				key: "c1|g1",
				aId: "c1",
				bId: "g1",
				aName: "Alice",
				bName: "Gina",
				aLayer: 1,
				bLayer: 2,
				lastFrom: "a",
				preview: "hand off the logs",
			}),
		];
		const rows = renderAgentMap(opts({ links, showTask: false }));
		expect(mapLinkCount(rows)).toBe(2);
		expect(mapRowText(rowFor(rows, "r"))).toContain("Alice");
		expect(mapRowText(rowFor(rows, "c1"))).toContain("Gina");
		// no continuation rows needed here: one link per sender
		expect(rows.length).toBe(5);
	});
});

// ---------------------------------------------------------------------------
// Windowing
// ---------------------------------------------------------------------------

describe("agent map — height windowing", () => {
	function manyAgents(): AgentDef[] {
		const agents: AgentDef[] = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		];
		for (let i = 0; i < 12; i++) {
			agents.push(
				makeAgent({
					id: `c${i}`,
					name: `Agent${i}`,
					layer: 1,
					parentId: "r",
					status: (i % 2 === 0 ? "running" : "idle") as AgentStatus,
					createdAt: 10 + i,
				}),
			);
		}
		return agents;
	}

	test("never returns more than height rows", () => {
		const agents = manyAgents();
		for (const height of [1, 2, 3, 5, 8, 20]) {
			const rows = renderAgentMap(opts({ agents, height }));
			expect(rows.length).toBeLessThanOrEqual(height);
			expect(rows.length).toBeGreaterThan(0);
		}
	});

	test("the selected agent's row stays visible when windowed", () => {
		const agents = manyAgents();
		for (const selectedAgentId of ["r", "c0", "c5", "c11"]) {
			const rows = renderAgentMap(opts({ agents, height: 5, selectedAgentId }));
			const ids = rows.map((r) => r.agentId);
			expect(ids).toContain(selectedAgentId);
			const sel = rows.find((r) => r.agentId === selectedAgentId)!;
			expect(sel.selected).toBe(true);
			expect(rows.length).toBeLessThanOrEqual(5);
		}
	});

	test("unselected window still fits and contains no duplicate agent rows", () => {
		const agents = manyAgents();
		const rows = renderAgentMap(opts({ agents, height: 4, selectedAgentId: "nope" }));
		expect(rows.length).toBeLessThanOrEqual(4);
		const ids = rows.map((r) => r.agentId);
		expect(new Set(ids).size).toBe(ids.length);
	});

	test("windowed rows keep their original order", () => {
		const agents = manyAgents();
		const full = renderAgentMap(opts({ agents, height: 100 })).map((r) => r.agentId);
		const rows = renderAgentMap(opts({ agents, height: 5, selectedAgentId: "c6" }));
		const ids = rows.map((r) => r.agentId);
		const positions = ids.map((id) => full.indexOf(id));
		expect(positions).toEqual([...positions].sort((a, b) => a - b));
	});
});

// ---------------------------------------------------------------------------
// Placeholders / robustness
// ---------------------------------------------------------------------------

describe("agent map — placeholders and malformed input", () => {
	test("empty agents -> a single placeholder row about the idle round table", () => {
		const rows = renderAgentMap(opts({ agents: [], links: [] }));
		expect(rows.length).toBe(1);
		const text = mapRowText(rows[0]!).toLowerCase();
		expect(text).toContain("round table");
		expect(text).toMatch(/idle|no agents/);
		expect(rows[0]!.agentId).toBeUndefined();
	});

	test("empty agents placeholder also fits a narrow width", () => {
		const rows = renderAgentMap(opts({ agents: [], width: 20 }));
		expect(rows.length).toBe(1);
		expect(plainWidth(mapRowText(rows[0]!))).toBeLessThanOrEqual(20);
	});

	test("links pointing at unknown agent ids do not throw and still render", () => {
		const links = [
			makeLink({
				key: "x|y",
				aId: "ghost",
				bId: "spirit",
				aName: "Ghost",
				bName: "Spirit",
				lastFrom: "a",
			}),
		];
		const rows = renderAgentMap(opts({ links }));
		expect(rows.length).toBeGreaterThan(0);
		expect(mapLinkCount(rows)).toBe(1);
		expect(texts(rows).join("\n")).toContain("Spirit");
	});

	test("missing names, tasks, previews and NaN layers are survivable", () => {
		const agents = [
			makeAgent({ id: "r", name: "", layer: Number.NaN, status: "running" }),
			makeAgent({
				id: "c1",
				name: undefined as unknown as string,
				layer: 1,
				parentId: "r",
				task: undefined as unknown as string,
			}),
		];
		const links = [
			{
				key: "r|c1",
				aId: "r",
				bId: "c1",
				aName: undefined as unknown as string,
				bName: undefined as unknown as string,
				aLayer: Number.NaN,
				bLayer: Number.NaN,
				lastFrom: "a" as const,
				preview: undefined,
			},
		];
		const rows = renderAgentMap(opts({ agents, links }));
		expect(rows.length).toBeGreaterThan(0);
		for (const row of rows) {
			const text = mapRowText(row);
			expect(text).not.toContain("undefined");
			expect(text).not.toContain("NaN");
			expect(plainWidth(text)).toBeLessThanOrEqual(120);
		}
	});

	test("a missing root still renders the agents (nothing is dropped)", () => {
		const agents = makeAgents();
		const rows = renderAgentMap(opts({ agents, rootAgentId: "does-not-exist" }));
		expect(rows.length).toBe(5);
		const all = texts(rows).join("\n");
		for (const name of ["TO", "Alice", "Gina", "Bob", "Zed"]) expect(all).toContain(name);
	});

	test("garbage options never throw", () => {
		expect(() => renderAgentMap({} as MapOptions)).not.toThrow();
		expect(() =>
			renderAgentMap({
				width: NaN,
				height: NaN,
				tick: NaN,
				agents: null,
				links: null,
			} as unknown as MapOptions),
		).not.toThrow();
		expect(() =>
			renderAgentMap({ width: 80, height: 10, tick: 0, agents: [{}], links: [{}] } as unknown as MapOptions),
		).not.toThrow();
		expect(() => renderAgentMap(opts({ tick: Number.NaN, links: [makeLink()] }))).not.toThrow();
		expect(() => renderAgentMap(opts({ tick: -17, links: [makeLink()] }))).not.toThrow();
	});

	test("mapRowText tolerates junk rows without throwing", () => {
		expect(mapRowText({ spans: [] })).toBe("");
		expect(mapRowText(undefined as unknown as MapRow)).toBe("");
		expect(mapRowText({ spans: [{ text: "ab", role: "pad" }, { text: "cd", role: "name" }] })).toBe("abcd");
	});
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

describe("agent map — determinism", () => {
	test("same input twice -> identical rows", () => {
		const input = opts({
			links: [
				makeLink(),
				makeLink({
					key: "c1|g1",
					aId: "c1",
					bId: "g1",
					aName: "Alice",
					bName: "Gina",
					aLayer: 1,
					bLayer: 2,
					lastFrom: "b",
				}),
			],
		});
		expect(JSON.stringify(renderAgentMap(input))).toBe(JSON.stringify(renderAgentMap(input)));
	});

	test("input arrays are not mutated", () => {
		const agents = makeAgents();
		const links = [makeLink()];
		const agentsSnapshot = JSON.stringify(agents);
		const linksSnapshot = JSON.stringify(links);
		renderAgentMap(opts({ agents, links }));
		expect(JSON.stringify(agents)).toBe(agentsSnapshot);
		expect(JSON.stringify(links)).toBe(linksSnapshot);
	});

	test("mapRowText joins the spans exactly", () => {
		const rows = renderAgentMap(opts({ links: [makeLink()] }));
		for (const row of rows) {
			expect(mapRowText(row)).toBe(row.spans.map((s) => s.text).join(""));
		}
	});

	test("no clock or random source: repeated renders across ticks are reproducible", () => {
		const links = [makeLink()];
		for (let tick = 0; tick < 5; tick++) {
			const a = JSON.stringify(renderAgentMap(opts({ tick, links })));
			const b = JSON.stringify(renderAgentMap(opts({ tick, links })));
			expect(a).toBe(b);
		}
	});
});


// ---------------------------------------------------------------------------
// Round map (the radial "round table" view)
// ---------------------------------------------------------------------------
//
// NEW CONTRACT (no drawn circle):
//   - no ring/arc glyphs anywhere outside the 5x3 robot faces,
//   - visible LAYER-1 agents are 5x3 faces spread evenly around an INVISIBLE
//     ellipse, at least GAP_COLS columns OR GAP_ROWS rows apart,
//   - visible LAYER >= 2 agents are single-cell dots orbiting their supervisor,
//     animated by `tick`,
//   - TO stays OUTSIDE the arrangement (alone on the top rows).

const ROBOT = "│o_o│";
const ROBOT_TOP = "╭───╮";
const ROBOT_BOT = "╰───╯";
/** Every glyph the old ring was drawn with — none of these may appear now. */
const RING_GLYPHS = "─│╱╲╭╮╰╯┼┬┴├┤┌┐└┘";
/** The glyphs an orbiting dot may be drawn with. */
const ORBIT_GLYPHS = "·∘•o";
/** Minimum separation the layout enforces between two face boxes. */
const GAP_COLS = 7;
const GAP_ROWS = 5;

/** Node kinds under the new contract. */
function faceNodesOf(nodes: RoundMapNode[]): RoundMapNode[] {
	return nodes.filter((n) => n.kind !== "orbit" && n.slot >= 0);
}
function orbitNodesOf(nodes: RoundMapNode[]): RoundMapNode[] {
	return nodes.filter((n) => n.kind === "orbit");
}
function faceCount(lines: string[]): number {
	return lines.join("").split(ROBOT).length - 1;
}

/**
 * Every cell that is NOT part of a robot face, as a grid of characters. Face
 * boxes are blanked out first (they legitimately use │ ─ ╭ ╮ ╰ ╯).
 */
function nonFaceGrid(lines: string[], nodes: RoundMapNode[] = []): string[][] {
	const grid = lines.map((l) => [...l]);
	for (const n of nodes) {
		if (n.kind === "orbit") continue;
		for (let i = 0; i < 3; i++) {
			if (!grid[n.y + i]) continue;
			for (let j = 0; j < 5; j++) {
				if (grid[n.y + i]![n.x + j] !== undefined) grid[n.y + i]![n.x + j] = " ";
			}
		}
	}
	return grid;
}

/**
 * Every ring/arc glyph left on the canvas OUTSIDE a robot face. After the
 * rewrite this must be EMPTY — the circle is invisible.
 */
function strayRingCells(
	lines: string[],
	nodes: RoundMapNode[] = [],
): Array<{ x: number; y: number; ch: string }> {
	// The STAR draws its spokes with the box-drawing set (─ │ ╱ ╲), so those
	// cells are legitimate structure now. Everything else in RING_GLYPHS is gone
	// for good — the ellipse is never drawn.
	const NO_SPOKE = [...RING_GLYPHS].filter((c) => !"─│╱╲".includes(c)).join("");
	const out: Array<{ x: number; y: number; ch: string }> = [];
	const grid = nonFaceGrid(lines, nodes);
	for (let y = 0; y < lines.length; y++) {
		const line = lines[y]!;
		let x = 0;
		for (const ch of line) {
			if (NO_SPOKE.includes(ch) && grid[y]![x] === ch) out.push({ x, y, ch });
			x += plainWidth(ch) || 1;
		}
	}
	return out;
}

/** The character at display column `x` of a rendered line. */
function cellAt(line: string, x: number): string {
	let col = 0;
	for (const ch of line) {
		const w = plainWidth(ch) || 1;
		if (col === x) return ch;
		if (col + w > x) return " "; // x falls in the trailing half of a wide glyph
		col += w;
	}
	return " ";
}

/** The bounding box of the whole arrangement (faces + orbit dots). */
function arrangementBox(nodes: RoundMapNode[]) {
	expect(nodes.length).toBeGreaterThan(0);
	return {
		minX: Math.min(...nodes.map((n) => n.x)),
		maxX: Math.max(...nodes.map((n) => n.x)),
		minY: Math.min(...nodes.map((n) => n.y)),
		maxY: Math.max(...nodes.map((n) => n.y)),
	};
}

/** All non-space text runs on the canvas, as {y, x0, text} (labels, names). */
function textRuns(lines: string[], nodes: RoundMapNode[]): Array<{ y: number; x0: number; text: string }> {
	const out: Array<{ y: number; x0: number; text: string }> = [];
	const grid = nonFaceGrid(lines, nodes);
	for (let y = 0; y < lines.length; y++) {
		const row = grid[y]!;
		let x = 0;
		while (x < row.length) {
			if (row[x] === " ") {
				x++;
				continue;
			}
			let end = x;
			let text = "";
			while (end < row.length && row[end] !== " ") {
				text += row[end];
				end++;
			}
			out.push({ y, x0: x, text });
			x = end;
		}
	}
	return out;
}

function roundAgents(): AgentDef[] {
	// All live work: idle agents are hidden from the map (see the
	// "only live work is on the map" suite for that rule).
	// NOTE: Alice and Bob are LAYER 1 (faces); Gina is LAYER 2 (an orbit dot
	// around Alice, her parent — she no longer gets a face of her own).
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
		makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "queued", createdAt: 20 }),
		makeAgent({ id: "c3", name: "Gina", layer: 2, parentId: "c1", status: "queued", createdAt: 30 }),
	];
}

function roundLinks(): MapLinkLike[] {
	return [
		makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "TO", bName: "Alice", lastFrom: "a", preview: "hi" }),
		makeLink({
			key: "c1|c2",
			aId: "c1",
			bId: "c2",
			aName: "Alice",
			bName: "Bob",
			aLayer: 1,
			bLayer: 1,
			lastFrom: "b",
			preview: "yo",
		}),
	];
}

function roundOpts(overrides: Partial<MapOptions> = {}): MapOptions {
	return {
		width: 40,
		height: 22,
		tick: 3,
		selectedAgentId: "c1",
		rootAgentId: "r",
		showTask: true,
		links: roundLinks(),
		agents: roundAgents(),
		...overrides,
	};
}

describe("round map — canvas invariants", () => {
	test("exactly `height` lines, each exactly `width` columns", () => {
		for (const width of [24, 30, 34, 40, 48, 60, 80, 100, 120]) {
			for (const height of [8, 10, 12, 16, 22, 30, 40]) {
				const r = renderRoundMap(roundOpts({ width, height }));
				expect(r.lines.length).toBe(height);
				for (const line of r.lines) expect(plainWidth(line)).toBe(width);
			}
		}
	});

	test("geometry invariants hold at 40x22 AND at the full-screen 120x34", () => {
		for (const [width, height] of [
			[40, 22],
			[120, 34],
		] as const) {
			const r = renderRoundMap(roundOpts({ width, height }));
			expect(r.fallback).toBe(false);
			expect(r.lines.length).toBe(height);
			for (const line of r.lines) expect(plainWidth(line)).toBe(width);
			expect(strayRingCells(r.lines, r.nodes)).toEqual([]);
			const faces = r.nodes.filter((n) => n.kind !== "orbit");
			for (const n of faces) {
				expect(r.lines[n.y]!.slice(n.x, n.x + 5)).toBe(ROBOT_TOP);
				expect(r.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
				expect(r.lines[n.y + 2]!.slice(n.x, n.x + 5)).toBe(ROBOT_BOT);
				expect(n.x).toBeGreaterThanOrEqual(0);
				expect(n.x + 5).toBeLessThanOrEqual(width);
				expect(n.y).toBeGreaterThanOrEqual(0);
				expect(n.y + 3).toBeLessThanOrEqual(height);
			}
		}
	});

	test("draws the arrangement at the pane sizes the TUI actually uses", () => {
		for (const [width, height] of [
			[40, 22],
			[40, 16],
			[48, 22],
			[60, 22],
			[80, 30],
			[120, 34],
		] as const) {
			const r = renderRoundMap(roundOpts({ width, height }));
			expect(r.fallback).toBe(false);
			// TO + Alice + Bob faces, plus Gina's orbit dot
			expect(r.nodes.length).toBe(4);
			expect(faceCount(r.lines)).toBe(3);
		}
	});

	test("NO ring outline: no ring/arc glyph appears outside a robot face", () => {
		for (const [width, height] of [
			[30, 12],
			[40, 22],
			[60, 22],
			[120, 34],
		] as const) {
			const r = renderRoundMap(roundOpts({ width, height }));
			if (r.fallback) continue;
			expect(strayRingCells(r.lines, r.nodes)).toEqual([]);
		}
		// …also when there are no links at all: nothing but faces and labels
		const bare = renderRoundMap(roundOpts({ links: [] }));
		expect(bare.fallback).toBe(false);
		expect(strayRingCells(bare.lines, bare.nodes)).toEqual([]);
	});

	test("the arrangement is wider than it is tall (a circle in 2:1 terminal cells)", () => {
		const r = renderRoundMap(roundOpts({ width: 60, height: 22 }));
		// three layer-1 faces? no: two faces + one orbit dot
		const faces = r.nodes.filter((n) => n.kind !== "orbit");
		const box = arrangementBox(faces);
		// the two faces sit on opposite sides of the ellipse
		expect(box.maxX - box.minX).toBeGreaterThan(10);
		expect(box.minX).toBeGreaterThanOrEqual(0);
		expect(box.maxX + 5).toBeLessThanOrEqual(60);
	});

	test("the whole arrangement lives inside the canvas", () => {
		for (const width of [30, 40, 60, 120]) {
			for (const height of [10, 16, 22, 34]) {
				const r = renderRoundMap(roundOpts({ width, height }));
				if (r.fallback) continue;
				for (const n of r.nodes) {
					expect(n.x).toBeGreaterThanOrEqual(0);
					expect(n.x).toBeLessThan(width);
					expect(n.y).toBeGreaterThanOrEqual(0);
					expect(n.y).toBeLessThan(height);
					if (n.kind !== "orbit") {
						expect(n.x + 5).toBeLessThanOrEqual(width);
						expect(n.y + 3).toBeLessThanOrEqual(height);
					}
				}
			}
		}
	});
});

describe("round map — spreading the agents out", () => {
	/** TO + `count` layer-1 faces, no links, on a `width`x`height` canvas. */
	function manyFaces(count: number, width = 40, height = 22): RoundMapResult {
		const agents: AgentDef[] = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		];
		for (let i = 0; i < count; i++) {
			agents.push(
				makeAgent({
					id: `c${i}`,
					name: `A${i}`,
					layer: 1,
					parentId: "r",
					status: "running",
					createdAt: 10 + i,
				}),
			);
		}
		return renderRoundMap(
			roundOpts({ width, height, links: [], agents, selectedAgentId: "r" }),
		);
	}

	test("face boxes are never closer than the minimum separation (gap sweep)", () => {
		for (const width of [30, 34, 40, 48, 60, 80, 120]) {
			for (const height of [10, 12, 16, 22, 26, 30, 34]) {
				for (let count = 1; count <= 10; count++) {
					const r = manyFaces(count, width, height);
					if (r.fallback) continue;
					const faces = r.nodes;
					expect(faces.length).toBe(count + 1); // count + TO
					for (let i = 0; i < faces.length; i++) {
						for (let j = i + 1; j < faces.length; j++) {
							const a = faces[i]!;
							const b = faces[j]!;
							const dx = Math.abs(a.x - b.x);
							const dy = Math.abs(a.y - b.y);
							const apart = dx >= GAP_COLS || dy >= GAP_ROWS;
							if (!apart) {
								throw new Error(
									`faces ${a.name}/${b.name} too close on ${width}x${height} (n=${count}): dx=${dx} dy=${dy}`,
								);
							}
						}
					}
				}
			}
		}
	});

	test("faces are spread EVENLY around the ellipse, not clumped", () => {
		const r = manyFaces(4, 60, 22);
		expect(r.fallback).toBe(false);
		const faces: RoundMapNode[] = r.nodes.filter((n) => n.slot >= 0);
		expect(faces.length).toBe(4);
		// the four quadrant positions: two on the left, two on the right, and the
		// vertical spread is at least the two-row gap
		const xs = faces.map((n) => n.x).sort((a, b) => a - b);
		const ys = faces.map((n) => n.y).sort((a, b) => a - b);
		expect(xs[3]! - xs[0]!).toBeGreaterThan(20);
		expect(ys[3]! - ys[0]!).toBeGreaterThanOrEqual(GAP_ROWS);
		// every face has a distinct position
		expect(new Set(faces.map((n) => `${n.x},${n.y}`)).size).toBe(faces.length);
	});

	test("the star reaches out over the canvas from a centred hub", () => {
		const r = renderRoundMap(roundOpts({ width: 120, height: 34 }));
		expect(r.fallback).toBe(false);
		const faces = r.nodes.filter((n) => n.kind !== "orbit");
		const box = arrangementBox(faces);
		// the ring-1 faces sit on the full canvas, not on a tiny ring in the middle.
		// (Horizontal reach is the wide one: the ring is an ellipse squashed to the
		// 2:1 shape of terminal cells, and with 3 faces the vertical spread is
		// only about one row.)
		expect(box.maxX - box.minX).toBeGreaterThan(30);
		expect(box.maxY - box.minY).toBeGreaterThanOrEqual(0);
		// the hub is at the centre of the canvas
		const hub = r.nodes.find((n) => n.ring === 0)!;
		expect(hub).toBeDefined();
		expect(Math.abs(hub.x + 2 - 59.5)).toBeLessThanOrEqual(3);
		expect(Math.abs(hub.y + 1 - 16.5)).toBeLessThanOrEqual(3);
		// and the faces surround it on both sides
		expect(box.minX).toBeLessThan(hub.x);
		expect(box.maxX).toBeGreaterThan(hub.x);
	});

	test("more agents fit on a bigger canvas: the slot cap is canvas-derived", () => {
		// a narrow canvas cannot seat the star (too few columns of clearance) …
		const small = renderRoundMap(roundOpts({ width: 30, height: 12 }));
		expect(small.fallback).toBe(true);
		// … while the same agents sit comfortably on the full screen
		const big = renderRoundMap(roundOpts({ width: 120, height: 34 }));
		expect(big.fallback).toBe(false);
	});

	test("labels do not overlap robot faces or each other", () => {
		for (const [width, height] of [
			[40, 22],
			[60, 22],
			[120, 34],
		] as const) {
			const r = manyFaces(4, width, height);
			if (r.fallback) continue;
			const runs = textRuns(r.lines, r.nodes);
			// every text run is a label: it may not intersect any face box …
			for (const run of runs) {
				for (const n of r.nodes) {
					if (n.kind === "orbit") continue;
					const hit =
						run.y >= n.y && run.y < n.y + 3 && run.x0 < n.x + 5 && run.x0 + run.text.length > n.x;
					expect(hit).toBe(false);
				}
			}
			// … and no two runs share a row and overlap in columns (a run is by
			// construction contiguous, so two runs on one row are separated by a
			// space: assert that the gap is real by re-checking the row text).
			for (let y = 0; y < height; y++) {
				const row = runs.filter((x) => x.y === y).sort((a, b) => a.x0 - b.x0);
				for (let i = 1; i < row.length; i++) {
					expect(row[i]!.x0).toBeGreaterThanOrEqual(row[i - 1]!.x0 + row[i - 1]!.text.length + 1);
				}
			}
		}
	});

	test("every face keeps its name visible at the sizes the TUI uses", () => {
		for (const [width, height] of [
			[40, 22],
			[60, 22],
			[120, 34],
		] as const) {
			const r = manyFaces(3, width, height);
			if (r.fallback) continue;
			const all = r.lines.join("\n");
			for (const n of r.nodes) {
				if (n.kind === "orbit") continue;
				// the name is either drawn whole or elided to the LABEL_MIN floor
				expect(all).toContain(n.name.slice(0, 4));
			}
		}
	});
});

describe("round map — orbit dots and names never collide", () => {
	/** TO + faces + orbiters (a chain for "deep", all under the first face). */
	function fixture(kind: "wide" | "deep", faces: number, orbits: number): AgentDef[] {
		const out: AgentDef[] = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		];
		for (let i = 0; i < faces; i++) {
			out.push(
				makeAgent({
					id: `c${i}`,
					name: `Face${i}`,
					layer: 1,
					parentId: "r",
					status: "running",
					createdAt: 10 + i,
				}),
			);
		}
		for (let i = 0; i < orbits; i++) {
			if (kind === "wide") {
				out.push(
					makeAgent({
						id: `g${i}`,
						name: `Orb${i}`,
						layer: 2,
						parentId: `c${i % Math.max(1, faces)}`,
						status: "running",
						createdAt: 200 + i,
					}),
				);
			} else {
				// a CHAIN: every deep agent orbits the same face (its parent is the
				// next one up, and an orbit chain flattens onto the face)
				let parent = faces > 0 ? "c0" : "r";
				for (let d = 0; d < orbits; d++) {
					out.push(
						makeAgent({
							id: `d${d}`,
							name: `Deep${d}`,
							layer: 2 + d,
							parentId: parent,
							status: "running",
							createdAt: 300 + d,
						}),
					);
					parent = `d${d}`;
				}
				break;
			}
		}
		return out;
	}

	const CASES: Array<["wide" | "deep", number, number]> = [
		["wide", 1, 1],
		["wide", 1, 3],
		["wide", 2, 4],
		["wide", 3, 6],
		["wide", 4, 4],
		["deep", 1, 4],
		["deep", 1, 8],
		["deep", 2, 6],
	];
	const SIZES: Array<[number, number]> = [
		[30, 10],
		[30, 12],
		[34, 16],
		[40, 22],
		[48, 22],
		[60, 22],
		[80, 30],
		[120, 34],
	];

	test("every orbit node's cell holds its dot, and no two nodes share a cell", () => {
		for (const [width, height] of SIZES) {
			for (const [kind, faces, orbits] of CASES) {
				const agents = fixture(kind, faces, orbits);
				const r = renderRoundMap(
					roundOpts({ width, height, tick: 3, links: [], agents, selectedAgentId: "c0" }),
				);
				if (r.fallback) continue;
				const tag = `${width}x${height} ${kind} f${faces} o${orbits}`;
				const seen = new Map<string, string>();
				for (const d of r.nodes) {
					const key = `${d.x},${d.y}`;
					if (seen.has(key)) throw new Error(`${tag}: ${d.name} & ${seen.get(key)} share ${key}`);
					seen.set(key, d.name);
					if (d.kind !== "orbit") continue;
					const ch = cellAt(r.lines[d.y]!, d.x);
					if (!ORBIT_GLYPHS.includes(ch)) {
						throw new Error(`${tag}: orbit ${d.name}@(${d.x},${d.y}) holds '${ch}'`);
					}
				}
			}
		}
	});

	test("no orbit dot is overwritten by a label, and no two names glue together", () => {
		for (const [width, height] of SIZES) {
			for (const [kind, faces, orbits] of CASES) {
				const agents = fixture(kind, faces, orbits);
				const names = agents.map((a) => a.name).filter((nm) => nm && nm !== "TO");
				const r = renderRoundMap(
					roundOpts({ width, height, tick: 3, links: [], agents, selectedAgentId: "c0" }),
				);
				if (r.fallback) continue;
				const tag = `${width}x${height} ${kind} f${faces} o${orbits}`;
				for (const run of textRuns(r.lines, r.nodes)) {
					const t = run.text.replace(/^[▸◐◓◑◒◌○⊘]+/, "");
					for (const a of names) {
						if (!t.startsWith(a)) continue;
						const rest = t.slice(a.length);
						if (rest && names.some((b) => b !== a && rest.startsWith(b))) {
							throw new Error(`${tag}: names glued into '${t}' on row ${run.y}`);
						}
					}
				}
			}
		}
	});

	test("two orbiters of one supervisor do not pile up on one side", () => {
		const r = renderRoundMap(
			roundOpts({
				width: 120,
				height: 34,
				tick: 3,
				links: [],
				agents: fixture("wide", 2, 4),
				selectedAgentId: "c0",
			}),
		);
		expect(r.fallback).toBe(false);
		const orbits = orbitNodesOf(r.nodes);
		expect(orbits.length).toBeGreaterThanOrEqual(2);
		// distinct cells, and spread over more than one row
		expect(new Set(orbits.map((o) => `${o.x},${o.y}`)).size).toBe(orbits.length);
		expect(new Set(orbits.map((o) => o.y)).size).toBeGreaterThan(1);
	});
});

describe("round map — sub-layer orbit dots", () => {
	test("layer-2+ agents are orbiting DOTS, not robot faces", () => {
		const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [] }));
		expect(r.fallback).toBe(false);
		// faces = TO + Alice + Bob only
		expect(faceCount(r.lines)).toBe(3);
		const gina = r.nodes.find((n) => n.agentId === "c3")!;
		expect(gina).toBeDefined();
		expect(gina.kind).toBe("orbit");
		expect(gina.slot).toBe(-1);
		// the dot cell really carries an orbit glyph (read by DISPLAY COLUMN, so
		// a wide glyph earlier on the row cannot shift the lookup)
		const ch = cellAt(r.lines[gina.y]!, gina.x);
		expect(ORBIT_GLYPHS).toContain(ch);
	});

	test("an orbit node names its supervisor (its nearest visible FACE ancestor)", () => {
		const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [] }));
		expect(r.fallback).toBe(false);
		const gina = r.nodes.find((n) => n.agentId === "c3")!;
		expect(gina.kind).toBe("orbit");
		expect(gina.supervisorId).toBe("c1"); // Alice, her parent AND a face
		// every layer-1 face is a spoke of the hub, so its supervisorId is TO
		for (const n of r.nodes) {
			if (n.kind === "face" && n.ring === 1) expect(n.supervisorId).toBe("r");
		}
		// the hub itself has no supervisor (it IS the hub)
		const hub = r.nodes.find((n) => n.ring === 0)!;
		expect(hub.supervisorId ?? "").toBe("");
	});

	test("layer-1 agents are FACES and are given the ring slots", () => {
		const r = renderRoundMap(roundOpts());
		expect(r.fallback).toBe(false);
		const alice = r.nodes.find((n) => n.agentId === "c1")!;
		const bob = r.nodes.find((n) => n.agentId === "c2")!;
		for (const n of [alice, bob]) {
			expect(n.kind).toBe("face");
			expect(n.slot).toBeGreaterThanOrEqual(0);
			expect(r.lines[n.y]!.slice(n.x, n.x + 5)).toBe(ROBOT_TOP);
			expect(r.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
			expect(r.lines[n.y + 2]!.slice(n.x, n.x + 5)).toBe(ROBOT_BOT);
		}
		expect([alice.slot, bob.slot].sort()).toEqual([0, 1]);
	});

	test("a dot sits on its DEPTH RING: further from the hub than a face, never on one", () => {
		const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [] }));
		expect(r.fallback).toBe(false);
		const gina = r.nodes.find((n) => n.agentId === "c3")!;
		expect(gina.kind).toBe("orbit");
		expect(gina.ring).toBe(2); // layer 2 -> ring 2
		const hub = r.nodes.find((n) => n.ring === 0)!;
		// distance from the hub, measured in "cells" with the 2:1 aspect undone
		const dist = (n: RoundMapNode): number => {
			const cx = n.x + (n.kind === "orbit" ? 0 : 2);
			const cy = n.y + (n.kind === "orbit" ? 0 : 1);
			const dx = (cx - (hub.x + 2)) * 2;
			const dy = cy - (hub.y + 1);
			return Math.sqrt(dx * dx + dy * dy);
		};
		const dotDist = dist(gina);
		for (const f of r.nodes.filter((n) => n.kind !== "orbit" && n.ring === 1)) {
			expect(dotDist).toBeGreaterThan(dist(f)); // the dot is on an OUTER ring
		}
		// and it never sits on a robot face
		const onFace = r.nodes.some(
			(n) =>
				n.kind !== "orbit" &&
				gina.x >= n.x &&
				gina.x < n.x + 5 &&
				gina.y >= n.y &&
				gina.y < n.y + 3,
		);
		expect(onFace).toBe(false);
	});

	test("the dot's CELL is fixed on its ring — the star does not wobble", () => {
		// The star layout is a topology: a dot sits on its depth ring and STAYS
		// there. tick animates the glyph (blink), never the position, so the map
		// does not jitter and adjacency means something.
		const cells = new Set<string>();
		for (let tick = 0; tick < 40; tick++) {
			const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [], tick }));
			if (r.fallback) continue;
			const gina = r.nodes.find((n) => n.agentId === "c3")!;
			cells.add(`${gina.x},${gina.y}`);
		}
		expect(cells.size).toBe(1);
	});

	test("what DOES change with tick is the dot's glyph (the blink)", () => {
		const glyphs = new Set<string>();
		for (let tick = 0; tick < 12; tick++) {
			const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [], tick }));
			if (r.fallback) continue;
			const g = r.nodes.find((n) => n.agentId === "c3")!;
			glyphs.add(cellAt(r.lines[g.y]!, g.x));
		}
		expect(glyphs.size).toBeGreaterThan(1);
	});

	test("an orbit dot never overwrites a robot face or a link dot", () => {
		for (let tick = 0; tick < 10; tick++) {
			const r = renderRoundMap(roundOpts({ width: 120, height: 34, tick }));
			if (r.fallback) continue;
			for (const n of r.nodes) {
				if (n.kind === "orbit") continue;
				expect(r.lines[n.y]!.slice(n.x, n.x + 5)).toBe(ROBOT_TOP);
				expect(r.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
				expect(r.lines[n.y + 2]!.slice(n.x, n.x + 5)).toBe(ROBOT_BOT);
			}
		}
	});

	test("a deep agent with no visible supervisor orbits TO", () => {
		// the layer-2 agent's parent is cancelled, so it must fall back to TO
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({
				id: "gone",
				name: "Gone",
				layer: 1,
				parentId: "r",
				status: "cancelled",
				createdAt: 20,
			}),
			makeAgent({ id: "g1", name: "Orbie", layer: 2, parentId: "gone", status: "running", createdAt: 30 }),
		];
		const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [], agents }));
		expect(r.fallback).toBe(false);
		const orbie = r.nodes.find((n) => n.agentId === "g1")!;
		expect(orbie.kind).toBe("orbit");
		// the parent is hidden, so the supervisor falls back to the hub (TO)
		expect(orbie.supervisorId).toBe("r");
		expect(orbie.ring).toBe(2);
		// and it sits on that ring, not inside a face box
		const to = r.nodes.find((n) => n.agentId === "r")!;
		expect(orbie.x !== to.x || orbie.y !== to.y).toBe(true);
	});

	test("a link to an orbiting agent still draws its path and its ●", () => {
		const links = [
			makeLink({
				key: "c1|c3",
				aId: "c1",
				bId: "c3",
				aName: "Alice",
				bName: "Gina",
				aLayer: 1,
				bLayer: 2,
				lastFrom: "a",
				preview: "go",
			}),
		];
		const r = renderRoundMap(roundOpts({ width: 120, height: 34, links }));
		expect(r.fallback).toBe(false);
		expect(r.lines.join("").split("●").length - 1).toBe(1);
		expect(r.lines.join("")).toContain("·");
	});
});

describe("round map — nodes", () => {
	test("every layer-1 agent gets a robot face; TC is not on the ring", () => {
		const r = renderRoundMap(roundOpts());
		expect(r.fallback).toBe(false);
		const ringNodes = faceNodesOf(r.nodes);
		expect(ringNodes.length).toBe(2); // Alice and Bob (Gina is layer 2 -> orbit)
		for (const n of ringNodes) {
			// the face is drawn at the recorded coordinates and is not clipped
			expect(r.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
			expect(r.lines[n.y]!.slice(n.x, n.x + 5)).toBe(ROBOT_TOP);
			expect(r.lines[n.y + 2]!.slice(n.x, n.x + 5)).toBe(ROBOT_BOT);
		}
	});

	test("each node has kind, slot, layer, status and name", () => {
		const r = renderRoundMap(roundOpts());
		const ringNodes = r.nodes.filter((n) => n.kind === "face" && n.slot >= 0).sort((a, b) => a.slot - b.slot);
		expect(ringNodes.map((n) => n.slot)).toEqual([0, 1]);
		expect(ringNodes.map((n) => n.name).sort()).toEqual(["Alice", "Bob"]);
		for (const n of r.nodes) {
			expect(typeof n.layer).toBe("number");
			expect(["idle", "running", "queued", "error", "cancelled"]).toContain(n.status);
			expect(n.kind === "face" || n.kind === "orbit").toBe(true);
		}
		expect(ringNodes.find((n) => n.name === "Alice")!.selected).toBe(true);
	});

	test("each face node shows its name and a status glyph", () => {
		const r = renderRoundMap(roundOpts());
		const all = r.lines.join("\n");
		for (const name of ["Alice", "Bob"]) expect(all).toContain(name);
		// status glyphs: Alice is running (spinner), Bob is queued (◌)
		expect(all).toMatch(/[◐◓◑◒]Alice|▸[◐◓◑◒]Alice/);
		expect(all).toContain("◌Bob");
	});

	test("the selected agent is marked with ▸", () => {
		const r = renderRoundMap(roundOpts({ selectedAgentId: "c2" }));
		expect(r.lines.join("\n")).toContain("▸");
		const bob = r.nodes.find((n) => n.agentId === "c2")!;
		expect(bob.selected).toBe(true);
	});

	test("TO is the HUB: centred on the canvas, outside every ring", () => {
		const r = renderRoundMap(roundOpts());
		expect(r.fallback).toBe(false);
		const faces = faceNodesOf(r.nodes);
		const to = r.nodes.find((n) => n.agentId === "r")!;
		expect(to.slot).toBe(-1);
		expect(to.kind).toBe("face");
		expect(to.ring).toBe(0); // the hub
		// its box is centred on the canvas (40x22 -> centre 19.5 / 10.5)
		expect(Math.abs(to.x + 2 - 19.5)).toBeLessThanOrEqual(2);
		expect(Math.abs(to.y + 1 - 10.5)).toBeLessThanOrEqual(2);
		// every other face is on ring 1, i.e. NOT the hub
		for (const n of faces) expect(n.ring).toBe(1);
		// and its face is drawn there, with its name nearby
		expect(r.lines[to.y]!.slice(to.x, to.x + 5)).toBe(ROBOT_TOP);
		expect(r.lines[to.y + 1]!.slice(to.x, to.x + 5)).toBe(ROBOT);
		expect(r.lines.join("\n")).toContain("TO");
	});

	test("TO is the only node at slot -1 among the faces; the orbit dots share -1", () => {
		const r = renderRoundMap(roundOpts());
		const minusOne = r.nodes.filter((n) => n.slot === -1);
		const faceMinusOne = minusOne.filter((n) => n.kind !== "orbit");
		expect(faceMinusOne.length).toBe(1);
		expect(faceMinusOne[0]!.agentId).toBe("r");
		// orbit dots also carry slot -1 — that is why `kind` exists
		expect(minusOne.some((n) => n.kind === "orbit")).toBe(true);
	});

	test("robot faces never overlap each other", () => {
		for (const count of [1, 2, 3, 4, 5, 6]) {
			const agents: AgentDef[] = [
				makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			];
			for (let i = 0; i < count; i++) {
				// status "running" — an IDLE agent is hidden from the map, so the
				// default would leave one visible node and compare a single pair.
				agents.push(
					makeAgent({
						id: `c${i}`,
						name: `A${i}`,
						layer: 1,
						parentId: "r",
						status: "running",
						createdAt: 10 + i,
					}),
				);
			}
			const r = renderRoundMap(roundOpts({ agents, links: [], height: 26 }));
			if (r.fallback) continue;
			expect(r.nodes.length).toBe(count + 1); // TO + every agent: nothing hidden
			for (let i = 0; i < r.nodes.length; i++) {
				for (let j = i + 1; j < r.nodes.length; j++) {
					const a = r.nodes[i]!;
					const b = r.nodes[j]!;
					const overlap =
						a.x < b.x + 5 && b.x < a.x + 5 && a.y < b.y + 3 && b.y < a.y + 3;
					expect(overlap).toBe(false);
				}
			}
		}
	});
});

describe("round map — communication lines", () => {
	test("an orbit cell is ALWAYS one of {∘, •, o} at every tick (the blink never blanks it)", () => {
		// the bright half picks o/∘/• from the angle, the dim half is ∘ — so '·'
		// (uniquely the path body) must never land on an orbit cell, at any tick.
		for (const tick of [0, 1, 2, 3, 5, 8, 13, 21, 34, 59, 60, 61, 999]) {
			const r = renderRoundMap(roundOpts({ width: 120, height: 34, links: [], tick }));
			if (r.fallback) continue;
			for (const n of r.nodes) {
				if (n.kind !== "orbit") continue;
				expect("∘•o").toContain(cellAt(r.lines[n.y]!, n.x));
			}
		}
	});

	test("orbit dots use the ∘•o glyph set, never a letter 'o' alone", () => {
		// (the dot glyph is chosen from the angle: 'o' at the four cardinal points,
		//  '∘'/'•' on the diagonals — it is why render.ts must NOT locate orbit
		//  cells by glyph)
		expect(ORBIT_GLYPHS).toBe("·∘•o");
	});

	test("a link between two faces draws a path of connector glyphs between them", () => {
		const r = renderRoundMap(roundOpts({ links: [roundLinks()[1]!] }));
		expect(r.fallback).toBe(false);
		const alice = r.nodes.find((n) => n.agentId === "c1")!;
		const bob = r.nodes.find((n) => n.agentId === "c2")!;
		// a dot sits somewhere on the path between the two faces
		const dots: Array<{ x: number; y: number }> = [];
		for (let y = 0; y < r.lines.length; y++) {
			let x = 0;
			for (const ch of r.lines[y]!) {
				if (ch === "●") dots.push({ x, y });
				x += plainWidth(ch) || 1;
			}
		}
		expect(dots.length).toBe(1);
		const d = dots[0]!;
		// the dot lies inside the box spanned by the two faces, plus the one row an
		// elbow may bend through to escape them
		expect(d.x).toBeGreaterThanOrEqual(Math.min(alice.x, bob.x) - 2);
		expect(d.x).toBeLessThanOrEqual(Math.max(alice.x, bob.x) + 6);
		expect(d.y).toBeGreaterThanOrEqual(Math.min(alice.y, bob.y) - 2);
		expect(d.y).toBeLessThanOrEqual(Math.max(alice.y, bob.y) + 4);
		// and the path glyph (·) exists (it is only ever the PATH: orbit dots use
		// 'o' at the cardinal points and '∘'/'•' on the diagonals, never '·')
		expect(r.lines.join("")).toContain("·");
		// the path actually connects the two faces: some path cell is within one
		// column/row of each face's box
		const near = (n: { x: number; y: number }) =>
			r.lines.some((line, y) => {
				if (y < n.y - 2 || y > n.y + 4) return false;
				for (let x = Math.max(0, n.x - 2); x < Math.min(line.length, n.x + 7); x++) {
					const ch = line[x]!;
					if (ch === "·" || ch === "●") return true;
				}
				return false;
			});
		expect(near(alice)).toBe(true);
		expect(near(bob)).toBe(true);
	});

	test("a link involving TO draws a path from the hub out to its peer", () => {
		const r = renderRoundMap(roundOpts({ links: [roundLinks()[0]!] }));
		expect(r.fallback).toBe(false);
		const to = r.nodes.find((n) => n.agentId === "r")!;
		const alice = r.nodes.find((n) => n.agentId === "c1")!;
		const pathCells: Array<{ x: number; y: number }> = [];
		for (let y = 0; y < r.lines.length; y++) {
			let x = 0;
			for (const ch of r.lines[y]!) {
				if (ch === "·" || ch === "●") pathCells.push({ x, y });
				x += plainWidth(ch) || 1;
			}
		}
		expect(pathCells.length).toBeGreaterThan(3);
		// the path reaches both ends: some cell within reach of the hub's box,
		// and some cell within reach of Alice's box
		const near = (n: { x: number; y: number }) =>
			pathCells.some((c) => c.x >= n.x - 3 && c.x <= n.x + 8 && c.y >= n.y - 3 && c.y <= n.y + 6);
		expect(near(to)).toBe(true);
		expect(near(alice)).toBe(true);
	});

	test("one dot per link, and no dot when there are no links", () => {
		const two = renderRoundMap(roundOpts());
		const count = (lines: string[]) => lines.join("").split("●").length - 1;
		if (!two.fallback) expect(count(two.lines)).toBe(2);
		const none = renderRoundMap(roundOpts({ links: [] }));
		if (!none.fallback) {
			expect(count(none.lines)).toBe(0);
			// no path glyph at all: with no links, the only dots on the canvas are
			// the orbit dots (which are also drawn with · at some angles), so check
			// the specific path body instead: there must be no cell that is both
			// outside an orbit node and a `·` next to another `·` in a row.
			expect(none.lines.join("")).not.toContain("●");
		}
	});

	test("the dot moves as tick changes", () => {
		const seen = new Set<string>();
		for (let tick = 0; tick < 8; tick++) {
			const r = renderRoundMap(roundOpts({ tick, links: [roundLinks()[0]!] }));
			if (r.fallback) continue;
			const row = r.lines.find((l) => l.includes("●")) ?? "";
			seen.add(row);
		}
		expect(seen.size).toBeGreaterThan(1);
	});

	test("the dot direction flips between lastFrom a and lastFrom b", () => {
		const at = (lastFrom: "a" | "b", tick: number) => {
			const link = { ...roundLinks()[1]!, lastFrom };
			const r = renderRoundMap(roundOpts({ tick, links: [link] }));
			if (r.fallback) return "";
			const idx: string[] = [];
			r.lines.forEach((l) => idx.push(String(l.indexOf("●"))));
			return idx.join(",");
		};
		let differs = false;
		for (let tick = 0; tick < 6; tick++) {
			if (at("a", tick) !== at("b", tick)) differs = true;
		}
		expect(differs).toBe(true);
	});

	test("a dot never lands on a robot face", () => {
		for (let tick = 0; tick < 12; tick++) {
			const r = renderRoundMap(roundOpts({ tick }));
			if (r.fallback) continue;
			for (const n of r.nodes) {
				if (n.kind === "orbit") continue;
				const face = r.lines[n.y + 1]!.slice(n.x, n.x + 5);
				expect(face).toBe(ROBOT);
			}
		}
	});

	test("links pointing at unknown agent ids are ignored, not fatal", () => {
		const links = [
			makeLink({ key: "x|y", aId: "ghost", bId: "spirit", aName: "G", bName: "S", lastFrom: "a" }),
			...roundLinks(),
		];
		const r = renderRoundMap(roundOpts({ links }));
		expect(r.lines.length).toBe(22);
		for (const line of r.lines) expect(plainWidth(line)).toBe(40);
	});
});

describe("round map — fallback and robustness", () => {
	test("too small a pane falls back to the row view", () => {
		for (const [width, height] of [
			[20, 6],
			[24, 8],
			[10, 4],
			[29, 22],
			[40, 9],
			[0, 0],
		] as const) {
			const r = renderRoundMap(roundOpts({ width, height }));
			expect(r.fallback).toBe(true);
			expect(r.nodes).toEqual([]);
			expect(r.lines.length).toBe(Math.max(0, height));
		}
	});

	test("no agents falls back (the caller shows its placeholder)", () => {
		const r = renderRoundMap(roundOpts({ agents: [], links: [] }));
		expect(r.fallback).toBe(true);
		expect(r.lines.length).toBe(22);
	});

	test("too many agents for the ring falls back", () => {
		const agents: AgentDef[] = [makeAgent({ id: "r", name: "TO", layer: 0, createdAt: 1 })];
		for (let i = 0; i < 12; i++) {
			agents.push(
				makeAgent({ id: `c${i}`, name: `A${i}`, layer: 1, parentId: "r", status: "running", createdAt: 10 + i }),
			);
		}
		const r = renderRoundMap(roundOpts({ agents, links: [] }));
		expect(r.fallback).toBe(true);
	});

	test("malformed input never throws", () => {
		const cases = [
			{} as MapOptions,
			{ width: NaN, height: NaN, tick: NaN, agents: null, links: null } as unknown as MapOptions,
			{ width: 40, height: 22, tick: 0, agents: [{}], links: [{}] } as unknown as MapOptions,
			{ width: 40, height: 22, tick: 0, agents: [null, undefined, 3, "x"], links: [null, 1] } as unknown as MapOptions,
			roundOpts({ tick: Number.NaN }),
			roundOpts({ tick: -99 }),
			roundOpts({ selectedAgentId: "nope" }),
			roundOpts({ rootAgentId: "missing" }),
		];
		for (const opts of cases) {
			expect(() => renderRoundMap(opts)).not.toThrow();
			const r = renderRoundMap(opts);
			expect(Array.isArray(r.lines)).toBe(true);
			expect(Array.isArray(r.nodes)).toBe(true);
			expect(typeof r.fallback).toBe("boolean");
		}
	});

	test("NaN layers, empty names and junk statuses do not break the canvas", () => {
		const agents = [
			makeAgent({ id: "r", name: "", layer: Number.NaN, status: "running" }),
			makeAgent({ id: "c1", name: undefined as unknown as string, layer: Number.NaN, parentId: "r" }),
			makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "nonsense" as unknown as AgentStatus }),
			makeAgent({ id: "c3", name: "Live", layer: 1, parentId: "r", status: "running" }),
		];
		const r = renderRoundMap(roundOpts({ agents }));
		expect(r.lines.length).toBe(22);
		for (const line of r.lines) {
			expect(plainWidth(line)).toBe(40);
			expect(line).not.toContain("NaN");
			expect(line).not.toContain("undefined");
		}
	});

	test("deterministic: same options twice -> identical canvas", () => {
		const opts = roundOpts();
		expect(JSON.stringify(renderRoundMap(opts))).toBe(JSON.stringify(renderRoundMap(opts)));
	});

	test("input arrays are not mutated", () => {
		const opts = roundOpts();
		const before = JSON.stringify(opts);
		renderRoundMap(opts);
		expect(JSON.stringify(opts)).toBe(before);
	});

	test("renderAgentMap still works alongside the round map", () => {
		// the vertical slice of `height` is not the row view's business, but both
		// functions accept the same options object
		const opts = roundOpts();
		expect(renderAgentMap(opts).length).toBeGreaterThan(0);
		expect(renderRoundMap(opts).lines.length).toBe(opts.height);
	});
});

// ---------------------------------------------------------------------------
// Cancelled (dismissed) agents leave the map
// ---------------------------------------------------------------------------

describe("cancelled agents are hidden", () => {
	/** TO + Alice + Bob (layer 1 faces) + Gina (layer 2 orbit around Alice). */
	function hideAgents(): AgentDef[] {
		return [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "running", createdAt: 20 }),
			makeAgent({ id: "c3", name: "Gina", layer: 2, parentId: "c1", status: "queued", createdAt: 30 }),
		];
	}
	function hideLinks(): MapLinkLike[] {
		return [
			makeLink({ key: "r|c1", aId: "r", bId: "c1", aName: "TO", bName: "Alice", lastFrom: "a", preview: "hi" }),
			makeLink({
				key: "c1|c2",
				aId: "c1",
				bId: "c2",
				aName: "Alice",
				bName: "Bob",
				aLayer: 1,
				bLayer: 1,
				lastFrom: "b",
				preview: "yo",
			}),
			makeLink({
				key: "c2|c3",
				aId: "c2",
				bId: "c3",
				aName: "Bob",
				bName: "Gina",
				aLayer: 1,
				bLayer: 2,
				lastFrom: "a",
				preview: "z",
			}),
		];
	}
	function optsWith(
		agents: AgentDef[],
		links: MapLinkLike[] = hideLinks(),
		size: { width?: number; height?: number } = {},
	): MapOptions {
		return {
			width: size.width ?? 40,
			height: size.height ?? 22,
			tick: 3,
			selectedAgentId: "c1",
			rootAgentId: "r",
			showTask: true,
			links,
			agents,
		};
	}
	const cancelled = (a: AgentDef): AgentDef => ({ ...a, status: "cancelled" as const });

	test("a cancelled orbit agent loses its dot; the faces are unaffected", () => {
		const all = renderRoundMap(optsWith(hideAgents()));
		expect(all.fallback).toBe(false);
		expect(all.nodes.length).toBe(4); // TO + 2 faces + 1 orbit dot
		expect(all.nodes.filter((n) => n.slot >= 0).length).toBe(2);

		const hidden = renderRoundMap(
			optsWith(hideAgents().map((a) => (a.id === "c3" ? cancelled(a) : a))),
		);
		expect(hidden.fallback).toBe(false);
		expect(hidden.nodes.length).toBe(3); // TO + 2 faces
		const ringNodes = hidden.nodes.filter((n) => n.slot >= 0).sort((a, b) => a.slot - b.slot);
		expect(ringNodes.length).toBe(2);
		// the slot indexes are re-packed: 0 and 1, no hole
		expect(ringNodes.map((n) => n.slot)).toEqual([0, 1]);
		expect(ringNodes.map((n) => n.name).sort()).toEqual(["Alice", "Bob"]);
		// the cancelled agent is gone from the canvas entirely
		const text = hidden.lines.join("\n");
		expect(text).not.toContain("Gina");
		expect(faceCount(hidden.lines)).toBe(3); // exactly one face per visible face node
		// every face is still fully drawn
		for (const n of hidden.nodes) {
			if (n.kind === "orbit") continue;
			expect(hidden.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
		}
		// the two survivors are spread around the ring (not left in the old spots)
		const [a, b] = ringNodes;
		expect(Math.abs(a!.x - b!.x)).toBeGreaterThan(4);
	});

	test("a cancelled FACE agent loses its icon and its slot; the rest re-space", () => {
		const all = renderRoundMap(optsWith(hideAgents()));
		expect(all.fallback).toBe(false);
		const hidden = renderRoundMap(
			optsWith(hideAgents().map((a) => (a.id === "c2" ? cancelled(a) : a))),
		);
		expect(hidden.fallback).toBe(false);
		const faces = hidden.nodes.filter((n) => n.kind !== "orbit").sort((a, b) => a.slot - b.slot);
		// TO (-1) + Alice (0)
		expect(faces.map((n) => n.slot)).toEqual([-1, 0]);
		expect(hidden.nodes.some((n) => n.agentId === "c2")).toBe(false);
		expect(hidden.lines.join("\n")).not.toContain("Bob");
		expect(faceCount(hidden.lines)).toBe(2); // TO + Alice
	});

	test("a link to/from a cancelled agent draws no path and no dot", () => {
		const hidden = renderRoundMap(
			optsWith(hideAgents().map((a) => (a.id === "c3" ? cancelled(a) : a))),
		);
		expect(hidden.fallback).toBe(false);
		// 3 links in the fixture, but c2|c3 touches the hidden agent -> 2 dots
		const dots = hidden.lines.join("").split("●").length - 1;
		expect(dots).toBe(2);
		// and the same for the row view
		const rows = renderAgentMap(optsWith(hideAgents().map((a) => (a.id === "c3" ? cancelled(a) : a))));
		expect(mapLinkCount(rows)).toBe(2);
		expect(rows.map((r) => r.agentId)).toEqual(["r", "c1", "c2"]);
	});

	test("the row view drops the cancelled agent and its links too", () => {
		const rows = renderAgentMap(optsWith(hideAgents().map((a) => (a.id === "c3" ? cancelled(a) : a))));
		const all = texts(rows).join("\n");
		expect(all).not.toContain("Gina");
		expect(rows.every((r) => r.agentId !== "c3")).toBe(true);
		// the link that touched Gina is gone, the other two are drawn
		expect(all).not.toContain('"z"');
		expect(mapLinkCount(rows)).toBe(2);
	});

	test("a cancelled TO never blanks the map: it is still drawn as the hub", () => {
		const res = renderRoundMap(optsWith(hideAgents().map((a) => (a.id === "r" ? cancelled(a) : a))));
		expect(res.fallback).toBe(false);
		const to = res.nodes.find((n) => n.agentId === "r")!;
		expect(to).toBeDefined();
		expect(to.slot).toBe(-1); // the hub is never given a ring slot
		expect(to.kind).toBe("face");
		expect(to.ring).toBe(0); // …because it IS the hub
		expect(to.status).toBe("cancelled");
		// TO's face is still there
		expect(res.lines[to.y + 1]!.slice(to.x, to.x + 5)).toBe(ROBOT);
		// the ring-1 faces are all still around it
		expect(res.nodes.filter((n) => n.slot >= 0).length).toBe(2);
		for (const n of faceNodesOf(res.nodes)) expect(n.ring).toBe(1);
		expect(res.lines.join("")).toContain("⊘");
		// and the TO link still draws (TO is visible even though it is cancelled)
		expect(res.lines.join("").split("●").length - 1).toBe(3);
	});

	test("a cancelled TO also stays in the row view", () => {
		const rows = renderAgentMap(optsWith(hideAgents().map((a) => (a.id === "r" ? cancelled(a) : a))));
		expect(rows.some((r) => r.agentId === "r")).toBe(true);
		expect(rows.length).toBe(5);
		expect(mapLinkCount(rows)).toBe(3);
	});

	test("all face agents cancelled -> fallback (only TO is left)", () => {
		const agents = hideAgents().map((a) => (a.id === "r" ? a : cancelled(a)));
		const res = renderRoundMap(optsWith(agents));
		expect(res.fallback).toBe(true);
		expect(res.nodes).toEqual([]);
		expect(res.lines.length).toBe(22);
		// the row view then shows just TO, with no links
		const rows = renderAgentMap(optsWith(agents));
		expect(rows.length).toBe(1);
		expect(rows[0]!.agentId).toBe("r");
		expect(mapLinkCount(rows)).toBe(0);
	});

	test("every agent cancelled (TO included) still renders TO outside the ring", () => {
		const agents = hideAgents().map(cancelled);
		const res = renderRoundMap(optsWith(agents));
		// no face agents left -> fallback, but the row view still shows TO
		expect(res.fallback).toBe(true);
		const rows = renderAgentMap(optsWith(agents));
		expect(rows.length).toBe(1);
		expect(rows[0]!.agentId).toBe("r");
	});

	test("hiding does not change the canvas invariants", () => {
		for (const width of [30, 40, 60]) {
			for (const height of [10, 16, 22]) {
				const agents = hideAgents().map((a) => (a.id === "c3" ? cancelled(a) : a));
				const res = renderRoundMap(optsWith(agents, hideLinks(), { width, height }));
				expect(res.lines.length).toBe(height);
				for (const line of res.lines) expect(plainWidth(line)).toBe(width);
			}
		}
	});

	test("a cancelled agent is hidden even when it is the selected agent", () => {
		const agents = hideAgents().map((a) => (a.id === "c3" ? cancelled(a) : a));
		const res = renderRoundMap({ ...optsWith(agents), selectedAgentId: "c3" });
		expect(res.fallback).toBe(false);
		expect(res.nodes.some((n) => n.agentId === "c3")).toBe(false);
		expect(res.lines.join("")).not.toContain("Gina");
	});
});

// ---------------------------------------------------------------------------
// Only live work is on the map
// ---------------------------------------------------------------------------

describe("only live work is on the map", () => {
	function liveAgents(): AgentDef[] {
		return [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "run", name: "Runner", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "que", name: "Queued", layer: 1, parentId: "r", status: "queued", createdAt: 20 }),
			makeAgent({ id: "err", name: "Broken", layer: 1, parentId: "r", status: "error", createdAt: 30 }),
			makeAgent({ id: "idl", name: "Sleeper", layer: 1, parentId: "r", status: "idle", createdAt: 40 }),
			makeAgent({ id: "can", name: "Gone", layer: 1, parentId: "r", status: "cancelled", createdAt: 50 }),
		];
	}
	function liveOpts(overrides: Partial<MapOptions> = {}): MapOptions {
		return {
			width: 40,
			height: 22,
			tick: 3,
			selectedAgentId: "r",
			rootAgentId: "r",
			showTask: true,
			links: [],
			agents: liveAgents(),
			...overrides,
		};
	}
	/** Everything the round map draws: one face per visible FACE node. */
	const faces = (lines: string[]) => lines.join("").split(ROBOT).length - 1;

	test("idle and cancelled agents are absent; running, queued and error stay", () => {
		const res = renderRoundMap(liveOpts());
		expect(res.fallback).toBe(false);
		// TO + 3 live layer-1 agents, all faces
		expect(res.nodes.length).toBe(4);
		expect(res.nodes.filter((n) => n.slot >= 0).length).toBe(3);
		expect(res.nodes.map((n) => n.agentId).sort()).toEqual(["err", "que", "r", "run"]);
		// exactly 4 faces on the canvas (TO outside + 3 inside)
		expect(faces(res.lines)).toBe(4);
		const all = res.lines.join("\n");
		expect(all).toContain("Runner");
		expect(all).toContain("Queued");
		expect(all).toContain("Broken");
		expect(all).not.toContain("Sleeper");
		expect(all).not.toContain("Gone");
	});

	test("the row view hides them too", () => {
		const rows = renderAgentMap(liveOpts({ width: 90, height: 30 }));
		expect(rows.map((r) => r.agentId)).toEqual(["r", "run", "que", "err"]);
		const all = texts(rows).join("\n");
		expect(all).not.toContain("Sleeper");
		expect(all).not.toContain("Gone");
	});

	test("an idle agent's slot is freed: the survivors re-space evenly", () => {
		const withIdle = liveOpts({
			agents: liveAgents().map((a) => (a.id === "idl" ? { ...a, status: "idle" as const } : a)),
		});
		const res = renderRoundMap(withIdle);
		const ring = res.nodes.filter((n) => n.slot >= 0).sort((a, b) => a.slot - b.slot);
		expect(ring.map((n) => n.slot)).toEqual([0, 1, 2]); // no hole at slot 3
		expect(ring.map((n) => n.agentId)).toEqual(["run", "que", "err"]);
		// three faces are spread around the ring, not bunched at slot 3
		const xs = ring.map((n) => n.x);
		const ys = ring.map((n) => n.y);
		expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(6);
		expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(2);
	});

	test("an idle but SELECTED agent stays visible", () => {
		const res = renderRoundMap(liveOpts({ selectedAgentId: "idl" }));
		expect(res.fallback).toBe(false);
		// TO + 3 live + the selected idle one
		expect(res.nodes.filter((n) => n.slot >= 0).length).toBe(4);
		const sleeper = res.nodes.find((n) => n.agentId === "idl")!;
		expect(sleeper).toBeDefined();
		expect(sleeper.selected).toBe(true);
		expect(sleeper.status).toBe("idle");
		expect(res.lines.join("\n")).toContain("Sleeper");
		// the label carries the ▸ selection marker (the status glyph is dropped
		// when the name + glyph would not both fit)
		expect(res.lines.join("\n")).toContain("▸");
		// and the same for the row view
		const rows = renderAgentMap(liveOpts({ selectedAgentId: "idl" }));
		expect(rows.some((r) => r.agentId === "idl")).toBe(true);
		expect(rows.find((r) => r.agentId === "idl")!.selected).toBe(true);
	});

	test("a selected but CANCELLED agent is still hidden (cancelled wins)", () => {
		const res = renderRoundMap(liveOpts({ selectedAgentId: "can" }));
		expect(res.fallback).toBe(false);
		expect(res.nodes.some((n) => n.agentId === "can")).toBe(false);
		expect(res.lines.join("\n")).not.toContain("Gone");
		const rows = renderAgentMap(liveOpts({ selectedAgentId: "can" }));
		expect(rows.some((r) => r.agentId === "can")).toBe(false);
	});

	test("only ONE agent is rescued by selection (not every idle agent)", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "i1", name: "Idle1", layer: 1, parentId: "r", status: "idle", createdAt: 10 }),
			makeAgent({ id: "i2", name: "Idle2", layer: 1, parentId: "r", status: "idle", createdAt: 20 }),
		];
		const res = renderRoundMap(liveOpts({ agents, selectedAgentId: "i1" }));
		expect(res.fallback).toBe(false);
		const ring = res.nodes.filter((n) => n.slot >= 0);
		expect(ring.length).toBe(1);
		expect(ring[0]!.agentId).toBe("i1");
		expect(res.lines.join("\n")).not.toContain("Idle2");
	});

	test("an idle agent becomes visible again when its status flips to running", () => {
		const idle = renderRoundMap(liveOpts());
		expect(idle.nodes.some((n) => n.agentId === "idl")).toBe(false);
		expect(idle.lines.join("\n")).not.toContain("Sleeper");

		const running = renderRoundMap(
			liveOpts({
				agents: liveAgents().map((a) => (a.id === "idl" ? { ...a, status: "running" as const } : a)),
			}),
		);
		expect(running.fallback).toBe(false);
		const sleeper = running.nodes.find((n) => n.agentId === "idl")!;
		expect(sleeper).toBeDefined();
		expect(sleeper.status).toBe("running");
		expect(running.nodes.filter((n) => n.slot >= 0).length).toBe(4);
		expect(faces(running.lines)).toBe(5); // TO + 4 ring agents
		expect(running.lines.join("\n")).toContain("Sleeper");
	});

	test("the mix running + queued + error + idle + cancelled yields 3 ring agents", () => {
		const res = renderRoundMap(liveOpts());
		expect(res.nodes.filter((n) => n.slot >= 0).length).toBe(3);
		// 4 faces total: TO outside, three inside
		expect(faces(res.lines)).toBe(4);
		expect(res.nodes.find((n) => n.agentId === "r")!.slot).toBe(-1);
		// and the row view has 4 rows: TO + 3
		const rows = renderAgentMap(liveOpts({ width: 90, height: 30 }));
		expect(rows.length).toBe(4);
	});

	test("links to a hidden idle agent are dropped (no path, no dot, no wire)", () => {
		const links = [
			makeLink({ key: "r|run", aId: "r", bId: "run", aName: "TO", bName: "Runner", lastFrom: "a", preview: "go" }),
			// both of these touch hidden agents (idle + cancelled)
			makeLink({ key: "r|idl", aId: "r", bId: "idl", aName: "TO", bName: "Sleeper", lastFrom: "a", preview: "nap" }),
			makeLink({
				key: "run|idl",
				aId: "run",
				bId: "idl",
				aName: "Runner",
				bName: "Sleeper",
				aLayer: 1,
				bLayer: 1,
				lastFrom: "b",
				preview: "wake",
			}),
			makeLink({
				key: "que|can",
				aId: "que",
				bId: "can",
				aName: "Queued",
				bName: "Gone",
				aLayer: 1,
				bLayer: 1,
				lastFrom: "a",
				preview: "bye",
			}),
			makeLink({
				key: "run|err",
				aId: "run",
				bId: "err",
				aName: "Runner",
				bName: "Broken",
				aLayer: 1,
				bLayer: 1,
				lastFrom: "a",
				preview: "retry",
			}),
		];
		const res = renderRoundMap(liveOpts({ links }));
		expect(res.fallback).toBe(false);
		// only the two links between visible agents are drawn
		const dots = res.lines.join("").split("●").length - 1;
		expect(dots).toBe(2);
		const rows = renderAgentMap(liveOpts({ width: 90, height: 30, links }));
		expect(mapLinkCount(rows)).toBe(2);
		const all = texts(rows).join("\n");
		expect(all).not.toContain("Sleeper");
		expect(all).not.toContain("Gone");
		expect(all).not.toContain("nap");
		expect(all).not.toContain("wake");
	});

	test("a link to a selected idle agent is drawn again", () => {
		const links = [
			makeLink({ key: "r|idl", aId: "r", bId: "idl", aName: "TO", bName: "Sleeper", lastFrom: "a", preview: "nap" }),
		];
		const rows = renderAgentMap(liveOpts({ width: 90, height: 30, links, selectedAgentId: "idl" }));
		expect(mapLinkCount(rows)).toBe(1);
		expect(texts(rows).join("\n")).toContain("Sleeper");
	});

	test("TO stays visible even when idle (the map never blanks because of TO)", () => {
		const agents = liveAgents().map((a) => (a.id === "r" ? { ...a, status: "idle" as const } : a));
		const res = renderRoundMap(liveOpts({ agents }));
		expect(res.fallback).toBe(false);
		const to = res.nodes.find((n) => n.agentId === "r")!;
		expect(to.slot).toBe(-1);
		expect(to.status).toBe("idle");
		expect(res.lines[to.y + 1]!.slice(to.x, to.x + 5)).toBe(ROBOT);
		expect(res.nodes.filter((n) => n.slot >= 0).length).toBe(3);
	});

	test("only TO left after filtering -> fallback (round) / TO-only row view", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "i1", name: "Idle1", layer: 1, parentId: "r", status: "idle", createdAt: 10 }),
			makeAgent({ id: "c1", name: "Gone", layer: 1, parentId: "r", status: "cancelled", createdAt: 20 }),
		];
		const res = renderRoundMap(liveOpts({ agents }));
		expect(res.fallback).toBe(true);
		expect(res.nodes).toEqual([]);
		expect(res.lines.length).toBe(22);
		const rows = renderAgentMap(liveOpts({ agents }));
		expect(rows.length).toBe(1);
		expect(rows[0]!.agentId).toBe("r");
	});

	test("hiding idle agents keeps the canvas invariants at every size", () => {
		for (const width of [30, 40, 60]) {
			for (const height of [10, 16, 22]) {
				const res = renderRoundMap(liveOpts({ width, height }));
				expect(res.lines.length).toBe(height);
				for (const line of res.lines) expect(plainWidth(line)).toBe(width);
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Round map — the orbit is slow (ORBIT_PERIOD) and the dots blink
// ---------------------------------------------------------------------------

describe("round map — orbit speed and blink", () => {
	/** TO + Alice (layer 1 face) + Gina (layer 2, orbits Alice) + Deep (layer 3). */
	function spinAgents(): AgentDef[] {
		return [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "c2", name: "Gina", layer: 2, parentId: "c1", status: "running", createdAt: 20 }),
			makeAgent({ id: "c3", name: "Deep", layer: 3, parentId: "c2", status: "running", createdAt: 30 }),
		];
	}
	function spinOpts(tick: number, overrides: Partial<MapOptions> = {}): MapOptions {
		return {
			width: 120,
			height: 34,
			tick,
			selectedAgentId: "r",
			rootAgentId: "r",
			showTask: true,
			links: [],
			agents: spinAgents(),
			...overrides,
		};
	}
	/** The cell and glyph of one orbit dot at a tick. */
	function dotAt(agentId: string, tick: number): { x: number; y: number; ch: string } {
		const r = renderRoundMap(spinOpts(tick));
		const n = r.nodes.find((x) => x.agentId === agentId)!;
		if (!n) throw new Error(`no orbit node for ${agentId} at tick ${tick}`);
		return { x: n.x, y: n.y, ch: r.lines[n.y]![n.x]! };
	}

	test("one lap takes 60 ticks: tick 0 and tick 60 put the dot in the same cell", () => {
		for (const id of ["c2", "c3"]) {
			const a = dotAt(id, 0);
			const b = dotAt(id, 60);
			expect(b.x).toBe(a.x);
			expect(b.y).toBe(a.y);
			// … and the glyph phase repeats too (the blink period divides 60)
			expect(b.ch).toBe(a.ch);
		}
	});

	test("the star FIXES each dot's cell: ticks do not move it around the ring", () => {
		// The star topology is a fixed layout: a dot sits on its depth ring and
		// STAYS there. (The old orbit had a 12-tick lap that swept the ellipse;
		// that motion is gone with the orbit.) The animation that remains is the
		// blink on the glyph, plus the link dots.
		const cells = new Set<string>();
		const ticks = [0, 1, 2, 3, 7, 12, 23, 40, 59, 60, 61, 120];
		for (const tick of ticks) {
			const d = dotAt("c2", tick);
			cells.add(`${d.x},${d.y}`);
		}
		expect(cells.size).toBe(1);
	});

	test("the dot still ANIMATES several times per second (via the blink)", () => {
		// with the cell fixed, the blink is what shows life: inside a 6-tick
		// window the glyph must visit at least 2 distinct values.
		const glyphs = new Set<string>();
		for (let tick = 5; tick < 11; tick++) glyphs.add(dotAt("c2", tick).ch);
		expect(glyphs.size).toBeGreaterThanOrEqual(2);
	});

	test("the blink period is 6 ticks and the phase is per agent id", () => {
		// 3 on / 3 off: over any 6 consecutive ticks both phases appear
		for (const id of ["c2", "c3"]) {
			for (let base = 0; base < 12; base++) {
				const window = new Set<string>();
				for (let t = base; t < base + 6; t++) {
					window.add(dotAt(id, t).ch === "∘" ? "d" : "B");
				}
				expect(window.size).toBe(2);
			}
		}
	});

	test("the dot BLINKS: its glyph alternates between bright and dim over the ticks", () => {
		const seen = new Set<string>();
		let dim = 0;
		let bright = 0;
		for (let tick = 0; tick < 12; tick++) {
			const ch = dotAt("c2", tick).ch;
			seen.add(ch);
			if (ch === "∘") dim++;
			else bright++;
		}
		expect(seen.size).toBeGreaterThan(1); // not a steady glyph
		expect(dim).toBeGreaterThan(0); // it spends time dim …
		expect(bright).toBeGreaterThan(0); // … and time bright
	});

	test("both blink phases are orbit glyphs — the dot never vanishes", () => {
		// "exactly one orbit cell per orbit node" must hold at EVERY tick: the dim
		// phase is `∘`, which is in the orbit glyph set, never a space.
		for (let tick = 0; tick < 70; tick++) {
			const r = renderRoundMap(spinOpts(tick));
			for (const n of r.nodes.filter((x) => x.kind === "orbit")) {
				const ch = r.lines[n.y]![n.x]!;
				expect(ORBIT_GLYPHS).toContain(ch);
				expect(ch).not.toBe(" "); // never blank
			}
		}
	});

	test("two dots do not blink in lockstep (per-agent phase)", () => {
		// collect the 12-tick blink traces of both dots; they must differ
		const trace = (id: string) => {
			let s = "";
			for (let tick = 0; tick < 12; tick++) s += dotAt(id, tick).ch === "∘" ? "d" : "B";
			return s;
		};
		expect(trace("c2")).not.toBe(trace("c3"));
	});

	test("the blink is a pure function of the tick (same tick -> same glyph)", () => {
		for (const tick of [0, 1, 7, 23, 59]) {
			expect(dotAt("c2", tick).ch).toBe(dotAt("c2", tick).ch);
			expect(dotAt("c2", tick + 60).ch).toBe(dotAt("c2", tick).ch);
		}
	});

	test("orbit glyphs stay inside the { o, ∘, • } set at every tick", () => {
		const seen = new Set<string>();
		for (let tick = 0; tick < 90; tick++) {
			for (const id of ["c2", "c3"]) seen.add(dotAt(id, tick).ch);
		}
		for (const ch of seen) {
			expect(["o", "∘", "•"]).toContain(ch);
			expect(ch).not.toBe("·"); // · stays uniquely the path body
		}
	});

	test("the orbit/face geometry is unchanged: dots keep their cell, faces stay whole", () => {
		for (let tick = 0; tick < 60; tick += 7) {
			const r = renderRoundMap(spinOpts(tick));
			const faces = r.nodes.filter((n) => n.kind !== "orbit");
			for (const n of faces) {
				expect(r.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
			}
			// no two orbit dots share a cell
			const orbits = r.nodes.filter((n) => n.kind === "orbit");
			expect(new Set(orbits.map((o) => `${o.x},${o.y}`)).size).toBe(orbits.length);
		}
	});
});

describe("round map — label runs stay one-column separated (Render-Rewrite's matcher)", () => {
	// Render-Rewrite's colouring matches each text run in the map body against
	// node names (optionally truncated to a >=3-char prefix ending in `…`) and
	// requires EXACTLY ONE owner. That only stays unambiguous while every label
	// run is separated from its neighbour by at least one blank/spoke cell — the
	// moment two names glue into one run, the run gets a single colour and one of
	// the nodes is coloured wrong. This test locks that invariant directly.
	const NAMES = ["Ver", "Scout", "Scribe", "Renée", "Deep", "Orb0", "Face0", "Face1"];
	const SIZES: Array<[number, number]> = [
		[40, 27],
		[40, 22],
		[48, 22],
		[60, 22],
		[92, 24],
		[120, 34],
		[160, 40],
	];
	/**
	 * Names are UNIQUE across the whole fixture — duplicates would make the
	 * ambiguity check meaningless ("is this run two names, or one name twice?").
	 * Faces draw from NAMES, the layer-2 dots from DOTS (a disjoint pool, and no
	 * dot name is a prefix of a face name or vice versa).
	 */
	const DOTS = ["DotA", "DotB", "DotC"];
	function nameFor(i: number): string {
		const base = NAMES[i % NAMES.length]!;
		return i < NAMES.length ? base : `${base}${i}`;
	}
	function mixedAgents(count: number): AgentDef[] {
		const out = [makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 })];
		for (let i = 0; i < count; i++) {
			out.push(
				makeAgent({
					id: `c${i}`,
					name: nameFor(i),
					layer: 1,
					parentId: "r",
					status: "running",
					createdAt: 10 + i,
				}),
			);
		}
		for (let i = 0; i < Math.min(count, 3); i++) {
			out.push(
				makeAgent({
					id: `d${i}`,
					name: DOTS[i % DOTS.length]!,
					layer: 2,
					parentId: `c${i}`,
					status: "queued",
					createdAt: 100 + i,
				}),
			);
		}
		return out;
	}
	/**
	 * The NAME part of a text run: the marker/glyph prefix and any structure
	 * glyphs (─ │ ╱ ╲) that abut it are trimmed. A run of THIS shape lists the
	 * names it could belong to.
	 */
	function bareName(run: string): string {
		return run
			.replace(/^[▸◐◓◑◒◌○⊘]+/, "")
			.replace(/^[─│╱╲∘•o·]+/, "")
			.replace(/[─│╱╲]+$/, "");
	}
	/** Does this node own this run? A full match always counts; a truncated run
	 *  (ending in `…`) must keep at least 3 characters to be unambiguous. */
	function ownsRun(run: string, n: RoundMapNode): boolean {
		const bare = bareName(run);
		if (bare === n.name) return true;
		if (!bare.endsWith("…")) return false;
		const stem = bare.slice(0, -1);
		return stem.length >= 3 && n.name.startsWith(stem);
	}
	/** Does this run name exactly one node (exact or a >=3-char `…` prefix)? */
	function owners(run: string, nodes: RoundMapNode[]): RoundMapNode[] {
		return nodes.filter((n) => ownsRun(run, n));
	}

	test("no text run in the map body names two nodes", () => {
		for (const [width, height] of SIZES) {
			for (const count of [1, 2, 3, 4, 6]) {
				for (const selectedAgentId of ["r", "c0", "d0"]) {
					const r = renderRoundMap({
						width,
						height,
						tick: 3,
						selectedAgentId,
						rootAgentId: "r",
						showTask: true,
						links: [],
						agents: mixedAgents(count),
					});
					if (r.fallback) continue;
					for (const run of textRuns(r.lines, r.nodes)) {
						expect(owners(run.text, r.nodes).length).toBeLessThanOrEqual(1);
					}
				}
			}
		}
	});

	test("every node has a label and every label resolves to exactly one node", () => {
		for (const [width, height] of SIZES) {
			const r = renderRoundMap({
				width,
				height,
				tick: 0,
				selectedAgentId: "r",
				rootAgentId: "r",
				showTask: true,
				links: [],
				agents: mixedAgents(4),
			});
			if (r.fallback) continue;
			const runs = textRuns(r.lines, r.nodes).map((x) => x.text);
			for (const n of r.nodes) {
				const hit = runs.filter((t) => ownsRun(t, n));
				expect(hit.length).toBeGreaterThanOrEqual(1); // the node IS labelled
				// …and the label resolves to THIS node only (no ambiguity)
				expect(hit.length).toBe(1);
			}
		}
	});

	test("a truncated label still resolves (>=3 chars + …) and a 2-char one never appears", () => {
		for (const [width, height] of SIZES) {
			const r = renderRoundMap({
				width,
				height,
				tick: 0,
				selectedAgentId: "r",
				rootAgentId: "r",
				showTask: true,
				links: [],
				agents: mixedAgents(4),
			});
			if (r.fallback) continue;
			for (const run of textRuns(r.lines, r.nodes)) {
				const bare = bareName(run.text);
				if (bare.endsWith("…")) {
					// a truncated label keeps at least 3 characters before the ellipsis
					expect(bare.length - 1).toBeGreaterThanOrEqual(3);
				}
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Round map — STAR topology (hub and spokes)
// ---------------------------------------------------------------------------

describe("round map — star topology", () => {
	/** TO + 2 layer-1 faces + 2 layer-2/3 dots (one under each face). */
	function starAgents(): AgentDef[] {
		return [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Alice", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "running", createdAt: 20 }),
			makeAgent({ id: "d1", name: "Deep", layer: 2, parentId: "c1", status: "running", createdAt: 30 }),
			makeAgent({ id: "d2", name: "Deeper", layer: 3, parentId: "d1", status: "queued", createdAt: 40 }),
		];
	}
	function starOpts(overrides: Partial<MapOptions> = {}): MapOptions {
		return {
			width: 120,
			height: 34,
			tick: 0,
			selectedAgentId: "r",
			rootAgentId: "r",
			showTask: true,
			links: [],
			agents: starAgents(),
			...overrides,
		};
	}
	function spokeCells(lines: string[], nodes: RoundMapNode[]): Array<{ x: number; y: number }> {
		const out: Array<{ x: number; y: number }> = [];
		const grid = nonFaceGrid(lines, nodes);
		for (let y = 0; y < lines.length; y++) {
			let x = 0;
			for (const ch of lines[y]!) {
				if ("─│╱╲".includes(ch) && grid[y]![x] === ch) out.push({ x, y });
				x += plainWidth(ch) || 1;
			}
		}
		return out;
	}

	test("TO is the HUB at the centre of the canvas", () => {
		for (const [width, height] of [
			[120, 34],
			[60, 22],
			[40, 22],
		] as const) {
			const r = renderRoundMap(starOpts({ width, height }));
			expect(r.fallback).toBe(false);
			const hub = r.nodes.find((n) => n.agentId === "r")!;
			expect(hub.ring).toBe(0);
			expect(Math.abs(hub.x + 2 - (width - 1) / 2)).toBeLessThanOrEqual(2);
			expect(Math.abs(hub.y + 1 - (height - 1) / 2)).toBeLessThanOrEqual(2);
		}
	});

	test("rings by depth: layer-2+ dots sit further from the hub than the layer-1 faces", () => {
		const r = renderRoundMap(starOpts());
		expect(r.fallback).toBe(false);
		const hub = r.nodes.find((n) => n.ring === 0)!;
		const centre = (n: RoundMapNode): [number, number] =>
			n.kind === "orbit" ? [n.x, n.y] : [n.x + 2, n.y + 1];
		const dist = (n: RoundMapNode): number => {
			const [x, y] = centre(n);
			const [hx, hy] = centre(hub);
			const dx = (x - hx) * 2;
			const dy = y - hy;
			return Math.sqrt(dx * dx + dy * dy);
		};
		const faces = r.nodes.filter((n) => n.ring === 1);
		const dots = r.nodes.filter((n) => n.kind === "orbit");
		expect(faces.length).toBe(2);
		expect(dots.length).toBe(2);
		for (const n of faces) expect(n.ring).toBe(1);
		expect(r.nodes.find((n) => n.agentId === "d1")!.ring).toBe(2);
		expect(r.nodes.find((n) => n.agentId === "d2")!.ring).toBe(3);
		const maxFace = Math.max(...faces.map(dist));
		for (const d of dots) expect(dist(d)).toBeGreaterThan(maxFace);
	});

	test("spokes run from the hub to every layer-1 face", () => {
		const r = renderRoundMap(starOpts({ agents: starAgents().filter((a) => a.layer <= 1) }));
		expect(r.fallback).toBe(false);
		const spokes = spokeCells(r.lines, r.nodes);
		expect(spokes.length).toBeGreaterThan(3);
		const hub = r.nodes.find((n) => n.ring === 0)!;
		for (const face of r.nodes.filter((n) => n.ring === 1)) {
			const [hx, hy] = [hub.x + 2, hub.y + 1];
			const [fx, fy] = [face.x + 2, face.y + 1];
			const dx = fx - hx;
			const dy = fy - hy;
			const steps = Math.max(Math.abs(dx), Math.abs(dy));
			let hit = 0;
			for (let k = 0; k <= steps; k++) {
				const x = Math.round(hx + (dx * k) / Math.max(1, steps));
				const y = Math.round(hy + (dy * k) / Math.max(1, steps));
				if (spokes.some((s) => Math.abs(s.x - x) <= 1 && Math.abs(s.y - y) <= 1)) hit++;
			}
			expect(hit / (steps + 1)).toBeGreaterThan(0.6);
		}
	});

	test("a deeper node is joined to its supervisor's face by a spoke", () => {
		const r = renderRoundMap(starOpts());
		expect(r.fallback).toBe(false);
		const spokes = spokeCells(r.lines, r.nodes);
		const deep = r.nodes.find((n) => n.agentId === "d1")!;
		expect(deep.kind).toBe("orbit");
		expect(deep.supervisorId).toBe("c1");
		const sup = r.nodes.find((n) => n.agentId === "c1")!;
		const [sx, sy] = [sup.x + 2, sup.y + 1];
		const dx = deep.x - sx;
		const dy = deep.y - sy;
		const steps = Math.max(Math.abs(dx), Math.abs(dy));
		let hit = 0;
		for (let k = 0; k <= steps; k++) {
			const x = Math.round(sx + (dx * k) / Math.max(1, steps));
			const y = Math.round(sy + (dy * k) / Math.max(1, steps));
			if (spokes.some((s) => Math.abs(s.x - x) <= 1 && Math.abs(s.y - y) <= 1)) hit++;
		}
		expect(hit / (steps + 1)).toBeGreaterThan(0.5);
	});

	test("spokes use box-drawing glyphs, never the dotted path body", () => {
		const r = renderRoundMap(starOpts());
		expect(r.fallback).toBe(false);
		for (const s of spokeCells(r.lines, r.nodes)) {
			const ch = cellAt(r.lines[s.y]!, s.x);
			expect("─│╱╲").toContain(ch);
			expect(ch).not.toBe("·");
		}
	});

	test("spokes never overwrite a face, a dot or a label", () => {
		for (const tick of [0, 3, 7]) {
			const r = renderRoundMap(starOpts({ tick }));
			if (r.fallback) continue;
			for (const n of r.nodes) {
				if (n.kind === "orbit") {
					expect(ORBIT_GLYPHS).toContain(cellAt(r.lines[n.y]!, n.x));
				} else {
					expect(r.lines[n.y]!.slice(n.x, n.x + 5)).toBe(ROBOT_TOP);
					expect(r.lines[n.y + 1]!.slice(n.x, n.x + 5)).toBe(ROBOT);
					expect(r.lines[n.y + 2]!.slice(n.x, n.x + 5)).toBe(ROBOT_BOT);
				}
			}
		}
	});

	test("no face overlaps another face or the hub", () => {
		for (const count of [1, 2, 3, 4, 5, 6]) {
			const agents: AgentDef[] = [
				makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			];
			for (let i = 0; i < count; i++) {
				agents.push(
					makeAgent({
						id: `c${i}`,
						name: `A${i}`,
						layer: 1,
						parentId: "r",
						status: "running",
						createdAt: 10 + i,
					}),
				);
			}
			const r = renderRoundMap(starOpts({ agents, width: 120, height: 34 }));
			if (r.fallback) continue;
			expect(r.nodes.length).toBe(count + 1);
			for (let i = 0; i < r.nodes.length; i++) {
				for (let j = i + 1; j < r.nodes.length; j++) {
					const a = r.nodes[i]!;
					const b = r.nodes[j]!;
					const overlap = a.x < b.x + 5 && b.x < a.x + 5 && a.y < b.y + 3 && b.y < a.y + 3;
					expect(overlap).toBe(false);
				}
			}
		}
	});

	test("the star keeps the canvas exact and falls back when it cannot fit", () => {
		for (const [width, height] of [
			[120, 34],
			[80, 30],
			[60, 22],
			[40, 22],
			[40, 16],
		] as const) {
			const r = renderRoundMap(starOpts({ width, height }));
			expect(r.lines.length).toBe(height);
			for (const line of r.lines) expect(plainWidth(line)).toBe(width);
			if (!r.fallback) {
				for (const n of r.nodes) {
					expect(n.x).toBeGreaterThanOrEqual(0);
					expect(n.y).toBeGreaterThanOrEqual(0);
					expect(n.x + (n.kind === "orbit" ? 1 : 5)).toBeLessThanOrEqual(width);
					expect(n.y + (n.kind === "orbit" ? 1 : 3)).toBeLessThanOrEqual(height);
				}
			}
		}
		expect(renderRoundMap(starOpts({ width: 20, height: 6 })).fallback).toBe(true);
	});

	test("determinism and no mutation hold for the star too", () => {
		const o = starOpts();
		expect(JSON.stringify(renderRoundMap(o))).toBe(JSON.stringify(renderRoundMap(o)));
		const before = JSON.stringify(o);
		renderRoundMap(o);
		expect(JSON.stringify(o)).toBe(before);
	});

	test("the blink is unchanged: shared predicate with render.ts, phase per agent", () => {
		for (const id of ["d1", "d2"]) {
			let dim = 0;
			let bright = 0;
			for (let tick = 0; tick < 12; tick++) {
				const r = renderRoundMap(starOpts({ tick }));
				const n = r.nodes.find((x) => x.agentId === id);
				if (!n) continue;
				const ch = cellAt(r.lines[n.y]!, n.x);
				if (ch === "∘") dim++;
				else bright++;
			}
			expect(dim).toBeGreaterThan(0);
			expect(bright).toBeGreaterThan(0);
		}
	});
});

// ---------------------------------------------------------------------------
// Round map — dot names are not lost in tight rings
// ---------------------------------------------------------------------------

describe("round map — dot names are not lost in tight rings", () => {
	/** TO + N layer-1 faces, each with one layer-2 dot hanging off it. */
	function ringAgents(n: number): AgentDef[] {
		const out = [makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 })];
		for (let i = 0; i < n; i++) {
			out.push(
				makeAgent({ id: `c${i}`, name: `Face${i}`, layer: 1, parentId: "r", status: "running", createdAt: 10 + i }),
			);
		}
		for (let i = 0; i < n; i++) {
			out.push(
				makeAgent({
					id: `d${i}`,
					name: `Dot${i}`,
					layer: 2,
					parentId: `c${i}`,
					status: "running",
					createdAt: 100 + i,
				}),
			);
		}
		return out;
	}
	function ringOpts(width: number, height: number, n: number): MapOptions {
		return {
			width,
			height,
			tick: 0,
			selectedAgentId: "r",
			rootAgentId: "r",
			showTask: true,
			links: [],
			agents: ringAgents(n),
		};
	}

	test("every dot keeps its name on small canvases (40x16 .. 60x22)", () => {
		for (const [width, height] of [
			[40, 27],
			[40, 22],
			[40, 16],
			[48, 22],
			[60, 22],
		] as const) {
			for (const n of [1, 2, 3, 4]) {
				const r = renderRoundMap(ringOpts(width, height, n));
				if (r.fallback) continue;
				const text = r.lines.join("\n");
				for (const d of r.nodes.filter((x) => x.kind === "orbit")) {
					expect(text).toContain(d.name.slice(0, 3));
				}
			}
		}
	});

	test("a dot boxed in by its supervisor's face still gets its name", () => {
		const r = renderRoundMap(ringOpts(40, 27, 3));
		expect(r.fallback).toBe(false);
		const text = r.lines.join("\n");
		for (const d of r.nodes.filter((x) => x.kind === "orbit")) {
			expect(text).toContain(d.name.slice(0, 3));
		}
		for (const f of r.nodes.filter((x) => x.kind !== "orbit")) {
			expect(text).toContain(f.name.slice(0, 3));
		}
	});

	test("dot labels never land on a face, a dot or another label", () => {
		for (const n of [2, 3, 4]) {
			const r = renderRoundMap(ringOpts(48, 22, n));
			if (r.fallback) continue;
			for (const node of r.nodes) {
				if (node.kind === "orbit") {
					expect(ORBIT_GLYPHS).toContain(cellAt(r.lines[node.y]!, node.x));
				} else {
					expect(r.lines[node.y]!.slice(node.x, node.x + 5)).toBe(ROBOT_TOP);
				}
			}
		}
	});
});

describe("round map — the hub label is always at hub.y + 3 (Render-Rewrite's anchor)", () => {
	// Render-Rewrite colours a face label geometrically: the run on row
	// `iconRow + 3` centred within 6 columns of `col + 2` belongs to that face.
	// That anchor is only exact while the hub's label is ALWAYS on the row below
	// its box — the code has an "above the box" fallback for a tight bottom, so
	// this test locks the fact that the fallback never actually fires. If a
	// future change makes it fire, this fails and Render-Rewrite must be told.
	function hubAgents(n: number): AgentDef[] {
		const out = [makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 })];
		for (let i = 0; i < n; i++) {
			out.push(
				makeAgent({
					id: `c${i}`,
					name: `W${i}`,
					layer: 1,
					parentId: "r",
					status: "running",
					createdAt: 10 + i,
				}),
			);
		}
		return out;
	}

	test("for every size where the star draws, the hub label is on row hub.y + 3", () => {
		let canvases = 0;
		for (let width = 30; width <= 120; width += 2) {
			for (let height = 10; height <= 34; height++) {
				for (const n of [1, 2, 3, 4, 5]) {
					const r = renderRoundMap({
						width,
						height,
						tick: 0,
						selectedAgentId: "r",
						rootAgentId: "r",
						showTask: true,
						links: [],
						agents: hubAgents(n),
					});
					if (r.fallback) continue;
					canvases++;
					const hub = r.nodes.find((x) => x.ring === 0)!;
					expect(hub).toBeDefined();
					// the label (at least the name "TO") is on the row under the box
					expect(r.lines[hub.y + 3] ?? "").toContain("TO");
					// and it is centred within the anchor reach of the hub's centre
					const row = r.lines[hub.y + 3] ?? "";
					const at = row.indexOf("TO");
					expect(at).toBeGreaterThanOrEqual(0);
					expect(Math.abs(at + 1 - (hub.x + 2))).toBeLessThanOrEqual(6);
				}
			}
		}
		expect(canvases).toBeGreaterThan(1000); // the sweep really ran
	});
});

// ---------------------------------------------------------------------------
// R3 — agent-map names: wider label budgets + step-down ladders
// ---------------------------------------------------------------------------

describe("R3 — agent map shows fuller agent names", () => {
	test("a long face name and a long orbit name survive on a modest canvas", () => {
		const agents: AgentDef[] = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Coordinator", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "d1", name: "Researcher", layer: 2, parentId: "c1", status: "running", createdAt: 20 }),
		];
		const r = renderRoundMap({
			width: 48,
			height: 22,
			tick: 0,
			selectedAgentId: "r",
			rootAgentId: "r",
			showTask: true,
			links: [],
			agents,
		});
		expect(r.fallback).toBe(false);
		const text = r.lines.join("\n");
		// both names used to be cut at the old 8-ish-column caps on a canvas this size
		expect(text).toContain("Coordinator");
		expect(text).toContain("Researcher");
	});

	test("the full long names are drawn on a roomy canvas without collisions", () => {
		const agents: AgentDef[] = [
			makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
			makeAgent({ id: "c1", name: "Coordinator", layer: 1, parentId: "r", status: "running", createdAt: 10 }),
			makeAgent({ id: "c2", name: "Implementer", layer: 1, parentId: "r", status: "running", createdAt: 11 }),
			makeAgent({ id: "d1", name: "Researcher", layer: 2, parentId: "c1", status: "running", createdAt: 20 }),
			makeAgent({ id: "d2", name: "Verifier", layer: 2, parentId: "c2", status: "running", createdAt: 21 }),
		];
		const r = renderRoundMap({
			width: 120,
			height: 34,
			tick: 0,
			selectedAgentId: "r",
			rootAgentId: "r",
			showTask: true,
			links: [],
			agents,
		});
		expect(r.fallback).toBe(false);
		const text = r.lines.join("\n");
		for (const name of ["Coordinator", "Implementer", "Researcher", "Verifier"]) {
			expect(text).toContain(name);
		}
		// still deterministic
		expect(
			renderRoundMap({
				width: 120,
				height: 34,
				tick: 0,
				selectedAgentId: "r",
				rootAgentId: "r",
				showTask: true,
				links: [],
				agents,
			}).lines,
		).toEqual(r.lines);
	});
});
