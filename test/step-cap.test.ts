/**
 * Step-cap pinning.
 *
 * INCEPTION no longer caps an agent's run loop at 80 LLM steps. The default
 * `DEFAULT_MAX_STEPS` is 0, which src/runtime.ts reads as "unlimited": a run
 * ends when the model answers without a tool call, when it is aborted, or when
 * the daemon shuts down. A positive `maxSteps` in config.json is an explicit
 * opt-in ceiling.
 *
 * Nothing else in test/ touches `maxSteps`, so these three tests are the only
 * thing standing between the removal of the cap and a silent re-introduction of
 * the old `Reached max steps (80) for this run; ending turn.` truncation.
 *
 * Local harness (deliberately re-declared, not imported from runtime.test.ts,
 * which exports nothing): a FakeChat whose TO handler is scripted per call, a
 * temp INCEPTION_HOME per test, and the same waitFor/agentOf/logsOf helpers.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_STEPS } from "../src/config";
import { InceptionRuntime } from "../src/runtime";
import type {
	AgentSnapshot,
	ChatFn,
	ChatOptions,
	ChatResult,
	LogEntry,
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
] as const;

let savedEnv: Record<string, string | undefined> = {};
let tempDirs: string[] = [];
let runtimes: InceptionRuntime[] = [];
let testHome = "";

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	testHome = mkdtempSync(join(tmpdir(), "inception-stepcap-test-"));
	tempDirs.push(testHome);
	process.env.INCEPTION_HOME = testHome;
	// Deterministic fake provider config so resolveProviderAsync() resolves even
	// though the fake ChatFn never touches the network.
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
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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

/**
 * Write config.json into the temp INCEPTION_HOME *before* the runtime is
 * constructed. `InceptionRuntime`'s constructor calls `loadConfig()`, which
 * reads `<INCEPTION_HOME>/config.json` — that is the only public way to inject
 * `maxSteps` (RuntimeOptions has just `chatFn`, `persist` and `home`).
 */
function writeConfig(cfg: Record<string, unknown>): void {
	writeFileSync(join(testHome, "config.json"), JSON.stringify(cfg, null, 2), "utf8");
}

