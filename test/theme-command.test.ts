/**
 * /theme — end-to-end wiring of the slash command, the picker dialog state and
 * the config persistence.
 *
 * Three surfaces are pinned here:
 *   1. `/theme` (no args) opens the picker over the whole registry, with the
 *      live theme pre-highlighted, and resets the composer exactly like the
 *      other dialogs (/models, /sessions).
 *   2. `/theme <id>` applies the theme to the live state, PERSISTS it through
 *      saveConfig (spread-merged, so every other config key survives), and
 *      banners `theme: <id>`. An unknown id changes nothing but the banner.
 *   3. The picker helpers are pure and are what the key loop delegates to:
 *      filtering, wrapping selection, query editing, and the highlighted row.
 *
 * Persistence is exercised against a throwaway INCEPTION_HOME so the real
 * ~/.inception/config.json is never touched.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SLASH_COMMANDS } from "../src/commands";
import { loadConfig, saveConfig } from "../src/config";
import { DEFAULT_THEME_ID, THEMES, themeIds } from "../src/theme";
import {
	applyThemeChoice,
	appendThemePickerQuery,
	backspaceThemePickerQuery,
	clampThemePickerSelection,
	createClientState,
	dispatchSlashCommand,
	moveThemePicker,
	openThemePickerState,
	seedThemeFromConfig,
	selectedThemeItem,
	setThemePickerQuery,
	visibleThemeItems,
	type CommandClient,
	type DispatchContext,
} from "../src/tui";
import type { AgentSnapshot, ClientState, SessionSnapshot } from "../src/types";

// ---------------------------------------------------------------------------
// Fixtures (same shapes as test/tui.test.ts, kept local so the suites are
// independent — this file must not break if that one is refactored)
// ---------------------------------------------------------------------------

function makeAgent(id: string, name: string, layer: number, parentId: string | null): AgentSnapshot {
	return {
		id,
		sessionId: "s1",
		name,
		layer,
		parentId,
		cwd: "/tmp",
		task: `task for ${name}`,
		context: null,
		status: "idle",
		createdAt: layer,
		updatedAt: layer,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		inboxCount: 0,
	};
}

function makeSnapshot(): SessionSnapshot {
	return {
		session: {
			id: "s1",
			title: "Main Session",
			cwd: "/tmp",
			createdAt: 1,
			updatedAt: 2,
			rootAgentId: "a-to",
		},
		agents: [makeAgent("a-to", "TO", 0, null), makeAgent("a-alice", "Alice", 1, "a-to")],
		logs: { "a-to": [{ id: "L1", ts: 10, type: "user", text: "hello" }] },
		wire: [],
		maxAgents: 20,
		slots: { running: 1, max: 20, queued: 0, totalAgents: 2, sessions: 1 },
	};
}

/** A client that records calls and answers nothing (all /theme paths are local). */
class FakeClient implements CommandClient {
	calls: Array<{ method: string; params: any }> = [];
	connected = true;

	async call<T = any>(method: string, params?: any): Promise<T> {
		this.calls.push({ method, params });
		return {} as T;
	}

	onEvent(): () => void {
		return () => {};
	}
}

function makeCtx(overrides: Partial<DispatchContext> = {}) {
	const state = createClientState(makeSnapshot());
	const client = new FakeClient();
	const ctx: DispatchContext = {
		state,
		client,
		sessionId: "s1",
		requestExit: () => {},
		now: () => 5000,
		...overrides,
	};
	return { state, client, ctx };
}

// ---------------------------------------------------------------------------
// Temp INCEPTION_HOME: every persistence assertion reads a real config.json
// written by saveConfig, under a directory this suite owns.
// ---------------------------------------------------------------------------

let home = "";
const prevHome = process.env.INCEPTION_HOME;

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "inception-theme-cmd-"));
	process.env.INCEPTION_HOME = home;
});

afterEach(() => {
	// Reset the config between tests: no test may inherit another's theme.
	const file = join(home, "config.json");
	rmSync(file, { force: true });
});

