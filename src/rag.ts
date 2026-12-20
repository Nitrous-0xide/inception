/**
 * R6 — built-in RAG so context compaction is lossless.
 *
 * Everything the runtime drops is archived VERBATIM in a per-session index and
 * is retrievable offline:
 *
 *   - `recordCompaction()` (called from `Runtime.compact()` AFTER the
 *     `tailStart` cut and BEFORE the history is replaced) indexes every message
 *     in `[0, tailStart)`. That is the invariant: no dropped message may be
 *     un-indexed.
 *   - `RagIndexer.pushLog()` (called from `Runtime.logAgent()`) BUFFERS log
 *     entries and writes them on a timer — never synchronously on the hot
 *     persist path. The log ring (`MAX_LOG_ENTRIES`) and `clampLogText()` are
 *     the second-order loss surface.
 *
 * Search is LEXICAL ONLY — BM25 over lowercased `[A-Za-z0-9_]+` tokens with a
 * char-3-gram fallback for typo'd / partial-term queries. No embeddings, no
 * network, no dependencies. Deterministic.
 *
 * Storage: `$INCEPTION_HOME/rag/<sessionId>.jsonl`, one chunk per line,
 * written through `atomicWriteFile` (src/fsutil.ts). It is its OWN file: the
 * session JSON (`PersistedSession`, version 1) is strictly validated in
 * src/store.ts and must never carry an unknown required field.
 *
 * Not indexed, ever: image payloads / base64 data URLs (only the
 * `[N images attached]` placeholder, mirroring `serializeMessageForSummary`).
 *
 * A missing, unreadable or corrupt index file yields an empty result set —
 * nothing in this module throws on bad index data.
 */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getPaths, loadConfig } from "./config";
import { atomicWriteFile } from "./fsutil";
import { isValidSessionId } from "./store";
import { oneLine } from "./format";
import type { LlmMessage, LogEntry } from "./types";

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Version tag written on every JSONL record; other versions are ignored on read. */
export const RAG_SCHEMA_VERSION = 1;
/** Target chars per indexed chunk (a longer single message is split verbatim). */
export const RAG_DEFAULT_CHUNK_CHARS = 1200;
export const RAG_MIN_CHUNK_CHARS = 200;
export const RAG_MAX_CHUNK_CHARS = 8000;
/** Hits returned when `limit` is omitted, and the hard ceiling for `limit`. */
export const RAG_DEFAULT_LIMIT = 5;
export const RAG_MAX_LIMIT = 20;
/** BM25 parameters (Robertson/Sparck Jones defaults). */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
/** Minimum shared char-3-grams before the trigram fallback reports a hit. */
export const TRIGRAM_MIN_SHARED = 1;
/** Minimum trigram overlap ratio (shared / query trigrams) to report a hit. */
export const TRIGRAM_MIN_RATIO = 0.34;
/** Debounce for the buffered log-append path (never synchronous). */
export const RAG_FLUSH_DELAY_MS = 5000;
/** Re-read of config.json for the `rag` key, keyed by file path. */
const RAG_CONFIG_CACHE_MS = 2000;

const RAG_DIR_NAME = "rag";

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/** One indexed slice of one source item (a message, or a slice of a long one). */
export interface RagPart {
	/** Index in the source array (`-1` for log-sourced chunks: logs have ids, not indices). */
	index: number;
	/** `user` | `assistant` | `assistant` | `tool:<name>` | `from:<agent>` | ... */
	speaker: string;
	/** VERBATIM text of this part (images replaced by a count placeholder). */
	text: string;
}

/** One archived chunk — the durable, verbatim payload a recall hit returns. */
export interface RagChunk {
	id: string;
	sessionId: string;
	agentId: string;
	agentName: string;
	source: "messages" | "log";
	/** Inclusive range in the source message array (`-1`/`-1` for log chunks). */
	firstIndex: number;
	lastIndex: number;
	/** `LogEntry.id` values covered by this chunk (log chunks only). */
	logIds: string[];
	tsFirst: number;
	tsLast: number;
	speakers: string[];
	/** Joined verbatim text of `parts`. */
	text: string;
	parts: RagPart[];
	/** Set when the chunk came from a compaction prefix (capture time, unix ms). */
	compactedAt?: number;
	createdAt: number;
}

export interface RagHit extends RagChunk {
	score: number;
	match: "bm25" | "trigram";
}

export interface RagSearchResult {
	ok: boolean;
	enabled: boolean;
	query: string;
	/** Total chunks in this session's index (before filtering). */
	total: number;
	hits: RagHit[];
}

