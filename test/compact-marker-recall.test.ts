/**
 * Focused tests: the compacted-history marker message advertises the R6
 * `/recall` archive.
 *
 * The marker a compacted prefix collapses into is:
 *   `[compacted history — <n> earlier messages summarised] <COMPACT_MARKER_SUFFIX>\n<summary>`
 *
 * This file proves, against the REAL runtime (`InceptionRuntime.compactAgent`),
 * that:
 *   a) the marker's FIRST LINE ends with `COMPACT_MARKER_SUFFIX`, names
 *      `/recall`, and is a single line (the summary starts after a `\n`);
 *   b) the byte-identical `startsWith` prefix contract still holds;
 *   c) the mechanical-truncation fallback (summariser throws / returns
 *      whitespace) emits the same suffixed marker line;
 *   d) a second compaction of an already-compacted history is a no-op and does
 *      NOT duplicate the suffix;
 *   e) the exported constants themselves satisfy the invariants.
 *
 * Expectations are DERIVED from the imported `COMPACT_MARKER_PREFIX` /
 * `COMPACT_MARKER_SUFFIX` constants, so a wording change in src/runtime.ts does
 * not silently break this file — only a behaviour change does.
 *
 * Self-contained harness (minimal subset of test/runtime.test.ts's context
 * harness) so this file never runs another file's tests as a side effect.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	COMPACT_MARKER_PREFIX,
	COMPACT_MARKER_SUFFIX,
	DEFAULT_COMPACT_KEEP,
	InceptionRuntime,
} from "../src/runtime";
import type { ChatFn, ChatOptions, ChatResult, LlmMessage } from "../src/types";

// ---------------------------------------------------------------------------
// Test environment (own tmpdir + own env save/restore)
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
	testHome = mkdtempSync(join(tmpdir(), "inception-marker-recall-test-"));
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
// Fake chat plumbing (same shape as test/runtime.test.ts's CtxChat)
// ---------------------------------------------------------------------------

function res(content = "", reasoning = ""): ChatResult {
	return { content, reasoning, toolCalls: [], finishReason: "stop" };
}

class CtxChat {
	calls: ChatOptions[] = [];
	summariserCalls = 0;
	mainCalls = 0;
	private onMain: (ctx: { lastUser: string }) => ChatResult | Promise<ChatResult>;
	private onSummary: (body: string) => ChatResult | Promise<ChatResult>;

	constructor(
		onMain: (ctx: { lastUser: string }) => ChatResult | Promise<ChatResult>,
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
			return await this.onMain({ lastUser });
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

/** New session in the fake home. */
async function newSession(rt: InceptionRuntime, title: string): Promise<string> {
	const s = await rt.createSession({ cwd: testHome, title });
	return s.session.id;
}

/** Content of the compacted marker message (head of the history). */
function markerContent(rt: InceptionRuntime, sid: string, ref?: string): string {
	const msgs = ctxMessages(rt, sid, ref);
	const head = msgs[0] as { role: string; content: unknown } | undefined;
	if (!head) throw new Error("history is empty — no marker message");
	expect(head.role).toBe("user");
	return String(head.content);
}

/** First line of a marker message — the part that must advertise /recall. */
function markerLine(content: string): string {
	return content.split("\n")[0];
}

/** How many times `needle` occurs in `haystack` (non-overlapping). */
function countOf(haystack: string, needle: string): number {
	if (!needle) return 0;
	return haystack.split(needle).length - 1;
}

/** The byte-identical head of the marker line for a given dropped count. */
function expectedHead(dropped: number): string {
	return `[compacted history — ${dropped} earlier messages summarised]`;
}

/** Seed 8 pairs (16 messages) — comfortably above MIN_COMPACT_MESSAGES (12). */
const SEED_PAIRS = 8;
const SEED_MESSAGES = SEED_PAIRS * 2;
/** 16 messages with DEFAULT_COMPACT_KEEP (8) kept -> 8 dropped / summarised. */
const SEED_DROPPED = SEED_MESSAGES - DEFAULT_COMPACT_KEEP;

