import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	autoCompactThreshold,
	COMPACT_MARKER_PREFIX,
	COMPACT_MARKER_SUFFIX,
	compactKeepCount,
	contextLimitFor,
	DEFAULT_AUTOCOMPACT_THRESHOLD,
	DEFAULT_COMPACT_KEEP,
	DEFAULT_CONTEXT_LIMIT,
	estimateTokens,
	IMAGE_TOKEN_COST,
	InceptionRuntime,
	MESSAGE_TOKEN_OVERHEAD,
	MIN_COMPACT_MESSAGES,
} from "../src/runtime";
import type {
	AgentSnapshot,
	LlmMessage,
	ChatFn,
	ChatOptions,
	ChatResult,
	LogEntry,
	RuntimeEvent,
	SessionSnapshot,
	ToolCall,
} from "../src/types";

// ---------------------------------------------------------------------------
// Test environment
// ---------------------------------------------------------------------------

const ENV_KEYS = [
	"INCEPTION_HOME",
	"INCEPTION_BASE_URL",
	"INCEPTION_API_KEY",
	"INCEPTION_MODEL",
	"INCEPTION_MAX_AGENTS",
	"OPENAI_BASE_URL",
	"OPENAI_API_KEY",
	"OPENAI_MODEL",
	"HOME",
	"INCEPTION_CONTEXT_LIMIT",
	"INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD",
	"INCEPTION_CONTEXT_COMPACT_KEEP",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let tempDirs: string[] = [];
let runtimes: InceptionRuntime[] = [];
let testHome = "";

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	testHome = mkdtempSync(join(tmpdir(), "inception-runtime-test-"));
	tempDirs.push(testHome);
	process.env.INCEPTION_HOME = testHome;
	// Deterministic fake provider config so resolveProvider() works even though
	// the fake ChatFn never makes a network request.
	process.env.INCEPTION_BASE_URL = "http://fake.local/v1";
	process.env.INCEPTION_API_KEY = "test-key";
	process.env.INCEPTION_MODEL = "fake-model";
	process.env.INCEPTION_MAX_AGENTS = "20";
	delete process.env.OPENAI_BASE_URL;
	delete process.env.OPENAI_API_KEY;
	delete process.env.OPENAI_MODEL;
});

afterEach(async () => {
	for (const rt of runtimes.splice(0)) {
		try {
			await rt.shutdown();
		} catch {
			// ignore cleanup failures
		}
	}
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 50,
			});
		} catch {
			// ignore cleanup failures
		}
	}
	for (const k of ENV_KEYS) {
		const v = savedEnv[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

function newRuntime(fake: FakeChat, opts: { persist?: boolean; home?: string } = {}): InceptionRuntime {
	const rt = new InceptionRuntime({
		chatFn: fake.chatFn,
		persist: opts.persist ?? false,
		home: opts.home ?? testHome,
	});
	runtimes.push(rt);
	return rt;
}

// ---------------------------------------------------------------------------
// Fake chat plumbing
// ---------------------------------------------------------------------------

function res(content = "", reasoning = ""): ChatResult {
	return { content, reasoning, toolCalls: [], finishReason: "stop" };
}

let callSeq = 0;
function toolCall(name: string, args: any = {}, id?: string): ToolCall {
	return {
		id: id ?? `call_${++callSeq}`,
		type: "function",
		function: { name, arguments: JSON.stringify(args ?? {}) },
	};
}

function toolStep(calls: Array<[string, any]>, content = ""): ChatResult {
	return {
		content,
		reasoning: "",
		toolCalls: calls.map(([n, a]) => toolCall(n, a)),
		finishReason: "tool_calls",
	};
}

function abortError(): Error {
	const err = new Error("aborted");
	err.name = "AbortError";
	return err;
}

/** Returns a promise that rejects with AbortError when the signal aborts. */
function blockUntilAbort(signal?: AbortSignal): Promise<ChatResult> {
	return new Promise<ChatResult>((_, reject) => {
		if (!signal) return; // hang forever when no signal is supplied
		if (signal.aborted) {
			reject(abortError());
			return;
		}
		signal.addEventListener("abort", () => reject(abortError()), { once: true });
	});
}

/** A promise one can resolve manually, while still rejecting on abort. */
function gate(signal?: AbortSignal): { promise: Promise<ChatResult>; release: (r: ChatResult) => void } {
	let release!: (r: ChatResult) => void;
	const promise = new Promise<ChatResult>((resolve, reject) => {
		release = resolve;
		if (signal?.aborted) {
			reject(abortError());
			return;
		}
		signal?.addEventListener("abort", () => reject(abortError()), { once: true });
	});
	return { promise, release };
}

interface FakeCall {
	opts: ChatOptions;
	agentName: string;
	agentId: string;
	system: string;
	messages: ChatOptions["messages"];
	toolNames: string[];
	/** Concatenated content of all user-role messages seen by this call. */
	text: string;
	lastUser: string;
}

type Handler = (ctx: FakeCall) => Promise<ChatResult> | ChatResult;

class FakeChat {
	calls: FakeCall[] = [];
	private handlers = new Map<string, Handler>();

	on(name: string, handler: Handler): this {
		this.handlers.set(name, handler);
		return this;
	}

	get chatFn(): ChatFn {
		return async (opts: ChatOptions) => {
			const systemMsg = opts.messages.find((m) => m.role === "system") as
				| { role: "system"; content: string }
				| undefined;
			const system = systemMsg?.content ?? "";
			const m = /^You are (.+?) \((A\d+)\),/m.exec(system);
			const agentName = m?.[1] ?? "unknown";
			const agentId = m?.[2] ?? "unknown";
			const userMsgs = opts.messages
				.filter((msg) => msg.role === "user")
				.map((msg) => String((msg as { content: string }).content ?? ""));
			const ctx: FakeCall = {
				opts,
				agentName,
				agentId,
				system,
				messages: opts.messages,
				toolNames: opts.tools.map((t) => t.function.name),
				text: userMsgs.join("\n"),
				lastUser: userMsgs.length ? userMsgs[userMsgs.length - 1] : "",
			};
			this.calls.push(ctx);
			const handler = this.handlers.get(agentName) ?? this.handlers.get(agentId);
			if (!handler) return res("");
			return await handler(ctx);
		};
	}
}

// ---------------------------------------------------------------------------
// Runtime inspection helpers
// ---------------------------------------------------------------------------

function snap(rt: InceptionRuntime, sid: string): SessionSnapshot {
	const s = rt.attachSnapshot(sid);
	if (!s) throw new Error(`No snapshot for session ${sid}`);
	return s;
}

function agentOf(rt: InceptionRuntime, sid: string, name: string): AgentSnapshot | undefined {
	return snap(rt, sid).agents.find((a) => a.name === name);
}

function logsOf(rt: InceptionRuntime, sid: string, agentId: string): LogEntry[] {
	return snap(rt, sid).logs[agentId] ?? [];
}

async function waitFor<T>(
	fn: () => T | Promise<T>,
	opts: { timeoutMs?: number; label?: string } = {},
): Promise<T> {
	const timeoutMs = opts.timeoutMs ?? 8000;
	const label = opts.label ?? "condition";
	const started = Date.now();
	let lastErr: unknown;
	while (Date.now() - started < timeoutMs) {
		try {
			const v = await fn();
			if (v) return v;
		} catch (err) {
			lastErr = err;
		}
		await Bun.sleep(10);
	}
	throw new Error(
		`Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`,
	);
}

interface ToolPair {
	name: string;
	args: string;
	output: string;
	ok?: boolean;
}

function toolPairs(log: LogEntry[]): ToolPair[] {
	const out: ToolPair[] = [];
	let lastCall: LogEntry | null = null;
	for (const e of log) {
		if (e.type === "tool_call") lastCall = e;
		else if (e.type === "tool_result") {
			out.push({
				name: e.name ?? lastCall?.name ?? "",
				args: lastCall?.args ?? "",
				output: e.text,
				ok: e.ok,
			});
			lastCall = null;
		}
	}
	return out;
}

function findPair(pairs: ToolPair[], name: string, argSubstr = ""): ToolPair | undefined {
	return pairs.find((p) => p.name === name && p.args.includes(argSubstr));
}

async function waitForQuiet(rt: InceptionRuntime, timeoutMs = 8000): Promise<void> {
	await waitFor(
		() => {
			const s = rt.getSlots();
			return s.running === 0 && s.queued === 0;
		},
		{ timeoutMs, label: "runtime quiet (no running/queued agents)" },
	);
}

// ===========================================================================
// 1. Session creation
// ===========================================================================

describe("session creation", () => {
	test("creates a root TO at layer 0 named TO, idle, with complete snapshot shape", async () => {
		const rt = newRuntime(new FakeChat(), { persist: false });
		const s = await rt.createSession({ cwd: testHome, title: "Shape Test" });

		expect(typeof s.session.id).toBe("string");
		expect(s.session.id.length).toBeGreaterThan(0);
		expect(s.session.title).toBe("Shape Test");
		expect(s.session.cwd).toBe(testHome);
		expect(s.session.rootAgentId).toBeTruthy();

		expect(s.agents.length).toBe(1);
		const root = s.agents[0];
		expect(root.id).toBe(s.session.rootAgentId);
		expect(root.sessionId).toBe(s.session.id);
		expect(root.name).toBe("TO");
		expect(root.layer).toBe(0);
		expect(root.parentId).toBeNull();
		expect(root.status).toBe("idle");
		expect(root.cwd).toBe(testHome);
		expect(typeof root.task).toBe("string");
		expect(root.task.length).toBeGreaterThan(0);
		expect(root.context).toBeNull();
		expect(root.runs).toBe(0);
		expect(root.turns).toBe(0);
		expect(root.result).toBeNull();
		expect(root.error).toBeNull();
		expect(root.completedAt).toBeNull();
		expect(root.inboxCount).toBe(0);

		// Sessions start clean: no placeholder "Session ready in …" info bar is logged.
		expect(Array.isArray(s.logs[root.id])).toBe(true);
		expect(s.logs[root.id].length).toBe(0);
		expect(s.logs[root.id].some((l) => l.type === "info")).toBe(false);
		expect(s.wire).toEqual([]);
		expect(s.maxAgents).toBe(20);
		expect(s.slots).toEqual({
			running: 0,
			max: 20,
			queued: 0,
			totalAgents: 1,
			sessions: 1,
		});

		const list = rt.listSessions();
		expect(list.length).toBe(1);
		expect(list[0].session.id).toBe(s.session.id);
		expect(list[0].agentCount).toBe(1);
		expect(list[0].running).toBe(0);
		expect(list[0].queued).toBe(0);

		expect(rt.getSession(s.session.id)?.title).toBe("Shape Test");
		expect(rt.getSession("nope")).toBeNull();
		expect(rt.attachSnapshot("nope")).toBeNull();

		// Second session gets a unique id and default title.
		const s2 = await rt.createSession({ cwd: testHome });
		expect(s2.session.id).not.toBe(s.session.id);
		expect(s2.session.title).toBe("New session");
		expect(s2.agents[0].id).not.toBe(root.id);
		expect(rt.getSlots().sessions).toBe(2);
		expect(rt.getSlots().totalAgents).toBe(2);

		// Prompt validation edge cases.
		const bad1 = await rt.prompt(s.session.id, "   ");
		expect(bad1.ok).toBe(false);
		const bad2 = await rt.prompt("missing-session", "hi");
		expect(bad2.ok).toBe(false);
	});
});

// ===========================================================================
// 2. Prompt -> TO run, streaming, logs, idle, second prompt
// ===========================================================================

describe("prompting TO", () => {
	test("runs TO, streams content/reasoning deltas, logs assistant, returns idle, and handles a second prompt", async () => {
		const fake = new FakeChat();
		let n = 0;
		fake.on("TO", async (ctx) => {
			n++;
			if (n === 1) {
				ctx.opts.onReasoning?.("think-1");
				ctx.opts.onContent?.("Hel");
				ctx.opts.onContent?.("lo");
				return res("Hello", "think-1");
			}
			ctx.opts.onContent?.("Again");
			return res("Again");
		});
		const rt = newRuntime(fake, { persist: false });
		const events: RuntimeEvent[] = [];
		rt.onEvent((ev) => events.push(ev));

		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;

		const p1 = await rt.prompt(sid, "first message");
		expect(p1).toEqual({ ok: true });

		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to && to.status === "idle" && to.result === "Hello" && to.turns === 1 && rt.getSlots().running === 0
					? to
					: null;
			},
			{ label: "TO first run idle with result Hello" },
		);

		const contentDeltas = events
			.filter((e) => e.event === "agent.delta" && e.data.agentId === rootId && e.data.kind === "content")
			.map((e) => (e as Extract<RuntimeEvent, { event: "agent.delta" }>).data.text);
		expect(contentDeltas).toEqual(["Hel", "lo"]);
		expect(contentDeltas.join("")).toBe("Hello");

		const reasoningDeltas = events
			.filter((e) => e.event === "agent.delta" && e.data.agentId === rootId && e.data.kind === "reasoning")
			.map((e) => (e as Extract<RuntimeEvent, { event: "agent.delta" }>).data.text);
		expect(reasoningDeltas).toEqual(["think-1"]);

		expect(
			events.some((e) => e.event === "agent.delta_end" && e.data.agentId === rootId),
		).toBe(true);
		expect(events.some((e) => e.event === "agent.update" && e.data.agent.status === "running")).toBe(true);
		expect(events.some((e) => e.event === "agent.update" && e.data.agent.status === "idle")).toBe(true);
		expect(events.some((e) => e.event === "session.update")).toBe(true);

		const snap1 = snap(rt, sid);
		expect(snap1.session.title).toBe("first message");
		const logs1 = snap1.logs[rootId];
		expect(logs1.some((l) => l.type === "user" && l.text === "first message")).toBe(true);
		expect(logs1.some((l) => l.type === "assistant" && l.text === "Hello" && l.name === "TO")).toBe(true);
		expect(logs1.filter((l) => l.type === "assistant").length).toBe(1);

		// Second prompt on the same session works.
		const p2 = await rt.prompt(sid, "second message");
		expect(p2).toEqual({ ok: true });
		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to && to.status === "idle" && to.result === "Again" && to.turns === 2 && rt.getSlots().running === 0
					? to
					: null;
			},
			{ label: "TO second run idle with result Again" },
		);
		const logs2 = logsOf(rt, sid, rootId);
		expect(logs2.some((l) => l.type === "user" && l.text === "second message")).toBe(true);
		expect(logs2.some((l) => l.type === "assistant" && l.text === "Again")).toBe(true);
		expect(logs2.filter((l) => l.type === "assistant").length).toBe(2);
		expect(agentOf(rt, sid, "TO")?.runs).toBe(2);
	});
});

// ===========================================================================
// 3. Spawn + auto-notify + multi-level
// ===========================================================================

