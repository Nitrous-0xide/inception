/**
 * ACCEPTANCE GATE — the six user-facing feature requests, asserted end to end.
 *
 * Six agents landed six features in parallel, each with its own unit tests. This
 * file answers the one question no unit test owns: *do the user's original
 * requests actually work, through the real pipeline* — `renderFrame` for the
 * pixels, `parseKeys` / `insertSoftNewline` for the keystrokes?
 *
 * One `describe` block per request, six independent blocks:
 *
 *   1. User and TO blocks are visually distinct (and the difference is the theme).
 *   2. Themes exist, `/theme` is a command, and re-rendering the SAME state under
 *      a different theme repaints (i.e. no stale entry cache).
 *   3. Every overlay menu renders as a real dialog box (palette, /models,
 *      /sessions, /theme pickers) with shared rounded chrome.
 *   4. The border animation runs ONLY while work is in flight.
 *   5. Shift+Enter inserts a newline without submitting; plain Enter still submits.
 *   6. Collapsed details compress agent↔TO chat to one body-less row each.
 *
 * Rules honoured here: no production file is edited, no assertion is softened to
 * make it pass, and each block builds its own fixture (no shared mutable state).
 */

import { describe, expect, test } from "bun:test";
import { isWorkingState, renderFrame, renderInputLines, stateRoles } from "../src/render";
import { charWidth, stripAnsi, strWidth } from "../src/format";
import { renderMenu } from "../src/menu";
import { THEMES, getTheme, isValidThemeId, resolveThemeId, themeIds } from "../src/theme";
import { SLASH_COMMANDS } from "../src/commands";
import {
	KBD_PROTOCOL_DISABLE,
	KBD_PROTOCOL_ENABLE,
	MODIFY_OTHER_KEYS_DISABLE,
	MODIFY_OTHER_KEYS_ENABLE,
	TUI_INIT_SEQUENCE,
	TUI_RESTORE_KEYBOARD_SEQUENCE,
	createClientState,
	inputCaretIndex,
	insertIntoInput,
	insertSoftNewline,
	moveInputCaret,
	parseKeys,
	toggleCollapsed,
} from "../src/tui";
import type {
	AgentSnapshot,
	ClientState,
	LogEntry,
	SessionSnapshot,
} from "../src/types";

// ---------------------------------------------------------------------------
// Shared geometry
// ---------------------------------------------------------------------------

/** Frame size used by every block unless it says otherwise. */
const W = 100;
const H = 30;

/** Border-FX trail glyphs (`src/borderfx.ts` BORDER_FX_GLYPHS). */
const FX_GLYPHS = new Set(["█", "▓", "▒", "░"]);

// ---------------------------------------------------------------------------
// Local fixture helpers (replicated, NOT imported from test/render.test.ts —
// importing that file would register its whole test suite inside this one)
// ---------------------------------------------------------------------------

const T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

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

function mkLog(
	over: Partial<LogEntry> & { id: string; type: LogEntry["type"]; text?: string },
): LogEntry {
	return { ts: T0, text: "", ...over };
}

/** A one-agent, one-transcript client state. `over` replaces whole fields. */
function mkState(over: Partial<ClientState> = {}): ClientState {
	return {
		session: {
			id: "s1",
			title: "Acceptance",
			cwd: "/work/inception",
			createdAt: T0,
			updatedAt: T0,
			rootAgentId: "a0",
		},
		agents: {
			a0: mkAgent({ id: "a0", name: "TO", layer: 0, status: "idle", task: "t", createdAt: 1 }),
		},
		logs: { a0: [mkLog({ id: "l1", ts: T0 + 1_000, type: "user", text: "hello" })] },
		wire: [],
		maxAgents: 20,
		slots: { running: 0, max: 20, queued: 0, totalAgents: 1, sessions: 1 },
		selectedAgentId: "a0",
		input: "",
		links: {},
		pending: {},
		scrollOffset: 0,
		tick: 3,
		banner: null,
		connected: true,
		collapsed: false,
		...over,
	};
}

/** The client-side state `runTui` hands to the key handler (see tui.ts). */
function mkClientState(): ClientState {
	const snapshot: SessionSnapshot = {
		session: {
			id: "s1",
			title: "Acceptance",
			cwd: "/work/inception",
			createdAt: 1,
			updatedAt: 2,
			rootAgentId: "a0",
		},
		agents: [mkAgent({ id: "a0", name: "TO", layer: 0, createdAt: 1 })],
		logs: { a0: [] },
		wire: [],
		maxAgents: 20,
		slots: { running: 0, max: 20, queued: 0, totalAgents: 1, sessions: 1 },
	};
	return createClientState(snapshot);
}

// ---------------------------------------------------------------------------
// Frame helpers
// ---------------------------------------------------------------------------

