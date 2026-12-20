import { describe, expect, test } from "bun:test";
import {
	cleanInput,
	renderFrame,
	renderInputLines,
	contextGauge,
	contextGaugeCodes,
	contextUseOf,
} from "../src/render";
import { markdownToPlain } from "../src/markdown";
import { getTheme } from "../src/theme";
import { openModelPickerState } from "../src/modelpick";
import { charWidth, plainWidth, stripAnsi, strWidth, formatShortClock } from "../src/format";
import {
	CAT_FACE_ONE_LINE,
	CAT_FACE_ONE_LINE_WIDTH,
	CAT_FACE_SMALL,
	CAT_FACE_SMALL_LINE_WIDTHS,
	CAT_FACE_SMALL_WIDTH,
	CAT_LOGO,
	CAT_LOGO_WIDTH,
	LOGO_PINK,
} from "../src/logo";
import type {
	AgentSnapshot,
	ClientState,
	LinkState,
	LogEntry,
	WireMessage,
} from "../src/types";

// ---------------------------------------------------------------------------
// Theme-aware colour pins
// ---------------------------------------------------------------------------

/**
 * The colour pins in this file assert SGR sequences, and every one of those
 * numbers now comes from the ACTIVE THEME (src/theme.ts) instead of a literal in
 * src/render.ts. A pin therefore has to read its expected number from the same
 * place the renderer does: `getTheme("midnight").roles`. The value must stay
 * identical to the legacy literal — only the SOURCE of the number changed — so
 * a failure here means the palette drifted, not that the test is stale.
 *
 * `midnight` is the default theme and the one every fixture in this file renders
 * with (no fixture sets `state.theme`), so the pins stay meaningful: they lock
 * the shipped look while letting Theme Core retune a role without a test edit.
 */
const ROLES = getTheme("midnight").roles;

/** Foreground SGR for a palette index, e.g. `sgrFg(ROLES.user)`. */
const sgrFg = (n: number) => `\x1b[38;5;${n}m`;
/** Background SGR for a palette index. */
const sgrBg = (n: number) => `\x1b[48;5;${n}m`;

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

export const T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

/** Conversation pane width: 66% of the frame (the redesign widened it from 44%). */
const LEFT_FRACTION = 0.66;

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
		collapsed: false,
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

/**
 * Un-animate the "working" border (src/borderfx.ts): while work is in flight
 * `renderFrame` paints `█▓▒░` squares over the frame's straight rails, so a
 * test that asserts the STATIC border shape — or compares border bytes across
 * ticks — maps them back to the rail they replaced.
 *
 * Deliberately POSITIONAL: only cells on the frame perimeter are touched (every
 * cell of the first/last row, and the two side columns of the rows in between).
 * `█` is also the prompt's cursor block, so a blind glyph sweep would eat the
 * user's caret — that is a bug this helper must not have. Corners and junctions
 * are never painted by the overlay (they are frame geometry), so they survive.
 */