describe("spawning agents", () => {
	test("TO calls shell + spawn_agent; child is created with correct metadata, runs, and auto-notifies TO", async () => {
		const fake = new FakeChat();
		let stage = 0;

		fake.on("TO", (ctx) => {
			if (stage === 0 && ctx.text.includes("GO_SPAWN")) {
				stage = 1;
				return toolStep([
					["shell", { command: "printf shell-ok" }],
					["spawn_agent", { name: "worker", task: "do work", context: "extra ctx" }],
				]);
			}
			if (stage === 1) {
				stage = 2;
				if (ctx.text.includes('<message from="worker"')) return res("Reported: worker finished");
				return res("spawned");
			}
			if (ctx.text.includes('<message from="worker"')) {
				stage = 3;
				return res("Reported: worker finished");
			}
			return res("");
		});

		fake.on("worker", (ctx) => {
			expect(ctx.text).toContain("TASK:\ndo work");
			expect(ctx.text).toContain("CONTEXT FROM TO:\nextra ctx");
			return res("WORK_DONE");
		});

		const rt = newRuntime(fake, { persist: false });
		const events: RuntimeEvent[] = [];
		rt.onEvent((ev) => events.push(ev));
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;

		await rt.prompt(sid, "GO_SPAWN");

		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				const worker = agentOf(rt, sid, "worker");
				return to &&
					to.status === "idle" &&
					to.result === "Reported: worker finished" &&
					worker &&
					worker.status === "idle" &&
					worker.result === "WORK_DONE" &&
					rt.getSlots().running === 0
					? { to, worker }
					: null;
			},
			{ label: "TO reported worker result and worker idle", timeoutMs: 15000 },
		);

		const worker = agentOf(rt, sid, "worker")!;
		expect(worker.name).toBe("worker");
		expect(worker.layer).toBe(1);
		expect(worker.parentId).toBe(rootId);
		expect(worker.task).toBe("do work");
		expect(worker.context).toBe("extra ctx");
		expect(worker.sessionId).toBe(sid);
		expect(worker.cwd).toBe(testHome);
		expect(worker.runs).toBe(1);
		expect(worker.turns).toBe(1);

		// Shell tool executed.
		const toPairs = toolPairs(logsOf(rt, sid, rootId));
		const shell = findPair(toPairs, "shell");
		expect(shell).toBeTruthy();
		expect(shell!.ok).toBe(true);
		expect(shell!.output).toContain("shell-ok");
		const spawn = findPair(toPairs, "spawn_agent");
		expect(spawn).toBeTruthy();
		expect(spawn!.ok).toBe(true);
		expect(spawn!.output).toContain('Spawned layer 1 agent "worker"');
		expect(spawn!.output).toContain(`(id ${worker.id})`);

		// Worker got its task as first user message and result was logged.
		const workerCall = fake.calls.find((c) => c.agentName === "worker")!;
		expect(workerCall.messages.some((m) => m.role === "user" && (m as { content: string }).content.includes("You are worker, a layer 1 agent"))).toBe(true);
		expect(logsOf(rt, sid, worker.id).some((l) => l.type === "assistant" && l.text === "WORK_DONE")).toBe(true);

		// Auto-notification wire + inbox message + log on TO.
		const wire = snap(rt, sid).wire.find((w) => w.fromName === "worker" && w.toName === "TO");
		expect(wire).toBeTruthy();
		expect(wire!.kind).toBe("result");
		expect(wire!.preview).toContain("[result from worker (layer 1)]");
		expect(wire!.preview).toContain("WORK_DONE");
		const toLogs = logsOf(rt, sid, rootId);
		expect(toLogs.some((l) => l.type === "message_in" && l.from === "worker" && l.text.includes("WORK_DONE"))).toBe(true);
		expect(events.some((e) => e.event === "message" && e.data.message.fromName === "worker")).toBe(true);

		// Woken TO saw the message in its next LLM call.
		const toCalls = fake.calls.filter((c) => c.agentName === "TO");
		expect(
			toCalls.some((c) =>
				c.messages.some(
					(m) =>
						m.role === "user" &&
						(m as { content: string }).content.includes('<message from="worker" layer 1') &&
						(m as { content: string }).content.includes("WORK_DONE"),
				),
			),
		).toBe(true);
	}, 20000); // Starting a real login shell on Windows can exceed Bun's 5s default.

	test("spawns multi-level agents with correct names, layers and parents (L1 -> L2 -> L3)", async () => {
		const fake = new FakeChat();
		let toSpawned = false;
		let leadSpawned = false;
		let midSpawned = false;

		fake.on("TO", (ctx) => {
			if (!toSpawned && ctx.text.includes("GO_MULTI")) {
				toSpawned = true;
				return toolStep([["spawn_agent", { name: "lead", task: "lead task" }]]);
			}
			return res("");
		});
		fake.on("lead", (ctx) => {
			if (!leadSpawned && ctx.text.includes("lead task")) {
				leadSpawned = true;
				return toolStep([["spawn_agent", { name: "mid", task: "mid task" }]]);
			}
			return res("");
		});
		fake.on("mid", (ctx) => {
			if (!midSpawned && ctx.text.includes("mid task")) {
				midSpawned = true;
				return toolStep([["spawn_agent", { name: "leaf", task: "leaf task" }]]);
			}
			return res("");
		});
		fake.on("leaf", (ctx) => {
			expect(ctx.text).toContain("You are leaf, a layer 3 agent. Your parent is mid (layer 2).");
			expect(ctx.text).toContain("TASK:\nleaf task");
			return res("LEAF_DONE");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "GO_MULTI");

		await waitFor(
			() => {
				const s2 = snap(rt, sid);
				const leaf = s2.agents.find((a) => a.name === "leaf");
				return leaf && leaf.status === "idle" && leaf.result === "LEAF_DONE" && s2.agents.length === 4 ? s2 : null;
			},
			{ label: "leaf created and finished" },
		);
		await waitForQuiet(rt);

		const s2 = snap(rt, sid);
		const byName = new Map(s2.agents.map((a) => [a.name, a]));
		expect([...byName.keys()].sort()).toEqual(["TO", "lead", "leaf", "mid"]);
		const to = byName.get("TO")!;
		const lead = byName.get("lead")!;
		const mid = byName.get("mid")!;
		const leaf = byName.get("leaf")!;

		expect(to.layer).toBe(0);
		expect(to.parentId).toBeNull();
		expect(lead.layer).toBe(1);
		expect(lead.parentId).toBe(rootId);
		expect(lead.task).toBe("lead task");
		expect(mid.layer).toBe(2);
		expect(mid.parentId).toBe(lead.id);
		expect(mid.task).toBe("mid task");
		expect(leaf.layer).toBe(3);
		expect(leaf.parentId).toBe(mid.id);
		expect(leaf.task).toBe("leaf task");
		expect(leaf.result).toBe("LEAF_DONE");

		for (const name of ["lead", "mid", "leaf"]) {
			expect(byName.get(name)!.id).toMatch(/^A\d+$/);
			expect(byName.get(name)!.runs).toBeGreaterThanOrEqual(1);
		}
	});
});

// ===========================================================================
// 4. Global slot cap
// ===========================================================================

describe("global slot cap", () => {
	test("caps running agents, queues children FIFO, persists maxagents, and TO runs over/at cap", async () => {
		const fake = new FakeChat();
		await (async () => {})();
		let spawned = false;
		let toGateUsed = false;
		let toGate: ReturnType<typeof gate> | null = null;

		fake.on("TO", (ctx) => {
			if (!spawned && ctx.text.includes("SPAWN_THREE")) {
				spawned = true;
				return toolStep([
					["spawn_agent", { name: "w1", task: "task 1" }],
					["spawn_agent", { name: "w2", task: "task 2" }],
					["spawn_agent", { name: "w3", task: "task 3" }],
				]);
			}
			if (spawned && !toGateUsed) {
				toGateUsed = true;
				toGate = gate(ctx.opts.signal);
				return toGate.promise;
			}
			return res("");
		});

		const startOrder: string[] = [];
		const releases: Record<string, (r: ChatResult) => void> = {};
		for (const name of ["w1", "w2", "w3"]) {
			fake.on(name, (ctx) => {
				startOrder.push(name);
				const g = gate(ctx.opts.signal);
				releases[name] = g.release;
				return g.promise;
			});
		}

		const rt = newRuntime(fake, { persist: false });
		const slotEvents: any[] = [];
		const statusById = new Map<string, { status: string; layer: number }>();
		let maxWorkersObserved = 0;
		rt.onEvent((ev) => {
			if (ev.event === "slots") slotEvents.push(ev.data);
			if (ev.event === "agent.update") {
				statusById.set(ev.data.agent.id, { status: ev.data.agent.status, layer: ev.data.agent.layer });
				const workersRunning = [...statusById.values()].filter((a) => a.layer >= 1 && a.status === "running").length;
				if (workersRunning > maxWorkersObserved) maxWorkersObserved = workersRunning;
			}
		});
		await rt.setMaxAgents(2);
		expect(rt.getMaxAgents()).toBe(2);
		expect(JSON.parse(readFileSync(join(testHome, "config.json"), "utf8")).maxAgents).toBe(2);

		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "SPAWN_THREE");

		// While TO is still running (blocked after spawning), only one worker may run.
		await waitFor(
			() => {
				const a = agentOf(rt, sid, "w1");
				const b = agentOf(rt, sid, "w2");
				const c = agentOf(rt, sid, "w3");
				return a &&
					b &&
					c &&
					startOrder.length === 1 &&
					toGate !== null &&
					agentOf(rt, sid, "TO")?.status === "running" &&
					a.status === "running" &&
					b.status === "queued" &&
					c.status === "queued"
					? true
					: null;
			},
			{ label: "w1 running, w2/w3 queued while TO runs" },
		);
		expect(rt.getSlots()).toEqual({
			running: 2,
			max: 2,
			queued: 2,
			totalAgents: 4,
			sessions: 1,
		});
		expect(startOrder).toEqual(["w1"]);

		// Let TO finish; w2 (FIFO) starts while w1 still runs.
		toGate!.release(res(""));
		await waitFor(
			() => {
				const b = agentOf(rt, sid, "w2");
				const c = agentOf(rt, sid, "w3");
				return startOrder.length === 2 && b?.status === "running" && c?.status === "queued" && agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "w2 starts after TO finishes" },
		);
		expect(startOrder).toEqual(["w1", "w2"]);
		expect(rt.getSlots()).toEqual({
			running: 2,
			max: 2,
			queued: 1,
			totalAgents: 4,
			sessions: 1,
		});

		// Freeing a slot starts w3 (FIFO).
		releases.w1(res("done1"));
		await waitFor(
			() => {
				const c = agentOf(rt, sid, "w3");
				return startOrder.length === 3 && c?.status === "running" ? true : null;
			},
			{ label: "w3 starts after w1 frees a slot" },
		);
		expect(startOrder).toEqual(["w1", "w2", "w3"]);
		expect(rt.getSlots().running).toBe(2);
		expect(rt.getSlots().queued).toBe(0);

		releases.w2(res("done2"));
		releases.w3(res("done3"));
		await waitForQuiet(rt);
		expect(rt.getSlots().running).toBe(0);
		expect(rt.getSlots().queued).toBe(0);

		// TO (layer 0) may always start and can lift total running to max+1, but
		// worker (layer >= 1) concurrency never exceeds max, and queued counts are honest.
		for (const ev of slotEvents) {
			expect(ev.running).toBeLessThanOrEqual(ev.max + 1);
		}
		expect(maxWorkersObserved).toBeLessThanOrEqual(2);

		// Config persisted: a fresh runtime on the same home loads maxAgents=2.
		await rt.shutdown();
		const rt2 = newRuntime(new FakeChat(), { persist: false });
		expect(rt2.getMaxAgents()).toBe(2);
		expect(rt2.getSlots().max).toBe(2);
	}, 15000);

	test("raising maxagents pumps queued agents; max=0 blocks children while TO still responds", async () => {
		const fake = new FakeChat();
		let spawnTwoStarted = false;
		let zeroSpawned = false;
		let zeroAnswered = false;

		fake.on("TO", (ctx) => {
			if (ctx.text.includes("SPAWN_TWO") && !spawnTwoStarted) {
				spawnTwoStarted = true;
				return toolStep([
					["spawn_agent", { name: "a", task: "task a" }],
					["spawn_agent", { name: "b", task: "task b" }],
				]);
			}
			if (ctx.text.includes("ZERO_CAP") && !zeroSpawned && !zeroAnswered) {
				zeroSpawned = true;
				return toolStep([["spawn_agent", { name: "z", task: "task z" }]]);
			}
			if (ctx.text.includes("ZERO_CAP") && zeroSpawned && !zeroAnswered) {
				zeroAnswered = true;
				return res("TO answered");
			}
			return res("");
		});

		const startOrder: string[] = [];
		const releases: Record<string, (r: ChatResult) => void> = {};
		for (const name of ["a", "b"]) {
			fake.on(name, (ctx) => {
				startOrder.push(name);
				const g = gate(ctx.opts.signal);
				releases[name] = g.release;
				return g.promise;
			});
		}
		fake.on("z", () => {
			startOrder.push("z");
			return res("z done");
		});

		const rt = newRuntime(fake, { persist: false });
		await rt.setMaxAgents(1);
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "SPAWN_TWO");

		// With max=1, TO occupies the slot; both children queue. After TO ends, a starts, b stays queued.
		await waitFor(
			() => {
				const a = agentOf(rt, sid, "a");
				const b = agentOf(rt, sid, "b");
				return a?.status === "running" && b?.status === "queued" && agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "a running and b queued with max=1" },
		);
		expect(startOrder).toEqual(["a"]);
		expect(rt.getSlots()).toMatchObject({ running: 1, max: 1, queued: 1 });

		const slotsAfterRaise = await rt.setMaxAgents(3);
		expect(slotsAfterRaise).toMatchObject({ running: 2, max: 3, queued: 0 });
		await waitFor(() => (startOrder.length === 2 ? true : null), { label: "b starts after raising max" });
		expect(startOrder).toEqual(["a", "b"]);
		expect(agentOf(rt, sid, "b")?.status).toBe("running");

		releases.a(res("a done"));
		releases.b(res("b done"));
		await waitForQuiet(rt);

		// max=0 blocks children (queue) but TO still runs and responds.
		await rt.setMaxAgents(0);
		await rt.prompt(sid, "ZERO_CAP");
		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				const z = agentOf(rt, sid, "z");
				return to && to.status === "idle" && to.result === "TO answered" && z && z.status === "queued" ? true : null;
			},
			{ label: "TO answered with max=0 and z queued" },
		);
		expect(rt.getSlots()).toEqual({
			running: 0,
			max: 0,
			queued: 1,
			totalAgents: 4,
			sessions: 1,
		});

		// Raising the cap pumps z.
		await rt.setMaxAgents(1);
		await waitFor(
			() => {
				const z = agentOf(rt, sid, "z");
				return z && z.status === "idle" && z.result === "z done" && startOrder.includes("z") ? true : null;
			},
			{ label: "z starts and completes after raising max from 0" },
		);
		await waitForQuiet(rt);
		expect(rt.getSlots().running).toBe(0);
		expect(rt.getSlots().queued).toBe(0);
	}, 15000);
});

// ===========================================================================
// 5. Messaging rules
// ===========================================================================