/** ANSI-aware slice of a rendered row by DISPLAY columns [from, to). */
function sliceCols(line: string, from: number, to: number): string {
	let col = 0;
	let i = 0;
	let out = "";
	while (i < line.length) {
		if (line[i] === "\x1b") {
			const m = /^\x1b\[[0-9;?]*[A-Za-z]/.exec(line.slice(i));
			const seq = m ? m[0] : line[i]!;
			if (col >= from && col < to) out += seq;
			i += seq.length;
			continue;
		}
		const cp = String.fromCodePoint(line.codePointAt(i)!);
		const w = charWidth(cp.codePointAt(0)!) || 1;
		if (col >= from && col < to) out += cp;
		col += w;
		i += cp.length;
	}
	return out;
}

/**
 * Display column of the pane divider (`│`) on a rendered row, or the plain
 * width when the row has none. Column 0 is the frame's own left rail, so the
 * search starts after it.
 */
function dividerCol(rawLine: string): number {
	let col = 0;
	for (const ch of stripAnsi(rawLine)) {
		if (col > 0 && ch === "│") return col;
		col += charWidth(ch.codePointAt(0)!) || 1;
	}
	return col;
}

/**
 * The LEFT (conversation) pane of a rendered row, still ANSI-styled. Restricting
 * to the left pane matters: the right-hand round table can carry the same
 * colours, so a whole-row colour search would pass vacuously.
 */
function leftPane(rawLine: string): string {
	return sliceCols(rawLine, 1, dividerCol(rawLine));
}

/** The raw frame row whose plain text contains `needle`. */
function rawRowOf(frame: string, needle: string): string {
	const row = frame.split("\n").find((r) => stripAnsi(r).includes(needle));
	if (!row) throw new Error(`no frame row containing ${JSON.stringify(needle)}`);
	return row;
}

/** Every 256-colour foreground code present in a styled fragment, in order. */
function fgCodes(fragment: string): number[] {
	const out: number[] = [];
	const re = /\x1b\[38;5;(\d+)m/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(fragment)) !== null) out.push(Number(m[1]));
	return out;
}

/** Number of 256-colour background codes present in a styled fragment. */
function bgCodeCount(fragment: string, code: number): number {
	const re = new RegExp(`\\x1b\\[48;5;${code}m`, "g");
	return (fragment.match(re) ?? []).length;
}

/** Exact-geometry assertions for a full frame. */
function assertFrameDims(frame: string, w: number, h: number): string[] {
	const lines = frame.split("\n");
	expect(lines.length).toBe(h);
	for (const line of lines) expect(strWidth(line)).toBe(w);
	return lines;
}

/**
 * The dialog rows of a frame: from the inner box's top border (`╭─ `) to its
 * bottom border (`╰─`), inclusive, still ANSI-styled. A dialog is an INNER box,
 * so it sits indented inside the frame's own left rail — hence the leading
 * `│ …` in the pattern. Deliberately chrome-agnostic: it does not care what the
 * hint text says, only that a rounded box was drawn.
 */
function dialogRows(frame: string): string[] {
	const plain = stripAnsi(frame).split("\n");
	const raw = frame.split("\n");
	const out: string[] = [];
	for (let i = 0; i < plain.length; i++) {
		if (/^\s*│\s*╭─ /.test(plain[i]!)) {
			for (let j = i; j < plain.length; j++) {
				out.push(raw[j]!);
				if (/^\s*│\s*╰─/.test(plain[j]!)) break;
			}
		}
	}
	return out;
}

// ===========================================================================
// 1. User and TO blocks are visually distinct
// ===========================================================================

