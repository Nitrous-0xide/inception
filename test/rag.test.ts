import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BM25_B,
	BM25_K1,
	RAG_DEFAULT_LIMIT,
	RAG_FLUSH_DELAY_MS,
	RAG_MAX_LIMIT,
	RAG_SCHEMA_VERSION,
	RagIndexer,
	appendRagChunks,
	buildLogChunks,
	buildMessageChunks,
	charTrigrams,
	configRagEnabled,
	envRagEnabledOverride,
	formatRecallResult,
	loadRagChunks,
	logEntryText,
	logSpeaker,
	messageIndexText,
	ragDir,
	ragIndexPath,
	ragSearch,
	readRagConfig,
	recordCompaction,
	resetRagConfigCache,
	sanitizeForIndex,
	searchRagChunks,
	splitVerbatim,
	tokenizeForIndex,
	type RagChunk,
} from "../src/rag";
import { BASE_TOOLS_NAMES_FOR_TEST, execRecall } from "./rag-helpers";
import { SLASH_COMMANDS } from "../src/commands";
import { baseToolDefs } from "../src/tools";
import {
	DEFAULT_COMPACT_KEEP,
	InceptionRuntime,
	type RuntimeOptions,
} from "../src/runtime";
import type { ChatFn, ChatOptions, ChatResult, LlmMessage, LogEntry } from "../src/types";

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

const ENV_KEYS = [
	"INCEPTION_HOME",
	"INCEPTION_RAG",
	"INCEPTION_BASE_URL",
	"INCEPTION_API_KEY",
	"INCEPTION_MODEL",
	"INCEPTION_MAX_AGENTS",
	"OPENAI_BASE_URL",
	"OPENAI_API_KEY",
	"OPENAI_MODEL",
] as const;

let savedEnv: Record<string, string | undefined> = {};
let homes: string[] = [];
let runtimes: InceptionRuntime[] = [];
let home = "";

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	home = mkdtempSync(join(tmpdir(), "inception-rag-test-"));
	homes.push(home);
	process.env.INCEPTION_HOME = home;
	delete process.env.INCEPTION_RAG;
	process.env.INCEPTION_BASE_URL = "http://fake.local/v1";
	process.env.INCEPTION_API_KEY = "test-key";
	process.env.INCEPTION_MODEL = "fake-model";
	process.env.INCEPTION_MAX_AGENTS = "20";
	delete process.env.OPENAI_BASE_URL;
	delete process.env.OPENAI_API_KEY;
	delete process.env.OPENAI_MODEL;
	resetRagConfigCache();
});

