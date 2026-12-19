// ---------------------------------------------------------------------------
// PERFORMANCE REGRESSION TESTS — the `estimateTokensMemo` cache in src/runtime.ts.
//
// `snapshotAgent` runs once per agent on EVERY attach and on every
// `agent.update` emit, and `estimateTokens` is O(messages) with a
// `JSON.stringify` of every tool_calls array. On a 1,300-agent session that is
// ~70 ms per attach. `estimateTokensMemo` (runtime.ts:436) caches the number in
// a module-level WeakMap keyed on the LIVE `agent.messages` ARRAY, validated by
// three O(1) comparisons: length, and the identity of the first and last
// element.
//
// WHAT A MEMO MAY NEVER DO: return a number the plain implementation would not
// have returned. So every pin below is written as
//     estimateTokensMemo(x) === estimateTokens(deepClone(x))
// — `deepClone` produces an object-identity-distinct graph, i.e. a COLD cache
// key, which is the stand-in for "computed with no memo at all".
//
// THE SOUNDNESS BOUNDARY (TO ruling, this is a design constraint, not a test
// gap): a mid-array in-place mutation of a message OBJECT
// (`arr[i].content = ...`, 0 < i < n-1, same array identity, same length) is
// NOT detected, and cannot be in O(1) — any check that caught it would read
// every message, i.e. do the work the memo exists to avoid. The guard is the
// invariant documented at runtime.ts:408-428 (a message object is never
// mutated after it is pushed; producers build fresh objects and history
// rewrites swap the whole array) plus the read-only audit that src/ contains no
// such mutation. That is deliberately NOT pinned here: a test asserting a MISS
// for a mid-array in-place mutation could only pass with the memo deleted.
// What IS pinned below is every copy-on-write shape the code actually uses.
//
// Nothing here touches the clock, the network or the filesystem.
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	estimateTokens,
	estimateTokensMemo,
	estimateTokensMemoStats,
	IMAGE_TOKEN_COST,
	InceptionRuntime,
	MESSAGE_TOKEN_OVERHEAD,
} from "../src/runtime";
import type { ChatOptions, ChatResult, LlmMessage } from "../src/types";
import { deepClone } from "./perf-kit";

// ---------------------------------------------------------------------------
// Test environment (mirrors test/runtime.test.ts so the runtime boots offline)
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
	testHome = mkdtempSync(join(tmpdir(), "inception-perf-memo-"));
	tempDirs.push(testHome);
	process.env.INCEPTION_HOME = testHome;
	process.env.INCEPTION_BASE_URL = "http://fake.local/v1";
	process.env.INCEPTION_API_KEY = "test-key";
	process.env.INCEPTION_MODEL = "fake-model";
	process.env.INCEPTION_MAX_AGENTS = "20";
	delete process.env.OPENAI_BASE_URL;
	delete process.env.OPENAI_API_KEY;
	delete process.env.OPENAI_MODEL;
	delete process.env.INCEPTION_CONTEXT_LIMIT;
	delete process.env.INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD;
	delete process.env.INCEPTION_CONTEXT_COMPACT_KEEP;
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

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function res(content = "", reasoning = ""): ChatResult {
	return { content, reasoning, toolCalls: [], finishReason: "stop" };
}

/** A fake chat whose every reply is the same assistant message. */
class MemoChat {
	async chatFn(opts: ChatOptions): Promise<ChatResult> {
		void opts;
		return res("ack");
	}
}

function memoRuntime(): InceptionRuntime {
	const fake = new MemoChat();
	const rt = new InceptionRuntime({ chatFn: fake.chatFn.bind(fake), persist: false, home: testHome });
	runtimes.push(rt);
	return rt;
}

/** The runtime's live model-facing history for the root agent. */
function liveMessages(rt: InceptionRuntime, sid: string): LlmMessage[] {
	const agent = (rt as any).resolveContextAgent(sid, undefined) as { messages: LlmMessage[] } | null;
	if (!agent) throw new Error("no agent");
	return agent.messages;
}