describe("acceptance 1: the user's block and TO's block are visually distinct", () => {
	// The marker text is what lets us find the two rows; the COLOUR is what we assert.
	const USER_TEXT = "USERMARK alpha";
	const ASS_TEXT = "ASSMARK beta";

	const state = mkState({
		logs: {
			a0: [
				mkLog({ id: "l1", ts: T0 + 1_000, type: "user", text: USER_TEXT }),
				mkLog({ id: "l2", ts: T0 + 2_000, type: "assistant", text: ASS_TEXT }),
			],
		},
	});
	const frame = renderFrame(state, W, H);

	test("both blocks are on screen, each with its own speaker glyph", () => {
		assertFrameDims(frame, W, H);
		const plain = stripAnsi(frame);
		expect(plain).toContain(USER_TEXT);
		expect(plain).toContain(ASS_TEXT);
		// the user block is marked `❯ YOU:` and TO's `● assistant:`
		expect(stripAnsi(leftPane(rawRowOf(frame, USER_TEXT)))).toContain("❯ YOU:");
		expect(stripAnsi(leftPane(rawRowOf(frame, ASS_TEXT)))).toContain("● assistant:");
	});

	test("the two rows are coloured with DIFFERENT ANSI colour codes", () => {
		const userRow = leftPane(rawRowOf(frame, USER_TEXT));
		const assRow = leftPane(rawRowOf(frame, ASS_TEXT));
		const userCodes = fgCodes(userRow);
		const assCodes = fgCodes(assRow);
		expect(userCodes.length).toBeGreaterThan(0);
		expect(assCodes.length).toBeGreaterThan(0);
		// not merely different sequences — the colour SETS differ
		expect([...new Set(userCodes)].sort()).not.toEqual([...new Set(assCodes)].sort());
	});

	test("the difference comes from the theme's `user` / `assistant` roles (215 vs 110)", () => {
		const roles = stateRoles(state);
		expect(roles.user).toBe(215);
		expect(roles.assistant).toBe(110);
		expect(roles.user).not.toBe(roles.assistant);

		const userRow = leftPane(rawRowOf(frame, USER_TEXT));
		const assRow = leftPane(rawRowOf(frame, ASS_TEXT));

		// the label + speaker glyph of each block is drawn in that role's colour
		expect(fgCodes(userRow)).toContain(roles.user);
		expect(fgCodes(assRow)).toContain(roles.assistant);
		// ... and NOT in the other role's colour
		expect(fgCodes(userRow)).not.toContain(roles.assistant);
		expect(fgCodes(assRow)).not.toContain(roles.user);
		// the message body of each keeps the plain text colour
		expect(fgCodes(userRow)).toContain(roles.textDim);
		expect(fgCodes(assRow)).toContain(roles.text);
	});

	test("the distinction follows the theme: a different theme repaints BOTH roles", () => {
		// If the two colours were hardcoded literals this would still differ, so
		// pin them to the theme's roles: under `sunset` neither 215 nor 110 may
		// survive as the speaker colour, and each row must carry its new role.
		const sunset = mkState({
			theme: "sunset",
			logs: state.logs,
		});
		const sunsetFrame = renderFrame(sunset, W, H);
		const sunsetRoles = stateRoles(sunset);
		expect(sunsetRoles.user).not.toBe(215);
		expect(sunsetRoles.assistant).not.toBe(110);

		const userRow = leftPane(rawRowOf(sunsetFrame, USER_TEXT));
		const assRow = leftPane(rawRowOf(sunsetFrame, ASS_TEXT));
		expect(fgCodes(userRow)).toContain(sunsetRoles.user);
		expect(fgCodes(assRow)).toContain(sunsetRoles.assistant);
		expect(fgCodes(userRow)).not.toContain(215);
		expect(fgCodes(assRow)).not.toContain(110);
		// still distinct from each other under the new theme
		expect(sunsetRoles.user).not.toBe(sunsetRoles.assistant);
	});

	test("rendering is deterministic: the same state renders the same bytes", () => {
		expect(renderFrame(state, W, H)).toBe(frame);
	});
});

// ===========================================================================
// 2. Themes + /theme
// ===========================================================================

