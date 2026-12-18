import { describe, expect, test } from "bun:test";
import {
	SLASH_COMMANDS,
	buildPalette,
	commandQuery,
	completePaletteSelection,
	isExactSelectedCommand,
	matchingCommands,
	movePaletteSelection,
} from "../src/commands";
import { renderFrame } from "../src/render";
import {
	createClientState,
	selectPaletteCommand,
	submitInput,
	syncCommandPalette,
} from "../src/tui";
import { strWidth, stripAnsi } from "../src/format";
import type { ClientState, SessionSnapshot } from "../src/types";

const t = 1700000000000;

function makeSnapshot(): SessionSnapshot {
	return {
		session: {
			id: "sabc123",
			title: "Palette test",
			cwd: "/tmp",
			createdAt: t - 1000,
			updatedAt: t,
			rootAgentId: "A01",
		},
		agents: [
			{
				id: "A01",
				sessionId: "sabc123",
				name: "TO",
				layer: 0,
				parentId: null,
				cwd: "/tmp",
				task: "Orchestrate",
				context: null,
				status: "idle",
				createdAt: t - 1000,
				updatedAt: t,
				completedAt: null,
				result: null,
				error: null,
				runs: 0,
				turns: 0,
				inboxCount: 0,
			},
		],
		logs: { A01: [] },
		wire: [],
		maxAgents: 20,
		slots: { running: 0, max: 20, queued: 0, totalAgents: 1, sessions: 1 },
	};
}

function makeState(): ClientState {
	return createClientState(makeSnapshot());
}

function widthsOk(frame: string, width: number, height: number): void {
	const lines = frame.split("\n");
	expect(lines.length).toBe(height);
	for (const line of lines) expect(strWidth(line)).toBe(width);
}

describe("slash command registry", () => {
	test("lists every command with usage, description and takesArgs", () => {
		expect(SLASH_COMMANDS.length).toBeGreaterThanOrEqual(10);
		const names = SLASH_COMMANDS.map((c) => c.name);
		for (const required of [
			"maxagents",
			"model",
			"models",
			"providers",
			"cancel",
			"sessions",
			"select",
			"help",
			"quit",
		]) {
			expect(names).toContain(required);
		}
		for (const c of SLASH_COMMANDS) {
			expect(c.usage.startsWith(`/${c.name}`)).toBe(true);
			expect(c.description.length).toBeGreaterThan(5);
			expect(typeof c.takesArgs).toBe("boolean");
		}
	});

	test("/model keeps its exact usage string while still documenting what it does", () => {
		const model = SLASH_COMMANDS.find((c) => c.name === "model");
		expect(model).toBeDefined();
		// The usage string is part of the CLI contract and must not change when the
		// description is reworded to mention listing provider models.
		expect(model!.usage).toBe("/model [id|auto]");
		expect(model!.takesArgs).toBe(true);
		// Tolerant on wording: only require that it still talks about models.
		expect(model!.description.toLowerCase()).toContain("model");
	});

	test("commandQuery only matches an unterminated slash command word", () => {
		expect(commandQuery("/")).toBe("");
		expect(commandQuery("/m")).toBe("m");
		expect(commandQuery("/Model")).toBe("model");
		expect(commandQuery("/maxagents ")).toBeNull();
		expect(commandQuery("/maxagents 5")).toBeNull();
		expect(commandQuery("hello")).toBeNull();
		expect(commandQuery("")).toBeNull();
		expect(commandQuery("/bad!")).toBeNull();
	});

	test("typing / lists all commands; prefixes filter by name", () => {
		const all = buildPalette("/");
		expect(all).not.toBeNull();
		expect(all!.items.length).toBe(SLASH_COMMANDS.length);
		expect(all!.selected).toBe(0);

		const m = buildPalette("/m")!;
		expect(m.items.map((i) => i.name)).toEqual(["maxagents", "model", "models"]);

		const mod = buildPalette("/mod")!;
		expect(mod.items.map((i) => i.name)).toEqual(["model", "models"]);

		const models = buildPalette("/models")!;
		expect(models.items.map((i) => i.name)).toEqual(["models"]);

		const help = buildPalette("/he")!;
		expect(help.items.map((i) => i.name)).toEqual(["help"]);

		const none = buildPalette("/zzz")!;
		expect(none.items).toEqual([]);
		expect(none.selected).toBe(0);

		expect(buildPalette("/maxagents ")).toBeNull();
		expect(buildPalette("hello")).toBeNull();
	});

	test("buildPalette preserves selection by name across filter changes", () => {
		const pal = buildPalette("/m", "models");
		expect(pal!.items[pal!.selected].name).toBe("models");
		// Name no longer present -> falls back to index 0.
		const pal2 = buildPalette("/m", "help");
		expect(pal2!.selected).toBe(0);
	});

	test("movePaletteSelection wraps both directions", () => {
		const pal = buildPalette("/")!;
		const n = pal.items.length;
		expect(movePaletteSelection(pal, 1).selected).toBe(1);
		expect(movePaletteSelection(pal, -1).selected).toBe(n - 1);
		expect(movePaletteSelection(pal, n + 2).selected).toBe(2);
		expect(movePaletteSelection({ items: [], selected: 0 }, 1).items).toEqual([]);
	});

	test("completion appends a space only for commands that take arguments", () => {
		const m = buildPalette("/m")!; // selected = maxagents (takesArgs)
		expect(completePaletteSelection("/m", m)).toBe("/maxagents ");

		const models = buildPalette("/models")!;
		expect(completePaletteSelection("/models", models)).toBe("/models ");

		const help = buildPalette("/he")!;
		expect(completePaletteSelection("/he", help)).toBe("/help");

		const providers = buildPalette("/prov")!;
		expect(completePaletteSelection("/prov", providers)).toBe("/providers");
	});

	test("isExactSelectedCommand only matches the exact selected command", () => {
		const pal = buildPalette("/m")!; // selected = maxagents
		expect(isExactSelectedCommand("/m", pal)).toBe(false);
		expect(isExactSelectedCommand("/maxagents", pal)).toBe(true);
		expect(isExactSelectedCommand("/maxagents ", pal)).toBe(false);
		expect(isExactSelectedCommand("/model", pal)).toBe(false);
	});

	test("matchingCommands exposes aliases when defined and handles empty query", () => {
		expect(matchingCommands("").length).toBe(SLASH_COMMANDS.length);
		expect(matchingCommands("zzz")).toEqual([]);
	});
});