const FX_PAINT = new Set(["█", "▓", "▒", "░"]);
// The exact escape block the overlay injects for one painted cell:
// reset + fg(colour) + optional bold (heads) + glyph + reset. The overlay then
// replays the border styling that was in effect, which it tracks as the SGR
// sequences seen since the last reset — so the replay is exactly `style`.
const FX_BLOCK = /^\x1b\[0m\x1b\[38;5;\d+m(?:\x1b\[1m)?[█▓▒░]\x1b\[0m/;
const ESC_ONE = /^\x1b(?:\[[0-9;?]*[A-Za-z]|[@-Z\\-_])/;
function unmoved(frame: string): string {
	const rows = frame.split("\n");
	return rows
		.map((row, i) => {
			const edgeRow = i === 0 || i === rows.length - 1;
			const total = strWidth(row);
			let col = 0;
			let p = 0;
			let out = "";
			let style = "";
			while (p < row.length) {
				const onPerimeter = edgeRow || col === 0 || col === total - 1;
				if (row[p] === "\x1b") {
					const block = onPerimeter ? FX_BLOCK.exec(row.slice(p)) : null;
					if (block) {
						// Put the rail back, then swallow the replayed styling so the
						// row's bytes match the undecorated render at ANY tick/column.
						out += edgeRow ? "─" : "│";
						col += 1;
						p += block[0].length + style.length;
						continue;
					}
					const esc = ESC_ONE.exec(row.slice(p));
					const seq = esc ? esc[0] : row[p]!;
					out += seq;
					if (/^\x1b\[0*(?:;0*)*m$/.test(seq)) style = "";
					else if (/^\x1b\[[0-9;]*m$/.test(seq)) style += seq;
					p += seq.length;
					continue;
				}
				const glyph = String.fromCodePoint(row.codePointAt(p)!);
				out += glyph;
				col += strWidth(glyph);
				p += glyph.length;
			}
			return out;
		})
		.join("\n");
}

function collapsed(frame: string): string {
	return stripAnsi(frame).replace(/\s+/g, " ");
}

/**
 * Outer-frame geometry for a terminal `width`: framed terminals (W >= 12) have
 * side rails at columns 0 and W-1, an interior W-2 wide, and the split keeps
 * the right pane's historical width by taking the frame columns from the left.
 */
function frameGeo(width: number): {
	framed: boolean;
	start: number;
	innerW: number;
	leftW: number;
	divider: number;
	rightStart: number;
	rightEnd: number;
} {
	const framed = width >= 12;
	const start = framed ? 1 : 0;
	const innerW = framed ? Math.max(1, width - 2) : width;
	const leftW =
		width < 30
			? innerW
			: Math.max(1, Math.floor(width * LEFT_FRACTION) - (framed ? 2 : 0));
	return {
		framed,
		start,
		innerW,
		leftW,
		divider: start + leftW,
		rightStart: framed ? start + leftW + 1 : leftW + 1,
		rightEnd: framed ? width - 1 : width,
	};
}

/** Text of the left (conversation) pane, joined so wrapped phrases can be matched. */
function leftText(frame: string, width: number): string {
	const geo = frameGeo(width);
	return plainLines(frame)
		.map((l) => l.slice(geo.start, geo.start + geo.leftW))
		.join(" ")
		.replace(/\s+/g, " ");
}

/** The right (agent map / round table) pane lines of a frame. */
function rightLines(frame: string, width: number): string[] {
	const geo = frameGeo(width);
	return plainLines(frame).map((l) => l.slice(geo.rightStart, geo.rightEnd));
}

/** Right-pane rows as the map sees them (trailing padding stripped). */
function rightText(frame: string, width: number): string[] {
	return rightLines(frame, width).map((l) => l.replace(/\s+$/, ""));
}

/** The right-pane row for `needle` (trailing padding stripped). */
function rightRow(frame: string, width: number, needle: string): string | undefined {
	return rightText(frame, width).find((r) => r.includes(needle));
}

/** True when the raw (still-ANSI) line whose plain text contains `needle` carries `code`. */
function rawLineHas(frame: string, needle: string, code: string): boolean {
	const line = frame.split("\n").find((r) => stripAnsi(r).includes(needle));
	return !!line && line.includes(code);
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
// Pane split
// ---------------------------------------------------------------------------

describe("pane split", () => {
	test("conversation pane is 66% of the width; the divider separates the panes", () => {
		// Framed 120 cols: outer rails at 0/119, interior 118; left 77 -> divider at 78, right pane 40 wide
		const frame = renderFrame(STATE, 120, 40);
		assertDims(frame, 120, 40);
		const geo = frameGeo(120);
		expect(geo.innerW).toBe(118);
		expect(geo.leftW).toBe(77);
		expect(geo.divider).toBe(78);
		expect(geo.rightEnd - geo.rightStart).toBe(40);
		const body = plainLines(frame).slice(2, -3); // skip the header + title row
		expect(body.length).toBeGreaterThan(10);
		for (const row of body) {
			expect(row[geo.divider]).toBe("│");
		}
		// the right pane holds the agent map, the left one the transcript
		const right = rightText(frame, 120).join("\n");
		expect(right).toContain("AGENT MAP");
		expect(right).not.toContain("Please inspect the repo");
		expect(leftText(frame, 120)).toContain("Please inspect the repo and get the tests green.");
	});

	test("long transcript text is wrapped at the wider pane, not the old 44% slice", () => {
		const sentence = "WIDEPANECHECK Lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor.";
		const s = mkState({ logs: { a0: [mkLog({ id: "w", type: "user", text: sentence })] }, pending: {} });
		const frame = renderFrame(s, 120, 40);
		const geo = frameGeo(120);
		// the first rendered row carries far more than the old 44% slice could hold
		const row = plainLines(frame).find((r) => r.includes("WIDEPANECHECK"))!;
		expect(row).toBeDefined();
		const left = row.slice(geo.start, geo.start + geo.leftW);
		expect(left).toContain("consectetur");
		// the line carries content past the old 44% slice (52 columns), which proves
		// the transcript is laid out for the wider pane (the clean transcript has no
		// timestamp gutter, so text starts 6 columns earlier than it used to)
		expect(left.replace(/\s+$/, "").length).toBeGreaterThan(Math.floor(120 * 0.44));
	});

	test("narrow terminals stack the panes instead of splitting them", () => {
		for (const [w, h] of [
			[20, 10],
			[24, 16],
			[28, 12],
			[29, 7],
		] as const) {
			const frame = renderFrame(STATE, w, h);
			assertDims(frame, w, h);
		}
	});
});

// ---------------------------------------------------------------------------
// Header / footer / input
// ---------------------------------------------------------------------------

describe("header, input and footer", () => {
	// STATE has agents running, so the "working" border animation paints a couple
	// of `█▓▒░` squares on the perimeter: un-animate them before asserting the
	// static border shape (the header, its brand and its text are untouched).
	const frame = unmoved(renderFrame(STATE, 120, 40));
	const plain = plainText(frame);

	test("header is clean: brand, session title and connection only, no counters or session id", () => {
		const header = plainLines(frame)[0]!;
		expect(header).toContain("INCEPTION");
		expect(header).toContain("Build the inception renderer");
		expect(header).toContain("● connected");
		// The old cluttered metadata is gone from the top bar.
		expect(header).not.toContain("session s1");
		expect(header).not.toContain("slots ");
		expect(header).not.toContain("queued ");
		expect(header).not.toContain("agents ");
		// Soft rounded header: starts with the cat face after the corner, no heavy bg bar.
		expect(header.startsWith(`╭ ${CAT_FACE_ONE_LINE} INCEPTION · Build the inception renderer`)).toBe(true);
		expect(header.endsWith("╮")).toBe(true);
		expect(header).not.toContain("◆");
		// …and the face is drawn in one of the LOGO_PINK colours.
		const rawHeader = frame.split("\n")[0]!;
		const faceAt = rawHeader.indexOf(CAT_FACE_ONE_LINE);
		expect(faceAt).toBeGreaterThan(-1);
		const beforeFace = rawHeader.slice(0, faceAt);
		expect(LOGO_PINK.some((c) => beforeFace.includes(`\x1b[38;5;${c}m`))).toBe(true);
		// softer chrome: the header is no longer a full-width bg(236) strip
		expect(rawHeader).not.toContain("\x1b[48;5;236m");
	});

	test("input line shows prompt, text and cursor block", () => {
		expect(plain).toContain("> please run the tests█");
		expect(frame).toContain("█");
	});

	test("footer shows concise key help and send → TO", () => {
		const footer = plainLines(frame)[plainLines(frame).length - 1]!;
		expect(footer).toContain("Tab");
		expect(footer).toContain("^T");
		expect(footer).toContain("/help");
		expect(footer).toContain("send → TO");
		// clean footer: scroll/quit noise is moved to /help and HELP_TEXT
		expect(footer).not.toContain("PgUp/PgDn");
		expect(footer).not.toContain("^C quit");
	});

	test("long input wraps across several full-width lines with the tail visible", () => {
		const longInput = "A".repeat(200) + "MIDDLE" + "B".repeat(50) + "TAILEND";
		const f = renderFrame(mkState({ input: longInput }), 60, 15);
		assertDims(f, 60, 15);
		const rows = plainLines(f);
		// the tail of the input is on screen
		expect(rows.some((r) => r.includes("TAILEND"))).toBe(true);
		// the cursor block is present on the row that shows the end of the input
		const tailRow = rows.find((r) => r.includes("TAILEND"))!;
		expect(tailRow).toContain("█");
		// the input spans several rendered rows (it wraps instead of scrolling)
		const inputRows = rows.filter((r) => /A{5,}|B{5,}|MIDDLE|TAILEND/.test(r));
		expect(inputRows.length).toBeGreaterThanOrEqual(2);
		// continuation rows are indented, the prompt only on the first shown row
		expect(inputRows.filter((r) => r.includes("> ")).length).toBeLessThanOrEqual(1);
		// the head of the input is windowed out (200 leading A's cannot all fit)
		expect(rows.some((r) => r.includes("A".repeat(200)))).toBe(false);
	});

	test("renderInputLines wraps to at most 4 lines with a prompt, indents and a cursor", () => {
		const longInput = "A".repeat(200) + "MIDDLE" + "B".repeat(50) + "TAILEND";
		const lines = renderInputLines(mkState({ input: longInput }), 60);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.length).toBeLessThanOrEqual(4);
		for (const l of lines) {
			expect(strWidth(l)).toBe(60);
			expect(l.endsWith("\x1b[0m")).toBe(true);
		}
		// the prompt only on the first shown line, continuation lines indented 3 spaces
		expect(plainText(lines[0]!).startsWith("> ")).toBe(true);
		for (const l of lines.slice(1)) expect(plainText(l).startsWith("   ")).toBe(true);
		// the cursor block closes the last shown line
		expect(plainText(lines[lines.length - 1]!)).toContain("█");
		expect(plainText(lines[lines.length - 1]!)).toContain("TAILEND█");
		// the head of the input is windowed out, the tail is what is shown
		expect(plainText(lines.join("\n"))).not.toContain("A".repeat(100));
		// a short input stays a single line
		const short = renderInputLines(mkState({ input: "please run the tests" }), 60);
		expect(short.length).toBe(1);
		expect(plainText(short[0]!)).toContain("> please run the tests█");
	});

	test("wrapped input shrinks the body but keeps the frame exactly height lines", () => {
		const longInput = "A".repeat(200) + "TAILEND";
		const f = renderFrame(mkState({ input: longInput }), 60, 15);
		const lines = assertDims(f, 60, 15);
		expect(lines.length).toBe(15);
		expect(plainText(f)).toContain("TAILEND");
		// still exactly one footer at the bottom and one header at the top
		expect(lines[0]).toContain("INCEPTION");
		expect(lines[lines.length - 1]).toContain("send → TO");
		// the wrapped input eats body rows: the same frame with a short input has more transcript rows
		const shortFrame = renderFrame(mkState({ input: "short" }), 60, 15);
		assertDims(shortFrame, 60, 15);
		// Count true body rows by the pane divider at the 66% column, not the
		// prompt-bar side borders (which are also `│`).
		const bodyRows = (fr: string) =>
			plainLines(fr)
				.slice(1, -1)
				.filter((r) => r[frameGeo(60).divider] === "│").length;
		expect(bodyRows(f)).toBeLessThan(bodyRows(shortFrame));
		// and the same holds for a tiny frame
		assertDims(renderFrame(mkState({ input: longInput }), 40, 10), 40, 10);
	});

	test("banner replaces footer and is colored by level", () => {
		const info = renderFrame(
			mkState({ banner: { level: "info", text: "Connected to daemon — ready", ts: T0 } }),
			120,
			40,
		);
		assertDims(info, 120, 40);
		expect(plainText(info)).toContain("Connected to daemon — ready");
		expect(info).toContain("\x1b[48;5;237m"); // muted info band (was 24)

		const err = renderFrame(
			mkState({ banner: { level: "error", text: "RPC failed: socket closed", ts: T0 } }),
			80,
			24,
		);
		assertDims(err, 80, 24);
		expect(plainText(err)).toContain("RPC failed: socket closed");
		expect(err).toContain("\x1b[48;5;95m"); // muted error band (was 88)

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
		expect(f).toContain("\x1b[48;5;95m"); // muted disconnected band (was 52)
	});
});
// ---------------------------------------------------------------------------
// Input caret (editing cursor)
// ---------------------------------------------------------------------------

describe("input caret", () => {
	// `renderInputLines` is the pure surface for the caret: the `█` block is the
	// insertion point and sits at CODEPOINT index `state.inputCursor`.
	test("with no inputCursor the caret sits at the end of the input", () => {
		const lines = renderInputLines(mkState({ input: "please run the tests" }), 60);
		expect(lines.length).toBe(1);
		expect(plainText(lines[0]!)).toContain("> please run the tests█");
	});

	test("inputCursor moves the block before the character at that index", () => {
		const at = (i: number) =>
			plainText(renderInputLines(mkState({ input: "please run the tests", inputCursor: i }), 60)[0]!);
		expect(at(0)).toContain("> █please run the tests");
		expect(at(6)).toContain("> please█ run the tests");
		expect(at(13)).toContain("> please run th█e tests");
		// index === length is the same as "at the end"
		expect(at(21)).toContain("> please run the tests█");
	});

	test("out-of-range inputCursor is clamped into the input", () => {
		const st = (i: number) => mkState({ input: "abc", inputCursor: i });
		expect(plainText(renderInputLines(st(999), 60)[0]!)).toContain("> abc█");
		expect(plainText(renderInputLines(st(-5), 60)[0]!)).toContain("> █abc");
		// fractional values floor
		expect(plainText(renderInputLines(st(1.9), 60)[0]!)).toContain("> a█bc");
	});

	test("the caret is always exactly one block, even on empty input", () => {
		for (const inputCursor of [undefined, 0, 3]) {
			const lines = renderInputLines(mkState({ input: "", inputCursor }), 60);
			const p = plainText(lines[0]!);
			expect(p.split("█").length - 1).toBe(1);
			expect(p).toContain("> █");
		}
	});

	test("inputCursor is a codepoint index, not a UTF-16 offset", () => {
		// "a<emoji>b" is 3 codepoints but 4 UTF-16 units
		const cp = (i: number) => plainText(renderInputLines(mkState({ input: "a😀b", inputCursor: i }), 60)[0]!);
		expect(cp(0)).toContain("> █a😀b");
		expect(cp(1)).toContain("> a█😀b");
		expect(cp(2)).toContain("> a😀█b");
		expect(cp(3)).toContain("> a😀b█");
	});

	test("the caret window follows the caret when it is not at the end", () => {
		const longInput = "A".repeat(200) + "MIDDLE" + "B".repeat(50) + "TAILEND";
		const head = renderInputLines(mkState({ input: longInput, inputCursor: 0 }), 60);
		expect(head.length).toBeGreaterThan(1);
		expect(head.length).toBeLessThanOrEqual(4);
		// the caret is on screen at the very start of the input…
		expect(plainText(head[0]!)).toContain("> █AAAA");
		// …so the head is shown instead of the tail
		expect(head.some((l) => plainText(l).includes("TAILEND"))).toBe(false);

		// the default (caret at the end) still shows the tail (see the long-input tests)
		const tail = renderInputLines(mkState({ input: longInput }), 60);
		expect(plainText(tail[tail.length - 1]!)).toContain("TAILEND█");
		expect(tail.some((l) => plainText(l).includes("> █AAAA"))).toBe(false);
	});

	test("every caret position keeps the input at exact width and height limits", () => {
		for (const W of [10, 24, 40, 60, 80]) {
			for (const inputCursor of [0, 1, 3, 11, 400]) {
				const lines = renderInputLines(mkState({ input: "hello world", inputCursor }), W);
				expect(lines.length).toBeGreaterThanOrEqual(1);
				expect(lines.length).toBeLessThanOrEqual(4);
				for (const l of lines) expect(strWidth(l)).toBe(W);
				// exactly one caret block across the shown rows
				expect(plainText(lines.join("")).split("█").length - 1).toBe(1);
			}
		}
	});

	test("a caret mid-input does not break the frame", () => {
		const f = renderFrame(mkState({ input: "please run the tests", inputCursor: 6 }), 80, 24);
		assertDims(f, 80, 24);
		const rows = plainLines(f);
		expect(rows[rows.length - 2]).toContain("> please█ run the tests");
		// the caret is an insertion point, not a replacement: the input text is intact
		expect(plainText(f)).toContain("please");
		expect(plainText(f)).toContain("run the tests");
		// the same holds for a long input with the caret at the start
		const longInput = "A".repeat(200) + "TAILEND";
		const g = renderFrame(mkState({ input: longInput, inputCursor: 0 }), 60, 15);
		assertDims(g, 60, 15);
		expect(plainLines(g).some((r) => r.includes("> █AAAA"))).toBe(true);
	});

	test("the caret is steady — no tick reads, identical across ticks", () => {
		const a = renderInputLines(mkState({ input: "hello world", inputCursor: 4, tick: 0 }), 60);
		const b = renderInputLines(mkState({ input: "hello world", inputCursor: 4, tick: 7 }), 60);
		expect(b).toEqual(a);
		expect(plainText(a[0]!)).toContain("> hell█o world");
	});

	test("cleanInput is exported and normalises control characters", () => {
		// the renderer's own sanitiser, shared with the editor so the caret index
		// and the rendered text are always measured against the same string.
		expect(cleanInput("plain text")).toBe("plain text");
		expect(cleanInput(undefined)).toBe("");
		expect(cleanInput(null)).toBe("");
		// ANSI is stripped, tabs become two spaces, C0 controls are dropped…
		expect(cleanInput("\x1b[31mred\x1b[0m")).toBe("red");
		expect(cleanInput("a\tb")).toBe("a  b");
		expect(cleanInput("a\x07b")).toBe("ab");
		// …and a newline survives (wrapInputLines turns it into a hard break)
		expect(cleanInput("a\nb")).toBe("a\nb");
	});

	test("newlines in the input start a new row and the caret still lands", () => {
		const lines = renderInputLines(mkState({ input: "line one\nline two", inputCursor: 12 }), 60);
		expect(lines.length).toBe(2);
		for (const l of lines) expect(strWidth(l)).toBe(60);
		expect(plainText(lines[0]!)).toContain("> line one");
		expect(plainText(lines[1]!)).toContain("   lin█e two");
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

	test("title row shows selected agent, layer and status glyph; the switch hint lives only in the footer", () => {
		const titleRow = rows.find((r) => r.includes("▸ TO") && r.includes("[L0]"))!;
		expect(titleRow).toBeDefined();
		expect(titleRow).toContain("▸ TO [L0]");
		// tick 3 -> spinner frame "◒"
		expect(titleRow).toContain("◒ running");
		// R2: no duplicated "(Tab: switch agent)" in the title — the footer says it once.
		expect(titleRow).not.toContain("(Tab: switch agent)");
		expect(titleRow).not.toContain("(Tab ⇄)");
		const footer = rows[rows.length - 1]!;
		expect(footer).toContain("Tab");
		expect(footer).toContain("switch");
	});

	test("every log type renders with an icon and its text", () => {
		const left = leftText(frame, 120);
		// user / assistant / tool_call / tool_result / info / error / message_in / message_out
		expect(left).toContain("❯ YOU: Please inspect the repo and get the tests green.");
		expect(left).toContain("● assistant: On it — spawning a layer 1 agent to scout the layout.");
		expect(rows.some((r) => r.includes("⚙ spawn_agent") && r.includes('{"name": "Scout", "layer": 1}'))).toBe(true);
		expect(rows.some((r) => r.includes("↳ spawn_agent") && r.includes("spawned Scout (a1) at layer 1"))).toBe(true);
		expect(left).toContain("· Scout is now running.");
		expect(left).toContain("← Scout: Layout mapped: 12 source files, tests green.");
		expect(left).toContain("→ Scout: Great — hand off to Scribe for the plan.");
		expect(left).toContain("✕ tool web_search failed: rate limited (retry 1/4)");
		expect(rows.some((r) => r.includes("✗ web_search") && r.includes("HTTP 429 Too Many Requests"))).toBe(true);
		expect(left).toContain("● assistant: Retrying with a narrower query.");
		// every per-type icon is still rendered somewhere in the transcript
		for (const icon of ["❯", "●", "⚙", "↳", "·", "←", "→", "✕", "✗"]) {
			expect(rows.some((r) => r.includes(icon))).toBe(true);
		}
	});

	test("speaker labels separate who is talking (YOU / assistant / peer names)", () => {
		const left = leftText(frame, 120);
		// user messages are labelled YOU, agent messages carry their name
		expect(left).toContain("YOU");
		expect(left).toContain("Scout");
		// the label sits next to the icon on the same rendered row
		const userRow = rows.find((r) => r.includes("Please inspect the repo"))!;
		expect(userRow).toContain("YOU");
		expect(userRow).toContain("❯");
		expect(userRow.indexOf("YOU")).toBeGreaterThan(userRow.indexOf("❯"));
		// tool rows are not speakers and carry no YOU label
		const toolRow = rows.find((r) => r.includes("⚙ spawn_agent"))!;
		expect(toolRow).not.toContain("YOU");
		// assistant rows carry the assistant speaker label, not YOU
		const assistantRow = rows.find((r) => r.includes("On it — spawning"))!;
		expect(assistantRow).toContain("●");
		expect(assistantRow).not.toContain("YOU");
	});

	test("a left-gutter accent bar marks user / agent / message blocks only", () => {
		const bar = "▌";
		const rawRows = frame.split("\n");
		const rawOf = (needle: string) => rawRows.find((r) => stripAnsi(r).includes(needle))!;
		// speaker blocks carry the bar
		expect(rawOf("Please inspect the repo")).toContain(bar);
		expect(rawOf("On it — spawning")).toContain(bar);
		expect(rawOf("Layout mapped: 12 source files")).toContain(bar);
		expect(rawOf("Great — hand off to Scribe")).toContain(bar);
		// tool / meta rows do not
		expect(rawOf("⚙ spawn_agent")).not.toContain(bar);
		expect(rawOf("↳ spawn_agent")).not.toContain(bar);
		expect(rawOf("· Scout is now running.")).not.toContain(bar);
		expect(rawOf("✕ tool web_search failed")).not.toContain(bar);
		// the bar is coloured by speaker, from the theme's roles: user 215 (the
		// warm peach — a deliberate deviation from the legacy 111, so the user
		// can tell their own message from TO's), assistant 110, in 109, out 103.
		// Asserted per ROW: a bare `frame.toContain(fg(111))` passed vacuously
		// once 111 became midnight's L1 layer colour.
		expect(rawOf("Please inspect the repo")).toContain(sgrFg(215));
		expect(rawOf("On it — spawning")).toContain(sgrFg(110));
		expect(rawOf("Layout mapped: 12 source files")).toContain(sgrFg(109));
		expect(rawOf("Great — hand off to Scribe")).toContain(sgrFg(103));
		// the user's bar is NOT the assistant's colour, and not the legacy 111
		expect(rawOf("Please inspect the repo")).not.toContain(sgrFg(110));
		expect(rawOf("Please inspect the repo")).not.toContain(sgrFg(111));
	});

	test("consecutive speakers sit tight with no blank separator rows", () => {
		const logs: LogEntry[] = [
			mkLog({ id: "b1", type: "user", text: "USERBLOCK one" }),
			mkLog({ id: "b2", type: "assistant", text: "ASSISTANTBLOCK reply" }),
			mkLog({ id: "b3", type: "tool_call", name: "spawn_agent", args: "{}" }),
			mkLog({ id: "b4", type: "tool_result", name: "spawn_agent", ok: true, text: "TOOLRESULT done" }),
			mkLog({ id: "b5", type: "user", text: "USERBLOCK two" }),
		];
		const s = mkState({ logs: { a0: logs }, pending: {} });
		const f = renderFrame(s, 120, 40);
		assertDims(f, 120, 40);
		const left = plainLines(f).map((l) => l.slice(frameGeo(120).start, frameGeo(120).divider).replace(/\s+$/, ""));
		const at = (needle: string) => left.findIndex((l) => l.includes(needle));
		const i1 = at("USERBLOCK one");
		const i2 = at("ASSISTANTBLOCK reply");
		const i3 = at("⚙ spawn_agent");
		const i4 = at("↳ spawn_agent");
		const i5 = at("USERBLOCK two");
		expect(i1).toBeGreaterThanOrEqual(0);
		expect(i2).toBeGreaterThan(i1);
		expect(i3).toBeGreaterThan(i2);
		expect(i4).toBeGreaterThan(i3);
		expect(i5).toBeGreaterThan(i4);
		// clean transcript: every speaker change is adjacent — no blank rows
		expect(i2 - i1).toBe(1);
		expect(i3 - i2).toBe(1);
		expect(i4 - i3).toBe(1);
		expect(i5 - i4).toBe(1);
		// and no timestamp gutter prefixes the rows
		expect(left[i1]).not.toMatch(/^\d\d:\d\d /);
		expect(left[i3]).not.toMatch(/^\d\d:\d\d /);
	});

	test("assistant markdown is rendered with styling and keeps the geometry invariant", () => {
		const md = "## Title\n\n- **bold** item\n- `code`\n\n```js\nconst x = 1;\n```";
		const s = mkState({ logs: { a0: [mkLog({ id: "md", type: "assistant", text: md })] }, pending: {} });
		const f = renderFrame(s, 120, 40);
		assertDims(f, 120, 40);
		for (const word of ["Title", "bold", "item", "code", "const x = 1;"]) {
			const row = plainLines(f).find((r) => r.includes(word));
			expect(row).toBeDefined();
			// every rendered row is exactly `width` wide
			expect(strWidth(row!)).toBe(120);
		}
		// and every raw row closes with an SGR reset
		for (const raw of f.split("\n")) expect(raw.endsWith("\x1b[0m")).toBe(true);
		const left = leftText(f, 120);
		expect(left).toContain("Title");
		expect(left).toContain("bold item");
		expect(left).toContain("const x = 1;");
		// markdown syntax itself is consumed, not printed raw
		expect(left).not.toContain("```");
		expect(left).not.toContain("**");
		// the heading is emphasised (bold) somewhere in the frame
		expect(f).toContain("\x1b[1m");
		// and the markdown module agrees on the plain words
		expect(markdownToPlain(md, 60).join(" ")).toContain("const x = 1;");
	});

	test("pending reasoning is dim italic and pending content ends with a cursor", () => {
		const left = leftText(frame, 120);
		expect(left).toContain("… thinking: checking the build output for failures");
		expect(left).toContain("I will re-run the test suite now and report back with the results.▍");
		expect(frame).toContain("\x1b[3m"); // italic for thinking
		expect(plain).toContain("▍");
		expect(left).not.toContain("… thinking:  "); // single spacing after label wrapping
	});

	test("pending content is markdown-rendered too", () => {
		const s = mkState({
			logs: { a0: [] },
			pending: {
				a0: { reasoning: "", content: "## Streaming\n\n- **bold** item\n- `code`\n\n```js\nconst x = 1;\n```" },
			},
		});
		const f = renderFrame(s, 120, 40);
		assertDims(f, 120, 40);
		const left = leftText(f, 120);
		for (const word of ["Streaming", "bold", "item", "code", "const x = 1;"]) {
			expect(left).toContain(word);
		}
		expect(left).not.toContain("**");
		expect(left).not.toContain("```");
		// the streaming cursor block is still there
		expect(plainText(f)).toContain("▍");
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
// Image attachments
// ---------------------------------------------------------------------------

describe("image attachments", () => {
	const two = mkState({ attachments: ["/shots/a.png", "/shots/b.jpg"] });
	const one = mkState({ attachments: ["/shots/a.png"] });

	test("pending attachments show as one row between the body and the input rule", () => {
		const f = renderFrame(two, 100, 20);
		const lines = assertDims(f, 100, 20);
		const p = plainText(f);
		expect(p).toContain("📎 2 attached: a.png, b.jpg  (Ctrl+U clears)");
		// the row sits immediately above the input rule, below the body
		const plainRows = plainLines(f);
		const att = plainRows.findIndex((r) => r.includes("📎"));
		expect(att).toBeGreaterThan(0);
		expect(plainRows[att + 1]).toMatch(/^├[─┴]+┤$/);
		expect(plainRows[att + 2]).toContain("> ");
		// the footer is still the last row (never amputated)
		expect(lines[lines.length - 1]).toContain("send → TO");
	});

	test("a single attachment keeps the same shape and is not pluralised", () => {
		const f = renderFrame(one, 100, 20);
		assertDims(f, 100, 20);
		const p = plainText(f);
		expect(p).toContain("📎 1 attached: a.png  (Ctrl+U clears)");
		expect(p).not.toContain("attacheds");
		expect(p).not.toContain("b.jpg");
	});

	test("no attachment row when the queue is empty", () => {
		const f = renderFrame(mkState(), 100, 20);
		assertDims(f, 100, 20);
		expect(plainText(f)).not.toContain("📎");
		expect(plainText(f)).not.toContain("attached:");
	});

	test("the attachment row is colored and costs the body one row", () => {
		const f = renderFrame(two, 100, 20);
		const raw = f.split("\n").find((l) => stripAnsi(l).includes("📎"))!;
		expect(raw).toBeDefined();
		// paperclip in the USER role (bold), count in bold textDim, names in the
		// idle grey, hint in `faint` — every number read from the midnight theme,
		// which is the theme this fixture renders with.
		expect(raw).toContain(sgrFg(ROLES.user));
		expect(raw).toContain(sgrFg(ROLES.textDim));
		expect(raw).toContain(sgrFg(245)); // idleGrey() = muted + 1
		expect(raw).toContain(sgrFg(ROLES.faint));
		expect(raw).toContain("\x1b[1m");
		// with attachments the body has one row less than without
		const withAtt = renderFrame(two, 100, 20);
		const without = renderFrame(mkState(), 100, 20);
		assertDims(withAtt, 100, 20);
		assertDims(without, 100, 20);
		expect(plainLines(without).some((r) => r.includes("📎"))).toBe(false);
	});

	test("the attachment row degrades on a narrow terminal without breaking the frame", () => {
		const four = mkState({ attachments: ["a.png", "b.jpg", "c.gif", "d.webp"] });
		const f = renderFrame(four, 24, 14);
		assertDims(f, 24, 14);
		const row = plainText(f).split("\n").find((r) => r.includes("📎"))!;
		expect(row).toBeDefined();
		expect(row).toContain("📎 4 attached:");
		// the names are truncated and the hint tail is dropped when it cannot fit
		expect(row).toContain("…");
		expect(row).not.toContain("(Ctrl+U clears)");
		// geometry holds at every size
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[40, 10],
			[20, 10],
		] as const) {
			assertDims(renderFrame(four, w, h), w, h);
		}
	});

	test("small frames (height <= 4) never emit the attachment row", () => {
		for (const h of [1, 2, 3, 4]) {
			const f = renderFrame(two, 80, h);
			assertDims(f, 80, h);
			expect(plainText(f)).not.toContain("📎");
		}
	});

	test("attachments coexist with the command palette", () => {
		const state = mkState({
			input: "/im",
			palette: {
				items: [
					{
						name: "image",
						usage: "/image <path|clear>",
						description: "Attach an image to the next prompt (or clear attachments)",
						takesArgs: true,
					},
				],
				selected: 0,
			},
			attachments: ["/shots/a.png"],
		});
		const f = renderFrame(state, 100, 24);
		const lines = assertDims(f, 100, 24);
		const p = plainText(f);
		expect(p).toContain("COMMANDS");
		expect(p).toContain("📎 1 attached: a.png  (Ctrl+U clears)");
		// the palette sits above the attachment row, and the last 3 rows are rule/input/footer
		const plainRows = plainLines(f);
		const cmd = plainRows.findIndex((r) => r.includes("COMMANDS"));
		const att = plainRows.findIndex((r) => r.includes("📎"));
		expect(cmd).toBeGreaterThan(0);
		expect(att).toBeGreaterThan(cmd);
		expect(plainRows[plainRows.length - 3]).toMatch(/^├[─┴]+┤$/);
		expect(plainRows[plainRows.length - 2]).toContain("> ");
		expect(plainRows[plainRows.length - 1]).toContain("send → TO");
	});

	test("renderInputLines is unaffected by queued attachments", () => {
		const plainInput = renderInputLines(mkState(), 60);
		const withAtt = renderInputLines(two, 60);
		expect(withAtt).toEqual(plainInput);
		expect(plainText(withAtt.join("\n"))).toContain("> please run the tests█");
	});
});

describe("user log entries with images", () => {
	const withTwo = mkState({
		logs: {
			a0: [mkLog({ id: "u1", type: "user", text: "what is in this screenshot?", images: ["shots/a.png", "shots/b.jpg"] } as LogEntry)],
		},
		pending: {},
	});
	const withOne = mkState({
		logs: { a0: [mkLog({ id: "u1", type: "user", text: "look", images: ["shots/a.png"] } as LogEntry)] },
		pending: {},
	});
	const without = mkState({
		logs: { a0: [mkLog({ id: "u1", type: "user", text: "look" })] },
		pending: {},
	});

	test("a user entry with images gets a dim image line inside the same block", () => {
		const f = renderFrame(withTwo, 100, 20);
		assertDims(f, 100, 20);
		const p = plainText(f);
		expect(p).toContain("🖼 2 images: a.png, b.jpg");
		// the image line belongs to the user block: same gutter bar, indented under the body
		const rows = plainLines(f);
		const userRow = rows.find((r) => r.includes("❯ YOU: what is in this screenshot?"))!;
		const imgRow = rows.find((r) => r.includes("🖼"))!;
		expect(userRow).toContain("▌");
		expect(imgRow).toContain("▌");
		expect(imgRow).not.toContain("YOU:");
		// the bar is the user speaker colour, the label is dim
		const raw = f.split("\n").find((l) => stripAnsi(l).includes("🖼"))!;
		expect(raw).toContain("\x1b[1m");
		expect(raw).toContain(sgrFg(ROLES.user));
		expect(raw).toContain("\x1b[2m");
		expect(raw).toContain(sgrFg(245)); // idleGrey() = muted + 1
	});

	test("the singular form is used for one image", () => {
		const f = renderFrame(withOne, 100, 20);
		assertDims(f, 100, 20);
		expect(plainText(f)).toContain("🖼 1 image: a.png");
		expect(plainText(f)).not.toContain("🖼 1 images:");
	});

	test("no image line when the entry has no images", () => {
		const f = renderFrame(without, 100, 20);
		assertDims(f, 100, 20);
		expect(plainText(f)).not.toContain("🖼");
	});

	test("the image line never introduces a blank separator or breaks geometry", () => {
		const withBlank = mkState({
			logs: {
				a0: [
					mkLog({ id: "u1", type: "user", text: "first", images: ["a.png"] } as LogEntry),
					mkLog({ id: "a1", type: "assistant", text: "second" }),
				],
			},
			pending: {},
		});
		const f = renderFrame(withBlank, 100, 20);
		assertDims(f, 100, 20);
		const left = plainLines(f).map((l) => l.slice(frameGeo(100).start, frameGeo(100).divider).replace(/\s+$/, ""));
		const iUser = left.findIndex((l) => l.includes("first"));
		const iImg = left.findIndex((l) => l.includes("🖼"));
		const iAsst = left.findIndex((l) => l.includes("second"));
		// image line is directly after the user line, and the assistant follows with no blank row
		expect(iImg).toBe(iUser + 1);
		expect(iAsst).toBe(iImg + 1);
		// geometry holds at every size
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[20, 10],
		] as const) {
			assertDims(renderFrame(withTwo, w, h), w, h);
		}
	});
});

// ---------------------------------------------------------------------------
// Full-screen agent map (Ctrl+A)
// ---------------------------------------------------------------------------

describe("full-screen agent map", () => {
	// mapFullscreen is an optional ClientState field; mkState() has no default for it,
	// so each fixture sets it explicitly.
	const fsState = (over: Partial<ClientState> = {}) => mkState({ mapFullscreen: true, ...over });
	const normal = renderFrame(STATE, 120, 30);
	const full = renderFrame(fsState(), 120, 30);

	test("the map takes the whole body: no divider column, no conversation pane", () => {
		assertDims(full, 120, 30);
		const plain = plainText(full);
		// the conversation pane and its speaker bars are gone
		expect(plain).not.toContain("▌");
		expect(plain).not.toContain("YOU:");
		expect(plain).not.toContain("Please inspect the repo");
		// no pane divider at the split position (only the outer frame rails remain)
		const geo = frameGeo(120);
		for (const row of plainLines(full).slice(2, -3)) {
			expect(row[0]).toBe("│");
			expect(row[119]).toBe("│");
			expect(row[geo.divider]).not.toBe("│");
		}
		// …while the normal frame has all of those
		expect(plainText(normal)).toContain("▌");
		expect(plainLines(normal).slice(2, -3).every((r) => r[geo.divider] === "│")).toBe(true);
	});

	test("the section title advertises the mode and the round table is dropped", () => {
		const plain = plainText(full);
		expect(plain).toContain("◆ AGENT MAP — full screen (Ctrl+A to exit)");
		expect(plain).toContain("agents ·");
		expect(plain).toContain("links");
		// no round table feed in full screen
		expect(plain).not.toContain("ROUND TABLE");
		expect(plain).not.toContain("(no messages yet)");
		// the normal frame still has the pair of sections
		const normalPlain = plainText(normal);
		expect(normalPlain).toContain("◆ ROUND TABLE");
		expect(normalPlain).toContain("◆ AGENT MAP");
		expect(normalPlain).not.toContain("full screen");
	});

	test("header, rule, input and footer keep their rows", () => {
		const lines = plainLines(full);
		expect(lines[0]).toContain("INCEPTION");
		expect(lines[0]).toContain("Build the inception renderer");
		expect(lines[lines.length - 3]).toMatch(/^├─+┤$/); // fullscreen has no pane divider/T
		expect(lines[lines.length - 3]).not.toContain("┴");
		expect(lines[0]).not.toContain("┬");
		expect(lines[lines.length - 2]).toContain("> please run the tests█");
		expect(lines[lines.length - 1]).toContain("send → TO");
		expect(lines[lines.length - 1]).toContain("Tab");
	});

	test("the map is laid out across the whole frame, not confined to the right pane", () => {
		// In full screen the family tree starts at column 1 (just inside the frame
		// rail) and each row has the whole frame width to itself, so the TASK
		// snippet — clipped away in the 34% right pane of the split layout — is
		// printed in full. In the split layout the very same tree is squeezed into
		// the right pane, right of the divider column.
		for (const [w, h] of [
			[120, 40],
			[200, 40],
		] as const) {
			const f = renderFrame(fsState(), w, h);
			assertDims(f, w, h);
			const rows = plainLines(f);
			const geo = frameGeo(w);

			// the root row starts at the left edge of the body, far left of the
			// divider the split layout would put there
			const rootRow = rows.find((r) => r.includes("[L0] TO"));
			expect(rootRow).toBeDefined();
			expect(rootRow!.indexOf("[L0] TO")).toBeLessThan(geo.divider);
			expect(rootRow!.indexOf("[L0] TO")).toBeLessThanOrEqual(4);

			// the child connector is drawn at the same left-hand origin
			const childRow = rows.find((r) => r.includes("[L1] Scout"));
			expect(childRow).toBeDefined();
			expect(childRow!.indexOf("├─")).toBeLessThan(geo.divider);
			expect(childRow!).toContain("Inspect the repository layout");

			// every map row crosses the divider column, which a right-pane-only map
			// could never do (rows are padded to the full width, so measure the
			// RIGHTMOST NON-SPACE column)
			const rightmost = Math.max(...rows.slice(2, -3).map((r) => r.replace(/\s+$/, "").length));
			expect(rightmost).toBeGreaterThan(geo.divider + 5);

			// in the normal split the same tree lives inside the right pane instead:
			// the map starts AT the divider and never crosses back over it
			const splitRows = plainLines(renderFrame(STATE, w, 40));
			const splitRoot = splitRows.find((r) => r.includes("[L0] TO"));
			expect(splitRoot).toBeDefined();
			expect(splitRoot!.indexOf("[L0] TO")).toBeGreaterThan(geo.divider);
			expect(splitRoot![geo.divider]).toBe("│");
			// the map band of the split frame stays entirely right of the divider:
			// strip everything up to and including the divider and the tree is intact
			const splitMap = mapPane(renderFrame(STATE, w, 40), w);
			expect(splitMap).toContain("▸ [L0] TO");
			expect(splitMap).toContain("├─ [L1] Scout");
			// the full-screen tree reaches columns the split tree cannot (it is the
			// same rows, but the split one is indented past the divider)
			expect(rootRow!.indexOf("[L0] TO")).toBeLessThan(splitRoot!.indexOf("[L0] TO"));
		}
	});

	test("toggling back restores the normal frame byte-for-byte", () => {
		const off = renderFrame(mkState({ mapFullscreen: false }), 120, 30);
		expect(off).toBe(normal);
		const unset = renderFrame(mkState(), 120, 30);
		expect(unset).toBe(normal);
		expect(renderFrame(fsState(), 120, 30)).not.toBe(normal);
	});

	test("full screen keeps exact geometry at every size", () => {
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[20, 10],
			[2, 2],
			[1, 1],
		] as const) {
			assertDims(renderFrame(fsState(), w, h), w, h);
		}
	});

	test("full screen still renders the attachment row and the palette", () => {
		const withAtt = renderFrame(fsState({ attachments: ["/shots/a.png"] } as Partial<ClientState>), 100, 24);
		assertDims(withAtt, 100, 24);
		expect(plainText(withAtt)).toContain("📎 1 attached: a.png  (Ctrl+U clears)");
		expect(plainText(withAtt)).not.toContain("ROUND TABLE");
	});

	// -----------------------------------------------------------------------
	// Ctrl+A shows the WHOLE family, not just the live work.
	//
	// The split pane stays a compact "live work only" view (idle/cancelled
	// agents are filtered out, and so are links that touch them). Full screen
	// must draw every agent the session knows about — otherwise the mode the
	// user expands the map to read the hierarchy is missing half the tree.
	// -----------------------------------------------------------------------

	/** One link to the cancelled `a7` so the full-screen link count differs too. */
	const relayLink: LinkState = {
		key: "a0|a7",
		aId: "a0",
		bId: "a7",
		aName: "TO",
		bName: "Relay",
		aLayer: 0,
		bLayer: 1,
		lastFrom: "a",
		lastTs: T0,
		count: 1,
		preview: "relay status to TO",
	};
	/** STATE plus a link whose far end (`a7` Relay) is cancelled. */
	const withRelay = () => mkState({ links: { ...STATE.links, "a0|a7": relayLink } });

	/** Rows in the full-screen map body: everything between the header and the rule. */
	function fsMapRows(frame: string): string[] {
		const rows = plainLines(frame);
		const start = rows.findIndex((r) => r.includes("◆ AGENT MAP"));
		const rule = rows.findIndex((r, i) => i > start && /^├─+┤$/.test(r));
		expect(start).toBeGreaterThanOrEqual(0);
		expect(rule).toBeGreaterThan(start);
		return rows.slice(start + 1, rule);
	}

	/** `… N more agents` overflow rows in the map body, as numbers. */
	function overflowCounts(frame: string): number[] {
		return fsMapRows(frame)
			.map((r) => /… (\d+) more agents?/.exec(r))
			.filter((m): m is RegExpExecArray => m !== null)
			.map((m) => Number(m[1]));
	}

	/** `[Lx] Name` rows actually drawn (the overflow row is not one of them). */
	function drawnAgentRows(frame: string): string[] {
		return fsMapRows(frame).filter((r) => /\[L\d+\] /.test(r));
	}

	/** The header's `N agents · M links` right-hand label, if it fits the width. */
	function mapCountLabel(frame: string): string | undefined {
		const row = plainLines(frame).find((r) => r.includes("◆ AGENT MAP"));
		const m = /(\d+) agents? · (\d+) links?/.exec(row ?? "");
		return m ? m[0] : undefined;
	}

	test("full screen draws idle and cancelled agents too; the split pane hides them", () => {
		const full = renderFrame(fsState(), 120, 30);
		assertDims(full, 120, 30);
		const rows = fsMapRows(full);
		const body = rows.join("\n");
		// every one of the 8 agents in STATE gets its own row, idle/cancelled included
		expect(drawnAgentRows(full)).toHaveLength(8);
		expect(body).toContain("[L0] TO");
		expect(body).toContain("[L1] Scout");
		expect(body).toContain("[L2] Scribe");
		expect(body).toContain("[L3] Fixer");
		expect(body).toContain("[L4] Renée"); // idle
		expect(body).toContain("[L5] Deep");
		expect(body).toContain("[L2] Verifier");
		expect(body).toContain("[L1] Relay"); // cancelled
		expect(body).toContain("⊘ cancelled");
		expect(body).toContain("○ idle");
		// …while the split pane's right-pane map shows only the live work: the
		// idle Renée and the cancelled Relay are absent from it
		const splitMap = mapPane(renderFrame(STATE, 120, 30), 120);
		expect(splitMap).not.toContain("Renée");
		expect(splitMap).not.toContain("Relay");
		expect(mapAgentCount(renderFrame(STATE, 120, 30), 120)).toBe(6);
		// and the split frame as a whole never leaks a cancelled row
		expect(plainText(renderFrame(STATE, 120, 30))).not.toContain("Relay  ⊘ cancelled");
	});

	test("the full-screen hierarchy keeps its 4+ level connectors", () => {
		const body = fsMapRows(renderFrame(fsState(), 120, 30)).join("\n");
		// TO -> Scout -> Scribe -> Fixer -> Renée -> Deep (5 levels deep) and the
		// Verifier branch, all drawn with their true depth, not flattened.
		expect(body).toContain("▸ [L0] TO");
		expect(body).toContain("├─ [L1] Scout");
		expect(body).toContain("│  ├─ [L2] Scribe");
		expect(body).toContain("│  │  └─ [L3] Fixer");
		expect(body).toContain("│  │     └─ [L4] Renée");
		expect(body).toContain("│  │        └─ [L5] Deep");
		expect(body).toContain("│  └─ [L2] Verifier");
		expect(body).toContain("└─ [L1] Relay");
		// the deepest row is indented further than any 2-level tree could be
		const rows = fsMapRows(renderFrame(fsState(), 120, 30));
		const deepRow = rows.find((r) => r.includes("[L5] Deep"))!;
		const rootRow = rows.find((r) => r.includes("[L0] TO"))!;
		expect(deepRow.indexOf("[L5]")).toBeGreaterThan(rootRow.indexOf("[L0]") + 10);
	});

	test("the header counts describe what is drawn: totals in full screen, live work in split", () => {
		const full = renderFrame(fsState(), 120, 30);
		expect(mapCountLabel(full)).toBe("8 agents · 2 links"); // 8 agents, 2 links
		const split = renderFrame(STATE, 120, 30);
		expect(mapCountLabel(split)).toBe("6 agents · 2 links"); // idle/cancelled filtered
		// the numbers really do differ between the two modes
		expect(mapCountLabel(full)).not.toBe(mapCountLabel(split));
	});

	test("a link to a cancelled agent survives in full screen and is dropped in split", () => {
		const st = withRelay();
		const full = renderFrame(fsState(st as unknown as Partial<ClientState>), 120, 30);
		assertDims(full, 120, 30);
		// 8 agents and 3 links, including the one pointing at the cancelled Relay
		expect(mapCountLabel(full)).toBe("8 agents · 3 links");
		const toRow = fsMapRows(full).find((r) => r.includes("[L0] TO"))!;
		expect(toRow).toContain("⇄ Scout, Relay");
		// the split pane drops the dangling link (and its endpoint)
		const split = renderFrame(st, 120, 30);
		expect(mapCountLabel(split)).toBe("6 agents · 2 links");
		const splitTo = mapPane(split, 120).split("\n").find((r) => r.includes("[L0] TO"))!;
		expect(splitTo).toContain("⇄ Scout");
		expect(splitTo).not.toContain("Relay");
	});

	test("full screen is deterministic and never mutates the state it renders", () => {
		const st = withRelay();
		const before = JSON.stringify(st);
		const a = renderFrame(fsState(st as unknown as Partial<ClientState>), 120, 30);
		const b = renderFrame(fsState(st as unknown as Partial<ClientState>), 120, 30);
		expect(a).toBe(b);
		expect(JSON.stringify(st)).toBe(before);
	});

	test("an 87-agent family in full screen keeps the frame exact and sums to the total", () => {
		// SHAPE mirroring a real long-running session (98 agents, 7 levels, ~2/3
		// cancelled) but deterministic: 87 agents over 7 layers, one deep spine
		// running to L6 plus wide fan-out at each level.
		const family: Record<string, AgentSnapshot> = {};
		for (let layer = 0; layer <= 6; layer++) {
			family["s" + layer] = mkAgent({
				id: "s" + layer,
				name: layer === 0 ? "TO" : "Spine" + layer,
				layer,
				parentId: layer === 0 ? null : "s" + (layer - 1),
				status: layer === 0 ? "running" : layer === 6 ? "cancelled" : "idle",
				task: "spine task at layer " + layer,
				createdAt: layer + 1,
			});
		}
		const statuses: AgentSnapshot["status"][] = ["running", "idle", "cancelled", "queued", "error"];
		let n = 0;
		for (let layer = 1; layer <= 5; layer++) {
			for (let k = 0; k < 16; k++) {
				const id = "w" + n;
				family[id] = mkAgent({
					id,
					name: "Wide" + n,
					layer,
					parentId: "s" + (layer - 1),
					status: statuses[n % statuses.length]!,
					task: "wide task " + n,
					createdAt: 100 + n,
				});
				n++;
			}
		}
		const TOTAL = Object.keys(family).length;
		expect(TOTAL).toBe(87);
		const bigLinks: Record<string, LinkState> = {
			"s0|s1": { ...STATE.links["a0|a1"]!, key: "s0|s1", aId: "s0", bId: "s1", aName: "TO", bName: "Spine1" },
			"s5|s6": { ...STATE.links["a0|a1"]!, key: "s5|s6", aId: "s5", bId: "s6", aName: "Spine5", bName: "Spine6" },
		};
		const big = (over: Partial<ClientState> = {}) =>
			fsState({
				agents: family,
				links: bigLinks,
				selectedAgentId: "s0",
				session: { ...STATE.session, rootAgentId: "s0" },
				...over,
			} as unknown as Partial<ClientState>);

		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[200, 50],
		] as const) {
			const frame = renderFrame(big(), w, h);
			assertDims(frame, w, h); // exactly h lines of w columns
			const rows = fsMapRows(frame);
			const drawn = drawnAgentRows(frame);
			const over = overflowCounts(frame);
			// the map body never overflows its band
			expect(rows.length).toBeLessThanOrEqual(h);
			expect(drawn.length).toBeLessThanOrEqual(rows.length);
			// exactly one overflow row, and the arithmetic closes on the total
			expect(over).toHaveLength(1);
			expect(over[0]!).toBeGreaterThan(0);
			expect(drawn.length + over[0]!).toBe(TOTAL);
			// no row is wider than the frame
			for (const r of rows) expect(plainWidth(r)).toBeLessThanOrEqual(w);
		}

		// 120x40 draws 34 agents and says `… 53 more agents`
		const frame = renderFrame(big(), 120, 40);
		expect(drawnAgentRows(frame)).toHaveLength(34);
		expect(overflowCounts(frame)).toEqual([53]);
		expect(plainText(frame)).toContain("… 53 more agents");
	});

	test("a deep off-screen selection slides the window and still sums to the total", () => {
		// Same 87-agent family; select the L6 spine node (cancelled, deep) and a
		// late L5 wide node — both are far past the first screen of rows.
		const family: Record<string, AgentSnapshot> = {};
		for (let layer = 0; layer <= 6; layer++) {
			family["s" + layer] = mkAgent({
				id: "s" + layer,
				name: layer === 0 ? "TO" : "Spine" + layer,
				layer,
				parentId: layer === 0 ? null : "s" + (layer - 1),
				status: layer === 0 ? "running" : layer === 6 ? "cancelled" : "idle",
				task: "spine task at layer " + layer,
				createdAt: layer + 1,
			});
		}
		const statuses: AgentSnapshot["status"][] = ["running", "idle", "cancelled", "queued", "error"];
		let n = 0;
		for (let layer = 1; layer <= 5; layer++) {
			for (let k = 0; k < 16; k++) {
				const id = "w" + n;
				family[id] = mkAgent({
					id,
					name: "Wide" + n,
					layer,
					parentId: "s" + (layer - 1),
					status: statuses[n % statuses.length]!,
					task: "wide task " + n,
					createdAt: 100 + n,
				});
				n++;
			}
		}
		const TOTAL = Object.keys(family).length;

		for (const sel of ["s6", "w79"]) {
			for (const [w, h] of [
				[120, 24],
				[80, 24],
			] as const) {
				const frame = renderFrame(
					fsState({
						agents: family,
						links: {},
						selectedAgentId: sel,
						session: { ...STATE.session, rootAgentId: "s0" },
					} as unknown as Partial<ClientState>),
					w,
					h,
				);
				assertDims(frame, w, h);
				const rows = fsMapRows(frame);
				const drawn = drawnAgentRows(frame);
				const over = overflowCounts(frame);
				// the selected row is on screen, marked with the `▸` caret
				const selRow = rows.find((r) => r.includes("▸ "));
				expect(selRow).toBeDefined();
				expect(selRow!).toContain(family[sel]!.name);
				expect(selRow!).toContain(`[L${family[sel]!.layer}]`);
				// rows above and below the selection are accounted for by overflow
				// rows, and the whole family still adds up
				expect(over.length).toBeGreaterThanOrEqual(1);
				expect(drawn.length + over.reduce((a, b) => a + b, 0)).toBe(TOTAL);
				expect(rows.length).toBeLessThanOrEqual(h);
				for (const r of rows) expect(plainWidth(r)).toBeLessThanOrEqual(w);
			}
		}
	});

	test("a multi-line 9 KB task is flattened and clipped: no control char reaches a row", () => {
		// Real session tasks contain newlines/tabs/control chars and run to ~9.8 KB.
		const nasty =
			"line one\nline two\ttabbed\r\n" +
			"X".repeat(9800) +
			"\u0007bell\u001b[31mred\u0000nul";
		const st = mkState({
			agents: { ...STATE.agents, a1: { ...STATE.agents.a1!, task: nasty } },
		});
		const frame = renderFrame(fsState(st as unknown as Partial<ClientState>), 120, 40);
		assertDims(frame, 120, 40);
		const row = plainLines(frame).find((r) => r.includes("[L1] Scout"));
		expect(row).toBeDefined();
		// the task is flattened onto one line and clipped with an ellipsis
		expect(row!).toContain("line one line two tabbed XXXX");
		expect(row!).toContain("…");
		// no control character and no escape sequence leaks into the plain row
		expect(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(row!)).toBe(false);
		expect(row!).not.toContain("\x1b");
		// …and the row is still exactly frame-wide
		expect(plainWidth(row!)).toBe(120);
		// the frame is still exactly 40 lines: the 9 KB task never wrapped
		expect(plainLines(frame)).toHaveLength(40);
	});
});

// ---------------------------------------------------------------------------
// Context gauge (conversation pane title row)
// ---------------------------------------------------------------------------

describe("context gauge", () => {
	/** A state whose selected agent reports a given token usage. */
	const withCtx = (tokens: number, limit = 10000) =>
		mkState({
			agents: {
				...STATE.agents,
				a0: { ...STATE.agents.a0!, contextTokens: tokens, contextLimit: limit } as AgentSnapshot,
			},
		});
	/** The raw title row of the conversation pane. */
	const titleRaw = (frame: string) => frame.split("\n")[1]!;

	test("helpers: contextUseOf, thresholds and the bar form", () => {
		// percent from tokens/limit, or from a precomputed contextPercent
		expect(contextUseOf({ contextTokens: 4200, contextLimit: 10000 })).toEqual({ pct: 42 });
		expect(contextUseOf({ contextPercent: 42 })).toEqual({ pct: 42 });
		expect(contextUseOf({})).toBeNull();
		expect(contextUseOf(null)).toBeNull();

		// colour thresholds: <60 dim muted green (108), 60-79 muted amber-grey (180),
		// >=80 muted red (167), >=95 bold muted red (167)
		expect(contextGaugeCodes(42)).toEqual(["\x1b[2m", sgrFg(ROLES.ok)]);
		expect(contextGaugeCodes(59)).toEqual(["\x1b[2m", sgrFg(ROLES.ok)]);
		expect(contextGaugeCodes(60)).toEqual([sgrFg(ROLES.warn)]);
		expect(contextGaugeCodes(79)).toEqual([sgrFg(ROLES.warn)]);
		expect(contextGaugeCodes(80)).toEqual([sgrFg(ROLES.error)]);
		expect(contextGaugeCodes(94)).toEqual([sgrFg(ROLES.error)]);
		expect(contextGaugeCodes(95)).toEqual(["\x1b[1m", sgrFg(ROLES.error)]);

		// the gauge string: label + 8-cell bar, then degrade to the bare label, then null
		const full = stripAnsi(contextGauge({ contextTokens: 4200, contextLimit: 10000 }, 80)!);
		expect(full).toBe(" ctx 42% [███░░░░░]");
		const bare = stripAnsi(contextGauge({ contextTokens: 4200, contextLimit: 10000 }, 8)!);
		expect(bare).toBe(" ctx 42%");
		expect(contextGauge({ contextTokens: 4200, contextLimit: 10000 }, 3)).toBeNull();
		expect(contextGauge({ contextTokens: 4200, contextLimit: 10000 }, 0)).toBeNull();
		expect(contextGauge({}, 80)).toBeNull();
	});

	test("the title row shows the gauge right after the status and no switch hint", () => {
		const f = renderFrame(withCtx(4200), 120, 30);
		assertDims(f, 120, 30);
		const title = plainLines(f)[1]!;
		expect(title).toContain("▸ TO [L0]");
		expect(title).toContain("◒ running");
		expect(title).toContain(" ctx 42% [███░░░░░]");
		// order: status -> gauge; the duplicated switch hint is gone (R2)
		expect(title.indexOf("running")).toBeLessThan(title.indexOf("ctx 42%"));
		expect(title).not.toContain("(Tab: switch agent)");
	});

	test("the bar fills in proportion to the percentage", () => {
		for (const [pct, bar] of [
			[10, "[█░░░░░░░]"],
			[42, "[███░░░░░]"],
			[50, "[████░░░░]"],
			[60, "[█████░░░]"],
			[80, "[██████░░]"],
			[95, "[████████]"],
			[100, "[████████]"],
		] as const) {
			const f = renderFrame(withCtx(pct * 100), 120, 30);
			const title = plainLines(f)[1]!;
			expect(title).toContain(`ctx ${pct}%`);
			expect(title).toContain(bar);
		}
	});

	test("the gauge colour follows the same rounded percentage as the text", () => {
		// <60% -> dim muted green (108)
		const low = renderFrame(withCtx(4200), 120, 30);
		expect(titleRaw(low)).toContain("\x1b[2m");
		expect(titleRaw(low)).toContain("\x1b[38;5;108m");
		// 60-79% -> muted amber-grey (180), and no dim on the gauge
		const mid = renderFrame(withCtx(6000), 120, 30);
		expect(plainLines(mid)[1]!).toContain("ctx 60%");
		expect(titleRaw(mid)).toContain("\x1b[38;5;180m");
		// 80-94% -> muted red (167)
		const high = renderFrame(withCtx(8000), 120, 30);
		expect(plainLines(high)[1]!).toContain("ctx 80%");
		expect(titleRaw(high)).toContain("\x1b[38;5;167m");
		// >=95% -> bold muted red
		const hot = renderFrame(withCtx(9500), 120, 30);
		expect(plainLines(hot)[1]!).toContain("ctx 95%");
		expect(titleRaw(hot)).toContain("\x1b[1m");
		expect(titleRaw(hot)).toContain("\x1b[38;5;167m");
	});

	test("no context data means no gauge at all (existing fixtures unchanged)", () => {
		const f = renderFrame(STATE, 120, 30);
		assertDims(f, 120, 30);
		expect(plainLines(f)[1]!).not.toContain("ctx ");
		expect(plainText(f)).not.toContain("%");
	});

	test("the gauge is the first thing dropped when the pane gets narrow", () => {
		// 100 cols still has room for the full bar
		const wide = renderFrame(withCtx(4200), 100, 24);
		assertDims(wide, 100, 24);
		expect(plainLines(wide)[1]!).toContain("ctx 42% [███░░░░░]");
		// R2 freed the title row (no switch hint), so 80 cols now fits the full bar too
		const roomy = renderFrame(withCtx(4200), 80, 24);
		assertDims(roomy, 80, 24);
		expect(plainLines(roomy)[1]!).toContain("ctx 42% [███░░░░░]");
		// with a long agent name the bar is dropped first and only the bare percentage stays
		const longNamed = mkState({
			agents: {
				...STATE.agents,
				a0: {
					...STATE.agents.a0!,
					name: "Coordinator-Long-Name",
					contextTokens: 4200,
					contextLimit: 10000,
				} as AgentSnapshot,
			},
		});
		const mid = renderFrame(longNamed, 80, 24);
		assertDims(mid, 80, 24);
		expect(plainLines(mid)[1]!).toContain("ctx 42%");
		expect(plainLines(mid)[1]!).not.toContain("[███");
		// 60 cols (pane width below the minimum) drops it entirely
		const narrow = renderFrame(withCtx(4200), 60, 16);
		assertDims(narrow, 60, 16);
		expect(plainLines(narrow)[1]!).not.toContain("ctx ");
		// geometry holds at every size, with and without the gauge
		for (const [w, h] of [
			[120, 40],
			[100, 24],
			[80, 24],
			[60, 16],
			[40, 10],
			[20, 10],
		] as const) {
			assertDims(renderFrame(withCtx(4200), w, h), w, h);
		}
	});

	test("the gauge is tick-stable (no animation)", () => {
		const base = renderFrame(withCtx(4200), 120, 30);
		for (const t of [0, 1, 2, 5, 7]) {
			const f = renderFrame({ ...withCtx(4200), tick: t }, 120, 30);
			// the title row's gauge bytes do not depend on the tick
			expect(plainLines(f)[1]).toContain(" ctx 42% [███░░░░░]");
		}
		expect(base).toBeDefined();
	});

	test("the gauge sits before the inbox badge's neighbour and keeps the status glyph", () => {
		// an agent with an inbox count keeps ✉ N, the gauge follows it
		const f = renderFrame(
			mkState({
				agents: {
					...STATE.agents,
					a0: {
						...STATE.agents.a0!,
						inboxCount: 3,
						contextTokens: 4200,
						contextLimit: 10000,
					} as AgentSnapshot,
				},
			}),
			120,
			30,
		);
		assertDims(f, 120, 30);
		const title = plainLines(f)[1]!;
		expect(title).toContain("✉ 3");
		expect(title).toContain("ctx 42%");
		expect(title.indexOf("✉ 3")).toBeLessThan(title.indexOf("ctx 42%"));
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
		// the offset is the number of transcript lines hidden below the viewport
		const hidden = Number(/↑ (\d+) more/.exec(p)?.[1] ?? "-1");
		expect(hidden).toBeGreaterThan(0);
		// scrolled to the very top: every visible row is above the newest entry
		expect(p).not.toContain("line 59 of the transcript");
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
// Agent map — the round map canvas (the row/tree view is the fallback)
// ---------------------------------------------------------------------------

/**
 * Nine extra live workers, all LAYER 1, so they all get a robot face. With more
 * than the canvas can seat (its slot cap scales with the pane area, but the
 * separation gate needs faces >= 7 cols / >= 5 rows apart) the round map returns
 * `fallback: true` and the row/tree map renders instead — at any frame size.
 */
const ROW_EXTRAS: Array<[string, number, AgentSnapshot["status"]]> = [
	["Workers0", 1, "running"],
	["Workers1", 1, "queued"],
	["Workers2", 1, "error"],
	["Workers3", 1, "running"],
	["Workers4", 1, "queued"],
	["Workers5", 1, "error"],
	["Workers6", 1, "running"],
	["Workers7", 1, "queued"],
	["Workers8", 1, "running"],
];

const ROW_STATE = mkState({
	agents: {
		...STATE.agents,
		...Object.fromEntries(
			ROW_EXTRAS.map(([id, layer, status], idx) => [
				id,
				mkAgent({
					id,
					name: id,
					layer,
					parentId: "a0",
					status,
					task: `Extra worker ${idx}`,
					createdAt: 20 + idx,
				}),
			]),
		),
	},
});

/**
 * Number of `⇄ <peer>` markers drawn in the map body — the family tree draws one
 * per VISIBLE link, on its sender's row (the header has its own "N links" count).
 */
function mapArrowCount(frame: string): number {
	return (mapPane(frame, 120).match(/⇄/g) ?? []).length;
}

/** The right-pane rows between the AGENT MAP header and the ROUND TABLE header. */
function mapPane(frame: string, width: number): string {
	const rows = rightText(frame, width);
	const start = rows.findIndex((r) => r.includes("◆ AGENT MAP"));
	const end = rows.findIndex((r) => r.includes("◆ ROUND TABLE"));
	expect(start).toBeGreaterThanOrEqual(0);
	return (end > start ? rows.slice(start + 1, end) : rows.slice(start + 1)).join("\n");
}

/** The map band INCLUDING its section header (for header assertions). */
function mapBand(frame: string, width: number): string {
	const rows = rightText(frame, width);
	const start = rows.findIndex((r) => r.includes("◆ AGENT MAP"));
	const end = rows.findIndex((r) => r.includes("◆ ROUND TABLE"));
	expect(start).toBeGreaterThanOrEqual(0);
	return (end > start ? rows.slice(start, end) : rows.slice(start)).join("\n");
}

/** Agent rows drawn in the map band: one `[Lx] Name` per visible agent. */
function mapAgentCount(frame: string, width: number): number {
	return (mapPane(frame, width).match(/\[L\d+\] /g) ?? []).length;
}

describe("agent map", () => {
	const frame = renderFrame(STATE, 120, 40);
	const rows = plainLines(frame);
	const plain = plainText(frame);
	const map = mapPane(frame, 120);
	// 9 extra layer-1 workers force the row/tree fallback at any frame size
	const rowFrame = renderFrame(ROW_STATE, 200, 40);
	const rowPane = mapPane(rowFrame, 200);

	test("section headers are AGENT MAP and ROUND TABLE (no TREE / LIVE LINKS)", () => {
		expect(rows.some((r) => r.includes("◆ AGENT MAP"))).toBe(true);
		expect(rows.some((r) => r.includes("◆ ROUND TABLE"))).toBe(true);
		// the old sections are gone for good
		expect(plain).not.toContain("AGENT TREE");
		expect(plain).not.toContain("LIVE LINKS");
	});

	test("the family tree is the ONLY map, at any pane size", () => {
		// TO first, then the family depth-first with `├─ `/`└─ ` connectors.
		expect(map).toContain("[L0] TO");
		expect(map).toContain("├─");
		expect(map).toContain("└─");
		expect(map).toContain("│");
		// the graphical stack is gone for good: no robot faces, no ring, no wire
		for (const glyph of ["o_o", "╭", "╮", "╰", "╯", "═", "●"]) {
			expect(map).not.toContain(glyph);
		}
		// …at a wide pane, a tall pane and a narrow pane alike
		for (const [w, h] of [
			[200, 40],
			[120, 30],
			[80, 24],
		] as const) {
			const m = mapPane(renderFrame(STATE, w, h), w);
			expect(m).toContain("[L0] TO");
			expect(m).toContain("└─");
			for (const glyph of ["o_o", "═", "●"]) expect(m).not.toContain(glyph);
		}
	});

	test("the tree shows every visible agent with layer labels and tree connectors", () => {
		for (const label of ["[L0]", "[L1]", "[L2]", "[L3]", "[L5]"]) {
			expect(rowPane).toContain(label);
		}
		// TO + every live agent + every live worker
		for (const name of ["TO", "Scout", "Scribe", "Fixer", "Deep", "Verifier", "Workers0", "Workers8"]) {
			expect(rowPane).toContain(name);
		}
		// hidden: the cancelled Relay and the idle Renée (neither is selected)
		expect(rowPane).not.toContain("Relay");
		expect(rowPane).not.toContain("Renée");
		expect(rowPane).toContain("├─");
		expect(rowPane).toContain("└─");
		expect(rowPane).toContain("│");
		// the root is unprefixed; a child carries `├─ `, the last child `└─ `
		expect(rightRow(rowFrame, 200, "▸ [L0] TO")).toBeDefined();
		expect(rightRow(rowFrame, 200, "├─ [L1] Scout")).toBeDefined();
		expect(rightRow(rowFrame, 200, "└─ [L5] Deep")).toBeDefined();
		// nesting: Scribe is a child of Scout, so its connector carries the │ rail,
		// and Fixer (Scribe's only child) hangs off it with `│  │  └─ `
		expect(rightRow(rowFrame, 200, "│  ├─ [L2] Scribe")).toBeDefined();
		expect(rightRow(rowFrame, 200, "│  │  └─ [L3] Fixer")).toBeDefined();
		// Verifier is Scout's last child: `│  └─ `
		expect(rightRow(rowFrame, 200, "│  └─ [L2] Verifier")).toBeDefined();
	});

	test("layer labels sit in the row map with the right layer colors", () => {
		// one slate ramp, brightest at the root: 255 (L0), 111 (L1), 110 (L2), 109 (L3),
		// 60 (L5+); L4 (103) has no visible agent
		for (const c of [255, 111, 110, 109, 60]) {
			expect(rowFrame).toContain(`\x1b[38;5;${c}m`);
		}
	});

	test("row fallback renders status glyphs and labels", () => {
		for (const label of ["running", "queued", "error"]) {
			expect(rowPane).toContain(label);
		}
		// tick 3 spinner for running agents, static glyphs for the rest
		expect(rowPane).toContain("◒ running");
		expect(rowPane).toContain("◌ queued");
		expect(rowPane).toContain("✕ error");
		// idle and cancelled agents are hidden here (neither is selected)
		expect(rowPane).not.toContain("○ idle");
		expect(rowPane).not.toContain("⊘ cancelled");
	});

	test("talking peers surface the link: ⇄ and the peer name on the sender's row", () => {
		// a0|a1 is lastFrom "a" -> the marker is drawn on TO's own row
		const toRow = rightRow(rowFrame, 200, "[L0] TO")!;
		expect(toRow).toBeDefined();
		expect(toRow).toContain("⇄ Scout");
		// a1|a2 is lastFrom "b" -> the marker is drawn on Scribe's row, peer Scout
		const scribeRow = rightRow(rowFrame, 200, "[L2] Scribe")!;
		expect(scribeRow).toBeDefined();
		expect(scribeRow).toContain("⇄ Scout");
		// the tree carries no wire and no moving dot any more
		expect(rowPane).not.toContain("═");
		expect(rowPane).not.toContain("●");
		// a non-talking (but visible) agent gets no marker at all
		const quietRow = rightRow(rowFrame, 200, "[L1] Workers1")!;
		expect(quietRow).toBeDefined();
		expect(quietRow).not.toContain("⇄");
		// the cancelled Relay and the idle Renée are filtered out entirely
		expect(rowPane).not.toContain("Relay");
		expect(rowPane).not.toContain("Renée");
	});

	test("the task snippet rides along on a wide map row", () => {
		// a short frame at 280 cols leaves room for the `— <task>` snippet; the
		// tree shows the agent's TASK, not a quoted link preview (the map no longer
		// draws link bodies, only the `⇄ <peer>` marker).
		const wide = renderFrame(ROW_STATE, 280, 16);
		assertDims(wide, 280, 16);
		const rightWide = mapPane(wide, 280);
		expect(rightWide).toContain("— Orchestrate the session");
		expect(rightWide).toContain("— Inspect the repository layout");
		expect(rightWide).toContain("— Draft the implementation plan with care");
		expect(rightWide).not.toContain('"inspect the repository layout"');
		// the peer marker is still there, in front of the snippet
		expect(rightWide).toMatch(/⇄ Scout +— /);
	});

	test("selected row is highlighted with ▸ and bg 236; talking rows with bg 235", () => {
		const toRow = rightRow(rowFrame, 200, "[L0] TO")!;
		expect(toRow).toContain("▸ [L0] TO");
		expect(rowFrame).toContain("\x1b[48;5;236m"); // selected row background
		expect(rowFrame).toContain("\x1b[48;5;235m"); // talking row background
		// selected background appears on the TO row line specifically
		expect(rawLineHas(rowFrame, "[L0] TO", "\x1b[48;5;236m")).toBe(true);
		expect(rawLineHas(rowFrame, "[L1] Workers1", "\x1b[48;5;236m")).toBe(false);
	});

	test("map text stays within its pane and names are readable", () => {
		// a short frame at 280 cols keeps the row fallback with the task snippet visible
		const wide = renderFrame(ROW_STATE, 280, 16);
		assertDims(wide, 280, 16);
		const toRow = rightRow(wide, 280, "[L0] TO")!;
		expect(toRow).toContain("Orchestrate");
		expect(rightRow(wide, 280, "[L1] Workers0")).toBeDefined();
		// the map never pushes the pane divider around in the body rows
		const geo = frameGeo(280);
		for (const raw of wide.split("\n").slice(1, -3)) {
			expect(strWidth(raw)).toBe(280);
			expect(stripAnsi(raw)[geo.divider]).toBe("│");
		}
		// nothing from the map leaks into the conversation pane slice
		const leftOnly = leftText(frame, 120);
		expect(leftOnly).not.toContain("AGENT MAP");
		expect(leftOnly).not.toContain("ROUND TABLE");
		// the right pane never bleeds into the left pane slice either
		expect(leftText(wide, 280)).not.toContain("Scout[L1]");
	});

	test("map window keeps the selected row visible when rows overflow", () => {
		// 24 live workers under TO so the row map cannot fit in a 20-row body
		const workers: Record<string, AgentSnapshot> = {};
		for (let i = 0; i < 24; i++) {
			workers[`w${i}`] = mkAgent({
				id: `w${i}`,
				name: `Worker${i}`,
				layer: 1,
				parentId: "a0",
				status: "running", // idle agents are hidden from the map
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
		// the map is windowed: the selected row is shown, the earliest workers scroll out
		expect(lines.some((r) => r.includes("◆ AGENT MAP"))).toBe(true);
		expect(plainText(f)).not.toContain("Worker0 ");
		expect(plainText(f)).not.toContain("Worker5 ");
		// selecting the root instead windows back to the top
		const top = renderFrame({ ...big, selectedAgentId: "a0" }, 80, 24);
		assertDims(top, 80, 24);
		expect(plainLines(top).some((r) => r.includes("[L0] TO") && r.includes("▸"))).toBe(true);
		expect(plainLines(top).some((r) => r.includes("Worker23"))).toBe(false);
		expect(plainLines(top).some((r) => r.includes("Worker0"))).toBe(true);
	});

	test("empty agent map renders a placeholder", () => {
		const f = renderFrame(mkState({ agents: {}, links: {}, wire: [] }), 80, 24);
		assertDims(f, 80, 24);
		const p = plainText(f);
		expect(p).toContain("◆ AGENT MAP");
		expect(p).toContain("no agents");
	});

	test("cancelled and idle agents are hidden from the map; TO is never hidden", () => {
		// 8 agents in the fixture: Relay cancelled, Renée idle -> 6 visible
		expect(mapBand(frame, 120)).toContain("6 agents");
		for (const name of ["TO", "Scout", "Scribe", "Fixer", "Deep", "Verifier"]) {
			expect(map).toContain(name);
		}
		expect(map).not.toContain("Relay");
		expect(map).not.toContain("Renée");
		// re-activating Relay brings it back (7 visible, now a layer-1 face too)
		const revived = renderFrame(
			mkState({ agents: { ...STATE.agents, a7: { ...STATE.agents.a7!, status: "running" } } }),
			120,
			40,
		);
		assertDims(revived, 120, 40);
		expect(mapBand(revived, 120)).toContain("7 agents");
		// it comes back as a layer-1 child of TO, under the live branch
		expect(mapAgentCount(revived, 120)).toBe(7); // TO + 6 live agents
		expect(mapPane(revived, 120)).toContain("├─ [L1] Relay");
		// a cancelled TO keeps TO on the map
		const toCancelled = renderFrame(
			mkState({ agents: { ...STATE.agents, a0: { ...STATE.agents.a0!, status: "cancelled" } } }),
			120,
			40,
		);
		assertDims(toCancelled, 120, 40);
		const toCancelledMap = mapPane(toCancelled, 120);
		expect(toCancelledMap).toContain("▸ [L0] TO");
		expect(toCancelledMap).toContain("⊘ cancelled");
		expect(mapAgentCount(toCancelled, 120)).toBe(6);
		// with only TO visible the map still renders, never a placeholder
		const lonely = renderFrame(
			mkState({
				agents: {
					a0: STATE.agents.a0!,
					a1: { ...STATE.agents.a1!, status: "cancelled" },
				},
				links: {},
			}),
			120,
			40,
		);
		assertDims(lonely, 120, 40);
		const lonelyMap = mapPane(lonely, 120);
		expect(lonelyMap).toContain("[L0] TO");
		expect(lonelyMap).not.toContain("Scout");
		// a lone root has no children, so no branch connector at all
		expect(lonelyMap).not.toContain("├─");
		expect(lonelyMap).not.toContain("└─");
		expect(plainText(lonely)).toContain("1 agent · 0 links");
	});

	test("only live work is on the map: an idle agent stays visible while selected", () => {
		// Renée (a4) is idle -> hidden while someone else is selected
		expect(map).not.toContain("Renée");
		expect(mapBand(frame, 120)).toContain("6 agents");

		// selecting the idle agent rescues it: 7 visible, its name is back and its link is drawn
		const reneeLinks = {
			...STATE.links,
			"a3|a4": {
				key: "a3|a4",
				aId: "a3",
				bId: "a4",
				aName: "Fixer",
				bName: "Renée",
				aLayer: 3,
				bLayer: 4,
				lastFrom: "a" as const,
				lastTs: T0,
				count: 1,
				preview: "review unicode width handling",
			},
		};
		const selected = renderFrame(mkState({ selectedAgentId: "a4", links: reneeLinks }), 120, 40);
		assertDims(selected, 120, 40);
		// rescued: counted as visible, and the link to her is drawn — three `⇄ <peer>`
		// markers, one per visible link, each on its sender's row
		expect(mapBand(selected, 120)).toContain("7 agents");
		expect(mapBand(selected, 120)).toContain("3 links");
		expect(mapArrowCount(selected)).toBe(3);
		const selectedMap = mapPane(selected, 120);
		expect(selectedMap).toMatch(/⇄ Renée/);
		// she is a layer-4 child of Fixer, and she is the SELECTED row: `▸ ` in the
		// pad plus the selected-row background, on her row specifically
		// (needle `[L4] Renée` — the left pane's own selected-agent line also says
		// "Renée [L4]" and it is NOT the map row)
		expect(rawLineHas(selected, "[L4] Renée", "\x1b[48;5;236m")).toBe(true);
		const reneeRow = rightRow(selected, 120, "[L4] Renée")!;
		expect(reneeRow).toBeDefined();
		expect(reneeRow).toContain("▸");
		expect(reneeRow).toContain("└─");
		expect(reneeRow).toContain("○ idle");
		// the selected row carries no `⇄` marker: the a3|a4 link is lastFrom "a"
		// (Fixer), so the marker sits on Fixer's row instead
		expect(reneeRow).not.toContain("⇄");
		expect(rightRow(selected, 120, "[L3] Fixer")!).toContain("⇄ Renée");
		// at a wider pane the task snippet has room to start (still truncated)
		const wideSel = renderFrame(mkState({ selectedAgentId: "a4", links: reneeLinks }), 160, 40);
		assertDims(wideSel, 160, 40);
		expect(mapPane(wideSel, 160)).toContain("Renée");
		expect(mapPane(wideSel, 160)).toContain("— Review unicode w");

		// a cancelled agent is NOT rescued by selection
		const selectedCancelled = renderFrame(mkState({ selectedAgentId: "a7" }), 120, 40);
		assertDims(selectedCancelled, 120, 40);
		expect(mapPane(selectedCancelled, 120)).not.toContain("Relay");
		expect(mapBand(selectedCancelled, 120)).toContain("6 agents");

		// flipping the idle agent to running puts it back without selecting it
		const revived = renderFrame(
			mkState({ agents: { ...STATE.agents, a4: { ...STATE.agents.a4!, status: "running" } } }),
			120,
			40,
		);
		assertDims(revived, 120, 40);
		expect(mapBand(revived, 120)).toContain("7 agents");
		// her name label needs a little more room than a 40-column pane gives
		const revivedWide = renderFrame(
			mkState({ agents: { ...STATE.agents, a4: { ...STATE.agents.a4!, status: "running" } } }),
			160,
			40,
		);
		assertDims(revivedWide, 160, 40);
		expect(mapPane(revivedWide, 160)).toContain("Renée");
	});

	test("TO stays on the map whatever its status", () => {
		// TO idle -> still drawn (the root is always visible)
		const toIdle = renderFrame(
			mkState({ agents: { ...STATE.agents, a0: { ...STATE.agents.a0!, status: "idle" } } }),
			120,
			40,
		);
		assertDims(toIdle, 120, 40);
		// TO + the 5 live agents: the idle root still counts as a tree row
		expect(mapAgentCount(toIdle, 120)).toBe(6);
		const toIdleMap = mapPane(toIdle, 120);
		expect(toIdleMap).toContain("▸ [L0] TO");
		expect(toIdleMap).toContain("○ idle");
		expect(toIdleMap).toContain("├─ [L1] Scout");
		// an idle ROOT is never hidden: its whole branch still hangs off it
		expect(toIdleMap).toContain("│  ├─ [L2] Scribe");
		// TO cancelled -> still drawn, still marked selected
		const toCancelled = renderFrame(
			mkState({ agents: { ...STATE.agents, a0: { ...STATE.agents.a0!, status: "cancelled" } } }),
			120,
			40,
		);
		assertDims(toCancelled, 120, 40);
		const toMap = mapPane(toCancelled, 120);
		expect(toMap).toContain("▸ [L0] TO");
		expect(mapAgentCount(toCancelled, 120)).toBe(6);
		expect(toMap).not.toContain("Relay");
		// with every other agent idle, only TO is left -> a one-row tree, no placeholder
		const allIdle = renderFrame(
			mkState({
				agents: Object.fromEntries(
					Object.entries(STATE.agents).map(([id, a]) => [
						id,
						{ ...(a as AgentSnapshot), status: id === "a0" ? "running" : "idle" },
					]),
				),
				links: {},
			}),
			120,
			40,
		);
		assertDims(allIdle, 120, 40);
		expect(plainText(allIdle)).not.toContain("(no agents)");
		expect(plainText(allIdle)).toContain("1 agent");
		const allIdleMap = mapPane(allIdle, 120);
		expect(allIdleMap).toContain("[L0] TO");
		expect(allIdleMap).not.toContain("Scout");
		expect(mapAgentCount(allIdle, 120)).toBe(1);
		// a lone root has no children, so no branch connector is drawn at all
		expect(allIdleMap).not.toContain("├─");
		expect(allIdleMap).not.toContain("└─");
	});

	test("links to hidden agents are dropped from the map", () => {
		// every link in the fixture points at visible agents -> 2 `⇄` markers
		const live = renderFrame(STATE, 120, 40);
		expect(mapArrowCount(live)).toBe(2);
		// re-point one link at the cancelled Relay: no marker, no peer for it
		const deadLinks = {
			"a0|a7": {
				key: "a0|a7",
				aId: "a0",
				bId: "a7",
				aName: "TO",
				bName: "Relay",
				aLayer: 0,
				bLayer: 1,
				lastFrom: "a" as const,
				lastTs: T0,
				count: 1,
				preview: "hidden peer",
			},
		};
		const f = renderFrame(mkState({ links: deadLinks }), 120, 40);
		assertDims(f, 120, 40);
		expect(mapArrowCount(f)).toBe(0);
		expect(plainText(f)).toContain("0 links");
		expect(mapPane(f, 120)).not.toContain("Relay");
		expect(mapPane(f, 120)).not.toContain("⇄");
	});

	test("idle (no links) shows the map without any connector", () => {
		const f = renderFrame(mkState({ links: {} }), 120, 40);
		assertDims(f, 120, 40);
		const p = plainText(f);
		expect(p).toContain("◆ AGENT MAP");
		const mapBandText = mapPane(f, 120);
		// the tree is still drawn with every VISIBLE agent (6: Relay cancelled, Renée idle)
		expect(mapAgentCount(f, 120)).toBe(6);
		for (const name of ["TO", "Scout", "Scribe", "Fixer", "Deep", "Verifier"]) {
			expect(mapBandText).toContain(name);
		}
		// the family tree connectors are still there — they are structure, not links
		expect(mapBandText).toContain("├─ [L1] Scout");
		expect(mapBandText).toContain("└─ [L5] Deep");
		// … but there is no wire, no dot and no `⇄ peer` marker anywhere
		expect(mapBandText).not.toContain("·");
		expect(mapBandText).not.toContain("●");
		expect(mapBandText).not.toContain("═");
		expect(p).not.toContain("⇄");
		expect(p).toContain("0 links");
		// and the narrow pane draws the same tree, also without any marker
		const rowIdle = renderFrame(mkState({ links: {} }), 80, 24);
		assertDims(rowIdle, 80, 24);
		expect(mapPane(rowIdle, 80)).toContain("[L0] TO");
		expect(/[═⇄]/.test(mapPane(rowIdle, 80))).toBe(false);
		assertDims(renderFrame(mkState({ links: {} }), 40, 10), 40, 10);
	});
});

// ---------------------------------------------------------------------------
// Round table
// ---------------------------------------------------------------------------

describe("round table", () => {
	// 280 columns -> a 95-column right pane: the table rows are not truncated
	const frame = renderFrame(STATE, 280, 40);
	const rows = plainLines(frame);

	/**
	 * The ROUND TABLE feed rows only: the right-pane lines BELOW the
	 * `◆ ROUND TABLE` header, down to the body's bottom rule.
	 *
	 * Scoping matters. The AGENT MAP above it is a family tree now and prints
	 * each agent's `task`, and a wire preview is often a PREFIX of that task
	 * (`"Draft the implementation plan"` vs Scribe's `"Draft the implementation
	 * plan with care"`). A whole-frame `includes(preview)` search matches the
	 * tree row first — row 4 instead of row 35 — and reads the ordering
	 * backwards. Scope the search to the table band and it can only match the
	 * table.
	 */
	function tableRows(f: string, width = 280): string[] {
		const lines = rightText(f, width);
		const header = lines.findIndex((r) => r.includes("◆ ROUND TABLE"));
		expect(header).toBeGreaterThanOrEqual(0);
		const out: string[] = [];
		for (let i = header + 1; i < lines.length; i++) {
			const row = lines[i]!;
			// The band ends at the body's bottom rule. Detect it by CONTENT — a
			// row that is nothing but box-drawing rule glyphs and padding — not
			// by its first character: `rightText` slices the right pane only, so
			// the `├`/`╰` cap of the rule sits at column 1, outside the slice.
			if (/^[─━═]+\s*$/.test(row)) break;
			out.push(row);
		}
		return out;
	}

	test("renders recent wire entries as HH:MM A[Lx] → B[Ly]: preview", () => {
		for (const w of STATE.wire) {
			const expected = `${formatShortClock(w.ts)} ${w.fromName}[L${w.fromLayer}] → ${w.toName}[L${w.toLayer}]: ${w.preview}`;
			expect(tableRows(frame).some((r) => r.includes(expected))).toBe(true);
			expect(plainText(frame)).toContain(formatShortClock(w.ts));
		}
	});

	test("newest message is at the bottom", () => {
		const table = tableRows(frame);
		const idx = (id: string) => table.findIndex((r) => r.includes(STATE.wire.find((w) => w.id === id)!.preview));
		expect(idx("w1")).toBeGreaterThanOrEqual(0);
		expect(idx("w4")).toBeGreaterThan(idx("w3"));
		expect(idx("w3")).toBeGreaterThan(idx("w2"));
		expect(idx("w2")).toBeGreaterThan(idx("w1"));
	});

	test("round table is anchored at the bottom of the right pane, below the agent map", () => {
		// table header sits below the agent map and the newest wire row is the last right-pane content
		const tableHeader = rows.findIndex((r) => r.includes("◆ ROUND TABLE"));
		const mapHeader = rows.findIndex((r) => r.includes("◆ AGENT MAP"));
		expect(mapHeader).toBeGreaterThanOrEqual(0);
		expect(tableHeader).toBeGreaterThan(mapHeader);
		const newest = tableRows(frame).findIndex((r) =>
			r.includes(STATE.wire[STATE.wire.length - 1]!.preview),
		);
		expect(newest).toBeGreaterThanOrEqual(0);
		// …and it is the LAST piece of right-pane content: nothing but padding below it
		const table = tableRows(frame);
		expect(table.slice(newest + 1).every((r) => r.trim() === "")).toBe(true);
	});

	test("empty wire shows a placeholder", () => {
		const f = renderFrame(mkState({ wire: [] }), 120, 40);
		assertDims(f, 120, 40);
		expect(plainText(f)).toContain("(no messages yet)");
	});

	test("fewer rows than messages keeps only the newest ones", () => {
		const f = renderFrame(STATE, 60, 15);
		assertDims(f, 60, 15);
		const p = plainText(f);
		// w4, w3 and w2 (the newest three) are visible in the tiny round table; w1 is cut off
		expect(p).toContain("Patc");
		expect(p).toContain("Draf");
		expect(p).toContain("Layo");
		expect(p).not.toContain("inspec");
		// the chips are dropped at this width, so the first message is not on screen
		expect(p).not.toContain("TO[L0] → Scout[L1]");
	});
});

// ---------------------------------------------------------------------------
// Collapsed details (Ctrl+T)
// ---------------------------------------------------------------------------

describe("collapsed details", () => {
	const longReasoning = "weighing every option carefully before answering the user ".repeat(8).trim();
	const longArgs = '{"name": "Scout", "layer": 1, "task": "Inspect the repository layout and report back"}';
	const longResult = "spawned Scout (a1) at layer 1 with a very long result payload ".repeat(6).trim();

	const logs: LogEntry[] = [
		mkLog({ id: "c1", ts: T0 + 1_000, type: "assistant", text: "Working on it." }),
		mkLog({ id: "c2", ts: T0 + 2_000, type: "tool_call", name: "spawn_agent", args: longArgs }),
		mkLog({ id: "c3", ts: T0 + 3_000, type: "tool_result", name: "spawn_agent", ok: true, text: longResult }),
	];
	const expanded = mkState({
		logs: { a0: logs },
		pending: { a0: { reasoning: longReasoning, content: "Almost done." } },
		collapsed: false,
	});
	const squashed = mkState({
		logs: { a0: logs },
		pending: { a0: { reasoning: longReasoning, content: "Almost done." } },
		collapsed: true,
	});

	test("collapsed frames are valid and have strictly fewer transcript lines", () => {
		const a = renderFrame(expanded, 120, 40);
		const b = renderFrame(squashed, 120, 40);
		assertDims(a, 120, 40);
		assertDims(b, 120, 40);
		expect(b).not.toBe(a);
		// the squashed transcript occupies strictly fewer left-pane rows
		const geo = frameGeo(120);
		const used = (f: string) =>
			plainLines(f)
				.slice(1, -3)
				.map((l) => l.slice(geo.start, geo.start + geo.leftW).replace(/\s+$/, ""))
				.filter((l) => l.length > 0).length;
		expect(used(b)).toBeLessThan(used(a));
	});

	test("reasoning collapses to one dim italic ... thinking (N chars) line", () => {
		const f = renderFrame(squashed, 120, 40);
		const left = leftText(f, 120);
		expect(left).toContain("thinking (");
		expect(left).toMatch(/thinking \(\d+ chars\)/);
		expect(left).toContain("…");
		expect(f).toContain("\x1b[3m"); // still italic
		// the full reasoning text is gone
		expect(left).not.toContain("weighing every option carefully");
		// expanded mode still shows the whole reasoning
		const open = leftText(renderFrame(expanded, 120, 40), 120);
		expect(open).toContain("weighing every option carefully");
		expect(open).not.toMatch(/thinking \(\d+ chars\)/);
	});

	test("tool_call collapses: a lone call folds into the counted row and its payload is never spilled", () => {
		const open = renderFrame(expanded, 120, 40);
		const shut = renderFrame(squashed, 120, 40);
		assertDims(shut, 120, 40);
		// the args payload genuinely wraps in expanded mode …
		const openLeft = leftText(open, 120);
		expect(openLeft).toContain("Inspect the repository layout and report back");
		// … and is gone ENTIRELY in collapsed mode: the lone call is no longer an
		// args row at all, so not even a truncated `⚙ spawn_agent {"name": …` row
		// reaches the transcript
		const shutLeft = leftText(shut, 120);
		expect(shutLeft).not.toContain("Inspect the repository layout and report back");
		expect(shutLeft).not.toContain('{"name": "Scout"');
		expect(plainLines(shut).filter((r) => r.includes("⚙ spawn_agent")).length).toBe(0);
		// collapsed: exactly ONE row for the run — the counted summary, ×1
		const summaryRows = plainLines(shut).filter((r) => r.includes("1 tool call"));
		expect(summaryRows.length).toBe(1);
		expect(summaryRows[0]).toContain("⚙");
		expect(shutLeft).toContain("⚙ 1 tool call · spawn_agent ×1");
		// expanded: the call spans several wrapped rows
		expect(plainLines(open).filter((r) => r.includes("spawn_agent") || r.includes("repository layout")).length).toBeGreaterThan(1);
	});

	test("tool_result: a paired result folds into the summary, an orphan result still truncates to one line", () => {
		const open = renderFrame(expanded, 120, 40);
		const shut = renderFrame(squashed, 120, 40);
		const openLeft = leftText(open, 120);
		const shutLeft = leftText(shut, 120);
		// expanded keeps the whole result
		expect(openLeft).toContain("spawned Scout (a1) at layer 1 with a very long result payload");
		expect(openLeft).toContain("with a very long result payload spawned Scout (a1) at layer 1");
		// collapsed: the call+result run folds into the counted row, so no `↳` row
		// and no spilled result payload survives at all
		expect(shutLeft).toContain("1 tool call · spawn_agent ×1");
		expect(shutLeft).not.toContain("spawned Scout (a1) at layer 1");
		expect(plainLines(shut).filter((r) => r.includes("↳ spawn_agent")).length).toBe(0);
		// strictly fewer transcript rows than the expanded rendering
		const geo = frameGeo(120);
		const countResultRows = (f: string) =>
			plainLines(f)
				.slice(0, 40)
				.map((l) => l.slice(geo.start, geo.start + geo.leftW))
				.filter((l) => /spawned Scout|result payload|at layer 1/.test(l)).length;
		expect(countResultRows(shut)).toBeLessThan(countResultRows(open));

		// A run with NO tool_call in it (an orphan result — the call scrolled out
		// of the log window, say) is NOT folded: it still renders per-entry and
		// collapses to one truncated `↳` line, the behaviour the truncation
		// constant (COLLAPSED_RESULT_W) exists for.
		const orphanCall = logs[1]!;
		const orphanResult = logs[2]!;
		const orphanLogs = [logs[0]!, orphanResult];
		const orphanShut = renderFrame(
			mkState({ logs: { a0: orphanLogs }, pending: {}, collapsed: true }),
			120,
			40,
		);
		assertDims(orphanShut, 120, 40);
		const orphanLeft = leftText(orphanShut, 120);
		expect(orphanLeft).not.toContain("tool call");
		// keeps the beginning of the result …
		expect(orphanLeft).toContain("spawned Scout (a1) at layer 1");
		// … but not the repeated tail
		expect(orphanLeft).not.toContain("with a very long result payload spawned Scout (a1) at layer 1");
		const orphanRows = plainLines(orphanShut).filter((r) => r.includes("↳ spawn_agent"));
		expect(orphanRows.length).toBe(1);
		expect(orphanRows[0]).toContain("…");
		expect(orphanCall.type).toBe("tool_call"); // the folded fixture really had a call
	});

	test("the conversation title row shows a collapsed indicator", () => {
		const shut = renderFrame(squashed, 120, 40);
		const titleRow = plainLines(shut).find((r) => r.includes("▸ TO") && r.includes("[L0]"))!;
		expect(titleRow).toBeDefined();
		expect(titleRow.includes("Ctrl+T") || titleRow.includes("collapsed")).toBe(true);
		// the expanded frame does not advertise the collapsed state
		const open = renderFrame(expanded, 120, 40);
		const openTitle = plainLines(open).find((r) => r.includes("▸ TO") && r.includes("[L0]"))!;
		expect(openTitle).not.toContain("collapsed");
	});

	test("collapsed mode keeps exact geometry at every size", () => {
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[24, 16],
		] as const) {
			assertDims(renderFrame(squashed, w, h), w, h);
		}
	});
});

// ---------------------------------------------------------------------------
// Narrow layouts & robustness
// ---------------------------------------------------------------------------

describe("narrow and stress cases", () => {
	test("60x15 keeps the map, table, input and footer readable", () => {
		const f = renderFrame(STATE, 60, 15);
		const lines = assertDims(f, 60, 15);
		const p = plainText(f);
		expect(p).toContain("INCEPTION");
		expect(p).toContain("AGENT MAP");
		expect(p).toContain("ROUND TABLE");
		expect(p).not.toContain("AGENT TREE");
		expect(p).not.toContain("LIVE LINKS");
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
		expect(p).toContain("AGENT MAP");
		expect(p).toContain("TO");
		expect(p).toContain("ROUND TABLE");
		expect(p).not.toContain("AGENT TREE");
		expect(p).not.toContain("LIVE LINKS");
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
		// the map still renders and keeps exact geometry
		assertDims(big, 120, 40);
		// unicode names survive in the map at a roomy size (they are elided in a
		// 40-column pane, where the lane budget is only a few cells)
		const roomy = renderFrame(stress, 200, 40);
		assertDims(roomy, 200, 40);
		expect(plainText(roomy)).toContain("Renée");
		expect(plainText(roomy)).toContain("测试者");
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

// ---------------------------------------------------------------------------
// Pink cat face logo (src/logo.ts)
// ---------------------------------------------------------------------------

describe("logo constants", () => {
	test("the face is the single line `≽^•⩊•^≼`, 7 columns, no control chars", () => {
		expect(CAT_FACE_ONE_LINE).toBe("≽^•⩊•^≼");
		expect(CAT_FACE_ONE_LINE).not.toContain("\n");
		expect(CAT_FACE_ONE_LINE).toBe(CAT_FACE_ONE_LINE.trim());
		// every glyph is width 1 in ./format's charWidth table, so the plain
		// width is exactly 7 columns
		expect(plainWidth(CAT_FACE_ONE_LINE)).toBe(7);
		expect(CAT_FACE_ONE_LINE_WIDTH).toBe(7);
		expect(plainWidth(CAT_FACE_ONE_LINE)).toBe(CAT_FACE_ONE_LINE_WIDTH);
		for (const ch of CAT_FACE_ONE_LINE) expect(charWidth(ch.codePointAt(0)!)).toBe(1);
		// the face reads as a cat: whiskers, eyes and a mouth
		expect(CAT_FACE_ONE_LINE).toContain("^");
		expect(CAT_FACE_ONE_LINE).toContain("•");
		expect(CAT_FACE_ONE_LINE).toContain("⩊");
		expect(CAT_FACE_ONE_LINE.startsWith("≽")).toBe(true);
		expect(CAT_FACE_ONE_LINE.endsWith("≼")).toBe(true);
	});

	test("the logo IS the face everywhere: CAT_LOGO and CAT_FACE_SMALL are one-liners", () => {
		// no multi-line art: the splash, the small face and the header mark are the
		// same single line, so a test can look for one string in every empty pane
		expect(CAT_LOGO).toEqual([CAT_FACE_ONE_LINE]);
		expect(CAT_FACE_SMALL).toEqual([CAT_FACE_ONE_LINE]);
		expect(CAT_LOGO.length).toBe(1);
		expect(CAT_FACE_SMALL.length).toBe(1);
		expect(CAT_LOGO_WIDTH).toBe(plainWidth(CAT_FACE_ONE_LINE));
		expect(CAT_FACE_SMALL_WIDTH).toBe(plainWidth(CAT_FACE_ONE_LINE));
		expect(CAT_LOGO_WIDTH).toBe(7);
		expect(CAT_FACE_SMALL_WIDTH).toBe(7);
		expect(CAT_FACE_SMALL_LINE_WIDTHS).toEqual([7]);
		// every art line is whitespace-clean and fits its documented width
		for (const line of [...CAT_LOGO, ...CAT_FACE_SMALL]) {
			expect(line).toBe(line.replace(/\s+$/, ""));
			expect(plainWidth(line)).toBeLessThanOrEqual(CAT_LOGO_WIDTH);
		}
	});

	test("LOGO_PINK is a slate-ramp palette in the 256-colour cube", () => {
		expect(LOGO_PINK.length).toBeGreaterThanOrEqual(2);
		for (const c of LOGO_PINK) {
			expect(Number.isInteger(c)).toBe(true);
			expect(c).toBeGreaterThanOrEqual(16);
			expect(c).toBeLessThanOrEqual(231);
		}
		// the resting colour (tick 0) is the primary slate accent (110)
		expect(LOGO_PINK[0]).toBe(110);
	});
});

describe("empty-transcript cat face", () => {
	const emptyState = (over: Partial<ClientState> = {}) =>
		mkState({ logs: {}, pending: {}, selectedAgentId: "a1", ...over });
	const noAgent = (over: Partial<ClientState> = {}) =>
		mkState({ selectedAgentId: null as unknown as string, ...over });

	/**
	 * The conversation pane's plain rows, whitespace intact. Row 0 (the header)
	 * is skipped: its brand mark is the same face, so it must not be counted.
	 */
	function paneRows(frame: string, width: number): string[] {
		const geo = frameGeo(width);
		return plainLines(frame)
			.slice(1)
			.map((l) => l.slice(geo.start, geo.start + geo.leftW));
	}

	/** The conversation pane rows that carry the cat face. */
	function faceRows(frame: string, width: number): string[] {
		return paneRows(frame, width).filter((r) => r.includes(CAT_FACE_ONE_LINE));
	}

	test("the empty pane shows the cat face in the slate accent above the hint when it fits", () => {
		const f = renderFrame(emptyState(), 120, 40);
		assertDims(f, 120, 40);
		// exactly one face in the conversation pane (the header mark is outside it)
		const pane = paneRows(f, 120);
		expect(pane.filter((r) => r.includes(CAT_FACE_ONE_LINE)).length).toBe(1);
		// the hint text is kept underneath
		const left = leftText(f, 120);
		expect(left).toContain("No transcript yet.");
		expect(left).toContain("Type below and press Enter to message Scout.");
		// the face sits ABOVE the hint
		const rows = plainLines(f);
		const geo = frameGeo(120);
		const faceRow = rows.findIndex((l, i) => i > 0 && l.slice(geo.start, geo.start + geo.leftW).includes(CAT_FACE_ONE_LINE));
		const hintRow = rows.findIndex((l) => l.includes("No transcript yet."));
		expect(faceRow).toBeGreaterThan(0); // row 0 is the header mark
		expect(hintRow).toBeGreaterThan(faceRow);
	});

	test("the splash face wears the slate accent: its raw line carries a LOGO_PINK foreground code", () => {
		const f = renderFrame(emptyState(), 120, 40);
		const geo = frameGeo(120);
		const raw = f
			.split("\n")
			.slice(1)
			.find((l) => stripAnsi(l).slice(geo.start, geo.start + geo.leftW).includes(CAT_FACE_ONE_LINE));
		expect(raw).toBeDefined();
		expect(LOGO_PINK.some((c) => raw!.includes(`\x1b[38;5;${c}m`))).toBe(true);
	});

	test("the splash face is centred inside the conversation pane", () => {
		const paneW = frameGeo(120).leftW;
		const f = renderFrame(emptyState(), 120, 40);
		const row = faceRows(f, 120)[0]!;
		expect(row).toBeDefined();
		// the face starts on the centred column (left pad = floor((paneW - 7) / 2))
		expect(row.indexOf(CAT_FACE_ONE_LINE)).toBe(Math.floor((paneW - plainWidth(CAT_FACE_ONE_LINE)) / 2));
		// equal blank columns on both sides, up to the odd column
		const at = row.indexOf(CAT_FACE_ONE_LINE);
		const right = paneW - (at + plainWidth(CAT_FACE_ONE_LINE));
		expect(Math.abs(right - at)).toBeLessThanOrEqual(1);
	});

	test("the face disappears once a log entry or a pending stream exists", () => {
		const f = renderFrame(
			mkState({
				selectedAgentId: "a1",
				logs: { a1: [mkLog({ id: "l1", type: "user", text: "hello there" })] },
				pending: {},
			}),
			120,
			40,
		);
		assertDims(f, 120, 40);
		expect(faceRows(f, 120)).toEqual([]);
		expect(plainText(f)).not.toContain("No transcript yet.");
		expect(leftText(f, 120)).toContain("hello there");

		// a pending stream also counts as content, not as an empty pane
		const streaming = renderFrame(
			mkState({ selectedAgentId: "a1", logs: {}, pending: { a1: { content: "hi", reasoning: "" } } }),
			120,
			40,
		);
		assertDims(streaming, 120, 40);
		expect(faceRows(streaming, 120)).toEqual([]);
	});

	test("a tiny pane drops the face but keeps the hint text", () => {
		// 60x15 still has room for the face (pane 39 cols) …
		const mid = renderFrame(emptyState(), 60, 15);
		assertDims(mid, 60, 15);
		expect(faceRows(mid, 60).length).toBe(1);
		expect(leftText(mid, 60)).toContain("No transcript yet.");

		// … 40x10 has less than 9 columns / 4 rows of pane, so the bare hint stays
		for (const [w, h] of [
			[40, 10],
			[20, 10],
		] as const) {
			const f = renderFrame(emptyState(), w, h);
			assertDims(f, w, h);
			expect(faceRows(f, w)).toEqual([]);
			expect(plainText(f)).toContain("No transcript yet.");
		}
	});

	test("the same face appears in the no-agent-selected pane when there is room", () => {
		const f = renderFrame(noAgent(), 80, 24);
		assertDims(f, 80, 24);
		expect(faceRows(f, 80).length).toBe(1);
		const left = leftText(f, 80);
		expect(left).toContain("No agent selected.");
		expect(left).toContain("Press Tab to pick an agent on the map.");
		// it wears the accent too
		const geo80 = frameGeo(80);
		const raw = f
			.split("\n")
			.slice(1)
			.find((l) => stripAnsi(l).slice(geo80.start, geo80.start + geo80.leftW).includes(CAT_FACE_ONE_LINE))!;
		expect(LOGO_PINK.some((c) => raw.includes(`\x1b[38;5;${c}m`))).toBe(true);
		// …and it degrades on a tiny pane
		const tiny = renderFrame(noAgent(), 20, 10);
		assertDims(tiny, 20, 10);
		expect(faceRows(tiny, 20)).toEqual([]);
		expect(plainText(tiny)).toContain("No agent selected.");
	});

	test("the empty pane keeps exact geometry at every terminal size", () => {
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[20, 10],
			[5, 5],
			[1, 1],
		] as const) {
			assertDims(renderFrame(emptyState(), w, h), w, h);
			assertDims(renderFrame(mkState({ mapFullscreen: true, logs: {}, pending: {} }), w, h), w, h);
			assertDims(renderFrame(noAgent(), w, h), w, h);
		}
	});

	test("the splash face never overflows the pane it is centred in", () => {
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[30, 12],
			[29, 9],
		] as const) {
			const f = renderFrame(emptyState(), w, h);
			assertDims(f, w, h);
			// the pane fills the frame interior below 30 cols (stacked layout)
			const paneW = frameGeo(w).leftW;
			for (const row of paneRows(f, w)) {
				const at = row.indexOf(CAT_FACE_ONE_LINE);
				if (at < 0) continue;
				expect(at + plainWidth(CAT_FACE_ONE_LINE)).toBeLessThanOrEqual(paneW);
			}
		}
	});

	test("the face pulses through LOGO_PINK and is deterministic per tick", () => {
		const frames = [0, 1, 2, 3, 4, 5, 6, 7].map((tick) => renderFrame(emptyState({ tick }), 120, 40));
		// determinism: the same tick renders byte-identical frames
		for (const tick of [0, 1, 2, 3]) {
			expect(renderFrame(emptyState({ tick }), 120, 40)).toBe(renderFrame(emptyState({ tick }), 120, 40));
		}
		// tick 0 is sane: the header brand mark rests on the first palette entry
		expect(frames[0]!.split("\n")[0]).toContain(`\x1b[38;5;${LOGO_PINK[0]}m${CAT_FACE_ONE_LINE}`);
		// and the splash face starts on the same palette entry
		const geo = frameGeo(120);
		const splash0 = frames[0]!
			.split("\n")
			.slice(1)
			.find((l) => stripAnsi(l).slice(geo.start, geo.start + geo.leftW).includes(CAT_FACE_ONE_LINE))!;
		expect(splash0).toContain(`\x1b[38;5;${LOGO_PINK[0]}m${CAT_FACE_ONE_LINE}`);
		// over 8 ticks the header mark walks all four slate tones
		const seen = new Set<number>();
		for (const f of frames) {
			const headerRaw = f.split("\n")[0]!;
			for (const c of LOGO_PINK) if (headerRaw.includes(`\x1b[38;5;${c}m`)) seen.add(c);
		}
		expect(seen.size).toBe(LOGO_PINK.length);
		// different ticks do produce different bytes (the animation is live)
		expect(new Set(frames).size).toBeGreaterThan(1);
	});
});

// ---------------------------------------------------------------------------
// Pending v0.1.12 features — R1 (tool-call folding), R2 (cleaner frame),
// R3 (map names / animation), R4 (calmer main pane)
// ---------------------------------------------------------------------------

describe("R1 collapsed tool-call runs fold into one counted line", () => {
	const call = (id: string, name: string, offset = 0): LogEntry =>
		mkLog({
			id,
			ts: T0 + 1_000 + offset,
			type: "tool_call",
			name,
			args: `{"cmd":"${name}"}`,
			text: `${name}({"cmd":"${name}"})`,
		});
	const result = (id: string, name: string, ok = true, offset = 0): LogEntry =>
		mkLog({
			id,
			ts: T0 + 2_000 + offset,
			type: "tool_result",
			name,
			ok,
			text: `${name} output ${ok ? "ok" : "failed"}`,
		});
	const withLogs = (logs: LogEntry[], collapsed: boolean) =>
		mkState({ logs: { a0: logs }, pending: {}, collapsed });

	test("a mixed run of >=2 calls collapses to ONE line with per-tool counts; expanded is untouched", () => {
		const logs: LogEntry[] = [
			mkLog({ id: "r1-a", ts: T0 + 1, type: "assistant", text: "Working on it." }),
			call("r1-c1", "shell", 1),
			result("r1-r1", "shell", true, 1),
			call("r1-c2", "shell", 2),
			result("r1-r2", "shell", true, 2),
			call("r1-c3", "read", 3),
			result("r1-r3", "read", true, 3),
			call("r1-c4", "shell", 4),
			result("r1-r4", "shell", true, 4),
			mkLog({ id: "r1-z", ts: T0 + 9, type: "assistant", text: "Done." }),
		];
		const shut = renderFrame(withLogs(logs, true), 120, 40);
		assertDims(shut, 120, 40);
		const left = leftText(shut, 120);
		expect(left).toContain("4 tool calls");
		expect(left).toContain("shell ×3 · read ×1");
		const rows = plainLines(shut);
		const summaryRows = rows.filter((r) => r.includes("4 tool calls"));
		expect(summaryRows.length).toBe(1);
		expect(summaryRows[0]).toContain("⚙");
		// the per-call / per-result rows are all folded away
		expect(left).not.toContain("↳");
		expect(rows.filter((r) => r.includes("⚙ ") && !r.includes("4 tool calls")).length).toBe(0);

		// expanded mode keeps every row and never shows the counted summary
		const open = renderFrame(withLogs(logs, false), 120, 40);
		const openLeft = leftText(open, 120);
		expect(openLeft).not.toContain("tool calls");
		expect(plainLines(open).filter((r) => r.includes("⚙ ")).length).toBeGreaterThanOrEqual(4);
		expect(openLeft).toContain("↳");
	});

	test("a failed call stays folded and appends a failed count", () => {
		const logs: LogEntry[] = [
			call("rf-c1", "shell", 1),
			result("rf-r1", "shell", true, 1),
			call("rf-c2", "read", 2),
			result("rf-r2", "read", false, 2),
		];
		const shut = renderFrame(withLogs(logs, true), 120, 40);
		assertDims(shut, 120, 40);
		const left = leftText(shut, 120);
		expect(left).toContain("2 tool calls");
		expect(left).toContain("shell ×1 · read ×1");
		expect(left).toContain("1 failed");
		expect(plainLines(shut).filter((r) => r.includes("2 tool calls")).length).toBe(1);
		expect(left).not.toContain("✗");
	});

	test("a lone FAILED call folds and still reports the failure count", () => {
		const logs: LogEntry[] = [
			call("rl-c1", "shell", 1),
			result("rl-r1", "shell", false, 1),
		];
		const shut = renderFrame(withLogs(logs, true), 120, 40);
		assertDims(shut, 120, 40);
		const left = leftText(shut, 120);
		// one call, one name, one failure — the whole run is a single summary row
		expect(left).toContain("1 tool call");
		expect(left).toContain("shell ×1");
		expect(left).toContain("1 failed");
		expect(plainLines(shut).filter((r) => r.includes("1 tool call")).length).toBe(1);
		// the per-entry failure rows are gone, so the suffix is the only failure signal
		expect(left).not.toContain("✗");
		expect(left).not.toContain("↳");
		// expanded mode still shows the per-entry ✗ row and never the summary
		const openLeft = leftText(renderFrame(withLogs(logs, false), 120, 40), 120);
		expect(openLeft).not.toContain("tool call");
		expect(openLeft).toContain("✗");
	});

	test("a lone call folds to the counted summary row, and separate runs fold separately", () => {
		const single = [call("rs-c1", "shell", 1), result("rs-r1", "shell", true, 1)];
		const singleFrame = renderFrame(withLogs(single, true), 120, 40);
		assertDims(singleFrame, 120, 40);
		const singleLeft = leftText(singleFrame, 120);
		// the lone call folds into the SAME counted row a multi-call run produces
		expect(singleLeft).toContain("1 tool call");
		expect(singleLeft).toContain("shell ×1");
		expect(plainLines(singleFrame).filter((r) => r.includes("1 tool call")).length).toBe(1);
		// no per-entry spill: neither the args row nor the result row survives
		expect(singleLeft).not.toContain("↳");
		// the args payload is not spilled into the collapsed transcript at all
		expect(singleLeft).not.toContain("cmd");
		expect(plainLines(singleFrame).filter((r) => r.includes("⚙ ") && !r.includes("1 tool call")).length).toBe(0);
		// expanded mode still renders the lone call per-entry, with no summary row
		const singleOpenLeft = leftText(renderFrame(withLogs(single, false), 120, 40), 120);
		expect(singleOpenLeft).not.toContain("tool call");
		expect(singleOpenLeft).toContain("⚙ shell");
		expect(singleOpenLeft).toContain("↳");

		const twoRuns: LogEntry[] = [
			call("rt-c1", "shell", 1),
			result("rt-r1", "shell", true, 1),
			call("rt-c2", "shell", 2),
			result("rt-r2", "shell", true, 2),
			mkLog({ id: "rt-mid", ts: T0 + 5, type: "assistant", text: "Between the runs." }),
			call("rt-c3", "read", 3),
			result("rt-r3", "read", true, 3),
			call("rt-c4", "grep", 4),
			result("rt-r4", "grep", true, 4),
		];
		const two = renderFrame(withLogs(twoRuns, true), 120, 40);
		assertDims(two, 120, 40);
		const summaryRows = plainLines(two).filter((r) => r.includes("2 tool calls"));
		expect(summaryRows.length).toBe(2);
		const twoLeft = leftText(two, 120);
		expect(twoLeft).toContain("shell ×2");
		expect(twoLeft).toContain("read ×1 · grep ×1");
	});

	test("the folded row is deterministic and keeps exact geometry at every size", () => {
		const longName = "extremely_long_tool_name_used_for_geometry";
		const logs: LogEntry[] = [
			call("rg-c1", longName, 1),
			result("rg-r1", longName, true, 1),
			call("rg-c2", longName, 2),
			result("rg-r2", longName, true, 2),
			call("rg-c3", "x", 3),
			result("rg-r3", "x", false, 3),
			call("rg-c4", "x", 4),
			result("rg-r4", "x", true, 4),
		];
		const state = withLogs(logs, true);
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[24, 16],
		] as const) {
			assertDims(renderFrame(state, w, h), w, h);
		}
		const clone = JSON.parse(JSON.stringify(state)) as ClientState;
		expect(renderFrame(state, 120, 40)).toBe(renderFrame(clone, 120, 40));
	});
});

describe("R2 cleaner conversation frame", () => {
	test("the duplicated switch hint and the title rubric are gone; the footer owns the hint once", () => {
		const frame = renderFrame(
			mkState({ logs: { a0: [mkLog({ id: "r2-u", type: "user", text: "hello there" })] }, pending: {} }),
			120,
			40,
		);
		assertDims(frame, 120, 40);
		const plain = plainText(frame);
		expect(plain).not.toContain("(Tab: switch agent)");
		expect(plain).not.toContain("(Tab ⇄)");
		const rows = plainLines(frame);
		const geo = frameGeo(120);
		expect(rows[1]).toContain("▸ TO [L0]");
		// No left-pane row in the body is a bare `─` rubric: the title is followed
		// directly by transcript rows (the prompt divider at -3 is outside).
		const leftBody = rows.slice(1, -3).map((r) => r.slice(geo.start, geo.start + geo.leftW).trim());
		expect(leftBody.some((r) => /^─+$/.test(r))).toBe(false);
		const footer = rows[rows.length - 1]!;
		expect(footer).toContain("Tab");
		expect(footer).toContain("switch");
	});
});

describe("R4 calmer main pane — fewer flashing lights", () => {
	test("the streaming cursor is steady on every tick (no blink, no tick colour)", () => {
		const state = mkState({
			logs: { a0: [] },
			pending: { a0: { content: "Streaming answer", reasoning: "" } },
		});
		const frames = [0, 1, 2, 3, 4, 5].map((tick) => renderFrame({ ...state, tick }, 120, 40));
		for (const f of frames) {
			assertDims(f, 120, 40);
			expect(plainText(f)).toContain("Streaming answer▍");
			expect(f).toContain("\x1b[38;5;110m▍");
		}
		const tails = frames.map((f) => {
			const at = f.indexOf("Streaming answer");
			return f.slice(at, at + 80);
		});
		expect(new Set(tails).size).toBe(1);

		// a running agent with no tokens yet keeps its cursor block too
		const waiting = mkState({
			logs: { a0: [] },
			pending: { a0: { content: "", reasoning: "" } },
		});
		for (const tick of [0, 1, 2, 3, 4, 5, 6]) {
			expect(plainText(renderFrame({ ...waiting, tick }, 120, 40))).toContain("▍");
		}
	});

	test("an error status and the unread-inbox badge are static across ticks", () => {
		const state = mkState({
			agents: {
				...STATE.agents,
				a0: { ...STATE.agents.a0!, status: "error", inboxCount: 3 } as AgentSnapshot,
			},
			logs: { a0: [] },
			pending: {},
		});
		const frames = [0, 1, 2, 3, 5].map((tick) => unmoved(renderFrame({ ...state, tick }, 120, 40)));
		const titleRaw = frames.map((f) => f.split("\n")[1]!);
		expect(new Set(titleRaw).size).toBe(1);
		expect(stripAnsi(titleRaw[0]!)).toContain("✉ 3");
	});

	test("the AGENT MAP section header is static across ticks", () => {
		const frames = [0, 1, 2, 3, 5].map((tick) => unmoved(renderFrame({ ...STATE, tick }, 120, 40)));
		const rightHeader = frames.map((f) => {
			const raw = f.split("\n").find((l) => stripAnsi(l).includes("AGENT MAP"))!;
			const first = raw.indexOf("│");
			const cut = raw.indexOf("│", first + 1); // past the outer left rail → pane divider
			return raw.slice(cut);
		});
		expect(new Set(rightHeader).size).toBe(1);
	});

	test("the newest round-table row no longer shimmers", () => {
		const frames = [0, 1, 2, 3, 4].map((tick) => unmoved(renderFrame({ ...STATE, tick }, 280, 40)));
		const previews = frames.map((f) => {
			const rows = f.split("\n");
			const target = STATE.wire[STATE.wire.length - 1]!.preview;
			return rows.find((l) => stripAnsi(l).includes(target))!;
		});
		expect(new Set(previews).size).toBe(1);
	});

	test("the empty-transcript splash face does not pulse with the tick", () => {
		const empty = mkState({ logs: { a0: [] }, pending: {}, tick: 1 });
		const f1 = renderFrame(empty, 120, 40);
		// header mark walks the palette at tick 1; the splash stays on LOGO_PINK[0]
		expect(f1).toContain(`\x1b[38;5;${LOGO_PINK[0]}m${CAT_FACE_ONE_LINE}`);
	});
});

describe("R3 map animation with only face nodes", () => {
	test("the map pane still animates across ticks when no links or orbit dots exist", () => {
		const state = mkState({
			agents: {
				a0: mkAgent({ id: "a0", name: "TO", layer: 0, status: "idle" }),
				a1: mkAgent({ id: "a1", name: "Scout", layer: 1, parentId: "a0", status: "queued" }),
			},
			logs: { a0: [] },
			pending: {},
			links: {},
			wire: [],
		});
		const f0 = renderFrame({ ...state, tick: 0 }, 120, 40);
		const f2 = renderFrame({ ...state, tick: 2 }, 120, 40);
		assertDims(f0, 120, 40);
		assertDims(f2, 120, 40);
		// mapPane() is plain text, so compare the RAW map rows: the label shimmer is
		// colour-only — the plain canvas stays exact while the ANSI bytes animate.
		const rawMapRows = (frame: string): string[] => {
			const lines = frame.split("\n");
			const start = lines.findIndex((l) => stripAnsi(l).includes("◆ AGENT MAP"));
			const end = lines.findIndex((l) => stripAnsi(l).includes("◆ ROUND TABLE"));
			expect(start).toBeGreaterThanOrEqual(0);
			return lines.slice(start + 1, end > start ? end : undefined);
		};
		const r0 = rawMapRows(f0);
		const r2 = rawMapRows(f2);
		expect(r0.length).toBeGreaterThan(0);
		expect(r0.join("\n")).not.toBe(r2.join("\n"));
		expect(mapPane(f0, 120)).toBe(mapPane(f2, 120)); // plain text is unchanged
		expect(mapPane(f0, 120)).toContain("Scout");
	});
});

// ---------------------------------------------------------------------------
// OpenCode-style prompt bar + model picker dialog
// ---------------------------------------------------------------------------

describe("OpenCode-style prompt bar", () => {
	test("the input is framed in a rounded prompt bar with the model badge in the bottom border", () => {
		const state = mkState({
			logs: { a0: [] },
			pending: {},
			modelInfo: { provider: "openai", model: "gpt-4o" },
		});
		const f = unmoved(renderFrame(state, 100, 24));
		assertDims(f, 100, 24);
		const rows = plainLines(f);
		const top = rows[rows.length - 3]!;
		expect(top).toMatch(/^├[─┴]+┤$/);
		const inputRow = rows[rows.length - 2]!;
		expect(inputRow.startsWith("│ ")).toBe(true);
		expect(inputRow.endsWith(" │")).toBe(true);
		expect(inputRow).toContain("> please run the tests█");
		const foot = rows[rows.length - 1]!;
		expect(foot).toMatch(/^╰─.*─╯$/);
		expect(foot).toContain("Tab switch");
		expect(foot).toContain("^T details");
		expect(foot).toContain("/help");
		expect(foot).toContain("send → TO");
		expect(foot).toContain("openai/gpt-4o");
	});

	test("without modelInfo the badge is omitted and the bar stays exact at every size", () => {
		for (const [w, h] of [
			[120, 40],
			[100, 24],
			[80, 24],
			[60, 15],
			[40, 10],
			[24, 16],
		] as const) {
			const f = unmoved(renderFrame(mkState({ logs: { a0: [] }, pending: {} }), w, h));
			assertDims(f, w, h);
			const rows = plainLines(f);
			const topIdx = rows.findIndex((r, i) => i > 0 && /^├[─┴]+┤$/.test(r));
			expect(topIdx).toBeGreaterThanOrEqual(1);
			expect(rows[rows.length - 1]).toMatch(/^╰─.*─╯$/);
			expect(rows[rows.length - 1]).not.toContain("undefined/undefined");
			const inputRows = rows.slice(topIdx + 1, -1);
			expect(inputRows.length).toBeGreaterThanOrEqual(1);
			for (const r of inputRows) {
				expect(r.startsWith("│ ")).toBe(true);
				expect(r.endsWith(" │")).toBe(true);
			}
		}
	});

	test("wrapped input rows are each framed with side borders", () => {
		const longInput = "A".repeat(200) + "MIDDLE" + "B".repeat(50) + "TAILEND";
		// mkState() has agents running, so the "working" border animation paints
		// trail glyphs over the straight rails — including the prompt bar's own
		// side columns. Un-animate them first (as the sibling tests above do);
		// this test is about the bar's FRAMING, not about the animation.
		const f = unmoved(renderFrame(mkState({ input: longInput }), 60, 15));
		assertDims(f, 60, 15);
		const rows = plainLines(f);
		const topIdx = rows.findIndex((r, i) => i > 0 && /^├[─┴]+┤$/.test(r));
		expect(topIdx).toBeGreaterThan(0);
		const inputRows = rows.slice(topIdx + 1, -1);
		expect(inputRows.length).toBeGreaterThanOrEqual(2);
		for (const r of inputRows) {
			expect(r.startsWith("│ ")).toBe(true);
			expect(r.endsWith(" │")).toBe(true);
		}
		expect(inputRows[0]).toContain("> ");
	});

	test("banners take over the framed bottom border with their alert colour", () => {
		const info = renderFrame(
			mkState({
				logs: { a0: [] },
				pending: {},
				banner: { level: "info", text: "model set to gpt-4o", ts: T0 },
			}),
			100,
			24,
		);
		assertDims(info, 100, 24);
		const foot = plainLines(unmoved(info))[plainLines(unmoved(info)).length - 1]!;
		expect(foot.startsWith("╰─")).toBe(true);
		expect(foot.endsWith("─╯")).toBe(true);
		expect(foot).toContain("model set to gpt-4o");
		expect(info).toContain("\x1b[48;5;237m");
	});
});

describe("OpenCode-style model picker dialog", () => {
	const ITEMS = [
		{ provider: "openai", label: "OpenAI", model: "gpt-4o", active: true, source: "live" },
		{ provider: "openai", label: "OpenAI", model: "gpt-4o-mini", source: "live" },
		{ provider: "anthropic", label: "Anthropic", model: "claude-sonnet-4", source: "static" },
		{ provider: "anthropic", label: "Anthropic", model: "claude-opus-4", source: "static" },
	];
	const pickerState = (over: Partial<ClientState> = {}) =>
		mkState({
			logs: { a0: [] },
			pending: {},
			modelInfo: { provider: "openai", model: "gpt-4o" },
			modelPicker: openModelPickerState(ITEMS as any),
			...over,
		});

	test("draws a bordered dialog above the prompt bar with provider/model rows and active marker", () => {
		const f = renderFrame(pickerState(), 100, 30);
		assertDims(f, 100, 30);
		const plain = plainText(f);
		expect(plain).toContain("Select model");
		expect(plain).toContain("search…");
		expect(plain).toContain("openai/gpt-4o");
		expect(plain).toContain("active");
		expect(plain).toContain("↑↓ select · Enter switch · type to search · Esc close");
		expect(plain).toContain("1/4");
		// dialog is above the prompt bar
		const rows = plainLines(f);
		const dialogTop = rows.findIndex((r) => r.includes("Select model"));
		const promptTop = rows.findIndex((r) => /^├[─┴]+┤$/.test(r));
		expect(dialogTop).toBeGreaterThan(1);
		expect(dialogTop).toBeLessThan(promptTop);
		// the selected row carries the highlight background
		expect(f).toContain("\x1b[48;5;236m");
		// the prompt bar remains below with the model badge
		expect(rows[rows.length - 1]).toContain("openai/gpt-4o");
	});

	test("the search query filters rows and an empty result explains itself", () => {
		const filtered = pickerState({
			modelPicker: { items: ITEMS as any, query: "claude opus", selected: 0 },
		});
		const fp = renderFrame(filtered, 100, 30);
		assertDims(fp, 100, 30);
		const pp = plainText(fp);
		expect(pp).toContain("search: claude opus");
		expect(pp).toContain("anthropic/claude-opus-4");
		expect(pp).not.toContain("openai/gpt-4o-mini");
		expect(pp).toContain("1/1");

		const none = pickerState({ modelPicker: { items: ITEMS as any, query: "zzz", selected: 0 } });
		const fn = renderFrame(none, 100, 30);
		assertDims(fn, 100, 30);
		expect(plainText(fn)).toContain('no models match "zzz"');
	});

	test("selection windows inside the dialog and geometry holds at every size", () => {
		const many = Array.from({ length: 14 }, (_, i) => ({
			provider: "openai",
			model: `model-${i}`,
			active: i === 0,
		}));
		for (const [w, h] of [
			[120, 40],
			[80, 24],
			[60, 15],
			[40, 10],
			[24, 16],
		] as const) {
			const st = pickerState({ modelPicker: { items: many, query: "", selected: 10 } });
			const f = renderFrame(st, w, h);
			assertDims(f, w, h);
			expect(plainText(f)).toContain("Select model");
		}
		const win = renderFrame(pickerState({ modelPicker: { items: many, query: "", selected: 10 } }), 100, 30);
		const pw = plainText(win);
		expect(pw).toContain("openai/model-10");
		expect(pw).toContain("11/14");
	});
});

// ---------------------------------------------------------------------------
// Composer paste tokens + softer chrome
// ---------------------------------------------------------------------------

describe("pasted text and image tokens in the prompt bar", () => {
	test("the input shows [Pasted text ~N lines] and [Pasted image] inline as one row", () => {
		const state = mkState({
			logs: { a0: [] },
			pending: {},
			input: "summarize [Pasted text ~12 lines] and [Pasted image]",
			attachments: ["/shots/a.png"],
		});
		const f = renderFrame(state, 100, 20);
		assertDims(f, 100, 20);
		const plain = plainText(f);
		expect(plain).toContain("[Pasted text ~12 lines]");
		expect(plain).toContain("[Pasted image]");
		// images represented inline no longer need the separate 📎 strip
		expect(plain).not.toContain("📎");
		expect(plainLines(f).find((r) => r.includes("[Pasted text ~12 lines]"))).toBeDefined();
	});

	test("leftover queued images still show the fallback strip (unrepresented only)", () => {
		const state = mkState({
			logs: { a0: [] },
			pending: {},
			input: "describe [Pasted image]",
			attachments: ["/shots/a.png", "/shots/b.jpg"],
		});
		const f = renderFrame(state, 100, 20);
		assertDims(f, 100, 20);
		const p = plainText(f);
		expect(p).toContain("describe [Pasted image]");
		expect(p).toContain("📎 1 attached: b.jpg  (Ctrl+U clears)");
		expect(p).not.toContain("a.png");
	});
});

describe("softer chrome (rounded header + palette)", () => {
	test("the header is a rounded soft border row without a filled background bar", () => {
		const f = unmoved(renderFrame(STATE, 120, 40));
		const rawHeader = f.split("\n")[0]!;
		const header = plainLines(f)[0]!;
		expect(header.startsWith(`╭ ${CAT_FACE_ONE_LINE} INCEPTION`)).toBe(true);
		expect(header.endsWith("╮")).toBe(true);
		expect(header).toContain("● connected");
		expect(rawHeader).not.toContain("\x1b[48;5;236m");
		// clean header: the connection state sits on the right of the title only
		expect(header.indexOf("● connected")).toBeGreaterThan(header.indexOf("Build the inception renderer"));
		expect(header).not.toContain("slots ");
		expect(header).not.toContain("queued ");
		expect(header).not.toContain("agents ");
	});

	test("the header top border connects to the prompt bar via side rails and T connectors", () => {
		const f = unmoved(renderFrame(STATE, 120, 40));
		assertDims(f, 120, 40);
		const rows = plainLines(f);
		const geo = frameGeo(120);
		expect(rows[0]!.startsWith("╭")).toBe(true);
		expect(rows[0]!.endsWith("╮")).toBe(true);
		const tRow = rows.findIndex((r) => /^├[─┴]+┤$/.test(r));
		expect(tRow).toBeGreaterThan(1);
		for (const row of rows.slice(1, tRow)) {
			expect(row.startsWith("│")).toBe(true);
			expect(row.endsWith("│")).toBe(true);
			expect(row[geo.divider]).toBe("│");
		}
		// The pane divider joins both horizontal borders: ┬ on the header, ┴ on
		// the prompt-bar top border.
		expect(rows[0]![geo.divider]).toBe("┬");
		expect(rows[tRow]![geo.divider]).toBe("┴");
		expect(rows[rows.length - 1]).toMatch(/^╰─.*─╯$/);
	});

	test("the command palette uses the same bordered dialog rows as the model picker", () => {
		const state = mkState({
			logs: { a0: [] },
			pending: {},
			input: "/",
			palette: {
				items: [
					{ name: "maxagents", usage: "/maxagents [N]", description: "Show or set the global cap", takesArgs: true },
					{ name: "model", usage: "/model [id|auto]", description: "Show or switch model", takesArgs: true },
				],
				selected: 0,
			},
		});
		const f = renderFrame(state, 100, 24);
		assertDims(f, 100, 24);
		const rows = plainLines(f);
		const top = rows.find((r) => r.includes("COMMANDS"))!;
		expect(top).toMatch(/^│ ╭─ ◆ COMMANDS ─+╮ │$/);
		expect(top).not.toContain("\x1b[48;5;236m");
		const sel = rows.find((r) => r.includes("▸ /maxagents [N]"))!;
		expect(sel).toMatch(/^│ │ ▸ \/maxagents \[N\].*│ │$/);
		const bottom = rows.find((r) => r.includes("↑/↓ select"))!;
		expect(bottom.startsWith("│ ╰─")).toBe(true);
		expect(bottom.endsWith("─╯ │")).toBe(true);
		expect(f).toContain("\x1b[48;5;236m"); // selected row highlight stays
	});
});