describe("acceptance 2: themes exist, /theme is a command, and re-theming repaints", () => {
	test("there are 8 themes, each with a distinct user/assistant pair", () => {
		const ids = themeIds();
		// 8 = the original seven plus `light`, the soft paper-white light theme.
		expect(ids.length).toBe(8);
		expect(THEMES.length).toBe(8);
		for (const id of [
			"midnight",
			"sunset",
			"forest",
			"violet",
			"amber",
			"daylight",
			"light",
			"mono",
		]) {
			expect(ids).toContain(id);
		}
		for (const theme of THEMES) {
			// the whole point of block 1, guaranteed for every theme
			expect(theme.roles.user).not.toBe(theme.roles.assistant);
		}
	});

	test("bad input falls back to midnight and never throws", () => {
		expect(getTheme("nope").id).toBe("midnight");
		expect(getTheme(undefined).id).toBe("midnight");
		expect(getTheme(null).id).toBe("midnight");
		expect(getTheme({} as any).id).toBe("midnight");
		expect(resolveThemeId(42 as any)).toBe("midnight");
		expect(resolveThemeId(undefined)).toBe("midnight");
		expect(resolveThemeId("sunset")).toBe("sunset");
		expect(isValidThemeId("sunset")).toBe(true);
		expect(isValidThemeId("zzz")).toBe(false);
	});

	test("`/theme` is registered as a slash command with a usage string", () => {
		const theme = SLASH_COMMANDS.find((c) => c.name === "theme");
		expect(theme).toBeDefined();
		expect(theme!.usage).toBe("/theme [id]");
		expect(theme!.description.length).toBeGreaterThan(0);
		// it must be reachable from the palette, i.e. discoverable by name
		expect(SLASH_COMMANDS.filter((c) => c.name === "theme").length).toBe(1);
	});

	test("the SAME state object re-renders in the new theme's colours (no stale entry cache)", () => {
		// One state, one set of log entry objects, one ENTRY_LINES_CACHE key.
		// Mutating `state.theme` between renders must repaint — if the entry
		// line cache ignored the theme, the second render would serve the first
		// render's colour codes.
		const state = mkState({
			theme: "midnight",
			logs: {
				a0: [
					mkLog({ id: "l1", ts: T0 + 1_000, type: "user", text: "USERMARK alpha" }),
					mkLog({ id: "l2", ts: T0 + 2_000, type: "assistant", text: "ASSMARK beta" }),
				],
			},
		});

		const before = renderFrame(state, W, H);
		const beforeUser = leftPane(rawRowOf(before, "USERMARK"));
		const beforeAss = leftPane(rawRowOf(before, "ASSMARK"));
		expect(fgCodes(beforeUser)).toContain(215); // midnight `user`
		expect(fgCodes(beforeAss)).toContain(110); // midnight `assistant`

		state.theme = "sunset";
		const after = renderFrame(state, W, H);

		expect(after).not.toBe(before);
		const afterUser = leftPane(rawRowOf(after, "USERMARK"));
		const afterAss = leftPane(rawRowOf(after, "ASSMARK"));
		// the old midnight codes are GONE, the sunset ones are present
		expect(fgCodes(afterUser)).not.toContain(215);
		expect(fgCodes(afterAss)).not.toContain(110);
		expect(fgCodes(afterUser)).toContain(getTheme("sunset").roles.user);
		expect(fgCodes(afterAss)).toContain(getTheme("sunset").roles.assistant);

		// both frames keep exact geometry
		assertFrameDims(before, W, H);
		assertFrameDims(after, W, H);
	});

	test("an unknown theme id renders exactly like midnight (never a broken frame)", () => {
		const logs = {
			a0: [mkLog({ id: "l1", ts: T0 + 1_000, type: "user", text: "USERMARK alpha" })],
		};
		const fallback = renderFrame(mkState({ theme: "no-such-theme", logs }), W, H);
		const midnight = renderFrame(mkState({ theme: "midnight", logs }), W, H);
		expect(fallback).toBe(midnight);
	});
});

// ===========================================================================
// 3. Every overlay menu renders as a dialog
// ===========================================================================