describe("messaging rules", () => {
	test("enforces TO contact rules, escalation, round table and self-message errors", async () => {
		const fake = new FakeChat();

		// --- TO ---
		let toStage = 0;
		fake.on("TO", (ctx) => {
			const txt = ctx.text;
			if (txt.includes("BUILD_TREE") && toStage === 0) {
				toStage = 1;
				return toolStep([
					["spawn_agent", { name: "alpha", task: "alpha task" }],
					["spawn_agent", { name: "beta", task: "beta task" }],
				]);
			}
			if (txt.includes("TO_RUN_RULES") && toStage === 1) {
				toStage = 2;
				return toolStep([
					["send_message", { to: "child", message: "TO->child should fail" }],
					["send_message", { to: "alpha", message: "TO->alpha ok" }],
					["send_message", { to: "TO", message: "TO self" }],
					["escalate_to_to", { message: "TO escalate" }],
				]);
			}
			if (txt.includes("CMD_ALPHA") && toStage === 2) {
				toStage = 3;
				return toolStep([["send_message", { to: "alpha", message: "ALPHA_RUN_RULES" }]]);
			}
			return res("");
		});

		// --- alpha (layer 1) ---
		let alphaSpawned = false;
		let alphaRules = false;
		fake.on("alpha", (ctx) => {
			const txt = ctx.text;
			if (!alphaSpawned && txt.includes("alpha task")) {
				alphaSpawned = true;
				return toolStep([
					["spawn_agent", { name: "child", task: "child task" }],
					["spawn_agent", { name: "sibling", task: "sibling task" }],
				]);
			}
			if (alphaSpawned && !alphaRules && txt.includes("ALPHA_RUN_RULES")) {
				alphaRules = true;
				return toolStep([
					["send_message", { to: "TO", message: "alpha->TO ok" }],
					["send_message", { to: "alpha", message: "alpha self" }],
					["escalate_to_to", { message: "alpha escalation" }],
					["send_message", { to: "child", message: "CHILD_RUN_RULES" }],
				]);
			}
			return res("");
		});

		// --- beta (layer 1) -> cousin (layer 2) ---
		let betaSpawned = false;
		fake.on("beta", (ctx) => {
			if (!betaSpawned && ctx.text.includes("beta task")) {
				betaSpawned = true;
				return toolStep([["spawn_agent", { name: "cousin", task: "cousin task" }]]);
			}
			return res("");
		});
		fake.on("sibling", () => res(""));
		fake.on("cousin", () => res(""));
		fake.on("grand", () => res(""));

		// --- child (layer 2) -> grand (layer 3) ---
		let childSpawned = false;
		let childRules = false;
		fake.on("child", (ctx) => {
			const txt = ctx.text;
			if (!childSpawned && txt.includes("child task")) {
				childSpawned = true;
				return toolStep([["spawn_agent", { name: "grand", task: "grand task" }]]);
			}
			if (childSpawned && !childRules && txt.includes("CHILD_RUN_RULES")) {
				childRules = true;
				return toolStep([
					["send_message", { to: "TO", message: "child->TO should fail" }],
					["send_message", { to: "child", message: "child self" }],
					["escalate_to_to", { message: "child escalation to alpha" }],
					["send_message", { to: "sibling", message: "child->sibling ok" }],
					["send_message", { to: "cousin", message: "child->cousin ok" }],
					["send_message", { to: "grand", message: "child->grand ok" }],
				]);
			}
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;

		// Build the tree: TO -> alpha -> {child -> grand, sibling}; TO -> beta -> cousin.
		await rt.prompt(sid, "BUILD_TREE");
		await waitFor(
			() => {
				const sn = snap(rt, sid);
				return sn.agents.length === 7 && sn.agents.every((a) => a.status === "idle") ? sn : null;
			},
			{ label: "messaging tree built and idle" },
		);
		await waitForQuiet(rt);

		const ids = Object.fromEntries(snap(rt, sid).agents.map((a) => [a.name, a.id])) as Record<string, string>;

		// TO rules.
		await rt.prompt(sid, "TO_RUN_RULES");
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, ids.TO));
				return pairs.filter((p) => p.name === "send_message" || p.name === "escalate_to_to").length >= 4 &&
					agentOf(rt, sid, "TO")?.status === "idle"
					? pairs
					: null;
			},
			{ label: "TO rule tool results logged" },
		);
		let toPairs = toolPairs(logsOf(rt, sid, ids.TO));
		const toToChild = findPair(toPairs, "send_message", '"to":"child"')!;
		expect(toToChild).toBeTruthy();
		expect(toToChild.ok).toBe(false);
		expect(toToChild.output).toContain("only message layer 1 agents directly");
		expect(toToChild.output).toMatch(/Relay/i);
		const toToAlpha = findPair(toPairs, "send_message", '"to":"alpha"')!;
		expect(toToAlpha.ok).toBe(true);
		expect(toToAlpha.output).toContain("Message sent to alpha");
		const toSelf = findPair(toPairs, "send_message", '"to":"TO"')!;
		expect(toSelf.ok).toBe(false);
		expect(toSelf.output).toContain("cannot message yourself");
		const toEsc = findPair(toPairs, "escalate_to_to")!;
		expect(toEsc.ok).toBe(false);
		expect(toEsc.output).toContain("already at the top");

		// Alpha rules (woken by TO message).
		await rt.prompt(sid, "CMD_ALPHA");
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, ids.alpha));
				return pairs.filter((p) => p.name === "send_message" || p.name === "escalate_to_to").length >= 4 &&
					agentOf(rt, sid, "alpha")?.status === "idle"
					? pairs
					: null;
			},
			{ label: "alpha rule tool results logged" },
		);
		const alphaPairs = toolPairs(logsOf(rt, sid, ids.alpha));
		const alphaToTo = findPair(alphaPairs, "send_message", '"to":"TO"')!;
		expect(alphaToTo.ok).toBe(true);
		expect(alphaToTo.output).toContain("Message sent to TO");
		const alphaSelf = findPair(alphaPairs, "send_message", '"to":"alpha"')!;
		expect(alphaSelf.ok).toBe(false);
		expect(alphaSelf.output).toContain("cannot message yourself");
		const alphaEsc = findPair(alphaPairs, "escalate_to_to")!;
		expect(alphaEsc.ok).toBe(true);
		expect(alphaEsc.output).toContain("Escalated directly to TO");

		// Child rules (layer 2).
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, ids.child));
				return pairs.filter((p) => p.name === "send_message" || p.name === "escalate_to_to").length >= 6 &&
					agentOf(rt, sid, "child")?.status === "idle"
					? pairs
					: null;
			},
			{ label: "child rule tool results logged" },
		);
		const childPairs = toolPairs(logsOf(rt, sid, ids.child));
		const childToTo = findPair(childPairs, "send_message", '"to":"TO"')!;
		expect(childToTo.ok).toBe(false);
		expect(childToTo.output).toContain("Layer 2 agents cannot message TO directly");
		expect(childToTo.output).toMatch(/escalat/i);
		expect(childToTo.output).toMatch(/layer 1 ancestor/i);

		const childSelf = findPair(childPairs, "send_message", '"to":"child"')!;
		expect(childSelf.ok).toBe(false);
		expect(childSelf.output).toContain("cannot message yourself");

		const childEsc = findPair(childPairs, "escalate_to_to")!;
		expect(childEsc.ok).toBe(true);
		expect(childEsc.output).toContain("layer 1 ancestor alpha");

		for (const target of ["sibling", "cousin", "grand"]) {
			const p = findPair(childPairs, "send_message", `"to":"${target}"`)!;
			expect(p).toBeTruthy();
			expect(p.ok).toBe(true);
			expect(p.output).toContain(`Message sent to ${target}`);
		}

		// Escalations arrive as inbox wire messages on the right ancestors.
		const wire = snap(rt, sid).wire;
		expect(
			wire.some(
				(w) =>
					w.fromName === "child" &&
					w.toName === "alpha" &&
					w.kind === "escalation" &&
					w.preview.includes("child escalation to alpha"),
			),
		).toBe(true);
		expect(
			wire.some(
				(w) =>
					w.fromName === "alpha" &&
					w.toName === "TO" &&
					w.kind === "escalation" &&
					w.preview.includes("alpha escalation"),
			),
		).toBe(true);
		expect(wire.some((w) => w.fromName === "child" && w.toName === "TO")).toBe(false);
		await waitFor(
			() =>
				logsOf(rt, sid, ids.alpha).some(
					(l) => l.type === "message_in" && l.from === "child" && l.text.includes("child escalation to alpha"),
				)
					? true
					: null,
			{ label: "alpha receives child escalation" },
		);
		await waitFor(
			() =>
				logsOf(rt, sid, ids.TO).some(
					(l) => l.type === "message_in" && l.from === "alpha" && l.text.includes("alpha escalation"),
				)
					? true
					: null,
			{ label: "TO receives alpha escalation" },
		);
		await waitForQuiet(rt);
	}, 15000);

	test("delivers messages sent to a running agent at its next LLM step as <message> blocks", async () => {
		const fake = new FakeChat();
		let toStage = 0;
		let workerGate: ReturnType<typeof gate> | null = null;

		fake.on("TO", (ctx) => {
			if (toStage === 0 && ctx.text.includes("SPAWN_WORKER")) {
				toStage = 1;
				return toolStep([["spawn_agent", { name: "worker", task: "worker task" }]]);
			}
			if (toStage === 1 && ctx.text.includes("PING_RUNNING")) {
				toStage = 2;
				return toolStep([["send_message", { to: "worker", message: "secret-ping" }]]);
			}
			return res("");
		});
		let workerCalls = 0;
		fake.on("worker", (ctx) => {
			workerCalls++;
			if (workerCalls === 1) {
				workerGate = gate(ctx.opts.signal);
				return workerGate.promise;
			}
			return res("second done");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const ids = { TO: s.session.rootAgentId };
		await rt.prompt(sid, "SPAWN_WORKER");

		await waitFor(
			() => {
				const w = agentOf(rt, sid, "worker");
				return w?.status === "running" && workerGate !== null && workerCalls === 1 ? w : null;
			},
			{ label: "worker running and blocked in first LLM call" },
		);

		await rt.prompt(sid, "PING_RUNNING");
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, ids.TO));
				const p = findPair(pairs, "send_message", '"to":"worker"');
				return p ? p : null;
			},
			{ label: "TO send_message to running worker executed" },
		);
		const sendPair = findPair(toolPairs(logsOf(rt, sid, ids.TO)), "send_message", '"to":"worker"')!;
		expect(sendPair.ok).toBe(true);
		expect(sendPair.output).toContain("running and will see your message at its next step");

		// Let the first worker call finish; pending input must trigger a next step with the message.
		workerGate!.release(res("first done"));
		await waitFor(
			() => {
				const w = agentOf(rt, sid, "worker");
				return w?.status === "idle" && w.result === "second done" && w.turns === 2 ? w : null;
			},
			{ label: "worker processes pinged message in second step" },
		);

		const workerCallsSeen = fake.calls.filter((c) => c.agentName === "worker");
		expect(workerCallsSeen.length).toBe(2);
		const secondMessages = workerCallsSeen[1].messages;
		const msg = secondMessages.find(
			(m) => m.role === "user" && (m as { content: string }).content.includes('<message from="TO"'),
		) as { content: string } | undefined;
		expect(msg).toBeTruthy();
		expect(msg!.content).toContain('kind="message"');
		expect(msg!.content).toContain("secret-ping");
		expect(logsOf(rt, sid, ids.TO).length).toBeGreaterThan(0);
		await waitForQuiet(rt);
	});

	test("wakes an idle agent when it receives a message", async () => {
		const fake = new FakeChat();
		let toStage = 0;
		let spawned = false;
		fake.on("TO", (ctx) => {
			if (!spawned && ctx.text.includes("SPAWN_IDLE")) {
				spawned = true;
				return toolStep([["spawn_agent", { name: "idleworker", task: "idle task" }]]);
			}
			if (spawned && toStage === 0 && ctx.text.includes("WAKE_IT")) {
				toStage = 1;
				return toolStep([["send_message", { to: "idleworker", message: "wake-up" }]]);
			}
			return res("");
		});
		fake.on("idleworker", (ctx) => {
			if (ctx.text.includes("wake-up")) return res("WOKEN");
			return res("ready");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "SPAWN_IDLE");
		await waitFor(
			() => {
				const w = agentOf(rt, sid, "idleworker");
				return w?.status === "idle" && w.result === "ready" && agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "idleworker finished initial run" },
		);
		await waitForQuiet(rt);
		const before = agentOf(rt, sid, "idleworker")!;
		expect(before.runs).toBe(1);

		await rt.prompt(sid, "WAKE_IT");
		await waitFor(
			() => {
				const w = agentOf(rt, sid, "idleworker");
				return w && w.runs >= 2 && w.status === "idle" && w.result === "WOKEN" ? w : null;
			},
			{ label: "idleworker woken by message" },
		);
		const calls = fake.calls.filter((c) => c.agentName === "idleworker");
		expect(calls.length).toBe(2);
		expect(
			calls[1].messages.some(
				(m) => m.role === "user" && (m as { content: string }).content.includes('<message from="TO"') && (m as { content: string }).content.includes("wake-up"),
			),
		).toBe(true);
		await waitForQuiet(rt);
	});
});

// ===========================================================================
// 6. Tools
// ===========================================================================

