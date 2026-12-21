/**
 * END-TO-END ACCEPTANCE SUITE for the INCEPTION TUI feature set.
 *
 * One file, one fixture, one rendered frame: every feature delivered this
 * session is proven to survive contact with the others. Nothing here reaches
 * for a real clock, the network, or the user's real config: the frame is a
 * pure function of a frozen `ClientState`, and the single persistence path
 * (`/theme <id>` -> `saveConfig`) is pointed at a throwaway `INCEPTION_HOME`.
 *
 * Feature coverage (one test group each):
 *   1. theme registry        — a distinct theme id changes the escape sequence
 *   2. border FX             — the "working" state animates the frame border
 *   3. collapsed chat        — agent<->TO traffic compresses to a header row
 *   4. family tree           — `◆ AGENT MAP` renders a top-down boxed chart
 *                               (one box per agent, one band per depth)
 *   5. menu dialog           — `renderMenu` produces a real bordered dialog
 *   6. `/theme` slash command— registered in SLASH_COMMANDS and handled
 *   7. markdown pipe tables  — a GFM table renders as a real box table
 *   8. tool-call folding     — a lone call folds into ONE summary row
 *   9. Shift+Enter           — inserts a newline, never submits
 *
 * NOTE: `src/mapgfx.ts` was deleted on purpose. The AGENT MAP is a boxed
 * genealogy chart (`src/mapview.ts`, `renderFamilyTree()`); this suite must
 * never import the deleted module and never asserts the old `══●══`
 * wire-connector look.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderFrame } from "../src/render";
import { stripAnsi, strWidth } from "../src/format";
import { BORDER_FX_GLYPHS } from "../src/borderfx";
import { renderMenu } from "../src/menu";
import { SLASH_COMMANDS } from "../src/commands";
import { DEFAULT_THEME_ID, getTheme, themeIds } from "../src/theme";
import { createClientState, dispatchSlashCommand, insertSoftNewline, parseKeys } from "../src/tui";
import type { AgentSnapshot, ClientState, LogEntry } from "../src/types";

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

/** Frozen wall clock: every timestamp in the fixture derives from this. */
const T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

/** The one frame geometry every assertion below renders at. */
const W = 120;
const H = 40;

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

/** A GFM pipe table, embedded in an assistant message. */
const TABLE_MD = [
	"| Name | Role |",
	"| --- | --- |",
	"| Alice | admin |",
	"| Bob | dev |",
].join("\n");

/** The body of an agent -> TO message: must vanish in collapsed mode. */
const CHAT_BODY = "INBODY-9c41 Layout mapped: twelve source files, tests green.";

/**
 * ONE transcript exercising every conversation-pane feature at once:
 * collapsed chat (m1), a markdown table (m2), and a lone tool call plus its
 * result (m3/m4) that folds into a single summary row.
 */
function acceptanceLogs(): LogEntry[] {
	return [
		mkLog({
			id: "m1",
			ts: T0 + 1_000,
			type: "message_in",
			from: "Scout",
			to: "TO",
			name: "Scout",
			text: CHAT_BODY,
		}),
		mkLog({ id: "m2", ts: T0 + 2_000, type: "assistant", text: TABLE_MD }),
		mkLog({
			id: "m3",
			ts: T0 + 3_000,
			type: "tool_call",
			name: "read",
			args: '{"path":"src/render.ts"}',
			text: 'read({"path":"src/render.ts"})',
		}),
		mkLog({
			id: "m4",
			ts: T0 + 4_000,
			type: "tool_result",
			name: "read",
			ok: true,
			text: "read output ok",
		}),
	];
}

/**
 * The acceptance state. `a1`/`a2` are RUNNING/QUEUED so the frame counts as
 * "working" (the border FX gate) and the AGENT MAP has a tree to draw; the
 * transcript carries the chat + table + tool-call features.
 */
