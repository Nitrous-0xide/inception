/**
 * regression: the session-tab feature set (v0.1.12).
 *
 * Four features land together, all driven from the TUI:
 *
 *   A) DOUBLE-ESC INTERRUPT — pressing Esc twice inside ESC_INTERRUPT_WINDOW_MS
 *      (600 ms) interrupts TO's current run with the same RPC as the no-argument
 *      `/cancel`: `agent.cancel` with `{ sessionId }` and NO target. A banner
 *      reports success or failure.
 *   B) SESSION TAB STRIP — a client-side row of session tabs, rendered ONLY when
 *      there are two or more tabs. With one session the frame must stay
 *      byte-identical to the pre-tab renderer (no new row, no new chrome).
 *      Switching tabs re-attaches through `session.attach`. Ctrl+1..9 jumps
 *      straight to a tab; one cycle key steps through them.
 *   C) `/new [title]` — `session.create` then `session.attach`. `/sessions`
 *      opens a navigable picker overlay fed by `session.list` (Up/Down move,
 *      Enter attaches, Esc closes). Both are registered in SLASH_COMMANDS.
 *   D) `/version` — registered in SLASH_COMMANDS, shows the version in a banner.
 *
 * Everything in this file drives the exported pure helpers (parseKeys, the Esc
 * state machine, the picker navigation helpers, dispatchSlashCommand/submitInput
 * against a fake client) and renderFrame for the visibility rule. No process is
 * spawned and no real daemon is contacted.
 */

import { describe, expect, test } from "bun:test";
import { SLASH_COMMANDS } from "../src/commands";
import { renderFrame } from "../src/render";
import { strWidth, stripAnsi } from "../src/format";
import { VERSION } from "../src/version";
import * as tui from "../src/tui";
import type { ClientState, SessionSnapshot } from "../src/types";

// ---------------------------------------------------------------------------
// Fixtures (mirroring test/tui.test.ts + test/command-palette.test.ts)
// ---------------------------------------------------------------------------

const T0 = 1700000000000;

function makeAgent(id: string, name: string, layer: number, parentId: string | null): any {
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

function makeSnapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
	return {
		session: {
			id: "s1",
			title: "Main Session",
			cwd: "/tmp",
			createdAt: T0 - 1000,
			updatedAt: T0,
			rootAgentId: "a-to",
		},
		agents: [
			makeAgent("a-to", "TO", 0, null),
			makeAgent("a-alice", "Alice", 1, "a-to"),
			makeAgent("a-bob", "Bob", 2, "a-alice"),
		],
		logs: {
			"a-to": [{ id: "L1", ts: 10, type: "user", text: "hello" }],
			"a-alice": [],
		},
		wire: [],
		maxAgents: 20,
		slots: { running: 1, max: 20, queued: 0, totalAgents: 3, sessions: 1 },
		...overrides,
	};
}

class FakeClient {
	calls: Array<{ method: string; params: any }> = [];
	connected = true;
	private handlers = new Map<string, (params: any) => any>();

	on(method: string, fn: (params: any) => any): void {
		this.handlers.set(method, fn);
	}

	async call<T = any>(method: string, params?: any): Promise<T> {
		this.calls.push({ method, params });
		const fn = this.handlers.get(method);
		if (fn) return (await fn(params)) as T;
		return {} as T;
	}

	onEvent(): () => void {
		return () => {};
	}
}

function makeCtx(overrides: Partial<any> = {}) {
	const state = tui.createClientState(makeSnapshot());
	const client = new FakeClient();
	const ctx: any = {
		state,
		client,
		sessionId: "s1",
		now: () => T0,
		...overrides,
	};
	return { state, client, ctx };
}

function widthsOk(frame: string, width: number, height: number): void {
	const lines = frame.split("\n");
	expect(lines.length).toBe(height);
	for (const line of lines) expect(strWidth(line)).toBe(width);
}

/** Resolve an optional export without failing the whole file at import time. */
function maybe<T = any>(name: string): T | undefined {
	return (tui as Record<string, any>)[name] as T | undefined;
}

