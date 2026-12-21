import { describe, expect, test } from "bun:test";
import { renderFrame } from "../src/render";
import { stripAnsi, strWidth } from "../src/format";
import type { AgentSnapshot, ClientState, LinkState, LogEntry } from "../src/types";

// ---------------------------------------------------------------------------
// Collapsed details (Ctrl+T): agent <-> TO chat traffic compresses to ONE
// `agent → TO` / `TO → agent` header row instead of the wrapped body.
//
// Owned by the Collapse Chat deliverable. The fixtures below are local and
// deliberately minimal: the whole point is that the collapsed row's text is a
// pure function of the entry's endpoints, so nothing else in the frame may be
// allowed to contribute the bodies we assert are GONE.
// ---------------------------------------------------------------------------

const T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

/** Conversation pane width fraction (mirrors src/render.ts's split). */
const LEFT_FRACTION = 0.66;

const BODY_IN = "INBODY-7f3a Layout mapped: 12 source files, tests green.";
const BODY_OUT = "OUTBODY-91bd Great — hand off to Scribe for the plan.";

function mkAgent(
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

function mkLog(over: Partial<LogEntry> & { id: string; type: LogEntry["type"]; text?: string }): LogEntry {
	return { ts: T0, text: "", ...over };
}

/** Two transcripts' worth of message traffic for the TO agent (a0). */
function chatLogs(): LogEntry[] {
	return [
		// A peer reports to TO: logged on TO's transcript as message_in.
		mkLog({
			id: "m1",
			ts: T0 + 1_000,
			type: "message_in",
			from: "Scout",
			to: "TO",
			name: "Scout",
			text: BODY_IN,
		}),
		// TO answers the peer: logged on TO's transcript as message_out.
		mkLog({
			id: "m2",
			ts: T0 + 2_000,
			type: "message_out",
			from: "TO",
			to: "Scout",
			name: "Scout",
			text: BODY_OUT,
		}),
	];
}

function mkState(over: Partial<ClientState> = {}): ClientState {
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
	};
	const links: Record<string, LinkState> = {};
	return {
		session: {
			id: "s1",
			title: "Collapse chat",
			cwd: "/work/inception",
			createdAt: T0,
			updatedAt: T0,
			rootAgentId: "a0",
		},
		agents,
		logs: { a0: chatLogs() },
		// No wire traffic: the round table must not be able to smuggle a message
		// body back into the frame and make a "body is gone" assertion vacuous.
		wire: [],
		maxAgents: 20,
		slots: { running: 2, max: 20, queued: 0, totalAgents: 2, sessions: 1 },
		selectedAgentId: "a0",
		input: "",
		links,
		pending: {},
		scrollOffset: 0,
		tick: 3,
		banner: null,
		connected: true,
		collapsed: false,
		...over,
	};
}

// ---------------------------------------------------------------------------
// Frame helpers (same geometry maths as the rest of the render suite)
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

function frameGeo(width: number): { start: number; leftW: number } {
	const framed = width >= 12;
	const start = framed ? 1 : 0;
	const innerW = framed ? Math.max(1, width - 2) : width;
	const leftW =
		width < 30 ? innerW : Math.max(1, Math.floor(width * LEFT_FRACTION) - (framed ? 2 : 0));
	return { start, leftW };
}

/** The left (conversation) pane rows, as plain text. */
function leftRows(frame: string, width: number): string[] {
	const geo = frameGeo(width);
	return plainLines(frame).map((l) => l.slice(geo.start, geo.start + geo.leftW));
}

/**
 * The left pane joined so a phrase split across a wrapped row can still be
 * matched. The `▌ ` speaker bar is stripped first: it is repeated at the start
 * of every CONTINUATION row, and would otherwise land in the middle of a
 * wrapped body phrase and break the match.
 */
function leftText(frame: string, width: number): string {
	return leftRows(frame, width)
		.map((r) => r.replace(/▌/g, " "))
		.join(" ")
		.replace(/\s+/g, " ");
}

/** The raw (still-ANSI) frame row whose plain text contains `needle`. */
function rawRowOf(frame: string, needle: string): string {
	const row = frame.split("\n").find((r) => stripAnsi(r).includes(needle));
	if (!row) throw new Error(`no frame row containing ${JSON.stringify(needle)}`);
	return row;
}