function acceptanceState(over: Partial<ClientState> = {}): ClientState {
	const agents: Record<string, AgentSnapshot> = {
		a0: mkAgent({
			id: "a0",
			name: "TO",
			layer: 0,
			status: "running",
			task: "Orchestrate the session",
			createdAt: 1,
		}),
		a1: mkAgent({
			id: "a1",
			name: "Scout",
			layer: 1,
			parentId: "a0",
			status: "running",
			task: "Scout the repository layout",
			createdAt: 2,
		}),
		a2: mkAgent({
			id: "a2",
			name: "Scribe",
			layer: 2,
			parentId: "a1",
			status: "queued",
			task: "Draft the implementation plan",
			createdAt: 3,
		}),
		// A SECOND L1 sibling, so the L1 BAND holds TWO boxes side by side on one
		// content row — the boxed genealogy chart's defining layout property.
		a3: mkAgent({
			id: "a3",
			name: "Fixer",
			layer: 1,
			parentId: "a0",
			status: "running",
			task: "Patch the failing renderer",
			createdAt: 4,
		}),
	};
	return {
		session: {
			id: "s1",
			title: "acceptance",
			cwd: "/work/inception",
			createdAt: T0,
			updatedAt: T0,
			rootAgentId: "a0",
		},
		agents,
		logs: { a0: acceptanceLogs() },
		wire: [],
		maxAgents: 20,
		slots: { running: 3, max: 20, queued: 1, totalAgents: 4, sessions: 1 },
		selectedAgentId: "a0",
		input: "",
		links: {},
		pending: {},
		scrollOffset: 0,
		tick: 3,
		banner: null,
		connected: true,
		collapsed: true,
		...over,
	};
}

// ---------------------------------------------------------------------------
// Frame helpers
// ---------------------------------------------------------------------------

/** Plain text of every frame row (ANSI stripped). */
function plainLines(frame: string): string[] {
	return stripAnsi(frame).split("\n");
}

/** The whole frame as one plain-text blob, for "is this anywhere" checks. */
function plainText(frame: string): string {
	return plainLines(frame).join("\n");
}

/**
 * The SGR sequence that immediately precedes `needle` on `row` — i.e. the
 * colour the renderer actually painted that element with.
 */