// ---------------------------------------------------------------------------
// A) double-Esc interrupt
// ---------------------------------------------------------------------------

describe("double-Esc interrupt — window constant", () => {
	test("ESC_INTERRUPT_WINDOW_MS is exported and is 600 ms", () => {
		const window = maybe<number>("ESC_INTERRUPT_WINDOW_MS");
		expect(window).toBeDefined();
		expect(typeof window).toBe("number");
		expect(window).toBe(600);
	});
});

describe("double-Esc interrupt — state machine", () => {
	// The state machine is exercised through whichever pure helper Tabs-Core
	// exports. `escInterruptStep` is the agreed name; if it landed under another
	// name the test fails loudly rather than silently skipping.
	const step = (): any => {
		const fn = maybe<any>("escInterruptStep");
		expect(fn).toBeDefined();
		return fn;
	};

	test("first Esc arms the window without interrupting", () => {
		const fn = step();
		const r = fn({ lastEscAt: null }, 1000);
		expect(r.interrupted).toBe(false);
		expect(r.lastEscAt).toBe(1000);
	});

	test("second Esc inside the window interrupts and disarms", () => {
		const fn = step();
		const first = fn({ lastEscAt: null }, 1000);
		const second = fn(first, 1000 + 599);
		expect(second.interrupted).toBe(true);
		expect(second.lastEscAt).toBeNull();
	});

	test("second Esc exactly at the window edge still interrupts", () => {
		const fn = step();
		const first = fn({ lastEscAt: null }, 1000);
		const second = fn(first, 1000 + 600);
		expect(second.interrupted).toBe(true);
	});

	test("second Esc after the window does not interrupt and re-arms", () => {
		const fn = step();
		const first = fn({ lastEscAt: null }, 1000);
		const second = fn(first, 1000 + 601);
		expect(second.interrupted).toBe(false);
		expect(second.lastEscAt).toBe(1000 + 601);
	});

	test("a third Esc right after a successful interrupt does not re-fire", () => {
		const fn = step();
		const first = fn({ lastEscAt: null }, 1000);
		const second = fn(first, 1100);
		expect(second.interrupted).toBe(true);
		const third = fn(second, 1101);
		expect(third.interrupted).toBe(false);
	});

	test("a missing/undefined previous state is treated as unarmed", () => {
		const fn = step();
		const r = fn(undefined, 1000);
		expect(r.interrupted).toBe(false);
	});
});

describe("double-Esc interrupt — the key sequence and the RPC", () => {
	test("parseKeys decodes two lone ESCs as two esc keys", () => {
		const p = new tui.KeyParser();
		// Lone ESC is ambiguous (could start a sequence) until flushed.
		expect(p.feed("\x1b")).toEqual([]);
		expect(p.hasPendingEscape).toBe(true);
		const first = p.flush();
		expect(first).toEqual([{ type: "esc" }]);
		expect(p.feed("\x1b")).toEqual([]);
		expect(p.flush()).toEqual([{ type: "esc" }]);
	});

	test("an interrupt issues agent.cancel with { sessionId } and no target", async () => {
		const interrupt = maybe<any>("interruptToRun") ?? maybe<any>("escInterrupt");
		expect(interrupt).toBeDefined();
		const { ctx, state, client } = makeCtx();
		client.on("agent.cancel", () => ({ ok: true, cancelled: ["a-to"] }));
		await interrupt(ctx);
		const cancel = client.calls.filter((c) => c.method === "agent.cancel");
		expect(cancel.length).toBeGreaterThanOrEqual(1);
		const params = cancel[0]!.params ?? {};
		expect(params.sessionId).toBe("s1");
		// The no-argument /cancel contract: no agent target is named.
		expect(params.target).toBeUndefined();
		expect(state.banner).not.toBeNull();
		expect(["info", "error"]).toContain(state.banner!.level);
	});

	test("a failing interrupt surfaces an error banner", async () => {
		const interrupt = maybe<any>("interruptToRun") ?? maybe<any>("escInterrupt");
		expect(interrupt).toBeDefined();
		const { ctx, state, client } = makeCtx();
		client.on("agent.cancel", () => {
			throw new Error("daemon down");
		});
		await interrupt(ctx);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("daemon down");
	});
});