export interface RagSearchOptions {
	limit?: number;
	/** Agent name or id (case-insensitive). Omitted = the whole session index. */
	agent?: string;
	/** Inclusive upper bound on `tsLast` (unix ms). */
	before?: number;
}

// ---------------------------------------------------------------------------
// Config: env > config.json `rag` key > default (ON)
// ---------------------------------------------------------------------------

export interface RagConfig {
	enabled: boolean;
	chunkChars: number;
	maxResults: number;
}

/** Normalise an `INCEPTION_RAG` value. `null` = not set / unrecognised. */
export function envRagEnabledOverride(): boolean | null {
	const raw = process.env.INCEPTION_RAG;
	if (raw === undefined || raw === null) return null;
	const v = String(raw).trim().toLowerCase();
	if (!v) return null;
	if (v === "off" || v === "0" || v === "false" || v === "no" || v === "none" || v === "disabled") return false;
	if (v === "on" || v === "1" || v === "true" || v === "yes" || v === "force" || v === "enabled") return true;
	return null;
}

/** Normalise the `rag` config value's `enabled` flag. Default ON. */
export function configRagEnabled(value: unknown): boolean {
	if (value === false) return false;
	if (value === true) return true;
	if (typeof value === "string") {
		const v = value.trim().toLowerCase();
		if (v === "off" || v === "no" || v === "none" || v === "false" || v === "0" || v === "disabled") return false;
		return true;
	}
	if (value && typeof value === "object") {
		const inner = (value as { enabled?: unknown }).enabled;
		if (inner !== undefined) return configRagEnabled(inner);
		return true;
	}
	return true;
}

let ragKeyCache: { file: string; at: number; value: unknown } | null = null;

/** Narrow read of the `rag` key out of config.json (same shape as `readGraphicsConfig`). */
function readRagKey(): unknown {
	let file = "";
	try {
		file = getPaths().configFile;
	} catch {
		return undefined;
	}
	const at = Date.now();
	if (ragKeyCache && ragKeyCache.file === file && at - ragKeyCache.at < RAG_CONFIG_CACHE_MS) {
		return ragKeyCache.value;
	}
	let value: unknown = undefined;
	try {
		// `loadConfig()` spreads the raw JSON, so unknown keys round-trip; the key
		// is intentionally NOT declared on `InceptionConfig`.
		value = (loadConfig() as unknown as { rag?: unknown }).rag;
	} catch {
		value = undefined;
	}
	ragKeyCache = { file, at, value };
	return value;
}

/** Drop the cached config read (tests / config changes). */
export function resetRagConfigCache(): void {
	ragKeyCache = null;
}

function clampInt(v: unknown, lo: number, hi: number, fallback: number): number {
	const n = typeof v === "number" ? v : Number(v);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(hi, Math.max(lo, Math.floor(n)));
}

/**
 * Resolve the RAG settings. PRECEDENCE: env (`INCEPTION_RAG`) > config.json
 * `rag` key > default (enabled, lexical-only). The env read is never cached;
 * only the config.json read is (2 s, keyed by file path).
 */
export function readRagConfig(): RagConfig {
	const envOn = envRagEnabledOverride();
	const raw = readRagKey();
	const enabled = envOn !== null ? envOn : configRagEnabled(raw);
	const obj = raw && typeof raw === "object" ? (raw as { chunkChars?: unknown; maxResults?: unknown }) : {};
	return {
		enabled,
		chunkChars: clampInt(obj.chunkChars, RAG_MIN_CHUNK_CHARS, RAG_MAX_CHUNK_CHARS, RAG_DEFAULT_CHUNK_CHARS),
		maxResults: clampInt(obj.maxResults, 1, RAG_MAX_LIMIT, RAG_DEFAULT_LIMIT),
	};
}

// ---------------------------------------------------------------------------
// Text: sanitising, tokenising, trigrams
// ---------------------------------------------------------------------------

const DATA_URL_RE = /data:[a-z0-9.+-]*\/[a-z0-9.+-]*;base64,[A-Za-z0-9+/=]*/gi;
/** A run of base64 alphabet this long with no whitespace is binary, not prose. */
const BLOB_RE = /[A-Za-z0-9+/]{2048,}={0,2}/g;

/**
 * Strip anything that must never enter the index: base64 data URLs (image
 * payloads are inlined by `buildUserContent`, ~1.5 MB each) and long
 * blob-looking runs. Pure; never throws.
 */
export function sanitizeForIndex(text: string): string {
	let s = String(text ?? "");
	if (!s) return "";
	if (s.includes("data:")) s = s.replace(DATA_URL_RE, "[image data omitted]");
	if (s.length >= 2048) s = s.replace(BLOB_RE, "[binary data omitted]");
	return s;
}

