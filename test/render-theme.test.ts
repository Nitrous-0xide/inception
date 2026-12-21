/**
 * THEME THREADING — src/render.ts must colour EVERY role-coloured pixel from the
 * ACTIVE theme (`state.theme`), and the default theme must stay byte-identical
 * to the pre-theme renderer.
 *
 * This file is the acceptance test for the plumbing, not for any one colour:
 *   - every theme in the registry x a spread of terminal sizes renders a frame
 *     with EXACT geometry (H lines, each W columns wide, one reset per line);
 *   - an absent / empty / unknown `state.theme` is byte-identical to `midnight`
 *     (the resolver never throws, and an unknown id cannot blank the screen);
 *   - the roles actually reach the pixels: the USER and ASSISTANT speaker bar
 *     and the per-layer agent colour come from `getTheme(id).roles`;
 *   - the per-entry line memo is keyed on the THEME, so a `/theme` switch
 *     re-colours already-cached transcript rows instead of serving stale ANSI;
 *   - a throw inside the renderer restores the published role bag, so one bad
 *     frame cannot leak its palette into the next one.
 *
 * The fixture is local (not imported from render.test.ts): a test file that
 * imports another test file re-registers its tests.
 */

import { describe, expect, test } from "bun:test";
import { renderFrame } from "../src/render";
import { stripAnsi, strWidth } from "../src/format";
import { DEFAULT_THEME_ID, THEMES, getTheme, themeIds } from "../src/theme";
import type { AgentSnapshot, ClientState, LogEntry, WireMessage } from "../src/types";

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const T0 = new Date(2024, 0, 15, 9, 41, 0).getTime();

function agent(over: Partial<AgentSnapshot> & { id: string; name: string; layer: number }): AgentSnapshot {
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

function log(over: Partial<LogEntry> & { id: string; type: LogEntry["type"] }): LogEntry {
	return { ts: T0, text: "", ...over };
}

/** A compact but complete state: every colour path in the frame has content. */
function mkState(over: Partial<ClientState> = {}): ClientState {
	const logs: LogEntry[] = [
		log({ id: "u1", ts: T0 + 1_000, type: "user", text: "Please make the tests green." }),
		log({ id: "a1", ts: T0 + 2_000, type: "assistant", text: "On it — scouting the layout first." }),
		log({
			id: "t1",
			ts: T0 + 3_000,
			type: "tool_call",
			name: "shell",
			args: '{"command": "bun test"}',
		}),
		log({ id: "t2", ts: T0 + 4_000, type: "tool_result", name: "shell", ok: true, text: "12 pass" }),
		log({ id: "i1", ts: T0 + 5_000, type: "info", text: "Scout is running." }),
		log({ id: "e1", ts: T0 + 6_000, type: "error", text: "rate limited (retry 1/4)" }),
	];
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
			preview: "inspect the repository layout",
			sessionIds: ["s1"],
		},
	];
	return {
		session: {
			id: "s1",
			title: "Theme threading acceptance",
			cwd: "/work/inception",
			createdAt: T0,
			updatedAt: T0,
			rootAgentId: "a0",
		},
		agents: {
			a0: agent({
				id: "a0",
				name: "TO",
				layer: 0,
				status: "running",
				task: "Orchestrate the session",
				runs: 2,
				turns: 7,
			}),
			a1: agent({
				id: "a1",
				name: "Scout",
				layer: 1,
				parentId: "a0",
				status: "running",
				task: "Inspect the repository layout",
			}),
			a2: agent({
				id: "a2",
				name: "Scribe",
				layer: 2,
				parentId: "a1",
				status: "idle",
				task: "Draft the plan",
			}),
		},
		logs: { a0: logs, a1: [], a2: [] },
		wire,
		maxAgents: 20,
		slots: { running: 2, max: 20, queued: 0, totalAgents: 3, sessions: 1 },
		selectedAgentId: "a0",
		input: "please run the tests",
		links: {},
		pending: { a0: { reasoning: "", content: "Running the suite now." } },
		scrollOffset: 0,
		tick: 3,
		banner: null,
		connected: true,
		collapsed: false,
		...over,
	};
}

