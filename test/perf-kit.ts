// ---------------------------------------------------------------------------
// Shared fixtures + assertions for the PERFORMANCE REGRESSION tests
// (test/perf-*.test.ts).
//
// The performance work (per-entry memo in src/render.ts, overlay memo in
// src/mapgfx.ts, frame diffing in src/tui.ts) is an OPTIMISATION: it must not
// change a single byte of what the user sees. Everything here exists so those
// tests can assert INVARIANTS instead of implementation details:
//
//   * assertFrameDims  — exactly `height` lines, every line exactly `width`
//     display columns and SGR-reset terminated (the same contract
//     test/render.test.ts's assertDims pins).
//   * deepClone        — a structurally equal but object-IDENTITY-distinct
//     state, i.e. a cold cache key. "rendered from a clone" is the stand-in
//     for "rendered without any memo".
//   * perfState        — a ClientState covering the shapes the memo must not
//     break: multi-entry logs, markdown, a pending stream, links, a collapsed
//     variant, and a scroll offset.
//   * perfOverlayState — the smaller agent tree the pixel overlay needs.
//
// Nothing in this file touches the filesystem, the clock or the network.
// ---------------------------------------------------------------------------

import { expect } from "bun:test";
import { strWidth } from "../src/format";
import type { AgentSnapshot, ClientState, LinkState, LogEntry, WireMessage } from "../src/types";

/** Fixed wall-clock stamp for every fixture (never `Date.now()`). */
export const PERF_T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

/** Conversation pane fraction for wide terminals (src/render.ts). */
export const LEFT_FRACTION = 0.66;

// ---------------------------------------------------------------------------
// Dimensions
// ---------------------------------------------------------------------------

/**
 * The frame contract, asserted line by line: `height` lines, each exactly
 * `width` display columns, each terminated by an SGR reset.
 */
export function assertFrameDims(frame: string, w: number, h: number): string[] {
	const lines = frame.split("\n");
	expect(lines.length).toBe(h);
	for (const line of lines) {
		expect(strWidth(line)).toBe(w);
		expect(line.endsWith("\x1b[0m")).toBe(true);
	}
	return lines;
}

/**
 * Deep clone that DROPS object identity: the clone is a different object graph
 * with exactly the same content, so a memo keyed on object identity must treat
 * it as a cold entry and still produce the same bytes.
 */
export function deepClone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

// ---------------------------------------------------------------------------
// Agent / log builders
// ---------------------------------------------------------------------------

export function perfAgent(
	over: Partial<AgentSnapshot> & { id: string; name: string; layer: number },
): AgentSnapshot {
	return {
		sessionId: "s1",
		parentId: null,
		cwd: "/work/inception",
		task: "",
		context: null,
		status: "idle",
		createdAt: 0,
		updatedAt: PERF_T0,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		inboxCount: 0,
		...over,
	};
}

export function perfLog(over: Partial<LogEntry> & { id: string; type: LogEntry["type"]; text?: string }): LogEntry {
	return { ts: PERF_T0, text: "", ...over };
}

// ---------------------------------------------------------------------------
// The frame fixture (rich: multi-entry logs, markdown, links, a pending
// stream, an error, wire traffic)
// ---------------------------------------------------------------------------