/** Lowercased `[A-Za-z0-9_]+` tokens — the only tokeniser the index uses. */
export function tokenizeForIndex(text: string): string[] {
	const s = String(text ?? "").toLowerCase();
	const out: string[] = [];
	const re = /[a-z0-9_]+/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(s))) out.push(m[0]);
	return out;
}

/** Distinct lowercased char-3-grams (non-token chars collapse to a space). */
export function charTrigrams(text: string): string[] {
	const s = String(text ?? "").toLowerCase().replace(/[^a-z0-9_]+/g, " ").trim();
	if (s.length < 3) return [];
	const seen = new Set<string>();
	for (let i = 0; i + 3 <= s.length; i++) seen.add(s.slice(i, i + 3));
	return [...seen];
}

/** Verbatim slices of `max` chars (no ellipsis, no trimming). */
export function splitVerbatim(text: string, max: number): string[] {
	const s = String(text ?? "");
	const size = Math.max(1, Math.floor(max));
	if (s.length <= size) return [s];
	const out: string[] = [];
	for (let p = 0; p < s.length; p += size) out.push(s.slice(p, p + size));
	return out;
}

// ---------------------------------------------------------------------------
// Message / log -> verbatim index parts
// ---------------------------------------------------------------------------

const IMAGE_PLACEHOLDER = (n: number): string => `[${n} image${n === 1 ? "" : "s"} attached]`;

/**
 * Render one `LlmMessage` for the index: speaker + VERBATIM text. Image parts
 * are counted and replaced by a placeholder — their `data:` URL is dropped.
 * Mirrors `serializeMessageForSummary` (src/runtime.ts) but never mutates.
 */
export function messageIndexText(m: LlmMessage): { speaker: string; text: string } {
	if (!m || typeof m !== "object") return { speaker: "unknown", text: "" };
	const role = (m as { role?: string }).role;
	if (role === "user") {
		const content = (m as { content?: unknown }).content;
		if (typeof content === "string") return { speaker: "user", text: sanitizeForIndex(content) };
		if (Array.isArray(content)) {
			const bits: string[] = [];
			let images = 0;
			for (const part of content as Array<{ type?: string; text?: unknown }>) {
				if (!part || typeof part !== "object") continue;
				if (part.type === "text") bits.push(String(part.text ?? ""));
				else if (part.type === "image_url") images += 1;
			}
			let text = sanitizeForIndex(bits.join("\n"));
			if (images > 0) text += `${text ? "\n" : ""}${IMAGE_PLACEHOLDER(images)}`;
			return { speaker: "user", text };
		}
		return { speaker: "user", text: sanitizeForIndex(String(content ?? "")) };
	}
	if (role === "assistant") {
		const content = typeof (m as { content?: unknown }).content === "string" ? String((m as any).content) : "";
		const lines: string[] = [];
		if (content.trim()) lines.push(sanitizeForIndex(content));
		const calls = Array.isArray((m as { tool_calls?: unknown }).tool_calls) ? ((m as any).tool_calls as any[]) : [];
		for (const call of calls) {
			const name = String(call?.function?.name ?? "");
			const args = sanitizeForIndex(String(call?.function?.arguments ?? ""));
			lines.push(`[tool_call ${name}] ${args}`.trimEnd());
		}
		return { speaker: "assistant", text: lines.join("\n") };
	}
	if (role === "tool") {
		const name = (m as { name?: unknown }).name ? String((m as any).name) : "";
		return {
			speaker: name ? `tool:${name}` : "tool",
			text: sanitizeForIndex(String((m as { content?: unknown }).content ?? "")),
		};
	}
	return { speaker: String(role ?? "unknown"), text: sanitizeForIndex(String((m as any).content ?? "")) };
}

/** Speaker label for a log entry. `LogEntry.images` (paths) is never indexed. */
export function logSpeaker(e: LogEntry): string {
	switch (e.type) {
		case "user":
			return "user";
		case "assistant":
			return "assistant";
		case "tool_call":
		case "tool_result":
			return e.name ? `tool:${e.name}` : "tool";
		case "message_in":
			return e.from ? `from:${e.from}` : "message_in";
		case "message_out":
			return e.to ? `to:${e.to}` : "message_out";
		default:
			return e.type;
	}
}

/** Verbatim index text of a log entry (text plus its tool args when present). */
export function logEntryText(e: LogEntry): string {
	const bits: string[] = [];
	const text = sanitizeForIndex(String(e.text ?? ""));
	if (text) bits.push(text);
	const args = sanitizeForIndex(String(e.args ?? ""));
	if (args) bits.push(`[args] ${args}`);
	return bits.join("\n");
}