describe("acceptance 3: every overlay menu renders as a real dialog box", () => {
	test("renderMenu draws the shared rounded chrome, width/height exact", () => {
		const lines = renderMenu(
			{
				title: "◆ COMMANDS",
				searchable: false,
				items: [
					{ label: "/theme", hint: "/theme [id]  Change the colour theme" },
					{ label: "/sessions", hint: "/sessions  Resume a session" },
				],
				selected: 0,
			} as any,
			80,
			6,
		);
		expect(lines.length).toBe(6);
		for (const line of lines) expect(strWidth(line)).toBe(80);

		const plain = lines.map((l) => stripAnsi(l));
		// the pinned command-palette title border
		expect(plain[0]).toMatch(/^╭─ ◆ COMMANDS ─+╮$/);
		// rounded bottom border carrying the counter
		expect(plain[5]).toMatch(/^╰─ .* ─+ 1\/2 ─╯$/);
		// vertical rails on every interior row
		for (const row of plain.slice(1, 5)) expect(row).toMatch(/^│ .* │$/);

		// EXACTLY one full-width selection row, backgrounded with bg(236)
		expect(lines.filter((l) => bgCodeCount(l, 236) > 0).length).toBe(1);
		expect(lines[1]).toContain("\x1b[48;5;236m");
		// ... and it is the selected row
		expect(plain[1]).toContain("▸ /theme");
		expect(plain[2]).not.toContain("▸");
	});

	test("renderMenu's searchable variant shows the query and filters the counter", () => {
		const lines = renderMenu(
			{
				title: "Sessions",
				searchable: true,
				query: "s",
				items: [
					{ label: "hello", hint: "s1" },
					{ label: "world", hint: "s2" },
				],
				selected: 0,
			} as any,
			80,
			6,
		);
		expect(lines.length).toBe(6);
		for (const line of lines) expect(strWidth(line)).toBe(80);
		const plain = lines.map((l) => stripAnsi(l));
		expect(plain[0]).toContain("search: s");
		expect(plain[5]).toContain("1/2");
		expect(lines.filter((l) => bgCodeCount(l, 236) > 0).length).toBe(1);
	});

	test("the command palette renders as a dialog inside the frame", () => {
		const frame = renderFrame(
			mkState({
				palette: {
					items: [
						{
							name: "theme",
							usage: "/theme [id]",
							description: "Change the colour theme",
							takesArgs: true,
						},
						{
							name: "sessions",
							usage: "/sessions",
							description: "Resume a session",
							takesArgs: false,
						},
					],
					selected: 0,
				},
			}),
			W,
			H,
		);
		assertFrameDims(frame, W, H);
		const rows = dialogRows(frame);
		expect(rows.length).toBeGreaterThanOrEqual(3);
		const plain = rows.map((r) => stripAnsi(r));
		// rounded corners
		expect(plain[0]).toContain("╭─");
		expect(plain[plain.length - 1]).toContain("╰─");
		expect(plain[plain.length - 1]).toContain("╯");
		// the selected row is backgrounded, and exactly one row is
		expect(rows.filter((r) => bgCodeCount(r, 236) > 0).length).toBe(1);
		// the /theme entry the user types is actually listed
		expect(plain.join("\n")).toContain("/theme");
		expect(plain.join("\n")).toContain("Change the colour theme");
		expect(plain.join("\n")).toContain("1/2");
	});

	test("/models renders its dialog", () => {
		const frame = renderFrame(
			mkState({
				modelPicker: {
					items: [
						{ provider: "openai", model: "gpt-4o" },
						{ provider: "anthropic", model: "claude-sonnet" },
					],
					query: "",
					selected: 0,
				},
			}),
			W,
			H,
		);
		assertFrameDims(frame, W, H);
		const rows = dialogRows(frame);
		expect(rows.length).toBeGreaterThanOrEqual(3);
		const plain = rows.map((r) => stripAnsi(r)).join("\n");
		expect(plain).toContain("Select model");
		expect(plain).toContain("openai/gpt-4o");
		expect(plain).toContain("anthropic/claude-sonnet");
		expect(rows.filter((r) => bgCodeCount(r, 236) > 0).length).toBe(1);
	});

	test("/sessions renders a dialog (it used to be invisible)", () => {
		const frame = renderFrame(
			mkState({
				sessionPicker: {
					items: [
						{ id: "s1", title: "hello" },
						{ id: "s2", title: "world" },
					],
					selected: 1,
				},
			}),
			W,
			H,
		);
		assertFrameDims(frame, W, H);
		const rows = dialogRows(frame);
		expect(rows.length).toBeGreaterThanOrEqual(3);
		const plain = rows.map((r) => stripAnsi(r)).join("\n");
		// the session titles must be ON SCREEN
		expect(plain).toContain("hello");
		expect(plain).toContain("world");
		expect(plain).toContain("╭─");
		expect(plain).toContain("╰─");
		// the SELECTED row (index 1, "world") is the backgrounded one
		expect(rows.filter((r) => bgCodeCount(r, 236) > 0).length).toBe(1);
		const selectedRow = rows.find((r) => bgCodeCount(r, 236) > 0)!;
		expect(stripAnsi(selectedRow)).toContain("world");
	});

	test("/theme renders a dialog listing every theme", () => {
		const items = THEMES.map((t) => ({
			id: t.id,
			name: t.name,
			description: t.description,
			active: t.id === "midnight",
		}));
		const frame = renderFrame(
			mkState({
				themePicker: { items, query: "", selected: 0 },
			}),
			W,
			H,
		);
		assertFrameDims(frame, W, H);
		const rows = dialogRows(frame);
		expect(rows.length).toBeGreaterThanOrEqual(3);
		const plain = rows.map((r) => stripAnsi(r)).join("\n");
		expect(plain).toContain("Select theme");
		expect(plain).toContain(getTheme("midnight").name);
		expect(rows.filter((r) => bgCodeCount(r, 236) > 0).length).toBe(1);
	});

	test("with no overlay open, the frame draws NO dialog box", () => {
		const frame = renderFrame(mkState(), W, H);
		expect(dialogRows(frame).length).toBe(0);
	});
});

// ===========================================================================
// 4. The border animation runs only while work is in flight
// ===========================================================================