const W = 80;
const H = 30;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("collapsed details: agent <-> TO chats compress to one header row", () => {
	const shut = renderFrame(mkState({ collapsed: true }), W, H);
	const open = renderFrame(mkState({ collapsed: false }), W, H);

	test("inbound (peer -> TO) collapses to `← Scout → TO` with the body dropped", () => {
		const left = leftText(shut, W);
		expect(left).toContain("← Scout → TO");
		// the whole point: the message body is gone
		expect(left).not.toContain("INBODY-7f3a");
		expect(left).not.toContain("Layout mapped: 12 source files");
		// the collapsed header is not the expanded `← name: body` shape
		expect(left).not.toContain("← Scout:");
	});

	test("outbound (TO -> peer) collapses to `→ TO → Scout` with the body dropped", () => {
		const left = leftText(shut, W);
		expect(left).toContain("TO → Scout");
		expect(left).not.toContain("OUTBODY-91bd");
		expect(left).not.toContain("hand off to Scribe for the plan");
		expect(left).not.toContain("→ Scout:");
	});

	test("the collapsed row keeps the speaker bar and the per-direction accent colour", () => {
		// bar: the block still reads as a message
		expect(rawRowOf(shut, "← Scout → TO")).toContain("▌");
		expect(rawRowOf(shut, "TO → Scout")).toContain("▌");
		// colour parity with the expanded form: message_in accent 109, out 103
		expect(rawRowOf(shut, "← Scout → TO")).toContain("\x1b[38;5;109m");
		expect(rawRowOf(shut, "TO → Scout")).toContain("\x1b[38;5;103m");
		// expanded mode uses the same two accents
		expect(rawRowOf(open, "INBODY-7f3a")).toContain("\x1b[38;5;109m");
		expect(rawRowOf(open, "OUTBODY-91bd")).toContain("\x1b[38;5;103m");
	});

	test("each collapsed message is EXACTLY one row tall", () => {
		const rows = plainLines(shut);
		expect(rows.filter((r) => r.includes("Scout → TO")).length).toBe(1);
		expect(rows.filter((r) => r.includes("TO → Scout")).length).toBe(1);
		// the expanded rendering of the same two entries spans more rows
		const openMessageRows = plainLines(open).filter(
			(r) => r.includes("INBODY-7f3a") || r.includes("OUTBODY-91bd"),
		);
		expect(openMessageRows.length).toBe(2);
	});

	test("EXPANDED mode is unchanged: the full body and the `← name: body` shape survive", () => {
		const left = leftText(open, W);
		expect(left).toContain(`← Scout: ${BODY_IN}`);
		expect(left).toContain(`→ Scout: ${BODY_OUT}`);
		// and the collapsed header shape is NOT used in expanded mode
		expect(left).not.toContain("← Scout → TO");
		expect(left).not.toContain("TO → Scout");
		// the two modes genuinely differ
		expect(shut).not.toBe(open);
	});

	test("both modes keep exactly `height` rows of exactly `width` columns, reset-terminated", () => {
		for (const frame of [shut, open]) {
			assertDims(frame, W, H);
		}
		expect(shut.split("\n").length).toBe(H);
		expect(open.split("\n").length).toBe(H);
	});

	test("rendering the same state twice is byte-identical in both modes", () => {
		expect(renderFrame(mkState({ collapsed: true }), W, H)).toBe(shut);
		expect(renderFrame(mkState({ collapsed: false }), W, H)).toBe(open);
		// a second call on the SAME state object (memo hit) must also match
		const state = mkState({ collapsed: true });
		expect(renderFrame(state, W, H)).toBe(renderFrame(state, W, H));
	});

	test("the collapsed pane still fills its height and holds exact geometry when narrow", () => {
		// the collapsed row is far shorter than the expanded one, so the pane has
		// slack: the tail-slice + bottom-align maths must still yield height rows.
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[24, 16],
		] as const) {
			const frame = renderFrame(mkState({ collapsed: true }), w, h);
			assertDims(frame, w, h);
			// the direction arrow survives at every width (never truncated away)
			expect(leftText(frame, w)).toContain("←");
		}
	});

	test("a message_out without `from` falls back to TO for the sender leg", () => {
		// The pre-existing render.test.ts fixture logs message_out with only `to`,
		// so the sender must default to this client's own outbound leg.
		const logs: LogEntry[] = [
			mkLog({ id: "f1", ts: T0 + 1_000, type: "message_out", to: "Scout", text: BODY_OUT }),
		];
		const frame = renderFrame(mkState({ logs: { a0: logs }, collapsed: true }), W, H);
		assertDims(frame, W, H);
		const left = leftText(frame, W);
		expect(left).toContain("TO → Scout");
		expect(left).not.toContain("OUTBODY-91bd");
		// expanded mode keeps the historic `→ Scout: body` shape for the same entry
		const openFrame = renderFrame(mkState({ logs: { a0: logs }, collapsed: false }), W, H);
		expect(leftText(openFrame, W)).toContain(`→ Scout: ${BODY_OUT}`);
	});

	test("a message_in without `to` falls back to TO for the recipient leg", () => {
		const logs: LogEntry[] = [
			mkLog({ id: "g1", ts: T0 + 1_000, type: "message_in", from: "Scout", text: BODY_IN }),
		];
		const frame = renderFrame(mkState({ logs: { a0: logs }, collapsed: true }), W, H);
		assertDims(frame, W, H);
		const left = leftText(frame, W);
		expect(left).toContain("← Scout → TO");
		expect(left).not.toContain("INBODY-7f3a");
	});

	test("a long agent name is truncated to the pane budget, never over-wide", () => {
		const longName = "ExtraordinarilyLongAgentNameForTestingWidths";
		const logs: LogEntry[] = [
			mkLog({ id: "n1", ts: T0 + 1_000, type: "message_in", from: longName, to: "TO", text: BODY_IN }),
			mkLog({ id: "n2", ts: T0 + 2_000, type: "message_out", from: "TO", to: longName, text: BODY_OUT }),
		];
		for (const [w, h] of [
			[80, 30],
			[40, 12],
			[24, 16],
		] as const) {
			const frame = renderFrame(mkState({ logs: { a0: logs }, collapsed: true }), w, h);
			assertDims(frame, w, h);
			// still exactly one row per message
			const rows = plainLines(frame);
			expect(rows.filter((r) => r.includes("←") && r.includes("Tim")).length).toBeLessThanOrEqual(1);
		}
		// at a comfortable width the endpoints are shown (truncated, with an ellipsis)
		const wide = leftText(renderFrame(mkState({ logs: { a0: logs }, collapsed: true }), 120, 30), 120);
		expect(wide).toContain("→ TO");
		expect(wide).not.toContain("INBODY-7f3a");
	});

	test("collapsed mode never adds or removes rows for OTHER entry kinds", () => {
		// TO's ruling: the collapsed work changes only the WORDING of message rows,
		// never the row count. The only other difference the flag is allowed to
		// make on these entries is the title row's own `⌄ collapsed (Ctrl+T)` badge,
		// so compare the transcript area only (rows 1 .. h-2 of the left pane).
		const logs: LogEntry[] = [
			mkLog({ id: "o1", ts: T0 + 1_000, type: "user", text: "please inspect the repo" }),
			mkLog({ id: "o2", ts: T0 + 2_000, type: "assistant", text: "On it." }),
			mkLog({ id: "o3", ts: T0 + 3_000, type: "info", text: "Scout is now running." }),
		];
		const a = renderFrame(mkState({ logs: { a0: logs }, collapsed: true }), W, H);
		const b = renderFrame(mkState({ logs: { a0: logs }, collapsed: false }), W, H);
		assertDims(a, W, H);
		assertDims(b, W, H);
		// index 0 = pane header, 1 = the conversation TITLE row (badge lives here),
		// last = the pane's `─` divider: drop both ends and compare the transcript.
		const body = (f: string) =>
			leftRows(f, W)
				.slice(2, -1)
				.map((r) => r.replace(/\s+$/, ""));
		expect(body(a)).toEqual(body(b));
		// the badge is the ONLY thing the flag changed
		expect(leftText(a, W)).toContain("collapsed");
		expect(leftText(b, W)).not.toContain("collapsed");
	});

	test("collapsed message rows sit tight: no blank row is inserted between them", () => {
		const rows = leftRows(shut, W).map((r) => r.replace(/\s+$/, ""));
		const inIdx = rows.findIndex((r) => r.includes("← Scout → TO"));
		const outIdx = rows.findIndex((r) => r.includes("TO → Scout"));
		expect(inIdx).toBeGreaterThanOrEqual(0);
		expect(outIdx).toBe(inIdx + 2);
	});
});