describe("tool permissions and custom tools", () => {
	test.skipIf(process.platform === "win32" && !Bun.which("bash"))(
		"layer 1 can create a skill and custom tool; the tool appears in next-step defs and executes",
		async () => {
		const fake = new FakeChat();
		let toSpawned = false;
		fake.on("TO", (ctx) => {
			if (!toSpawned && ctx.text.includes("CREATE_AS_L1")) {
				toSpawned = true;
				return toolStep([["spawn_agent", { name: "lead", task: "lead create task" }]]);
			}
			return res("");
		});

		let leadStep = 0;
		let toolsAtStep2: string[] = [];
		let systemAtStep2 = "";
		fake.on("lead", (ctx) => {
			leadStep++;
			if (leadStep === 1) {
				return toolStep([
					["create_skill", { name: "demo-skill", description: "demo desc", instructions: "Use demo carefully." }],
					[
						"create_tool",
						{
							name: "greet_tool",
							description: "greets someone",
							parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] },
							script: `printf 'GREET:%s' "$INCEPTION_TOOL_ARGS"`,
							interpreter: "bash",
						},
					],
				]);
			}
			if (leadStep === 2) {
				toolsAtStep2 = ctx.toolNames;
				systemAtStep2 = ctx.system;
				return toolStep([["greet_tool", { who: "lead" }]]);
			}
			if (leadStep === 3) return res("lead done");
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "CREATE_AS_L1");

		await waitFor(
			() => {
				const lead = agentOf(rt, sid, "lead");
				if (!lead) return null;
				const pairs = toolPairs(logsOf(rt, sid, lead.id));
				return lead.status === "idle" && lead.result === "lead done" && pairs.some((p) => p.name === "greet_tool")
					? pairs
					: null;
			},
			{ label: "lead created skill/tool and executed custom tool" },
		);

		const lead = agentOf(rt, sid, "lead")!;
		const pairs = toolPairs(logsOf(rt, sid, lead.id));
		const skillPair = findPair(pairs, "create_skill")!;
		expect(skillPair.ok).toBe(true);
		expect(skillPair.output).toContain('Created skill "demo-skill"');
		const toolCreatePair = findPair(pairs, "create_tool")!;
		expect(toolCreatePair.ok).toBe(true);
		expect(toolCreatePair.output).toContain('Created custom tool "greet_tool"');
		const greetPair = findPair(pairs, "greet_tool")!;
		expect(greetPair).toBeTruthy();
		expect(greetPair.ok).toBe(true);
		expect(greetPair.output).toContain('GREET:{"who":"lead"}');

		expect(toolsAtStep2).toContain("greet_tool");
		expect(toolsAtStep2).toContain("create_skill");
		expect(toolsAtStep2).toContain("create_tool");
		expect(systemAtStep2).toContain("demo-skill");
		expect(systemAtStep2).toContain("demo desc");

		expect(existsSync(join(testHome, "skills", "demo-skill", "SKILL.md"))).toBe(true);
		expect(existsSync(join(testHome, "tools", "greet_tool.sh"))).toBe(true);
		expect(existsSync(join(testHome, "tools", "greet_tool.json"))).toBe(true);
		await waitForQuiet(rt);
	},
		15000,
	);

	test("layer 2 cannot create skills/tools or touch MD files; layer 1 cannot touch MD files", async () => {
		const fake = new FakeChat();
		let toSpawned = false;
		fake.on("TO", (ctx) => {
			if (!toSpawned && ctx.text.includes("PERM_TEST")) {
				toSpawned = true;
				return toolStep([["spawn_agent", { name: "lead", task: "lead perm task" }]]);
			}
			return res("");
		});

		let leadStep = 0;
		let leadTools: string[] = [];
		fake.on("lead", (ctx) => {
			leadStep++;
			if (leadStep === 1) {
				leadTools = ctx.toolNames;
				return toolStep([
					["update_agent_md", { file: "layer.md", content: "HACKED BY LEAD" }],
					["read_agent_md", { file: "layer.md" }],
					["create_skill", { name: "lead-skill", description: "ok", instructions: "ok" }],
					["create_tool", { name: "lead_tool", description: "ok", parameters: { type: "object", properties: {} }, script: "echo ok" }],
				]);
			}
			if (leadStep === 2) return toolStep([["spawn_agent", { name: "deep", task: "deep perm task" }]]);
			return res("");
		});

		let deepTools: string[] = [];
		let deepStep = 0;
		fake.on("deep", (ctx) => {
			deepStep++;
			if (deepStep === 1) {
				deepTools = ctx.toolNames;
				return toolStep([
					["create_skill", { name: "deep-skill", description: "nope", instructions: "nope" }],
					["create_tool", { name: "deep_tool", description: "nope", parameters: { type: "object", properties: {} }, script: "echo nope" }],
					["update_agent_md", { file: "layer.md", content: "HACKED BY DEEP" }],
					["read_agent_md", { file: "layer.md" }],
				]);
			}
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "PERM_TEST");

		await waitFor(
			() => {
				const lead = agentOf(rt, sid, "lead");
				const deep = agentOf(rt, sid, "deep");
				if (!lead || !deep) return null;
				const lp = toolPairs(logsOf(rt, sid, lead.id));
				const dp = toolPairs(logsOf(rt, sid, deep.id));
				return lp.length >= 5 && dp.length >= 4 && lead.status === "idle" && deep.status === "idle"
					? { lp, dp }
					: null;
			},
			{ label: "lead and deep permission calls completed" },
		);

		const leadId = agentOf(rt, sid, "lead")!.id;
		const deepId = agentOf(rt, sid, "deep")!.id;
		const lp = toolPairs(logsOf(rt, sid, leadId));
		const dp = toolPairs(logsOf(rt, sid, deepId));

		// Lead: MD edits/reads fail, skill/tool creation succeeds.
		for (const name of ["update_agent_md", "read_agent_md"]) {
			const p = findPair(lp, name)!;
			expect(p.ok).toBe(false);
			expect(p.output).toMatch(/Only TO may/i);
		}
		expect(findPair(lp, "create_skill")!.ok).toBe(true);
		expect(findPair(lp, "create_tool")!.ok).toBe(true);
		expect(leadTools).toContain("create_skill");
		expect(leadTools).toContain("create_tool");
		expect(leadTools).not.toContain("update_agent_md");
		expect(leadTools).not.toContain("read_agent_md");

		// Deep (layer 2): all four fail and are not in its tool defs.
		for (const name of ["create_skill", "create_tool", "update_agent_md", "read_agent_md"]) {
			const p = findPair(dp, name)!;
			expect(p).toBeTruthy();
			expect(p.ok).toBe(false);
			expect(p.output).toMatch(/^Error:/);
			expect(deepTools).not.toContain(name);
		}
		expect(findPair(dp, "create_skill")!.output).toContain("Only TO and layer 1 agents may create skills");
		expect(findPair(dp, "create_tool")!.output).toContain("Only TO and layer 1 agents may create tools");
		expect(findPair(dp, "update_agent_md")!.output).toContain("Only TO may update");
		expect(findPair(dp, "read_agent_md")!.output).toContain("Only TO may read");

		// Prompt file was not modified by the failed calls.
		const layerMd = readFileSync(join(testHome, "prompts", "layer.md"), "utf8");
		expect(layerMd).not.toContain("HACKED");
		await waitForQuiet(rt);
	}, 15000);

	test("TO updating layer.md changes the compose prompt for an existing layer2 agent's next step", async () => {
		const fake = new FakeChat();
		const MARKER = "CUSTOM_LAYER_PROMPT_MARKER_42_unique";

		let toSpawned = false;
		let toUpdated = false;
		fake.on("TO", (ctx) => {
			const txt = ctx.text;
			if (!toSpawned && txt.includes("SETUP_MD")) {
				toSpawned = true;
				return toolStep([["spawn_agent", { name: "lead", task: "lead md task" }]]);
			}
			if (toSpawned && !toUpdated && txt.includes("UPDATE_MD")) {
				toUpdated = true;
				return toolStep([
					["update_agent_md", { file: "layer.md", content: `# ${MARKER}\nBe terse and precise.` }],
					["read_agent_md", { file: "layer.md" }],
					["send_message", { to: "lead", message: "WAKE_DEEP" }],
				]);
			}
			return res("");
		});

		let leadSpawned = false;
		let leadRelayed = false;
		fake.on("lead", (ctx) => {
			const txt = ctx.text;
			if (!leadSpawned && txt.includes("lead md task")) {
				leadSpawned = true;
				return toolStep([["spawn_agent", { name: "deep", task: "deep md task" }]]);
			}
			if (leadSpawned && !leadRelayed && txt.includes("WAKE_DEEP")) {
				leadRelayed = true;
				return toolStep([["send_message", { to: "deep", message: "MD_WAKE" }]]);
			}
			return res("");
		});

		const deepCalls: FakeCall[] = [];
		fake.on("deep", (ctx) => {
			deepCalls.push(ctx);
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "SETUP_MD");

		await waitFor(
			() => {
				const deep = agentOf(rt, sid, "deep");
				return deep && deepCalls.length >= 1 && deep.status === "idle" && agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "deep completed first run with default layer.md" },
		);
		await waitForQuiet(rt);
		expect(deepCalls[0].system).not.toContain(MARKER);

		await rt.prompt(sid, "UPDATE_MD");
		await waitFor(
			() => {
				const deep = agentOf(rt, sid, "deep");
				return deep && deepCalls.length >= 2 && deep.status === "idle" ? true : null;
			},
			{ label: "deep completed next step after layer.md update" },
		);

		expect(deepCalls[1].system).toContain(MARKER);
		expect(deepCalls[1].system).toContain("Be terse and precise.");
		expect(
			deepCalls[1].messages.some(
				(m) => m.role === "user" && (m as { content: string }).content.includes("MD_WAKE"),
			),
		).toBe(true);

		const rootId = s.session.rootAgentId;
		const toPairs = toolPairs(logsOf(rt, sid, rootId));
		const upd = findPair(toPairs, "update_agent_md")!;
		expect(upd.ok).toBe(true);
		expect(upd.output).toContain("Updated");
		const read = findPair(toPairs, "read_agent_md")!;
		expect(read.ok).toBe(true);
		expect(read.output).toContain("--- layer.md ---");
		expect(read.output).toContain(MARKER);
		expect(findPair(toPairs, "send_message", '"to":"lead"')!.ok).toBe(true);
		expect(readFileSync(join(testHome, "prompts", "layer.md"), "utf8")).toContain(MARKER);
		await waitForQuiet(rt);
	}, 15000);
});

// ===========================================================================
// 7. wait_for_agents
// ===========================================================================

describe("wait_for_agents", () => {
	test("waits for children completion and returns their statuses/results", async () => {
		const fake = new FakeChat();
		let spawned = false;
		let waited = false;
		fake.on("TO", (ctx) => {
			const txt = ctx.text;
			if (!spawned && txt.includes("SPAWN_FOR_WAIT")) {
				spawned = true;
				return toolStep([
					["spawn_agent", { name: "fast", task: "fast task" }],
					["spawn_agent", { name: "slower", task: "slower task" }],
				]);
			}
			if (spawned && !waited && txt.includes("WAIT_NOW")) {
				waited = true;
				return toolStep([["wait_for_agents", { timeout_ms: 1000 }]]);
			}
			return res(waited ? "WAIT_REPORTED" : "");
		});
		fake.on("fast", async () => {
			await Bun.sleep(10);
			return res("FAST_RESULT");
		});
		fake.on("slower", async () => {
			await Bun.sleep(30);
			return res("SLOWER_RESULT");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "SPAWN_FOR_WAIT");

		await waitFor(
			() => {
				const fast = agentOf(rt, sid, "fast");
				const slower = agentOf(rt, sid, "slower");
				return fast &&
					slower &&
					fast.status === "idle" &&
					fast.result === "FAST_RESULT" &&
					slower.status === "idle" &&
					slower.result === "SLOWER_RESULT" &&
					agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "both children finished" },
		);
		await waitForQuiet(rt);

		await rt.prompt(sid, "WAIT_NOW");
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, s.session.rootAgentId));
				return pairs.some((p) => p.name === "wait_for_agents") && agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "wait_for_agents completed" },
		);

		const pairs = toolPairs(logsOf(rt, sid, s.session.rootAgentId));
		const wait = findPair(pairs, "wait_for_agents")!;
		expect(wait.ok).toBe(true);
		expect(wait.output).toContain("all targets settled");
		expect(wait.output).toContain("fast");
		expect(wait.output).toContain("FAST_RESULT");
		expect(wait.output).toContain("slower");
		expect(wait.output).toContain("SLOWER_RESULT");
		expect(wait.output).not.toContain("timed out");
		await waitForQuiet(rt);
	}, 15000);

	test("returns early with a note when a message arrives while waiting", async () => {
		const fake = new FakeChat();
		let phase = 0;
		fake.on("TO", (ctx) => {
			const txt = ctx.text;
			if (txt.includes("SETUP_EARLY") && phase === 0) {
				phase = 1;
				return toolStep([
					["spawn_agent", { name: "slow", task: "slow task" }],
					["spawn_agent", { name: "messenger", task: "messenger task" }],
				]);
			}
			if (phase === 1 && txt.includes("WAIT_EARLY")) {
				phase = 2;
				return toolStep([
					["send_message", { to: "messenger", message: "PING_NOW" }],
					["wait_for_agents", { targets: ["slow"], timeout_ms: 2000 }],
				]);
			}
			return res("");
		});
		let slowStarted = false;
		fake.on("slow", (ctx) => {
			slowStarted = true;
			return blockUntilAbort(ctx.opts.signal);
		});
		let pinged = false;
		fake.on("messenger", async (ctx) => {
			if (!pinged && ctx.text.includes("PING_NOW")) {
				pinged = true;
				await Bun.sleep(60);
				return toolStep([["send_message", { to: "TO", message: "hello from messenger" }]]);
			}
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "SETUP_EARLY");

		await waitFor(
			() => {
				const slow = agentOf(rt, sid, "slow");
				const messenger = agentOf(rt, sid, "messenger");
				return slowStarted &&
					slow &&
					slow.status === "running" &&
					messenger &&
					messenger.status === "idle" &&
					agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "slow running, messenger idle" },
		);
		await waitForQuietExpect(rt, ["slow"]);

		const started = Date.now();
		await rt.prompt(sid, "WAIT_EARLY");
		await waitFor(
			() => {
				const p = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents");
				return p ? p : null;
			},
			{ label: "wait_for_agents returned early" },
		);
		const elapsed = Date.now() - started;
		const wait = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents")!;
		expect(wait.ok).toBe(true);
		expect(wait.output).toContain("Wait finished:");
		expect(wait.output).toMatch(/new message\(s\) arrived in your inbox/);
		expect(wait.output).not.toContain("timed out");
		expect(wait.output).toContain("slow");
		expect(elapsed).toBeLessThan(1800);
		expect(agentOf(rt, sid, "slow")?.status).toBe("running");

		// Message is delivered to TO at its next LLM step after the wait tool returns.
		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to?.status === "idle" && agentOf(rt, sid, "slow")?.status === "running" ? true : null;
			},
			{ label: "TO idle after early wait, slow still running" },
		);
		await waitFor(
			() =>
				fake.calls.some(
					(c) =>
						c.agentName === "TO" &&
						c.text.includes("WAIT_EARLY") &&
						c.messages.some(
							(m) =>
								m.role === "user" &&
								(m as { content: string }).content.includes('<message from="messenger"') &&
								(m as { content: string }).content.includes("hello from messenger"),
						),
				)
					? true
					: null,
			{ label: "TO received messenger message after wait" },
		);

		await rt.cancelAgent(sid, "slow");
		await waitFor(() => (agentOf(rt, sid, "slow")?.status === "cancelled" && rt.getSlots().running === 0 ? true : null), {
			label: "slow cancelled and slot released",
		});
	}, 15000);

	test("times out with a note when a child is still working", async () => {
		const fake = new FakeChat();
		let phase = 0;
		fake.on("TO", (ctx) => {
			const txt = ctx.text;
			if (txt.includes("SETUP_TIMEOUT") && phase === 0) {
				phase = 1;
				return toolStep([["spawn_agent", { name: "slow", task: "slow timeout task" }]]);
			}
			if (phase === 1 && txt.includes("WAIT_TIMEOUT")) {
				phase = 2;
				return toolStep([["wait_for_agents", { targets: ["slow"], timeout_ms: 100 }]]);
			}
			return res("");
		});
		let slowStarted = false;
		fake.on("slow", (ctx) => {
			slowStarted = true;
			return blockUntilAbort(ctx.opts.signal);
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "SETUP_TIMEOUT");
		await waitFor(
			() => {
				const slow = agentOf(rt, sid, "slow");
				return slowStarted && slow?.status === "running" && agentOf(rt, sid, "TO")?.status === "idle" ? true : null;
			},
			{ label: "slow running before timeout test" },
		);
		await waitForQuietExpect(rt, ["slow"]);

		const started = Date.now();
		await rt.prompt(sid, "WAIT_TIMEOUT");
		await waitFor(
			() => {
				const p = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents");
				return p ? p : null;
			},
			{ label: "wait_for_agents timed out" },
		);
		const elapsed = Date.now() - started;
		const wait = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents")!;
		expect(wait.ok).toBe(true);
		expect(wait.output).toContain("Wait finished:");
		expect(wait.output).toMatch(/timed out after \d+ms; some agents are still working/);
		expect(wait.output).toContain("slow");
		expect(wait.output).toContain("running");
		expect(elapsed).toBeGreaterThanOrEqual(100);
		expect(elapsed).toBeLessThan(1500);
		expect(agentOf(rt, sid, "slow")?.status).toBe("running");

		await rt.cancelAgent(sid, "slow");
		await waitFor(() => (agentOf(rt, sid, "slow")?.status === "cancelled" && rt.getSlots().running === 0 ? true : null), {
			label: "slow cancelled",
		});
	}, 15000);
});

/** Wait until no agents other than the named ones are running/queued. */
async function waitForQuietExpect(rt: InceptionRuntime, allowedRunning: string[], timeoutMs = 8000): Promise<void> {
	await waitFor(
		() => {
			const s = rt.getSlots();
			if (s.queued !== 0) return false;
			return s.running === allowedRunning.length;
		},
		{ timeoutMs, label: "expected running set" },
	);
}

// ===========================================================================
// 8. cancelAgent
// ===========================================================================

describe("cancelAgent", () => {
	test("cancels a running child, releases its slot, and cancels descendants when subtree=true", async () => {
		const fake = new FakeChat();
		let phase = 0;
		fake.on("TO", (ctx) => {
			const txt = ctx.text;
			if (txt.includes("CANCEL_SETUP") && phase === 0) {
				phase = 1;
				return toolStep([["spawn_agent", { name: "parent", task: "parent task" }]]);
			}
			if (txt.includes("SUBTREE_SETUP") && phase === 1) {
				phase = 2;
				return toolStep([["spawn_agent", { name: "parent2", task: "parent2 task" }]]);
			}
			return res("");
		});

		let parentSpawned = false;
		let parentBlocking = false;
		fake.on("parent", (ctx) => {
			if (!parentSpawned) {
				parentSpawned = true;
				return toolStep([["spawn_agent", { name: "kid", task: "kid task" }]]);
			}
			parentBlocking = true;
			return blockUntilAbort(ctx.opts.signal);
		});
		let kidStarted = false;
		fake.on("kid", (ctx) => {
			kidStarted = true;
			return blockUntilAbort(ctx.opts.signal);
		});

		let p2Spawned = false;
		let p2Blocking = false;
		fake.on("parent2", (ctx) => {
			if (!p2Spawned) {
				p2Spawned = true;
				return toolStep([["spawn_agent", { name: "kid2", task: "kid2 task" }]]);
			}
			p2Blocking = true;
			return blockUntilAbort(ctx.opts.signal);
		});
		let kid2Started = false;
		fake.on("kid2", (ctx) => {
			kid2Started = true;
			return blockUntilAbort(ctx.opts.signal);
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "CANCEL_SETUP");

		await waitFor(
			() => {
				const parent = agentOf(rt, sid, "parent");
				const kid = agentOf(rt, sid, "kid");
				return parentSpawned &&
					parentBlocking &&
					kidStarted &&
					parent?.status === "running" &&
					kid?.status === "running" &&
					agentOf(rt, sid, "TO")?.status === "idle" &&
					rt.getSlots().running === 2
					? true
					: null;
			},
			{ label: "parent and kid both running" },
		);

		// Non-subtree cancel: only the parent is cancelled; kid keeps running.
		const c1 = await rt.cancelAgent(sid, "parent", false);
		expect(c1.ok).toBe(true);
		expect(c1.cancelled).toEqual(["parent"]);
		await waitFor(
			() =>
				agentOf(rt, sid, "parent")?.status === "cancelled" &&
				rt.getSlots().running === 1 &&
				agentOf(rt, sid, "kid")?.status === "running"
					? true
					: null,
			{ label: "parent cancelled, kid still running, slot released" },
		);
		expect(rt.getSlots().queued).toBe(0);

		const c2 = await rt.cancelAgent(sid, "kid");
		expect(c2.ok).toBe(true);
		expect(c2.cancelled).toEqual(["kid"]);
		await waitFor(
			() => (agentOf(rt, sid, "kid")?.status === "cancelled" && rt.getSlots().running === 0 ? true : null),
			{ label: "kid cancelled and slots free" },
		);

		// Subtree cancel: parent2 and kid2 both cancelled.
		await rt.prompt(sid, "SUBTREE_SETUP");
		await waitFor(
			() => {
				const p2 = agentOf(rt, sid, "parent2");
				const k2 = agentOf(rt, sid, "kid2");
				return p2Spawned &&
					p2Blocking &&
					kid2Started &&
					p2?.status === "running" &&
					k2?.status === "running" &&
					agentOf(rt, sid, "TO")?.status === "idle" &&
					rt.getSlots().running === 2
					? true
					: null;
			},
			{ label: "parent2 and kid2 both running" },
		);
		const c3 = await rt.cancelAgent(sid, "parent2", true);
		expect(c3.ok).toBe(true);
		expect([...(c3.cancelled ?? [])].sort()).toEqual(["kid2", "parent2"]);
		await waitFor(
			() =>
				agentOf(rt, sid, "parent2")?.status === "cancelled" &&
				agentOf(rt, sid, "kid2")?.status === "cancelled" &&
				rt.getSlots().running === 0 &&
				rt.getSlots().queued === 0
					? true
					: null,
			{ label: "subtree cancelled and slots free" },
		);
	}, 15000);

	test("cancelling TO interrupts only the current run and leaves TO usable", async () => {
		const fake = new FakeChat();
		let blocked = false;
		fake.on("TO", (ctx) => {
			if (ctx.text.includes("BLOCK_TO") && !blocked) {
				blocked = true;
				return blockUntilAbort(ctx.opts.signal);
			}
			if (ctx.text.includes("AFTER_INTERRUPT")) return res("TO works again");
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "BLOCK_TO");

		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to?.status === "running" && blocked ? true : null;
			},
			{ label: "TO blocked in current run" },
		);

		const result = await rt.cancelAgent(sid, "TO");
		expect(result.ok).toBe(true);
		expect(result.cancelled).toEqual(["TO"]);

		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to?.status === "idle" && rt.getSlots().running === 0 ? to : null;
			},
			{ label: "TO interrupted and idle" },
		);
		const toAfter = agentOf(rt, sid, "TO")!;
		expect(toAfter.status).toBe("idle");
		expect(toAfter.status).not.toBe("cancelled");
		expect(toAfter.error).toBeNull();
		expect(logsOf(rt, sid, rootId).some((l) => l.type === "info" && l.text.includes("Run interrupted."))).toBe(true);

		// TO remains usable for another prompt.
		await rt.prompt(sid, "AFTER_INTERRUPT");
		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to?.status === "idle" && to.result === "TO works again" && to.turns >= 1 && rt.getSlots().running === 0
					? to
					: null;
			},
			{ label: "TO handles prompt after interrupt" },
		);
		expect(logsOf(rt, sid, rootId).some((l) => l.type === "assistant" && l.text === "TO works again")).toBe(true);
		await waitForQuiet(rt);
	}, 15000);
});