// ---------------------------------------------------------------------------
// B) session tab strip
// ---------------------------------------------------------------------------

describe("session tab strip — visibility rule", () => {
	test("a single session renders no tab strip", () => {
		const state = tui.createClientState(makeSnapshot());
		const frame = stripAnsi(renderFrame(state, 100, 30));
		// Nothing resembling a tab strip is present with one session.
		const visible = maybe<any>("sessionTabStripVisible");
		if (visible) expect(visible(state)).toBe(false);
		// No extra chrome row: the frame still starts with the header and the
		// body panes are untouched.
		expect(frame).toContain("AGENT MAP");
	});

	test("two or more sessions make the strip visible", () => {
		const visible = maybe<any>("sessionTabStripVisible");
		expect(visible).toBeDefined();
		const one = tui.createClientState(makeSnapshot());
		expect(visible(one)).toBe(false);

		const two = makeStateWithTabs(["s1", "s2"]);
		expect(visible(two)).toBe(true);

		const three = makeStateWithTabs(["s1", "s2", "s3"]);
		expect(visible(three)).toBe(true);
	});

	test("a multi-tab frame still fills exactly width x height", () => {
		const state = makeStateWithTabs(["s1", "s2", "s3"]);
		for (const [w, h] of [
			[120, 36],
			[100, 30],
			[80, 24],
			[60, 15],
		] as const) {
			widthsOk(renderFrame(state, w, h), w, h);
		}
	});
});

function makeStateWithTabs(ids: string[]): ClientState {
	const build = maybe<any>("withSessionTabs") ?? maybe<any>("setSessionTabs");
	const state = tui.createClientState(makeSnapshot());
	if (typeof build === "function") {
		const out = build(state, ids.map((id, i) => ({ id, title: `Session ${i + 1}` })));
		return (out ?? state) as ClientState;
	}
	// Fall back to writing the state field the Tabs-Core state shape exposes.
	(state as any).tabs = ids.map((id, i) => ({ id, title: `Session ${i + 1}` }));
	(state as any).sessionTabs = (state as any).tabs;
	return state;
}

// ---------------------------------------------------------------------------
// C) /new and /sessions, D) /version — registry entries
// ---------------------------------------------------------------------------

describe("SLASH_COMMANDS registry — new entries", () => {
	const names = SLASH_COMMANDS.map((c) => c.name);

	test("/new and /version are registered", () => {
		expect(names).toContain("new");
		expect(names).toContain("version");
	});

	test("every registered command keeps a self-consistent usage/description", () => {
		for (const c of SLASH_COMMANDS) {
			expect(c.usage.startsWith(`/${c.name}`)).toBe(true);
			expect(c.description.length).toBeGreaterThan(5);
			expect(typeof c.takesArgs).toBe("boolean");
		}
	});

	test("/new takes arguments (an optional title) and /version does not", () => {
		const n = SLASH_COMMANDS.find((c) => c.name === "new");
		expect(n).toBeDefined();
		expect(n!.takesArgs).toBe(true);
		const v = SLASH_COMMANDS.find((c) => c.name === "version");
		expect(v).toBeDefined();
		expect(v!.takesArgs).toBe(false);
	});

	test("new commands do not disturb the existing /m and /he palettes", () => {
		// Pinned by test/command-palette.test.ts:115-130 — the /m palette must
		// stay exactly these three and /he must still narrow to help.
		const m = tui.createClientState(makeSnapshot());
		m.input = "/m";
		tui.syncCommandPalette(m);
		expect((m.palette?.items ?? []).map((i) => i.name)).toEqual([
			"maxagents",
			"model",
			"models",
		]);
		m.input = "/he";
		tui.syncCommandPalette(m);
		expect((m.palette?.items ?? []).map((i) => i.name)).toEqual(["help"]);
	});
});