// ---------------------------------------------------------------------------
// Chunk construction
// ---------------------------------------------------------------------------

function makeChunk(
	base: {
		sessionId: string;
		agentId: string;
		agentName: string;
		source: "messages" | "log";
		tsFirst: number;
		tsLast: number;
		createdAt: number;
		compactedAt?: number;
	},
	parts: RagPart[],
	id: string,
	range: { firstIndex: number; lastIndex: number; logIds?: string[] },
): RagChunk {
	const chunk: RagChunk = {
		id,
		sessionId: base.sessionId,
		agentId: base.agentId,
		agentName: base.agentName,
		source: base.source,
		firstIndex: range.firstIndex,
		lastIndex: range.lastIndex,
		logIds: range.logIds ?? [],
		tsFirst: base.tsFirst,
		tsLast: base.tsLast,
		speakers: [...new Set(parts.map((p) => p.speaker))],
		text: parts.map((p) => p.text).join("\n"),
		parts,
		createdAt: base.createdAt,
	};
	if (base.compactedAt !== undefined) chunk.compactedAt = base.compactedAt;
	return chunk;
}

export interface BuildMessageChunksOptions {
	sessionId: string;
	agentId: string;
	agentName: string;
	messages: LlmMessage[];
	/** Inclusive start index in `messages` (default 0). */
	fromIndex?: number;
	/** EXCLUSIVE end index in `messages` (default `messages.length`). */
	toIndex?: number;
	chunkChars?: number;
	/** Timestamp stamped on the chunk (`LlmMessage` carries no ts of its own). */
	ts: number;
	/** Set when indexing a compaction prefix. */
	compactedAt?: number;
}

/**
 * Build the verbatim chunks for `messages[fromIndex, toIndex)`.
 *
 * Consecutive messages are merged greedily while the chunk stays under
 * `chunkChars`; a single message longer than `chunkChars` is split into
 * verbatim slices (one chunk per slice, all covering the same index). Every
 * index in the range is therefore covered by at least one chunk, and
 * `parts[k].text` is byte-identical to the indexed text of message `k`.
 */
export function buildMessageChunks(opts: BuildMessageChunksOptions): RagChunk[] {
	const messages = Array.isArray(opts.messages) ? opts.messages : [];
	const from = Math.max(0, Math.floor(opts.fromIndex ?? 0));
	const to = Math.min(messages.length, Math.max(from, Math.floor(opts.toIndex ?? messages.length)));
	const limit = clampInt(opts.chunkChars, RAG_MIN_CHUNK_CHARS, RAG_MAX_CHUNK_CHARS, RAG_DEFAULT_CHUNK_CHARS);
	const base = {
		sessionId: opts.sessionId,
		agentId: opts.agentId,
		agentName: opts.agentName,
		source: "messages" as const,
		createdAt: opts.ts,
		...(opts.compactedAt !== undefined ? { compactedAt: opts.compactedAt } : {}),
	};
	const chunks: RagChunk[] = [];
	let cur: { parts: RagPart[]; len: number; first: number; last: number } | null = null;

	const flushCur = (): void => {
		if (!cur || cur.parts.length === 0) {
			cur = null;
			return;
		}
		const id = `${opts.sessionId}|${opts.agentId}|m${cur.first}-${cur.last}`;
		chunks.push(
			makeChunk(
				{ ...base, tsFirst: opts.ts, tsLast: opts.ts },
				cur.parts,
				id,
				{ firstIndex: cur.first, lastIndex: cur.last },
			),
		);
		cur = null;
	};

	for (let i = from; i < to; i++) {
		const { speaker, text } = messageIndexText(messages[i]);
		if (text.length > limit) {
			flushCur();
			const pieces = splitVerbatim(text, limit);
			for (let k = 0; k < pieces.length; k++) {
				const id = `${opts.sessionId}|${opts.agentId}|m${i}-${i}#${k}`;
				chunks.push(
					makeChunk(
						{ ...base, tsFirst: opts.ts, tsLast: opts.ts },
						[{ index: i, speaker, text: pieces[k] }],
						id,
						{ firstIndex: i, lastIndex: i },
					),
				);
			}
			continue;
		}
		const joinCost = cur && cur.parts.length ? 1 : 0;
		if (cur && cur.len + text.length + joinCost > limit) flushCur();
		if (!cur) cur = { parts: [], len: 0, first: i, last: i };
		const extra = cur.parts.length ? 1 : 0;
		cur.parts.push({ index: i, speaker, text });
		cur.len += text.length + extra;
		cur.last = i;
	}
	flushCur();
	return chunks;
}

export interface BuildLogChunksOptions {
	sessionId: string;
	agentId: string;
	agentName: string;
	entry: LogEntry;
	chunkChars?: number;
}