function newRuntime(fake: FakeChat, opts: { persist?: boolean } = {}): InceptionRuntime {
	const rt = new InceptionRuntime({
		chatFn: fake.chatFn,
		persist: opts.persist ?? false,
		home: testHome,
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

interface FakeCall {
	opts: ChatOptions;
	agentName: string;
	agentId: string;
	system: string;
	messages: ChatOptions["messages"];
	toolNames: string[];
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
	const timeoutMs = opts.timeoutMs ?? 20000;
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
		await Bun.sleep(5);
	}
	throw new Error(
		`Timed out after ${timeoutMs}ms waiting for ${label}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`,
	);
}

/**
 * A tool that costs effectively nothing and touches neither disk nor a shell:
 * `list_agents` is pure in-memory (src/runtime.ts handleListAgents -> treeText),
 * so 100 steps stay well under a second. The `shell` tool would spawn a
 * PowerShell process per step, which is orders of magnitude slower.
 */
const CHEAP_TOOL: [string, any] = ["list_agents", {}];

/** Any log line that mentions a step cap, in either the old or the new wording. */
function stepCapLines(log: LogEntry[]): LogEntry[] {
	return log.filter((l) => /max steps|step limit/i.test(l.text ?? ""));
}

// ===========================================================================
// 1. The default is unlimited: 100 tool steps, then the model stops on its own
// ===========================================================================

describe("step cap", () => {
	test(
		"an agent runs more than 80 steps and finishes on its own",
		async () => {
			const TOOL_STEPS = 100; // > the old DEFAULT_MAX_STEPS of 80
			const FINAL = "ALL_STEPS_DONE";

			const fake = new FakeChat();
			let n = 0;
			fake.on("TO", () => {
				n++;
				if (n <= TOOL_STEPS) return toolStep([CHEAP_TOOL]);
				return res(FINAL);
			});

			const rt = newRuntime(fake, { persist: false });
			const s = await rt.createSession({ cwd: testHome });
			const sid = s.session.id;
			const rootId = s.session.rootAgentId;

			const started = Date.now();
			expect(await rt.prompt(sid, "keep working until you are done")).toEqual({ ok: true });

			// Wait on the RUN ending, not on a turn count: `prompt()` starts the run
			// synchronously, so "idle with the slots quiet" means the loop is over
			// however it ended. A step cap then shows up as a crisp failed assertion
			// below instead of a slow timeout. (`waitFor` only resolves truthy, hence
			// the `!` to narrow the nullable predicate result for the type checker.)
			const to = (await waitFor(
				() => {
					const a = agentOf(rt, sid, "TO");
					// No turn-count condition here on purpose: `prompt()` marks the agent
					// `running` synchronously before returning, so "idle + slots quiet"
					// means the loop is over however it ended.
					return a && a.status === "idle" && rt.getSlots().running === 0 ? a : null;
				},
				{ label: "TO's first run to end" },
			))!;
			const elapsedMs = Date.now() - started;

			// The run went past the old 80-step ceiling...
			expect(to.turns).toBe(TOOL_STEPS + 1);
			expect(to.turns).toBeGreaterThan(80);
			expect(to.turns).toBe(fake.calls.length); // one LLM call per turn, no retries
			expect(fake.calls.length).toBe(TOOL_STEPS + 1);

			// ...and ended because the MODEL stopped calling tools, not because a
			// counter ran out: the last scripted answer was plain text and it became
			// the agent's result.
			const last = fake.calls[fake.calls.length - 1];
			expect(last.lastUser).toBe("keep working until you are done");
			expect(to.status).toBe("idle");
			expect(to.error).toBeNull();
			expect(to.result).toBe(FINAL);

			const log = logsOf(rt, sid, rootId);
			expect(log.some((l) => l.type === "assistant" && l.text === FINAL)).toBe(true);
			// Exactly one assistant text entry: the 100 tool-calling steps produced
			// no prose, so the final answer is the only thing the agent "said".
			expect(log.filter((l) => l.type === "assistant").length).toBe(1);
			// Every one of the 100 tool calls actually ran (log is capped at the last
			// 500 entries, and 1 user + 100*(call+result) + 1 assistant = 202).
			expect(log.filter((l) => l.type === "tool_call").length).toBe(TOOL_STEPS);
			expect(log.filter((l) => l.type === "tool_result").length).toBe(TOOL_STEPS);

			// THE REGRESSION GUARD. With DEFAULT_MAX_STEPS = 80 the loop would have
			// stopped at 80 turns and logged
			//   "Reached max steps (80) for this run; ending turn."
			// and the run would have ended with 80 turns, not 101.
			expect(stepCapLines(log)).toEqual([]);
			expect(log.some((l) => /reached max steps/i.test(l.text ?? ""))).toBe(false);

			// Sanity: the fake was cheap enough to keep this test sub-second-ish.
			expect(elapsedMs).toBeLessThan(15000);
		},
		30000,
	);

	// =========================================================================
	// 2. An explicit positive maxSteps is still an opt-in ceiling
	// =========================================================================

	test(
		"an explicit maxSteps in config is still honoured as an opt-in ceiling",
		async () => {
			// maxSteps lives in config.json under INCEPTION_HOME; the runtime reads it
			// in its constructor, so it must exist before `newRuntime`.
			writeConfig({ maxSteps: 5 });

			const fake = new FakeChat();
			fake.on("TO", () => toolStep([CHEAP_TOOL])); // never stops on its own

			const rt = newRuntime(fake, { persist: false });
			const s = await rt.createSession({ cwd: testHome });
			const sid = s.session.id;
			const rootId = s.session.rootAgentId;

			expect(await rt.prompt(sid, "loop forever")).toEqual({ ok: true });

			const to = (await waitFor(
				() => {
					const a = agentOf(rt, sid, "TO");
					return a && a.status === "idle" && a.turns >= 5 && rt.getSlots().running === 0 ? a : null;
				},
				{ label: "TO stopped by the configured maxSteps" },
			))!;

			// The ceiling is honoured exactly: 5 loop iterations, 5 LLM calls.
			expect(to.turns).toBe(5);
			expect(fake.calls.length).toBe(5);

			const log = logsOf(rt, sid, rootId);
			const notice = stepCapLines(log);
			expect(notice.length).toBe(1);
			expect(notice[0].type).toBe("info");
			expect(notice[0].text).toBe(
				"Reached the configured max steps (5) for this run; ending turn.",
			);
			// No prose was produced, so the run records the step-limit marker instead
			// of a model answer.
			expect(to.result).toBe("(stopped: step limit reached)");
			expect(to.status).toBe("idle");
		},
		30000,
	);

	// =========================================================================
	// 3. `maxSteps: 0` and a missing `maxSteps` both mean unlimited
	// =========================================================================

	test("maxSteps: 0 and a missing maxSteps both mean unlimited", async () => {
		// The exported default itself.
		expect(DEFAULT_MAX_STEPS).toBe(0);

		// `RuntimeOptions` has no `config` field, so the only reachable way to
		// observe the resolved ceiling is the runtime instance. It is private, but
		// reading it is legitimate pinning of a resolved-config value.
		const maxStepsOf = (rt: InceptionRuntime): number =>
			(rt as unknown as { maxSteps: number }).maxSteps;

		// (a) config.json with no `maxSteps` at all.
		writeConfig({});
		const rtMissing = newRuntime(new FakeChat(), { persist: false });
		expect(maxStepsOf(rtMissing)).toBe(0);

		// (b) config.json with an explicit `maxSteps: 0`.
		writeConfig({ maxSteps: 0 });
		const rtZero = newRuntime(new FakeChat(), { persist: false });
		expect(maxStepsOf(rtZero)).toBe(0);

		// (b2) Unparseable / non-positive `maxSteps` values. `loadConfig()` validates
		// ONLY `maxAgents` and spreads `maxSteps` through verbatim (src/config.ts
		// `{ ...raw, maxAgents }`), so a hand-edited config.json can put anything
		// here — and the constructor must read every one of them as "unlimited"
		// rather than as a NaN comparison that would stop the loop at step 0.
		for (const bad of ["abc", -5, null, false, ""]) {
			writeConfig({ maxSteps: bad });
			const rtBad = newRuntime(new FakeChat(), { persist: false });
			expect(maxStepsOf(rtBad)).toBe(0);
		}

		// (c) Behaviour, preferred over internals: with an explicit `maxSteps: 0` the
		// run still goes past 80 steps and ends on the model's own plain-text answer.
		// A live 80-step cap (default or config) would stop this at 80 turns.
		writeConfig({ maxSteps: 0 });
		const fake = new FakeChat();
		let n = 0;
		fake.on("TO", () => {
			n++;
			if (n <= 85) return toolStep([CHEAP_TOOL]);
			return res("UNLIMITED_WITH_EXPLICIT_ZERO");
		});
		const rt = newRuntime(fake, { persist: false });
		const s = await rt.createSession({ cwd: testHome });
		const sid = s.session.id;

		expect(await rt.prompt(sid, "keep going")).toEqual({ ok: true });
		const to = (await waitFor(
			() => {
				const a = agentOf(rt, sid, "TO");
				return a && a.status === "idle" && a.turns > 85 && rt.getSlots().running === 0 ? a : null;
			},
			{ label: "TO idle past 85 turns with maxSteps: 0" },
		))!;
		expect(to.turns).toBe(86);
		expect(to.result).toBe("UNLIMITED_WITH_EXPLICIT_ZERO");
		expect(stepCapLines(logsOf(rt, sid, s.session.rootAgentId))).toEqual([]);
	}, 30000);
});
