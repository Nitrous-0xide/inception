import { describe, expect, test } from "bun:test";
import { renderFrame } from "../src/render";
import { stripAnsi, strWidth, formatShortClock } from "../src/format";
import type {
	AgentSnapshot,
	ClientState,
	LinkState,
	LogEntry,
	WireMessage,
} from "../src/types";

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

export const T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

export function mkAgent(over: Partial<AgentSnapshot> & { id: string; name: string; layer: number }): AgentSnapshot {
	return {
		sessionId: "s1",
		parentId: null,
		cwd: "/work/inception",
		task: "",
		context: null,
		status: "idle",
		createdAt: 0,
		updatedAt: T0,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		inboxCount: 0,
		...over,
	};
}

export function mkLog(over: Partial<LogEntry> & { id: string; type: LogEntry["type"]; text?: string }): LogEntry {
	return { ts: T0, text: "", ...over };
}

export function mkState(over: Partial<ClientState> = {}): ClientState {
	const agents: Record<string, AgentSnapshot> = {
		a0: mkAgent({
			id: "a0",
			name: "TO",
			layer: 0,
			status: "running",
			task: "Orchestrate the session",
			createdAt: 1,
			runs: 2,
			turns: 7,
		}),
		a1: mkAgent({
			id: "a1",
			name: "Scout",
			layer: 1,
			parentId: "a0",
			status: "running",
			task: "Inspect the repository layout",
			createdAt: 2,
		}),
		a2: mkAgent({
			id: "a2",
			name: "Scribe",
			layer: 2,
			parentId: "a1",
			status: "running",
			task: "Draft the implementation plan with care",
			createdAt: 3,
		}),
		a3: mkAgent({
			id: "a3",
			name: "Fixer",
			layer: 3,
			parentId: "a2",
			status: "queued",
			task: "Patch the failing renderer",
			createdAt: 4,
		}),
		a4: mkAgent({
			id: "a4",
			name: "Renée",
			layer: 4,
			parentId: "a3",
			status: "idle",
			task: "Review unicode width handling",
			createdAt: 5,
		}),
		a5: mkAgent({
			id: "a5",
			name: "Deep",
			layer: 5,
			parentId: "a4",
			status: "running",
			task: "Verify deep layer coloring",
			createdAt: 6,
		}),
		a6: mkAgent({
			id: "a6",
			name: "Verifier",
			layer: 2,
			parentId: "a1",
			status: "error",
			task: "Re-run the test suite",
			error: "exit 1",
			createdAt: 7,
		}),
		a7: mkAgent({
			id: "a7",
			name: "Relay",
			layer: 1,
			parentId: "a0",
			status: "cancelled",
			task: "Relay status to TO",
			createdAt: 8,
			inboxCount: 2,
		}),
	};

	const toLogs: LogEntry[] = [
		mkLog({ id: "l1", ts: T0 + 1_000, type: "user", text: "Please inspect the repo and get the tests green." }),
		mkLog({
			id: "l2",
			ts: T0 + 2_000,
			type: "assistant",
			text: "On it — spawning a layer 1 agent to scout the layout.",
		}),
		mkLog({
			id: "l3",
			ts: T0 + 3_000,
			type: "tool_call",
			name: "spawn_agent",
			args: '{"name": "Scout", "layer": 1}',
		}),
		mkLog({
			id: "l4",
			ts: T0 + 4_000,
			type: "tool_result",
			name: "spawn_agent",
			ok: true,
			text: "spawned Scout (a1) at layer 1",
		}),
		mkLog({ id: "l5", ts: T0 + 5_000, type: "info", text: "Scout is now running." }),
		mkLog({
			id: "l6",
			ts: T0 + 6_000,
			type: "message_in",
			from: "Scout",
			text: "Layout mapped: 12 source files, tests green.",
		}),
		mkLog({
			id: "l7",
			ts: T0 + 7_000,
			type: "message_out",
			to: "Scout",
			text: "Great — hand off to Scribe for the plan.",
		}),
		mkLog({
			id: "l8",
			ts: T0 + 8_000,
			type: "error",
			text: "tool web_search failed: rate limited (retry 1/4)",
		}),
		mkLog({
			id: "l9",
			ts: T0 + 9_000,
			type: "tool_result",
			name: "web_search",
			ok: false,
			text: "HTTP 429 Too Many Requests",
		}),
		mkLog({ id: "l10", ts: T0 + 10_000, type: "assistant", text: "Retrying with a narrower query." }),
	];

	const links: Record<string, LinkState> = {
		"a0|a1": {
			key: "a0|a1",
			aId: "a0",
			bId: "a1",
			aName: "TO",
			bName: "Scout",
			aLayer: 0,
			bLayer: 1,
			lastFrom: "a",
			lastTs: T0 + 60_000,
			count: 4,
			preview: "inspect the repository layout",
		},
		"a1|a2": {
			key: "a1|a2",
			aId: "a1",
			bId: "a2",
			aName: "Scout",
			bName: "Scribe",
			aLayer: 1,
			bLayer: 2,
			lastFrom: "b",
			lastTs: T0 + 120_000,
			count: 2,
			preview: "draft the implementation plan",
		},
	};

	const wire: WireMessage[] = [
		{
			id: "w1",
			ts: T0,
			fromId: "a0",
			fromName: "TO",
			fromLayer: 0,
			toId: "a1",
			toName: "Scout",
			toLayer: 1,
			kind: "message",
			preview: "Scout: inspect the repository layout",
			sessionIds: ["s1"],
		},
		{
			id: "w2",
			ts: T0 + 60_000,
			fromId: "a1",
			fromName: "Scout",
			fromLayer: 1,
			toId: "a0",
			toName: "TO",
			toLayer: 0,
			kind: "message",
			preview: "Layout mapped — 12 source files",
			sessionIds: ["s1"],
		},
		{
			id: "w3",
			ts: T0 + 120_000,
			fromId: "a1",
			fromName: "Scout",
			fromLayer: 1,
			toId: "a2",
			toName: "Scribe",
			toLayer: 2,
			kind: "message",
			preview: "Draft the implementation plan",
			sessionIds: ["s1"],
		},
		{
			id: "w4",
			ts: T0 + 180_000,
			fromId: "a2",
			fromName: "Scribe",
			fromLayer: 2,
			toId: "a3",
			toName: "Fixer",
			toLayer: 3,
			kind: "message",
			preview: "Patch src/render.ts wrapping bug",
			sessionIds: ["s1"],
		},
	];

	return {
		session: {
			id: "s1",
			title: "Build the inception renderer",
			cwd: "/work/inception",
			createdAt: T0,
			updatedAt: T0,
			rootAgentId: "a0",
		},
		agents,
		logs: { a0: toLogs, a2: [] },
		wire,
		maxAgents: 20,
		slots: { running: 5, max: 20, queued: 2, totalAgents: 8, sessions: 1 },
		selectedAgentId: "a0",
		input: "please run the tests",
		links,
		pending: {
			a0: {
				reasoning: "checking the build output for failures",
				content: "I will re-run the test suite now and report back with the results.",
			},
			a2: { reasoning: "", content: "Drafting the plan..." },
		},
		scrollOffset: 0,
		tick: 3,
		banner: null,
		connected: true,
		...over,
	};
}