/**
 * Build the verbatim chunk(s) for one log entry. Empty entries produce
 * nothing; a long entry is split into verbatim slices. `firstIndex`/`lastIndex`
 * are `-1` (a log is keyed by id, not by array index).
 */
export function buildLogChunks(opts: BuildLogChunksOptions): RagChunk[] {
	const e = opts.entry;
	if (!e || typeof e !== "object") return [];
	const text = logEntryText(e);
	if (!text) return [];
	const limit = clampInt(opts.chunkChars, RAG_MIN_CHUNK_CHARS, RAG_MAX_CHUNK_CHARS, RAG_DEFAULT_CHUNK_CHARS);
	const speaker = logSpeaker(e);
	const ts = typeof e.ts === "number" && Number.isFinite(e.ts) ? e.ts : Date.now();
	const pieces = splitVerbatim(text, limit);
	const base = {
		sessionId: opts.sessionId,
		agentId: opts.agentId,
		agentName: opts.agentName,
		source: "log" as const,
		tsFirst: ts,
		tsLast: ts,
		createdAt: ts,
	};
	if (pieces.length === 1) {
		return [
			makeChunk(base, [{ index: -1, speaker, text: pieces[0] }], `${opts.sessionId}|${opts.agentId}|${e.id}`, {
				firstIndex: -1,
				lastIndex: -1,
				logIds: [e.id],
			}),
		];
	}
	return pieces.map((piece, k) =>
		makeChunk(
			base,
			[{ index: -1, speaker, text: piece }],
			`${opts.sessionId}|${opts.agentId}|${e.id}#${k}`,
			{ firstIndex: -1, lastIndex: -1, logIds: [e.id] },
		),
	);
}

// ---------------------------------------------------------------------------
// Storage: $INCEPTION_HOME/rag/<sessionId>.jsonl
// ---------------------------------------------------------------------------

/** Directory holding the per-session indexes. Created lazily on first write. */
export function ragDir(): string {
	return join(getPaths().home, RAG_DIR_NAME);
}

/** Path for one session's index, or null when the id is not a safe file stem. */
export function ragIndexPath(sessionId: string): string | null {
	if (!isValidSessionId(sessionId)) return null;
	return join(ragDir(), `${sessionId}.jsonl`);
}

function normalizeChunk(rec: any): RagChunk | null {
	if (!rec || typeof rec !== "object") return null;
	if (rec.v !== undefined && rec.v !== RAG_SCHEMA_VERSION) return null;
	if (typeof rec.id !== "string" || !rec.id) return null;
	if (typeof rec.text !== "string") return null;
	const parts: RagPart[] = [];
	for (const p of Array.isArray(rec.parts) ? rec.parts : []) {
		if (!p || typeof p !== "object") continue;
		parts.push({
			index: Number.isFinite(Number(p.index)) ? Math.trunc(Number(p.index)) : -1,
			speaker: String(p.speaker ?? "unknown"),
			text: String(p.text ?? ""),
		});
	}
	if (!parts.length) parts.push({ index: -1, speaker: "unknown", text: rec.text });
	const num = (v: unknown, d = 0): number => (Number.isFinite(Number(v)) ? Number(v) : d);
	const chunk: RagChunk = {
		id: rec.id,
		sessionId: String(rec.sessionId ?? ""),
		agentId: String(rec.agentId ?? ""),
		agentName: String(rec.agentName ?? ""),
		source: rec.source === "log" ? "log" : "messages",
		firstIndex: Math.trunc(num(rec.firstIndex, -1)),
		lastIndex: Math.trunc(num(rec.lastIndex, -1)),
		logIds: Array.isArray(rec.logIds) ? rec.logIds.map((x: unknown) => String(x)) : [],
		tsFirst: num(rec.tsFirst, num(rec.createdAt, 0)),
		tsLast: num(rec.tsLast, num(rec.createdAt, 0)),
		speakers: Array.isArray(rec.speakers) ? rec.speakers.map((x: unknown) => String(x)) : [],
		text: rec.text,
		parts,
		createdAt: num(rec.createdAt, 0),
	};
	if (rec.compactedAt !== undefined && Number.isFinite(Number(rec.compactedAt))) {
		chunk.compactedAt = Number(rec.compactedAt);
	}
	return chunk;
}

/**
 * Load one session's index. A missing, unreadable or corrupt file (or a single
 * corrupt / wrong-version line) is skipped — this never throws.
 */