describe("TUI palette state helpers", () => {
	test("syncCommandPalette opens on '/' and closes once arguments are typed", () => {
		const state = makeState();
		expect(state.palette).toBeNull();

		state.input = "/";
		syncCommandPalette(state);
		expect(state.palette).not.toBeNull();
		expect(state.palette!.items.length).toBe(SLASH_COMMANDS.length);

		state.input = "/m";
		syncCommandPalette(state);
		expect(state.palette!.items.map((i) => i.name)).toEqual(["maxagents", "model", "models"]);

		state.input = "/m";
		expect(selectPaletteCommand(state, "models")).toBe(true);
		expect(state.palette!.items[state.palette!.selected].name).toBe("models");
		syncCommandPalette(state);
		expect(state.palette!.items[state.palette!.selected].name).toBe("models");

		state.input = "/models ";
		syncCommandPalette(state);
		expect(state.palette).toBeNull();

		state.input = "hello";
		syncCommandPalette(state);
		expect(state.palette).toBeNull();

		state.input = "/zzz";
		syncCommandPalette(state);
		expect(state.palette).not.toBeNull();
		expect(state.palette!.items).toEqual([]);
	});

	test("submitInput clears the palette", async () => {
		const state = makeState();
		state.input = "/";
		syncCommandPalette(state);
		const calls: any[] = [];
		const client = {
			call: async (method: string, params: any) => {
				calls.push([method, params]);
				return { ok: true };
			},
		};
		await submitInput({ state, client: client as any, sessionId: state.session.id }, "/help");
		expect(state.palette).toBeNull();
		expect(state.input).toBe("");
	});
});

describe("renderFrame command palette", () => {
	test("typing '/' renders the full command list with selection marker", () => {
		const state = makeState();
		state.input = "/";
		syncCommandPalette(state);
		const frame = renderFrame(state, 120, 36);
		widthsOk(frame, 120, 36);
		const plain = stripAnsi(frame);
		expect(plain).toContain("COMMANDS");
		expect(plain).toContain("/maxagents [N]");
		expect(plain).toContain("/model [id|auto]");
		expect(plain).toContain("/providers");
		expect(plain).toContain("Show or set the global concurrent agent cap");
		expect(plain).toContain("▸ /maxagents [N]");
		// Still shows header, right pane, input and footer. The right pane's
		// AGENT TREE + LIVE LINKS sections were merged into a single AGENT MAP,
		// whose node rows are the agents themselves.
		expect(plain).toContain("AGENT MAP");
		expect(plain).not.toContain("AGENT TREE");
		expect(plain).toContain("[L0] TO");
		expect(plain).toContain("> /");
	});

	test("filtered palette, selection movement and scrolling stay within frame bounds", () => {
		const state = makeState();
		state.input = "/m";
		syncCommandPalette(state);
		let frame = renderFrame(state, 80, 24);
		widthsOk(frame, 80, 24);
		let plain = stripAnsi(frame);
		expect(plain).toContain("/maxagents [N]");
		expect(plain).toContain("/model [id|auto]");
		expect(plain).toContain("/models [provider]");
		expect(plain).not.toContain("/sessions");

		selectPaletteCommand(state, "models");
		frame = renderFrame(state, 80, 24);
		widthsOk(frame, 80, 24);
		plain = stripAnsi(frame);
		expect(plain).toContain("▸ /models [provider]");

		// Select the last command in the full list: the window must scroll to include it.
		state.input = "/";
		syncCommandPalette(state);
		selectPaletteCommand(state, "exit");
		frame = renderFrame(state, 100, 24);
		widthsOk(frame, 100, 24);
		plain = stripAnsi(frame);
		expect(plain).toContain("▸ /exit");
	});

	test("no-match palette shows a hint; small terminals still render exact dimensions", () => {
		const state = makeState();
		state.input = "/zzz";
		syncCommandPalette(state);
		let frame = renderFrame(state, 90, 20);
		widthsOk(frame, 90, 20);
		const plain = stripAnsi(frame);
		expect(plain).toContain("COMMANDS");
		expect(plain).toContain("No matching commands");

		for (const [w, h] of [
			[60, 15],
			[40, 10],
			[30, 9],
			[20, 8],
			[120, 36],
		] as const) {
			const f = renderFrame(state, w, h);
			widthsOk(f, w, h);
		}
	});

	test("palette replaces body space only when present", () => {
		const state = makeState();
		const without = renderFrame(state, 100, 30);
		state.input = "/";
		syncCommandPalette(state);
		const withPalette = renderFrame(state, 100, 30);
		widthsOk(without, 100, 30);
		widthsOk(withPalette, 100, 30);
		expect(stripAnsi(without)).not.toContain("COMMANDS");
		expect(stripAnsi(withPalette)).toContain("COMMANDS");
		// Input line stays the same row from the bottom (rule/input/footer).
		expect(stripAnsi(withPalette.split("\n").slice(-3)[1])).toContain("> /");
	});
});