// ===========================================================================
// 9. Persistence
// ===========================================================================

describe("persistence", () => {
	test("persists agents/logs/wire/messages across a new runtime and can prompt the restored session", async () => {
		const fake1 = new FakeChat();
		let spawned = false;
		let acked = false;
		fake1.on("TO", (ctx) => {
			const txt = ctx.text;
			if (txt.includes("remember this") && !spawned) {
				spawned = true;
				return toolStep([["spawn_agent", { name: "worker", task: "worker persist task" }]]);
			}
			if (txt.includes('<message from="worker"') && !acked) {
				acked = true;
				return res("TO ack result");
			}
			return res("first done");
		});
		fake1.on("worker", () => res("WORKER_PERSIST_RESULT"));

		const rt1 = newRuntime(fake1, { persist: true });
		const s = await rt1.createSession({ cwd: testHome, title: "Persist Me" });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt1.prompt(sid, "remember this");

		await waitFor(
			() => {
				const to = agentOf(rt1, sid, "TO");
				const worker = agentOf(rt1, sid, "worker");
				const sn = snap(rt1, sid);
				return to &&
					to.status === "idle" &&
					to.result === "TO ack result" &&
					worker &&
					worker.status === "idle" &&
					worker.result === "WORKER_PERSIST_RESULT" &&
					sn.wire.some((w) => w.fromName === "worker" && w.toName === "TO" && w.kind === "result") &&
					rt1.getSlots().running === 0
					? { to, worker }
					: null;
			},
			{ label: "runtime1 persisted activity completed" },
		);

		await rt1.flush();
		// Session file exists and is valid JSON.
		const sessionFile = join(testHome, "sessions", `${sid}.json`);
		expect(existsSync(sessionFile)).toBe(true);
		const onDisk = JSON.parse(readFileSync(sessionFile, "utf8"));
		expect(onDisk.version).toBe(1);
		expect(onDisk.session.id).toBe(sid);

		await rt1.shutdown();

		// New runtime on the same home with a fresh fake chatFn.
		const fake2 = new FakeChat();
		fake2.on("TO", () => res("resumed response"));
		const rt2 = newRuntime(fake2, { persist: true });
		const sn2 = rt2.attachSnapshot(sid);
		expect(sn2).toBeTruthy();
		expect(sn2!.session.title).toBe("Persist Me");
		expect(sn2!.agents.map((a) => a.name).sort()).toEqual(["TO", "worker"]);
		for (const a of sn2!.agents) {
			expect(a.status).toBe("idle");
			expect(a.inboxCount).toBe(0);
		}
		expect(sn2!.slots.running).toBe(0);
		expect(sn2!.slots.queued).toBe(0);
		expect(sn2!.slots.totalAgents).toBe(2);
		expect(sn2!.logs[rootId].some((l) => l.type === "user" && l.text === "remember this")).toBe(true);
		expect(sn2!.logs[rootId].some((l) => l.type === "assistant" && l.text === "TO ack result")).toBe(true);
		const worker = sn2!.agents.find((a) => a.name === "worker")!;
		expect(sn2!.logs[worker.id].some((l) => l.type === "assistant" && l.text === "WORKER_PERSIST_RESULT")).toBe(true);
		expect(sn2!.wire.some((w) => w.fromName === "worker" && w.toName === "TO" && w.kind === "result")).toBe(true);
		expect(fake2.calls.length).toBe(0);

		// Prompt the existing session in the restored runtime.
		const p = await rt2.prompt(sid, "again");
		expect(p).toEqual({ ok: true });
		await waitFor(
			() => {
				const to = agentOf(rt2, sid, "TO");
				return to?.status === "idle" && to.result === "resumed response" && rt2.getSlots().running === 0 ? to : null;
			},
			{ label: "restored TO responds to new prompt" },
		);
		expect(fake2.calls.length).toBe(1);
		const firstCall = fake2.calls[0];
		expect(firstCall.messages.some((m) => m.role === "user" && (m as { content: string }).content === "remember this")).toBe(true);
		expect(firstCall.messages.some((m) => m.role === "user" && (m as { content: string }).content === "again")).toBe(true);
		expect(sn2!.session.title).toBe("Persist Me");
		await waitForQuiet(rt2);
	}, 15000);

	test("normalizes persisted running/queued statuses to idle on reload", async () => {
		const fake1 = new FakeChat();
		let phase = 0;
		fake1.on("TO", (ctx) => {
			if (ctx.text.includes("START_STUCK") && phase === 0) {
				phase = 1;
				return toolStep([
					["spawn_agent", { name: "stuck1", task: "stuck task 1" }],
					["spawn_agent", { name: "stuck2", task: "stuck task 2" }],
				]);
			}
			return res("");
		});
		let stuck1Started = false;
		fake1.on("stuck1", (ctx) => {
			stuck1Started = true;
			return blockUntilAbort(ctx.opts.signal);
		});
		let stuck2Started = false;
		fake1.on("stuck2", (ctx) => {
			stuck2Started = true;
			return blockUntilAbort(ctx.opts.signal);
		});

		const rt1 = newRuntime(fake1, { persist: true });
		await rt1.setMaxAgents(1);
		const s = await rt1.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt1.prompt(sid, "START_STUCK");

		// With max=1 and TO running, both children queue; after TO ends, stuck1 runs and stuck2 stays queued.
		await waitFor(
			() => {
				const a = agentOf(rt1, sid, "stuck1");
				const b = agentOf(rt1, sid, "stuck2");
				return stuck1Started &&
					!stuck2Started &&
					a?.status === "running" &&
					b?.status === "queued" &&
					agentOf(rt1, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "stuck1 running and stuck2 queued before flush" },
		);
		await rt1.flush();

		const sessionFile = join(testHome, "sessions", `${sid}.json`);
		const onDisk = JSON.parse(readFileSync(sessionFile, "utf8"));
		const diskStuck1 = onDisk.agents.find((a: any) => a.def.name === "stuck1");
		const diskStuck2 = onDisk.agents.find((a: any) => a.def.name === "stuck2");
		expect(diskStuck1.def.status).toBe("running");
		expect(diskStuck2.def.status).toBe("queued");

		// Construct a new runtime while the old one still has the agents running.
		const fake2 = new FakeChat();
		fake2.on("TO", () => res("resumed after normalize"));
		const rt2 = newRuntime(fake2, { persist: true });
		const sn2 = rt2.attachSnapshot(sid)!;
		expect(sn2).toBeTruthy();
		const statuses = Object.fromEntries(sn2.agents.map((a) => [a.name, a.status]));
		expect(statuses).toEqual({ TO: "idle", stuck1: "idle", stuck2: "idle" });
		expect(sn2.slots.running).toBe(0);
		expect(sn2.slots.queued).toBe(0);

		await rt1.shutdown();

		// Restored runtime can still prompt and work.
		await rt2.prompt(sid, "resume");
		await waitFor(
			() => {
				const to = agentOf(rt2, sid, "TO");
				return to?.status === "idle" && to.result === "resumed after normalize" && rt2.getSlots().running === 0
					? true
					: null;
			},
			{ label: "restored runtime prompts after normalization" },
		);
		await waitForQuiet(rt2);
	}, 15000);

	test("sanitizes dangling assistant tool_calls on load with synthetic tool results", async () => {
		const fake1 = new FakeChat();
		fake1.on("TO", () => res("hi"));
		const rt1 = newRuntime(fake1, { persist: true });
		const s = await rt1.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt1.prompt(sid, "hello");
		await waitFor(
			() => {
				const to = agentOf(rt1, sid, "TO");
				return to?.status === "idle" && to.result === "hi" && rt1.getSlots().running === 0 ? true : null;
			},
			{ label: "initial run finished" },
		);
		await rt1.flush();
		await rt1.shutdown();

		// Simulate a daemon crash after the assistant emitted tool_calls but before tool results were persisted.
		const sessionFile = join(testHome, "sessions", `${sid}.json`);
		const data = JSON.parse(readFileSync(sessionFile, "utf8"));
		const toAgent = data.agents.find((a: any) => a.def.id === rootId);
		toAgent.messages.push({
			role: "assistant",
			content: null,
			tool_calls: [
				toolCall("shell", { command: "echo one" }, "call_dangling_1"),
				toolCall("shell", { command: "echo two" }, "call_dangling_2"),
			],
		});
		writeFileSync(sessionFile, JSON.stringify(data, null, 2));

		const fake2 = new FakeChat();
		fake2.on("TO", () => res("continued"));
		const rt2 = newRuntime(fake2, { persist: true });
		await rt2.prompt(sid, "continue");
		await waitFor(
			() => {
				const to = agentOf(rt2, sid, "TO");
				return to?.status === "idle" && to.result === "continued" && rt2.getSlots().running === 0 ? true : null;
			},
			{ label: "restored TO continued after sanitize" },
		);

		expect(fake2.calls.length).toBe(1);
		const msgs = fake2.calls[0].messages as Array<Record<string, any>>;
		const assistantIdx = msgs.findIndex(
			(m) =>
				m.role === "assistant" &&
				Array.isArray(m.tool_calls) &&
				m.tool_calls.some((tc: any) => tc.id === "call_dangling_1"),
		);
		expect(assistantIdx).toBeGreaterThanOrEqual(0);
		const t1 = msgs.findIndex((m) => m.role === "tool" && m.tool_call_id === "call_dangling_1");
		const t2 = msgs.findIndex((m) => m.role === "tool" && m.tool_call_id === "call_dangling_2");
		const userIdx = msgs.findIndex((m) => m.role === "user" && m.content === "continue");
		expect(t1).toBeGreaterThan(assistantIdx);
		expect(t2).toBeGreaterThan(assistantIdx);
		expect(userIdx).toBeGreaterThan(t1);
		expect(userIdx).toBeGreaterThan(t2);
		expect(String(msgs[t1].content)).toMatch(/interrupted/i);
		expect(String(msgs[t2].content)).toMatch(/interrupted/i);
		await waitForQuiet(rt2);
	}, 15000);

	test("works with a fake chatFn when no LLM provider is configured", async () => {
		// Run in a subprocess with an isolated HOME/env so ambient provider config
		// (~/.pi/agent/models.json, ~/.config/openkodo/config.json, env vars) cannot leak in.
		// Note: node:os homedir() is cached at process start in Bun, so changing
		// process.env.HOME in-process is not sufficient.
		const isolatedHome = join(testHome, "nohome");
		const incHome = join(testHome, "no-config-inception");
		const runtimePath = join(import.meta.dir, "..", "src", "runtime.ts");
		const script = `
import { InceptionRuntime } from ${JSON.stringify(runtimePath)};
const fake = async () => ({ content: "works without provider", reasoning: "", toolCalls: [], finishReason: "stop" });
const rt = new InceptionRuntime({ chatFn: fake, persist: false, home: process.env.INCEPTION_HOME });
const s = await rt.createSession({ cwd: process.env.INCEPTION_HOME });
await rt.prompt(s.session.id, "hello");
let to;
for (let i = 0; i < 100; i++) {
	to = rt.attachSnapshot(s.session.id).agents[0];
	if (to && to.status !== "running" && to.status !== "queued") break;
	await Bun.sleep(10);
}
console.log(JSON.stringify({ status: to?.status, result: to?.result, error: to?.error }));
await rt.shutdown();
`;
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(process.env)) {
			if (v === undefined) continue;
			if (
				k === "INCEPTION_BASE_URL" ||
				k === "INCEPTION_API_KEY" ||
				k === "INCEPTION_MODEL" ||
				k === "OPENAI_BASE_URL" ||
				k === "OPENAI_API_KEY" ||
				k === "OPENAI_MODEL"
			) {
				continue;
			}
			env[k] = v;
		}
		env.HOME = isolatedHome;
		env.USERPROFILE = isolatedHome;
		if (process.platform === "win32") {
			const m = /^([A-Za-z]:)(.*)$/.exec(isolatedHome);
			if (m) {
				env.HOMEDRIVE = m[1];
				env.HOMEPATH = m[2] || "\\";
			}
		}
		env.INCEPTION_HOME = incHome;
		env.INCEPTION_MAX_AGENTS = "20";

		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: join(import.meta.dir, ".."),
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited,
		]);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		const lines = stdout.trim().split("\n");
		const outcome = JSON.parse(lines[lines.length - 1] ?? "{}");
		expect(outcome).toEqual({ status: "idle", result: "works without provider", error: null });
	}, 10000);
});

// ===========================================================================
// 10. Inbox cap / rate limit (optional edge coverage)
// ===========================================================================

describe("messaging caps", () => {
	test("enforces the per-recipient inbox cap and per-sender rate limit", async () => {
		const fake = new FakeChat();
		let toStage = 0;
		fake.on("TO", (ctx) => {
			if (toStage === 0 && ctx.text.includes("CAP_TEST")) {
				toStage = 1;
				const calls: Array<[string, any]> = [
					["spawn_agent", { name: "sinkA", task: "sink task A" }],
					["spawn_agent", { name: "sinkB", task: "sink task B" }],
				];
				// 101 sends to sinkA: 100 fill its inbox, the 101st is rejected (full inbox).
				for (let i = 0; i < 101; i++) {
					calls.push(["send_message", { to: "sinkA", message: `a-${i}` }]);
				}
				// 20 sends to sinkB: 19 succeed, the 20th hits the 120/min sender rate limit
				// (the failed inbox-full attempt still consumed a rate-limit token).
				for (let i = 0; i < 20; i++) {
					calls.push(["send_message", { to: "sinkB", message: `b-${i}` }]);
				}
				return toolStep(calls);
			}
			return res("");
		});
		fake.on("sinkA", (ctx) => blockUntilAbort(ctx.opts.signal));
		fake.on("sinkB", (ctx) => blockUntilAbort(ctx.opts.signal));

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "CAP_TEST");

		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, rootId));
				return pairs.filter((p) => p.name === "send_message").length >= 121 ? pairs : null;
			},
			{ label: "all send_message calls processed" },
		);

		const pairs = toolPairs(logsOf(rt, sid, rootId)).filter((p) => p.name === "send_message");
		const toA = pairs.filter((p) => p.args.includes('"to":"sinkA"'));
		const toB = pairs.filter((p) => p.args.includes('"to":"sinkB"'));
		expect(toA.length).toBe(101);
		expect(toB.length).toBe(20);
		expect(toA.slice(0, 100).every((p) => p.ok === true)).toBe(true);
		const fullErr = toA[100];
		expect(fullErr.ok).toBe(false);
		expect(fullErr.output).toContain("full inbox");
		expect(toB.slice(0, 19).every((p) => p.ok === true)).toBe(true);
		const rateErr = toB[19];
		expect(rateErr.ok).toBe(false);
		expect(rateErr.output).toMatch(/Rate limit/i);

		const sinkA = agentOf(rt, sid, "sinkA")!;
		expect(sinkA.inboxCount).toBe(100);
		const sinkB = agentOf(rt, sid, "sinkB")!;
		expect(sinkB.inboxCount).toBe(19);

		await rt.cancelAgent(sid, "sinkA");
		await rt.cancelAgent(sid, "sinkB");
		await waitFor(() => (rt.getSlots().running === 0 ? true : null), { label: "sinks cancelled" });
	}, 15000);
});

// ===========================================================================
// 11. Round-table cleanup (clearWire)
// ===========================================================================