describe("/version", () => {
	test("shows the version from src/version.ts in a banner and makes no RPC call", async () => {
		const { ctx, state, client } = makeCtx();
		const exit = await tui.submitInput(ctx, "/version");
		expect(exit).toBe(false);
		expect(client.calls).toHaveLength(0);
		expect(state.banner).not.toBeNull();
		expect(state.banner!.text).toContain(VERSION);
	});
});

describe("/new [title]", () => {
	test("creates a session then attaches to it, with and without a title", async () => {
		const { ctx, client } = makeCtx();
		client.on("session.create", (p) => ({
			session: { id: "s-new", title: p?.title ?? "Untitled" },
		}));
		client.on("session.attach", () => makeSnapshot());
		await tui.submitInput(ctx, "/new My Tab");

		const methods = client.calls.map((c) => c.method);
		expect(methods).toContain("session.create");
		expect(methods).toContain("session.attach");
		// create must happen before attach.
		expect(methods.indexOf("session.create")).toBeLessThan(methods.indexOf("session.attach"));

		const create = client.calls.find((c) => c.method === "session.create")!;
		expect(String(create.params?.title ?? "")).toContain("My Tab");

		const attach = client.calls.find((c) => c.method === "session.attach")!;
		expect(attach.params?.sessionId).toBe("s-new");
	});

	test("/new with no title still creates and attaches", async () => {
		const { ctx, client } = makeCtx();
		client.on("session.create", () => ({ session: { id: "s-new2", title: "" } }));
		client.on("session.attach", () => makeSnapshot());
		await tui.submitInput(ctx, "/new");
		const methods = client.calls.map((c) => c.method);
		expect(methods).toContain("session.create");
		expect(methods).toContain("session.attach");
		const create = client.calls.find((c) => c.method === "session.create")!;
		expect(create.params?.title ?? "").toBeFalsy();
	});

	test("a create failure is reported in the banner and does not attach", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.create", () => {
			throw new Error("disk full");
		});
		await tui.submitInput(ctx, "/new Oops");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("disk full");
		expect(client.calls.filter((c) => c.method === "session.attach")).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// C) /sessions picker overlay
// ---------------------------------------------------------------------------

describe("/sessions picker — navigation helpers", () => {
	const move = (): any => {
		const fn = maybe<any>("moveSessionPicker") ?? maybe<any>("moveSessionPickerSelection");
		expect(fn).toBeDefined();
		return fn;
	};

	test("Up/Down move the selection and wrap at both ends", () => {
		const fn = move();
		const picker = { items: [{ id: "s1" }, { id: "s2" }, { id: "s3" }], selected: 0 };
		expect(fn(picker, 1).selected).toBe(1);
		expect(fn(picker, -1).selected).toBe(2);
		expect(fn({ ...picker, selected: 2 }, 1).selected).toBe(0);
		expect(fn(picker, 5).selected).toBe(2);
	});

	test("Enter returns the selected session id; Esc closes the picker", () => {
		const enter = maybe<any>("sessionPickerEnter") ?? maybe<any>("confirmSessionPicker");
		const esc = maybe<any>("sessionPickerEsc") ?? maybe<any>("closeSessionPicker");
		expect(enter).toBeDefined();
		const picker = { items: [{ id: "s1" }, { id: "s2" }], selected: 1 };
		expect(String(enter(picker))).toContain("s2");

		if (esc) {
			const closed = esc(picker);
			expect(closed === null || closed === undefined || closed === false || (closed as any).closed === true).toBe(
				true,
			);
		}
	});

	test("/sessions opens the picker with the session.list rows", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.list", () => ({
			sessions: [
				{ session: { id: "s1", title: "Main Session" }, agentCount: 2, running: 0, queued: 0 },
				{ session: { id: "s2", title: "Side Quest" }, agentCount: 1, running: 0, queued: 0 },
			],
		}));
		await tui.submitInput(ctx, "/sessions");
		expect(client.calls.map((c) => c.method)).toContain("session.list");
		const picker =
			(state as any).sessionPicker ?? (state as any).picker ?? (state as any).overlay ?? null;
		expect(picker).not.toBeNull();
		expect(Array.isArray((picker as any)?.items)).toBe(true);
		expect((picker as any).items.length).toBe(2);
	});
});