export const STATE = mkState();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function assertDims(frame: string, w: number, h: number): string[] {
	const lines = frame.split("\n");
	expect(lines.length).toBe(h);
	for (const line of lines) {
		expect(strWidth(line)).toBe(w);
		expect(line.endsWith("\x1b[0m")).toBe(true);
	}
	return lines;
}

function plainLines(frame: string): string[] {
	return stripAnsi(frame).split("\n");
}

function plainText(frame: string): string {
	return stripAnsi(frame);
}

function collapsed(frame: string): string {
	return stripAnsi(frame).replace(/\s+/g, " ");
}

/** Text of the left (conversation) pane, joined so wrapped phrases can be matched. */
function leftText(frame: string, width: number): string {
	const lw = Math.floor(width * 0.44);
	return plainLines(frame)
		.map((l) => l.slice(0, lw))
		.join(" ")
		.replace(/\s+/g, " ");
}

/** Extract the animatable wire glyphs (━ ● ⇄) from a live-link row. */
function wireOf(plainRow: string): string {
	const m = plainRow.match(/[━●⇄]+/);
	return m ? m[0] : "";
}

/** The moving dot's logical step along the wire (skipping the fixed ⇄ cell). */
function dotStep(plainRow: string): number {
	const wire = wireOf(plainRow);
	const movable = wire.length - 1;
	const pos = wire.indexOf("●");
	if (pos < 0) return -1;
	const idx = pos < Math.floor(wire.length / 2) ? pos : pos - 1;
	return ((idx % movable) + movable) % movable;
}