describe("clearWire", () => {
	test("empties session.wire, returns the removed count, and the next snapshot has an empty wire", async () => {
		const fake = new FakeChat();
		// alpha tells beta something, beta answers, both auto-notify TO => wire traffic.
		let alphaDone = false;
		let betaDone = false;
		let toSpawned = false;
		fake.on("TO", (ctx) => {
			if (!toSpawned && ctx.text.includes("WIRE_SETUP")) {
				toSpawned = true;
				return toolStep([
					["spawn_agent", { name: "alpha", task: "alpha task" }],
					["spawn_agent", { name: "beta", task: "beta task" }],
				]);
			}
			return res("");
		});
		fake.on("alpha", (ctx) => {
			if (!alphaDone && ctx.text.includes("alpha task")) {
				alphaDone = true;
				return toolStep([["send_message", { to: "beta", message: "ALPHA_TO_BETA" }]]);
			}
			return res("");
		});
		fake.on("beta", (ctx) => {
			if (!betaDone && ctx.text.includes("ALPHA_TO_BETA")) {
				betaDone = true;
				return toolStep([["send_message", { to: "alpha", message: "BETA_TO_ALPHA" }]]);
			}
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const events: RuntimeEvent[] = [];
		rt.onEvent((ev) => events.push(ev));

		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "WIRE_SETUP");

		await waitFor(
			() => {
				const sn = snap(rt, sid);
				return sn.agents.length === 3 &&
					sn.wire.some((w) => w.preview.includes("ALPHA_TO_BETA")) &&
					sn.wire.some((w) => w.preview.includes("BETA_TO_ALPHA")) &&
					rt.getSlots().running === 0
					? sn
					: null;
			},
			{ label: "wire has traffic and runtime is quiet" },
		);
		await waitFor(
			() => {
				const sn = snap(rt, sid);
				return sn.agents.every((a) => a.status === "idle") ? sn : null;
			},
			{ label: "all agents idle" },
		);
		await waitForQuiet(rt);

		// The wire holds only messages visible in the snapshot (attachSnapshot caps at 200);
		// build the session small enough that cleared === snapshot wire length.
		const before = snap(rt, sid).wire.length;
		expect(before).toBeGreaterThan(0);

		events.length = 0;
		// NOTE: the result variable must not be called `res` — that would shadow the
		// `res()` fake-chat reply helper used by the handlers above in this scope.
		const cleared = await rt.clearWire(sid);
		expect(cleared.ok).toBe(true);
		expect(cleared.cleared).toBe(before);
		expect(cleared.cleared).toBeGreaterThan(0);

		// A following snapshot reports an empty wire.
		expect(snap(rt, sid).wire).toEqual([]);

		// Clearing an empty wire is a safe no-op.
		const again = await rt.clearWire(sid);
		expect(again).toEqual({ ok: true, cleared: 0 });

		// Unknown session is reported (not thrown).
		const missing = await rt.clearWire("nope");
		expect(missing.ok).toBe(false);
		expect(missing.cleared).toBe(0);

		// Clients are told to refresh: session.update + notice + slots.
		expect(events.some((e) => e.event === "session.update" && e.sessionId === sid)).toBe(true);
		expect(
			events.some((e) => e.event === "notice" && e.sessionId === sid && /cleared/i.test(e.data.text)),
		).toBe(true);

		// Only the wire was cleared: agents and their logs are untouched.
		const after = snap(rt, sid);
		expect(after.agents.length).toBe(3);
		expect(after.agents.every((a) => (after.logs[a.id] ?? []).length > 0)).toBe(true);
		await waitForQuiet(rt);
	}, 15000);
});

// ===========================================================================
// 12. dismiss_agent (cancel_agent with { dismiss: true })
// ===========================================================================

describe("cancel_agent with dismiss", () => {
	test("dismiss marks a descendant cancelled with cancelReason 'dismissed' and logs 'Dismissed by'", async () => {
		const fake = new FakeChat();
		let toStage = 0;
		let workerStarted = false;
		fake.on("TO", (ctx) => {
			if (ctx.text.includes("DISMISS_SETUP") && toStage === 0) {
				toStage = 1;
				return toolStep([["spawn_agent", { name: "worker", task: "worker task" }]]);
			}
			if (ctx.text.includes("DISMISS_NOW") && toStage === 1) {
				toStage = 2;
				return toolStep([["cancel_agent", { target: "worker", dismiss: true }]]);
			}
			return res("");
		});
		fake.on("worker", (ctx) => {
			workerStarted = true;
			return blockUntilAbort(ctx.opts.signal);
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "DISMISS_SETUP");

		await waitFor(
			() => {
				const w = agentOf(rt, sid, "worker");
				return workerStarted && w?.status === "running" && agentOf(rt, sid, "TO")?.status === "idle"
					? true
					: null;
			},
			{ label: "worker running" },
		);

		await rt.prompt(sid, "DISMISS_NOW");
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, rootId));
				const p = findPair(pairs, "cancel_agent", '"dismiss":true');
				return p ? p : null;
			},
			{ label: "cancel_agent dismiss tool result" },
		);

		const pair = findPair(toolPairs(logsOf(rt, sid, rootId)), "cancel_agent", '"dismiss":true')!;
		expect(pair.ok).toBe(true);
		expect(pair.output).toContain("Dismissed 1 agent(s): worker.");

		const worker = agentOf(rt, sid, "worker")!;
		expect(worker.status).toBe("cancelled");
		// `cancelReason` lives on the runtime-internal AgentState, not on AgentDef,
		// so the observable evidence is the "Dismissed by" info log entry.
		expect(
			logsOf(rt, sid, worker.id).some((l) => l.type === "info" && l.text === "Dismissed by TO."),
		).toBe(true);
		expect(
			logsOf(rt, sid, worker.id).some((l) => l.type === "info" && l.text.startsWith("Cancelled by")),
		).toBe(false);
		expect(worker.inboxCount).toBe(0);
		await waitFor(() => (rt.getSlots().running === 0 ? true : null), { label: "slot released" });
		await waitForQuiet(rt);
	}, 15000);

	test("plain cancel_agent (no dismiss flag) keeps the original wording, and non-descendants are rejected", async () => {
		const fake = new FakeChat();
		let toStage = 0;
		let workerStarted = false;
		let otherStarted = false;
		let cousinStarted = false;
		fake.on("TO", (ctx) => {
			if (ctx.text.includes("PLAIN_SETUP") && toStage === 0) {
				toStage = 1;
				return toolStep([
					["spawn_agent", { name: "parentx", task: "parentx task" }],
					["spawn_agent", { name: "other", task: "other task" }],
					["spawn_agent", { name: "cousin", task: "cousin task" }],
				]);
			}
			if (ctx.text.includes("PLAIN_CANCEL") && toStage === 1) {
				toStage = 2;
				return toolStep([
					["cancel_agent", { target: "workerx" }],
					["send_message", { to: "other", message: "YOU_ARE_L1" }],
				]);
			}
			return res("");
		});
		let parentxSpawned = false;
		fake.on("parentx", (ctx) => {
			if (!parentxSpawned && ctx.text.includes("parentx task")) {
				parentxSpawned = true;
				return toolStep([["spawn_agent", { name: "workerx", task: "workerx task" }]]);
			}
			return res("");
		});
		fake.on("workerx", (ctx) => {
			workerStarted = true;
			return blockUntilAbort(ctx.opts.signal);
		});
		// `other` (a layer-1 sibling of parentx) tries to cancel + dismiss a
		// non-descendant; both attempts must fail with the existing error style.
		let otherStage = 0;
		fake.on("other", (ctx) => {
			otherStarted = true;
			if (otherStage === 0 && ctx.text.includes("YOU_ARE_L1")) {
				otherStage = 1;
				return toolStep([
					["cancel_agent", { target: "workerx" }],
					["cancel_agent", { target: "workerx", dismiss: true }],
				]);
			}
			return res("");
		});
		fake.on("cousin", (ctx) => {
			cousinStarted = true;
			return res("");
		});

		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.prompt(sid, "PLAIN_SETUP");

		await waitFor(
			() => {
				const sn = snap(rt, sid);
				return sn.agents.length === 5 &&
					workerStarted &&
					otherStarted &&
					cousinStarted &&
					sn.agents.every((a) => a.status === "idle" || a.name === "workerx" || a.name === "TO") &&
					agentOf(rt, sid, "TO")?.status === "idle"
					? sn
					: null;
			},
			{ label: "tree built" },
		);
		// NOTE: no waitForQuiet() here — `workerx` blocks until aborted, so the
		// runtime is only quiet again after the cancel below.
		expect(agentOf(rt, sid, "workerx")?.status).toBe("running");

		// Plain cancel (no dismiss flag): original wording, byte-identical behaviour.
		await rt.prompt(sid, "PLAIN_CANCEL");
		await waitFor(
			() => {
				const p = findPair(toolPairs(logsOf(rt, sid, rootId)), "cancel_agent", '"target":"workerx"');
				return p ? p : null;
			},
			{ label: "plain cancel_agent result" },
		);
		const plain = findPair(toolPairs(logsOf(rt, sid, rootId)), "cancel_agent", '"target":"workerx"')!;
		expect(plain.ok).toBe(true);
		expect(plain.output).toContain("Cancelled 1 agent(s): workerx.");
		expect(plain.output).not.toContain("Dismissed");

		const worker = agentOf(rt, sid, "workerx")!;
		expect(worker.status).toBe("cancelled");
		expect(
			logsOf(rt, sid, worker.id).some((l) => l.type === "info" && l.text === "Cancelled by TO."),
		).toBe(true);
		expect(
			logsOf(rt, sid, worker.id).some((l) => l.type === "info" && l.text.startsWith("Dismissed")),
		).toBe(false);
		await waitFor(
			() => (rt.getSlots().running === 0 ? true : null),
			{ label: "workerx slot released" },
		);

		// Non-descendant attempts from a layer-1 sibling: both plain and dismiss are
		// rejected with the existing cancel_agent error style.
		const otherId = agentOf(rt, sid, "other")!.id;
		await rt.prompt(sid, "YOU_ARE_L1");
		await waitFor(
			() => {
				const pairs = toolPairs(logsOf(rt, sid, otherId)).filter((p) => p.name === "cancel_agent");
				return pairs.length >= 2 ? pairs : null;
			},
			{ label: "other's two cancel_agent results" },
		);
		const otherPairs = toolPairs(logsOf(rt, sid, otherId)).filter((p) => p.name === "cancel_agent");
		const nonDescPlain = otherPairs[0];
		const nonDescDismiss = otherPairs[1];
		expect(nonDescPlain.ok).toBe(false);
		expect(nonDescPlain.output).toContain("cancel_agent: you can only cancel your own descendant agents.");
		expect(nonDescDismiss.ok).toBe(false);
		expect(nonDescDismiss.output).toContain("cancel_agent: you can only cancel your own descendant agents.");
		// workerx was already cancelled by TO, and the rejections did not change it.
		expect(agentOf(rt, sid, "workerx")?.status).toBe("cancelled");
		await waitForQuiet(rt);
	}, 20000);
});

// ===========================================================================
// Image attachments on user prompts
// ===========================================================================

// Smallest valid 1x1 PNG (67 bytes) — real image bytes for the data URL.
const PNG_1X1_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Write a real (tiny) PNG into the temp home and return its path. */
function makePng(name = "shot.png"): string {
	const p = join(testHome, name);
	writeFileSync(p, Buffer.from(PNG_1X1_BASE64, "base64"));
	return p;
}

describe("image attachments", () => {
	test("prompt with an image sends array content with a data URL part and the text part", async () => {
		const fake = new FakeChat();
		fake.on("TO", () => res("got the image"));
		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		const png = makePng();

		const p = await rt.prompt(sid, "what is in this picture?", [png]);
		expect(p).toEqual({ ok: true });

		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to && to.status === "idle" && to.result === "got the image" && rt.getSlots().running === 0
					? to
					: null;
			},
			{ label: "TO responded to the image prompt" },
		);

		expect(fake.calls.length).toBe(1);
		const userMsg = fake.calls[0].messages.find((m) => m.role === "user") as
			| { role: "user"; content: unknown }
			| undefined;
		expect(userMsg).toBeTruthy();
		expect(Array.isArray(userMsg!.content)).toBe(true);
		const parts = userMsg!.content as Array<any>;
		expect(parts.length).toBe(2);
		expect(parts[0]).toEqual({ type: "text", text: "what is in this picture?" });
		expect(parts[1].type).toBe("image_url");
		expect(parts[1].image_url.url).toBe("data:image/png;base64," + PNG_1X1_BASE64);

		// The user log entry carries the attached image paths for the TUI.
		const logs = logsOf(rt, sid, rootId);
		const userLog = logs.find((l) => l.type === "user")!;
		expect(userLog.text).toBe("what is in this picture?");
		expect(userLog.images).toEqual([png]);
	});

	test("prompt without images keeps the content a plain string and the log entry imageless", async () => {
		const fake = new FakeChat();
		fake.on("TO", () => res("plain"));
		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;

		expect(await rt.prompt(sid, "just text")).toEqual({ ok: true });
		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to && to.status === "idle" && rt.getSlots().running === 0 ? to : null;
			},
			{ label: "TO answered the text-only prompt" },
		);

		const userMsg = fake.calls[0].messages.find((m) => m.role === "user") as
			| { role: "user"; content: unknown }
			| undefined;
		expect(userMsg!.content).toBe("just text");

		const userLog = logsOf(rt, sid, rootId).find((l) => l.type === "user")!;
		expect(userLog.text).toBe("just text");
		expect(userLog.images).toBeUndefined();

		// An empty prompt is still rejected when no images are attached.
		const empty = await rt.prompt(sid, "   ");
		expect(empty).toEqual({ ok: false, error: "Message cannot be empty" });
	});

	test("rejects a missing file, a non-image extension, a directory and an oversized image", async () => {
		const rt = newRuntime(new FakeChat(), { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;

		// Missing file.
		const missing = await rt.prompt(sid, "look", [join(testHome, "nope.png")]);
		expect(missing.ok).toBe(false);
		expect(missing.error).toContain("Image not found");
		expect(missing.error).toContain("nope.png");

		// Unsupported extension.
		const txt = join(testHome, "notes.txt");
		writeFileSync(txt, "hello");
		const badExt = await rt.prompt(sid, "look", [txt]);
		expect(badExt.ok).toBe(false);
		expect(badExt.error).toContain("Unsupported image type");
		expect(badExt.error).toContain("notes.txt");

		// A directory that happens to end in .png is not a regular file.
		const dirPng = join(testHome, "adir.png");
		mkdirSync(dirPng);
		const notFile = await rt.prompt(sid, "look", [dirPng]);
		expect(notFile.ok).toBe(false);
		expect(notFile.error).toContain("Not a regular file");

		// Over 5 MB.
		const big = join(testHome, "big.png");
		writeFileSync(big, Buffer.alloc(5 * 1024 * 1024 + 1));
		const tooBig = await rt.prompt(sid, "look", [big]);
		expect(tooBig.ok).toBe(false);
		expect(tooBig.error).toContain("Image too large (max 5 MB)");
		expect(tooBig.error).toContain("big.png");

		// A rejected prompt queued nothing.
		expect(rt.getSlots().running).toBe(0);
		expect(logsOf(rt, sid, rootId).some((l) => l.type === "user")).toBe(false);
	});

	test("rejects more than 4 images per prompt but accepts 4", async () => {
		const fake = new FakeChat();
		fake.on("TO", () => res("four ok"));
		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const many = [1, 2, 3, 4, 5].map((i) => makePng("img" + i + ".png"));

		const bad = await rt.prompt(sid, "too many", many);
		expect(bad.ok).toBe(false);
		expect(bad.error).toContain("Too many images");
		expect(bad.error).toContain("5");

		// Four is still fine.
		const ok = await rt.prompt(sid, "four is fine", many.slice(0, 4));
		expect(ok).toEqual({ ok: true });
		await waitFor(() => (rt.getSlots().running === 0 ? true : null), { label: "four-image prompt drained" });
		const parts = (fake.calls[0].messages.find((m) => m.role === "user") as any).content as Array<any>;
		expect(Array.isArray(parts)).toBe(true);
		expect(parts.filter((p) => p.type === "image_url").length).toBe(4);
	});

	test("empty text is allowed when an image is attached, and the image reaches the model", async () => {
		const fake = new FakeChat();
		fake.on("TO", () => res("saw it"));
		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const png = makePng("only.png");

		const p = await rt.prompt(sid, "", [png]);
		expect(p).toEqual({ ok: true });

		await waitFor(
			() => {
				const to = agentOf(rt, sid, "TO");
				return to && to.status === "idle" && to.result === "saw it" && rt.getSlots().running === 0 ? to : null;
			},
			{ label: "TO answered the image-only prompt" },
		);

		const userMsg = fake.calls[0].messages.find((m) => m.role === "user") as any;
		const parts = userMsg.content as Array<any>;
		expect(Array.isArray(parts)).toBe(true);
		expect(parts.length).toBe(1);
		expect(parts[0].type).toBe("image_url");
		expect(parts[0].image_url.url.startsWith("data:image/png;base64,")).toBe(true);

		// The log entry has the empty text and the image path.
		const userLog = logsOf(rt, sid, s.session.rootAgentId).find((l) => l.type === "user")!;
		expect(userLog.text).toBe("");
		expect(userLog.images).toEqual([png]);
	});

	test("multimodal user messages survive a persist/reload round-trip", async () => {
		const fake1 = new FakeChat();
		fake1.on("TO", () => res("stored"));
		const rt1 = newRuntime(fake1, { persist: true });
		const s = await rt1.createSession({ cwd: testHome, title: "Images Persist" });
		const sid = s.session.id;
		const png = makePng("persist.png");
		await rt1.prompt(sid, "keep this image", [png]);
		await waitFor(
			() => {
				const to = agentOf(rt1, sid, "TO");
				return to && to.status === "idle" && rt1.getSlots().running === 0 ? to : null;
			},
			{ label: "first runtime finished the image prompt" },
		);
		await rt1.flush();

		// The persisted user message is an array of parts, not dropped.
		const onDisk = JSON.parse(readFileSync(join(testHome, "sessions", sid + ".json"), "utf8"));
		const rootOnDisk = onDisk.agents.find((a: any) => a.def.name === "TO");
		expect(
			rootOnDisk.messages.some(
				(m: any) =>
					m.role === "user" && Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url"),
			),
		).toBe(true);
		await rt1.shutdown();

		const fake2 = new FakeChat();
		fake2.on("TO", () => res("after reload"));
		const rt2 = newRuntime(fake2, { persist: true });
		await rt2.prompt(sid, "and now text");
		await waitFor(
			() => {
				const to = agentOf(rt2, sid, "TO");
				return to && to.status === "idle" && rt2.getSlots().running === 0 ? to : null;
			},
			{ label: "restored runtime answered" },
		);
		// The restored conversation still carries the image part to the model.
		const carried = fake2.calls[0].messages.find(
			(m) => m.role === "user" && Array.isArray((m as any).content),
		) as { content: Array<any> } | undefined;
		expect(carried).toBeTruthy();
		expect(carried!.content.some((p) => p.type === "image_url")).toBe(true);
	});
});