const STATE = mkState();

/** Foreground / background SGR for a palette index. */
const fgOf = (n: number) => `\x1b[38;5;${n}m`;
const bgOf = (n: number) => `\x1b[48;5;${n}m`;

function lines(frame: string): string[] {
	return frame.split("\n");
}

/** Exact geometry: H rows, each exactly W columns, each ending in a reset. */
function assertDims(frame: string, w: number, h: number): void {
	const rows = lines(frame);
	expect(rows.length).toBe(h);
	for (const row of rows) {
		expect(strWidth(row)).toBe(w);
		expect(row.endsWith("\x1b[0m")).toBe(true);
	}
}

/** The raw (ANSI-bearing) row that contains `needle` once stripped. */
function rawRow(frame: string, needle: string): string {
	const hit = lines(frame).find((l) => stripAnsi(l).includes(needle));
	expect(hit).toBeDefined();
	return hit!;
}

/**
 * The SGR sequence that IMMEDIATELY precedes `needle` on `row` — i.e. the
 * colour the renderer actually painted that element with. Used instead of a
 * bare `frame.includes(fgOf(n))` when the same palette index is legitimately
 * shared by two different roles.
 */
function sgrBefore(row: string, needle: string): string {
	const at = row.indexOf(needle);
	expect(at).toBeGreaterThanOrEqual(0);
	const before = row.slice(0, at).match(/\x1b\[[0-9;]*m/g);
	return before && before.length > 0 ? before[before.length - 1]! : "";
}

// ---------------------------------------------------------------------------
// Geometry — no theme may break the frame
// ---------------------------------------------------------------------------

describe("theme threading: geometry", () => {
	const widths = [40, 80, 140] as const;
	const heights = [12, 30, 50] as const;

	test("every theme renders an exact frame at every size", () => {
		for (const id of themeIds()) {
			for (const w of widths) {
				for (const h of heights) {
					const frame = renderFrame(mkState({ theme: id }), w, h);
					assertDims(frame, w, h);
				}
			}
		}
	});

	test("a themed frame is pure and deterministic", () => {
		for (const id of themeIds()) {
			const a = renderFrame(mkState({ theme: id }), 120, 40);
			const b = renderFrame(mkState({ theme: id }), 120, 40);
			expect(a).toBe(b);
		}
	});

	test("the themed frame keeps the same plain text as the default one", () => {
		// A theme changes COLOUR only: the visible characters must not move, or a
		// `/theme` switch would reflow the user's screen.
		const base = stripAnsi(renderFrame(mkState({ theme: DEFAULT_THEME_ID }), 120, 40));
		for (const id of themeIds()) {
			const themed = stripAnsi(renderFrame(mkState({ theme: id }), 120, 40));
			expect(themed).toBe(base);
		}
	});

	test("the registry is what the renderer iterates (7 themes, default first)", () => {
		expect(themeIds().length).toBe(THEMES.length);
		expect(themeIds()[0]).toBe(DEFAULT_THEME_ID);
		expect(themeIds()).toContain("midnight");
		expect(themeIds()).toContain("sunset");
	});
});

// ---------------------------------------------------------------------------
// Resolution — unknown ids degrade to the default, never to a blank screen
// ---------------------------------------------------------------------------

describe("theme threading: resolution", () => {
	test("an absent, empty or unknown theme id is byte-identical to midnight", () => {
		const midnight = renderFrame(mkState({ theme: "midnight" }), 120, 40);
		expect(renderFrame(mkState(), 120, 40)).toBe(midnight);
		expect(renderFrame(mkState({ theme: "" }), 120, 40)).toBe(midnight);
		expect(renderFrame(mkState({ theme: "no-such-theme" }), 120, 40)).toBe(midnight);
		expect(renderFrame(mkState({ theme: "MIDNIGHT" }), 120, 40)).toBe(midnight);
		expect(renderFrame(mkState({ theme: undefined }), 120, 40)).toBe(midnight);
	});

	test("the default id is midnight and it is the first theme", () => {
		expect(DEFAULT_THEME_ID).toBe("midnight");
		expect(getTheme(undefined).id).toBe("midnight");
		expect(getTheme("nope").id).toBe("midnight");
	});
});

// ---------------------------------------------------------------------------
// Roles reach the pixels
// ---------------------------------------------------------------------------

describe("theme threading: roles reach the pixels", () => {
	test("the USER speaker bar is painted with the theme's `user` role", () => {
		for (const id of themeIds()) {
			const roles = getTheme(id).roles;
			const frame = renderFrame(mkState({ theme: id }), 120, 40);
			const row = rawRow(frame, "❯ YOU:");
			expect(row).toContain(fgOf(roles.user));
		}
	});

	test("the ASSISTANT speaker bar is painted with the theme's `assistant` role", () => {
		for (const id of themeIds()) {
			const roles = getTheme(id).roles;
			const frame = renderFrame(mkState({ theme: id }), 120, 40);
			const row = rawRow(frame, "assistant:");
			expect(row).toContain(fgOf(roles.assistant));
		}
	});

	test("user and assistant are different colours in every theme", () => {
		for (const id of themeIds()) {
			const roles = getTheme(id).roles;
			expect(roles.user).not.toBe(roles.assistant);
		}
	});

	test("the selected agent's title is painted with its LAYER colour, per theme", () => {
		for (const id of themeIds()) {
			const roles = getTheme(id).roles;
			const frame = renderFrame(mkState({ theme: id }), 120, 40);
			// Row 1 is the conversation-pane title: `▸ TO [L0]`.
			const title = lines(frame)[1]!;
			expect(stripAnsi(title)).toContain("▸ TO [L0]");
			expect(title).toContain(fgOf(roles.layer[0]!));
		}
	});

	test("the layer ramp really is per-theme (the ramp is not a fixed literal)", () => {
		const ramps = new Set(themeIds().map((id) => getTheme(id).roles.layer.join(",")));
		expect(ramps.size).toBeGreaterThan(1);
	});

	test("the theme's `rule` role paints the frame borders", () => {
		for (const id of themeIds()) {
			const roles = getTheme(id).roles;
			const frame = renderFrame(mkState({ theme: id }), 120, 40);
			// The horizontal rule row is drawn in `rule`.
			expect(frame).toContain(fgOf(roles.rule));
		}
	});

	test("two themes with different roles produce different bytes", () => {
		const a = renderFrame(mkState({ theme: "midnight" }), 120, 40);
		const b = renderFrame(mkState({ theme: "sunset" }), 120, 40);
		expect(a).not.toBe(b);
		// ...but the same visible characters (colour-only difference).
		expect(stripAnsi(a)).toBe(stripAnsi(b));
	});

	test("the error band background is derived from the theme's error role", () => {
		// midnight error 167 -> the legacy band 95; daylight 124 -> 52.
		const midnight = renderFrame(
			mkState({ theme: "midnight", banner: { level: "error", text: "boom", ts: T0 } }),
			120,
			40,
		);
		expect(midnight).toContain(bgOf(95));
		const daylight = renderFrame(
			mkState({ theme: "daylight", banner: { level: "error", text: "boom", ts: T0 } }),
			120,
			40,
		);
		expect(daylight).not.toContain(bgOf(95));
		assertDims(daylight, 120, 40);
	});

	test("the info banner background tracks the theme's selectionBg", () => {
		const midnight = renderFrame(
			mkState({ theme: "midnight", banner: { level: "info", text: "hello", ts: T0 } }),
			120,
			40,
		);
		expect(midnight).toContain(bgOf(237)); // selectionBg 236 + 1
		const forest = renderFrame(
			mkState({ theme: "forest", banner: { level: "info", text: "hello", ts: T0 } }),
			120,
			40,
		);
		expect(forest).not.toContain(bgOf(237)); // selectionBg 22 -> greyStep +1 = 23
		assertDims(forest, 120, 40);
	});

	test("midnight keeps the legacy band backgrounds (byte-identity of the default)", () => {
		const err = renderFrame(
			mkState({ banner: { level: "error", text: "boom", ts: T0 } }),
			120,
			40,
		);
		expect(err).toContain(bgOf(95));
		const info = renderFrame(
			mkState({ banner: { level: "info", text: "hello", ts: T0 } }),
			120,
			40,
		);
		expect(info).toContain(bgOf(237));
		const disc = renderFrame(mkState({ connected: false }), 120, 40);
		expect(disc).toContain(bgOf(95));
	});
});

// ---------------------------------------------------------------------------
// The per-entry line memo must key on the theme
// ---------------------------------------------------------------------------

describe("theme threading: memo invalidation", () => {
	test("switching midnight -> sunset re-colours an ALREADY-CACHED transcript", () => {
		// One state object, one log-entry array: the second render hits the same
		// entry objects (WeakMap buckets) and must NOT serve the first theme's
		// ANSI. Without the theme key the frame would still be midnight-coloured.
		const state = mkState({ theme: "midnight" });
		const first = renderFrame(state, 120, 40);
		// The colour is asserted on the SPEAKER BAR of each transcript row, not
		// with a bare `frame.includes(fgOf(n))`: sunset's `accentSoft` is 215,
		// which is midnight's `user`, so the connector rails legitimately keep
		// 215 alive in the sunset frame and a whole-frame "must not contain"
		// would be wrong. What the memo must prove is that the CACHED rows are
		// repainted with the new theme's own user / assistant roles.
		const midnight = getTheme("midnight").roles;
		const sunset = getTheme("sunset").roles;
		expect(midnight.user).not.toBe(sunset.user);
		expect(midnight.assistant).not.toBe(sunset.assistant);
		expect(sgrBefore(rawRow(first, "YOU: "), "YOU: ")).toBe(fgOf(midnight.user));
		expect(sgrBefore(rawRow(first, "assistant: "), "assistant: ")).toBe(fgOf(midnight.assistant));

		state.theme = "sunset";
		const second = renderFrame(state, 120, 40);
		expect(sgrBefore(rawRow(second, "YOU: "), "YOU: ")).toBe(fgOf(sunset.user));
		expect(sgrBefore(rawRow(second, "assistant: "), "assistant: ")).toBe(fgOf(sunset.assistant));
		// ... and the midnight role indices are genuinely gone from those rows
		expect(rawRow(second, "YOU: ")).not.toContain(fgOf(midnight.user));
		expect(rawRow(second, "assistant: ")).not.toContain(fgOf(midnight.assistant));
		expect(second).not.toBe(first);
	});

	test("switching back to midnight restores the midnight bytes exactly", () => {
		const state = mkState({ theme: "sunset" });
		renderFrame(state, 120, 40); // warm the memo in sunset
		state.theme = "midnight";
		const back = renderFrame(state, 120, 40);
		expect(back).toBe(renderFrame(mkState({ theme: "midnight" }), 120, 40));
	});

	test("every theme round-trips through the same state object", () => {
		const state = mkState();
		for (const id of themeIds()) {
			state.theme = id;
			const frame = renderFrame(state, 120, 40);
			assertDims(frame, 120, 40);
			expect(frame).toContain(fgOf(getTheme(id).roles.user));
		}
		// and the default theme's frame is still the pristine one afterwards
		delete state.theme;
		expect(renderFrame(state, 120, 40)).toBe(renderFrame(mkState(), 120, 40));
	});
});

// ---------------------------------------------------------------------------
// Failure isolation — a throw must not leak the palette
// ---------------------------------------------------------------------------

describe("theme threading: the published role bag is restored", () => {
	test("a throw inside renderFrame does not leak the theme into the next frame", () => {
		// A state whose `logs` getter throws: the frame dies part-way through,
		// AFTER the sunset role bag has been published.
		const boom = mkState({ theme: "sunset" });
		Object.defineProperty(boom, "logs", {
			enumerable: true,
			get() {
				throw new Error("boom");
			},
		});
		expect(() => renderFrame(boom, 120, 40)).toThrow();

		// The next frame must be a clean midnight frame — not sunset-tinted.
		const after = renderFrame(mkState({ theme: "midnight" }), 120, 40);
		expect(after).toBe(renderFrame(mkState({ theme: "midnight" }), 120, 40));
		expect(after).toContain(fgOf(getTheme("midnight").roles.user));
		expect(after).not.toContain(fgOf(getTheme("sunset").roles.user));
	});

	test("the default-theme frame is unchanged by an intervening themed frame", () => {
		const before = renderFrame(mkState(), 120, 40);
		renderFrame(mkState({ theme: "mono" }), 120, 40);
		renderFrame(mkState({ theme: "daylight" }), 120, 40);
		const after = renderFrame(mkState(), 120, 40);
		expect(after).toBe(before);
	});
});

// ---------------------------------------------------------------------------
// Default theme byte-identity
// ---------------------------------------------------------------------------

describe("theme threading: the default theme is the legacy look", () => {
	test("no theme field and theme:midnight render the identical frame", () => {
		for (const [w, h] of [
			[40, 12],
			[80, 24],
			[120, 40],
			[140, 50],
		] as const) {
			expect(renderFrame(mkState(), w, h)).toBe(renderFrame(mkState({ theme: "midnight" }), w, h));
		}
	});

	test("midnight pins the legacy literals (the default frame is unchanged)", () => {
		const roles = getTheme("midnight").roles;
		// Documented in src/theme.ts as mirroring the pre-theme src/render.ts
		// literals one-for-one (user is the ONE deliberate deviation: 215).
		expect(roles.brand).toBe(110);
		expect(roles.accent).toBe(110);
		expect(roles.accentSoft).toBe(109);
		expect(roles.text).toBe(252);
		expect(roles.textDim).toBe(255);
		expect(roles.muted).toBe(244);
		expect(roles.faint).toBe(240);
		expect(roles.rule).toBe(238);
		expect(roles.assistant).toBe(110);
		expect(roles.messageIn).toBe(109);
		expect(roles.messageOut).toBe(103);
		expect(roles.ok).toBe(108);
		expect(roles.warn).toBe(180);
		expect(roles.error).toBe(167);
		expect(roles.selectionBg).toBe(236);
		expect(roles.selectionFg).toBe(231);
		expect([...roles.layer]).toEqual([255, 111, 110, 109, 103, 60]);
	});

	test("the midnight frame carries the legacy speaker + border colours", () => {
		const frame = renderFrame(mkState({ theme: "midnight" }), 120, 40);
		expect(frame).toContain(fgOf(215)); // user (the deliberate deviation)
		expect(frame).toContain(fgOf(110)); // assistant / brand
		expect(frame).toContain(fgOf(238)); // rules / borders
	});
});

// ---------------------------------------------------------------------------
// Banner / DISCONNECTED band legibility
// ---------------------------------------------------------------------------

/**
 * A 256-colour index -> RGB, mirroring the decoder in src/render.ts (6x6x6 cube
 * plus the 232-255 grey ramp). Local to this file: the acceptance test asserts
 * on the FRAME BYTES, so it must decode the palette independently of the
 * renderer it is testing.
 */
const CUBE_STEPS = [0, 95, 135, 175, 215, 255];

function paletteRgbOf(index: number): [number, number, number] {
	const c = Math.max(0, Math.min(255, Math.floor(index)));
	if (c >= 232) {
		const v = 8 + 10 * (c - 232);
		return [v, v, v];
	}
	if (c >= 16) {
		const k = c - 16;
		return [CUBE_STEPS[Math.floor(k / 36)]!, CUBE_STEPS[Math.floor((k % 36) / 6)]!, CUBE_STEPS[k % 6]!];
	}
	return [0, 0, 0];
}

/** WCAG relative luminance of a palette index (0 = black, 1 = white). */
function luminanceOf(index: number): number {
	const [r, g, b] = paletteRgbOf(index);
	const lin = (v: number): number => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

/** WCAG contrast ratio between two palette indices. */
function contrastOf(a: number, b: number): number {
	const la = luminanceOf(a);
	const lb = luminanceOf(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * The ink/band pair actually painted behind `needle` in a rendered frame: the
 * last foreground and background SGR codes before the text. Reads the BYTES,
 * so it cannot be fooled by a helper that computes the right number and then
 * does not use it.
 */
function inkOn(frame: string, needle: string): { ink: number; band: number } {
	const row = rawRow(frame, needle);
	const at = row.indexOf(needle);
	expect(at).toBeGreaterThan(0);
	const head = row.slice(0, at);
	const fg = [...head.matchAll(/\x1b\[38;5;(\d+)m/g)].pop();
	const bg = [...head.matchAll(/\x1b\[48;5;(\d+)m/g)].pop();
	expect(fg).toBeDefined();
	expect(bg).toBeDefined();
	return { ink: Number(fg![1]), band: Number(bg![1]) };
}

/** The WCAG floor for bold / large text: what every banner band must clear. */
const BAND_FLOOR = 3.0;

describe("theme threading: banner bands stay legible in every theme", () => {
	const W = 120;
	const H = 40;

	const banner = (theme: string, level: "error" | "info", text: string): string =>
		renderFrame(mkState({ theme, banner: { level, text, ts: T0 } }), W, H);
	const disconnected = (theme: string): string =>
		renderFrame(mkState({ theme, connected: false }), W, H);

	test("the ERROR banner ink clears 3.0:1 against its band in all 7 themes", () => {
		const seen: string[] = [];
		for (const id of themeIds()) {
			const { ink, band } = inkOn(banner(id, "error", "boom"), "boom");
			const cr = contrastOf(ink, band);
			seen.push(`${id}: ink ${ink} on ${band} = ${cr.toFixed(2)}`);
			expect(cr).toBeGreaterThanOrEqual(BAND_FLOOR);
		}
		// The guard must have actually measured something: 7 themes, 7 rows.
		expect(seen.length).toBe(THEMES.length);
	});

	test("the INFO banner ink clears 3.0:1 against its band in all 7 themes", () => {
		for (const id of themeIds()) {
			const { ink, band } = inkOn(banner(id, "info", "hello"), "hello");
			expect(contrastOf(ink, band)).toBeGreaterThanOrEqual(BAND_FLOOR);
		}
	});

	test("the DISCONNECTED band clears 3.0:1 for both the label and the tail", () => {
		for (const id of themeIds()) {
			const frame = disconnected(id);
			const label = inkOn(frame, "DISCONNECTED");
			expect(contrastOf(label.ink, label.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
			const tail = inkOn(frame, "daemon unreachable");
			expect(contrastOf(tail.ink, tail.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
		}
	});

	test("the DISCONNECTED tail clears 3.0:1 on the NON-boxed path too (H <= 3)", () => {
		// renderFooter is called with boxed=false at H <= 3 (`boxedPrompt` is
		// H >= 4 && W >= 12), so the tiny-height path is live code. The tail there
		// is `text` over the error band — the exact pair readableOn() exists for.
		// A fix applied only to the boxed branch left daylight at 1.07 here.
		for (const id of themeIds()) {
			const frame = renderFrame(mkState({ theme: id, connected: false }), 120, 3);
			const tail = inkOn(frame, "daemon unreachable");
			expect(contrastOf(tail.ink, tail.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
			// the label must be legible on the tiny path as well
			const label = inkOn(frame, "DISCONNECTED");
			expect(contrastOf(label.ink, label.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
		}
	});

	test("the tail keeps the theme's `text` role wherever it is legible", () => {
		// The fallback must fire for EXACTLY the light themes and mono (a light
		// theme's body text is near-black, invisible on the dark error band). For
		// the other five the tail is the `text` role, so midnight's tail stays 252
		// rather than being repainted to the derived band ink (231).
		const fallback: string[] = [];
		for (const id of themeIds()) {
			const roles = getTheme(id).roles;
			const frame = disconnected(id);
			const tail = inkOn(frame, "daemon unreachable");
			if (tail.ink !== roles.text) fallback.push(id);
			// anti-vacuity: when it keeps `text`, `text` really was legible
			if (tail.ink === roles.text) {
				expect(contrastOf(roles.text, tail.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
			}
		}
		expect(fallback.sort()).toEqual(["daylight", "light", "mono"]);
		// and the raw role really was below the floor in exactly those three
		for (const id of ["daylight", "light", "mono"]) {
			const roles = getTheme(id).roles;
			const band = inkOn(disconnected(id), "daemon unreachable").band;
			expect(contrastOf(roles.text, band)).toBeLessThan(BAND_FLOOR);
		}
	});

	test("the alert border's closing corner `─╯` is legible on the band it sits on", () => {
		// alertBorder() draws `─╯` at column W over the DERIVED band. It used to
		// re-derive its own ink from the raw selectionFg role, which is the same
		// bug class as the banner ink: daylight's corner was 233 on band 52.
		for (const id of themeIds()) {
			for (const level of ["error", "info"] as const) {
				const frame = banner(id, level, "boom");
				// the `─` fill is interleaved with the border FX glyphs, so the
				// corner is matched by its own `╯` rather than the `─╯` pair.
				const corner = inkOn(frame, "╯");
				expect(contrastOf(corner.ink, corner.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
				// the corner's ink matches the banner text's ink: one band, one ink
				expect(corner.ink).toBe(inkOn(frame, "boom").ink);
			}
			const disc = inkOn(disconnected(id), "╯");
			expect(contrastOf(disc.ink, disc.band)).toBeGreaterThanOrEqual(BAND_FLOOR);
		}
	});

	test("the DISCONNECTED band shares the ERROR band background (one band, one colour)", () => {
		for (const id of themeIds()) {
			const err = inkOn(banner(id, "error", "boom"), "boom");
			const disc = inkOn(disconnected(id), "DISCONNECTED");
			expect(disc.band).toBe(err.band);
		}
	});

	test("daylight is the regression: its band ink is NOT the near-black selectionFg", () => {
		// daylight is a LIGHT theme: selectionFg 233 on the dark error band 52 is
		// 1.33:1. The derivation must pick the other candidate (selectionBg 153).
		const roles = getTheme("daylight").roles;
		const err = inkOn(banner("daylight", "error", "boom"), "boom");
		expect(err.band).not.toBe(237);
		expect(err.ink).not.toBe(roles.selectionFg);
		expect(contrastOf(err.ink, err.band)).toBeGreaterThanOrEqual(7);

		// ... while its INFO band is LIGHT, so there the ink IS selectionFg. One
		// theme, two different inks: the derivation picks per band, not per theme.
		const info = inkOn(banner("daylight", "info", "hello"), "hello");
		expect(info.ink).toBe(roles.selectionFg);
		expect(contrastOf(info.ink, info.band)).toBeGreaterThanOrEqual(7);
	});

	test("midnight keeps selectionFg as its band ink (the default theme is unchanged)", () => {
		const roles = getTheme("midnight").roles;
		expect(inkOn(banner("midnight", "error", "boom"), "boom").ink).toBe(roles.selectionFg);
		expect(inkOn(banner("midnight", "info", "hello"), "hello").ink).toBe(roles.selectionFg);
		expect(inkOn(disconnected("midnight"), "DISCONNECTED").ink).toBe(roles.selectionFg);
		// The DISCONNECTED tail keeps the `text` role in midnight (252, 3.55:1).
		expect(inkOn(disconnected("midnight"), "daemon unreachable").ink).toBe(roles.text);
	});

	test("midnight band backgrounds are the legacy literals", () => {
		expect(inkOn(banner("midnight", "error", "boom"), "boom").band).toBe(95);
		expect(inkOn(banner("midnight", "info", "hello"), "hello").band).toBe(237);
		expect(inkOn(disconnected("midnight"), "DISCONNECTED").band).toBe(95);
	});
});