describe("acceptance 4: the border animation runs only while work is in flight", () => {
	/**
	 * The FX glyphs on the frame's PERIMETER, as a comparable signature.
	 *
	 * Only perimeter cells count: `█` is also the input caret and appears inside
	 * the frame body on an idle screen, so a whole-frame glyph search would
	 * report a false positive.
	 */
	function perimeterFx(frame: string): string {
		const plain = stripAnsi(frame).split("\n");
		const hits: string[] = [];
		for (let r = 0; r < plain.length; r++) {
			let col = 0;
			for (const ch of plain[r]!) {
				if (FX_GLYPHS.has(ch)) {
					const onPerimeter =
						r === 0 || r === plain.length - 1 || col === 0 || col === W - 1;
					if (onPerimeter) hits.push(`${r}:${col}${ch}`);
				}
				col += charWidth(ch.codePointAt(0)!) || 1;
			}
		}
		return hits.join(" ");
	}

	const working = mkState({
		agents: {
			a0: mkAgent({ id: "a0", name: "TO", layer: 0, status: "running", task: "t", createdAt: 1 }),
		},
	});
	const idle = mkState();

	test("isWorkingState is the gate: running/queued/pending = busy, idle = not", () => {
		expect(isWorkingState(working)).toBe(true);
		expect(isWorkingState(idle)).toBe(false);
		expect(
			isWorkingState(
				mkState({
					agents: {
						a0: mkAgent({ id: "a0", name: "TO", layer: 0, status: "queued", createdAt: 1 }),
					},
				}),
			),
		).toBe(true);
		expect(
			isWorkingState(mkState({ pending: { a0: { content: "streaming…", reasoning: "" } } })),
		).toBe(true);
		expect(isWorkingState(mkState({ pending: { a0: { content: "", reasoning: "" } } }))).toBe(false);
	});

	test("while work is in flight the border carries FX glyphs and they MOVE with the tick", () => {
		const sigs: string[] = [];
		const frames: string[] = [];
		for (let tick = 0; tick < 24; tick++) {
			const frame = renderFrame({ ...working, tick }, W, H);
			assertFrameDims(frame, W, H);
			frames.push(frame);
			sigs.push(perimeterFx(frame));
		}

		// the squares are on the border at least once in a 2.4 s window …
		const lit = sigs.filter((s) => s.length > 0).length;
		expect(lit).toBeGreaterThanOrEqual(1);
		// … and the pattern CHANGES with the tick (it is an animation, not a static
		// decoration). Measured on the retuned tunables (advance 2, trail 8):
		// 24 distinct perimeter signatures over 24 ticks — every tick is lit and
		// every tick differs from its neighbour.
		const distinct = new Set(sigs).size;
		expect(distinct).toBeGreaterThanOrEqual(2);
		// at least one pair of frames differs byte-for-byte
		expect(new Set(frames).size).toBeGreaterThanOrEqual(2);
		// and the glyphs used are the FX ramp, never a plain box-drawing rail
		const anySig = sigs.find((s) => s.length > 0)!;
		expect(anySig).toMatch(/[█▓▒░]/);
	});

	test("the lit cells never leave the perimeter", () => {
		// A trail glyph in the frame body would be a rendering bug: it would
		// overwrite conversation text.
		const frame = renderFrame({ ...working, tick: 0 }, W, H);
		const plain = stripAnsi(frame).split("\n");
		for (let r = 1; r < plain.length - 1; r++) {
			const line = plain[r]!;
			let col = 0;
			for (const ch of line) {
				const w = charWidth(ch.codePointAt(0)!) || 1;
				if (FX_GLYPHS.has(ch) && col > 0 && col < W - 1) {
					// the only legal interior █ is the input caret on the prompt row
					expect(ch).toBe("█");
					expect(line).toMatch(/[>❯]/);
				}
				col += w;
			}
		}
	});

	test("with everything idle the border has NO FX glyphs and does not move", () => {
		const sigs = new Set<string>();
		const plains = new Set<string>();
		for (let tick = 0; tick < 12; tick++) {
			const frame = renderFrame({ ...idle, tick }, W, H);
			assertFrameDims(frame, W, H);
			sigs.add(perimeterFx(frame));
			plains.add(stripAnsi(frame));
		}
		// not a single FX glyph ever touches the border
		expect([...sigs]).toEqual([""]);
		// and the idle frame is pixel-identical across ticks (nothing animates)
		expect(plains.size).toBe(1);
	});

	test("the animation switches on and off with the work state, at the SAME tick", () => {
		// Holding the tick constant isolates the gate: the only difference
		// between the two frames is that one agent is running.
		const busyFrame = renderFrame({ ...working, tick: 0 }, W, H);
		const idleFrame = renderFrame({ ...idle, tick: 0 }, W, H);
		expect(perimeterFx(busyFrame).length).toBeGreaterThan(0);
		expect(perimeterFx(idleFrame)).toBe("");
		expect(busyFrame).not.toBe(idleFrame);
	});
});

// ===========================================================================
// 5. Shift+Enter inserts a newline
// ===========================================================================