function linkRow(frame: string, needle: string): string {
	const row = plainLines(frame).find((l) => l.includes(needle) && l.includes("━"));
	if (!row) throw new Error(`no live-link row containing ${needle}`);
	return row;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

describe("frame geometry", () => {
	for (const [w, h] of [
		[120, 40],
		[80, 24],
		[60, 15],
		[40, 10],
	] as const) {
		test(`exact ${w}x${h} (lines, display width, reset per line)`, () => {
			const frame = renderFrame(STATE, w, h);
			assertDims(frame, w, h);
		});
	}

	test("degenerate and tiny sizes never throw and stay exact", () => {
		const widths = [1, 2, 3, 5, 10, 19, 20, 29, 30, 31, 39, 40, 75, 76];
		const heights = [1, 2, 3, 4, 5, 6, 7, 8, 10];
		for (const w of widths) {
			for (const h of heights) {
				const frame = renderFrame(STATE, w, h);
				assertDims(frame, w, h);
			}
		}
	});

	test("height <= 0 returns empty string; fractional sizes are floored", () => {
		expect(renderFrame(STATE, 80, 0)).toBe("");
		expect(renderFrame(STATE, 80, -5)).toBe("");
		const frac = renderFrame(STATE, 80.9, 24.9);
		assertDims(frac, 80, 24);
	});

	test("is pure and deterministic (no state mutation, same input -> same frame)", () => {
		const fresh = mkState();
		const before = JSON.stringify(fresh);
		const a = renderFrame(fresh, 120, 40);
		const b = renderFrame(fresh, 120, 40);
		expect(a).toBe(b);
		expect(JSON.stringify(fresh)).toBe(before);
	});
});

// ---------------------------------------------------------------------------
// Header / footer / input
// ---------------------------------------------------------------------------

describe("header, input and footer", () => {
	const frame = renderFrame(STATE, 120, 40);
	const plain = plainText(frame);

	test("header shows brand, session, title, slots, queued, agents and connection", () => {
		const header = plainLines(frame)[0]!;
		expect(header).toContain("INCEPTION");
		expect(header).toContain("session s1");
		expect(header).toContain("Build the inception renderer");
		expect(header).toContain("slots 5/20");
		expect(header).toContain("queued 2");
		expect(header).toContain("agents 8");
		expect(header).toContain("● connected");
		expect(frame.split("\n")[0]).toContain("\x1b[48;5;236m");
	});

	test("input line shows prompt, text and cursor block", () => {
		expect(plain).toContain("> please run the tests█");
		expect(frame).toContain("█");
	});

	test("footer shows key help and send → TO", () => {
		const footer = plainLines(frame)[plainLines(frame).length - 1]!;
		expect(footer).toContain("Tab");
		expect(footer).toContain("PgUp/PgDn");
		expect(footer).toContain("/help");
		expect(footer).toContain("send → TO");
	});

	test("long input scrolls horizontally keeping the cursor visible", () => {
		const longInput = "A".repeat(200) + "MIDDLE" + "B".repeat(50) + "END-OF-INPUT";
		const f = renderFrame(mkState({ input: longInput }), 60, 15);
		assertDims(f, 60, 15);
		const rows = plainLines(f);
		const inputRow = rows.find((r) => r.includes("END-OF-INPUT"));
		expect(inputRow).toBeDefined();
		expect(inputRow!).toContain("> ");
		expect(inputRow!).toContain("█");
		expect(inputRow!).not.toContain("AAAA");
		expect(inputRow!).not.toContain("MIDDLE");
	});

	test("banner replaces footer and is colored by level", () => {
		const info = renderFrame(
			mkState({ banner: { level: "info", text: "Connected to daemon — ready", ts: T0 } }),
			120,
			40,
		);
		assertDims(info, 120, 40);
		expect(plainText(info)).toContain("Connected to daemon — ready");
		expect(info).toContain("\x1b[48;5;24m");

		const err = renderFrame(
			mkState({ banner: { level: "error", text: "RPC failed: socket closed", ts: T0 } }),
			80,
			24,
		);
		assertDims(err, 80, 24);
		expect(plainText(err)).toContain("RPC failed: socket closed");
		expect(err).toContain("\x1b[48;5;88m");

		// banner still fits tiny sizes
		const tiny = renderFrame(
			mkState({ banner: { level: "error", text: "a very long error banner ".repeat(20), ts: T0 } }),
			40,
			10,
		);
		assertDims(tiny, 40, 10);
	});

	test("disconnected state is shown in header and footer", () => {
		const f = renderFrame(mkState({ connected: false }), 80, 24);
		assertDims(f, 80, 24);
		const p = plainText(f);
		expect(p).toContain("offline");
		expect(p).toContain("DISCONNECTED");
		expect(p).toContain("daemon unreachable");
		expect(f).toContain("\x1b[48;5;52m");
	});
});

// ---------------------------------------------------------------------------
// Conversation pane
// ---------------------------------------------------------------------------

describe("conversation pane", () => {
	const frame = renderFrame(STATE, 120, 40);
	const rows = plainLines(frame);
	const plain = plainText(frame);
	const flat = collapsed(frame);

	test("title row shows selected agent, layer, status glyph and switch hint", () => {
		const titleRow = rows.find((r) => r.includes("▸ TO") && r.includes("[L0]"))!;
		expect(titleRow).toBeDefined();
		expect(titleRow).toContain("▸ TO [L0]");
		// tick 3 -> spinner frame "◒"
		expect(titleRow).toContain("◒ running");
		expect(titleRow).toContain("(Tab: switch agent)");
	});

	test("every log type renders with an icon and its text", () => {
		const left = leftText(frame, 120);
		// user / assistant / tool_call / tool_result / info / error / message_in / message_out
		expect(left).toContain("❯ Please inspect the repo and get the tests green.");
		expect(left).toContain("● On it — spawning a layer 1 agent to scout the layout.");
		expect(rows.some((r) => r.includes("⚙ spawn_agent") && r.includes('{"name": "Scout", "layer": 1}'))).toBe(true);
		expect(rows.some((r) => r.includes("↳ spawn_agent") && r.includes("spawned Scout (a1) at layer 1"))).toBe(true);
		expect(left).toContain("· Scout is now running.");
		expect(left).toContain("← Scout: Layout mapped: 12 source files, tests green.");
		expect(left).toContain("→ Scout: Great — hand off to Scribe for the plan.");
		expect(left).toContain("✕ tool web_search failed: rate limited (retry 1/4)");
		expect(rows.some((r) => r.includes("✗ web_search") && r.includes("HTTP 429 Too Many Requests"))).toBe(true);
		expect(left).toContain("● Retrying with a narrower query.");
	});

	test("pending reasoning is dim italic and pending content ends with a cursor", () => {
		const left = leftText(frame, 120);
		expect(left).toContain("… thinking: checking the build output for failures");
		expect(left).toContain("I will re-run the test suite now and report back with the results.▍");
		expect(frame).toContain("\x1b[3m"); // italic for thinking
		expect(plain).toContain("▍");
		expect(left).not.toContain("… thinking:  "); // single spacing after label wrapping
	});

	test("missing selected agent shows a hint instead of throwing", () => {
		const f = renderFrame(mkState({ selectedAgentId: "ghost" }), 80, 24);
		assertDims(f, 80, 24);
		expect(plainText(f)).toContain("(no agent selected)");
		expect(plainText(f)).toContain("No agent selected.");
		const tiny = renderFrame(mkState({ selectedAgentId: "ghost" }), 40, 10);
		assertDims(tiny, 40, 10);
		expect(plainText(tiny)).toContain("no agent");
	});

	test("empty logs and pending show an empty-transcript hint", () => {
		const f = renderFrame(mkState({ logs: {}, pending: {} }), 80, 24);
		assertDims(f, 80, 24);
		expect(plainText(f)).toContain("No transcript yet.");
	});

	test("running agent with empty pending still shows a cursor block", () => {
		const f = renderFrame(mkState({ logs: {}, pending: { a0: { content: "", reasoning: "" } } }), 80, 24);
		assertDims(f, 80, 24);
		const rows80 = plainLines(f);
		expect(rows80.some((r) => r.includes("▍"))).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Scrolling
// ---------------------------------------------------------------------------

describe("transcript scrolling", () => {
	const manyLogs: LogEntry[] = Array.from({ length: 60 }, (_, i) =>
		mkLog({ id: `m${i}`, ts: T0 + i * 1000, type: i % 2 === 0 ? "assistant" : "user", text: `line ${i} of the transcript` }),
	);
	const longState = mkState({ logs: { a0: manyLogs }, pending: {} });

	test("negative scrollOffset is clamped to 0 (same frame as bottom)", () => {
		const bottom = renderFrame(longState, 80, 24);
		const neg = renderFrame({ ...longState, scrollOffset: -25 }, 80, 24);
		assertDims(neg, 80, 24);
		expect(neg).toBe(bottom);
		expect(plainText(bottom)).toContain("line 59 of the transcript");
		expect(plainText(bottom)).not.toContain("↑");
	});

	test("positive scrollOffset scrolls up from the bottom and shows an indicator", () => {
		const bottom = renderFrame(longState, 80, 24);
		const scrolled = renderFrame({ ...longState, scrollOffset: 5 }, 80, 24);
		assertDims(scrolled, 80, 24);
		expect(scrolled).not.toBe(bottom);
		const p = plainText(scrolled);
		expect(p).toContain("↑ 5 more");
		expect(p).not.toContain("line 59 of the transcript");
	});

	test("huge scrollOffset clamps to the top of the transcript", () => {
		const top = renderFrame({ ...longState, scrollOffset: 99_999 }, 80, 24);
		assertDims(top, 80, 24);
		const p = plainText(top);
		expect(p).toContain("line 0 of the transcript");
		// 60 one-line entries, 18 visible rows -> 42 lines above
		expect(p).toContain("↑ 42 more");
	});

	test("scrolled state keeps exact geometry at tiny sizes", () => {
		for (const [w, h] of [
			[60, 15],
			[40, 10],
		] as const) {
			assertDims(renderFrame({ ...longState, scrollOffset: 12 }, w, h), w, h);
		}
	});
});

// ---------------------------------------------------------------------------
// Agent tree
// ---------------------------------------------------------------------------

describe("agent tree", () => {
	const frame = renderFrame(STATE, 120, 40);
	const rows = plainLines(frame);
	const plain = plainText(frame);
	const rowOf = (needle: string) => rows.find((r) => r.includes(needle));

	test("section headers are present", () => {
		expect(rows.some((r) => r.includes("◆ AGENT TREE"))).toBe(true);
		expect(rows.some((r) => r.includes("◆ LIVE LINKS"))).toBe(true);
		expect(rows.some((r) => r.includes("◆ ROUND TABLE"))).toBe(true);
	});

	test("shows all agents with layer labels and tree connectors", () => {
		for (const label of ["[L0]", "[L1]", "[L2]", "[L3]", "[L4]", "[L5]"]) {
			expect(plain).toContain(label);
		}
		for (const name of ["TO", "Scout", "Scribe", "Fixer", "Renée", "Deep", "Verifier", "Relay"]) {
			expect(rows.some((r) => r.includes(name))).toBe(true);
		}
		expect(plain).toContain("├─");
		expect(plain).toContain("└─");
		expect(plain).toContain("│");
		// nesting: Scribe is a child of Scout, so its connector carries the │ column
		expect(rowOf("├─ [L2] Scribe")).toBeDefined();
		expect(rowOf("│  │  └─ [L3] Fixer")).toBeDefined();
		expect(rowOf("└─ [L1] Relay")).toBeDefined();
	});

	test("layer labels sit in the tree with the right layer colors", () => {
		// 213 (L0), 51 (L1), 114 (L2), 220 (L3), 141 (L4), 75 (L5+)
		for (const c of [213, 51, 114, 220, 141, 75]) {
			expect(frame).toContain(`\x1b[38;5;${c}m`);
		}
	});

	test("status glyphs and labels are rendered", () => {
		for (const label of ["running", "queued", "idle", "error", "cancelled"]) {
			expect(rows.some((r) => r.includes(label))).toBe(true);
		}
		// tick 3 spinner for running agents, static glyphs for the rest
		expect(rows.some((r) => r.includes("◒ running"))).toBe(true);
		expect(rows.some((r) => r.includes("◌ queued"))).toBe(true);
		expect(rows.some((r) => r.includes("✕ error"))).toBe(true);
		expect(rows.some((r) => r.includes("⊘ cancelled"))).toBe(true);
		expect(rows.some((r) => r.includes("○ idle"))).toBe(true);
	});

	test("talking peers show ⇄ on both sides of a link", () => {
		const toRow = rowOf("[L0] TO")!;
		expect(toRow).toContain("⇄ Scout");
		const scoutRow = rowOf("[L1] Scout")!;
		expect(scoutRow).toContain("⇄ TO, Scribe");
		const scribeRow = rowOf("[L2] Scribe")!;
		expect(scribeRow).toContain("⇄ Scout");
		// non-talking agents do not get a peer marker
		expect(rowOf("[L1] Relay")!).not.toContain("⇄");
	});

	test("selected row is highlighted with ▸ and bg 236; talking rows with bg 235", () => {
		const toRow = rowOf("[L0] TO")!;
		expect(toRow).toContain("▸ [L0] TO");
		expect(frame).toContain("\x1b[48;5;236m"); // selected row background
		expect(frame).toContain("\x1b[48;5;235m"); // talking row background
		// selected background appears on the TO row line specifically
		const rawRows = frame.split("\n");
		const rawTo = rawRows.find((r) => stripAnsi(r).includes("[L0] TO"))!;
		expect(rawTo).toContain("\x1b[48;5;236m");
		const rawRelay = rawRows.find((r) => stripAnsi(r).includes("[L1] Relay"))!;
		expect(rawRelay).not.toContain("\x1b[48;5;236m");
	});

	test("tree text stays within its pane and names are readable", () => {
		const toRow = rowOf("[L0] TO")!;
		expect(toRow).toContain("Orchestrate the session");
		expect(rowOf("[L4] Renée")).toBeDefined();
	});

	test("tree window keeps the selected row visible when rows overflow", () => {
		// Add 24 workers under TO so the tree (32 rows) cannot fit in a 20-row body.
		const workers: Record<string, AgentSnapshot> = {};
		for (let i = 0; i < 24; i++) {
			workers[`w${i}`] = mkAgent({
				id: `w${i}`,
				name: `Worker${i}`,
				layer: 1,
				parentId: "a0",
				status: "idle",
				task: `Handle job ${i}`,
				createdAt: 100 + i,
			});
		}
		const big = mkState({ agents: { ...STATE.agents, ...workers }, selectedAgentId: "w23" });
		const f = renderFrame(big, 80, 24);
		assertDims(f, 80, 24);
		const lines = plainLines(f);
		const selectedTreeRow = lines.find((r) => r.includes("▸") && r.includes("Worker23") && r.includes("[L1]"));
		expect(selectedTreeRow).toBeDefined();
		// the tree is windowed: header reports the visible slice and an agent near the top is scrolled out
		const treeHeader = lines.find((r) => r.includes("◆ AGENT TREE"))!;
		expect(treeHeader).toMatch(/\d+-\d+\/32/);
		expect(lines.some((r) => r.includes("Worker0") && r.includes("●") === false)).toBe(false);
		// selecting the root instead windows back to the top
		const top = renderFrame({ ...big, selectedAgentId: "a0" }, 80, 24);
		assertDims(top, 80, 24);
		expect(plainLines(top).some((r) => r.includes("[L0] TO") && r.includes("▸"))).toBe(true);
		expect(plainLines(top).some((r) => r.includes("Worker23"))).toBe(false);
	});

	test("empty agent map renders a placeholder", () => {
		const f = renderFrame(mkState({ agents: {}, links: {}, wire: [] }), 80, 24);
		assertDims(f, 80, 24);
		expect(plainText(f)).toContain("(no agents)");
	});
});

// ---------------------------------------------------------------------------
// Live links animation
// ---------------------------------------------------------------------------

describe("live links", () => {
	test("shows both talking pairs with wire, ⇄, layer chips and previews", () => {
		const f = renderFrame(STATE, 120, 40);
		const rows = plainLines(f);
		const row1 = linkRow(f, "TO[L0]");
		const row2 = linkRow(f, "Scout[L1]");
		expect(row1).toContain("TO[L0]");
		expect(row1).toContain("Scout[L1]");
		expect(row1).toContain("⇄");
		expect(row1).toContain("━");
		expect(row1).toContain("●");
		expect(row1).toContain('"inspect the repository layout"');
		expect(row2).toContain("Scout[L1]");
		expect(row2).toContain("Scribe[L2]");
		expect(row2).toContain('"draft the implementation plan"');
		// most recently active link is listed first
		expect(rows.indexOf(row2)).toBeLessThan(rows.indexOf(row1));
	});

	test("the moving dot animates with tick (frames differ between ticks)", () => {
		const f0 = renderFrame({ ...STATE, tick: 0 }, 120, 40);
		const f1 = renderFrame({ ...STATE, tick: 1 }, 120, 40);
		const f2 = renderFrame({ ...STATE, tick: 2 }, 120, 40);
		assertDims(f0, 120, 40);
		assertDims(f1, 120, 40);
		expect(f0).not.toBe(f1);
		expect(f1).not.toBe(f2);
		expect(linkRow(f0, "TO[L0]")).not.toBe(linkRow(f1, "TO[L0]"));
	});

	test("dot moves toward the receiver: forward for lastFrom=a, backward for lastFrom=b", () => {
		const order1: number[] = [];
		const order2: number[] = [];
		const wires1 = new Set<string>();
		for (let t = 0; t < 12; t++) {
			const f = renderFrame({ ...STATE, tick: t }, 120, 40);
			// link a0|a1 (TO -> Scout) has lastFrom "a": dot advances
			order1.push(dotStep(linkRow(f, "TO[L0]")));
			// link a1|a2 (Scout <- Scribe) has lastFrom "b": dot moves back toward Scout
			order2.push(dotStep(linkRow(f, "Scout[L1]")));
			wires1.add(wireOf(linkRow(f, "TO[L0]")));
		}
		const movable = 10; // wire length 11 at 120 cols -> 10 movable cells
		for (let t = 0; t < 11; t++) {
			expect(order1[t + 1]).toBe((order1[t]! + 1) % movable);
			expect(order2[t + 1]).toBe((order2[t]! + movable - 1) % movable);
		}
		// the dot visits every movable cell of the wire
		expect(wires1.size).toBe(movable);
		// the dot never covers the fixed ⇄ cell
		for (const w of wires1) {
			expect(w[5]).toBe("⇄");
			expect(w.length).toBe(11);
		}
	});

	test("idle state shows a placeholder when there are no links", () => {
		const f = renderFrame(mkState({ links: {} }), 120, 40);
		assertDims(f, 120, 40);
		expect(plainText(f)).toContain("◆ LIVE LINKS");
		expect(plainText(f)).toContain("(no active links)");
		const tiny = renderFrame(mkState({ links: {} }), 40, 10);
		assertDims(tiny, 40, 10);
	});
});

// ---------------------------------------------------------------------------
// Round table
// ---------------------------------------------------------------------------

describe("round table", () => {
	const frame = renderFrame(STATE, 120, 40);
	const rows = plainLines(frame);

	test("renders recent wire entries as HH:MM A[Lx] → B[Ly]: preview", () => {
		for (const w of STATE.wire) {
			const expected = `${formatShortClock(w.ts)} ${w.fromName}[L${w.fromLayer}] → ${w.toName}[L${w.toLayer}]: ${w.preview}`;
			expect(rows.some((r) => r.includes(expected))).toBe(true);
			expect(plainText(frame)).toContain(formatShortClock(w.ts));
		}
	});

	test("newest message is at the bottom", () => {
		const idx = (id: string) => rows.findIndex((r) => r.includes(STATE.wire.find((w) => w.id === id)!.preview));
		expect(idx("w1")).toBeGreaterThanOrEqual(0);
		expect(idx("w4")).toBeGreaterThan(idx("w3"));
		expect(idx("w3")).toBeGreaterThan(idx("w2"));
		expect(idx("w2")).toBeGreaterThan(idx("w1"));
	});

	test("round table is anchored at the bottom of the right pane", () => {
		// table header sits below the live links and the newest wire row is the last right-pane content row
		const tableHeader = rows.findIndex((r) => r.includes("◆ ROUND TABLE"));
		const linksHeader = rows.findIndex((r) => r.includes("◆ LIVE LINKS"));
		expect(tableHeader).toBeGreaterThan(linksHeader);
		const newest = rows.findIndex((r) => r.includes(STATE.wire[STATE.wire.length - 1]!.preview));
		expect(newest).toBeGreaterThan(tableHeader);
	});

	test("empty wire shows a placeholder", () => {
		const f = renderFrame(mkState({ wire: [] }), 120, 40);
		assertDims(f, 120, 40);
		expect(plainText(f)).toContain("(no messages yet)");
	});

	test("fewer rows than messages keeps only the newest ones", () => {
		const f = renderFrame(STATE, 60, 15);
		assertDims(f, 60, 15);
		const lines = plainLines(f);
		// w4 and w3 (the two newest) are visible in the tiny round table; w1 is cut off
		expect(lines.some((r) => r.includes("Scribe") && r.includes("Fixer") && r.includes("Patch"))).toBe(true);
		expect(lines.some((r) => r.includes("Scout") && r.includes("Scribe") && r.includes("Draft"))).toBe(true);
		expect(plainText(f)).not.toContain("TO[L0] → Scout[L1]");
	});
});

// ---------------------------------------------------------------------------
// Narrow layouts & robustness
// ---------------------------------------------------------------------------

describe("narrow and stress cases", () => {
	test("60x15 keeps the tree, links, table, input and footer readable", () => {
		const f = renderFrame(STATE, 60, 15);
		const lines = assertDims(f, 60, 15);
		const p = plainText(f);
		expect(p).toContain("INCEPTION");
		expect(p).toContain("AGENT TREE");
		expect(p).toContain("LIVE LINKS");
		expect(p).toContain("ROUND TABLE");
		expect(p).toContain("[L0]");
		expect(p).toContain("[L1]");
		expect(p).toContain("[L2]");
		expect(p).toContain("Scout");
		expect(p).toContain("TO");
		expect(p).toContain("send → TO");
		expect(p).toContain("Tab");
		expect(p).toContain("> ");
		expect(p).toContain("█");
		expect(lines[0]).toContain("INCEPTION");
	});

	test("40x10 stays legible and complete", () => {
		const f = renderFrame(STATE, 40, 10);
		const lines = assertDims(f, 40, 10);
		const p = plainText(f);
		expect(p).toContain("INCEPTION");
		expect(p).toContain("AGENT TREE");
		expect(p).toContain("TO");
		expect(p).toContain("LIVE LINKS");
		expect(p).toContain("ROUND TABLE");
		expect(p).toContain("> ");
		expect(p).toContain("█");
		expect(p).toContain("send → TO");
		// newest round-table timestamp visible
		expect(p).toContain(formatShortClock(STATE.wire[STATE.wire.length - 1]!.ts));
		expect(lines.length).toBe(10);
	});

	test("very narrow terminal (< 30 cols) stacks panes without breaking widths", () => {
		for (const [w, h] of [
			[20, 10],
			[24, 16],
			[28, 12],
			[29, 7],
		] as const) {
			const f = renderFrame(STATE, w, h);
			assertDims(f, w, h);
		}
	});

	test("long unbroken lines, long names and unicode stay within width", () => {
		const longBlob = "LONGWORD".repeat(120);
		const cjkBlob = "汉字测试内容".repeat(20) + " 🚀✨";
		const stress = mkState({
			session: {
				id: "session-with-a-very-long-identifier-0123456789",
				title: "A ".repeat(40) + "构建 inception 项目",
				cwd: "/work",
				createdAt: T0,
				updatedAt: T0,
				rootAgentId: "a0",
			},
			agents: {
				...STATE.agents,
				a4: mkAgent({
					id: "a4",
					name: "测试者-".repeat(10) + "Renée",
					layer: 4,
					parentId: "a3",
					status: "error",
					task: "zz ".repeat(80),
					createdAt: 5,
				}),
				a1: { ...STATE.agents.a1!, name: "Scout-very-long-agent-name-that-keeps-going" },
				a8: mkAgent({
					id: "a8",
					name: "Renée 汉字",
					layer: 1,
					parentId: "a0",
					status: "running",
					task: "Short unicode name",
					createdAt: 9,
				}),
			},
			logs: {
				a0: [
					mkLog({ id: "s1", type: "user", text: longBlob }),
					mkLog({ id: "s2", type: "assistant", text: cjkBlob }),
					mkLog({ id: "s3", type: "tool_call", name: "tool_with_a_very_long_name_indeed", args: longBlob }),
					mkLog({ id: "s4", type: "error", text: cjkBlob }),
					mkLog({ id: "s5", type: "info", text: "tabs\tand\r\nnewlines\x1b[31mred\x1b[0m" }),
				],
			},
			pending: {
				a0: { reasoning: cjkBlob, content: longBlob + "▍" },
			},
			input: cjkBlob + " tail",
			links: {
				"a0|a1": {
					key: "a0|a1",
					aId: "a0",
					bId: "a1",
					aName: "TO".repeat(20),
					bName: "测试者".repeat(20),
					aLayer: 0,
					bLayer: 1,
					lastFrom: "b",
					lastTs: T0,
					count: 1,
					preview: cjkBlob + longBlob,
				},
			},
			wire: [
				{
					id: "x1",
					ts: T0,
					fromId: "a1",
					fromName: "测试者".repeat(20),
					fromLayer: 1,
					toId: "a0",
					toName: "TO".repeat(20),
					toLayer: 0,
					kind: "message",
					preview: cjkBlob + longBlob,
					sessionIds: ["s1"],
				},
			],
			selectedAgentId: "a0",
		});

		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[20, 10],
		] as const) {
			assertDims(renderFrame(stress, w, h), w, h);
		}

		const big = renderFrame(stress, 120, 40);
		// unicode names survive in the tree at a wide size
		expect(plainText(big)).toContain("Renée 汉字");
		expect(plainText(big)).toContain("测试者");
		// no raw ANSI from runtime text leaks into the frame beyond our own codes
		expect(plainText(big)).toContain("red");
		expect(plainText(big)).not.toContain("\x1b");
		expect(big).not.toContain("[31m");
	});

	test("tolerates links/wire referring to unknown agents and malformed fields", () => {
		const weird = mkState({
			agents: { a0: STATE.agents.a0! },
			links: {
				k1: {
					key: "k1",
					aId: "ghost1",
					bId: "ghost2",
					aName: "",
					bName: "",
					aLayer: -3,
					bLayer: 99,
					lastFrom: "b",
					lastTs: 0,
					count: 0,
					preview: "",
				},
			},
			wire: [
				{
					id: "w",
					ts: 0,
					fromId: "x",
					fromName: "",
					fromLayer: 7,
					toId: "y",
					toName: "",
					toLayer: 2,
					kind: "message",
					preview: "",
					sessionIds: [],
				},
			],
			logs: { a0: [mkLog({ id: "z", type: "assistant", text: "" })] },
			pending: {},
			scrollOffset: -99,
			tick: -4,
		});
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
		] as const) {
			assertDims(renderFrame(weird, w, h), w, h);
		}
	});

	test("tick changes spinner but frame stays exact across many ticks", () => {
		const seen = new Set<string>();
		for (let t = 0; t < 8; t++) {
			const f = renderFrame({ ...STATE, tick: t }, 80, 24);
			assertDims(f, 80, 24);
			seen.add(plainLines(f).find((r) => r.includes("[L0] TO")) ?? "");
		}
		// running status spinner animates through ▸ frames
		expect(seen.size).toBeGreaterThan(1);
	});
});