// ===========================================================================
// Context usage accounting & auto-compaction
// ===========================================================================

/** Self-contained fake chat for the context tests (own dispatch, no FakeChat coupling). */
class CtxChat {
	calls: ChatOptions[] = [];
	summariserCalls = 0;
	mainCalls = 0;
	private onMain: (ctx: { lastUser: string; messages: ChatOptions["messages"] }) => ChatResult | Promise<ChatResult>;
	private onSummary: (body: string) => ChatResult | Promise<ChatResult>;

	constructor(
		onMain: (ctx: { lastUser: string; messages: ChatOptions["messages"] }) => ChatResult | Promise<ChatResult>,
		onSummary?: (body: string) => ChatResult | Promise<ChatResult>,
	) {
		this.onMain = onMain;
		this.onSummary = onSummary ?? (() => res("SUMMARY_OF_EARLIER_TURNS"));
	}

	static isSummariserCall(opts: ChatOptions): boolean {
		const system = opts.messages.find((m) => m.role === "system") as { content: string } | undefined;
		return /compacting an agent's conversation history/i.test(system?.content ?? "");
	}

	get chatFn(): ChatFn {
		return async (opts: ChatOptions) => {
			this.calls.push(opts);
			const userMsgs = opts.messages
				.filter((m) => m.role === "user")
				.map((m) => String((m as { content: string }).content ?? ""));
			const lastUser = userMsgs.length ? userMsgs[userMsgs.length - 1] : "";
			if (CtxChat.isSummariserCall(opts)) {
				this.summariserCalls += 1;
				return await this.onSummary(lastUser);
			}
			this.mainCalls += 1;
			return await this.onMain({ lastUser, messages: opts.messages });
		};
	}
}

function ctxRuntime(fake: CtxChat, opts: { persist?: boolean } = {}): InceptionRuntime {
	const rt = new InceptionRuntime({
		chatFn: fake.chatFn,
		persist: opts.persist ?? false,
		home: testHome,
	});
	runtimes.push(rt);
	return rt;
}

/** Long deterministic filler text. */
function ctxFiller(n: number, ch = "x"): string {
	return ch.repeat(n);
}

/** The runtime's model-facing history for an agent (root TO unless a ref is given). */
function ctxMessages(rt: InceptionRuntime, sid: string, ref?: string): LlmMessage[] {
	const anyRt = rt as any;
	const agent = anyRt.resolveContextAgent(sid, ref) as { messages: LlmMessage[] } | null;
	if (!agent) throw new Error("no agent");
	return agent.messages;
}

/** Seed `pairs` user/assistant exchanges straight into an agent's history. */
function seedPairs(rt: InceptionRuntime, sid: string, pairs: number, ref?: string): void {
	const msgs = ctxMessages(rt, sid, ref);
	for (let i = 0; i < pairs; i++) {
		msgs.push({ role: "user", content: `turn ${i}` });
		msgs.push({ role: "assistant", content: `ack ${i}` });
	}
}

/** Run a TO prompt and wait until the runtime is quiet again. */
async function ctxPrompt(rt: InceptionRuntime, sid: string, text: string): Promise<void> {
	const p = await rt.prompt(sid, text);
	expect(p.ok).toBe(true);
	await waitForQuiet(rt);
}