// ---------------------------------------------------------------------------
// (e) The exported constants
// ---------------------------------------------------------------------------

describe("compacted-history marker constants", () => {
	test("COMPACT_MARKER_PREFIX is the byte-identical '[compacted history'", () => {
		expect(COMPACT_MARKER_PREFIX).toBe("[compacted history");
		// No trailing space, no bracket, no newline: the count follows directly.
		expect(COMPACT_MARKER_PREFIX.startsWith("[")).toBe(true);
		expect(COMPACT_MARKER_PREFIX.includes("\n")).toBe(false);
	});

	test("COMPACT_MARKER_SUFFIX names /recall and is a single line", () => {
		expect(typeof COMPACT_MARKER_SUFFIX).toBe("string");
		expect(COMPACT_MARKER_SUFFIX.length).toBeGreaterThan(0);
		expect(COMPACT_MARKER_SUFFIX).toContain("/recall");
		expect(COMPACT_MARKER_SUFFIX).toContain("/recall <query>");
		// A single line on purpose: it must not break the one-line marker contract.
		expect(COMPACT_MARKER_SUFFIX.includes("\n")).toBe(false);
		expect(COMPACT_MARKER_SUFFIX.includes("\r")).toBe(false);
		// Trimmed: no leading/trailing whitespace to make the join ambiguous.
		expect(COMPACT_MARKER_SUFFIX).toBe(COMPACT_MARKER_SUFFIX.trim());
		// The suffix must never re-state the prefix (that would duplicate it).
		expect(COMPACT_MARKER_SUFFIX.includes(COMPACT_MARKER_PREFIX)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// (a) + (b) the real compaction marker
// ---------------------------------------------------------------------------

describe("compacted-history marker from a real compaction", () => {
	test("the marker's first line ends with COMPACT_MARKER_SUFFIX and names /recall", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("SUMMARY_FOR_RECALL_POINTER"),
		);
		const rt = ctxRuntime(fake);
		const sid = await newSession(rt, "MarkerRecall");
		seedPairs(rt, sid, SEED_PAIRS);
		expect(ctxMessages(rt, sid).length).toBe(SEED_MESSAGES);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(r.error).toBeUndefined();
		expect(fake.summariserCalls).toBe(1);
		expect(r.messagesBefore).toBe(SEED_MESSAGES);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1); // 8 kept + marker

		const content = markerContent(rt, sid);
		const line = markerLine(content);

		// (a) the FIRST LINE advertises the archive ...
		expect(line).toContain("/recall");
		expect(line.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		// ... it is a single line: `\n` separates it from the summary body ...
		expect(line.includes("\n")).toBe(false);
		expect(content).toContain("\n");
		expect(content.split("\n").length).toBeGreaterThan(1);
		// ... and the /recall pointer appears exactly once in the whole message.
		expect(countOf(content, "/recall")).toBe(1);

		// (b) the byte-identical startsWith contract is intact.
		expect(content.startsWith(COMPACT_MARKER_PREFIX)).toBe(true);
		expect(content.startsWith(expectedHead(SEED_DROPPED))).toBe(true);
		// The separator between `summarised]` and the suffix is a single ASCII space.
		expect(content.startsWith(`${expectedHead(SEED_DROPPED)} ${COMPACT_MARKER_SUFFIX}`)).toBe(true);
		// The suffix comes AFTER the closing bracket, never before the count.
		expect(line.startsWith("[compacted history —")).toBe(true);
		expect(line.indexOf("summarised]")).toBeLessThan(line.indexOf(COMPACT_MARKER_SUFFIX));

		// The summary itself still lives on the following line(s).
		expect(content).toContain("SUMMARY_FOR_RECALL_POINTER");
		expect(content.split("\n")[1]).toContain("SUMMARY_FOR_RECALL_POINTER");

		// The kept tail is verbatim and the dropped prefix is gone.
		const tail = ctxMessages(rt, sid)
			.slice(1)
			.map((m) => String((m as { content: unknown }).content ?? ""));
		expect(tail).toContain("turn 7");
		expect(tail).not.toContain("turn 0");
	});

	test("the marker line's tail is stable across different dropped counts", async () => {
		// Different seeds -> different `tailStart` -> the count in the bracket
		// changes, but the suffix tail of the line never does.
		for (const pairs of [7, 9]) {
			const fake = new CtxChat(
				() => res("ack"),
				() => res("SUMMARY_X"),
			);
			const rt = ctxRuntime(fake);
			const sid = await newSession(rt, `MarkerCount${pairs}`);
			seedPairs(rt, sid, pairs);

			const r = await rt.compactAgent(sid);
			expect(r.ok).toBe(true);

			const content = markerContent(rt, sid);
			const line = markerLine(content);
			const dropped = pairs * 2 - DEFAULT_COMPACT_KEEP;
			expect(content.startsWith(expectedHead(dropped))).toBe(true);
			expect(content.startsWith(COMPACT_MARKER_PREFIX)).toBe(true);
			expect(line.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
			expect(line).toContain("/recall");
			expect(countOf(content, COMPACT_MARKER_SUFFIX)).toBe(1);
		}
	});

	test("a non-root agent's marker carries the same suffix", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("WORKER_SUMMARY"),
		);
		const rt = ctxRuntime(fake);
		const sid = await newSession(rt, "MarkerNamed");

		// Register a child agent holding a seeded history (same shape the runtime
		// builds in spawnAgent, as test/runtime.test.ts does).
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
		seedPairs(rt, sid, SEED_PAIRS, child.def.id);

		const r = await rt.compactAgent(sid, "worker");
		expect(r.ok).toBe(true);
		expect(r.agent).toBe("worker");
		expect(r.agentId).toBe(child.def.id);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);

		const content = markerContent(rt, sid, child.def.id);
		const line = markerLine(content);
		expect(line.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(line).toContain("/recall");
		expect(content.startsWith(expectedHead(SEED_DROPPED))).toBe(true);
		expect(countOf(content, COMPACT_MARKER_SUFFIX)).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// (c) the mechanical-truncation fallback path
// ---------------------------------------------------------------------------

describe("mechanical-truncation fallback marker", () => {
	test("a throwing summariser still emits a marker line carrying the suffix and /recall", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => {
				throw new Error("no-summariser");
			},
		);
		const rt = ctxRuntime(fake);
		const sid = await newSession(rt, "FallbackThrow");
		seedPairs(rt, sid, SEED_PAIRS);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1); // it did try, and it did fail
		// The fallback must still actually compact (the marker has to fit the
		// token-shrink budget on a 16-message history).
		expect(r.messagesBefore).toBe(SEED_MESSAGES);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);
		expect(r.after).toBeLessThan(r.before);

		const content = markerContent(rt, sid);
		const line = markerLine(content);
		expect(line.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(line).toContain("/recall");
		expect(line.includes("\n")).toBe(false);
		expect(content.startsWith(expectedHead(SEED_DROPPED))).toBe(true);
		expect(content.startsWith(COMPACT_MARKER_PREFIX)).toBe(true);
		expect(countOf(content, "/recall")).toBe(1);
		// The fallback body is still tagged as a mechanical truncation.
		expect(content).toContain("mechanical truncation");
		expect(content.split("\n")[1]).toContain("mechanical truncation");
	});

	test("a whitespace-only summary falls back to truncation and keeps the suffix", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("   \n\t  "), // trims to empty -> fallback
		);
		const rt = ctxRuntime(fake);
		const sid = await newSession(rt, "FallbackBlank");
		seedPairs(rt, sid, SEED_PAIRS);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1);
		expect(r.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);

		const content = markerContent(rt, sid);
		const line = markerLine(content);
		expect(line.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(line).toContain("/recall");
		expect(content.startsWith(COMPACT_MARKER_PREFIX)).toBe(true);
		expect(countOf(content, "/recall")).toBe(1);
		expect(content).toContain("mechanical truncation");
	});
});

// ---------------------------------------------------------------------------
// (d) a second compaction must not duplicate the suffix
// ---------------------------------------------------------------------------

describe("second compaction of an already-compacted history", () => {
	test("is a no-op and leaves the suffix in the marker exactly once", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("SUMMARY_ONCE"),
		);
		const rt = ctxRuntime(fake);
		const sid = await newSession(rt, "MarkerOnce");
		seedPairs(rt, sid, SEED_PAIRS);

		const first = await rt.compactAgent(sid);
		expect(first.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1);
		const lenAfterFirst = ctxMessages(rt, sid).length;
		expect(lenAfterFirst).toBe(first.messagesAfter);

		const second = await rt.compactAgent(sid);
		expect(second.ok).toBe(true);
		expect(second.messagesBefore).toBe(lenAfterFirst);
		expect(second.messagesAfter).toBe(lenAfterFirst); // a no-op
		expect(second.before).toBe(second.after);
		expect(fake.summariserCalls).toBe(1); // no second summariser call
		expect(ctxMessages(rt, sid).length).toBe(lenAfterFirst);

		const content = markerContent(rt, sid);
		expect(countOf(content, COMPACT_MARKER_SUFFIX)).toBe(1);
		expect(countOf(content, "/recall")).toBe(1);
		expect(markerLine(content).endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		// The prefix/count line is unchanged, not re-wrapped.
		expect(content.startsWith(expectedHead(SEED_DROPPED))).toBe(true);
	});

	test("growing the history past the threshold again keeps exactly one suffix per marker", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("SECOND_ROUND_SUMMARY"),
		);
		const rt = ctxRuntime(fake);
		const sid = await newSession(rt, "MarkerTwice");
		seedPairs(rt, sid, SEED_PAIRS);

		const first = await rt.compactAgent(sid);
		expect(first.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1);

		// Re-grow: enough new pairs to push the history back over MIN_COMPACT_MESSAGES.
		seedPairs(rt, sid, SEED_PAIRS);
		const grown = ctxMessages(rt, sid).length;
		expect(grown).toBeGreaterThanOrEqual(12);

		const second = await rt.compactAgent(sid);
		expect(second.ok).toBe(true);
		expect(second.messagesBefore).toBe(grown);
		expect(second.messagesAfter).toBeLessThan(grown);
		expect(fake.summariserCalls).toBe(2);

		const content = markerContent(rt, sid);
		const line = markerLine(content);
		// Still exactly ONE marker line, and it advertises /recall exactly once.
		expect(countOf(content, COMPACT_MARKER_SUFFIX)).toBe(1);
		expect(countOf(content, "/recall")).toBe(1);
		expect(line.endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(content.startsWith(COMPACT_MARKER_PREFIX)).toBe(true);
		// The first marker was folded into the summarised prefix, so the second
		// marker's count covers it (grown - kept messages were dropped).
		expect(content.startsWith(expectedHead(grown - DEFAULT_COMPACT_KEEP))).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// The suffix survives persistence (the model sees it again after a restart)
// ---------------------------------------------------------------------------

describe("compacted marker persistence", () => {
	test("the /recall suffix is written to the persisted session", async () => {
		const fake = new CtxChat(
			() => res("ack"),
			() => res("SUMMARY_PERSISTED"),
		);
		const rt = ctxRuntime(fake, { persist: true });
		const sid = await newSession(rt, "MarkerPersist");
		seedPairs(rt, sid, SEED_PAIRS);

		const r = await rt.compactAgent(sid);
		expect(r.ok).toBe(true);
		const before = markerContent(rt, sid);
		expect(markerLine(before).endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		await rt.flush();

		const onDisk = JSON.parse(readFileSync(join(testHome, "sessions", `${sid}.json`), "utf8"));
		const persistedRoot = onDisk.agents.find((a: any) => a.def.name === "TO");
		const persistedMarker = String(persistedRoot.messages[0].content);
		expect(persistedMarker).toBe(before);
		expect(markerLine(persistedMarker).endsWith(COMPACT_MARKER_SUFFIX)).toBe(true);
		expect(markerLine(persistedMarker)).toContain("/recall");
		expect(countOf(persistedMarker, "/recall")).toBe(1);
	});
});