afterAll(() => {
	if (prevHome === undefined) delete process.env.INCEPTION_HOME;
	else process.env.INCEPTION_HOME = prevHome;
	rmSync(home, { recursive: true, force: true });
});

function readConfigFile(): any {
	const file = join(home, "config.json");
	expect(existsSync(file)).toBe(true);
	return JSON.parse(readFileSync(file, "utf8"));
}

// ---------------------------------------------------------------------------
// 1. command registration + help
// ---------------------------------------------------------------------------

describe("/theme registration", () => {
	test("is in SLASH_COMMANDS with takesArgs and a usage line", () => {
		const entry = SLASH_COMMANDS.find((c) => c.name === "theme");
		expect(entry).toBeDefined();
		expect(entry!.takesArgs).toBe(true);
		expect(entry!.usage).toBe("/theme [id]");
		expect(entry!.description.length).toBeGreaterThan(0);
	});

	test("is advertised in HELP_TEXT", async () => {
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/help");
		expect(state.banner?.text ?? "").toContain("/theme");
		// the pre-existing pinned chains must survive the insertion
		expect(state.banner?.text ?? "").toContain("/help /quit /paste");
		expect(state.banner?.text ?? "").toContain("/help /quit /paste /compact");
	});
});

// ---------------------------------------------------------------------------
// 2. /theme <id> — apply + persist + banner
// ---------------------------------------------------------------------------