/** Temporarily set context env vars for the duration of `fn`. */
async function withCtxEnv<T>(
	env: { limit?: string; threshold?: string; keep?: string },
	fn: () => Promise<T>,
): Promise<T> {
	const keys = [
		"INCEPTION_CONTEXT_LIMIT",
		"INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD",
		"INCEPTION_CONTEXT_COMPACT_KEEP",
	] as const;
	const saved: Record<string, string | undefined> = {};
	for (const k of keys) saved[k] = process.env[k];
	if (env.limit !== undefined) process.env.INCEPTION_CONTEXT_LIMIT = env.limit;
	if (env.threshold !== undefined) process.env.INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD = env.threshold;
	if (env.keep !== undefined) process.env.INCEPTION_CONTEXT_COMPACT_KEEP = env.keep;
	try {
		return await fn();
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
}

describe("context usage and auto-compaction", () => {
	// -----------------------------------------------------------------------
	// estimateTokens
	// -----------------------------------------------------------------------

	test("estimateTokens counts text at ~4 chars/token plus per-message overhead", () => {
		expect(estimateTokens([])).toBe(0);

		// 400 chars / 4 = 100 tokens + 4 overhead
		expect(estimateTokens([{ role: "user", content: ctxFiller(400) }])).toBe(104);

		expect(
			estimateTokens([
				{ role: "user", content: ctxFiller(400) },
				{ role: "assistant", content: ctxFiller(800) },
			]),
		).toBe(104 + 204);

		// Partial tokens round up.
		expect(estimateTokens([{ role: "user", content: "abcde" }])).toBe(
			MESSAGE_TOKEN_OVERHEAD + Math.ceil(5 / 4),
		);
		// Null content on an assistant message costs only the overhead.
		expect(estimateTokens([{ role: "assistant", content: null }])).toBe(MESSAGE_TOKEN_OVERHEAD);
	});

	test("estimateTokens adds extraText (a system prompt) at chars/4", () => {
		const msgs: LlmMessage[] = [{ role: "user", content: ctxFiller(400) }];
		const base = estimateTokens(msgs);
		expect(estimateTokens(msgs, ctxFiller(2000))).toBe(base + 500);
		expect(estimateTokens(msgs, "")).toBe(base);
	});

	test("estimateTokens charges a flat IMAGE_TOKEN_COST per image part, not the base64 payload", () => {
		const huge = "A".repeat(4_000_000); // ~1M tokens if the payload were counted
		const withImage = estimateTokens([
			{
				role: "user",
				content: [
					{ type: "text", text: ctxFiller(400) },
					{ type: "image_url", image_url: { url: `data:image/png;base64,${huge}` } },
				],
			},
		]);
		expect(withImage).toBe(MESSAGE_TOKEN_OVERHEAD + 100 + IMAGE_TOKEN_COST);
		expect(withImage).toBeLessThan(2000);

		const twoImages = estimateTokens([
			{
				role: "user",
				content: [
					{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
					{ type: "image_url", image_url: { url: "https://example.com/a.png" } },
				],
			},
		]);
		expect(twoImages).toBe(MESSAGE_TOKEN_OVERHEAD + 2 * IMAGE_TOKEN_COST);
	});

	test("estimateTokens counts tool_calls JSON at chars/4 and tool message content", () => {
		const call = toolCall("read", { path: "src/runtime.ts" }, "call_ctx_1");
		const assistant: LlmMessage = { role: "assistant", content: null, tool_calls: [call] };
		const tokens = estimateTokens([assistant]);
		expect(tokens).toBe(MESSAGE_TOKEN_OVERHEAD + Math.ceil(JSON.stringify([call]).length / 4));

		const withResult = estimateTokens([
			assistant,
			{ role: "tool", tool_call_id: "call_ctx_1", name: "read", content: ctxFiller(800) },
		]);
		expect(withResult).toBe(tokens + MESSAGE_TOKEN_OVERHEAD + 200);
	});

	// -----------------------------------------------------------------------
	// contextLimitFor / thresholds
	// -----------------------------------------------------------------------

	test("contextLimitFor derives the window from the model, with a 128k default", () => {
		withCtxEnv({}, async () => {
			delete process.env.INCEPTION_CONTEXT_LIMIT;
			expect(contextLimitFor("openai", "gpt-4o")).toBe(128_000);
			expect(contextLimitFor("openai", "gpt-4.1-mini")).toBe(128_000);
			expect(contextLimitFor("openai", "gpt-5")).toBe(128_000);
			expect(contextLimitFor("anthropic", "claude-sonnet-4-20250514")).toBe(200_000);
			expect(contextLimitFor("google", "gemini-2.0-flash")).toBe(1_000_000);
			expect(contextLimitFor("google", "gemini-1.5-pro-latest")).toBe(2_000_000);
			expect(contextLimitFor("deepseek", "deepseek-chat")).toBe(65_536);
			expect(contextLimitFor("alibaba", "qwen-max")).toBe(32_768);
			// Unknown model -> default.
			expect(contextLimitFor("some-local", "fake-model")).toBe(DEFAULT_CONTEXT_LIMIT);
			expect(contextLimitFor()).toBe(DEFAULT_CONTEXT_LIMIT);
			// A provider name alone still identifies the family.
			expect(contextLimitFor("anthropic")).toBe(200_000);
		});
	});

	test("INCEPTION_CONTEXT_LIMIT overrides the model table; garbage is ignored", () => {
		withCtxEnv({ limit: "4242" }, async () => {
			expect(contextLimitFor("anthropic", "claude-sonnet-4")).toBe(4242);
			expect(contextLimitFor("openai", "gpt-4o")).toBe(4242);
		});
		withCtxEnv({ limit: "not-a-number" }, async () => {
			expect(contextLimitFor("openai", "gpt-4o")).toBe(128_000);
		});
		withCtxEnv({ limit: "0" }, async () => {
			expect(contextLimitFor("openai", "gpt-4o")).toBe(128_000);
		});
	});

	test("autoCompactThreshold defaults to 0.8 and honors the env override", () => {
		withCtxEnv({}, async () => {
			delete process.env.INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD;
			expect(autoCompactThreshold()).toBe(0.8);
			expect(DEFAULT_AUTOCOMPACT_THRESHOLD).toBe(0.8);
		});
		withCtxEnv({ threshold: "0.5" }, async () => {
			expect(autoCompactThreshold()).toBe(0.5);
		});
		withCtxEnv({ threshold: " 0.65 " }, async () => {
			expect(autoCompactThreshold()).toBe(0.65);
		});
		withCtxEnv({ threshold: "9" }, async () => {
			expect(autoCompactThreshold()).toBe(1); // clamped
		});
		withCtxEnv({ threshold: "0" }, async () => {
			expect(autoCompactThreshold()).toBe(0); // disabled
		});
		withCtxEnv({ threshold: "off" }, async () => {
			expect(autoCompactThreshold()).toBe(0); // disabled
		});
		withCtxEnv({ threshold: "" }, async () => {
			expect(autoCompactThreshold()).toBe(0.8); // unparseable -> default
		});
	});

	test("compactKeepCount defaults to 8 and honors INCEPTION_CONTEXT_COMPACT_KEEP", () => {
		withCtxEnv({}, async () => {
			delete process.env.INCEPTION_CONTEXT_COMPACT_KEEP;
			expect(compactKeepCount()).toBe(8);
			expect(DEFAULT_COMPACT_KEEP).toBe(8);
		});
		withCtxEnv({ keep: "4" }, async () => {
			expect(compactKeepCount()).toBe(4);
		});
		withCtxEnv({ keep: "1" }, async () => {
			expect(compactKeepCount()).toBe(2); // floor of 2
		});
	});

	// -----------------------------------------------------------------------
	// contextInfo + snapshot gauges
	// -----------------------------------------------------------------------

	test("contextInfo reports tokens/limit/percent/messages for the root TO by default", async () => {
		const fake = new CtxChat(() => res("ok"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Ctx" });
		const sid = s.session.id;

		const empty = rt.contextInfo(sid);
		expect(empty.agent).toBe("TO");
		expect(empty.tokens).toBe(0);
		expect(empty.messages).toBe(0);
		expect(empty.limit).toBeGreaterThan(0);
		expect(empty.percent).toBe(0);
		expect(empty.threshold).toBeGreaterThan(0);

		await ctxPrompt(rt, sid, "hello there");
		const after = rt.contextInfo(sid);
		expect(after.messages).toBe(2); // user + assistant
		expect(after.tokens).toBeGreaterThan(0);
		expect(after.percent).toBeCloseTo((after.tokens / after.limit) * 100, 1);

		// Unknown session / agent are errors.
		expect(() => rt.contextInfo("s-does-not-exist")).toThrow("Session not found");
		expect(() => rt.contextInfo(sid, "nobody")).toThrow("Agent not found: nobody");
	});

	test("snapshots carry optional contextTokens/contextLimit/contextPercent gauges", async () => {
		const fake = new CtxChat(() => res("sure"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Gauge" });
		const sid = s.session.id;
		await ctxPrompt(rt, sid, "hi");

		const to = snap(rt, sid).agents.find((a) => a.name === "TO") as any;
		expect(typeof to.contextTokens).toBe("number");
		expect(typeof to.contextLimit).toBe("number");
		expect(typeof to.contextPercent).toBe("number");
		expect(to.contextTokens).toBe(rt.contextInfo(sid).tokens);
		expect(to.contextLimit).toBe(rt.contextInfo(sid).limit);
		expect(to.contextPercent).toBeCloseTo((to.contextTokens / to.contextLimit) * 100, 1);
		// Pre-existing snapshot fields untouched.
		expect(to.inboxCount).toBe(0);
		expect(to.name).toBe("TO");
	});

	// -----------------------------------------------------------------------
	// compactAgent (on demand)
	// -----------------------------------------------------------------------

	test("compactAgent summarises the prefix, keeps the tail, reports before/after", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("SUMMARY_OF_EARLIER_TURNS"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Compact" });
		const sid = s.session.id;

		seedPairs(rt, sid, 8); // 16 messages
		const before = rt.contextInfo(sid);
		expect(before.messages).toBe(16);
		expect(ctxMessages(rt, sid).length).toBe(16);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(r.agent).toBe("TO");
		expect(r.error).toBeUndefined();
		expect(fake.summariserCalls).toBe(1);
		expect(r.messagesBefore).toBe(16);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1); // 8 kept + marker
		expect(r.before).toBe(before.tokens);
		expect(r.after).toBeLessThan(r.before);

		const msgs = ctxMessages(rt, sid);
		expect(msgs.length).toBe(r.messagesAfter);
		// Head = marker + summary.
		expect(msgs[0].role).toBe("user");
		expect(String((msgs[0] as any).content).startsWith("[compacted history — 8 earlier messages summarised]")).toBe(true);
		expect(String((msgs[0] as any).content)).toContain("SUMMARY_OF_EARLIER_TURNS");
		// Recent tail kept verbatim.
		const tail = msgs.slice(1).map((m) => String((m as any).content ?? ""));
		expect(tail).toContain("turn 7");
		expect(tail).toContain("ack 7");
		expect(tail).toContain("turn 4"); // 8 kept = turns 4..7
		// Dropped prefix is gone.
		expect(tail).not.toContain("turn 0");
		expect(tail).not.toContain("turn 3");

		// Logged as an info entry; contextInfo agrees afterwards.
		const logs = logsOf(rt, sid, rt.contextInfo(sid).agentId);
		expect(logs.some((l) => l.type === "info" && /Compacted context: 16 messages → summary/.test(l.text))).toBe(true);
		const after = rt.contextInfo(sid);
		expect(after.messages).toBe(r.messagesAfter);
		expect(after.tokens).toBe(r.after);
	});

	// -----------------------------------------------------------------------
	// The marker advertises the R6 recall archive
	// -----------------------------------------------------------------------

	test("the compacted-history marker line advertises the /recall archive", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("SUMMARY_FOR_RECALL_POINTER"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "MarkerRecall" });
		const sid = s.session.id;
		seedPairs(rt, sid, 8); // 16 messages

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);

		const content = String((ctxMessages(rt, sid)[0] as any).content);
		const markerLine = content.split("\n")[0];

		// (a) the marker line names the /recall command and carries the suffix.
		expect(markerLine).toContain("/recall");
		expect(markerLine.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(COMPACT_MARKER_SUFFIX).toContain("/recall");
		// ... and the suffix is a single line (no newline smuggled into the marker line).
		expect(COMPACT_MARKER_SUFFIX.includes("\n")).toBe(false);
		expect(markerLine.split("\n").length).toBe(1);

		// (b) the byte-identical startsWith contract is intact.
		expect(COMPACT_MARKER_PREFIX).toBe("[compacted history");
		expect(content.startsWith(COMPACT_MARKER_PREFIX)).toBe(true);
		expect(content.startsWith("[compacted history — 8 earlier messages summarised]")).toBe(true);
		// The suffix comes AFTER the closing bracket, never before the count.
		expect(markerLine.startsWith("[compacted history — 8 earlier messages summarised] ")).toBe(true);

		// The summary still lives on the following line.
		expect(content).toContain("SUMMARY_FOR_RECALL_POINTER");
		expect(content.split("\n").length).toBeGreaterThan(1);
	});

	test("the mechanical-truncation fallback marker also advertises /recall", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => {
				throw new Error("no-summariser");
			},
		);
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "FallbackRecall" });
		const sid = s.session.id;
		seedPairs(rt, sid, 8);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);

		const content = String((ctxMessages(rt, sid)[0] as any).content);
		const markerLine = content.split("\n")[0];
		expect(markerLine).toContain("/recall");
		expect(markerLine.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(content.startsWith("[compacted history — 8 earlier messages summarised]")).toBe(true);
		// The fallback body is still tagged as a mechanical truncation.
		expect(content).toContain("mechanical truncation");
	});

	test("a second compaction never duplicates the /recall suffix in the marker", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("SUMMARY_ONCE"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "MarkerOnce" });
		const sid = s.session.id;
		seedPairs(rt, sid, 8);

		const first = await rt.compactAgent(sid);
		expect(first.ok).toBe(true);
		const lenAfterFirst = ctxMessages(rt, sid).length;

		const second = await rt.compactAgent(sid);
		expect(second.ok).toBe(true);
		expect(second.messagesBefore).toBe(lenAfterFirst);
		expect(second.messagesAfter).toBe(lenAfterFirst); // a no-op
		expect(ctxMessages(rt, sid).length).toBe(lenAfterFirst);

		const content = String((ctxMessages(rt, sid)[0] as any).content);
		expect(content.split("/recall").length - 1).toBe(1); // exactly one occurrence
		expect(content.split(COMPACT_MARKER_SUFFIX).length - 1).toBe(1);
		expect(content.split("\n")[0].endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
	});

	test("compactAgent on a tiny history is a no-op and never calls the summariser", async () => {
		const fake = new CtxChat(() => res("ack"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Tiny" });
		const sid = s.session.id;
		await ctxPrompt(rt, sid, "only one");
		expect(rt.contextInfo(sid).messages).toBe(2);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(r.messagesBefore).toBe(2);
		expect(r.messagesAfter).toBe(2);
		expect(r.before).toBe(r.after);
		expect(fake.summariserCalls).toBe(0);
		expect(ctxMessages(rt, sid).length).toBe(2);
	});

	test("a second compaction of an already-compacted history is idempotent-ish (no-op)", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("ANOTHER_SUMMARY"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Idem" });
		const sid = s.session.id;
		seedPairs(rt, sid, 8);

		const first = await rt.compactAgent(sid);
		expect(first.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1);
		const lenAfterFirst = ctxMessages(rt, sid).length;
		expect(lenAfterFirst).toBeLessThan(MIN_COMPACT_MESSAGES);

		const second = await rt.compactAgent(sid);
		expect(second.ok).toBe(true);
		expect(second.messagesBefore).toBe(lenAfterFirst);
		expect(second.messagesAfter).toBe(lenAfterFirst);
		expect(second.before).toBe(second.after);
		expect(fake.summariserCalls).toBe(1); // no second summariser call
	});

	test("compactAgent resolves a non-root agent by name and by id", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("WORKER_SUMMARY"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Named" });
		const sid = s.session.id;

		const anyRt = rt as any;
		const root = anyRt.resolveContextAgent(sid, undefined);
		const child = {
			def: {
				id: rt.nextAgentId(),
				sessionId: sid,
				name: "worker",
				layer: 1,
				parentId: root.def.id,
				cwd: testHome,
				task: "t",
				context: null,
				status: "idle",
				createdAt: Date.now(),
				updatedAt: Date.now(),
				completedAt: null,
				result: null,
				error: null,
				runs: 0,
				turns: 0,
			},
			messages: [] as LlmMessage[],
			log: [],
			inbox: [],
			pendingUser: [],
			pendingInput: 0,
			running: false,
			abort: null,
			currentRun: null,
			cancelReason: null,
			initialDone: false,
			sentToParentThisRun: false,
			messageTimes: [],
		};
		anyRt.agents.set(child.def.id, child);
		anyRt.sessions.get(sid).agentIds.add(child.def.id);
		seedPairs(rt, sid, 8, child.def.id);

		const byName = await rt.compactAgent(sid, "worker");
		expect(byName.ok).toBe(true);
		expect(byName.agent).toBe("worker");
		expect(byName.agentId).toBe(child.def.id);
		expect(byName.messagesBefore).toBe(16);
		expect(byName.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);
		expect(String((child.messages[0] as any).content)).toContain("WORKER_SUMMARY");
		// The root TO was NOT touched.
		expect(ctxMessages(rt, sid).length).toBe(0);

		// By id, on a fresh history.
		child.messages.length = 0;
		seedPairs(rt, sid, 8, child.def.id);
		const byId = await rt.compactAgent(sid, child.def.id);
		expect(byId.ok).toBe(true);
		expect(byId.agent).toBe("worker");
		expect(byId.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);
		// contextInfo can target the same agent.
		expect(rt.contextInfo(sid, "worker").agent).toBe("worker");
		expect(rt.contextInfo(sid, "worker").messages).toBe(DEFAULT_COMPACT_KEEP + 1);
	});

	test("compactAgent returns ok:false with an error for an unknown session/agent (never throws)", async () => {
		const rt = ctxRuntime(new CtxChat(() => res("ack")));
		const s = await rt.createSession({ cwd: testHome, title: "Err" });
		const sid = s.session.id;

		const badSession = await rt.compactAgent("s-nope");
		expect(badSession.ok).toBe(false);
		expect(badSession.error).toBe("Session not found");
		expect(badSession.before).toBe(0);
		expect(badSession.after).toBe(0);
		expect(badSession.messagesBefore).toBe(0);

		const badAgent = await rt.compactAgent(sid, "ghost");
		expect(badAgent.ok).toBe(false);
		expect(badAgent.error).toBe("Agent not found: ghost");
		expect(badAgent.agent).toBe("");
	});

	// -----------------------------------------------------------------------
	// Correctness: never orphan a tool message
	// -----------------------------------------------------------------------

	test("the kept tail never orphans a tool message from its assistant tool_call", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("TOOL_SUMMARY"));
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Tools" });
		const sid = s.session.id;

		// History laid out so `n - keep` (13 - 8 = 5) lands EXACTLY on the tool
		// message, forcing the tail start to walk back over the tool result AND its
		// assistant tool_call message.
		const msgs = ctxMessages(rt, sid);
		msgs.push({ role: "user", content: "q0" });
		msgs.push({ role: "assistant", content: "a0" });
		msgs.push({ role: "user", content: "q1" });
		msgs.push({ role: "assistant", content: "a1" });
		msgs.push({ role: "assistant", content: null, tool_calls: [toolCall("list_agents", {}, "call_pair_1")] });
		msgs.push({ role: "tool", tool_call_id: "call_pair_1", name: "list_agents", content: "[]" });
		for (let i = 0; i < 3; i++) {
			msgs.push({ role: "user", content: `tail u${i}` });
			msgs.push({ role: "assistant", content: `tail a${i}` });
		}
		msgs.push({ role: "user", content: "final question" });
		expect(msgs.length).toBe(13);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(r.messagesBefore).toBe(13);

		const after = ctxMessages(rt, sid);
		expect(after[0].role).toBe("user");
		expect(String((after[0] as any).content).startsWith("[compacted history — 3 earlier messages summarised]")).toBe(true);
		// Invariant: every tool message is immediately preceded by the assistant
		// message that requested it (its tool_call_id is in that message's calls).
		for (let i = 0; i < after.length; i++) {
			const m = after[i];
			if (m.role !== "tool") continue;
			expect(i).toBeGreaterThan(0);
			const prev = after[i - 1] as any;
			const requested = Array.isArray(prev?.tool_calls)
				? prev.tool_calls.map((c: any) => c.id)
				: [];
			expect(requested).toContain((m as any).tool_call_id);
		}
		// The tail did not start on a bare tool message.
		expect(after[1].role).not.toBe("tool");
		// And the recent messages survived.
		expect(after.map((m) => String((m as any).content ?? ""))).toContain("final question");
	});

	// -----------------------------------------------------------------------
	// Summariser failure -> mechanical fallback
	// -----------------------------------------------------------------------

	test("a failing summariser falls back to mechanical truncation and never crashes", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => {
				throw new Error("boom-summariser");
			},
		);
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "Fallback" });
		const sid = s.session.id;
		seedPairs(rt, sid, 8);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(r.messagesBefore).toBe(16);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);
		expect(r.after).toBeLessThan(r.before);

		const msgs = ctxMessages(rt, sid);
		expect(String((msgs[0] as any).content).startsWith("[compacted history — 8 earlier messages summarised]")).toBe(true);
		expect(String((msgs[0] as any).content)).toContain("mechanical truncation");
		expect(msgs.slice(1).map((m) => String((m as any).content ?? ""))).toContain("turn 7");

		const logs = logsOf(rt, sid, rt.contextInfo(sid).agentId);
		expect(logs.some((l) => l.type === "info" && /summariser failed \(boom-summariser\)/i.test(l.text))).toBe(true);
	});

	test("an EMPTY summariser reply also falls back to mechanical truncation", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("   "),
		);
		const rt = ctxRuntime(fake);
		const s = await rt.createSession({ cwd: testHome, title: "EmptySummary" });
		const sid = s.session.id;
		seedPairs(rt, sid, 8);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);
		expect(String((ctxMessages(rt, sid)[0] as any).content)).toContain("mechanical truncation");
	});

	// -----------------------------------------------------------------------
	// Auto-compaction inside the agent loop
	// -----------------------------------------------------------------------

	test("auto-compaction does NOT fire below the threshold", async () => {
		await withCtxEnv({ limit: "1000000", threshold: "0.99" }, async () => {
			const fake = new CtxChat(() => res("ack"));
			const rt = ctxRuntime(fake);
			const s = await rt.createSession({ cwd: testHome, title: "BelowThreshold" });
			const sid = s.session.id;
			for (let i = 0; i < 8; i++) await ctxPrompt(rt, sid, `turn ${i}`);
			expect(fake.summariserCalls).toBe(0);
			expect(ctxMessages(rt, sid).length).toBe(16);
			expect(rt.contextInfo(sid).percent).toBeLessThan(99);
		});
	});

	test("auto-compaction fires at/over the threshold and logs the compaction", async () => {
		await withCtxEnv({ limit: "400", threshold: "0.5" }, async () => {
			const fake = new CtxChat(() => res("ack " + ctxFiller(120)), () => res("AUTO_SUMMARY"));
			const rt = ctxRuntime(fake);
			const s = await rt.createSession({ cwd: testHome, title: "Auto" });
			const sid = s.session.id;
			for (let i = 0; i < 8; i++) await ctxPrompt(rt, sid, `turn ${i}`);

			expect(fake.summariserCalls).toBeGreaterThanOrEqual(1);
			const msgs = ctxMessages(rt, sid);
			expect(
				msgs.some(
					(m) =>
						m.role === "user" &&
						String((m as any).content).startsWith("[compacted history") &&
						String((m as any).content).includes("AUTO_SUMMARY"),
				),
			).toBe(true);
			const logs = logsOf(rt, sid, rt.contextInfo(sid).agentId);
			expect(
				logs.some((l) => l.type === "info" && /Compacted context: \d+ messages → summary/.test(l.text)),
			).toBe(true);
			// The most recent assistant reply is still the last message.
			expect(String((msgs[msgs.length - 1] as any).content ?? "")).toContain("ack ");
			// A marker message was logged, not crashed the run.
			const to = agentOf(rt, sid, "TO")!;
			expect(to.status).toBe("idle");
			expect(to.error).toBeNull();
		});
	});

	test("threshold 0 / off disables auto-compaction entirely", async () => {
		await withCtxEnv({ limit: "400", threshold: "off" }, async () => {
			const fake = new CtxChat(() => res("ack " + ctxFiller(120)), () => res("NOPE"));
			const rt = ctxRuntime(fake);
			const s = await rt.createSession({ cwd: testHome, title: "Off" });
			const sid = s.session.id;
			for (let i = 0; i < 8; i++) await ctxPrompt(rt, sid, `turn ${i}`);
			expect(fake.summariserCalls).toBe(0);
			expect(ctxMessages(rt, sid).length).toBe(16);
			expect(
				ctxMessages(rt, sid).some((m) => String((m as any).content ?? "").startsWith("[compacted history")),
			).toBe(false);
			expect(rt.contextInfo(sid).percent).toBeGreaterThan(50); // over the default threshold, still not compacted
		});
	});

	test("auto-compaction never fires for a history below MIN_COMPACT_MESSAGES", async () => {
		await withCtxEnv({ limit: "10", threshold: "0.5" }, async () => {
			const fake = new CtxChat(() => res("a".repeat(4000)), () => res("NOPE"));
			const rt = ctxRuntime(fake);
			const s = await rt.createSession({ cwd: testHome, title: "Small" });
			const sid = s.session.id;
			await ctxPrompt(rt, sid, "one");
			expect(rt.contextInfo(sid).messages).toBe(2);
			expect(rt.contextInfo(sid).percent).toBeGreaterThan(50);
			expect(fake.summariserCalls).toBe(0);
			expect(ctxMessages(rt, sid).length).toBe(2);
		});
	});

	test("a summariser failure during auto-compaction does not break the run", async () => {
		await withCtxEnv({ limit: "400", threshold: "0.5" }, async () => {
			const fake = new CtxChat(
				() => res("ack " + ctxFiller(120)),
				() => {
					throw new Error("auto-boom");
				},
			);
			const rt = ctxRuntime(fake);
			const s = await rt.createSession({ cwd: testHome, title: "AutoFail" });
			const sid = s.session.id;
			// 7 prompts: the 7th pushes the history past MIN_COMPACT_MESSAGES (12) while
			// the estimated prompt is already over the 0.5 threshold.
			for (let i = 0; i < 7; i++) await ctxPrompt(rt, sid, `turn ${i}`);

			const to = agentOf(rt, sid, "TO")!;
			expect(to.status).toBe("idle"); // the run finished, no error status
			expect(to.error).toBeNull();
			const logs = logsOf(rt, sid, to.id);
			expect(logs.some((l) => l.type === "info" && /summariser failed \(auto-boom\)/i.test(l.text))).toBe(true);
			expect(
				ctxMessages(rt, sid).some((m) => String((m as any).content ?? "").includes("mechanical truncation")),
			).toBe(true);
		});
	});

	// -----------------------------------------------------------------------
	// Persistence
	// -----------------------------------------------------------------------

	test("a compaction is persisted; the restored session carries the compacted history", async () => {
		const fake = new CtxChat(() => res("ack"), () => res("PERSISTED_SUMMARY"));
		const rt1 = ctxRuntime(fake, { persist: true });
		const s = await rt1.createSession({ cwd: testHome, title: "PersistCompact" });
		const sid = s.session.id;
		seedPairs(rt1, sid, 8);
		// Make sure the seeded history is what gets persisted.
		await ctxPrompt(rt1, sid, "one more");
		const r = await rt1.compactAgent(sid);
		expect(r.ok).toBe(true);
		const afterLen = ctxMessages(rt1, sid).length;
		await rt1.flush();
		await rt1.shutdown();

		const onDisk = JSON.parse(readFileSync(join(testHome, "sessions", `${sid}.json`), "utf8"));
		const persistedRoot = onDisk.agents.find((a: any) => a.def.name === "TO");
		expect(persistedRoot.messages.length).toBe(afterLen);
		expect(String(persistedRoot.messages[0].content).startsWith("[compacted history")).toBe(true);
		expect(String(persistedRoot.messages[0].content)).toContain("PERSISTED_SUMMARY");
		// The agent log was NOT rewritten by compaction.
		expect(persistedRoot.log.some((l: any) => l.type === "assistant")).toBe(true);
		expect(persistedRoot.log.some((l: any) => l.type === "user")).toBe(true);

		const fake2 = new CtxChat(() => res("resumed"));
		const rt2 = ctxRuntime(fake2, { persist: true });
		expect(ctxMessages(rt2, sid).length).toBe(afterLen);
		expect(String((ctxMessages(rt2, sid)[0] as any).content)).toContain("PERSISTED_SUMMARY");
		expect(rt2.contextInfo(sid).messages).toBe(afterLen);
	});
});