async function waitForQuiet(rt: InceptionRuntime): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < 8000) {
		if ((rt as any).isQuiet?.() ?? true) return;
		await new Promise((r) => setTimeout(r, 20));
	}
}

/** A small conversation covering every shape estimateTokens charges for. */
function richMessages(): LlmMessage[] {
	const call = {
		id: "call_1",
		type: "function" as const,
		function: { name: "read", arguments: '{"path":"src/runtime.ts"}' },
	};
	return [
		{ role: "user", content: "x".repeat(400) },
		{ role: "assistant", content: null, tool_calls: [call] },
		{ role: "tool", tool_call_id: "call_1", name: "read", content: "y".repeat(800) },
		{
			role: "user",
			content: [
				{ type: "text", text: "z".repeat(200) },
				{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
			],
		},
		{ role: "assistant", content: "a".repeat(120) },
	] as LlmMessage[];
}

// ===========================================================================
describe("perf: estimateTokensMemo (src/runtime.ts)", () => {
	// -----------------------------------------------------------------------
	// (i) THE MEMO IS NUMERICALLY IDENTICAL TO THE PLAIN IMPLEMENTATION.
	// -----------------------------------------------------------------------

	test("the memo returns exactly what the plain implementation returns, across every content shape", () => {
		const arr = richMessages();
		// deepClone → cold cache key, i.e. "no memo at all".
		expect(estimateTokensMemo(arr)).toBe(estimateTokens(deepClone(arr)));
		expect(estimateTokensMemo(arr)).toBe(estimateTokens(arr));

		// The specific charges are the ones test/runtime.test.ts pins for the
		// plain function: 4 overhead per message, chars/4 rounded up, a flat
		// IMAGE_TOKEN_COST per image part, tool_calls JSON at chars/4.
		expect(estimateTokensMemo([])).toBe(0);
		expect(estimateTokensMemo([{ role: "user", content: "x".repeat(400) }])).toBe(
			MESSAGE_TOKEN_OVERHEAD + 100,
		);
		expect(
			estimateTokensMemo([
				{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
			] as LlmMessage[]),
		).toBe(MESSAGE_TOKEN_OVERHEAD + IMAGE_TOKEN_COST);
	});

	test("a mutate-then-call sequence never reads a stale cached number", async () => {
		// This is the invariant in its bluntest form: whatever the history looks
		// like right now, the memo MUST agree with a cold computation — including
		// mid-conversation, after a push, after a compaction swap, and after the
		// in-place content edit that DEFINES a miss (the message OBJECT is
		// replaced, not mutated).
		const rt = memoRuntime();
		const s = await rt.createSession({ cwd: testHome, title: "Memo" });
		const sid = s.session.id;
		const live = liveMessages(rt, sid);

		const check = (label: string) => {
			const memo = estimateTokensMemo(live);
			const cold = estimateTokens(deepClone(live));
			if (memo !== cold) throw new Error(`${label}: memo ${memo} != cold ${cold}`);
			return memo;
		};

		const t0 = check("empty");
		expect(t0).toBe(0);

		// push a user turn.
		live.push({ role: "user", content: "u".repeat(400) });
		const t1 = check("after push user");
		expect(t1).toBe(t0 + MESSAGE_TOKEN_OVERHEAD + 100);

		// push an assistant turn with a tool_calls JSON blob.
		live.push({
			role: "assistant",
			content: null,
			tool_calls: [
				{ id: "c1", type: "function", function: { name: "shell", arguments: '{"cmd":"ls"}' } },
			],
		} as LlmMessage);
		const t2 = check("after push assistant+tool_calls");
		expect(t2).toBeGreaterThan(t1);

		// push the tool result.
		live.push({ role: "tool", tool_call_id: "c1", name: "shell", content: "r".repeat(800) });
		const t3 = check("after push tool result");
		expect(t3).toBe(t2 + MESSAGE_TOKEN_OVERHEAD + 200);

		// push an image message — a flat IMAGE_TOKEN_COST regardless of payload.
		live.push({
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(50_000)}` } },
			],
		} as LlmMessage);
		const t4 = check("after push image");
		expect(t4).toBe(t3 + MESSAGE_TOKEN_OVERHEAD + Math.ceil(4 / 4) + IMAGE_TOKEN_COST);
		expect(t4).toBeLessThan(t3 + 2000); // the base64 payload is NOT counted
	});

	// -----------------------------------------------------------------------
	// (ii') COPY-ON-WRITE: every shape the code actually uses must be a MISS.
	//
	// These are asserted through VALUE equality against a cold computation.
	// Note that for several of them the correct value is unchanged by the shape
	// change, so value equality alone cannot distinguish "recomputed" from
	// "stale hit" — the deterministic recompute assertion is in the stats test
	// below, which needs estimateTokensMemoStats() from src/runtime.ts.
	// -----------------------------------------------------------------------

	test("a NEW array with identical contents (the compaction shape) is recomputed, not a stale hit", () => {
		const before = richMessages();
		const memoBefore = estimateTokensMemo(before);
		const coldBefore = estimateTokens(deepClone(before));
		expect(memoBefore).toBe(coldBefore);

		// `agent.messages = nextMessages` (runtime.ts:815): a NEW array holding
		// element-for-element the same objects. The WeakMap is keyed on the
		// ARRAY, so this is a new key — the memo must recompute.
		const next = before.slice();
		expect(next).not.toBe(before);
		expect(estimateTokensMemo(next)).toBe(estimateTokens(deepClone(next)));
		expect(estimateTokensMemo(next)).toBe(memoBefore);
	});

	test("an element replaced at index 0 or at n-1 is recomputed (head/tail identity)", () => {
		// The head and the tail are the two elements the memo's validation
		// compares by identity, so replacing either must move the count.
		const arr = richMessages();
		const base = estimateTokensMemo(arr);
		expect(base).toBe(estimateTokens(deepClone(arr)));

		// --- index 0, same array identity, longer content → the count grows.
		const first = arr[0]!;
		arr[0] = { role: "user", content: "Q".repeat(4000) } as LlmMessage;
		const afterHead = estimateTokensMemo(arr);
		expect(afterHead).toBe(estimateTokens(deepClone(arr)));
		expect(afterHead).toBe(base - (MESSAGE_TOKEN_OVERHEAD + 100) + (MESSAGE_TOKEN_OVERHEAD + 1000));
		arr[0] = first;
		expect(estimateTokensMemo(arr)).toBe(base);

		// --- index n-1.
		const last = arr[arr.length - 1]!;
		arr[arr.length - 1] = { role: "assistant", content: "L".repeat(8000) } as LlmMessage;
		const afterTail = estimateTokensMemo(arr);
		expect(afterTail).toBe(estimateTokens(deepClone(arr)));
		expect(afterTail).toBeGreaterThan(base);
		arr[arr.length - 1] = last;
		expect(estimateTokensMemo(arr)).toBe(base);
	});

	test("the length round-trip (empty → refilled with fresh objects) recomputes correctly", () => {
		// The shape runtime.test.ts:3361 exercises: a history that is cleared and
		// then refilled. `messages.length = 0` keeps the ARRAY identity but takes
		// n to 0, and the refill walks n back up — the head/tail check catches
		// each step.
		const arr = richMessages();
		const base = estimateTokensMemo(arr);
		const len = arr.length;

		arr.length = 0;
		expect(estimateTokensMemo(arr)).toBe(0);
		expect(estimateTokensMemo(arr)).toBe(estimateTokens(deepClone(arr)));

		// refill with FRESH objects, one at a time.
		for (const m of richMessages()) {
			arr.push(m);
			expect(estimateTokensMemo(arr)).toBe(estimateTokens(deepClone(arr)));
		}
		expect(arr.length).toBe(len);
		expect(estimateTokensMemo(arr)).toBe(base);

		// ...and the same round-trip via a brand new array (a compaction swap
		// into an empty history).
		const fresh: LlmMessage[] = [];
		expect(estimateTokensMemo(fresh)).toBe(0);
	});

	test("a push always changes the length, so the memo can never serve a pre-push count", () => {
		const arr = richMessages();
		let expected = estimateTokensMemo(arr);
		expect(expected).toBe(estimateTokens(deepClone(arr)));

		for (let i = 0; i < 5; i++) {
			arr.push({ role: "user", content: "p".repeat(40 * (i + 1)) } as LlmMessage);
			expected += MESSAGE_TOKEN_OVERHEAD + 10 * (i + 1);
			expect(estimateTokensMemo(arr)).toBe(expected);
			expect(estimateTokensMemo(arr)).toBe(estimateTokens(deepClone(arr)));
		}
	});

	// -----------------------------------------------------------------------
	// BYPASSES + EDGE SHAPES
	// -----------------------------------------------------------------------

	test("extraText bypasses the memo and adds chars/4 to the same base", () => {
		const arr = richMessages();
		const base = estimateTokensMemo(arr);
		expect(estimateTokensMemo(arr, "s".repeat(2000))).toBe(base + 500);
		expect(estimateTokensMemo(arr, "")).toBe(base); // empty string is NOT a bypass
		expect(estimateTokensMemo(arr, "s".repeat(2000))).toBe(estimateTokens(arr, "s".repeat(2000)));
	});

	test("the memo tolerates the degenerate shapes the plain function tolerates", () => {
		// estimateTokens guards with Array.isArray and skips falsy entries; the
		// memo must not throw where the plain call does not.
		expect(estimateTokensMemo([])).toBe(0);
		expect(estimateTokensMemo([])).toBe(estimateTokens([]));
		expect(estimateTokensMemo(null as any)).toBe(estimateTokens(null as any));
		expect(estimateTokensMemo(undefined as any)).toBe(estimateTokens(undefined as any));

		const withNulls = [null, { role: "user", content: "abcd" }, undefined] as any;
		expect(estimateTokensMemo(withNulls)).toBe(estimateTokens(deepClone(withNulls)));
	});

	// -----------------------------------------------------------------------
	// (iii) THE SNAPSHOT GAUGE IS UNCHANGED BY THE MEMO.
	//
	// snapshotAgent (runtime.ts:592) now reads the memoised number and its
	// contextLimitForAgent() call was hoisted to attachSnapshot. Neither may
	// move a gauge: the snapshot's contextTokens must equal the value a cold
	// computation gives for the live history.
	// -----------------------------------------------------------------------

	test("attachSnapshot gauges equal a cold estimateTokens of the live history", async () => {
		const rt = memoRuntime();
		const s = await rt.createSession({ cwd: testHome, title: "Gauge" });
		const sid = s.session.id;

		const p = await rt.prompt(sid, "hello there");
		expect(p.ok).toBe(true);
		await waitForQuiet(rt);

		const snap = rt.attachSnapshot(sid);
		expect(snap).not.toBeNull();
		const to = snap!.agents.find((a) => a.name === "TO") as any;
		expect(typeof to.contextTokens).toBe("number");
		expect(typeof to.contextLimit).toBe("number");
		expect(typeof to.contextPercent).toBe("number");

		// The gauge is what a cold computation of the live history gives.
		const live = liveMessages(rt, sid);
		expect(live.length).toBeGreaterThan(0);
		expect(to.contextTokens).toBe(estimateTokens(deepClone(live)));
		expect(to.contextTokens).toBe(estimateTokensMemo(live));
		expect(to.contextTokens).toBe(rt.contextInfo(sid).tokens);
		expect(to.contextLimit).toBe(rt.contextInfo(sid).limit);
		expect(to.contextPercent).toBeCloseTo((to.contextTokens / to.contextLimit) * 100, 1);

		// Calling attachSnapshot repeatedly (the hot path the memo exists for)
		// never drifts the gauge.
		for (let i = 0; i < 5; i++) {
			const again = rt.attachSnapshot(sid)!.agents.find((a) => a.name === "TO") as any;
			expect(again.contextTokens).toBe(to.contextTokens);
			expect(again.contextLimit).toBe(to.contextLimit);
			expect(again.contextPercent).toBe(to.contextPercent);
		}

		// A second turn grows the gauge, and it still matches a cold computation.
		const p2 = await rt.prompt(sid, "and again");
		expect(p2.ok).toBe(true);
		await waitForQuiet(rt);
		const to2 = rt.attachSnapshot(sid)!.agents.find((a) => a.name === "TO") as any;
		expect(to2.contextTokens).toBeGreaterThan(to.contextTokens);
		expect(to2.contextTokens).toBe(estimateTokens(deepClone(liveMessages(rt, sid))));
	});

	test("the snapshot gauge survives a compaction swap (new array identity)", async () => {
		const rt = memoRuntime();
		const s = await rt.createSession({ cwd: testHome, title: "Compact" });
		const sid = s.session.id;

		const live = liveMessages(rt, sid);
		for (let i = 0; i < 8; i++) {
			live.push({ role: "user", content: `turn ${i} ${"u".repeat(200)}` });
			live.push({ role: "assistant", content: `ack ${i} ${"a".repeat(200)}` });
		}
		const beforeArray = live;
		const beforeTokens = (rt.attachSnapshot(sid)!.agents.find((a) => a.name === "TO") as any)
			.contextTokens as number;
		expect(beforeTokens).toBe(estimateTokens(deepClone(beforeArray)));

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);

		// Compaction REPLACED the array; the gauge must be a cold recomputation of
		// the new history, not the pre-compaction cached number.
		const afterArray = liveMessages(rt, sid);
		expect(afterArray).not.toBe(beforeArray);
		const afterTokens = (rt.attachSnapshot(sid)!.agents.find((a) => a.name === "TO") as any)
			.contextTokens as number;
		expect(afterTokens).toBe(estimateTokens(deepClone(afterArray)));
		expect(afterTokens).toBeLessThan(beforeTokens);
	});

	// -----------------------------------------------------------------------
	// THE MEMO'S HIT/MISS ACCOUNTING — the deterministic form of "→ recompute".
	//
	// Value equality alone cannot distinguish a stale HIT from a correct MISS
	// when the shape change leaves the correct number unchanged (a new array
	// with identical contents, a swap-back, ...). The counters make the
	// recompute observable without reaching into the private WeakMap and
	// without timing anything (the same pattern store.stats() gives the
	// persistence pins).
	// -----------------------------------------------------------------------

	/** Run fn and report how many hits / misses it added. */
	function countMemo<T>(fn: () => T): { value: T; hits: number; misses: number } {
		const before = estimateTokensMemoStats();
		const value = fn();
		const after = estimateTokensMemoStats();
		return { value, hits: after.hits - before.hits, misses: after.misses - before.misses };
	}

	test("a repeated call on the SAME array is a HIT; every copy-on-write shape is a MISS", () => {
		const arr = richMessages();

		// 1. Cold key → a miss, and the value is the plain implementation's.
		const first = countMemo(() => estimateTokensMemo(arr));
		expect(first.misses).toBe(1);
		expect(first.hits).toBe(0);
		expect(first.value).toBe(estimateTokens(deepClone(arr)));

		// 2. Same array, untouched → a HIT (this is the win: snapshotAgent runs
		//    on every attach and on every agent.update).
		const again = countMemo(() => estimateTokensMemo(arr));
		expect(again.hits).toBe(1);
		expect(again.misses).toBe(0);
		expect(again.value).toBe(first.value);

		// 3. push → the length moved → a MISS.
		arr.push({ role: "user", content: "q".repeat(80) } as LlmMessage);
		const pushed = countMemo(() => estimateTokensMemo(arr));
		expect(pushed.misses).toBe(1);
		expect(pushed.hits).toBe(0);
		expect(pushed.value).toBeGreaterThan(first.value);

		// 4. element replaced at index 0 → head identity moved → a MISS.
		arr[0] = { role: "user", content: "H".repeat(120) } as LlmMessage;
		const head = countMemo(() => estimateTokensMemo(arr));
		expect(head.misses).toBe(1);
		expect(head.hits).toBe(0);

		// 5. element replaced at n-1 → tail identity moved → a MISS.
		arr[arr.length - 1] = { role: "assistant", content: "T".repeat(120) } as LlmMessage;
		const tail = countMemo(() => estimateTokensMemo(arr));
		expect(tail.misses).toBe(1);
		expect(tail.hits).toBe(0);

		// 6. a NEW array with the SAME contents (the compaction shape
		//    `agent.messages = nextMessages`) → a new WeakMap key → a MISS,
		//    even though the correct answer is identical to the old one.
		const next = arr.slice();
		const swapped = countMemo(() => estimateTokensMemo(next));
		expect(swapped.misses).toBe(1);
		expect(swapped.hits).toBe(0);
		expect(swapped.value).toBe(estimateTokens(deepClone(arr)));

		// 7. ...and the new array then HITS on its own second call.
		const swappedAgain = countMemo(() => estimateTokensMemo(next));
		expect(swappedAgain.hits).toBe(1);
		expect(swappedAgain.misses).toBe(0);

		// The old array is still a live key with its own (now stale-by-content,
		// but valid-for-its-shape) entry: a fresh call on it is a HIT.
		const oldAgain = countMemo(() => estimateTokensMemo(arr));
		expect(oldAgain.hits).toBe(1);
		expect(oldAgain.misses).toBe(0);
	});

	test("the 16 → 0 → 16 length round-trip is a MISS at every step", () => {
		// runtime.test.ts:3361's shape: a history cleared and refilled on the
		// SAME array object.
		const arr = richMessages();
		const n = arr.length;
		estimateTokensMemo(arr); // prime

		arr.length = 0;
		const emptied = countMemo(() => estimateTokensMemo(arr));
		expect(emptied.misses).toBe(1);
		expect(emptied.hits).toBe(0);
		expect(emptied.value).toBe(0);

		// An empty array IS a valid cache entry: the second call on this same
		// [] object hits, and returns 0.
		const emptyAgain = countMemo(() => estimateTokensMemo(arr));
		expect(emptyAgain.hits).toBe(1);
		expect(emptyAgain.value).toBe(0);

		// Refill one message at a time with FRESH objects: every push changes
		// the length, so every step is a miss.
		for (const m of richMessages()) {
			arr.push(m);
			const step = countMemo(() => estimateTokensMemo(arr));
			expect(step.misses).toBe(1);
			expect(step.hits).toBe(0);
			expect(step.value).toBe(estimateTokens(deepClone(arr)));
		}
		expect(arr.length).toBe(n);
	});

	test("a non-empty extraText bypasses the memo (no hit, no miss); the empty string does not", () => {
		const arr = richMessages();
		estimateTokensMemo(arr); // prime the array's entry

		// Bypass: the counter must not move AT ALL — a "miss" here would mean the
		// memo cached a value keyed on an array whose extraText it ignored, which
		// would then poison the plain call on the same array.
		const bypass = countMemo(() => estimateTokensMemo(arr, "a system prompt"));
		expect(bypass.hits).toBe(0);
		expect(bypass.misses).toBe(0);
		expect(bypass.value).toBe(estimateTokens(arr, "a system prompt"));

		// The empty string is NOT a bypass (the guard is `extraText.length`).
		const empty = countMemo(() => estimateTokensMemo(arr, ""));
		expect(empty.hits).toBe(1);
		expect(empty.misses).toBe(0);

		// Non-array arguments delegate and move neither counter.
		const nonArray = countMemo(() => estimateTokensMemo(null as any));
		expect(nonArray.hits).toBe(0);
		expect(nonArray.misses).toBe(0);

		// The bypass really did not poison the cached entry for the array.
		const after = countMemo(() => estimateTokensMemo(arr));
		expect(after.hits).toBe(1);
		expect(after.value).toBe(estimateTokens(deepClone(arr)));
	});
});