describe("acceptance 5: Shift+Enter inserts a newline without submitting", () => {
	test("the key mapper turns every Shift+Enter encoding into `newline`", () => {
		// kitty keyboard protocol (flag 1) and xterm modifyOtherKeys (level 2)
		expect(parseKeys("\x1b[13;2u")).toEqual([{ type: "newline" }]);
		expect(parseKeys("\x1b[13;2:1u")).toEqual([{ type: "newline" }]);
		expect(parseKeys("\x1b[27;2;13~")).toEqual([{ type: "newline" }]);
	});

	test("plain Enter still parses as `enter` — it must keep submitting", () => {
		expect(parseKeys("\r")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\n")).toEqual([{ type: "enter" }]);
		// and Shift+Tab is untouched by the new key
		expect(parseKeys("\x1b[Z")).toEqual([{ type: "tab", shift: true }]);
	});

	test("the new key is NOT confused with a plain enter in a burst", () => {
		expect(parseKeys("a\x1b[13;2ub")).toEqual([
			{ type: "text", text: "a" },
			{ type: "newline" },
			{ type: "text", text: "b" },
		]);
		// a sequence the terminal never emits must NOT be invented into existence
		expect(parseKeys("\x1b[13;2~")).toEqual([]);
	});

	test("insertSoftNewline appends a `\\n` to the prompt buffer and returns true", () => {
		const state = mkClientState();
		expect(insertSoftNewline(state)).toBe(true);
		expect(state.input).toBe("\n");

		const typed = mkClientState();
		insertIntoInput(typed, "line1");
		expect(insertSoftNewline(typed)).toBe(true);
		insertIntoInput(typed, "line2");
		expect(typed.input).toBe("line1\nline2");
	});

	test("the newline lands AT THE CARET, mid-buffer", () => {
		const state = mkClientState();
		insertIntoInput(state, "a");
		insertIntoInput(state, "b");
		moveInputCaret(state, -1); // caret between a and b
		expect(insertSoftNewline(state)).toBe(true);
		expect(state.input).toBe("a\nb");
		// the caret sits just after the inserted newline
		expect(inputCaretIndex(state)).toBe(2);
	});

	test("the prompt buffer's newline becomes a REAL second input row in the frame", () => {
		const state = mkClientState();
		insertIntoInput(state, "line1");
		insertSoftNewline(state);
		insertIntoInput(state, "line2");

		const rows = renderInputLines(state, 60);
		expect(rows.length).toBe(2);
		const plain = rows.map((r) => stripAnsi(r));
		expect(plain[0]).toContain("line1");
		expect(plain[1]).toContain("line2");
		// the continuation row is indented under the prompt marker, and the
		// cursor block rides at the end of the last row
		expect(plain[0]!.trimEnd().startsWith(">")).toBe(true);
		expect(plain[1]).toContain("█");

		// and the full frame carries both rows at exact geometry
		const frame = renderFrame(state, W, H);
		assertFrameDims(frame, W, H);
		expect(stripAnsi(frame)).toContain("line1");
		expect(stripAnsi(frame)).toContain("line2");
	});

	test("a Shift+Enter is a no-op while a picker dialog is open", () => {
		const cases: Array<[string, Partial<ClientState>]> = [
			["modelPicker", { modelPicker: { items: [{ provider: "p", model: "m" }], query: "", selected: 0 } }],
			[
				"themePicker",
				{
					themePicker: {
						items: [{ id: "midnight", name: "Midnight", description: "dark" }],
						query: "",
						selected: 0,
					},
				},
			],
			["sessionPicker", { sessionPicker: { items: [{ id: "s1", title: "Main" }], selected: 0 } }],
		];
		for (const [name, over] of cases) {
			const state = mkClientState();
			insertIntoInput(state, "keep");
			Object.assign(state, over);
			expect({ name, inserted: insertSoftNewline(state) }).toEqual({ name, inserted: false });
			// the buffer is byte-identical: nothing was inserted
			expect(state.input).toBe("keep");
		}

		// closing the dialog re-enables the key
		const reopened = mkClientState();
		reopened.themePicker = {
			items: [{ id: "midnight", name: "Midnight", description: "dark" }],
			query: "",
			selected: 0,
		};
		expect(insertSoftNewline(reopened)).toBe(false);
		reopened.themePicker = null;
		expect(insertSoftNewline(reopened)).toBe(true);
		expect(reopened.input).toBe("\n");
	});

	test("the TUI negotiates the keyboard protocol and undoes it on the way out", () => {
		// Without the enable sequence a legacy terminal can never report
		// Shift+Enter at all, so the key would be unreachable for the user.
		expect(KBD_PROTOCOL_ENABLE).toBe("\x1b[>1u");
		expect(MODIFY_OTHER_KEYS_ENABLE).toBe("\x1b[>4;2m");
		expect(TUI_INIT_SEQUENCE).toBe(KBD_PROTOCOL_ENABLE + MODIFY_OTHER_KEYS_ENABLE);
		expect(TUI_RESTORE_KEYBOARD_SEQUENCE).toBe(
			MODIFY_OTHER_KEYS_DISABLE + KBD_PROTOCOL_DISABLE,
		);
		// the two halves are genuinely different bytes, and every enable has a
		// matching disable
		expect(TUI_INIT_SEQUENCE).not.toBe(TUI_RESTORE_KEYBOARD_SEQUENCE);
		expect(KBD_PROTOCOL_DISABLE).toBe("\x1b[<u");
		expect(MODIFY_OTHER_KEYS_DISABLE).toBe("\x1b[>4;0m");
		for (const seq of [
			KBD_PROTOCOL_ENABLE,
			KBD_PROTOCOL_DISABLE,
			MODIFY_OTHER_KEYS_ENABLE,
			MODIFY_OTHER_KEYS_DISABLE,
		]) {
			expect(seq.startsWith("\x1b[")).toBe(true);
		}
	});
});

// ===========================================================================
// 6. Collapsed details compress agent↔TO chat
// ===========================================================================

describe("acceptance 6: collapsed details compress agent↔TO chat to one row each", () => {
	const BODY_IN = "INBODY-7f3a Layout mapped: 12 source files, tests green.";
	const BODY_OUT = "OUTBODY-91bd Great — hand off to Scribe for the plan.";

	const chatLogs: LogEntry[] = [
		mkLog({
			id: "m1",
			ts: T0 + 1_000,
			type: "message_in",
			from: "Scout",
			to: "TO",
			name: "Scout",
			text: BODY_IN,
		}),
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

	const shutState = mkState({
		collapsed: true,
		logs: { a0: chatLogs },
		wire: [],
	});
	const openState = mkState({
		collapsed: false,
		logs: { a0: chatLogs },
		wire: [],
	});
	const shut = renderFrame(shutState, W, H);
	const open = renderFrame(openState, W, H);

	/** The left pane's plain text with the `▌` speaker bar flattened out. */
	function leftText(frame: string): string {
		return frame
			.split("\n")
			.map((r) => stripAnsi(leftPane(r)))
			.join(" ")
			.replace(/▌/g, " ")
			.replace(/\s+/g, " ");
	}

	test("collapsed: an inbound report becomes `← Scout → TO`, body dropped", () => {
		const text = leftText(shut);
		expect(text).toContain("← Scout → TO");
		expect(text).not.toContain("INBODY-7f3a");
		expect(text).not.toContain("Layout mapped: 12 source files");
		// not the expanded `← name: body` shape
		expect(text).not.toContain("← Scout:");
	});

	test("collapsed: an outbound answer becomes `TO → Scout`, body dropped", () => {
		const text = leftText(shut);
		expect(text).toContain("TO → Scout");
		expect(text).not.toContain("OUTBODY-91bd");
		expect(text).not.toContain("hand off to Scribe for the plan");
		expect(text).not.toContain("→ Scout:");
	});

	test("expanded: the FULL bodies are present in the historic shape", () => {
		const text = leftText(open);
		expect(text).toContain(`← Scout: ${BODY_IN}`);
		expect(text).toContain(`→ Scout: ${BODY_OUT}`);
		// and the collapsed shape is NOT used
		expect(text).not.toContain("← Scout → TO");
		expect(shut).not.toBe(open);
	});

	test("each collapsed message is exactly ONE row; expanded spans more", () => {
		const shutRows = stripAnsi(shut).split("\n");
		expect(shutRows.filter((r) => r.includes("Scout → TO")).length).toBe(1);
		expect(shutRows.filter((r) => r.includes("TO → Scout")).length).toBe(1);
		// the collapsed row keeps its speaker bar, so it still reads as a message
		expect(rawRowOf(shut, "← Scout → TO")).toContain("▌");
		// expanded: the two bodies live on separate rows
		const openRows = stripAnsi(open).split("\n");
		expect(openRows.filter((r) => r.includes("INBODY-7f3a")).length).toBe(1);
		expect(openRows.filter((r) => r.includes("OUTBODY-91bd")).length).toBe(1);
	});

	test("both modes keep exact frame geometry", () => {
		assertFrameDims(shut, W, H);
		assertFrameDims(open, W, H);
		expect(renderFrame(shutState, W, H)).toBe(shut);
		expect(renderFrame(openState, W, H)).toBe(open);
	});

	test("Ctrl+T's toggle flips the flag, and a fresh client state starts expanded", () => {
		const state = mkState();
		expect(state.collapsed).toBe(false);
		expect(toggleCollapsed(state)).toBe(true);
		expect(state.collapsed).toBe(true);
		expect(toggleCollapsed(state)).toBe(false);
		expect(state.collapsed).toBe(false);

		// the state the TUI actually boots with
		expect(mkClientState().collapsed).toBe(false);
	});
});
