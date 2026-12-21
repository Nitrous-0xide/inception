import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "../src/format";
import { renderFrame } from "../src/render";
import { InceptionRuntime } from "../src/runtime";
import { createClientState } from "../src/tui";
import type {
	AgentSnapshot,
	ChatFn,
	ChatOptions,
	ChatResult,
	LogEntry,
	RuntimeEvent,
	SessionSnapshot,
	ToolCall,
	WireMessage,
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
] as const;

let savedEnv: Record<string, string | undefined> = {};
let tempDirs: string[] = [];
let runtimes: InceptionRuntime[] = [];
let testHome = "";

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	testHome = mkdtempSync(join(tmpdir(), "inc-reg-"));
	tempDirs.push(testHome);
	process.env.INCEPTION_HOME = testHome;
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
// Deterministic fake chat plumbing
// ---------------------------------------------------------------------------

function res(content = ""): ChatResult {
	return { content, reasoning: "", toolCalls: [], finishReason: "stop" };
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

interface FakeCall {
	opts: ChatOptions;
	agentName: string;
	agentId: string;
	system: string;
	/** Concatenated content of all user-role messages seen by this call. */
	text: string;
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
				text: userMsgs.join("\n"),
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

function findPair(pairs: ToolPair[], name: string): ToolPair | undefined {
	return pairs.find((p) => p.name === name);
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
// 1. Spawn event ordering
// ===========================================================================

describe("spawn event ordering", () => {
	test("spawned child with a free slot: first update is running, never an idle flash", async () => {
		const fake = new FakeChat();
		let toStep = 0;
		fake.on("TO", () => {
			toStep += 1;
			if (toStep === 1) {
				return toolStep([["spawn_agent", { name: "child", task: "child task" }]]);
			}
			return res("TO_DONE");
		});
		fake.on("child", async () => {
			await Bun.sleep(20);
			return res("CHILD_DONE");
		});

		const rt = newRuntime(fake);
		const updates: Array<{ agentId: string; name: string; status: string }> = [];
		rt.onEvent((ev: RuntimeEvent) => {
			if (ev.event !== "agent.update") return;
			const a = (ev as any).data?.agent;
			if (a && typeof a.id === "string") {
				updates.push({ agentId: a.id, name: a.name, status: a.status });
			}
		});

		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.prompt(sid, "SPAWN_ONE");

		await waitFor(
			() => {
				const child = agentOf(rt, sid, "child");
				const to = agentOf(rt, sid, "TO");
				const slots = rt.getSlots();
				return child &&
					child.status === "idle" &&
					child.result === "CHILD_DONE" &&
					to?.status === "idle" &&
					slots.running === 0 &&
					slots.queued === 0
					? true
					: null;
			},
			{ label: "child spawned, ran and settled" },
		);

		const child = agentOf(rt, sid, "child")!;
		expect(child.runs).toBe(1);
		const childUpdates = updates.filter((u) => u.agentId === child.id || u.name === "child");
		expect(childUpdates.length).toBeGreaterThan(0);
		// First update ever emitted for the child must be running/queued, never idle.
		expect(childUpdates[0].status).toBe("running");
		expect(["running", "queued"]).toContain(childUpdates[0].status);
		// No idle update may appear before the first running/queued update.
		const firstActiveIdx = childUpdates.findIndex((u) => u.status === "running" || u.status === "queued");
		expect(firstActiveIdx).toBe(0);
		expect(childUpdates.slice(0, firstActiveIdx).some((u) => u.status === "idle")).toBe(false);
		// The first idle only appears after the child actually ran (and finished).
		const firstIdleIdx = childUpdates.findIndex((u) => u.status === "idle");
		expect(firstIdleIdx).toBeGreaterThan(0);
		expect(childUpdates.slice(0, firstIdleIdx).every((u) => u.status === "running")).toBe(true);
		await waitForQuiet(rt);
	}, 15000);

	test("spawned child when the cap is full: first update is queued, never an idle flash", async () => {
		const fake = new FakeChat();
		let toStep = 0;
		fake.on("TO", () => {
			toStep += 1;
			if (toStep === 1) {
				return toolStep([["spawn_agent", { name: "queuedchild", task: "queued task" }]]);
			}
			return res("TO_DONE");
		});
		fake.on("queuedchild", async () => {
			await Bun.sleep(20);
			return res("QUEUED_DONE");
		});

		const rt = newRuntime(fake);
		const updates: Array<{ agentId: string; name: string; status: string }> = [];
		rt.onEvent((ev: RuntimeEvent) => {
			if (ev.event !== "agent.update") return;
			const a = (ev as any).data?.agent;
			if (a && typeof a.id === "string") {
				updates.push({ agentId: a.id, name: a.name, status: a.status });
			}
		});

		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		await rt.setMaxAgents(1); // TO's own run occupies the only slot -> child must queue
		await rt.prompt(sid, "SPAWN_QUEUED");

		await waitFor(
			() => {
				const child = agentOf(rt, sid, "queuedchild");
				const to = agentOf(rt, sid, "TO");
				const slots = rt.getSlots();
				return child &&
					child.status === "idle" &&
					child.result === "QUEUED_DONE" &&
					to?.status === "idle" &&
					slots.running === 0 &&
					slots.queued === 0
					? true
					: null;
			},
			{ label: "queued child eventually started and settled" },
		);

		const child = agentOf(rt, sid, "queuedchild")!;
		const childUpdates = updates.filter((u) => u.agentId === child.id || u.name === "queuedchild");
		expect(childUpdates.length).toBeGreaterThan(0);
		expect(childUpdates[0].status).toBe("queued");
		expect(["running", "queued"]).toContain(childUpdates[0].status);
		const firstActiveIdx = childUpdates.findIndex((u) => u.status === "running" || u.status === "queued");
		expect(firstActiveIdx).toBe(0);
		expect(childUpdates.slice(0, firstActiveIdx).some((u) => u.status === "idle")).toBe(false);
		// queued first, then running, and only then idle.
		const firstRunningIdx = childUpdates.findIndex((u) => u.status === "running");
		const firstIdleIdx = childUpdates.findIndex((u) => u.status === "idle");
		expect(firstRunningIdx).toBeGreaterThan(0);
		expect(firstIdleIdx).toBeGreaterThan(firstRunningIdx);
		await waitForQuiet(rt);
	}, 15000);
});

// ===========================================================================
// 2. wait_for_agents deadlock guard
// ===========================================================================

describe("wait_for_agents deadlock guard", () => {
	test("maxAgents=2: wait yields with deadlock guidance, queued children run, TO wakes on results", async () => {
		const fake = new FakeChat();
		let toStep = 0;
		const toTexts: string[] = [];
		fake.on("TO", (ctx) => {
			toStep += 1;
			toTexts.push(ctx.text);
			if (toStep === 1) {
				return toolStep([
					["spawn_agent", { name: "w1", task: "task 1" }],
					["spawn_agent", { name: "w2", task: "task 2" }],
					["spawn_agent", { name: "w3", task: "task 3" }],
				]);
			}
			if (toStep === 2) {
				return toolStep([["wait_for_agents", { timeout_ms: 3000 }]]);
			}
			return res(toStep === 3 ? "TO_YIELDED" : "TO_ACK");
		});
		for (const name of ["w1", "w2", "w3"]) {
			fake.on(name, async () => {
				await Bun.sleep(120);
				return res(`${name.toUpperCase()}_RESULT`);
			});
		}

		const rt = newRuntime(fake);
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.setMaxAgents(2);

		const started = Date.now();
		await rt.prompt(sid, "SPAWN_THREE");

		await waitFor(
			() => {
				const p = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents");
				return p ? p : null;
			},
			{ label: "wait_for_agents returned", timeoutMs: 5000 },
		);
		const waitElapsed = Date.now() - started;
		const wait = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents")!;
		expect(wait.ok).toBe(true);
		expect(wait.output).toContain("Wait aborted to avoid deadlock");
		expect(wait.output).toContain("END YOUR TURN");
		expect(wait.output).toContain("w2");
		expect(wait.output).not.toContain("timed out");
		// Guard should fire promptly rather than blocking until children settle/timeout.
		expect(waitElapsed).toBeLessThan(1500);

		// TO ends its turn after the wait yields, freeing its slot; queued children
		// then start and all agents eventually settle (no hang).
		await waitFor(
			() => {
				const w1 = agentOf(rt, sid, "w1");
				const w2 = agentOf(rt, sid, "w2");
				const w3 = agentOf(rt, sid, "w3");
				const to = agentOf(rt, sid, "TO");
				const slots = rt.getSlots();
				return w1 &&
					w2 &&
					w3 &&
					to &&
					w1.status === "idle" &&
					w2.status === "idle" &&
					w3.status === "idle" &&
					w1.result === "W1_RESULT" &&
					w2.result === "W2_RESULT" &&
					w3.result === "W3_RESULT" &&
					to.status === "idle" &&
					slots.running === 0 &&
					slots.queued === 0
					? true
					: null;
			},
			{ label: "queued children started and completed, TO idle", timeoutMs: 8000 },
		);

		// TO was woken by result notifications and saw all three results in its context.
		await waitFor(
			() => {
				const joined = toTexts.join("\n");
				return joined.includes("W1_RESULT") && joined.includes("W2_RESULT") && joined.includes("W3_RESULT")
					? true
					: null;
			},
			{ label: "TO received all child result notifications", timeoutMs: 5000 },
		);
		const toInboxLogs = logsOf(rt, sid, rootId).filter((l) => l.type === "message_in");
		const inboxText = toInboxLogs.map((l) => l.text).join("\n");
		expect(inboxText).toContain("W1_RESULT");
		expect(inboxText).toContain("W2_RESULT");
		expect(inboxText).toContain("W3_RESULT");
		// TO ran again after ending its turn (woken by results).
		expect(agentOf(rt, sid, "TO")!.runs).toBeGreaterThanOrEqual(2);
		await waitForQuiet(rt);
	}, 20000);

	test("maxAgents=0: wait returns the maxAgents=0 guidance instead of blocking", async () => {
		const fake = new FakeChat();
		let toStep = 0;
		fake.on("TO", () => {
			toStep += 1;
			if (toStep === 1) {
				return toolStep([["spawn_agent", { name: "z", task: "task z" }]]);
			}
			if (toStep === 2) {
				return toolStep([["wait_for_agents", { timeout_ms: 3000 }]]);
			}
			return res("TO_DONE");
		});
		fake.on("z", () => res("Z_RESULT"));

		const rt = newRuntime(fake);
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;
		const rootId = s.session.rootAgentId;
		await rt.setMaxAgents(0);

		const started = Date.now();
		await rt.prompt(sid, "SPAWN_ZERO");

		await waitFor(
			() => {
				const p = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents");
				return p && agentOf(rt, sid, "TO")?.status === "idle" && agentOf(rt, sid, "TO")?.result === "TO_DONE"
					? p
					: null;
			},
			{ label: "wait_for_agents returned with maxAgents=0 and TO ended turn", timeoutMs: 5000 },
		);
		const elapsed = Date.now() - started;
		const wait = findPair(toolPairs(logsOf(rt, sid, rootId)), "wait_for_agents")!;
		expect(wait.ok).toBe(true);
		expect(wait.output).toContain("max agents is 0");
		expect(wait.output).toContain("raise the cap");
		expect(wait.output).not.toContain("timed out");
		expect(elapsed).toBeLessThan(1500);
		// Child cannot start while the cap is 0, so it stays queued.
		expect(agentOf(rt, sid, "z")?.status).toBe("queued");
		expect(rt.getSlots()).toMatchObject({ running: 0, max: 0, queued: 1 });
	}, 15000);
});

// ===========================================================================
// 3. CLI argument parsing
// ===========================================================================

const PROJECT_ROOT = join(import.meta.dir, "..");

interface CliResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

async function runCli(args: string[], home: string, timeoutMs = 30000): Promise<CliResult> {
	const proc = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
		cwd: PROJECT_ROOT,
		env: {
			...process.env,
			INCEPTION_HOME: home,
			INCEPTION_BASE_URL: "http://127.0.0.1:9/v1",
			INCEPTION_API_KEY: "test-key",
			INCEPTION_MODEL: "test-model",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {
			// ignore
		}
	}, timeoutMs);
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	clearTimeout(timer);
	if (timedOut) throw new Error(`CLI timed out after ${timeoutMs}ms: cli.ts ${args.join(" ")}`);
	return { stdout, stderr, exitCode };
}

describe("CLI maxagents argument parsing", () => {
	test('maxagents -1 and maxagents abc exit 1 with Invalid value messages', async () => {
		const cliHome = mkdtempSync(join(tmpdir(), "inc-cli-"));
		tempDirs.push(cliHome);
		try {
			const neg = await runCli(["maxagents", "-1"], cliHome);
			const negOut = `${neg.stdout}${neg.stderr}`;
			expect(neg.exitCode).toBe(1);
			expect(negOut).toContain('Invalid value "-1"');
			expect(negOut).toContain("maxagents");

			const abc = await runCli(["maxagents", "abc"], cliHome);
			const abcOut = `${abc.stdout}${abc.stderr}`;
			expect(abc.exitCode).toBe(1);
			expect(abcOut).toContain('Invalid value "abc"');
		} finally {
			// `maxagents` auto-starts the daemon via ensureDaemon(); stop it and let
			// afterEach remove the temp home.
			try {
				await runCli(["daemon", "stop"], cliHome, 15000);
			} catch {
				// ignore cleanup failures
			}
		}
	}, 60000);
});

// ===========================================================================
// 4. renderFrame sanity
// ===========================================================================

describe("renderFrame sanity", () => {
	test("includes [L0]/[L1] layer chips and talking ⇄ for a state with a link", () => {
		const t = Date.now();
		const mkAgent = (over: Partial<AgentSnapshot> & { id: string; name: string; layer: number }): AgentSnapshot => ({
			sessionId: "s1",
			parentId: null,
			cwd: "/tmp",
			task: "",
			context: null,
			status: "idle",
			createdAt: t,
			updatedAt: t,
			completedAt: null,
			result: null,
			error: null,
			runs: 0,
			turns: 0,
			inboxCount: 0,
			...over,
		});
		const root = mkAgent({ id: "a0", name: "TO", layer: 0, status: "running", task: "Orchestrate" });
		const child = mkAgent({
			id: "a1",
			name: "Scout",
			layer: 1,
			parentId: "a0",
			status: "running",
			task: "Scout the repo",
		});
		const wire: WireMessage[] = [
			{
				id: "M0001",
				ts: t,
				fromId: "a0",
				fromName: "TO",
				fromLayer: 0,
				toId: "a1",
				toName: "Scout",
				toLayer: 1,
				kind: "message",
				preview: "please inspect the repo",
				sessionIds: ["s1"],
			},
		];
		const snapshot: SessionSnapshot = {
			session: { id: "s1", title: "Regression", cwd: "/tmp", createdAt: t, updatedAt: t, rootAgentId: "a0" },
			agents: [root, child],
			logs: { a0: [], a1: [] },
			wire,
			maxAgents: 5,
			slots: { running: 2, max: 5, queued: 0, totalAgents: 2, sessions: 1 },
		};
		const state = createClientState(snapshot);

		// The AGENT MAP is a plain-CLI top-down family tree and it is the ONLY map
		// renderer — in the split layout (any size) and in full screen alike. The
		// old graphical canvas (robot faces `│o_o│`, a `╭╮╰╯` ring, dotted `·`
		// paths with a travelling `●`, and a `═` wire under the sender) is gone
		// for good, so the map band must show the tree at every size.
		const mapBody = (frame: string): string[] => {
			const lines = stripAnsi(frame).split("\n");
			const header = lines.findIndex((line) => line.includes("AGENT MAP"));
			const rule = lines.findIndex((line) => /^├[─┴]+┤$/.test(line));
			const col = lines[header]!.indexOf("◆ AGENT MAP");
			expect(header).toBeGreaterThanOrEqual(0);
			expect(rule).toBeGreaterThan(header);
			return lines.slice(header + 1, rule).map((line) => line.slice(col));
		};
		const noGraphics = (band: string): void => {
			for (const glyph of ["o_o", "╭", "╮", "╰", "╯", "●", "═", "·"]) {
				expect(band).not.toContain(glyph);
			}
		};

		// ---- 1. default size (120x40): the tree in the right pane ----------
		const frame120 = renderFrame(state, 120, 40);
		const chips = stripAnsi(frame120);
		expect(chips).toContain("[L0]");
		expect(chips).toContain("[L1]");
		const band120 = mapBody(frame120).join("\n");
		noGraphics(band120);
		// one BOX per agent, one band per tree depth: the root box on the first
		// band and the child box on the second, joined by a connector row
		expect(band120).toContain("[L0] TO");
		expect(band120).toContain("[L1] Scout");
		expect(band120).toMatch(/┌─+┐/);
		expect(band120).toMatch(/└─+┬─+┘/);
		expect(band120).toMatch(/┌─+┴─+┐/);
		expect(chips).toContain("◆ AGENT MAP");
		// the active TO -> Scout link is the `⇄ <peer>` marker inside the SENDER's
		// box content row (lastFrom "a" -> TO)
		expect(band120).toMatch(/│ \[L0\] TO[^\n]*⇄ Scout[^\n]*│/);
		// ... and TO's own task snippet is on the trailing `▸` detail row, which is
		// drawn for the SELECTED agent only
		expect(band120).toMatch(/▸ \[L0\] TO[^\n]*— Orchestrate/);
		// the child row carries no marker — it is not the sender
		expect(band120.split("\n").find((l) => l.includes("[L1] Scout"))).not.toContain("⇄");

		// ---- 2. narrow frame (80x24): the same tree, still no graphics -----
		const frame80 = renderFrame(state, 80, 24);
		const narrowChips = stripAnsi(frame80);
		expect(narrowChips).toContain("[L0]");
		expect(narrowChips).toContain("[L1]");
		const band80 = mapBody(frame80).join("\n");
		noGraphics(band80);
		expect(band80).toContain("[L0] TO");
		expect(band80).toContain("[L1] Scout");
		// the boxes survive the narrow frame, connector row included
		expect(band80).toMatch(/└─+┬─+┘/);
		expect(band80).toMatch(/┌─+┴─+┐/);
		// 27 columns of pane still fits the talking marker next to the sender
		expect(band80).toMatch(/\[L0\] TO[^\n]*⇄ Sc/);

		// ---- 3. full screen (120x30): the same tree across the whole frame -
		const fsFrame = renderFrame({ ...state, mapFullscreen: true }, 120, 30);
		const fsLines = stripAnsi(fsFrame).split("\n");
		expect(fsLines.some((l) => l.includes("◆ AGENT MAP"))).toBe(true);
		const fsBand = fsLines.slice(
			fsLines.findIndex((l) => l.includes("AGENT MAP")) + 1,
			fsLines.findIndex((l) => /^├─+┤$/.test(l)),
		).join("\n");
		noGraphics(fsBand);
		expect(fsBand).toContain("[L0] TO");
		expect(fsBand).toContain("[L1] Scout");
		// the same boxes and connector row, now across the whole frame
		expect(fsBand).toMatch(/┌─+┐/);
		expect(fsBand).toMatch(/└─+┬─+┘/);
		expect(fsBand).toMatch(/┌─+┴─+┐/);
		// the talking marker rides the sender's box, not the `▸` detail row
		expect(fsBand).toMatch(/│ \[L0\] TO[^\n]*⇄ Scout[^\n]*│/);
		// the trailing `▸` detail row carries the SELECTED agent's task (TO here),
		// and only that one — a non-selected agent's task is never drawn
		expect(fsBand).toMatch(/▸ \[L0\] TO[^\n]*— Orchestrate/);
		expect(fsBand).not.toContain("— Scout the repo");
	});
});