afterEach(() => {
	for (const rt of runtimes) {
		try {
			(rt as any).rag?.dispose?.();
		} catch {
			// ignore
		}
	}
	runtimes = [];
	resetRagConfigCache();
	for (const k of ENV_KEYS) {
		if (savedEnv[k] === undefined) delete process.env[k];
		else process.env[k] = savedEnv[k];
	}
	for (const d of homes) {
		try {
			rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// ignore
		}
	}
	homes = [];
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const SID = "srag001";

function chunk(over: Partial<RagChunk> & { id: string; text: string }): RagChunk {
	const base: RagChunk = {
		id: over.id,
		sessionId: over.sessionId ?? SID,
		agentId: over.agentId ?? "A01",
		agentName: over.agentName ?? "TO",
		source: over.source ?? "messages",
		firstIndex: over.firstIndex ?? 0,
		lastIndex: over.lastIndex ?? 0,
		logIds: over.logIds ?? [],
		tsFirst: over.tsFirst ?? 1000,
		tsLast: over.tsLast ?? 1000,
		speakers: over.speakers ?? ["user"],
		text: over.text,
		parts: over.parts ?? [{ index: over.firstIndex ?? 0, speaker: "user", text: over.text }],
		createdAt: over.createdAt ?? 1000,
	};
	if (over.compactedAt !== undefined) base.compactedAt = over.compactedAt;
	return base;
}

function logEntry(over: Partial<LogEntry> = {}): LogEntry {
	return {
		id: over.id ?? "L1",
		ts: over.ts ?? 5000,
		type: over.type ?? "user",
		text: over.text ?? "hello",
		...over,
	};
}

// ---------------------------------------------------------------------------
// Pure text helpers
// ---------------------------------------------------------------------------

describe("rag: text normalisation", () => {
	test("tokenizeForIndex lowercases and keeps [a-z0-9_]+ tokens only", () => {
		expect(tokenizeForIndex("Hello, World!")).toEqual(["hello", "world"]);
		expect(tokenizeForIndex("src/rag.ts:42")).toEqual(["src", "rag", "ts", "42"]);
		expect(tokenizeForIndex("snake_case-name")).toEqual(["snake_case", "name"]);
		expect(tokenizeForIndex("")).toEqual([]);
		expect(tokenizeForIndex("   !!!  ")).toEqual([]);
	});

	test("charTrigrams returns distinct 3-grams and nothing for short text", () => {
		expect(charTrigrams("ab")).toEqual([]);
		expect(charTrigrams("abc")).toEqual(["abc"]);
		const grams = charTrigrams("aaaa");
		expect(grams).toEqual(["aaa"]);
		// A typo'd query still shares grams with the real word.
		const shared = charTrigrams("recall").filter((g) => charTrigrams("recall the archive").includes(g));
		expect(shared.length).toBeGreaterThan(0);
	});

	test("sanitizeForIndex strips base64 data URLs and long blob runs, keeping prose", () => {
		const dataUrl = "data:image/png;base64," + "A".repeat(400);
		const out = sanitizeForIndex(`look at this ${dataUrl} please`);
		expect(out).not.toContain("data:image");
		expect(out).not.toContain("base64");
		expect(out).toContain("[image data omitted]");
		expect(out).toContain("look at this");
		expect(out).toContain("please");

		const blob = "Q".repeat(3000);
		expect(sanitizeForIndex(blob)).toBe("[binary data omitted]");

		// Prose with no data URLs / blobs is byte-identical.
		expect(sanitizeForIndex("plain prose — untouched")).toBe("plain prose — untouched");
		expect(sanitizeForIndex("")).toBe("");
	});

	test("splitVerbatim slices without losing or inventing characters", () => {
		const text = "abcdefghij";
		const parts = splitVerbatim(text, 4);
		expect(parts).toEqual(["abcd", "efgh", "ij"]);
		expect(parts.join("")).toBe(text);
		expect(splitVerbatim("abc", 10)).toEqual(["abc"]);
		expect(splitVerbatim("", 10)).toEqual([""]);
	});
});

describe("rag: message / log rendering", () => {
	test("messageIndexText is verbatim for user, assistant and tool messages", () => {
		expect(messageIndexText({ role: "user", content: "keep me exactly" } as LlmMessage)).toEqual({
			speaker: "user",
			text: "keep me exactly",
		});
		expect(messageIndexText({ role: "assistant", content: "an answer" } as LlmMessage)).toEqual({
			speaker: "assistant",
			text: "an answer",
		});
		expect(
			messageIndexText({ role: "tool", name: "shell", content: "exit 0" } as unknown as LlmMessage),
		).toEqual({ speaker: "tool:shell", text: "exit 0" });
	});

	test("assistant tool_calls are indexed with their raw arguments", () => {
		const m = {
			role: "assistant",
			content: "",
			tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"src/rag.ts"}' } }],
		} as unknown as LlmMessage;
		const r = messageIndexText(m);
		expect(r.speaker).toBe("assistant");
		expect(r.text).toContain("[tool_call read]");
		expect(r.text).toContain('{"path":"src/rag.ts"}');
	});

	test("image parts are counted, and their data: URLs NEVER enter the index", () => {
		const url = "data:image/png;base64," + "B".repeat(2000);
		const m = {
			role: "user",
			content: [
				{ type: "text", text: "what is this" },
				{ type: "image_url", image_url: { url } },
				{ type: "image_url", image_url: { url } },
			],
		} as unknown as LlmMessage;
		const r = messageIndexText(m);
		expect(r.speaker).toBe("user");
		expect(r.text).toContain("what is this");
		expect(r.text).toContain("[2 images attached]");
		expect(r.text).not.toContain("base64");
		expect(r.text).not.toContain("data:image");
		expect(r.text).not.toContain("BBBB");
	});

	test("logSpeaker and logEntryText cover the log kinds", () => {
		expect(logSpeaker(logEntry({ type: "user" }))).toBe("user");
		expect(logSpeaker(logEntry({ type: "assistant" }))).toBe("assistant");
		expect(logSpeaker(logEntry({ type: "tool_call", name: "shell" }))).toBe("tool:shell");
		expect(logSpeaker(logEntry({ type: "tool_result", name: "read" }))).toBe("tool:read");
		expect(logSpeaker(logEntry({ type: "message_in", from: "TO" }))).toBe("from:TO");
		expect(logSpeaker(logEntry({ type: "message_out", to: "worker" }))).toBe("to:worker");

		const text = logEntryText(logEntry({ text: "ran a thing", args: '{"cmd":"ls"}' }));
		expect(text).toContain("ran a thing");
		expect(text).toContain('[args] {"cmd":"ls"}');
		expect(logEntryText(logEntry({ text: "" }))).toBe("");
	});
});

// ---------------------------------------------------------------------------
// Chunk construction — the verbatim invariant
// ---------------------------------------------------------------------------

describe("rag: chunk construction", () => {
	test("buildMessageChunks covers every index and keeps parts verbatim", () => {
		const messages: LlmMessage[] = [];
		for (let i = 0; i < 10; i++) {
			messages.push({ role: "user", content: `question ${i}` } as LlmMessage);
			messages.push({ role: "assistant", content: `answer ${i}` } as LlmMessage);
		}
		const chunks = buildMessageChunks({
			sessionId: SID,
			agentId: "A01",
			agentName: "TO",
			messages,
			fromIndex: 0,
			toIndex: 12,
			chunkChars: 200,
			ts: 4242,
			compactedAt: 4242,
		});
		expect(chunks.length).toBeGreaterThan(0);

		const seen = new Set<number>();
		for (const c of chunks) {
			expect(c.source).toBe("messages");
			expect(c.sessionId).toBe(SID);
			expect(c.compactedAt).toBe(4242);
			expect(c.text).toBe(c.parts.map((p) => p.text).join("\n"));
			for (const p of c.parts) {
				// verbatim: the part text is exactly the message's indexed text
				expect(p.text).toBe(messageIndexText(messages[p.index]).text);
				seen.add(p.index);
			}
			expect(c.firstIndex).toBe(c.parts[0].index);
			expect(c.lastIndex).toBe(c.parts[c.parts.length - 1].index);
		}
		// Every index in [0, 12) is covered, and nothing outside it.
		expect([...seen].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
	});

	test("a single message larger than chunkChars is split into verbatim slices", () => {
		const big = "Z".repeat(500) + "NEEDLE" + "Z".repeat(500);
		const messages = [{ role: "user", content: big }] as LlmMessage[];
		const chunks = buildMessageChunks({
			sessionId: SID,
			agentId: "A01",
			agentName: "TO",
			messages,
			chunkChars: 200,
			ts: 1,
		});
		expect(chunks.length).toBeGreaterThan(1);
		// No character lost: the slices concatenate back to the original.
		expect(chunks.map((c) => c.parts[0].text).join("")).toBe(big);
		// All slices point at the same source index.
		for (const c of chunks) {
			expect(c.firstIndex).toBe(0);
			expect(c.lastIndex).toBe(0);
		}
	});

	test("buildLogChunks keys on the entry id and reports -1 indices", () => {
		const e = logEntry({ id: "L42", text: "the daemon said hello", ts: 7777, type: "assistant" });
		const chunks = buildLogChunks({ sessionId: SID, agentId: "A01", agentName: "TO", entry: e });
		expect(chunks).toHaveLength(1);
		expect(chunks[0].source).toBe("log");
		expect(chunks[0].logIds).toEqual(["L42"]);
		expect(chunks[0].firstIndex).toBe(-1);
		expect(chunks[0].lastIndex).toBe(-1);
		expect(chunks[0].tsFirst).toBe(7777);
		expect(chunks[0].text).toBe("the daemon said hello");
		// An empty entry produces no chunk at all.
		expect(buildLogChunks({ sessionId: SID, agentId: "A01", agentName: "TO", entry: logEntry({ text: "" }) })).toEqual(
			[],
		);
	});
});

// ---------------------------------------------------------------------------
// Config: env > config.json `rag` > default ON
// ---------------------------------------------------------------------------

describe("rag: configuration precedence", () => {
	test("the default is ON with the documented tunables", () => {
		const cfg = readRagConfig();
		expect(cfg.enabled).toBe(true);
		expect(cfg.chunkChars).toBe(1200);
		expect(cfg.maxResults).toBe(RAG_DEFAULT_LIMIT);
	});

	test("INCEPTION_RAG=off disables; the env read is not cached", () => {
		process.env.INCEPTION_RAG = "off";
		expect(envRagEnabledOverride()).toBe(false);
		expect(readRagConfig().enabled).toBe(false);
		process.env.INCEPTION_RAG = "on";
		expect(readRagConfig().enabled).toBe(true);
		delete process.env.INCEPTION_RAG;
		expect(envRagEnabledOverride()).toBeNull();
	});

	test("an unrecognised INCEPTION_RAG value falls back to the config file", () => {
		process.env.INCEPTION_RAG = "maybe";
		expect(envRagEnabledOverride()).toBeNull();
		writeFileSync(join(home, "config.json"), JSON.stringify({ rag: { enabled: false } }), "utf8");
		resetRagConfigCache();
		expect(readRagConfig().enabled).toBe(false);
	});

	test("the config.json `rag` key is honoured, and the env var outranks it", () => {
		writeFileSync(
			join(home, "config.json"),
			JSON.stringify({ rag: { enabled: false, chunkChars: 500, maxResults: 3 } }),
			"utf8",
		);
		resetRagConfigCache();
		let cfg = readRagConfig();
		expect(cfg.enabled).toBe(false);
		expect(cfg.chunkChars).toBe(500);
		expect(cfg.maxResults).toBe(3);

		// env beats config
		process.env.INCEPTION_RAG = "on";
		cfg = readRagConfig();
		expect(cfg.enabled).toBe(true);
		expect(cfg.chunkChars).toBe(500);
		delete process.env.INCEPTION_RAG;
	});
});

// ---------------------------------------------------------------------------
// Storage: $INCEPTION_HOME/rag/<sessionId>.jsonl
// ---------------------------------------------------------------------------

describe("rag: index storage", () => {
	test("ragDir/ragIndexPath resolve under $INCEPTION_HOME/rag", () => {
		expect(ragDir()).toBe(join(home, "rag"));
		expect(ragIndexPath(SID)).toBe(join(home, "rag", `${SID}.jsonl`));
		// An unsafe session id never becomes a path.
		expect(ragIndexPath("../escape")).toBeNull();
		expect(ragIndexPath("")).toBeNull();
		expect(ragIndexPath("a/b")).toBeNull();
	});

	test("appendRagChunks writes one JSONL record per chunk, dedupes by id, and never throws", () => {
		const chunks = [
			chunk({ id: "c1", text: "alpha bravo", firstIndex: 0, lastIndex: 0 }),
			chunk({ id: "c2", text: "charlie delta", firstIndex: 1, lastIndex: 1 }),
		];
		expect(appendRagChunks(SID, chunks)).toBe(2);
		const file = ragIndexPath(SID)!;
		expect(existsSync(file)).toBe(true);

		const lines = readFileSync(file, "utf8").trim().split("\n");
		expect(lines).toHaveLength(2);
		const first = JSON.parse(lines[0]);
		expect(first.v).toBe(RAG_SCHEMA_VERSION);
		expect(first.id).toBe("c1");
		expect(first.text).toBe("alpha bravo");

		// Re-appending the same ids writes nothing new.
		expect(appendRagChunks(SID, chunks)).toBe(0);
		expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);

		// A new id is merged in.
		expect(appendRagChunks(SID, [chunk({ id: "c3", text: "echo foxtrot" })])).toBe(1);
		expect(loadRagChunks(SID).map((c) => c.id)).toEqual(["c1", "c2", "c3"]);

		// Never throws on a bad session id or empty input.
		expect(appendRagChunks("../nope", chunks)).toBe(0);
		expect(appendRagChunks(SID, [])).toBe(0);
	});

	test("loadRagChunks tolerates a missing, corrupt or wrong-version file", () => {
		expect(loadRagChunks(SID)).toEqual([]);

		const file = ragIndexPath(SID)!;
		mkdirSync(ragDir(), { recursive: true });
		writeFileSync(
			file,
			[
				"not json at all",
				JSON.stringify({ v: 999, id: "old", text: "from a future schema" }),
				JSON.stringify({ v: RAG_SCHEMA_VERSION, id: "good", text: "kept", sessionId: SID }),
			].join("\n") + "\n",
			"utf8",
		);
		const loaded = loadRagChunks(SID);
		expect(loaded.map((c) => c.id)).toEqual(["good"]);
		expect(loaded[0].text).toBe("kept");
	});
});

// ---------------------------------------------------------------------------
// The buffered log indexer
// ---------------------------------------------------------------------------

describe("rag: RagIndexer buffers and flushes", () => {
	test("pushLog buffers without writing, arms an unref'd timer, and flush() persists", () => {
		const idx = new RagIndexer({ delayMs: RAG_FLUSH_DELAY_MS });
		try {
			expect(idx.pending()).toBe(0);
			expect(idx.isArmed()).toBe(false);

			expect(idx.pushLog(SID, "A01", "TO", logEntry({ id: "L1", text: "buffered log line" }))).toBe(true);
			expect(idx.pending()).toBe(1);
			expect(idx.isArmed()).toBe(true);
			// Nothing on disk yet — the hot path never writes synchronously.
			expect(existsSync(ragIndexPath(SID)!)).toBe(false);

			expect(idx.stats()).toEqual({ pushed: 1, writes: 0, pending: 1 });
			expect(idx.flush()).toBe(1);
			expect(idx.pending()).toBe(0);
			expect(idx.isArmed()).toBe(false);
			expect(idx.stats().writes).toBe(1);

			const loaded = loadRagChunks(SID);
			expect(loaded).toHaveLength(1);
			expect(loaded[0].text).toBe("buffered log line");
			expect(loaded[0].logIds).toEqual(["L1"]);

			// A second flush with nothing pending is a no-op.
			expect(idx.flush()).toBe(0);
		} finally {
			idx.dispose();
		}
	});

	test("pushLog queues nothing when INCEPTION_RAG=off", () => {
		process.env.INCEPTION_RAG = "off";
		const idx = new RagIndexer({ delayMs: 10 });
		try {
			expect(idx.pushLog(SID, "A01", "TO", logEntry({ id: "L1", text: "should not be indexed" }))).toBe(false);
			expect(idx.pending()).toBe(0);
			expect(idx.flush()).toBe(0);
			expect(existsSync(ragIndexPath(SID)!)).toBe(false);
		} finally {
			idx.dispose();
		}
	});

	test("dispose() stops the timer without writing", () => {
		const idx = new RagIndexer({ delayMs: 1 });
		idx.pushLog(SID, "A01", "TO", logEntry({ id: "L9", text: "never written" }));
		idx.dispose();
		expect(idx.isArmed()).toBe(false);
		expect(idx.pending()).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// The compaction hook — the lossless invariant
// ---------------------------------------------------------------------------

describe("rag: recordCompaction", () => {
	test("indexes exactly [0, tailStart) verbatim and stamps compactedAt", () => {
		const messages: LlmMessage[] = [];
		for (let i = 0; i < 6; i++) {
			messages.push({ role: "user", content: `dropped question ${i}` } as LlmMessage);
			messages.push({ role: "assistant", content: `dropped answer ${i}` } as LlmMessage);
		}
		const res = recordCompaction({
			sessionId: SID,
			agentId: "A01",
			agentName: "TO",
			messages,
			tailStart: 8,
			at: 1234,
		});
		expect(res.ok).toBe(true);
		expect(res.enabled).toBe(true);
		expect(res.indexFrom).toBe(0);
		expect(res.indexTo).toBe(8);
		expect(res.chunks).toBeGreaterThan(0);
		expect(res.written).toBe(res.chunks);

		const loaded = loadRagChunks(SID);
		const indices = new Set<number>();
		for (const c of loaded) {
			expect(c.compactedAt).toBe(1234);
			for (const p of c.parts) indices.add(p.index);
		}
		// The 8 dropped messages are archived; the kept tail (8..11) is not.
		expect([...indices].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

		// And the dropped text is findable verbatim.
		const found = ragSearch(SID, "dropped question 0");
		expect(found.ok).toBe(true);
		expect(found.enabled).toBe(true);
		expect(found.hits.length).toBeGreaterThan(0);
		expect(found.hits[0].text).toContain("dropped question 0");
	});

	test("writes nothing when disabled, and when tailStart is 0", () => {
		const messages = [{ role: "user", content: "x" }] as LlmMessage[];

		process.env.INCEPTION_RAG = "off";
		const off = recordCompaction({ sessionId: SID, agentId: "A01", agentName: "TO", messages, tailStart: 1 });
		expect(off.enabled).toBe(false);
		expect(off.chunks).toBe(0);
		expect(off.written).toBe(0);
		expect(existsSync(ragIndexPath(SID)!)).toBe(false);
		delete process.env.INCEPTION_RAG;

		const zero = recordCompaction({ sessionId: SID, agentId: "A01", agentName: "TO", messages, tailStart: 0 });
		expect(zero.chunks).toBe(0);
		expect(zero.written).toBe(0);
		expect(existsSync(ragIndexPath(SID)!)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Search: BM25 then the trigram fallback
// ---------------------------------------------------------------------------

describe("rag: search", () => {
	const docs = [
		chunk({ id: "d1", text: "the daemon writes a session file", tsLast: 100 }),
		chunk({ id: "d2", text: "compaction summarises the older messages", tsLast: 200 }),
		chunk({ id: "d3", text: "the archive keeps every dropped message verbatim forever", tsLast: 300 }),
		chunk({ id: "d4", text: "unrelated chatter about the weather", tsLast: 400 }),
	];

	test("BM25 ranks by term match and returns best-first with match: bm25", () => {
		const { hits, total } = searchRagChunks(docs, "dropped message verbatim");
		expect(total).toBe(4);
		expect(hits.length).toBeGreaterThan(0);
		expect(hits[0].id).toBe("d3");
		expect(hits[0].match).toBe("bm25");
		expect(hits[0].score).toBeGreaterThan(0);
		expect(hits.every((h) => h.id !== "d4")).toBe(true);
		// scores are non-increasing
		for (let i = 1; i < hits.length; i++) expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score);
	});

	test("no lexical match falls back to char-3-gram similarity", () => {
		// "compac" is not a token in any doc, but its trigrams overlap "compaction".
		const { hits } = searchRagChunks(docs, "compac");
		expect(hits.length).toBeGreaterThan(0);
		expect(hits[0].id).toBe("d2");
		expect(hits[0].match).toBe("trigram");
		expect(hits[0].score).toBeGreaterThan(0);
		expect(hits[0].score).toBeLessThanOrEqual(1);
	});

	test("a query with no match at all returns an empty hit list", () => {
		const { hits, total } = searchRagChunks(docs, "zzzzqqqq");
		expect(total).toBe(4);
		expect(hits).toEqual([]);
	});

	test("limit is clamped to 1..RAG_MAX_LIMIT; agent and before filter the candidates", () => {
		const many = Array.from({ length: 40 }, (_, i) =>
			chunk({ id: `m${i}`, text: `archive line number ${i}`, agentName: "TO", agentId: "A01", tsLast: i }),
		);
		expect(searchRagChunks(many, "archive").hits).toHaveLength(RAG_DEFAULT_LIMIT);
		expect(searchRagChunks(many, "archive", { limit: 3 }).hits).toHaveLength(3);
		expect(searchRagChunks(many, "archive", { limit: 999 }).hits).toHaveLength(RAG_MAX_LIMIT);
		expect(searchRagChunks(many, "archive", { limit: 0 }).hits).toHaveLength(1);

		const mixed = [
			chunk({ id: "a", text: "shared needle here", agentName: "TO", agentId: "A01", tsLast: 10 }),
			chunk({ id: "b", text: "shared needle there", agentName: "worker", agentId: "A02", tsLast: 20 }),
		];
		// agent filter matches name or id, case-insensitively
		expect(searchRagChunks(mixed, "needle", { agent: "worker" }).hits.map((h) => h.id)).toEqual(["b"]);
		expect(searchRagChunks(mixed, "needle", { agent: "a02" }).hits.map((h) => h.id)).toEqual(["b"]);
		expect(searchRagChunks(mixed, "needle", { agent: "to" }).hits.map((h) => h.id)).toEqual(["a"]);
		expect(searchRagChunks(mixed, "needle", { agent: "nobody" }).hits).toEqual([]);
		// `before` is an inclusive upper bound on tsLast
		expect(searchRagChunks(mixed, "needle", { before: 10 }).hits.map((h) => h.id)).toEqual(["a"]);
		expect(searchRagChunks(mixed, "needle", { before: 9 }).hits).toEqual([]);
	});

	test("the BM25 constants are the documented defaults", () => {
		expect(BM25_K1).toBe(1.2);
		expect(BM25_B).toBe(0.75);
	});
});

// ---------------------------------------------------------------------------
// ragSearch / formatRecallResult
// ---------------------------------------------------------------------------

describe("rag: ragSearch", () => {
	test("returns total + hits for an archived session", () => {
		appendRagChunks(SID, [
			chunk({ id: "c1", text: "the quick brown fox jumps", firstIndex: 0, lastIndex: 0 }),
			chunk({ id: "c2", text: "a lazy dog sleeps", firstIndex: 1, lastIndex: 1 }),
		]);
		const res = ragSearch(SID, "fox");
		expect(res.ok).toBe(true);
		expect(res.enabled).toBe(true);
		expect(res.query).toBe("fox");
		expect(res.total).toBe(2);
		expect(res.hits).toHaveLength(1);
		expect(res.hits[0].id).toBe("c1");
		expect(res.hits[0].text).toContain("quick brown fox");
	});

	test("a missing session / empty query / blank index all yield ok:true with no hits", () => {
		expect(ragSearch("snosuch", "anything")).toEqual({
			ok: true,
			enabled: true,
			query: "anything",
			total: 0,
			hits: [],
		});
		appendRagChunks(SID, [chunk({ id: "c1", text: "some archived text" })]);
		const blank = ragSearch(SID, "   ");
		expect(blank.total).toBe(1);
		expect(blank.hits).toEqual([]);
		// an unsafe session id is refused, not thrown
		expect(ragSearch("../etc", "x").hits).toEqual([]);
	});

	test("INCEPTION_RAG=off yields the disabled shape and searches nothing", () => {
		appendRagChunks(SID, [chunk({ id: "c1", text: "some archived text" })]);
		process.env.INCEPTION_RAG = "off";
		const res = ragSearch(SID, "archived");
		expect(res).toEqual({ ok: true, enabled: false, query: "archived", total: 0, hits: [] });
		expect(formatRecallResult(res)).toContain("disabled");
	});

	test("a corrupt index file never throws", () => {
		mkdirSync(ragDir(), { recursive: true });
		writeFileSync(ragIndexPath(SID)!, "\u0000\u0001 not json {{{", "utf8");
		const res = ragSearch(SID, "whatever");
		expect(res.ok).toBe(true);
		expect(res.total).toBe(0);
		expect(res.hits).toEqual([]);
	});
});

describe("rag: formatRecallResult", () => {
	test("renders the verbatim text and provenance of each hit", () => {
		appendRagChunks(SID, [
			chunk({
				id: "c1",
				text: "VERBATIM PAYLOAD LINE",
				firstIndex: 3,
				lastIndex: 4,
				tsLast: 1700000000000,
				compactedAt: 1700000000001,
				speakers: ["user", "assistant"],
			}),
		]);
		const out = formatRecallResult(ragSearch(SID, "verbatim payload"));
		expect(out).toContain("VERBATIM PAYLOAD LINE");
		expect(out).toContain("messages 3-4");
		expect(out).toContain("compacted");
		expect(out).toContain("agent TO (A01)");
	});

	test("explains an empty index and a no-match query differently", () => {
		const empty = formatRecallResult(ragSearch("sempty", "hello"));
		expect(empty).toContain("no archived chunks yet");

		appendRagChunks(SID, [chunk({ id: "c1", text: "unrelated content" })]);
		const miss = formatRecallResult(ragSearch(SID, "zzzzqqqq"));
		expect(miss).toContain("no match");
	});
});

// ---------------------------------------------------------------------------
// Tool / command wiring
// ---------------------------------------------------------------------------

describe("rag: tool and command wiring", () => {
	test("`recall` is a BASE tool with the documented parameters", () => {
		const names = baseToolDefs(2).map((d) => d.function.name);
		expect(names).toContain("recall");
		expect(names).toEqual(BASE_TOOLS_NAMES_FOR_TEST);

		const def = baseToolDefs(2).find((d) => d.function.name === "recall")!;
		const params = def.function.parameters as any;
		expect(params.required).toEqual(["query"]);
		expect(Object.keys(params.properties).sort()).toEqual(["agent", "before", "limit", "query"]);
		// The description tells the model what it is for.
		expect(def.function.description.toLowerCase()).toContain("archiv");
	});

	test("execRecall is a thin wrapper over ragSearch + formatRecallResult", () => {
		appendRagChunks(SID, [chunk({ id: "c1", text: "the archived secret is 42" })]);
		const out = execRecall({ query: "archived secret" }, SID);
		expect(out).toContain("the archived secret is 42");
		// limit / agent / before are forwarded
		expect(execRecall({ query: "archived secret", limit: 1 }, SID)).toContain("1 of");
		expect(execRecall({ query: "archived secret", agent: "nobody" }, SID)).toContain("no match");
		// never throws on garbage
		expect(typeof execRecall({}, SID)).toBe("string");
	});

	test("/recall is registered in SLASH_COMMANDS", () => {
		const entry = SLASH_COMMANDS.find((c) => c.name === "recall");
		expect(entry).toBeDefined();
		expect(entry!.usage).toBe("/recall <query>");
		expect(entry!.takesArgs).toBe(true);
		expect(entry!.description.length).toBeGreaterThan(5);
	});
});

// ---------------------------------------------------------------------------
// Runtime seam
// ---------------------------------------------------------------------------

function res(content = "", reasoning = ""): ChatResult {
	return { content, reasoning, toolCalls: [], finishReason: "stop" };
}

class RagChat {
	summariserCalls = 0;
	private onMain: (ctx: { lastUser: string }) => ChatResult | Promise<ChatResult>;

	constructor(onMain?: (ctx: { lastUser: string }) => ChatResult | Promise<ChatResult>) {
		this.onMain = onMain ?? (() => res("ack"));
	}

	static isSummariserCall(opts: ChatOptions): boolean {
		const system = opts.messages.find((m) => m.role === "system") as { content: string } | undefined;
		return /compacting an agent's conversation history/i.test(system?.content ?? "");
	}

	get chatFn(): ChatFn {
		return async (opts: ChatOptions) => {
			if (RagChat.isSummariserCall(opts)) {
				this.summariserCalls += 1;
				return res("RAG_TEST_SUMMARY");
			}
			const userMsgs = opts.messages
				.filter((m) => m.role === "user")
				.map((m) => String((m as { content: unknown }).content ?? ""));
			return await this.onMain({ lastUser: userMsgs[userMsgs.length - 1] ?? "" });
		};
	}
}

function ragRuntime(fake: RagChat, opts: Partial<RuntimeOptions> = {}): InceptionRuntime {
	const rt = new InceptionRuntime({ chatFn: fake.chatFn, persist: false, home, ...opts });
	runtimes.push(rt);
	return rt;
}

async function waitQuiet(rt: InceptionRuntime, timeoutMs = 8000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		const s = rt.getSlots();
		if (s.running === 0 && s.queued === 0) return;
		await Bun.sleep(10);
	}
	throw new Error("runtime never went quiet");
}

function ctxMessages(rt: InceptionRuntime, sid: string, ref?: string): LlmMessage[] {
	const agent = (rt as any).resolveContextAgent(sid, ref) as { messages: LlmMessage[] } | null;
	if (!agent) throw new Error("no such agent");
	return agent.messages;
}

describe("rag: runtime seam", () => {
	test("compaction archives every dropped message verbatim and recall finds it", async () => {
		const fake = new RagChat();
		const rt = ragRuntime(fake);
		const s = await rt.createSession({ cwd: home, title: "RAG" });
		const sid = s.session.id;

		const msgs = ctxMessages(rt, sid);
		const dropped: string[] = [];
		for (let i = 0; i < 8; i++) {
			const q = `RAGNEEDLE_question_${i}`;
			msgs.push({ role: "user", content: q } as LlmMessage);
			msgs.push({ role: "assistant", content: `ack ${i}` } as LlmMessage);
			if (i < 4) dropped.push(q);
		}
		expect(msgs.length).toBe(16);

		const compacted = await rt.compactAgent(sid);
		expect(compacted.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1);
		expect(compacted.messagesAfter).toBe(DEFAULT_COMPACT_KEEP + 1);

		// The dropped messages are REALLY gone from the model-facing history ...
		const live = ctxMessages(rt, sid).map((m) => String((m as any).content ?? ""));
		expect(live.join("\n")).not.toContain("RAGNEEDLE_question_0");

		// ... but not from the archive: the lossless invariant.
		const indexFile = ragIndexPath(sid);
		expect(indexFile).not.toBeNull();
		expect(existsSync(indexFile!)).toBe(true);

		for (const q of dropped) {
			const found = rt.ragSearch(sid, q);
			expect(found.ok).toBe(true);
			expect(found.enabled).toBe(true);
			expect(found.hits.length).toBeGreaterThan(0);
			expect(found.hits[0].text).toContain(q);
			expect(found.hits[0].source).toBe("messages");
			expect(typeof found.hits[0].compactedAt).toBe("number");
			// the hit exposes the message index it came from
			expect(found.hits[0].parts.some((p) => p.text === q)).toBe(true);
		}

		// The kept tail was NOT archived by the hook (it is still live).
		const tail = rt.ragSearch(sid, "RAGNEEDLE_question_7");
		expect(tail.hits.every((h) => !h.text.includes("question_7") || h.source === "log")).toBe(true);
	});

	test("logAgent buffers entries and ragFlush() puts them on disk (searchable)", async () => {
		const fake = new RagChat(() => res("hi there"));
		const rt = ragRuntime(fake);
		const s = await rt.createSession({ cwd: home, title: "Logs" });
		const sid = s.session.id;

		const prompted = await rt.prompt(sid, "LOGLINE_prompt_marker");
		expect(prompted.ok).toBe(true);
		await waitQuiet(rt);

		// Buffered, not yet written: the archive file may not even exist yet.
		const stats = (rt as any).rag.stats() as { pushed: number; writes: number; pending: number };
		expect(stats.pushed).toBeGreaterThan(0);

		const written = await rt.ragFlush();
		expect(written).toBeGreaterThan(0);
		expect(existsSync(ragIndexPath(sid)!)).toBe(true);

		const found = rt.ragSearch(sid, "LOGLINE_prompt_marker");
		expect(found.hits.length).toBeGreaterThan(0);
		expect(found.hits.some((h) => h.source === "log" && h.text.includes("LOGLINE_prompt_marker"))).toBe(true);
	});

	test("the `recall` tool is executed by the runtime against the caller's session", async () => {
		const rt = ragRuntime(new RagChat());
		const s = await rt.createSession({ cwd: home, title: "Tool" });
		const sid = s.session.id;
		appendRagChunks(sid, [chunk({ id: "tool-c1", sessionId: sid, text: "TOOLNEEDLE archived payload" })]);

		const agent = (rt as any).resolveContextAgent(sid, undefined);
		const out = (rt as any).handleRecall(agent, { query: "TOOLNEEDLE" }) as string;
		expect(out).toContain("TOOLNEEDLE archived payload");

		// args are coerced, and a garbage arg bag never throws
		expect(typeof (rt as any).handleRecall(agent, {})).toBe("string");
		expect(typeof (rt as any).handleRecall(agent, { query: "TOOLNEEDLE", limit: 1, agent: "TO", before: 1 })).toBe(
			"string",
		);
	});

	test("INCEPTION_RAG=off: nothing is archived and compaction still works", async () => {
		process.env.INCEPTION_RAG = "off";
		resetRagConfigCache();
		const fake = new RagChat();
		const rt = ragRuntime(fake);
		const s = await rt.createSession({ cwd: home, title: "Off" });
		const sid = s.session.id;

		const msgs = ctxMessages(rt, sid);
		for (let i = 0; i < 8; i++) {
			msgs.push({ role: "user", content: `OFFNEEDLE_${i}` } as LlmMessage);
			msgs.push({ role: "assistant", content: `ack ${i}` } as LlmMessage);
		}

		const compacted = await rt.compactAgent(sid);
		expect(compacted.ok).toBe(true);
		expect(fake.summariserCalls).toBe(1);

		await rt.ragFlush();
		expect(existsSync(ragDir())).toBe(false);

		const found = rt.ragSearch(sid, "OFFNEEDLE_0");
		expect(found).toEqual({ ok: true, enabled: false, query: "OFFNEEDLE_0", total: 0, hits: [] });
		delete process.env.INCEPTION_RAG;
	});

	test("ragFlush() is safe to await repeatedly and after shutdown", async () => {
		const rt = ragRuntime(new RagChat());
		const s = await rt.createSession({ cwd: home, title: "Flush" });
		// createSession no longer logs a placeholder "Session ready…" entry, so
		// nothing is buffered yet and the first flush writes nothing.
		expect(await rt.ragFlush()).toBe(0);
		// Repeating the flush is a safe no-op.
		expect(await rt.ragFlush()).toBe(0);
		await rt.shutdown();
		// shutdown disposed the indexer; ragFlush must still resolve.
		expect(typeof (await rt.ragFlush())).toBe("number");
		expect(s.session.id.length).toBeGreaterThan(0);
	});
});