export function loadRagChunks(sessionId: string): RagChunk[] {
	const file = ragIndexPath(sessionId);
	if (!file) return [];
	let raw = "";
	try {
		if (!existsSync(file)) return [];
		raw = readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const out: RagChunk[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const t = line.trim();
		if (!t) continue;
		try {
			const chunk = normalizeChunk(JSON.parse(t));
			if (chunk) out.push(chunk);
		} catch {
			// One corrupt line never poisons the rest of the index.
		}
	}
	return out;
}

/**
 * Merge `chunks` into the session's index (deduplicated by `id`) and rewrite
 * the file atomically. Returns the number of NEW chunks written. Never throws.
 */
export function appendRagChunks(sessionId: string, chunks: RagChunk[]): number {
	const file = ragIndexPath(sessionId);
	if (!file || !Array.isArray(chunks) || chunks.length === 0) return 0;
	try {
		const existing = loadRagChunks(sessionId);
		const seen = new Set(existing.map((c) => c.id));
		const fresh: RagChunk[] = [];
		for (const c of chunks) {
			if (!c || !c.id || seen.has(c.id)) continue;
			seen.add(c.id);
			fresh.push(c);
		}
		if (!fresh.length) return 0;
		const dir = ragDir();
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		const all = [...existing, ...fresh];
		const data = all.map((c) => JSON.stringify({ v: RAG_SCHEMA_VERSION, ...c })).join("\n") + "\n";
		atomicWriteFile(file, data, { mode: 0o600 });
		return fresh.length;
	} catch {
		return 0;
	}
}

// ---------------------------------------------------------------------------
// The compaction hook (MANDATORY — the lossless invariant)
// ---------------------------------------------------------------------------

export interface RecordCompactionOptions {
	sessionId: string;
	agentId: string;
	agentName: string;
	messages: LlmMessage[];
	/** The cut point: messages `[0, tailStart)` are about to be dropped. */
	tailStart: number;
	chunkChars?: number;
	/** Capture time (defaults to now). */
	at?: number;
}

export interface RecordCompactionResult {
	ok: boolean;
	enabled: boolean;
	/** Exclusive end of the indexed range (`indexTo === tailStart`). */
	indexFrom: number;
	indexTo: number;
	chunks: number;
	written: number;
}

/**
 * Index every message in `[0, tailStart)` VERBATIM, synchronously and durably,
 * BEFORE the runtime replaces the history with the summary. Called from
 * `Runtime.compact()` immediately after `computeTailStart(...)`.
 *
 * Synchronous on purpose: durability before the drop is the whole point, and
 * compaction is a rare event (unlike `logAgent`, which must never block).
 */
export function recordCompaction(opts: RecordCompactionOptions): RecordCompactionResult {
	const messages = Array.isArray(opts.messages) ? opts.messages : [];
	const tailStart = Math.max(0, Math.floor(Number(opts.tailStart) || 0));
	const to = Math.min(messages.length, tailStart);
	const cfg = readRagConfig();
	const empty: RecordCompactionResult = {
		ok: true,
		enabled: cfg.enabled,
		indexFrom: 0,
		indexTo: to,
		chunks: 0,
		written: 0,
	};
	if (!cfg.enabled || to <= 0) return empty;
	const at = typeof opts.at === "number" && Number.isFinite(opts.at) ? opts.at : Date.now();
	const chunks = buildMessageChunks({
		sessionId: opts.sessionId,
		agentId: opts.agentId,
		agentName: opts.agentName,
		messages,
		fromIndex: 0,
		toIndex: to,
		chunkChars: opts.chunkChars ?? cfg.chunkChars,
		ts: at,
		compactedAt: at,
	});
	const written = appendRagChunks(opts.sessionId, chunks);
	return { ok: true, enabled: true, indexFrom: 0, indexTo: to, chunks: chunks.length, written };
}

// ---------------------------------------------------------------------------
// Buffered append (the logAgent hook — NEVER synchronous)
// ---------------------------------------------------------------------------

/**
 * Batching writer for the log-append path. `pushLog` only appends to an
 * in-memory queue and arms an unref'd timer; the file write happens on the
 * timer, or when `flush()` is called (`Runtime.flush()` / `shutdown()`, and
 * `Runtime.ragFlush()`).
 */
export class RagIndexer {
	private queue: RagChunk[] = [];
	private timer: ReturnType<typeof setTimeout> | null = null;
	private readonly delayMs: number;
	private writes = 0;
	private pushed = 0;

	constructor(opts: { delayMs?: number } = {}) {
		const d = Number(opts.delayMs ?? RAG_FLUSH_DELAY_MS);
		this.delayMs = Number.isFinite(d) ? Math.max(0, Math.floor(d)) : RAG_FLUSH_DELAY_MS;
	}

	/** Current settings (env read fresh; config.json read cached briefly). */
	config(): RagConfig {
		return readRagConfig();
	}

	/** Queue one log entry for indexing. Returns true when it was queued. */
	pushLog(sessionId: string, agentId: string, agentName: string, entry: LogEntry): boolean {
		try {
			const cfg = this.config();
			if (!cfg.enabled) return false;
			const chunks = buildLogChunks({
				sessionId,
				agentId,
				agentName,
				entry,
				chunkChars: cfg.chunkChars,
			});
			if (!chunks.length) return false;
			for (const c of chunks) this.queue.push(c);
			this.pushed += chunks.length;
			this.arm();
			return true;
		} catch {
			return false;
		}
	}

	/** Queue a pre-built chunk (used by tests and future sources). */
	push(chunk: RagChunk): void {
		if (!chunk || !chunk.id) return;
		this.queue.push(chunk);
		this.pushed += 1;
		this.arm();
	}

	/** Chunks buffered but not written yet. */
	pending(): number {
		return this.queue.length;
	}

	/** Total chunks queued since construction, and file-write calls made. */
	stats(): { pushed: number; writes: number; pending: number } {
		return { pushed: this.pushed, writes: this.writes, pending: this.queue.length };
	}

	/** True while a flush timer is armed. */
	isArmed(): boolean {
		return this.timer !== null;
	}

	private arm(): void {
		if (this.timer !== null) return;
		try {
			this.timer = setTimeout(() => {
				this.timer = null;
				try {
					this.flush();
				} catch {
					// a flush failure must never surface as an unhandled timer error
				}
			}, this.delayMs);
			// Never hold the process open for the index.
			const t: any = this.timer as any;
			if (t && typeof t.unref === "function") t.unref();
			else if (t && typeof t.unref === "boolean") t.unref = true;
		} catch {
			this.timer = null;
		}
	}

	/** Write everything buffered right now (synchronous). Returns chunks written. */
	flush(): number {
		if (this.timer !== null) {
			try {
				clearTimeout(this.timer);
			} catch {
				// ignore
			}
			this.timer = null;
		}
		if (this.queue.length === 0) return 0;
		const bySession = new Map<string, RagChunk[]>();
		for (const c of this.queue) {
			const list = bySession.get(c.sessionId);
			if (list) list.push(c);
			else bySession.set(c.sessionId, [c]);
		}
		this.queue = [];
		let written = 0;
		for (const [sessionId, chunks] of bySession) {
			this.writes += 1;
			written += appendRagChunks(sessionId, chunks);
		}
		return written;
	}

	/** Stop the timer without writing (buffered chunks are kept in memory). */
	dispose(): void {
		if (this.timer !== null) {
			try {
				clearTimeout(this.timer);
			} catch {
				// ignore
			}
			this.timer = null;
		}
	}
}

// ---------------------------------------------------------------------------
// Search: BM25, then a char-3-gram fallback
// ---------------------------------------------------------------------------

interface DocStats {
	counts: Map<string, number>;
	len: number;
}

function docStats(text: string): DocStats {
	const toks = tokenizeForIndex(text);
	const counts = new Map<string, number>();
	for (const t of toks) counts.set(t, (counts.get(t) ?? 0) + 1);
	return { counts, len: toks.length };
}

function clampLimit(v: unknown, fallback: number): number {
	return clampInt(v, 1, RAG_MAX_LIMIT, fallback);
}

function matchesAgent(chunk: RagChunk, agent: string | undefined): boolean {
	if (!agent) return true;
	const needle = agent.trim().toLowerCase();
	if (!needle) return true;
	return chunk.agentId.toLowerCase() === needle || chunk.agentName.toLowerCase() === needle;
}

/** Rank pre-filtered chunks. Pure and deterministic. */
export function searchRagChunks(
	chunks: RagChunk[],
	query: string,
	opts: RagSearchOptions = {},
): { hits: RagHit[]; total: number } {
	const all = Array.isArray(chunks) ? chunks : [];
	const total = all.length;
	const limit = clampLimit(opts.limit, RAG_DEFAULT_LIMIT);
	const before = typeof opts.before === "number" && Number.isFinite(opts.before) ? opts.before : undefined;

	const candidates = all.filter((c) => {
		if (!matchesAgent(c, opts.agent)) return false;
		if (before !== undefined && c.tsLast > before) return false;
		return true;
	});
	if (!candidates.length) return { hits: [], total };

	const qTokens = [...new Set(tokenizeForIndex(query))];
	const stats = new Map<RagChunk, DocStats>();
	const df = new Map<string, number>();
	let totalLen = 0;
	if (qTokens.length) {
		for (const c of candidates) {
			const s = docStats(c.text);
			stats.set(c, s);
			totalLen += s.len;
			for (const q of qTokens) if (s.counts.has(q)) df.set(q, (df.get(q) ?? 0) + 1);
		}
	}

	const N = candidates.length;
	const avgdl = N > 0 && totalLen > 0 ? totalLen / N : 1;
	const bm25: RagHit[] = [];
	if (qTokens.length) {
		for (const c of candidates) {
			const s = stats.get(c)!;
			let score = 0;
			for (const q of qTokens) {
				const f = s.counts.get(q) ?? 0;
				if (!f) continue;
				const dfq = df.get(q) ?? 0;
				const idf = Math.log(1 + (N - dfq + 0.5) / (dfq + 0.5));
				score += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * s.len) / avgdl)));
			}
			if (score > 0) bm25.push({ ...c, score, match: "bm25" });
		}
	}

	let hits: RagHit[] = bm25;
	if (!hits.length) {
		// Char-3-gram fallback: typo'd or partial-term queries ("compac", "recal").
		const qGrams = charTrigrams(query);
		if (qGrams.length) {
			const trig: RagHit[] = [];
			for (const c of candidates) {
				const dGrams = new Set(charTrigrams(c.text));
				let shared = 0;
				for (const g of qGrams) if (dGrams.has(g)) shared += 1;
				if (shared < TRIGRAM_MIN_SHARED) continue;
				const ratio = shared / qGrams.length;
				if (ratio < TRIGRAM_MIN_RATIO) continue;
				trig.push({ ...c, score: Math.round(ratio * 1000) / 1000, match: "trigram" });
			}
			hits = trig;
		}
	}

	hits.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		if (b.tsLast !== a.tsLast) return b.tsLast - a.tsLast;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});
	return { hits: hits.slice(0, limit), total };
}