export function perfState(over: Partial<ClientState> = {}): ClientState {
	const agents: Record<string, AgentSnapshot> = {
		a0: perfAgent({
			id: "a0",
			name: "TO",
			layer: 0,
			status: "running",
			task: "Orchestrate the session",
			createdAt: 1,
			runs: 2,
			turns: 7,
		}),
		a1: perfAgent({
			id: "a1",
			name: "Scout",
			layer: 1,
			parentId: "a0",
			status: "running",
			task: "Inspect the repository layout",
			createdAt: 2,
		}),
		a2: perfAgent({
			id: "a2",
			name: "Scribe",
			layer: 2,
			parentId: "a1",
			status: "running",
			task: "Draft the implementation plan with care",
			createdAt: 3,
		}),
		a3: perfAgent({
			id: "a3",
			name: "Fixer",
			layer: 3,
			parentId: "a2",
			status: "queued",
			task: "Patch the failing renderer",
			createdAt: 4,
		}),
		a4: perfAgent({
			id: "a4",
			name: "Renée",
			layer: 4,
			parentId: "a3",
			status: "idle",
			task: "Review unicode width handling",
			createdAt: 5,
		}),
		a5: perfAgent({
			id: "a5",
			name: "Deep",
			layer: 5,
			parentId: "a4",
			status: "running",
			task: "Verify deep layer coloring",
			createdAt: 6,
		}),
		a6: perfAgent({
			id: "a6",
			name: "Verifier",
			layer: 2,
			parentId: "a1",
			status: "error",
			task: "Re-run the test suite",
			error: "exit 1",
			createdAt: 7,
		}),
		a7: perfAgent({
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

	// Long enough that the conversation pane must WRAP and SCROLL: this is the
	// pane the per-entry memo wraps once and then reuses every frame.
	const toLogs: LogEntry[] = [
		perfLog({ id: "p1", ts: PERF_T0 + 1_000, type: "user", text: "Please inspect the repo and get the tests green." }),
		perfLog({
			id: "p2",
			ts: PERF_T0 + 2_000,
			type: "assistant",
			text:
				"On it — spawning a layer 1 agent to scout the layout. " +
				"This paragraph is deliberately long so the conversation pane has to wrap it across " +
				"several rows at every width the perf tests sweep, and so the memo has something " +
				"worth caching: a wrapped-lines array keyed to the entry.",
		}),
		perfLog({
			id: "p3",
			ts: PERF_T0 + 3_000,
			type: "tool_call",
			name: "spawn_agent",
			args: '{"name": "Scout", "layer": 1, "task": "inspect the repository layout"}',
		}),
		perfLog({
			id: "p4",
			ts: PERF_T0 + 4_000,
			type: "tool_result",
			name: "spawn_agent",
			ok: true,
			text: "spawned Scout (a1) at layer 1",
		}),
		perfLog({
			id: "p5",
			ts: PERF_T0 + 5_000,
			type: "assistant",
			text:
				"## Layout findings\n\n" +
				"- **12 source files**, tests green\n" +
				"- `src/render.ts` is the hot path\n" +
				"- one more bullet so the markdown block spans rows\n",
		}),
		perfLog({ id: "p6", ts: PERF_T0 + 5_500, type: "info", text: "Scout is now running." }),
		perfLog({
			id: "p7",
			ts: PERF_T0 + 6_000,
			type: "message_in",
			from: "Scout",
			text: "Layout mapped: 12 source files, tests green.",
		}),
		perfLog({
			id: "p8",
			ts: PERF_T0 + 7_000,
			type: "message_out",
			to: "Scout",
			text: "Great — hand off to Scribe for the plan.",
		}),
		// Streaming reasoning lives on pending.reasoning; a committed entry with a
		// reasoning-shaped body is an ordinary assistant line.
		perfLog({ id: "p9", ts: PERF_T0 + 7_500, type: "assistant", text: "weighing whether to memoise per entry" }),
		perfLog({
			id: "p10",
			ts: PERF_T0 + 8_000,
			type: "error",
			text: "tool web_search failed: rate limited (retry 1/4)",
		}),
		perfLog({
			id: "p11",
			ts: PERF_T0 + 9_000,
			type: "tool_result",
			name: "web_search",
			ok: false,
			text: "HTTP 429 Too Many Requests",
		}),
		perfLog({ id: "p12", ts: PERF_T0 + 10_000, type: "assistant", text: "Retrying with a narrower query." }),
		perfLog({ id: "p13", ts: PERF_T0 + 11_000, type: "user", text: "thanks — keep going, and keep the frame cheap" }),
		perfLog({ id: "p14", ts: PERF_T0 + 12_000, type: "assistant", text: "Will do. Memoising the wrap per entry." }),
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
			lastTs: PERF_T0 + 60_000,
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
			lastTs: PERF_T0 + 120_000,
			count: 2,
			preview: "draft the implementation plan",
		},
	};

	const wire: WireMessage[] = [
		{
			id: "w1",
			ts: PERF_T0,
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
			ts: PERF_T0 + 60_000,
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
			ts: PERF_T0 + 120_000,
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
	];

	return {
		session: {
			id: "s1",
			title: "Build the inception renderer",
			cwd: "/work/inception",
			createdAt: PERF_T0,
			updatedAt: PERF_T0,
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
		// A LIVE pending stream: the streaming path every tick rewrites.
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
		collapsed: false,
		...over,
	};
}

/** The plain "nothing special" state used as the baseline for before/after. */
export const PERF_STATE = perfState();

// ---------------------------------------------------------------------------
// The overlay fixture (src/mapgfx.ts): a small agent tree, TO + 4 children.
// Kept separate from perfState because the radial map renderer has its own
// geometry gates (>= 30x10 content cells, a slot cap, <= 15000 pane cells).
// ---------------------------------------------------------------------------

export function perfOverlayState(over: Record<string, unknown> = {}): ClientState {
	const agents: Record<string, AgentSnapshot> = {
		a0: perfAgent({ id: "a0", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		a1: perfAgent({ id: "a1", name: "Child1", layer: 1, parentId: "a0", status: "running", createdAt: 2 }),
		a2: perfAgent({ id: "a2", name: "Child2", layer: 1, parentId: "a0", status: "running", createdAt: 3 }),
		a3: perfAgent({ id: "a3", name: "Child3", layer: 2, parentId: "a1", status: "idle", createdAt: 4 }),
		a4: perfAgent({ id: "a4", name: "Child4", layer: 2, parentId: "a1", status: "running", createdAt: 5 }),
	};
	return {
		session: {
			id: "s1",
			title: "Demo",
			cwd: "/w",
			createdAt: 1,
			updatedAt: 1,
			rootAgentId: "a0",
		},
		agents,
		logs: {},
		wire: [],
		maxAgents: 8,
		slots: { running: 4, max: 29, queued: 0, totalAgents: 5, sessions: 1 },
		selectedAgentId: "a0",
		input: "",
		links: {
			"a0|a2": {
				key: "a0|a2",
				aId: "a0",
				bId: "a2",
				aName: "TO",
				bName: "Child2",
				aLayer: 0,
				bLayer: 1,
				lastFrom: "a",
				lastTs: 100,
				count: 3,
				preview: "hi",
			},
		},
		pending: {},
		scrollOffset: 0,
		tick: 0,
		banner: null,
		connected: true,
		collapsed: false,
		palette: null,
		mapFullscreen: false,
		attachments: [],
		...over,
	} as unknown as ClientState;
}

/** Overlay geometry used throughout the perf tests: 100x30 sixel, 10x20 px cells. */
export const OVERLAY_W = 100;
export const OVERLAY_H = 30;
export const OVERLAY_CELL = { widthPx: 10, heightPx: 20 };
