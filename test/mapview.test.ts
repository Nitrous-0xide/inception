import { describe, expect, test } from "bun:test";
import {
	mapLinkCount,
	mapRowText,
	renderAgentMap,
	type MapLinkLike,
	type MapOptions,
	type MapRow,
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
		makeAgent({ id: "c2", name: "Bob", layer: 1, parentId: "r", status: "idle", createdAt: 40 }),
		makeAgent({ id: "g2", name: "Zed", layer: 2, parentId: "c2", status: "idle", createdAt: 50 }),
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
			makeAgent({ id: "c1", name: "Another quite long agent name", layer: 1, parentId: "r", createdAt: 10 }),
			makeAgent({ id: "c2", name: "Third Peer", layer: 1, parentId: "r", createdAt: 20 }),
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