/**
 * Search one session's archive. Never throws: a disabled switch, a missing or
 * a corrupt index all yield `{ ok: true, enabled, total, hits: [] }`.
 */
export function ragSearch(sessionId: string, query: string, opts: RagSearchOptions = {}): RagSearchResult {
	const q = String(query ?? "");
	const cfg = readRagConfig();
	const result: RagSearchResult = { ok: true, enabled: cfg.enabled, query: q, total: 0, hits: [] };
	if (!cfg.enabled) return result;
	if (!isValidSessionId(sessionId)) return result;
	let chunks: RagChunk[] = [];
	try {
		chunks = loadRagChunks(sessionId);
	} catch {
		chunks = [];
	}
	result.total = chunks.length;
	if (!q.trim() || !chunks.length) return result;
	try {
		const { hits } = searchRagChunks(chunks, q, { ...opts, limit: opts.limit ?? cfg.maxResults });
		result.hits = hits;
	} catch {
		result.hits = [];
	}
	return result;
}

// ---------------------------------------------------------------------------
// Rendering a recall result (tool output / RPC text)
// ---------------------------------------------------------------------------

/** Human/agent-readable rendering of a search result, verbatim text included. */
export function formatRecallResult(res: RagSearchResult): string {
	if (!res.enabled) {
		return "recall: the RAG archive is disabled (INCEPTION_RAG=off). Nothing was indexed.";
	}
	const q = oneLine(res.query, 80);
	if (!res.hits.length) {
		if (!res.total) {
			return "recall: this session has no archived chunks yet (the archive is written when the history is compacted).";
		}
		return `recall: no match for "${q}" in ${res.total} archived chunk${res.total === 1 ? "" : "s"}.`;
	}
	const lines: string[] = [];
	lines.push(
		`recall: ${res.hits.length} of ${res.total} archived chunk${res.total === 1 ? "" : "s"} for "${q}"`,
	);
	res.hits.forEach((h, i) => {
		const range =
			h.source === "messages"
				? `messages ${h.firstIndex}-${h.lastIndex}`
				: `log entries ${h.logIds.join(", ") || "(unknown)"}`;
		let when = "";
		try {
			when = new Date(h.tsLast || h.createdAt).toISOString();
		} catch {
			when = String(h.tsLast || h.createdAt);
		}
		const kind = h.compactedAt ? "compacted" : h.source;
		lines.push("");
		lines.push(
			`${i + 1}. [score ${h.score.toFixed(3)} · ${h.match} · ${kind}] agent ${h.agentName} (${h.agentId}), ` +
				`${range}, ${when}, ${h.speakers.join("/") || "unknown"}`,
		);
		for (const p of h.parts) {
			const where = p.index >= 0 ? `#${p.index} ` : "";
			lines.push(`   >> ${where}${p.speaker}: ${p.text}`);
		}
	});
	return lines.join("\n");
}