describe("/theme <id>", () => {
	test("applies the theme, persists it and banners the id", async () => {
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/theme sunset");

		expect(state.theme).toBe("sunset");
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("theme: sunset");
		// persisted, not just in-memory
		expect(readConfigFile().theme).toBe("sunset");
		expect(loadConfig().theme).toBe("sunset");
		// no dialog is opened by the argument form
		expect(state.themePicker ?? null).toBeNull();
	});

	test("is case- and whitespace-insensitive and normalises the stored id", async () => {
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/theme   SUNSET  ");
		expect(state.theme).toBe("sunset");
		expect(readConfigFile().theme).toBe("sunset");

		await dispatchSlashCommand(ctx, "/theme ViOlEt");
		expect(state.theme).toBe("violet");
		expect(readConfigFile().theme).toBe("violet");
	});

	test("every registered theme id is accepted by the argument form", async () => {
		for (const id of themeIds()) {
			const { ctx, state } = makeCtx();
			await dispatchSlashCommand(ctx, `/theme ${id}`);
			expect(state.theme).toBe(id);
			expect(readConfigFile().theme).toBe(id);
			expect(state.banner?.text).toBe(`theme: ${id}`);
			rmSync(join(home, "config.json"), { force: true });
		}
	});

	test("an unknown id changes nothing but the banner", async () => {
		const { ctx, state } = makeCtx();
		state.theme = "forest";

		await dispatchSlashCommand(ctx, "/theme nosuchtheme");

		// the live theme is untouched
		expect(state.theme).toBe("forest");
		// nothing was written
		expect(existsSync(join(home, "config.json"))).toBe(false);
		// the banner explains the failure AND lists the valid ids
		expect(state.banner?.level).toBe("error");
		const text = state.banner?.text ?? "";
		expect(text).toContain('unknown theme "nosuchtheme"');
		for (const id of themeIds()) expect(text).toContain(id);
	});

	test("no dialog is opened and the composer is left alone by the argument form", async () => {
		const { ctx, state } = makeCtx();
		state.input = "/theme sunset";
		await dispatchSlashCommand(ctx, "/theme sunset");
		expect(state.themePicker ?? null).toBeNull();
		// the composer is owned by the caller for the argument form
		expect(state.input).toBe("/theme sunset");
	});

	test("persisting a theme preserves every other config key (spread-merge)", async () => {
		// Seed a config with unrelated keys, including one the TUI must not clobber.
		saveConfig({ maxAgents: 7, theme: "midnight", apiKey: "sk-keep-me" } as any);
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/theme amber");

		const raw = readConfigFile();
		expect(raw.theme).toBe("amber");
		expect(raw.maxAgents).toBe(7);
		expect(raw.apiKey).toBe("sk-keep-me");
	});

	test("re-selecting the current theme is a harmless no-op that still banners", async () => {
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/theme midnight");
		expect(state.theme).toBe("midnight");
		expect(state.banner?.text).toBe("theme: midnight");
		expect(readConfigFile().theme).toBe(DEFAULT_THEME_ID);
	});

	test("goes through submitInput without sending a prompt to TO", async () => {
		const { ctx, client, state } = makeCtx();
		// submitInput is the real keyboard Enter path.
		const { submitInput } = await import("../src/tui");
		await submitInput(ctx, "/theme forest");
		expect(state.theme).toBe("forest");
		expect(client.calls.some((c) => c.method === "session.prompt")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 3. /theme (no args) — opens the picker
// ---------------------------------------------------------------------------

describe("/theme (no args)", () => {
	test("opens a picker over every theme, in registry order", async () => {
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/theme");

		const picker = state.themePicker;
		expect(picker).toBeTruthy();
		expect(picker!.items.map((t) => t.id)).toEqual(themeIds());
		expect(picker!.items).toHaveLength(THEMES.length);
		expect(picker!.query).toBe("");
		// every row carries the display fields the dialog renders
		for (const item of picker!.items) {
			expect(typeof item.name).toBe("string");
			expect(item.name.length).toBeGreaterThan(0);
			expect(typeof item.description).toBe("string");
		}
	});

	test("pre-highlights the currently active theme", async () => {
		const { ctx, state } = makeCtx();
		state.theme = "forest";
		await dispatchSlashCommand(ctx, "/theme");

		const picker = state.themePicker!;
		const activeIdx = themeIds().indexOf("forest");
		expect(picker.selected).toBe(activeIdx);
		expect(picker.items[activeIdx]!.active).toBe(true);
		// exactly one row is active
		expect(picker.items.filter((t) => t.active === true)).toHaveLength(1);
	});

	test("with no theme set, the default is the active row", async () => {
		const { ctx, state } = makeCtx();
		delete state.theme;
		await dispatchSlashCommand(ctx, "/theme");

		const picker = state.themePicker!;
		const defaultIdx = themeIds().indexOf(DEFAULT_THEME_ID);
		expect(picker.selected).toBe(defaultIdx);
		expect(picker.items[defaultIdx]!.id).toBe(DEFAULT_THEME_ID);
		expect(picker.items[defaultIdx]!.active).toBe(true);
	});

	test("an unknown live theme falls back to the default active row", async () => {
		const { ctx, state } = makeCtx();
		state.theme = "garbage-from-an-old-config";
		await dispatchSlashCommand(ctx, "/theme");
		const picker = state.themePicker!;
		expect(picker.selected).toBe(themeIds().indexOf(DEFAULT_THEME_ID));
		expect(picker.items.filter((t) => t.active === true)).toHaveLength(1);
	});

	test("resets the composer and clears any stale banner (dialog owns the keyboard)", async () => {
		const { ctx, state } = makeCtx();
		state.input = "/theme";
		state.inputCursor = 3;
		state.palette = { items: [], selected: 0 };
		state.pastedTexts = [{ token: "x", text: "y", lines: 1 }];
		state.banner = { level: "error", text: "old banner", ts: 1 };

		await dispatchSlashCommand(ctx, "/theme");

		expect(state.input).toBe("");
		expect(state.inputCursor).toBeUndefined();
		expect(state.palette).toBeNull();
		expect(state.pastedTexts).toEqual([]);
		expect(state.banner).toBeNull();
		expect(state.themePicker).toBeTruthy();
	});

	test("does not touch the live theme or the config until a theme is chosen", async () => {
		const { ctx, state } = makeCtx();
		state.theme = "violet";
		await dispatchSlashCommand(ctx, "/theme");
		expect(state.theme).toBe("violet");
		expect(existsSync(join(home, "config.json"))).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 4. picker helpers (the pure core the key loop drives)
// ---------------------------------------------------------------------------

describe("theme picker helpers", () => {
	test("openThemePickerState with no argument starts on the default", () => {
		const picker = openThemePickerState();
		expect(picker.items.map((t) => t.id)).toEqual(themeIds());
		expect(picker.query).toBe("");
		expect(picker.selected).toBe(themeIds().indexOf(DEFAULT_THEME_ID));
	});

	test("openThemePickerState normalises a known id (case/space)", () => {
		const picker = openThemePickerState("  AMBER ");
		expect(picker.selected).toBe(themeIds().indexOf("amber"));
		expect(picker.items[picker.selected]!.active).toBe(true);
	});

	test("openThemePickerState rows are fresh objects, not the frozen registry", () => {
		const picker = openThemePickerState("midnight");
		const row = picker.items[0]!;
		expect(row).not.toBe(THEMES[0] as unknown);
		// mutating a row must not touch the registry
		row.name = "MUTATED";
		expect(THEMES[0]!.name).not.toBe("MUTATED");
	});

	test("visibleThemeItems returns every row for an empty query", () => {
		const picker = openThemePickerState();
		expect(visibleThemeItems(picker).map((t) => t.id)).toEqual(themeIds());
		expect(visibleThemeItems(null)).toEqual([]);
		expect(visibleThemeItems(undefined)).toEqual([]);
	});

	test("visibleThemeItems matches id, name and description case-insensitively", () => {
		const picker = openThemePickerState();
		// by id fragment
		expect(visibleThemeItems({ ...picker, query: "viol" }).map((t) => t.id)).toEqual(["violet"]);
		// by name fragment, different case
		expect(visibleThemeItems({ ...picker, query: "DAYLIGHT" }).map((t) => t.id)).toEqual(["daylight"]);
		// by description fragment
		const grey = visibleThemeItems({ ...picker, query: "greyscale" });
		expect(grey.map((t) => t.id)).toEqual(["mono"]);
		// ALL whitespace-separated terms must match (AND, not OR): "slate" and
		// "classic" both come from midnight's description, not its id/name.
		expect(visibleThemeItems({ ...picker, query: "classic slate" }).map((t) => t.id)).toEqual([
			"midnight",
		]);
		// One term matching and one not -> no row. This is the assertion that
		// pins AND-of-terms: "classic" hits midnight, "dark" hits nothing (no
		// theme mentions it in its id, name or description).
		expect(visibleThemeItems({ ...picker, query: "classic dark" })).toEqual([]);
		// Terms spanning the id AND the description: "amber" is the id/name,
		// "glow" exists only in its description ("Amber CRT glow on black").
		expect(visibleThemeItems({ ...picker, query: "amber glow" }).map((t) => t.id)).toEqual(["amber"]);
	});

	test("visibleThemeItems returns an empty list when nothing matches", () => {
		const picker = openThemePickerState();
		expect(visibleThemeItems({ ...picker, query: "zzzzz" })).toEqual([]);
	});

	test("moveThemePicker moves one row and wraps in both directions", () => {
		const ids = themeIds();
		const picker = openThemePickerState("midnight"); // index 0
		const down = moveThemePicker(picker, 1);
		expect(down.selected).toBe(1);
		// wrap forward off the end
		const wrapped = moveThemePicker({ ...picker, selected: ids.length - 1 }, 1);
		expect(wrapped.selected).toBe(0);
		// wrap backward off the front
		const up = moveThemePicker(picker, -1);
		expect(up.selected).toBe(ids.length - 1);
	});

	test("moveThemePicker moves within the FILTERED list, not the raw one", () => {
		const picker = openThemePickerState();
		// "o" matches several themes; moving must stay inside the matches
		const filtered: any = { ...picker, query: "o", selected: 0 };
		const visible = visibleThemeItems(filtered);
		expect(visible.length).toBeGreaterThan(1);
		const moved = moveThemePicker(filtered, 1);
		expect(moved.selected).toBe(1);
		expect(moved.query).toBe("o");
		// wrap at the end of the FILTERED list
		const atEnd = moveThemePicker({ ...filtered, selected: visible.length - 1 }, 1);
		expect(atEnd.selected).toBe(0);
	});

	test("moveThemePicker on an empty result set pins the selection at 0", () => {
		const picker = openThemePickerState();
		const moved = moveThemePicker({ ...picker, query: "zzzzz", selected: 3 }, 1);
		expect(moved.selected).toBe(0);
		expect(moved.query).toBe("zzzzz");
	});

	test("clampThemePickerSelection keeps the index inside the visible rows", () => {
		const picker = openThemePickerState();
		expect(clampThemePickerSelection({ ...picker, selected: 999 })).toBe(themeIds().length - 1);
		expect(clampThemePickerSelection({ ...picker, selected: -5 })).toBe(0);
		expect(clampThemePickerSelection({ ...picker, query: "zzzzz", selected: 4 })).toBe(0);
		expect(clampThemePickerSelection({ ...picker, selected: Number.NaN as any })).toBe(0);
	});

	test("setThemePickerQuery replaces the query and resets the selection", () => {
		const picker: any = { ...openThemePickerState("violet"), selected: 3 };
		const next = setThemePickerQuery(picker, "for");
		expect(next.query).toBe("for");
		expect(next.selected).toBe(0);
		// the item list is carried over untouched
		expect(next.items).toBe(picker.items);
	});

	test("appendThemePickerQuery types into the query and resets the selection", () => {
		let picker = openThemePickerState("violet");
		picker = { ...picker, selected: 5 };
		picker = appendThemePickerQuery(picker, "for");
		expect(picker.query).toBe("for");
		expect(picker.selected).toBe(0);
		picker = appendThemePickerQuery(picker, "est");
		expect(picker.query).toBe("forest");
	});

	test("appendThemePickerQuery tolerates a non-string payload and caps the length", () => {
		const picker = openThemePickerState();
		const next = appendThemePickerQuery(picker, undefined as any);
		expect(next.query).toBe("");
		const long = appendThemePickerQuery(picker, "x".repeat(500));
		expect(long.query.length).toBeLessThanOrEqual(120);
	});

	test("backspaceThemePickerQuery removes one codepoint (not one UTF-16 unit)", () => {
		let picker = openThemePickerQuery("for");
		picker = backspaceThemePickerQuery(picker);
		expect(picker.query).toBe("fo");
		// an emoji is one codepoint
		const emoji = backspaceThemePickerQuery(openThemePickerQuery("a😀"));
		expect(emoji.query).toBe("a");
		// backspacing an empty query stays empty and does not throw
		expect(backspaceThemePickerQuery(openThemePickerState()).query).toBe("");
	});

	test("selectedThemeItem returns the highlighted visible row", () => {
		const picker = openThemePickerState("violet");
		expect(selectedThemeItem(picker)!.id).toBe("violet");

		// filtering resets the selection, so index 0 of the matches wins
		const filtered = setThemePickerQuery(picker, "for");
		expect(selectedThemeItem(filtered)!.id).toBe("forest");

		// nothing matches -> null (Enter then only closes the dialog)
		expect(selectedThemeItem({ ...picker, query: "zzzzz" })).toBeNull();
		expect(selectedThemeItem(null)).toBeNull();
	});

	test("a full keyboard journey: filter, backspace, move, select", () => {
		let picker = openThemePickerState("midnight");
		picker = appendThemePickerQuery(picker, "v");
		picker = appendThemePickerQuery(picker, "i");
		expect(picker.query).toBe("vi");
		const ids = visibleThemeItems(picker).map((t) => t.id);
		expect(ids).toEqual(["violet"]);
		picker = backspaceThemePickerQuery(picker);
		expect(picker.query).toBe("v");
		// "v" matches Violet (id/name) — the highlighted row is a real theme
		const chosen = selectedThemeItem(picker);
		expect(chosen).not.toBeNull();
		expect(themeIds()).toContain(chosen!.id);
	});
});

/** Small local shorthand so the backspace test reads cleanly. */
function openThemePickerQuery(query: string) {
	return setThemePickerQuery(openThemePickerState(), query);
}

// ---------------------------------------------------------------------------
// 5. applyThemeChoice / seedThemeFromConfig — the two persistence edges
// ---------------------------------------------------------------------------

describe("applyThemeChoice", () => {
	test("sets state.theme, writes config and banners", () => {
		const state = createClientState(makeSnapshot());
		const applied = applyThemeChoice(state, "amber", 1234);

		expect(applied).toBe("amber");
		expect(state.theme).toBe("amber");
		expect(state.banner).toEqual({ level: "info", text: "theme: amber", ts: 1234 });
		expect(loadConfig().theme).toBe("amber");
	});

	test("coerces an unknown / empty id to the default instead of storing junk", () => {
		const state = createClientState(makeSnapshot());
		expect(applyThemeChoice(state, "nope", 1)).toBe(DEFAULT_THEME_ID);
		expect(state.theme).toBe(DEFAULT_THEME_ID);
		expect(loadConfig().theme).toBe(DEFAULT_THEME_ID);

		expect(applyThemeChoice(state, null, 2)).toBe(DEFAULT_THEME_ID);
		expect(state.theme).toBe(DEFAULT_THEME_ID);
	});

	test("normalises case and surrounding space before storing", () => {
		const state = createClientState(makeSnapshot());
		expect(applyThemeChoice(state, "  FOREST ", 1)).toBe("forest");
		expect(state.theme).toBe("forest");
		expect(loadConfig().theme).toBe("forest");
	});

	test("an unwritable config degrades to an error banner but keeps the live theme", () => {
		const state = createClientState(makeSnapshot());
		const saved = process.env.INCEPTION_HOME;
		// A path that cannot be a directory (it is a file) makes ensureDirs/save fail.
		const bad = mkdtempSync(join(tmpdir(), "inception-theme-cmd-bad-"));
		const blocker = join(bad, "blocker");
		writeFileSync(blocker, "not a directory");
		process.env.INCEPTION_HOME = join(blocker, "home");
		try {
			const applied = applyThemeChoice(state, "sunset", 9);
			expect(applied).toBe("sunset");
			// the in-session switch still happened
			expect(state.theme).toBe("sunset");
			expect(state.banner?.level).toBe("error");
			expect(state.banner?.text ?? "").toContain("sunset");
		} finally {
			process.env.INCEPTION_HOME = saved;
			rmSync(bad, { recursive: true, force: true });
		}
	});
});

describe("seedThemeFromConfig", () => {
	test("reads the persisted theme into state.theme", () => {
		saveConfig({ theme: "violet" });
		const state = createClientState(makeSnapshot());
		expect(seedThemeFromConfig(state)).toBe("violet");
		expect(state.theme).toBe("violet");
	});

	test("defaults to midnight when no config exists", () => {
		const state = createClientState(makeSnapshot());
		expect(seedThemeFromConfig(state)).toBe(DEFAULT_THEME_ID);
		expect(state.theme).toBe(DEFAULT_THEME_ID);
	});

	test("defaults to midnight for a corrupt config file", () => {
		writeFileSync(join(home, "config.json"), "{ this is not json");
		const state = createClientState(makeSnapshot());
		expect(seedThemeFromConfig(state)).toBe(DEFAULT_THEME_ID);
		expect(state.theme).toBe(DEFAULT_THEME_ID);
	});

	test("defaults to midnight for a config holding an unknown theme id", () => {
		saveConfig({ theme: "theme-from-the-future" });
		const state = createClientState(makeSnapshot());
		expect(seedThemeFromConfig(state)).toBe(DEFAULT_THEME_ID);
		expect(state.theme).toBe(DEFAULT_THEME_ID);
	});

	test("never leaves state.theme undefined", () => {
		const state = createClientState(makeSnapshot());
		seedThemeFromConfig(state);
		expect(typeof state.theme).toBe("string");
		expect((state.theme ?? "").length).toBeGreaterThan(0);
		expect(themeIds()).toContain(state.theme!);
	});
});

// ---------------------------------------------------------------------------
// 6. createClientState defaults
// ---------------------------------------------------------------------------

describe("client state defaults", () => {
	test("carries a null themePicker slot and no theme until seeded", () => {
		const state: ClientState = createClientState(makeSnapshot());
		expect(state.themePicker ?? null).toBeNull();
		// theme is optional on ClientState; before seeding it is simply absent
		expect(state.theme === undefined || typeof state.theme === "string").toBe(true);
	});
});