function sgrBefore(row: string, needle: string): string {
	const at = row.indexOf(needle);
	if (at < 0) throw new Error(`row does not contain ${JSON.stringify(needle)}`);
	const before = row.slice(0, at).match(/\x1b\[[0-9;]*m/g);
	return before && before.length > 0 ? before[before.length - 1]! : "";
}

/** Foreground SGR for a 256-colour palette index. */
const sgrFg = (n: number) => `\x1b[38;5;${n}m`;

/** Border-FX glyphs sitting on the OUTER PERIMETER of the frame. */
function perimeterFxGlyphs(frame: string): string[] {
	const rows = plainLines(frame);
	const out: string[] = [];
	for (let r = 0; r < rows.length; r++) {
		const chars = [...(rows[r] ?? "")];
		for (let c = 0; c < chars.length; c++) {
			const onPerimeter = r === 0 || r === rows.length - 1 || c === 0 || c === chars.length - 1;
			if (onPerimeter && BORDER_FX_GLYPHS.includes(chars[c]!)) out.push(chars[c]!);
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// 0. The headline test: every feature visible in ONE frame
// ---------------------------------------------------------------------------

describe("acceptance: the whole feature set in a single rendered frame", () => {
	const frame = renderFrame(acceptanceState(), W, H);
	const plain = plainLines(frame);
	const text = plainText(frame);

	test("the frame is exactly H rows of W display columns, reset-terminated", () => {
		expect(plain.length).toBe(H);
		for (const row of frame.split("\n")) {
			expect(strWidth(row)).toBe(W);
			expect(row.endsWith("\x1b[0m")).toBe(true);
		}
	});

	test("all eight rendered features appear together in that one frame", () => {
		// 2. border FX: the working state lights perimeter cells
		expect(perimeterFxGlyphs(frame).length).toBeGreaterThan(0);
		// 4. family tree pane title + boxed genealogy chart: one BOX per agent,
		// one BAND per depth — the two L1 children share a single content row
		expect(text).toContain("◆ AGENT MAP");
		expect(plain.some((l) => /┌─+┐/.test(l))).toBe(true);
		expect(plain.some((l) => l.includes("│ [L1] Scout") && l.includes("│ [L1] Fixer"))).toBe(true);
		// 3. collapsed chat header, body dropped
		expect(text).toContain("← Scout → TO");
		expect(text).not.toContain("INBODY-9c41");
		// 7. markdown pipe table drawn as a real box table
		expect(plain.some((l) => l.includes("│ Alice │ admin │"))).toBe(true);
		// 8. lone tool call folded into ONE counted summary row
		expect(plain.some((l) => l.includes("[✓] 1 tool call · read ×1"))).toBe(true);
	});

	test("rendering the same state twice is byte-identical (deterministic)", () => {
		expect(renderFrame(acceptanceState(), W, H)).toBe(frame);
		// and a second call on the SAME state object (memo hit) also matches
		const state = acceptanceState();
		expect(renderFrame(state, W, H)).toBe(renderFrame(state, W, H));
	});
});

// ---------------------------------------------------------------------------
// 1. Theme registry
// ---------------------------------------------------------------------------

describe("1. theme registry: a distinct theme id repaints the same element", () => {
	const ids = themeIds();

	test("the registry ships 8 themes with midnight as the default", () => {
		// 8 = midnight, sunset, forest, violet, amber, daylight, light, mono.
		// (`light` is the soft paper-white light theme, added alongside the
		// high-contrast `daylight` one; the count pin is extended, not relaxed.)
		expect(ids.length).toBe(8);
		expect(ids[0]).toBe(DEFAULT_THEME_ID);
		expect(DEFAULT_THEME_ID).toBe("midnight");
		// every id resolves to a distinct role bag
		const rules = new Set(ids.map((id) => getTheme(id).roles.rule));
		expect(rules.size).toBeGreaterThan(1);
	});

	test("the header brand mark uses the active theme's `brand` role, not a literal", () => {
		for (const id of ["midnight", "sunset", "daylight"]) {
			const header = renderFrame(acceptanceState({ theme: id }), W, H).split("\n")[0]!;
			// "INCEPTION" is painted with the theme's brand colour
			expect(sgrBefore(header, "INCEPTION")).toBe(sgrFg(getTheme(id).roles.brand));
		}
	});

	test("switching theme changes the escape sequence for the SAME element", () => {
		const midnight = renderFrame(acceptanceState({ theme: "midnight" }), W, H);
		const sunset = renderFrame(acceptanceState({ theme: "sunset" }), W, H);
		// same plain text ...
		expect(plainText(midnight)).toBe(plainText(sunset));
		// ... but a different colour on the brand mark
		const a = sgrBefore(midnight.split("\n")[0]!, "INCEPTION");
		const b = sgrBefore(sunset.split("\n")[0]!, "INCEPTION");
		expect(a).not.toBe(b);
		expect(a).toBe(sgrFg(getTheme("midnight").roles.brand));
		expect(b).toBe(sgrFg(getTheme("sunset").roles.brand));
		// the frames genuinely differ as bytes
		expect(midnight).not.toBe(sunset);
	});
});

// ---------------------------------------------------------------------------
// 2. Border FX
// ---------------------------------------------------------------------------

describe("2. border FX: the working state animates the frame border", () => {
	/** The same state, but nothing in flight: the border-FX gate is closed. */
	const idleState = (over: Partial<ClientState> = {}) =>
		acceptanceState({
			agents: {
				a0: mkAgent({ id: "a0", name: "TO", layer: 0, status: "idle", task: "Idle", createdAt: 1 }),
				a1: mkAgent({
					id: "a1",
					name: "Scout",
					layer: 1,
					parentId: "a0",
					status: "idle",
					task: "Done",
					createdAt: 2,
				}),
			},
			slots: { running: 0, max: 20, queued: 0, totalAgents: 2, sessions: 1 },
			pending: {},
			...over,
		});

	test("an idle frame has a plain border: no FX glyphs on the perimeter", () => {
		expect(perimeterFxGlyphs(renderFrame(idleState({ tick: 0 }), W, H))).toEqual([]);
		expect(perimeterFxGlyphs(renderFrame(idleState({ tick: 5 }), W, H))).toEqual([]);
	});

	test("a working frame lights perimeter cells, and the trail MOVES between ticks", () => {
		const t0 = renderFrame(acceptanceState({ tick: 0 }), W, H);
		const t3 = renderFrame(acceptanceState({ tick: 3 }), W, H);
		const lit0 = perimeterFxGlyphs(t0);
		const lit3 = perimeterFxGlyphs(t3);
		// both ticks are lit ...
		expect(lit0.length).toBeGreaterThan(0);
		expect(lit3.length).toBeGreaterThan(0);
		// ... and the animation actually advanced: different glyphs / different bytes
		expect(lit0).not.toEqual(lit3);
		expect(t0).not.toBe(t3);
		// the glyphs come from the border-FX vocabulary, and only from it
		for (const g of [...lit0, ...lit3]) expect(BORDER_FX_GLYPHS).toContain(g);
	});
});

// ---------------------------------------------------------------------------
// 3. Collapsed chat
// ---------------------------------------------------------------------------

describe("3. collapsed details: an agent <-> TO conversation is compressed", () => {
	const shut = renderFrame(acceptanceState({ collapsed: true }), W, H);
	const open = renderFrame(acceptanceState({ collapsed: false }), W, H);

	test("collapsed mode keeps the `agent → TO` header row and drops the body", () => {
		expect(plainText(shut)).toContain("← Scout → TO");
		expect(plainText(shut)).not.toContain("INBODY-9c41");
		// the collapsed header is NOT the expanded `← name: body` shape
		expect(plainText(shut)).not.toContain("← Scout:");
	});

	test("expanded mode is unchanged: the full body survives", () => {
		expect(plainText(open)).toContain("INBODY-9c41");
		expect(plainText(open)).not.toContain("← Scout → TO");
	});

	test("collapsing genuinely shrinks the message to ONE row", () => {
		// exactly one row carries the collapsed header
		expect(plainLines(shut).filter((r) => r.includes("Scout → TO")).length).toBe(1);
		// the two modes are different frames
		expect(shut).not.toBe(open);
	});
});

// ---------------------------------------------------------------------------
// 4. Family tree
// ---------------------------------------------------------------------------

describe("4. family tree: the pane is `◆ AGENT MAP` drawn as a plain-CLI tree", () => {
	const frame = renderFrame(acceptanceState(), W, H);
	const plain = plainLines(frame);

	test("the pane title is exactly `◆ AGENT MAP` with the live agent/link counts", () => {
		const titleRow = plain.find((l) => l.includes("AGENT MAP"));
		expect(titleRow).toBeDefined();
		expect(titleRow!).toContain("◆ AGENT MAP");
		expect(titleRow!).toContain("4 agents · 0 links");
	});

	test("the map is a top-down tree: TO first, children indented under `├─` / `└─`", () => {
		// (Test NAME kept as-is for continuity; the indentation grammar is gone —
		// depth is now expressed by the band ROW plus the connector rows between
		// bands, so the assertions below are the box-chart equivalent.)
		const text = plainText(frame);
		// every agent sits in its own BOX; the box content row is the only row
		// that carries the layer chip
		expect(text).toContain("[L0] TO");
		expect(plain.some((l) => l.includes("│ [L0] TO"))).toBe(true);
		// the two L1 children share ONE band, side by side, each in its own box
		expect(plain.some((l) => l.includes("│ [L1] Scout") && l.includes("│ [L1] Fixer"))).toBe(true);
		// the grandchild gets its own band one level down
		expect(plain.some((l) => l.includes("│ [L2] Scribe"))).toBe(true);
		// the bands are ordered by depth: root row above the L1 row, above L2
		const rootRow = plain.findIndex((l) => l.includes("[L0] TO"));
		const childRow = plain.findIndex((l) => l.includes("[L1] Scout"));
		const grandRow = plain.findIndex((l) => l.includes("[L2] Scribe"));
		expect(rootRow).toBeGreaterThanOrEqual(0);
		expect(childRow).toBeGreaterThan(rootRow);
		expect(grandRow).toBeGreaterThan(childRow);
		// each box is 3 rows (top frame / content / bottom frame) ...
		expect(plain.some((l) => /┌─+┐/.test(l))).toBe(true);
		expect(plain.some((l) => /└─+┘/.test(l))).toBe(true);
		// ... and the BANDS are wired together by connector rows: a `┬` dropping
		// out of a parent box's bottom edge, a `┴` entering a child box's top edge,
		// and a bare `│` rail between the two
		expect(plain.some((l) => /└─+┬─+┘/.test(l))).toBe(true);
		expect(plain.some((l) => /┌─+┴─+┐/.test(l))).toBe(true);
		// ... and the vertical rail between the L1 band and the L2 band: a row
		// inside the map pane whose only ink is the `│` connector (the pane's own
		// two side rails are stripped, so the connector is the single `│` left)
		const paneCol = plain[plain.findIndex((l) => l.includes("AGENT MAP"))]!.indexOf("│");
		const mapBodyRows = plain
			.slice(plain.findIndex((l) => l.includes("AGENT MAP")) + 1, plain.findIndex((l) => /^├[─┴]+┤$/.test(l)))
			.map((l) => l.slice(paneCol + 1).replace(/│\s*$/, "").trimEnd());
		expect(mapBodyRows.some((r) => /^\s*│\s*$/.test(r))).toBe(true);
	});

	test("the deleted wire-connector look is gone: no `══●══` anywhere", () => {
		// src/mapgfx.ts was deleted on purpose; the map must not resurrect it
		expect(plainText(frame)).not.toContain("══●══");
		expect(plainText(frame)).not.toContain("mapgfx");
	});
});

// ---------------------------------------------------------------------------
// 5. Menu / dialog
// ---------------------------------------------------------------------------

describe("5. menu dialog: an overlay menu renders as a real bordered dialog", () => {
	const spec = {
		title: "Select theme",
		items: [
			{ id: "midnight", label: "midnight", hint: "dark blue terminal" },
			{ id: "sunset", label: "sunset", hint: "warm orange", active: true },
		],
		selected: 1,
	};
	const lines = renderMenu(spec, 40, 6);
	const plain = lines.map((l) => stripAnsi(l));

	test("renderMenu returns exactly `rows` lines of exactly `width` columns", () => {
		expect(lines.length).toBe(6);
		for (const line of lines) expect(strWidth(line)).toBe(40);
	});

	test("the dialog is a real box: `╭`/`╰` corners, side rails, title, hint footer", () => {
		expect(plain[0]!.startsWith("╭")).toBe(true);
		expect(plain[0]!).toContain("Select theme");
		expect(plain[5]!.startsWith("╰")).toBe(true);
		expect(plain[5]!).toContain("2/2");
		// every body row is rail-delimited
		for (let i = 1; i < 5; i++) {
			expect(plain[i]!.startsWith("│")).toBe(true);
			expect(plain[i]!.endsWith("│")).toBe(true);
		}
	});

	test("the selected item is marked and the active item is flagged", () => {
		const selectedRow = plain.find((l) => l.includes("sunset"))!;
		expect(selectedRow).toContain("▸");
		expect(selectedRow).toContain("warm orange");
		// the unselected row has no caret
		const otherRow = plain.find((l) => l.includes("midnight"))!;
		expect(otherRow).not.toContain("▸");
		// the dialog is drawn in the active theme's accent, not a bare literal
		expect(lines[0]).toContain(sgrFg(getTheme(DEFAULT_THEME_ID).roles.accent));
	});
});

// ---------------------------------------------------------------------------
// 6. /theme slash command
// ---------------------------------------------------------------------------

describe("6. `/theme` slash command: registered and handled end to end", () => {
	let home = "";
	const prevHome = process.env.INCEPTION_HOME;

	beforeAll(() => {
		home = mkdtempSync(join(tmpdir(), "inception-acceptance-"));
		process.env.INCEPTION_HOME = home;
	});

	afterAll(() => {
		if (prevHome === undefined) delete process.env.INCEPTION_HOME;
		else process.env.INCEPTION_HOME = prevHome;
		rmSync(home, { recursive: true, force: true });
	});

	/** A client that answers nothing: every `/theme` path is local. */
	function makeClient() {
		return {
			connected: true,
			async call<T = unknown>(): Promise<T> {
				return {} as T;
			},
		};
	}

	function makeState(): ClientState {
		return createClientState({
			session: {
				id: "s1",
				title: "acceptance",
				cwd: "/work/inception",
				createdAt: T0,
				updatedAt: T0,
				rootAgentId: "a0",
			},
			agents: [mkAgent({ id: "a0", name: "TO", layer: 0 })],
			logs: { a0: [] },
			wire: [],
			maxAgents: 20,
			slots: { running: 0, max: 20, queued: 0, totalAgents: 1, sessions: 1 },
		});
	}

	test("`/theme` is registered in SLASH_COMMANDS with a usage line", () => {
		const entry = SLASH_COMMANDS.find((c) => c.name === "theme");
		expect(entry).toBeDefined();
		expect(entry!.usage).toBe("/theme [id]");
		expect(entry!.takesArgs).toBe(true);
		expect(entry!.description.length).toBeGreaterThan(0);
	});

	test("`/theme <id>` applies the theme to the live state and banners it", async () => {
		const state = makeState();
		const handled = await dispatchSlashCommand(
			{
				state,
				client: makeClient(),
				sessionId: "s1",
				requestExit: () => {},
				now: () => 5000,
			},
			"/theme sunset",
		);
		expect(handled).toBe(true);
		expect(state.theme).toBe("sunset");
		expect(state.banner?.text).toBe("theme: sunset");
		// and the applied theme really changes what the next frame draws
		const frame = renderFrame({ ...acceptanceState(), theme: state.theme }, W, H);
		expect(sgrBefore(frame.split("\n")[0]!, "INCEPTION")).toBe(
			sgrFg(getTheme("sunset").roles.brand),
		);
	});

	test("`/theme` with no argument opens the picker dialog over the registry", async () => {
		const state = makeState();
		expect(state.themePicker).toBeFalsy();
		await dispatchSlashCommand(
			{
				state,
				client: makeClient(),
				sessionId: "s1",
				requestExit: () => {},
				now: () => 5000,
			},
			"/theme",
		);
		expect(state.themePicker).toBeTruthy();
		expect(state.themePicker!.items.length).toBe(themeIds().length);
		// an unknown id leaves the live theme alone
		const before = state.theme;
		await dispatchSlashCommand(
			{
				state,
				client: makeClient(),
				sessionId: "s1",
				requestExit: () => {},
				now: () => 5000,
			},
			"/theme not-a-theme",
		);
		expect(state.theme).toBe(before);
		expect(state.banner?.level).toBe("error");
	});
});

// ---------------------------------------------------------------------------
// 7. Markdown pipe tables
// ---------------------------------------------------------------------------

describe("7. markdown pipe tables: a GFM table renders as a real table", () => {
	const frame = renderFrame(acceptanceState({ collapsed: false }), W, H);
	const plain = plainLines(frame);

	test("the table is drawn with box-drawing chrome, not raw pipes", () => {
		// a top border with column junctions, and a bottom border
		expect(plain.some((l) => l.includes("╭───") && l.includes("┬"))).toBe(true);
		expect(plain.some((l) => l.includes("╰───") && l.includes("┴"))).toBe(true);
		// the header separator row uses `├`/`┼`/`┤`
		expect(plain.some((l) => l.includes("├───") && l.includes("┼"))).toBe(true);
		// the raw markdown pipes never reach the screen
		expect(plainText(frame)).not.toContain("| Name | Role |");
		expect(plainText(frame)).not.toContain("| --- | --- |");
	});

	test("header and body cells are padded to a common column width", () => {
		const headerRow = plain.find((l) => l.includes("│ Name") && l.includes("Role"));
		const bodyRow = plain.find((l) => l.includes("│ Alice") && l.includes("admin"));
		const lastRow = plain.find((l) => l.includes("│ Bob") && l.includes("dev"));
		expect(headerRow).toBeDefined();
		expect(bodyRow).toBeDefined();
		expect(lastRow).toBeDefined();
		// `Name` is padded out to the width of `Alice`, `Role` to `admin`
		expect(headerRow!).toContain("│ Name  │ Role  │");
		expect(bodyRow!).toContain("│ Alice │ admin │");
		expect(lastRow!).toContain("│ Bob   │ dev   │");
	});

	test("the rendered table is deterministic and survives a re-render", () => {
		expect(renderFrame(acceptanceState({ collapsed: false }), W, H)).toBe(frame);
	});
});

// ---------------------------------------------------------------------------
// 8. Tool-call folding
// ---------------------------------------------------------------------------

describe("8. tool-call folding: a lone call + result folds into ONE summary row", () => {
	const shut = renderFrame(acceptanceState({ collapsed: true }), W, H);
	const open = renderFrame(acceptanceState({ collapsed: false }), W, H);

	test("collapsed mode shows `[✓] 1 tool call · read ×1` on exactly one row", () => {
		const rows = plainLines(shut).filter((r) => r.includes("[✓] 1 tool call · read ×1"));
		expect(rows.length).toBe(1);
		// nothing else in the frame claims to be a tool-call summary
		expect(plainLines(shut).filter((r) => r.includes("⚙ ") && !r.includes("1 tool call")).length).toBe(0);
	});

	test("the per-entry call and result rows are folded away entirely", () => {
		const text = plainText(shut);
		// neither the `↳` result row nor the args payload survives the fold
		expect(text).not.toContain("↳");
		expect(text).not.toContain('{"path":"src/render.ts"}');
		expect(text).not.toContain("read output ok");
		// a successful run reports no failure count
		expect(text).not.toContain("1 failed");
	});

	test("expanded mode is untouched: the call renders per-entry, never summarised", () => {
		const text = plainText(open);
		expect(text).not.toContain("tool call");
		expect(text).toContain("⚙ read");
		expect(text).toContain("↳");
	});
});

// ---------------------------------------------------------------------------
// 9. Shift+Enter
// ---------------------------------------------------------------------------

describe("9. Shift+Enter: inserts a newline, never submits", () => {
	test("both keyboard protocols decode Shift+Enter to the `newline` key variant", () => {
		// kitty keyboard protocol: CSI 13 ; 2 u
		expect(parseKeys("\x1b[13;2u")).toEqual([{ type: "newline" }]);
		// xterm modifyOtherKeys=2: CSI 27 ; 2 ; 13 ~
		expect(parseKeys("\x1b[27;2;13~")).toEqual([{ type: "newline" }]);
		// a plain Enter is STILL the submit key — the two never collide
		expect(parseKeys("\r")).toEqual([{ type: "enter" }]);
	});

	test("insertSoftNewline appends a `\\n` at the caret instead of sending", () => {
		const state = acceptanceState({ input: "line one", collapsed: false });
		const changed = insertSoftNewline(state);
		expect(changed).toBe(true);
		expect(state.input).toBe("line one\n");
		// the composer still holds the prompt: nothing was submitted
		expect(state.input.startsWith("line one")).toBe(true);
	});

	test("a soft newline renders as a second composer row, not a sent message", () => {
		const frame = renderFrame(
			acceptanceState({ input: "first line\nsecond line", collapsed: false }),
			W,
			H,
		);
		const plain = plainLines(frame);
		expect(plain.some((l) => l.includes("first line"))).toBe(true);
		expect(plain.some((l) => l.includes("second line"))).toBe(true);
		// the prompt was never dispatched: the transcript is unchanged
		expect(plainText(frame)).toContain("INBODY-9c41");
		expect(plain.length).toBe(H);
	});
});
