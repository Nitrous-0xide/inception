/**
 * INCEPTION runtime: agent graph, global slot scheduler, messaging rules,
 * autonomous agent loop, tools, and persistence.
 */

import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import {
	DEFAULT_MAX_STEPS,
	ensureDirs,
	expandHomePath,
	getPaths,
	loadConfig,
	saveConfig,
} from "./config";
import {
	detectModels,
	getCachedModels,
	getPreset,
	listProviders,
	normalizeBaseUrl,
	pickAutoModel,
	resolveNamedProvider,
	resolveProviderAsync,
	resolveProviderDetailed,
	setCachedModels,
	type ProviderResolution,
} from "./providers";
import { Library, promptFileForLayer, composeSystemPrompt } from "./library";
import { buildUserContent, imageMimeFromPath, streamChat, parseToolArguments } from "./llm";
import { Store, type PersistedAgent, type PersistedSession } from "./store";
import {
	baseToolDefs,
	execCustomTool,
	execRead,
	execShell,
	execWebSearch,
	execWrite,
	ORCHESTRATION_TOOL_NAMES,
	truncateOutput,
} from "./tools";
import { RagIndexer, formatRecallResult, ragSearch, recordCompaction } from "./rag";
import {
	findLayer1Ancestor,
	getAncestors,
	getDescendants,
	isDescendant,
	treeText,
} from "./tree";
import type {
	ActiveProviderInfo,
	AgentDef,
	AgentSnapshot,
	AgentStatus,
	ChatFn,
	ChatToolDef,
	CustomProviderConfig,
	InceptionConfig,
	InboxMessage,
	LibraryTool,
	LlmContentPart,
	LlmMessage,
	LogEntry,
	LogType,
	MessageKind,
	ProviderConfig,
	RuntimeEvent,
	SessionDef,
	SessionSnapshot,
	SessionSummary,
	SlotsInfo,
	ToolCall,
	WireMessage,
} from "./types";
import { oneLine } from "./format";

export interface RuntimeOptions {
	chatFn?: ChatFn;
	persist?: boolean;
	home?: string;
}

/** One queued user prompt: the text plus any local image paths attached to it. */
interface PendingUser {
	text: string;
	images?: string[];
}

interface AgentState {
	def: AgentDef;
	messages: LlmMessage[];
	log: LogEntry[];
	inbox: InboxMessage[];
	pendingUser: PendingUser[];
	pendingInput: number;
	running: boolean;
	abort: AbortController | null;
	currentRun: Promise<void> | null;
	cancelReason: "cancel" | "interrupt" | "shutdown" | "dismissed" | null;
	initialDone: boolean;
	sentToParentThisRun: boolean;
	messageTimes: number[];
}

interface SessionState {
	def: SessionDef;
	agentIds: Set<string>;
	wire: WireMessage[];
}

const RESERVED_NAMES = new Set(["to", "user", "system", "assistant", "tool"]);
const RESERVED_TOOLS = new Set([
	...ORCHESTRATION_TOOL_NAMES,
	"read",
	"write",
	"shell",
	"web_search",
	"recall",
	"read_agent_md",
	"update_agent_md",
]);
const MAX_MESSAGE_CHARS = 16_000;
const MAX_TASK_CHARS = 20_000;
const MAX_CONTEXT_CHARS = 60_000;
const MAX_INBOX_PER_AGENT = 100;
const MAX_QUEUE = 500;
const RATE_LIMIT_PER_MIN = 120;
const MAX_LOG_ENTRIES = 1500;
/**
 * Persistence trim for agents that are gone for good.
 *
 * Only `status === "cancelled"` agents are trimmed on disk (a cancelled agent
 * can never run again — see requestRun), and never the session's ROOT agent,
 * whose log IS the transcript the user reads. `status === "error"` is NOT
 * trimmed: requestRun can put an error agent back to idle and re-run it, so its
 * messages stay intact. The log keeps its most recent entries; the message tail
 * is aligned through computeTailStart so it never opens on an orphan tool
 * result.
 */
const PERSIST_MIN_INTERVAL_MS = 15_000;
const PERSIST_MAX_WAIT_MS = 30_000;
const PERSIST_TERMINAL_LOG_ENTRIES = 20;
const PERSIST_TERMINAL_MESSAGES = 8;
const MAX_WIRE = 300;
/** Images are inlined as base64 data URLs, so keep the count and size small. */
const MAX_IMAGES_PER_PROMPT = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function now(): number {
	return Date.now();
}

function randomId(prefix: string, len = 6): string {
	return `${prefix}${randomBytes(Math.ceil(len / 2)).toString("hex").slice(0, len)}`;
}

function abortError(): Error {
	const err = new Error("aborted");
	err.name = "AbortError";
	return err;
}

/** True when a tool arg asks for the "dismiss" (remove-from-map) flavour of cancel. */
function isDismissFlag(v: any): boolean {
	if (v === true) return true;
	if (typeof v === "string") {
		const s = v.trim().toLowerCase();
		return s === "true" || s === "1" || s === "yes" || s === "dismiss" || s === "dismissed";
	}
	return false;
}

function isAgentStatus(v: any): v is AgentStatus {
	return v === "idle" || v === "running" || v === "queued" || v === "error" || v === "cancelled";
}

/** Keep only well-formed multimodal parts from a persisted user message. */
function sanitizeContentParts(parts: unknown): LlmContentPart[] {
	const out: LlmContentPart[] = [];
	for (const p of Array.isArray(parts) ? parts : []) {
		if (!p || typeof p !== "object") continue;
		const part = p as any;
		if (part.type === "text" && typeof part.text === "string") {
			out.push({ type: "text", text: part.text });
		} else if (part.type === "image_url" && typeof part.image_url?.url === "string") {
			out.push({ type: "image_url", image_url: { url: part.image_url.url } });
		}
	}
	return out;
}

function baseName(path: string): string {
	const s = String(path ?? "");
	return s.slice(Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\")) + 1) || s;
}

function clampLogText(type: LogType, text: string): string {
	const limit =
		type === "assistant"
			? 12_000
			: type === "tool_result"
				? 3_000
				: type === "user"
					? 4_000
					: type === "message_in" || type === "message_out"
						? 2_000
						: 4_000;
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n…[truncated ${text.length - limit} chars]`;
}

function summarizeArgs(raw: string, max = 200): string {
	const s = String(raw ?? "").trim();
	if (!s) return "";
	return oneLine(s, max);
}


// ---------------------------------------------------------------------------
// Context usage: token estimate, context-window lookup, compaction knobs
// ---------------------------------------------------------------------------

/** Flat token cost charged for one image part (its base64 payload is never counted). */
export const IMAGE_TOKEN_COST = 1000;
/** Per-message framing overhead (role markers, separators). */
export const MESSAGE_TOKEN_OVERHEAD = 4;
/** Context window assumed when neither env, config nor the model table says otherwise. */
export const DEFAULT_CONTEXT_LIMIT = 128_000;
/** Auto-compaction fires at this fraction of the context window (0..1). */
export const DEFAULT_AUTOCOMPACT_THRESHOLD = 0.8;
/** How many trailing messages compaction keeps verbatim. */
export const DEFAULT_COMPACT_KEEP = 8;
/** Histories shorter than this are never compacted. */
export const MIN_COMPACT_MESSAGES = 12;
/** First line of the marker message a compacted prefix becomes. */
export const COMPACT_MARKER_PREFIX = "[compacted history";
/**
 * Tail of that same first line (after the closing `]`). It tells the model and
 * the user that the dropped messages are NOT gone: R6 archived them verbatim in
 * the recall index, so `/recall <query>` can bring any of them back.
 * Single line on purpose — the marker line must stay one line.
 * KEEP IT SHORT: the mechanical-truncation fallback only wins if the marker
 * still shrinks a tiny history, and that leaves ~40 chars of headroom here.
 */
export const COMPACT_MARKER_SUFFIX = "— archived verbatim; use /recall <query>";

/** Chars per estimated token for text. */
const CHARS_PER_TOKEN = 4;

const SUMMARIZER_SYSTEM_PROMPT =
	"You are compacting an agent's conversation history. Write a dense summary that preserves " +
	"decisions, file paths, commands, errors, open tasks and the agent's current goal. " +
	"Keep it under ~600 words.";

/** Model id -> context window, most specific first. First match wins. */
const CONTEXT_LIMIT_TABLE: Array<[RegExp, number]> = [
	[/^gemini-1\.5-pro/i, 2_000_000],
	[/^gemini/i, 1_000_000],
	[/^claude/i, 200_000],
	[/^gpt-5/i, 128_000],
	[/^gpt-4\.1/i, 128_000],
	[/^gpt-4o/i, 128_000],
	[/^gpt-4-turbo/i, 128_000],
	[/^gpt-4-/i, 8_192],
	[/^gpt-3\.5/i, 16_385],
	[/^o[134](-|$)/i, 128_000],
	[/^deepseek/i, 65_536],
	[/^qwen3/i, 128_000],
	[/^qwen/i, 32_768],
	[/^llama-3/i, 128_000],
	[/^llama/i, 32_768],
	[/^mistral-large/i, 128_000],
	[/^mistral/i, 32_768],
	[/^mixtral/i, 32_768],
	[/^grok/i, 131_072],
	[/^kimi|^moonshot/i, 128_000],
	[/^glm/i, 128_000],
	[/^command-r/i, 128_000],
];

function envPositiveInt(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return undefined;
	const n = Number.parseInt(raw.trim(), 10);
	if (!Number.isFinite(n) || n <= 0) return undefined;
	return Math.floor(n);
}

/**
 * Context window (in tokens) for a provider/model.
 *
 * Priority: INCEPTION_CONTEXT_LIMIT env -> config.contextLimit -> model table
 * -> provider-name family -> DEFAULT_CONTEXT_LIMIT (128k).
 */
export function contextLimitFor(
	providerOrModel?: string | null,
	model?: string | null,
	config?: InceptionConfig,
): number {
	const fromEnv = envPositiveInt("INCEPTION_CONTEXT_LIMIT");
	if (fromEnv !== undefined) return fromEnv;

	let cfg: InceptionConfig | undefined = config;
	if (!cfg) {
		try {
			cfg = loadConfig();
		} catch {
			cfg = undefined;
		}
	}
	const cfgLimit = (cfg as any)?.contextLimit;
	if (typeof cfgLimit === "number" && Number.isFinite(cfgLimit) && cfgLimit > 0) {
		return Math.floor(cfgLimit);
	}

	const args = [providerOrModel, model].filter(
		(x): x is string => typeof x === "string" && x.trim() !== "",
	);
	for (const raw of args) {
		const candidate = raw.trim();
		for (const [re, limit] of CONTEXT_LIMIT_TABLE) {
			if (re.test(candidate)) return limit;
		}
	}
	// A provider name alone ("anthropic", "google", ...) still tells us the family.
	for (const raw of args) {
		const p = raw.trim().toLowerCase();
		if (p.includes("anthropic") || p.includes("claude")) return 200_000;
		if (p.includes("gemini") || p.includes("google")) return 1_000_000;
		if (p.includes("deepseek")) return 65_536;
		if (p.includes("qwen") || p.includes("dashscope")) return 32_768;
	}
	return DEFAULT_CONTEXT_LIMIT;
}

/** Auto-compaction threshold in (0,1]. `INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD=0|off` disables it. */
export function autoCompactThreshold(): number {
	const raw = process.env.INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD;
	if (raw !== undefined) {
		const s = raw.trim().toLowerCase();
		if (s !== "") {
			if (s === "off" || s === "false" || s === "no" || s === "disabled" || s === "none") return 0;
			const n = Number(s);
			if (Number.isFinite(n)) {
				if (n <= 0) return 0;
				return n >= 1 ? 1 : n;
			}
		}
	}
	return DEFAULT_AUTOCOMPACT_THRESHOLD;
}

/** How many trailing messages compaction keeps verbatim. */
export function compactKeepCount(): number {
	const fromEnv = envPositiveInt("INCEPTION_CONTEXT_COMPACT_KEEP");
	if (fromEnv !== undefined) return Math.max(2, fromEnv);
	return DEFAULT_COMPACT_KEEP;
}

/** Rough token cost of a string: chars / 4, rounded up. */
function textTokens(text: string): number {
	if (!text) return 0;
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Cheap heuristic estimate of the prompt size (in tokens) of a message list.
 *
 * ~4 chars per token for text (string content or text parts of an array),
 * a flat IMAGE_TOKEN_COST per image part, MESSAGE_TOKEN_OVERHEAD per message,
 * tool_calls JSON at chars/4, plus optional `extraText` (e.g. a system prompt).
 */
export function estimateTokens(
	messages: Array<LlmMessage | { role: "system"; content: string }>,
	extraText?: string,
): number {
	let total = 0;
	for (const m of Array.isArray(messages) ? messages : []) {
		if (!m || typeof m !== "object") continue;
		total += MESSAGE_TOKEN_OVERHEAD;
		const content = (m as any).content;
		if (typeof content === "string") {
			total += textTokens(content);
		} else if (Array.isArray(content)) {
			for (const part of content as LlmContentPart[]) {
				if (!part || typeof part !== "object") continue;
				if ((part as any).type === "text") {
					total += textTokens(String((part as any).text ?? ""));
				} else if ((part as any).type === "image_url" || (part as any).image_url) {
					total += IMAGE_TOKEN_COST;
				}
			}
		}
		const calls = (m as any).tool_calls;
		if (Array.isArray(calls) && calls.length) {
			let json = "";
			try {
				json = JSON.stringify(calls);
			} catch {
				json = "";
			}
			total += textTokens(json);
		}
	}
	if (typeof extraText === "string" && extraText.length) total += textTokens(extraText);
	return total;
}

/**
 * Memoised variant of `estimateTokens` for the snapshot hot path.
 *
 * `snapshotAgent` runs once per agent on every attach (and on every
 * `agent.update` emit), and `estimateTokens` is O(messages) with a
 * `JSON.stringify` of `tool_calls` per message - ~0.05 ms for an 80-message
 * agent, so ~70 ms for a 1,300-agent session per attach.
 *
 * The cache is a module-level WeakMap keyed on the LIVE `agent.messages`
 * ARRAY, validated by three O(1) comparisons: length, and the identity of the
 * first and last element. That is sound because of two invariants:
 *
 *   1. A message OBJECT inside `agent.messages` is never mutated after it is
 *      pushed - every producer builds a fresh object (streaming accumulates in
 *      ChatAccumulator and then pushes a new assistant message), and history
 *      rewrites replace the whole ARRAY (`agent.messages = nextMessages` in
 *      compaction) rather than editing elements in place.
 *   2. Appends go through `push`, which changes `length` - so a push is always
 *      a MISS, never a stale hit. Replacing an element moves `messages[0]` or
 *      `messages[n-1]`, which the head/tail check catches. A compaction swap
 *      is a NEW array object, i.e. a new key (this is exactly why the key is
 *      the array and NOT (sessionId, agentId) - agent identity survives
 *      compaction while the array does not).
 *
 * A mid-array in-place mutation (`arr[i].content = ...`) will NOT be detected;
 * detecting it would cost the O(n) scan the memo exists to avoid. Invariant 1
 * is what keeps that from happening - if you ever add a producer that mutates
 * a message object in place, pass the array to `estimateTokens` directly.
 *
 * With a non-empty `extraText` the memo is bypassed (the key would have to
 * include it, and no hot caller passes one).
 */
const TOKEN_MEMO = new WeakMap<
	readonly unknown[],
	{ len: number; head: unknown; tail: unknown; value: number }
>();

/**
 * Deterministic tallies of the memo for tests. `hits` is a served cache entry,
 * `misses` is a recompute (including the first-ever call for an array). A call
 * with a non-empty `extraText`, or with a non-array argument, bypasses the
 * memo and moves NEITHER counter - so a value-correctness assertion cannot
 * tell a hit from a recompute when the result is the same, but a delta on
 * these two can.
 */
const tokenMemoCounters = { hits: 0, misses: 0 };

/** Tallies of `estimateTokensMemo` cache activity since module load. */
export function estimateTokensMemoStats(): { hits: number; misses: number } {
	return { ...tokenMemoCounters };
}

export function estimateTokensMemo(
	messages: Array<LlmMessage | { role: "system"; content: string }>,
	extraText?: string,
): number {
	if (!Array.isArray(messages)) return estimateTokens(messages, extraText);
	if (typeof extraText === "string" && extraText.length) return estimateTokens(messages, extraText);
	const n = messages.length;
	const head = n > 0 ? messages[0] : undefined;
	const tail = n > 0 ? messages[n - 1] : undefined;
	const slot = TOKEN_MEMO.get(messages);
	if (slot && slot.len === n && slot.head === head && slot.tail === tail) {
		tokenMemoCounters.hits++;
		return slot.value;
	}
	const value = estimateTokens(messages);
	TOKEN_MEMO.set(messages, { len: n, head, tail, value });
	tokenMemoCounters.misses++;
	return value;
}

/** Render one message as compact text for the summariser prompt. */
function serializeMessageForSummary(m: LlmMessage): string {
	if (!m || typeof m !== "object") return "";
	if (m.role === "user") {
		const content = (m as any).content;
		if (typeof content === "string") return `user:\n${content}`;
		if (Array.isArray(content)) {
			const bits: string[] = [];
			let images = 0;
			for (const part of content as LlmContentPart[]) {
				if (!part || typeof part !== "object") continue;
				if ((part as any).type === "text") bits.push(String((part as any).text ?? ""));
				else if ((part as any).type === "image_url") images += 1;
			}
			return `user:\n${bits.join("\n")}${images ? `\n[${images} image${images === 1 ? "" : "s"} attached]` : ""}`;
		}
		return `user:\n${String(content ?? "")}`;
	}
	if (m.role === "assistant") {
		const content = typeof (m as any).content === "string" ? (m as any).content : "";
		const calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
		const lines: string[] = [];
		if (content.trim()) lines.push(content);
		for (const call of calls) {
			lines.push(`[tool_call ${call?.function?.name ?? ""}] ${call?.function?.arguments ?? ""}`);
		}
		return `assistant:\n${lines.join("\n")}`;
	}
	if (m.role === "tool") {
		const name = (m as any).name ? ` ${(m as any).name}` : "";
		return `tool${name} (${String((m as any).tool_call_id ?? "")}):\n${String(m.content ?? "")}`;
	}
	return `${(m as any).role ?? "unknown"}:`;
}

/**
 * Index where the verbatim tail must start so that no `tool` message is ever
 * orphaned: every tool result stays with the assistant message that requested
 * it. Returns 0 when the whole history has to be kept.
 */
function computeTailStart(messages: LlmMessage[], keep: number): number {
	const n = messages.length;
	let start = Math.max(0, n - Math.max(1, Math.floor(keep)));
	let guard = 0;
	while (start > 0 && guard++ < n + 4) {
		// Never cut between an assistant tool_call and its tool results.
		if (messages[start]?.role === "tool") {
			start--;
			continue;
		}
		const m = messages[start];
		if (
			m &&
			m.role === "assistant" &&
			Array.isArray((m as any).tool_calls) &&
			(m as any).tool_calls.length
		) {
			start--;
			continue;
		}
		break;
	}
	return start;
}

/** Optional context-usage gauges attached to snapshots (not in src/types.ts). */
export interface AgentContextFields {
	contextTokens: number;
	contextLimit: number;
	contextPercent: number;
}

export class InceptionRuntime {
	private config: InceptionConfig;
	private provider: ProviderConfig | null = null;
	private chatFn: ChatFn;
	private library: Library;
	private store: Store;
	private persistEnabled: boolean;
	private maxAgents: number;
	/**
	 * Optional explicit ceiling on LLM steps per run. `0` = unlimited, which is
	 * the default: a run ends when the model stops calling tools, not when a
	 * counter runs out.
	 */
	private maxSteps: number;

	private sessions = new Map<string, SessionState>();
	private agents = new Map<string, AgentState>();
	private queue: string[] = [];
	private running = new Set<string>();
	private listeners = new Set<(ev: RuntimeEvent) => void>();
	private agentCounter = 0;
	private logCounter = 0;
	private msgCounter = 0;
	private shuttingDown = false;
	/** Agents currently being compacted (re-entrancy guard). */
	private compacting = new Set<string>();
	/**
	 * R6 lossless-RAG archive: the buffered writer for the log-append path.
	 * `compact()` writes the message prefix synchronously (see ./rag), this is
	 * only for log lines that scrolled off the ring.
	 */
	private rag = new RagIndexer();

	constructor(opts: RuntimeOptions = {}) {
		if (opts.home) process.env.INCEPTION_HOME = opts.home;
		ensureDirs();
		this.config = loadConfig();
		this.maxAgents = Math.max(0, Math.floor(this.config.maxAgents));
		// 0 = no ceiling. An explicit POSITIVE `maxSteps` in config is honoured
		// (never below 5, so a typo like `maxSteps: 1` cannot wedge a run after a
		// single model call); everything else — absent, 0, negative, NaN, a string
		// — means "run until the agent is done".
		const rawMaxSteps = Number(this.config.maxSteps ?? DEFAULT_MAX_STEPS);
		this.maxSteps =
			Number.isFinite(rawMaxSteps) && rawMaxSteps > 0 ? Math.max(5, Math.floor(rawMaxSteps)) : 0;
		this.persistEnabled = opts.persist !== false;
		this.chatFn = opts.chatFn ?? streamChat;
		this.library = new Library();
		try {
			this.library.ensureDefaultPrompts();
		} catch {
			// Library dirs may be created lazily; ensureDirs already ran.
		}
		// Write pacing for the runtime: the payload is only produced when a write
		// actually runs (lazy provider, see persist()), and a session whose last
		// payload exceeded the store's size gate is written at most once per
		// PERSIST_MIN_INTERVAL_MS while the maxWaitMs cap guarantees a busy agent
		// still gets flushed. Small sessions keep the plain 250 ms debounce.
		this.store = new Store({
			persist: this.persistEnabled,
			minWriteIntervalMs: PERSIST_MIN_INTERVAL_MS,
			maxWaitMs: PERSIST_MAX_WAIT_MS,
		});
		this.loadPersisted();
	}

	// -----------------------------------------------------------------------
	// Event plumbing
	// -----------------------------------------------------------------------

	onEvent(cb: (ev: RuntimeEvent) => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	private emit(ev: RuntimeEvent): void {
		for (const cb of this.listeners) {
			try {
				cb(ev);
			} catch {
				// Listener failures must never break agent execution.
			}
		}
	}

	private snapshotAgent(agent: AgentState, precomputedLimit?: number): AgentSnapshot {
		// `contextLimitForAgent` takes no per-agent argument but env-scans when no
		// provider is resolved yet (~0.43 ms each), so `attachSnapshot` computes it
		// once and passes it in. Standalone callers (emitUpdate) keep the old path.
		const limit = precomputedLimit ?? this.contextLimitForAgent();
		const tokens = estimateTokensMemo(agent.messages);
		// Context gauges ride on the snapshot as OPTIONAL fields. `AgentSnapshot`
		// (src/types.ts) is not widened, so the object is cast through an
		// intersection here; the TUI reads `contextTokens` / `contextLimit` /
		// `contextPercent` when present and omits the gauge when absent.
		return {
			...agent.def,
			inboxCount: agent.inbox.length,
			contextTokens: tokens,
			contextLimit: limit,
			contextPercent: Math.round((tokens / limit) * 1000) / 10,
		} as AgentSnapshot & AgentContextFields;
	}

	private emitUpdate(agent: AgentState): void {
		this.emit({
			event: "agent.update",
			sessionId: agent.def.sessionId,
			data: { agent: this.snapshotAgent(agent) },
		});
	}

	private emitSlots(): void {
		this.emit({ event: "slots", data: this.getSlots() });
	}

	private logAgent(
		agent: AgentState,
		entry: {
			type: LogType;
			text: string;
			name?: string;
			args?: string;
			ok?: boolean;
			from?: string;
			to?: string;
			images?: string[];
		},
	): LogEntry {
		const full: LogEntry = {
			id: `L${++this.logCounter}`,
			ts: now(),
			type: entry.type,
			text: clampLogText(entry.type, entry.text ?? ""),
		};
		if (entry.name !== undefined) full.name = entry.name;
		if (entry.args !== undefined) full.args = entry.args;
		if (entry.ok !== undefined) full.ok = entry.ok;
		if (entry.from !== undefined) full.from = entry.from;
		if (entry.to !== undefined) full.to = entry.to;
		if (entry.images !== undefined && entry.images.length) full.images = entry.images;
		agent.log.push(full);
		if (agent.log.length > MAX_LOG_ENTRIES) {
			agent.log.splice(0, agent.log.length - MAX_LOG_ENTRIES);
		}
		this.emit({
			event: "agent.log",
			sessionId: agent.def.sessionId,
			data: { agentId: agent.def.id, entry: full },
		});
		// R6: archive the entry for recall. Buffered — never a sync write on
		// this hot path; the indexer arms its own unref'd flush timer.
		try {
			this.rag.pushLog(agent.def.sessionId, agent.def.id, agent.def.name, full);
		} catch {
			// the archive must never break the agent loop
		}
		this.persist(agent.def.sessionId);
		return full;
	}

	private touchSession(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		session.def.updatedAt = now();
	}

	private emitSessionUpdate(sessionId: string): void {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		this.emit({ event: "session.update", sessionId, data: { session: { ...session.def } } });
	}

	// -----------------------------------------------------------------------
	// Context accounting & compaction (RPC-level API)
	// -----------------------------------------------------------------------

	/** Context window for the runtime's active provider/model. Never throws. */
	private contextLimitForAgent(config?: InceptionConfig): number {
		let model = this.provider?.model;
		let prov = this.provider?.provider;
		if (!model) {
			try {
				const cfg = config ?? this.config ?? loadConfig();
				const d = resolveProviderDetailed(cfg, { requireModel: false });
				model = d.model || cfg.model;
				prov = d.name || cfg.provider;
			} catch {
				model = undefined;
				prov = undefined;
			}
		}
		return contextLimitFor(prov, model, config ?? this.config);
	}

	/** Resolve the agent a context RPC targets: default = the session's root TO. */
	private resolveContextAgent(sessionId: string, agentRef?: string | null): AgentState | null {
		const session = this.sessions.get(sessionId);
		if (!session) return null;
		const ref = typeof agentRef === "string" ? agentRef.trim() : "";
		if (!ref) return this.agents.get(session.def.rootAgentId) ?? null;
		return this.resolveAgent(ref, sessionId);
	}

	/**
	 * RPC `context.get`: context usage for one agent of a session.
	 *
	 * Throws "Session not found" / "Agent not found: <ref>" so the daemon layer
	 * turns them into RPC errors.
	 */
	contextInfo(
		sessionId: string,
		agentRef?: string | null,
	): {
		agent: string;
		agentId: string;
		tokens: number;
		limit: number;
		percent: number;
		messages: number;
		threshold: number;
	} {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error("Session not found");
		const agent = this.resolveContextAgent(sessionId, agentRef);
		if (!agent) throw new Error(`Agent not found: ${String(agentRef ?? "")}`);
		const limit = this.contextLimitForAgent();
		const tokens = estimateTokens(agent.messages);
		return {
			agent: agent.def.name,
			agentId: agent.def.id,
			tokens,
			limit,
			percent: Math.round((tokens / limit) * 1000) / 10,
			messages: agent.messages.length,
			threshold: autoCompactThreshold(),
		};
	}

	/**
	 * RPC `agent.compact`: compact one agent's model-facing history NOW.
	 *
	 * Never rejects for expected failures — returns `{ ok: false, error }`.
	 */
	async compactAgent(
		sessionId: string,
		agentRef?: string | null,
	): Promise<{
		ok: boolean;
		agent: string;
		agentId: string;
		before: number;
		after: number;
		messagesBefore: number;
		messagesAfter: number;
		error?: string;
	}> {
		const session = this.sessions.get(sessionId);
		if (!session) {
			return {
				ok: false,
				agent: "",
				agentId: "",
				before: 0,
				after: 0,
				messagesBefore: 0,
				messagesAfter: 0,
				error: "Session not found",
			};
		}
		const agent = this.resolveContextAgent(sessionId, agentRef);
		if (!agent) {
			return {
				ok: false,
				agent: "",
				agentId: "",
				before: 0,
				after: 0,
				messagesBefore: 0,
				messagesAfter: 0,
				error: `Agent not found: ${String(agentRef ?? "")}`,
			};
		}
		const res = await this.compact(agent);
		return {
			ok: res.ok,
			agent: agent.def.name,
			agentId: agent.def.id,
			before: res.before,
			after: res.after,
			messagesBefore: res.messagesBefore,
			messagesAfter: res.messagesAfter,
			...(res.error ? { error: res.error } : {}),
		};
	}

	/**
	 * The compaction itself. Keeps the last `compactKeepCount()` messages
	 * verbatim (never orphaning a `tool` message from its assistant tool_call),
	 * summarises the older prefix with ONE chatFn call, and replaces the prefix
	 * with a single user message:
	 *   `[compacted history — <n> earlier messages summarised] <suffix>\n<summary>`
	 * where `<suffix>` (`COMPACT_MARKER_SUFFIX`) points the model and the user at
	 * the R6 recall archive (`/recall <query>`), which holds the dropped messages
	 * verbatim. On summariser failure it falls back to a mechanical truncation.
	 */
	private async compact(agent: AgentState): Promise<{
		ok: boolean;
		before: number;
		after: number;
		messagesBefore: number;
		messagesAfter: number;
		error?: string;
	}> {
		const messagesBefore = agent.messages.length;
		const before = estimateTokens(agent.messages);
		const limit = this.contextLimitForAgent();
		const noop = { ok: true, before, after: before, messagesBefore, messagesAfter: messagesBefore };

		// Re-entrancy guard: never compact the same agent twice at once.
		if (this.compacting.has(agent.def.id)) return noop;
		if (messagesBefore < MIN_COMPACT_MESSAGES) return noop;

		const tailStart = computeTailStart(agent.messages, compactKeepCount());
		if (tailStart <= 0) return noop;
		// R6 (MANDATORY): archive EVERY message about to be dropped, verbatim and
		// durably, BEFORE the history is replaced by the summary. Without this the
		// compaction is lossy. Synchronous on purpose — compaction is rare and the
		// payload must be on disk by the time the prefix is gone.
		try {
			recordCompaction({
				sessionId: agent.def.sessionId,
				agentId: agent.def.id,
				agentName: agent.def.name,
				messages: agent.messages,
				tailStart,
			});
		} catch {
			// the archive must never break compaction
		}
		const prefix = agent.messages.slice(0, tailStart);
		if (!prefix.length) return noop;

		this.compacting.add(agent.def.id);
		try {
			let summary = "";
			let usedFallback = false;
			try {
				summary = await this.summarizePrefix(agent, prefix);
			} catch (err: any) {
				usedFallback = true;
				const reason = String(err?.message ?? err ?? "unknown error");
				this.logAgent(agent, {
					type: "info",
					text: `Context compaction warning: summariser failed (${reason}); falling back to mechanical truncation.`,
				});
			}
			if (!usedFallback && !summary.trim()) {
				usedFallback = true;
				this.logAgent(agent, {
					type: "info",
					text: "Context compaction warning: summariser returned an empty summary; falling back to mechanical truncation.",
				});
			}
			if (usedFallback) summary = this.mechanicalSummary(prefix);

			const tail = agent.messages.slice(tailStart);
			const build = (text: string): LlmMessage[] => [
				{
					role: "user",
					content:
						`[compacted history — ${tailStart} earlier messages summarised] ` +
						COMPACT_MARKER_SUFFIX +
						`\n` +
						String(text).trim(),
				},
				...tail,
			];

			let nextMessages = build(summary);
			let after = estimateTokens(nextMessages);
			if (usedFallback && after >= before) {
				// The excerpt form did not save tokens (tiny messages) — retry with the
				// bare marker note, and if even that does not shrink the history, leave
				// the history exactly as it was (a no-op, not a regression).
				nextMessages = build(this.mechanicalSummary(prefix, 0));
				after = estimateTokens(nextMessages);
				if (after >= before) return noop;
			}

			agent.messages = nextMessages;
			const messagesAfter = agent.messages.length;
			const pctBefore = Math.round((before / limit) * 1000) / 10;
			const pctAfter = Math.round((after / limit) * 1000) / 10;
			this.logAgent(agent, {
				type: "info",
				text:
					`Compacted context: ${messagesBefore} messages → summary ` +
					`(${pctBefore}% → ${pctAfter}%)`,
			});
			agent.def.updatedAt = now();
			this.emitUpdate(agent);
			this.persist(agent.def.sessionId);
			return { ok: true, before, after, messagesBefore, messagesAfter };
		} finally {
			this.compacting.delete(agent.def.id);
		}
	}

	/**
	 * Per-request headers for a chat call: the provider's configured headers plus
	 * any required conversation header (OpenCode Go needs a stable
	 * `x-opencode-session` per session). A user-configured header wins.
	 */
	private chatHeaders(provider: ProviderConfig, sessionId: string): Record<string, string> | undefined {
		const headers: Record<string, string> = { ...(provider.headers ?? {}) };
		const sessionHeader = provider.provider ? getPreset(provider.provider)?.sessionHeader : undefined;
		if (sessionHeader) {
			const lower = sessionHeader.toLowerCase();
			if (!Object.keys(headers).some((k) => k.toLowerCase() === lower)) {
				headers[sessionHeader] = sessionId;
			}
		}
		return Object.keys(headers).length ? headers : undefined;
	}

	/** One summarisation LLM call over the old prefix. Throws on failure. */
	private async summarizePrefix(agent: AgentState, prefix: LlmMessage[]): Promise<string> {
		const provider = await this.getProvider();
		const body = prefix.map((m) => serializeMessageForSummary(m)).join("\n\n");
		const userText =
			`Summarise the following ${prefix.length} messages from an agent's conversation ` +
			`history. Preserve decisions, file paths, commands, errors, open tasks and the ` +
			`agent's current goal.\n\n${body}`;
		const result = await this.chatFn({
			baseUrl: provider.baseUrl,
			apiKey: provider.apiKey,
			model: provider.model,
			messages: [
				{ role: "system", content: SUMMARIZER_SYSTEM_PROMPT },
				{ role: "user", content: userText },
			],
			tools: [],
			signal: agent.abort?.signal,
			maxTokens: provider.maxTokens ?? this.config.maxTokens,
			headers: this.chatHeaders(provider, agent.def.sessionId),
		});
		const text = typeof result?.content === "string" ? result.content.trim() : "";
		if (!text) throw new Error("summariser returned no content");
		return text;
	}

	/**
	 * Mechanical fallback: a marker line plus as many trailing one-line message
	 * excerpts as fit in a budget of HALF the tokens the dropped prefix cost.
	 * That way the fallback can never make a tiny history bigger.
	 */
	private mechanicalSummary(prefix: LlmMessage[], budgetCharsOverride?: number): string {
		const note = `(mechanical truncation — summariser unavailable; ${prefix.length} earlier messages dropped)`;
		const prefixTokens = estimateTokens(prefix);
		let charBudget =
			budgetCharsOverride !== undefined
				? budgetCharsOverride
				: Math.floor((prefixTokens / 2) * CHARS_PER_TOKEN) - note.length;
		const kept: string[] = [];
		if (charBudget > 0) {
			const lines = prefix.map((m) => oneLine(serializeMessageForSummary(m), 240));
			for (let i = lines.length - 1; i >= 0 && charBudget > 0; i--) {
				const line = lines[i];
				if (!line || line.length > charBudget) break;
				kept.unshift(line);
				charBudget -= line.length + 1;
			}
		}
		return kept.length ? `${note}\n${kept.join("\n")}` : note;
	}

	/** Agent-loop guard: compact only at/over the threshold and only when it helps. */
	private async maybeAutoCompact(agent: AgentState): Promise<boolean> {
		const threshold = autoCompactThreshold();
		if (threshold <= 0) return false;
		if (agent.messages.length < MIN_COMPACT_MESSAGES) return false;
		const limit = this.contextLimitForAgent();
		if (limit <= 0) return false;
		const tokens = estimateTokens(agent.messages);
		if (tokens / limit < threshold) return false;
		const res = await this.compact(agent);
		return res.ok && res.messagesAfter < res.messagesBefore;
	}

	// -----------------------------------------------------------------------
	// Persistence
	// -----------------------------------------------------------------------

	private sanitizeMessages(messages: LlmMessage[]): LlmMessage[] {
		const cleaned: LlmMessage[] = [];
		for (const m of Array.isArray(messages) ? messages : []) {
			if (!m || typeof m !== "object") continue;
			if (m.role === "user") {
				if (typeof m.content === "string") cleaned.push({ role: "user", content: m.content });
				else if (Array.isArray(m.content)) {
					// Multimodal user message (text + image_url parts) — keep it, otherwise a
					// restart silently drops the attached images.
					const parts = sanitizeContentParts(m.content);
					if (parts.length) cleaned.push({ role: "user", content: parts });
				}
			} else if (m.role === "assistant") {
				const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : undefined;
				cleaned.push({
					role: "assistant",
					content: typeof m.content === "string" ? m.content : null,
					...(toolCalls && toolCalls.length ? { tool_calls: toolCalls } : {}),
				});
			} else if (m.role === "tool") {
				cleaned.push({ role: "tool", tool_call_id: String(m.tool_call_id ?? ""), name: m.name, content: String(m.content ?? "") });
			}
		}
		// Repair a trailing assistant tool-call message that has no matching tool results
		// (e.g. the daemon died mid-tool-call).
		const lastAssistantIdx = (() => {
			for (let i = cleaned.length - 1; i >= 0; i--) {
				if (cleaned[i].role === "assistant" && (cleaned[i] as any).tool_calls?.length) return i;
				if (cleaned[i].role === "tool") return -1;
			}
			return -1;
		})();
		if (lastAssistantIdx >= 0) {
			const assistant = cleaned[lastAssistantIdx] as Extract<LlmMessage, { role: "assistant" }>;
			const toolCalls = assistant.tool_calls ?? [];
			const answered = new Set<string>();
			for (let i = lastAssistantIdx + 1; i < cleaned.length; i++) {
				const m = cleaned[i];
				if (m.role === "tool") answered.add(m.tool_call_id);
				else break;
			}
			for (const call of toolCalls) {
				if (!answered.has(call.id)) {
					cleaned.push({
						role: "tool",
						tool_call_id: call.id,
						name: call.function?.name,
						content: "[interrupted: daemon restarted before this tool returned]",
					});
				}
			}
		}
		return cleaned;
	}

	private loadPersisted(): void {
		let persisted: PersistedSession[] = [];
		try {
			persisted = this.store.loadAll();
		} catch {
			return;
		}
		for (const ps of persisted) {
			if (!ps || !ps.session || typeof ps.session.id !== "string") continue;
			const sessionDef: SessionDef = {
				id: ps.session.id,
				title: ps.session.title || "Restored session",
				cwd: ps.session.cwd || process.cwd(),
				createdAt: ps.session.createdAt || now(),
				updatedAt: ps.session.updatedAt || now(),
				rootAgentId: ps.session.rootAgentId,
			};
			const session: SessionState = {
				def: sessionDef,
				agentIds: new Set(),
				wire: Array.isArray(ps.wire) ? ps.wire.slice(-MAX_WIRE) : [],
			};
			for (const pa of Array.isArray(ps.agents) ? ps.agents : []) {
				const def = pa?.def;
				if (!def || typeof def.id !== "string" || def.sessionId !== sessionDef.id) continue;
				const idMatch = /^A(\d+)$/.exec(def.id);
				if (idMatch) this.agentCounter = Math.max(this.agentCounter, Number.parseInt(idMatch[1], 10));
				const restored: AgentDef = {
					...def,
					name: def.name || "agent",
					layer: Number.isFinite(def.layer) ? def.layer : 0,
					cwd: def.cwd || sessionDef.cwd,
					parentId: def.parentId ?? null,
					task: def.task || "",
					context: def.context ?? null,
					status: isAgentStatus(def.status) ? def.status : "idle",
					createdAt: def.createdAt || now(),
					updatedAt: def.updatedAt || now(),
					completedAt: def.completedAt ?? null,
					result: def.result ?? null,
					error: def.error ?? null,
					runs: def.runs ?? 0,
					turns: def.turns ?? 0,
				};
				if (restored.status === "running" || restored.status === "queued") restored.status = "idle";
				const state: AgentState = {
					def: restored,
					messages: this.sanitizeMessages(pa.messages ?? []),
					log: Array.isArray(pa.log) ? pa.log.slice(-MAX_LOG_ENTRIES) : [],
					inbox: Array.isArray(pa.inbox) ? pa.inbox.slice(-MAX_INBOX_PER_AGENT) : [],
					pendingUser: [],
					pendingInput: 0,
					running: false,
					abort: null,
					currentRun: null,
					cancelReason: null,
					initialDone: pa.initialDone ?? Boolean(restored.result),
					sentToParentThisRun: false,
					messageTimes: [],
				};
				this.agents.set(restored.id, state);
				session.agentIds.add(restored.id);
			}
			if (!session.agentIds.has(sessionDef.rootAgentId)) continue;
			this.sessions.set(sessionDef.id, session);
		}
	}

	private serializeSession(sessionId: string): PersistedSession | null {
		const session = this.sessions.get(sessionId);
		if (!session) return null;
		const rootId = session.def.rootAgentId;
		const agents: PersistedAgent[] = [];
		for (const id of session.agentIds) {
			const a = this.agents.get(id);
			if (!a) continue;
			// Foreign-agent guard: an agent whose def says it belongs to another
			// session must never be written into THIS session's file (loadPersisted
			// drops it on the way back in anyway, so it would only be dead weight).
			if (a.def.sessionId !== sessionId) continue;
			let messages = a.messages;
			let log = a.log;
			// Trim only agents that can never run again, and never the root agent:
			// the root's log is the transcript the user reads.
			if (a.def.id !== rootId && a.def.status === "cancelled") {
				if (log.length > PERSIST_TERMINAL_LOG_ENTRIES) {
					log = log.slice(-PERSIST_TERMINAL_LOG_ENTRIES);
				}
				if (messages.length > PERSIST_TERMINAL_MESSAGES) {
					// Aligned tail: never starts on an orphan `tool` message.
					const start = computeTailStart(messages, PERSIST_TERMINAL_MESSAGES);
					if (start > 0) messages = messages.slice(start);
				}
			}
			agents.push({
				def: a.def,
				messages,
				log,
				inbox: a.inbox,
				initialDone: a.initialDone,
			});
		}
		return { version: 1, session: session.def, agents, wire: session.wire };
	}

	/**
	 * Schedule a debounced write for `sessionId`.
	 *
	 * The payload is produced LAZILY: only a closure is handed to the store, and
	 * serializeSession() runs when the store actually writes. This matters
	 * because persist() is called on every log line and every state change —
	 * serializing 1,300 agents per call cost 0.4–1.3 s per call. If the session
	 * is gone by write time serializeSession() returns null and the write is a
	 * no-op.
	 */
	private persist(sessionId: string): void {
		if (!this.persistEnabled) return;
		if (!this.sessions.has(sessionId)) return;
		this.store.scheduleSession(sessionId, () => this.serializeSession(sessionId));
	}

	private persistNow(sessionId: string): void {
		if (!this.persistEnabled) return;
		const data = this.serializeSession(sessionId);
		if (data) this.store.saveSessionNow(data);
	}

	async flush(): Promise<void> {
		try {
			this.rag.flush();
		} catch {
			// ignore
		}
		for (const sid of this.sessions.keys()) this.persistNow(sid);
		await this.store.flush();
	}

	// -----------------------------------------------------------------------
	// R6 — built-in lossless RAG (see ./rag)
	// -----------------------------------------------------------------------

	/**
	 * RPC `rag.search` / the `recall` tool seam: search this session's archive
	 * for a query. Never throws — a disabled switch or a missing/corrupt index
	 * yields `{ ok: true, enabled, total: 0, hits: [] }`.
	 */
	ragSearch(sessionId: string, query: string, opts: { limit?: number; agent?: string; before?: number } = {}) {
		return ragSearch(sessionId, query, opts);
	}

	/** Write anything the buffered log indexer is holding (also called by flush/shutdown). */
	async ragFlush(): Promise<number> {
		try {
			return this.rag.flush();
		} catch {
			return 0;
		}
	}

	/** The `recall` tool body: scoped to the calling agent's own session. */
	private handleRecall(agent: AgentState, args: any): string {
		const query = String(args?.query ?? "");
		const before = typeof args?.before === "number" && Number.isFinite(args.before) ? args.before : undefined;
		const res = ragSearch(agent.def.sessionId, query, {
			limit: typeof args?.limit === "number" ? args.limit : undefined,
			agent: typeof args?.agent === "string" && args.agent.trim() ? args.agent : undefined,
			before,
		});
		return formatRecallResult(res);
	}

	// -----------------------------------------------------------------------
	// Slots & scheduling
	// -----------------------------------------------------------------------

	getSlots(): SlotsInfo {
		return {
			running: this.running.size,
			max: this.maxAgents,
			queued: this.queue.length,
			totalAgents: this.agents.size,
			sessions: this.sessions.size,
		};
	}

	getMaxAgents(): number {
		return this.maxAgents;
	}

	async setMaxAgents(max: number): Promise<SlotsInfo> {
		const n = Math.floor(Number(max));
		if (!Number.isFinite(n) || n < 0) throw new Error("maxagents must be a non-negative integer");
		this.maxAgents = n;
		this.config.maxAgents = n;
		try {
			saveConfig({ maxAgents: n });
		} catch {
			// Config persistence failure shouldn't block the live change.
		}
		this.emit({ event: "maxagents", data: { max: n } });
		this.emitSlots();
		this.pump();
		return this.getSlots();
	}

	private canStart(agent: AgentState): boolean {
		if (agent.def.layer === 0) return true; // TO is never blocked by the cap
		return this.running.size < this.maxAgents;
	}

	/** Ask an agent to run. Starts now if a slot is available, otherwise queues it. */
	private requestRun(agent: AgentState): void {
		if (this.shuttingDown) return;
		if (agent.running) return;
		if (agent.def.status === "cancelled") return;
		if (agent.def.status === "error") {
			agent.def.error = null;
			agent.def.status = "idle";
		}
		if (this.canStart(agent)) {
			if (this.queue.length) this.queue = this.queue.filter((id) => id !== agent.def.id);
			this.startRun(agent);
		} else if (!this.queue.includes(agent.def.id)) {
			agent.def.status = "queued";
			agent.def.updatedAt = now();
			this.queue.push(agent.def.id);
			this.emitUpdate(agent);
			this.emitSlots();
			this.persist(agent.def.sessionId);
		}
	}

	private pump(): void {
		if (this.shuttingDown) return;
		while (this.queue.length > 0) {
			const idx = this.queue.findIndex((id) => {
				const a = this.agents.get(id);
				if (!a) return true; // drop stale entries
				if (a.running) return true;
				if (a.def.status !== "queued") return true;
				return this.canStart(a);
			});
			if (idx === -1) break;
			// If the first stale entry isn't startable, distinguish stale vs blocked.
			const candidateId = this.queue[idx];
			const candidate = this.agents.get(candidateId);
			if (!candidate || candidate.running || candidate.def.status !== "queued") {
				this.queue.splice(idx, 1);
				continue;
			}
			if (!this.canStart(candidate)) break;
			this.queue.splice(idx, 1);
			this.startRun(candidate);
		}
	}

	private startRun(agent: AgentState): void {
		if (agent.running || this.shuttingDown) return;
		this.running.add(agent.def.id);
		agent.running = true;
		agent.abort = new AbortController();
		agent.cancelReason = null;
		agent.sentToParentThisRun = false;
		this.compacting.delete(agent.def.id);
		agent.def.status = "running";
		agent.def.runs += 1;
		agent.def.updatedAt = now();
		this.emitUpdate(agent);
		this.emitSlots();
		this.persist(agent.def.sessionId);

		agent.currentRun = this.runLoop(agent)
			.catch((err) => {
				// runLoop handles its own errors; this is a last-resort guard.
				if (!this.shuttingDown) {
					agent.def.status = "error";
					agent.def.error = String(err?.message ?? err);
					agent.def.updatedAt = now();
					this.emitUpdate(agent);
				}
			})
			.finally(() => this.finishRun(agent));
	}

	private finishRun(agent: AgentState): void {
		const wasCancelled = agent.def.status === "cancelled";
		this.running.delete(agent.def.id);
		agent.running = false;
		agent.abort = null;
		agent.currentRun = null;
		agent.cancelReason = null;
		if (agent.def.status === "running") agent.def.status = "idle";
		agent.def.updatedAt = now();
		this.emitUpdate(agent);
		this.emitSlots();
		this.persist(agent.def.sessionId);

		if (this.shuttingDown) return;
		if (!wasCancelled && agent.def.status === "idle" && (agent.inbox.length > 0 || agent.pendingUser.length > 0)) {
			this.requestRun(agent);
		}
		this.pump();
	}

	// -----------------------------------------------------------------------
	// Sessions
	// -----------------------------------------------------------------------

	async createSession(opts: { cwd?: string; title?: string } = {}): Promise<SessionSnapshot> {
		ensureDirs();
		let sessionId = randomId("s");
		while (this.sessions.has(sessionId)) sessionId = randomId("s");
		const cwd = resolvePath(expandHomePath(opts.cwd || this.config.defaultCwd || process.cwd()));
		const ts = now();
		const rootId = this.nextAgentId();
		const rootDef: AgentDef = {
			id: rootId,
			sessionId,
			name: "TO",
			layer: 0,
			parentId: null,
			cwd,
			task: "Orchestrate this session: talk with the user, delegate to layer 1 agents, and deliver results.",
			context: null,
			status: "idle",
			createdAt: ts,
			updatedAt: ts,
			completedAt: null,
			result: null,
			error: null,
			runs: 0,
			turns: 0,
		};
		const sessionDef: SessionDef = {
			id: sessionId,
			title: opts.title?.trim() || "New session",
			cwd,
			createdAt: ts,
			updatedAt: ts,
			rootAgentId: rootId,
		};
		const root: AgentState = {
			def: rootDef,
			messages: [],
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
		const session: SessionState = { def: sessionDef, agentIds: new Set([rootId]), wire: [] };
		this.sessions.set(sessionId, session);
		this.agents.set(rootId, root);
		this.persistNow(sessionId);
		this.emitSlots();
		return this.attachSnapshot(sessionId)!;
	}

	listSessions(): SessionSummary[] {
		const out: SessionSummary[] = [];
		for (const session of this.sessions.values()) {
			let running = 0;
			let queued = 0;
			for (const id of session.agentIds) {
				const a = this.agents.get(id);
				if (!a) continue;
				if (a.def.status === "running") running++;
				else if (a.def.status === "queued") queued++;
			}
			out.push({
				session: { ...session.def },
				agentCount: session.agentIds.size,
				running,
				queued,
			});
		}
		out.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
		return out;
	}

	getSession(sessionId: string): SessionDef | null {
		const s = this.sessions.get(sessionId);
		return s ? { ...s.def } : null;
	}

	attachSnapshot(sessionId: string): SessionSnapshot | null {
		const session = this.sessions.get(sessionId);
		if (!session) return null;
		const agents: AgentSnapshot[] = [];
		const logs: Record<string, LogEntry[]> = {};
		// The context limit depends only on the runtime's provider/config, never on
		// the agent - compute it ONCE instead of once per agent (~1,300x).
		const limit = this.contextLimitForAgent();
		for (const id of session.agentIds) {
			const a = this.agents.get(id);
			if (!a) continue;
			agents.push(this.snapshotAgent(a, limit));
			logs[id] = a.log.slice(-500);
		}
		agents.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
		return {
			session: { ...session.def },
			agents,
			logs,
			wire: session.wire.slice(-200),
			maxAgents: this.maxAgents,
			slots: this.getSlots(),
		};
	}

	sessionAgents(sessionId: string): AgentDef[] {
		const session = this.sessions.get(sessionId);
		if (!session) return [];
		const out: AgentDef[] = [];
		for (const id of session.agentIds) {
			const a = this.agents.get(id);
			if (a) out.push(a.def);
		}
		out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
		return out;
	}

	/**
	 * RPC: "/cleanup" — clear the round-table (wire) history for a session.
	 *
	 * Empties `session.wire` (and nothing else: logs, agents and inboxes are
	 * untouched) and returns how many wire messages were removed.
	 *
	 * Events emitted so connected clients refresh:
	 *   - `{ event: "session.update", sessionId, data: { session } }`
	 *   - `{ event: "notice", sessionId, data: { level: "info", text } }`
	 *   - `{ event: "slots", data: SlotsInfo }`
	 *
	 * NOTE: `RuntimeEvent` (src/types.ts) has no variant that carries the wire,
	 * so no existing event can reset a client's `state.wire` / `state.links`.
	 * Clients must clear them locally on the `wire.clear` reply (and/or re-attach).
	 * The clean long-term fix is a new `{ event: "wire.cleared"; sessionId; data: { cleared } }`
	 * variant in types.ts.
	 */
	async clearWire(sessionId: string): Promise<{ ok: boolean; cleared: number }> {
		const session = this.sessions.get(sessionId);
		if (!session) return { ok: false, cleared: 0 };
		const cleared = session.wire.length;
		session.wire = [];
		// talkingPeersForSession() is re-derived from session.wire on every call,
		// so there is no cached talking-peer state to invalidate here.
		session.def.updatedAt = now();
		this.persist(sessionId);
		this.emitSessionUpdate(sessionId);
		this.emit({
			event: "notice",
			sessionId,
			data: { level: "info", text: `Round table cleared (${cleared} message${cleared === 1 ? "" : "s"}).` },
		});
		this.emitSlots();
		return { ok: true, cleared };
	}

	async deleteSession(sessionId: string): Promise<{ ok: boolean; error?: string }> {
		const session = this.sessions.get(sessionId);
		if (!session) return { ok: false, error: "Session not found" };
		for (const id of [...session.agentIds]) {
			const a = this.agents.get(id);
			if (!a) continue;
			a.def.status = "cancelled";
			a.cancelReason = "cancel";
			try {
				a.abort?.abort();
			} catch {
				// ignore
			}
			this.queue = this.queue.filter((qid) => qid !== id);
			this.running.delete(id);
			this.agents.delete(id);
		}
		this.sessions.delete(sessionId);
		this.store.deleteSession(sessionId);
		this.emitSlots();
		this.pump();
		return { ok: true };
	}

	nextAgentId(): string {
		this.agentCounter += 1;
		return `A${String(this.agentCounter).padStart(2, "0")}`;
	}

	private newMessageId(): string {
		this.msgCounter += 1;
		return `M${String(this.msgCounter).padStart(4, "0")}${randomBytes(2).toString("hex")}`;
	}

	// -----------------------------------------------------------------------
	// User input
	// -----------------------------------------------------------------------

	/**
	 * Queue a user prompt for the session's root TO agent.
	 *
	 * `images` is an optional list of local image file paths (png/jpg/jpeg/gif/webp,
	 * each <= 5 MB, at most 4 per prompt). They are validated here and inlined as
	 * base64 data URLs into the multimodal user message when the agent drains its
	 * pending input. With no images, `text` may not be empty — exactly as before.
	 */
	async prompt(
		sessionId: string,
		text: string,
		images?: string[],
		displayText?: string,
	): Promise<{ ok: boolean; error?: string }> {
		if (this.shuttingDown) return { ok: false, error: "Daemon is shutting down" };
		const session = this.sessions.get(sessionId);
		if (!session) return { ok: false, error: "Session not found" };
		const body = typeof text === "string" ? text : "";
		// The transcript/user log may show a compact display form (e.g.
		// `[Pasted text ~12 lines]`) while the model receives the full expanded body.
		const surface =
			typeof displayText === "string" && displayText.trim().length > 0 ? displayText : body;
		const checked = this.validateImages(images, session.def.cwd);
		if (!checked.ok) return { ok: false, error: checked.error };
		const imagePaths = checked.images;
		if (!body.trim() && imagePaths.length === 0) {
			return { ok: false, error: "Message cannot be empty" };
		}
		if (body.length > 64_000) return { ok: false, error: "Message too long (max 64000 chars)" };
		const root = this.agents.get(session.def.rootAgentId);
		if (!root) return { ok: false, error: "Root TO agent missing" };

		const ts = now();
		const isFirstUserMessage = !root.log.some((l) => l.type === "user");
		if (isFirstUserMessage && (session.def.title === "New session" || !session.def.title)) {
			session.def.title = oneLine(surface, 64) || (imagePaths.length ? `Image: ${baseName(imagePaths[0])}` : "Session");
			this.emitSessionUpdate(sessionId);
		}
		session.def.updatedAt = ts;
		this.logAgent(root, {
			type: "user",
			text: surface,
			name: "user",
			...(imagePaths.length ? { images: imagePaths } : {}),
		});
		root.pendingUser.push(imagePaths.length ? { text: body, images: imagePaths } : { text: body });
		root.pendingInput += 1;
		this.requestRun(root);
		this.persist(sessionId);
		return { ok: true };
	}

	/**
	 * Validate the image paths attached to a prompt: at most 4, each an existing
	 * regular file with an accepted extension and <= 5 MB. Returns the resolved
	 * absolute paths so the model step later reads the same file the user meant.
	 */
	private validateImages(
		images: string[] | undefined,
		cwd: string,
	): { ok: true; images: string[] } | { ok: false; error: string } {
		if (images === undefined || images === null) return { ok: true, images: [] };
		if (!Array.isArray(images)) return { ok: false, error: "images must be an array of file paths" };
		if (images.length > MAX_IMAGES_PER_PROMPT) {
			return {
				ok: false,
				error: `Too many images (max ${MAX_IMAGES_PER_PROMPT}): got ${images.length}`,
			};
		}
		const out: string[] = [];
		for (const raw of images) {
			if (typeof raw !== "string" || !raw.trim()) return { ok: false, error: "Image path cannot be empty" };
			const abs = resolvePath(cwd || process.cwd(), expandHomePath(raw.trim()));
			if (!imageMimeFromPath(abs)) {
				return {
					ok: false,
					error: `Unsupported image type (png, jpg, jpeg, gif, webp): ${raw}`,
				};
			}
			let st: ReturnType<typeof statSync>;
			try {
				st = statSync(abs);
			} catch {
				return { ok: false, error: `Image not found: ${raw}` };
			}
			if (!st.isFile()) return { ok: false, error: `Not a regular file: ${raw}` };
			if (st.size > MAX_IMAGE_BYTES) {
				return { ok: false, error: `Image too large (max 5 MB): ${raw}` };
			}
			out.push(abs);
		}
		return { ok: true, images: out };
	}

	// -----------------------------------------------------------------------
	// Agent resolution
	// -----------------------------------------------------------------------

	private resolveAgent(ref: string, sessionId?: string): AgentState | null {
		if (typeof ref !== "string") return null;
		const trimmed = ref.trim();
		if (!trimmed) return null;
		const byId = this.agents.get(trimmed);
		if (byId) return byId;
		const lower = trimmed.toLowerCase();
		if (sessionId) {
			const session = this.sessions.get(sessionId);
			if (session) {
				const matches: AgentState[] = [];
				for (const id of session.agentIds) {
					const a = this.agents.get(id);
					if (a && a.def.name.toLowerCase() === lower) matches.push(a);
				}
				if (matches.length === 1) return matches[0];
				if (matches.length > 1) return null;
			}
		}
		const global: AgentState[] = [];
		for (const a of this.agents.values()) {
			if (a.def.name.toLowerCase() === lower) global.push(a);
		}
		if (global.length === 1) return global[0];
		return null;
	}

	// -----------------------------------------------------------------------
	// Messaging (round table with TO rules)
	// -----------------------------------------------------------------------

	private canMessage(from: AgentState, to: AgentState): string | null {
		if (from.def.id === to.def.id) return "You cannot message yourself.";
		if (to.def.status === "cancelled") return `Agent ${to.def.name} is cancelled and cannot receive messages.`;
		if (to.def.layer === 0) {
			if (from.def.layer !== 1) {
				return (
					`Layer ${from.def.layer} agents cannot message TO directly. ` +
					`Escalate through your layer 1 ancestor instead: use escalate_to_to({ message: "..." }) ` +
					`or send_message to your layer 1 ancestor.`
				);
			}
		}
		if (from.def.layer === 0 && to.def.layer !== 1) {
			return (
				`TO can only message layer 1 agents directly (${to.def.name} is layer ${to.def.layer}). ` +
				`Relay the message through a layer 1 agent instead.`
			);
		}
		return null;
	}

	/**
	 * Deliver a message between agents. Enforces TO contact rules and rate
	 * limits, records a WireMessage for the UI, and wakes/queues the recipient.
	 */
	private sendMessage(
		from: AgentState,
		to: AgentState,
		content: string,
		kind: MessageKind = "message",
	): { ok: boolean; error?: string; message?: WireMessage } {
		const ruleError = this.canMessage(from, to);
		if (ruleError) return { ok: false, error: ruleError };
		const body = String(content ?? "").trim();
		if (!body) return { ok: false, error: "Message cannot be empty." };
		if (body.length > MAX_MESSAGE_CHARS) {
			return { ok: false, error: `Message too long (${body.length} chars; max ${MAX_MESSAGE_CHARS}).` };
		}

		// Per-sender rate limit (protects against runaway agent chatter).
		const t = now();
		from.messageTimes = from.messageTimes.filter((x) => t - x < 60_000);
		if (from.messageTimes.length >= RATE_LIMIT_PER_MIN) {
			return { ok: false, error: `Rate limit: max ${RATE_LIMIT_PER_MIN} messages per minute per agent. Slow down.` };
		}
		from.messageTimes.push(t);
		if (to.inbox.length >= MAX_INBOX_PER_AGENT) {
			return { ok: false, error: `Recipient ${to.def.name} has a full inbox (${MAX_INBOX_PER_AGENT} pending); wait for them to process messages.` };
		}

		const id = this.newMessageId();
		const msg: InboxMessage = {
			id,
			ts: t,
			fromId: from.def.id,
			fromName: from.def.name,
			fromLayer: from.def.layer,
			toId: to.def.id,
			kind,
			content: body,
		};
		to.inbox.push(msg);
		if (to.running) to.pendingInput += 1;
		if (from.def.parentId === to.def.id) from.sentToParentThisRun = true;

		const unionSessions = [...new Set([from.def.sessionId, to.def.sessionId])];
		const wire: WireMessage = {
			id,
			ts: t,
			fromId: from.def.id,
			fromName: from.def.name,
			fromLayer: from.def.layer,
			toId: to.def.id,
			toName: to.def.name,
			toLayer: to.def.layer,
			kind,
			preview: oneLine(body, 140),
			sessionIds: unionSessions,
		};

		this.logAgent(from, {
			type: "message_out",
			from: from.def.name,
			to: to.def.name,
			name: to.def.name,
			text: body,
		});

		for (const sid of unionSessions) {
			const session = this.sessions.get(sid);
			if (!session) continue;
			session.wire.push(wire);
			if (session.wire.length > MAX_WIRE) session.wire.splice(0, session.wire.length - MAX_WIRE);
			session.def.updatedAt = t;
			this.emit({ event: "message", sessionId: sid, data: { message: wire } });
			this.emit({ event: "slots", sessionId: sid, data: this.getSlots() });
			this.persist(sid);
		}

		this.requestRun(to);
		return { ok: true, message: wire };
	}

	// -----------------------------------------------------------------------
	// Agent run loop
	// -----------------------------------------------------------------------

	private async getProvider(): Promise<ProviderConfig> {
		if (this.provider) return this.provider;
		try {
			const resolved = await resolveProviderAsync(this.config);
			// resolveProviderAsync may have persisted a newly detected provider/model.
			this.config = loadConfig();
			this.provider = {
				baseUrl: resolved.baseUrl,
				apiKey: resolved.apiKey,
				model: resolved.model,
				maxTokens: resolved.maxTokens ?? this.config.maxTokens,
				source: resolved.source,
				provider: resolved.name,
				headers: resolved.headers,
			};
		} catch (err) {
			// A custom chat function (tests, embedders) does not need provider credentials.
			if (this.chatFn !== streamChat) {
				this.provider = { baseUrl: "custom://", apiKey: "", model: "custom", source: "custom-chat-fn" };
			} else {
				throw err;
			}
		}
		return this.provider;
	}

	private buildSystemPrompt(agent: AgentState): string {
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) return "You are an agent in INCEPTION.";
		const allAgents = this.sessionAgents(agent.def.sessionId);
		const parent = agent.def.parentId ? this.agents.get(agent.def.parentId) ?? null : null;
		const children = allAgents.filter((a) => a.parentId === agent.def.id);
		let promptText = "";
		try {
			promptText = this.library.readPrompt(promptFileForLayer(agent.def.layer));
		} catch {
			promptText = "";
		}
		let skills: ReturnType<Library["listSkills"]> = [];
		try {
			skills = this.library.listSkills();
		} catch {
			skills = [];
		}
		return composeSystemPrompt({
			agent: agent.def,
			parent: parent ? parent.def : null,
			children,
			allAgents,
			session: session.def,
			slots: this.getSlots(),
			maxAgents: this.maxAgents,
			skills,
			promptText,
		});
	}

	/**
	 * Turn a queued user prompt into model-facing content: a plain string when no
	 * images are attached (byte-identical to before), otherwise an array of
	 * multimodal parts with the files inlined as base64 data URLs.
	 */
	private pendingUserContent(item: PendingUser): string | LlmContentPart[] {
		const paths = Array.isArray(item.images) ? item.images : [];
		if (!paths.length) return item.text;
		const prepared: { path: string; dataUrl: string }[] = [];
		for (const path of paths) {
			const mime = imageMimeFromPath(path);
			if (!mime) continue;
			try {
				const st = statSync(path);
				if (!st.isFile() || st.size > MAX_IMAGE_BYTES) continue;
				const buf = readFileSync(path);
				if (!buf.length || buf.length > MAX_IMAGE_BYTES) continue;
				prepared.push({ path, dataUrl: `data:${mime};base64,${buf.toString("base64")}` });
			} catch {
				// The file vanished or became unreadable between prompt() and now.
				continue;
			}
		}
		if (!prepared.length) return item.text;
		return buildUserContent(item.text, prepared);
	}

	private drainPendingInputs(agent: AgentState): void {
		if (agent.pendingUser.length) {
			const items = agent.pendingUser.splice(0);
			for (const item of items) {
				agent.messages.push({ role: "user", content: this.pendingUserContent(item) });
			}
		}
		if (agent.inbox.length) {
			const items = agent.inbox.splice(0);
			for (const m of items) {
				const senderSuffix = m.fromLayer === 0 ? "" : ` layer ${m.fromLayer}`;
				const text =
					`<message from="${m.fromName}"${senderSuffix} id="${m.fromId}" kind="${m.kind}">\n` +
					`${m.content}\n` +
					`</message>\n` +
					`Reply with send_message({ to: "${m.fromName}", message: "..." }) if a reply is needed. ` +
					`Keep working on your own task unless the message asks for something else.`;
				agent.messages.push({ role: "user", content: text });
				this.logAgent(agent, {
					type: "message_in",
					from: m.fromName,
					to: agent.def.name,
					name: m.fromName,
					text: m.content,
				});
			}
		}
		agent.pendingInput = 0;
	}

	private async runLoop(agent: AgentState): Promise<void> {
		const sessionId = agent.def.sessionId;
		const signal = agent.abort?.signal;
		let lastText = "";
		let step = 0;
		let ended = false;
		let hitStepLimit = false;

		try {
			// NO DEFAULT STEP CAP. `this.maxSteps === 0` (the default) makes the
			// guard permanently true, so the loop runs until the model answers
			// without a tool call (`ended = true`), the run is aborted, or the
			// daemon shuts down. A positive `maxSteps` is an explicit opt-in
			// ceiling. The `continue` paths below still work because the counter
			// is advanced by the `for` head, exactly as before.
			for (step = 0; this.maxSteps === 0 || step < this.maxSteps; step++) {
				if (signal?.aborted || this.shuttingDown) throw abortError();

				this.drainPendingInputs(agent);

				// Auto-compaction: before every model call, compact the history when
				// the estimated prompt is at/over the threshold. A compaction failure
				// must never break the run, so it is caught and logged.
				try {
					await this.maybeAutoCompact(agent);
				} catch (err: any) {
					this.logAgent(agent, {
						type: "info",
						text:
							`Context compaction warning: ${String(err?.message ?? err)} ` +
							`(continuing with the full history).`,
					});
				}

				const systemPrompt = this.buildSystemPrompt(agent);
				const customDefs = this.safeCustomToolDefs();
				const toolDefs: ChatToolDef[] = baseToolDefs(agent.def.layer, customDefs);
				const provider = await this.getProvider();
				const messages: Array<LlmMessage | { role: "system"; content: string }> = [
					{ role: "system", content: systemPrompt },
					...agent.messages,
				];

				const result = await this.chatFn({
					baseUrl: provider.baseUrl,
					apiKey: provider.apiKey,
					model: provider.model,
					messages,
					tools: toolDefs,
					signal,
					maxTokens: provider.maxTokens ?? this.config.maxTokens,
					headers: this.chatHeaders(provider, sessionId),
					onContent: (delta) => {
						if (!delta) return;
						this.emit({
							event: "agent.delta",
							sessionId,
							data: { agentId: agent.def.id, kind: "content", text: delta },
						});
					},
					onReasoning: (delta) => {
						if (!delta) return;
						this.emit({
							event: "agent.delta",
							sessionId,
							data: { agentId: agent.def.id, kind: "reasoning", text: delta },
						});
					},
					onRetry: (attempt, msg) => {
						this.logAgent(agent, { type: "info", text: `LLM retry ${attempt}: ${msg}` });
					},
				});

				agent.def.turns += 1;
				agent.def.updatedAt = now();

				const content = typeof result.content === "string" ? result.content : "";
				const toolCalls: ToolCall[] = Array.isArray(result.toolCalls) ? result.toolCalls : [];
				const assistantMessage: LlmMessage = {
					role: "assistant",
					content: content.length ? content : toolCalls.length ? null : "",
					...(toolCalls.length ? { tool_calls: toolCalls } : {}),
				};
				agent.messages.push(assistantMessage);
				if (content.trim()) {
					lastText = content;
					this.logAgent(agent, { type: "assistant", text: content, name: agent.def.name });
				}
				this.emit({ event: "agent.delta_end", sessionId, data: { agentId: agent.def.id } });

				if (!toolCalls.length) {
					if (agent.pendingInput > 0 || agent.pendingUser.length > 0 || agent.inbox.length > 0) {
						continue; // new input arrived while we were waiting on the model
					}
					ended = true;
					break;
				}

				for (const call of toolCalls) {
					if (signal?.aborted || this.shuttingDown) throw abortError();
					const name = call.function?.name || "";
					const rawArgs = call.function?.arguments ?? "";
					const argSummary = summarizeArgs(rawArgs);
					this.logAgent(agent, {
						type: "tool_call",
						name,
						args: rawArgs,
						text: `${name}(${argSummary})`,
					});

					let output: string;
					let ok = true;
					let parsedArgs: any = {};
					let argError: string | null = null;
					if (rawArgs.trim()) {
						const parsed = parseToolArguments(rawArgs);
						if (!parsed.ok) argError = parsed.error;
						else parsedArgs = parsed.value ?? {};
					}
					if (argError) {
						output = `Error: invalid tool arguments JSON: ${argError}`;
						ok = false;
					} else {
						try {
							const res = await this.executeTool(agent, name, parsedArgs, signal);
							output = res.output;
							ok = res.ok;
						} catch (err: any) {
							if (err?.name === "AbortError" || signal?.aborted) throw abortError();
							output = `Error: ${err?.message ?? String(err)}`;
							ok = false;
						}
					}
					agent.messages.push({ role: "tool", tool_call_id: call.id, name, content: output });
					this.logAgent(agent, {
						type: "tool_result",
						name,
						text: output,
						ok,
					});
				}
				agent.def.updatedAt = now();
				this.persist(sessionId);
			}

			if (!ended) hitStepLimit = true;

			if (signal?.aborted || this.shuttingDown) throw abortError();

			if (hitStepLimit) {
				// Only reachable when the user configured an explicit `maxSteps`.
				this.logAgent(agent, {
					type: "info",
					text: `Reached the configured max steps (${this.maxSteps}) for this run; ending turn.`,
				});
			}

			const finalText = lastText || (hitStepLimit ? "(stopped: step limit reached)" : "");
			agent.def.result = finalText || agent.def.result || "";
			agent.def.status = "idle";
			agent.def.completedAt = now();
			agent.def.error = null;
			agent.def.updatedAt = now();
			agent.initialDone = true;
			this.emitUpdate(agent);
			this.persist(sessionId);

			if (finalText.trim() && !agent.sentToParentThisRun) {
				this.notifyParent(agent, finalText);
			}
		} catch (err: any) {
			const aborted = err?.name === "AbortError" || signal?.aborted || this.shuttingDown;
			if (aborted) {
				const reason = agent.cancelReason;
				if (reason === "cancel" || agent.def.status === "cancelled") {
					agent.def.status = "cancelled";
				} else {
					// Interrupt (user stop / daemon shutdown): stay usable.
					agent.def.status = "idle";
					this.logAgent(agent, { type: "info", text: "Run interrupted." });
				}
				agent.def.updatedAt = now();
				this.emit({ event: "agent.delta_end", sessionId, data: { agentId: agent.def.id } });
				this.emitUpdate(agent);
				this.persist(sessionId);
			} else {
				const message = String(err?.message ?? err);
				agent.def.status = "error";
				agent.def.error = message;
				agent.def.updatedAt = now();
				this.logAgent(agent, { type: "error", text: message });
				this.emit({ event: "agent.delta_end", sessionId, data: { agentId: agent.def.id } });
				this.emitUpdate(agent);
				this.persist(sessionId);
				if (!agent.sentToParentThisRun) {
					this.notifyParentFailure(agent, message);
				}
			}
		}
	}

	private safeCustomToolDefs(): ChatToolDef[] {
		try {
			return this.library.toolDefs();
		} catch {
			return [];
		}
	}

	private notifyParent(agent: AgentState, finalText: string): void {
		if (!agent.def.parentId) return;
		const parent = this.agents.get(agent.def.parentId);
		if (!parent) return;
		const summary = truncateOutput(finalText, 6000);
		const label = agent.initialDone ? "result" : "update";
		const body = `[${label} from ${agent.def.name} (layer ${agent.def.layer})]\n${summary}`;
		const res = this.sendMessage(agent, parent, body, "result");
		if (!res.ok) {
			// Parent could not be messaged (e.g. cancelled): stay silent.
			return;
		}
	}

	private notifyParentFailure(agent: AgentState, message: string): void {
		if (!agent.def.parentId) return;
		const parent = this.agents.get(agent.def.parentId);
		if (!parent) return;
		const body = `[failure from ${agent.def.name} (layer ${agent.def.layer})]\n${message}`;
		this.sendMessage(agent, parent, body, "result");
	}

	// -----------------------------------------------------------------------
	// Tool execution
	// -----------------------------------------------------------------------

	private async executeTool(
		agent: AgentState,
		name: string,
		args: any,
		signal?: AbortSignal,
	): Promise<{ output: string; ok: boolean }> {
		const safeArgs = args && typeof args === "object" ? args : {};
		const layer = agent.def.layer;

		switch (name) {
			case "read": {
				const text = await execRead(safeArgs, agent.def.cwd);
				return { output: text, ok: true };
			}
			case "write": {
				const text = await execWrite(safeArgs, agent.def.cwd);
				return { output: text, ok: true };
			}
			case "shell": {
				const res = await execShell(safeArgs, agent.def.cwd, signal);
				return { output: res.output, ok: res.exitCode === 0 && !res.timedOut && !res.aborted };
			}
			case "web_search": {
				const text = await execWebSearch(safeArgs, signal);
				return { output: text, ok: true };
			}
			case "recall": {
				return { output: this.handleRecall(agent, safeArgs), ok: true };
			}
			case "spawn_agent": {
				const text = this.handleSpawn(agent, safeArgs);
				return { output: text, ok: true };
			}
			case "list_agents": {
				const text = this.handleListAgents(agent, safeArgs);
				return { output: text, ok: true };
			}
			case "send_message": {
				const text = this.handleSendMessage(agent, safeArgs);
				return { output: text, ok: true };
			}
			case "escalate_to_to": {
				const text = this.handleEscalate(agent, safeArgs);
				return { output: text, ok: true };
			}
			case "wait_for_agents": {
				const text = await this.handleWaitForAgents(agent, safeArgs, signal);
				return { output: text, ok: true };
			}
			case "cancel_agent": {
				const text = this.handleCancelAgentTool(agent, safeArgs);
				return { output: text, ok: true };
			}
			case "create_skill": {
				if (layer !== 0 && layer !== 1) {
					throw new Error("Only TO and layer 1 agents may create skills.");
				}
				const skill = this.library.createSkill(
					{
						name: String(safeArgs.name ?? ""),
						description: String(safeArgs.description ?? ""),
						instructions: String(safeArgs.instructions ?? ""),
					},
					agent.def.name,
				);
				this.logAgent(agent, { type: "info", text: `Created skill "${skill.name}" at ${skill.file}` });
				return {
					output: `Created skill "${skill.name}" (${skill.slug}). All agents now see it in their skills list; its instructions are at ${skill.file}.`,
					ok: true,
				};
			}
			case "create_tool": {
				if (layer !== 0 && layer !== 1) {
					throw new Error("Only TO and layer 1 agents may create tools.");
				}
				const toolName = String(safeArgs.name ?? "").trim();
				if (RESERVED_TOOLS.has(toolName)) {
					throw new Error(`Tool name "${toolName}" is reserved; choose a different name.`);
				}
				const rawInterpreter = String(safeArgs.interpreter ?? "bash").toLowerCase();
				const interpreter: "python" | "node" | "bash" | "powershell" =
					rawInterpreter === "python" || rawInterpreter === "node" || rawInterpreter === "bash"
						? rawInterpreter
						: rawInterpreter === "powershell" || rawInterpreter === "pwsh"
							? "powershell"
							: "bash";
				const created = this.library.createTool(
					{
						name: toolName,
						description: String(safeArgs.description ?? ""),
						parameters: safeArgs.parameters,
						script: String(safeArgs.script ?? ""),
						interpreter,
					},
					agent.def.name,
				);
				this.logAgent(agent, { type: "info", text: `Created tool "${created.meta.name}"` });
				return {
					output:
						`Created custom tool "${created.meta.name}" (${created.meta.interpreter}) at ${created.meta.scriptPath}. ` +
						`It is available to all agents from their next step (including your next step).`,
					ok: true,
				};
			}
			case "read_agent_md": {
				if (layer !== 0) throw new Error("Only TO may read the underlying agent prompt MD files.");
				const file = this.validatePromptFile(safeArgs.file);
				const content = this.library.readPrompt(file);
				return { output: `--- ${file} ---\n${content}`, ok: true };
			}
			case "update_agent_md": {
				if (layer !== 0) throw new Error("Only TO may update the underlying agent prompt MD files.");
				const file = this.validatePromptFile(safeArgs.file);
				if (typeof safeArgs.content !== "string" || !safeArgs.content.trim()) {
					throw new Error("update_agent_md: 'content' must be a non-empty string.");
				}
				this.library.writePrompt(file, safeArgs.content);
				this.logAgent(agent, { type: "info", text: `Updated agent prompt file ${file}` });
				return {
					output: `Updated ${getPaths().promptsDir}/${file}. The change applies on every agent's next turn.`,
					ok: true,
				};
			}
			default: {
				const custom = this.library.getTool(name);
				if (custom) {
					const res = await execCustomTool(
						custom,
						safeArgs,
						{
							cwd: agent.def.cwd,
							agentId: agent.def.id,
							agentName: agent.def.name,
							layer,
							sessionId: agent.def.sessionId,
						},
						signal,
					);
					return { output: res.output, ok: res.exitCode === 0 };
				}
				throw new Error(`Unknown tool: ${name}`);
			}
		}
	}

	private validatePromptFile(input: any): "to.md" | "layer1.md" | "layer.md" {
		const file = String(input ?? "").trim();
		if (file !== "to.md" && file !== "layer1.md" && file !== "layer.md") {
			throw new Error(`Invalid prompt file "${file}". Must be one of: to.md, layer1.md, layer.md.`);
		}
		return file;
	}

	private handleSpawn(agent: AgentState, args: any): string {
		let name = String(args.name ?? "").trim().replace(/\s+/g, " ");
		if (!name) throw new Error("spawn_agent: 'name' is required. Pick a short unique name for the new agent.");
		if (name.length > 48) throw new Error("spawn_agent: 'name' must be at most 48 characters.");
		if (/[\x00-\x1f\x7f]/.test(name)) throw new Error("spawn_agent: 'name' must not contain control characters.");
		if (RESERVED_NAMES.has(name.toLowerCase())) {
			throw new Error(`spawn_agent: "${name}" is reserved. Choose a different name.`);
		}
		const task = String(args.task ?? "").trim();
		if (!task) throw new Error("spawn_agent: 'task' is required and must be self-contained.");
		if (task.length > MAX_TASK_CHARS) throw new Error(`spawn_agent: task too long (max ${MAX_TASK_CHARS} chars).`);
		let context: string | null = null;
		if (args.context !== undefined && args.context !== null) {
			context = String(args.context);
			if (context.length > MAX_CONTEXT_CHARS) {
				context = context.slice(0, MAX_CONTEXT_CHARS) + "\n…[context truncated]";
			}
		}
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) throw new Error("Session not found");
		if (this.queue.length >= MAX_QUEUE) {
			throw new Error(`Spawn queue is full (${MAX_QUEUE} waiting). Wait for running agents to finish first.`);
		}
		const lower = name.toLowerCase();
		for (const id of session.agentIds) {
			const other = this.agents.get(id);
			if (other && other.def.name.toLowerCase() === lower) {
				throw new Error(`An agent named "${name}" already exists in this session. Choose a unique name.`);
			}
		}

		const ts = now();
		const childId = this.nextAgentId();
		const layer = agent.def.layer + 1;
		const childDef: AgentDef = {
			id: childId,
			sessionId: agent.def.sessionId,
			name,
			layer,
			parentId: agent.def.id,
			cwd: agent.def.cwd,
			task,
			context,
			status: "idle",
			createdAt: ts,
			updatedAt: ts,
			completedAt: null,
			result: null,
			error: null,
			runs: 0,
			turns: 0,
		};
		const taskMessage =
			`You are ${name}, a layer ${layer} agent. Your parent is ${agent.def.name} (layer ${agent.def.layer}).\n\n` +
			`TASK:\n${task}` +
			(context ? `\n\nCONTEXT FROM ${agent.def.name.toUpperCase()}:\n${context}` : "");
		const child: AgentState = {
			def: childDef,
			messages: [{ role: "user", content: taskMessage }],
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
		session.agentIds.add(childId);
		this.agents.set(childId, child);
		session.def.updatedAt = ts;

		// Start/queue first so the client never observes a spurious `idle` flash before
		// the first `running`/`queued` update for a newly spawned agent.
		if (this.canStart(child)) {
			this.startRun(child); // emits the running update
			this.logAgent(child, { type: "user", text: taskMessage, name: "parent" });
			this.persist(session.def.id);
		} else {
			child.def.status = "queued";
			this.queue.push(childId);
			this.emitUpdate(child);
			this.logAgent(child, { type: "user", text: taskMessage, name: "parent" });
			this.emitSlots();
			this.persist(session.def.id);
		}
		const slots = this.getSlots();
		const free = Math.max(0, this.maxAgents - slots.running);
		const statusLine =
			child.def.status === "queued"
				? `Status: queued at position ${this.queue.indexOf(childId) + 1} (all ${this.maxAgents} slots busy). It will start automatically when a slot frees.`
				: `Status: ${child.def.status}. It runs autonomously; its final result will be sent to your inbox automatically.`;
		return (
			`Spawned layer ${layer} agent "${name}" (id ${childId}).\n` +
			`${statusLine}\n` +
			`Global slots: ${slots.running}/${slots.max} running, ${slots.queued} queued, ${free} free.\n` +
			(free > 0
				? `Free slots are available — spawn more lower-layer agents now if work can be parallelized.`
				: `No free slots right now — continue useful work yourself or end your turn and wait for notifications.`)
		);
	}

	private handleListAgents(agent: AgentState, args: any): string {
		const scope = args?.scope === "all" ? "all" : "session";
		const showTasks = args?.show_tasks !== false;
		const slots = this.getSlots();
		const legend = "Layers: [L0]=TO, [L1]=reports directly to TO. Status: ◉ running, ○ idle, ◌ queued, ✕ error, ⊘ cancelled.";
		const slotLine = `Global slots: ${slots.running}/${slots.max} running, ${slots.queued} queued, ${Math.max(0, slots.max - slots.running)} free; ${slots.totalAgents} agents across ${slots.sessions} sessions.`;
		if (scope === "all") {
			const parts: string[] = [slotLine, legend];
			for (const session of this.sessions.values()) {
				const agents = this.sessionAgents(session.def.id);
				parts.push(
					`\nSession ${session.def.id} ("${session.def.title}") — ${agents.length} agents:\n` +
						treeText(agents, session.def.rootAgentId, { showId: true, showTask: showTasks, maxTask: 60 }),
				);
			}
			return parts.join("\n");
		}
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) throw new Error("Session not found");
		const agents = this.sessionAgents(session.def.id);
		const tree = treeText(agents, session.def.rootAgentId, {
			showId: true,
			showTask: showTasks,
			maxTask: 60,
			talkingPeers: this.talkingPeersForSession(session.def.id),
		});
		return `${tree}\n\n${slotLine}\n${legend}`;
	}

	private handleSendMessage(agent: AgentState, args: any): string {
		const ref = String(args.to ?? "").trim();
		if (!ref) throw new Error("send_message: 'to' is required (agent name or id).");
		const content = String(args.message ?? "").trim();
		if (!content) throw new Error("send_message: 'message' is required.");
		const target = this.resolveAgent(ref, agent.def.sessionId);
		if (!target) {
			throw new Error(
				`send_message: agent "${ref}" not found. Use list_agents to see valid names and ids.`,
			);
		}
		const res = this.sendMessage(agent, target, content, "message");
		if (!res.ok) throw new Error(res.error ?? "send_message failed");
		const status = target.def.status;
		let delivery: string;
		if (status === "running") delivery = "It is running and will see your message at its next step.";
		else if (status === "queued") delivery = "It is queued for a slot and will see your message when it starts.";
		else delivery = "It was woken up to handle your message.";
		return `Message sent to ${target.def.name} [L${target.def.layer}] (id ${target.def.id}, ${status}). ${delivery} Replies arrive in your inbox; do not block waiting unless you need to (use wait_for_agents).`;
	}

	private handleEscalate(agent: AgentState, args: any): string {
		const content = String(args.message ?? "").trim();
		if (!content) throw new Error("escalate_to_to: 'message' is required.");
		if (agent.def.layer === 0) throw new Error("TO is already at the top; no escalation needed.");
		if (agent.def.layer === 1) {
			const root = this.agents.get(agent.def.parentId ?? "");
			if (!root) throw new Error("Could not find TO for this session.");
			const res = this.sendMessage(agent, root, content, "escalation");
			if (!res.ok) throw new Error(res.error ?? "Escalation failed");
			return `Escalated directly to TO (${root.def.name}); you are layer 1. Replies from TO arrive in your inbox.`;
		}
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) throw new Error("Session not found");
		const l1 = findLayer1Ancestor(this.sessionAgents(session.def.id), agent.def.id);
		if (!l1) throw new Error("No layer 1 ancestor found to escalate through.");
		const target = this.agents.get(l1.id);
		if (!target) throw new Error("Layer 1 ancestor is unavailable.");
		const res = this.sendMessage(agent, target, content, "escalation");
		if (!res.ok) throw new Error(res.error ?? "Escalation failed");
		return (
			`Escalated to your layer 1 ancestor ${target.def.name} (id ${target.def.id}, ${target.def.status}). ` +
			`They are responsible for relaying this to TO. You cannot message TO directly as a layer ${agent.def.layer} agent.`
		);
	}

	private async handleWaitForAgents(agent: AgentState, args: any, signal?: AbortSignal): Promise<string> {
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) throw new Error("Session not found");
		const sessionAgentDefs = this.sessionAgents(session.def.id);
		let targets: AgentState[] = [];
		const rawTargets = Array.isArray(args?.targets) ? args.targets : [];
		if (rawTargets.length) {
			for (const ref of rawTargets) {
				const found = this.resolveAgent(String(ref ?? ""), session.def.id);
				if (!found) throw new Error(`wait_for_agents: agent "${ref}" not found. Use list_agents for names/ids.`);
				if (!targets.includes(found)) targets.push(found);
			}
		} else {
			targets = sessionAgentDefs
				.filter((a) => a.parentId === agent.def.id)
				.map((a) => this.agents.get(a.id))
				.filter((a): a is AgentState => Boolean(a));
			if (!targets.length) {
				targets = getDescendants(sessionAgentDefs, agent.def.id)
					.map((a) => this.agents.get(a.id))
					.filter((a): a is AgentState => Boolean(a));
			}
			if (!targets.length) {
				return "You have no child agents to wait for. Use spawn_agent to create lower-layer agents when work can be delegated.";
			}
		}
		const timeoutMs = Math.min(300_000, Math.max(100, Math.floor(args?.timeout_ms ?? 120_000)));
		const started = now();
		let reason: "done" | "message" | "timeout" | "aborted" = "timeout";
		let yieldedForDeadlock: string | null = null;

		while (true) {
			if (signal?.aborted || this.shuttingDown) {
				reason = "aborted";
				break;
			}
			const pending = targets.some((t) => t.def.status === "running" || t.def.status === "queued");
			if (!pending) {
				reason = "done";
				break;
			}
			// Deadlock guard: if targets are queued for a slot while the cap is full, the
			// caller holding a slot (and waiting) would prevent them from ever starting.
			const queuedTargets = targets.filter((t) => t.def.status === "queued");
			if (queuedTargets.length > 0 && (this.maxAgents === 0 || this.running.size >= this.maxAgents)) {
				yieldedForDeadlock = queuedTargets.map((t) => t.def.name).join(", ");
				reason = "done";
				break;
			}
			if (agent.inbox.length > 0) {
				reason = "message";
				break;
			}
			if (now() - started >= timeoutMs) {
				reason = "timeout";
				break;
			}
			await Bun.sleep(120);
		}
		if (reason === "aborted") throw abortError();

		const elapsed = now() - started;
		const lines: string[] = [];
		if (yieldedForDeadlock) {
			if (this.maxAgents === 0) {
				return (
					`Wait aborted: ${yieldedForDeadlock} is queued, but the global max agents is 0 so queued agents cannot start. ` +
					`Do the work yourself and tell the user to raise the cap with /maxagents, or finish your turn.`
				);
			}
			return (
				`Wait aborted to avoid deadlock: ${yieldedForDeadlock} is queued for a slot while ${this.running.size}/${this.maxAgents} slots are busy ` +
				`(including yours while you block in this tool). END YOUR TURN NOW without calling wait_for_agents again — your turn ending frees a slot so queued agents can start, ` +
				`and their results will be delivered to your inbox automatically, waking you.`
			);
		}
		const reasonText =
			reason === "done"
				? `all targets settled after ${elapsed}ms`
				: reason === "message"
					? `stopped after ${elapsed}ms because new message(s) arrived in your inbox (they will be delivered after this tool call)`
					: `timed out after ${elapsed}ms; some agents are still working`;
		lines.push(`Wait finished: ${reasonText}.`);
		for (const t of targets) {
			let line = `- [L${t.def.layer}] ${t.def.name} (${t.def.id}) — ${t.def.status}`;
			if (t.def.status === "error" && t.def.error) line += `\n    error: ${oneLine(t.def.error, 300)}`;
			if (t.def.result && (t.def.status === "idle" || t.def.status === "error")) {
				line += `\n    result: ${truncateOutput(t.def.result, 1800).replace(/\n/g, "\n    ")}`;
			}
			lines.push(line);
		}
		const slots = this.getSlots();
		lines.push(`Global slots: ${slots.running}/${slots.max} running, ${slots.queued} queued.`);
		return lines.join("\n");
	}

	private handleCancelAgentTool(agent: AgentState, args: any): string {
		const ref = String(args.target ?? "").trim();
		if (!ref) throw new Error("cancel_agent: 'target' is required.");
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) throw new Error("Session not found");
		const target = this.resolveAgent(ref, session.def.id);
		if (!target) throw new Error(`cancel_agent: agent "${ref}" not found.`);
		if (target.def.sessionId !== session.def.id) {
			throw new Error("cancel_agent: you can only cancel agents in your own session subtree.");
		}
		if (target.def.id === agent.def.id) {
			throw new Error("cancel_agent: you cannot cancel yourself; finish your turn instead.");
		}
		if (!isDescendant(this.sessionAgents(session.def.id), target.def.id, agent.def.id)) {
			throw new Error("cancel_agent: you can only cancel your own descendant agents.");
		}
		const subtree = args?.subtree === true;
		// `dismiss` (aliases: `retire`, `done`) marks the agent as removed from the
		// agent map instead of a plain cancel: same lifecycle, different wording
		// and cancelReason = "dismissed" so the map can hide it permanently.
		if (isDismissFlag(args?.dismiss) || isDismissFlag(args?.retire) || isDismissFlag(args?.done)) {
			return this.dismissSubtreeTool(target, subtree, agent.def.name);
		}
		const cancelled = this.cancelSubtree(target, subtree, agent.def.name);
		return `Cancelled ${cancelled.length} agent(s): ${cancelled.join(", ")}.`;
	}

	/**
	 * Tool handler for the dismiss path of `cancel_agent`
	 * (`{ target, dismiss: true }` / `retire` / `done`). Mirrors cancelSubtree
	 * but tags the agents with cancelReason = "dismissed" so that the agent map
	 * (render.ts / mapview.ts) can permanently hide finished agents.
	 */
	private handleDismissAgentTool(agent: AgentState, args: any): string {
		const ref = String(args.target ?? "").trim();
		if (!ref) throw new Error("cancel_agent: 'target' is required.");
		const session = this.sessions.get(agent.def.sessionId);
		if (!session) throw new Error("Session not found");
		const target = this.resolveAgent(ref, session.def.id);
		if (!target) throw new Error(`cancel_agent: agent "${ref}" not found.`);
		if (target.def.sessionId !== session.def.id) {
			throw new Error("cancel_agent: you can only cancel agents in your own session subtree.");
		}
		if (target.def.id === agent.def.id) {
			throw new Error("cancel_agent: you cannot cancel yourself; finish your turn instead.");
		}
		if (!isDescendant(this.sessionAgents(session.def.id), target.def.id, agent.def.id)) {
			throw new Error("cancel_agent: you can only cancel your own descendant agents.");
		}
		const subtree = args?.subtree === true;
		return this.dismissSubtreeTool(target, subtree, agent.def.name);
	}

	private dismissSubtreeTool(target: AgentState, subtree: boolean, byName: string): string {
		const dismissed = this.cancelSubtree(target, subtree, byName, "dismissed");
		return `Dismissed ${dismissed.length} agent(s): ${dismissed.join(", ")}.`;
	}

	private cancelSubtree(
		target: AgentState,
		subtree: boolean,
		byName: string,
		mode: "cancel" | "dismissed" = "cancel",
	): string[] {
		const list: AgentState[] = [target];
		if (subtree && this.sessions.has(target.def.sessionId)) {
			const defs = this.sessionAgents(target.def.sessionId);
			for (const d of getDescendants(defs, target.def.id)) {
				const a = this.agents.get(d.id);
				if (a) list.push(a);
			}
		}
		const cancelled: string[] = [];
		for (const a of list) {
			if (a.def.status === "cancelled") continue;
			a.def.status = "cancelled";
			a.def.updatedAt = now();
			a.cancelReason = mode;
			this.queue = this.queue.filter((id) => id !== a.def.id);
			a.inbox = [];
			a.pendingUser = [];
			this.logAgent(a, {
				type: "info",
				text: mode === "dismissed" ? `Dismissed by ${byName}.` : `Cancelled by ${byName}.`,
			});
			this.emitUpdate(a);
			try {
				a.abort?.abort();
			} catch {
				// ignore
			}
			cancelled.push(a.def.name);
			this.persist(a.def.sessionId);
		}
		this.emitSlots();
		this.pump();
		return cancelled;
	}

	/** RPC: cancel/interrupt an agent by name or id within a session. */
	async cancelAgent(
		sessionId: string,
		targetRef: string,
		subtree = false,
	): Promise<{ ok: boolean; cancelled?: string[]; error?: string }> {
		const session = this.sessions.get(sessionId);
		if (!session) return { ok: false, error: "Session not found" };
		const ref = String(targetRef ?? "").trim();
		if (!ref) return { ok: false, error: "Target is required" };
		let target = this.resolveAgent(ref, sessionId);
		if (!target && ref.toLowerCase() === "me") target = this.agents.get(session.def.rootAgentId) ?? null;
		if (!target) return { ok: false, error: `Agent "${ref}" not found in this session` };
		if (target.def.sessionId !== sessionId) return { ok: false, error: "Agent is not in this session" };

		if (target.def.id === session.def.rootAgentId) {
			// Interrupt the current TO run without killing TO permanently.
			if (!target.running) return { ok: true, cancelled: [] };
			target.cancelReason = "interrupt";
			try {
				target.abort?.abort();
			} catch {
				// ignore
			}
			return { ok: true, cancelled: [target.def.name] };
		}
		const cancelled = this.cancelSubtree(target, subtree, "user");
		return { ok: true, cancelled };
	}

	// -----------------------------------------------------------------------
	// UI helper: talking peers derived from recent wire traffic
	// -----------------------------------------------------------------------

	private talkingPeersForSession(sessionId: string): Record<string, string[]> {
		const session = this.sessions.get(sessionId);
		if (!session) return {};
		const cutoff = now() - 12_000;
		const out: Record<string, Set<string>> = {};
		for (const w of session.wire) {
			if (w.ts < cutoff) continue;
			const from = this.agents.get(w.fromId);
			const to = this.agents.get(w.toId);
			if (!from || !to) continue;
			(out[from.def.id] ??= new Set()).add(`${to.def.name}`);
			(out[to.def.id] ??= new Set()).add(`${from.def.name}`);
		}
		const result: Record<string, string[]> = {};
		for (const [id, set] of Object.entries(out)) result[id] = [...set];
		return result;
	}

	// -----------------------------------------------------------------------
	// Shutdown
	// -----------------------------------------------------------------------

	async shutdown(): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		const runningAgents: AgentState[] = [];
		for (const agent of this.agents.values()) {
			if (agent.running) {
				agent.cancelReason = "shutdown";
				try {
					agent.abort?.abort();
				} catch {
					// ignore
				}
				runningAgents.push(agent);
			}
		}
		this.queue = [];
		const waits = runningAgents
			.map((a) => a.currentRun)
			.filter((p): p is Promise<void> => Boolean(p));
		if (waits.length) {
			await Promise.race([
				Promise.allSettled(waits),
				Bun.sleep(3000),
			]);
		}
		for (const agent of this.agents.values()) {
			if (agent.def.status === "running" || agent.def.status === "queued") {
				agent.def.status = "idle";
				agent.def.updatedAt = now();
			}
			agent.running = false;
			agent.abort = null;
		}
		this.running.clear();
		try {
			this.rag.flush();
			this.rag.dispose();
		} catch {
			// ignore
		}
		for (const sid of this.sessions.keys()) this.persistNow(sid);
		await this.store.flush();
	}

	// -----------------------------------------------------------------------
	// Providers & models (managed while the daemon is running)
	// -----------------------------------------------------------------------

	private sanitizeProviderName(raw: any): string {
		const name = String(raw ?? "").trim();
		if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/.test(name)) {
			throw new Error(
				"Provider name must start with a letter or digit and contain only letters, digits, '.', '_' or '-' (max 48 chars).",
			);
		}
		return name;
	}

	private normalizeHeadersInput(input: any): Record<string, string> | undefined {
		if (!input) return undefined;
		const out: Record<string, string> = {};
		if (Array.isArray(input)) {
			for (const item of input) {
				const s = String(item ?? "");
				const idx = s.indexOf(":");
				if (idx <= 0) throw new Error(`Invalid header ${JSON.stringify(s)}. Use "Name: Value".`);
				const k = s.slice(0, idx).trim();
				const v = s.slice(idx + 1).trim();
				if (k) out[k] = v;
			}
		} else if (typeof input === "object") {
			for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
				if (k.trim() && typeof v === "string") out[k.trim()] = v;
			}
		}
		return Object.keys(out).length ? out : undefined;
	}

	private detectKeyFromParams(params: any): { key?: string; keyEnv?: string } {
		const key =
			params.key !== undefined ? String(params.key) : params.apiKey !== undefined ? String(params.apiKey) : undefined;
		const keyEnv =
			params.keyEnv !== undefined
				? String(params.keyEnv)
				: params.apiKeyEnv !== undefined
					? String(params.apiKeyEnv)
					: undefined;
		return { key, keyEnv };
	}

	listProvidersInfo(): { active: ActiveProviderInfo | null; providers: ReturnType<typeof listProviders>["providers"] } {
		this.config = loadConfig();
		return listProviders(this.config);
	}

	getModelInfo(): ActiveProviderInfo & { configured: boolean } {
		this.config = loadConfig();
		try {
			const d = resolveProviderDetailed(this.config, { requireModel: false });
			return {
				provider: d.name,
				model: d.model,
				baseUrl: d.baseUrl,
				source: d.source,
				keySource: d.keySource,
				configured: true,
			};
		} catch {
			return {
				provider: this.config.provider ?? "",
				model: this.config.model ?? "",
				baseUrl: this.config.baseUrl ?? "",
				source: "unconfigured",
				keySource: "none",
				configured: false,
			};
		}
	}

	async detectProviderModels(params: any = {}): Promise<any> {
		const rawUrl = String(params.url ?? params.baseUrl ?? "").trim();
		if (!rawUrl) throw new Error("URL is required. Usage: inception providers detect --url <api-route>");
		const { key, keyEnv } = this.detectKeyFromParams(params);
		const apiKey = key ?? (keyEnv ? process.env[keyEnv] : undefined) ?? process.env.INCEPTION_API_KEY;
		const headers = this.normalizeHeadersInput(params.headers);
		const res = await detectModels({ baseUrl: normalizeBaseUrl(rawUrl), apiKey, headers });
		return {
			baseUrl: res.baseUrl,
			models: res.models,
			recommended: pickAutoModel(res.models) ?? null,
			tried: res.tried,
		};
	}

	async addProvider(params: any = {}): Promise<any> {
		const name = this.sanitizeProviderName(params.name);
		const rawUrl = String(params.url ?? params.baseUrl ?? "").trim();
		if (!rawUrl) {
			throw new Error(
				"Provider URL is required. Usage: inception providers add <name> --url <api-route> [--key KEY] [--key-env VAR] [--model MODEL_ID]",
			);
		}
		const baseUrl = normalizeBaseUrl(rawUrl);
		const { key, keyEnv } = this.detectKeyFromParams(params);
		const headers = this.normalizeHeadersInput(params.headers);
		const explicitModel =
			params.model !== undefined && params.model !== null && String(params.model).trim()
				? String(params.model).trim()
				: undefined;
		const doDetect = params.detect !== false && params.noDetect !== true;
		const envSlug = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
		const envKey =
			key ??
			(keyEnv ? process.env[keyEnv] : undefined) ??
			process.env[`INCEPTION_${envSlug}_API_KEY`] ??
			process.env[`${envSlug}_API_KEY`] ??
			process.env.INCEPTION_API_KEY;
		let detected: string[] = [];
		let warning: string | undefined;
		let detectedBase = baseUrl;
		if (doDetect) {
			try {
				const res = await detectModels({ baseUrl, apiKey: envKey, headers });
				detected = res.models;
				detectedBase = res.baseUrl;
			} catch (err: any) {
				warning = `Model detection failed: ${err?.message ?? err}`;
				if (!explicitModel) {
					throw new Error(
						`Could not detect models from ${rawUrl}: ${err?.message ?? err}. Check the URL/key, or pass --model <model-id> to add this provider by model id directly.`,
					);
				}
			}
		}
		const cfg = loadConfig();
		const existing = cfg.providers?.[name];
		const models = [
			...new Set([
				...(explicitModel ? [explicitModel] : []),
				...(existing?.models ?? []),
				...detected,
			]),
		];
		const entry: CustomProviderConfig = {
			...(existing ?? {}),
			baseUrl: detectedBase,
			...(key !== undefined ? { apiKey: key } : {}),
			...(keyEnv !== undefined ? { apiKeyEnv: keyEnv } : {}),
			...(headers ? { headers: { ...(existing?.headers ?? {}), ...headers } } : {}),
			models,
			createdAt: existing?.createdAt ?? Date.now(),
		};
		if (explicitModel) entry.model = explicitModel;
		else if (!entry.model && models.length) entry.model = pickAutoModel(models) ?? models[0];
		const useIt = params.use !== false;
		const chosenModel = explicitModel || entry.model || pickAutoModel(models) || models[0] || "";
		const patch: Partial<InceptionConfig> = { providers: { ...(cfg.providers ?? {}), [name]: entry } };
		if (useIt) {
			patch.provider = name;
			patch.model = chosenModel || undefined;
		}
		const next = saveConfig(patch);
		this.config = next;
		this.provider = null;
		if (detected.length) setCachedModels(name, detectedBase, detected);
		return {
			provider: name,
			baseUrl: detectedBase,
			detected: detected.length,
			models,
			model: useIt ? chosenModel : (next.model ?? ""),
			active: useIt,
			warning,
		};
	}

	async useProvider(params: any = {}): Promise<any> {
		const name = this.sanitizeProviderName(params.name);
		const cfg = loadConfig();
		const preset = getPreset(name);
		const existing = cfg.providers?.[name];
		const urlParam = params.url ?? params.baseUrl;
		if (!preset && !existing && !urlParam) {
			throw new Error(
				`Unknown provider "${name}". Add it first with 'inception providers add ${name} --url <api-route>', or use a built-in provider from 'inception providers list'.`,
			);
		}
		const { key, keyEnv } = this.detectKeyFromParams(params);
		const headers = this.normalizeHeadersInput(params.headers);
		let entry: CustomProviderConfig | undefined = existing ? { ...existing } : undefined;
		const ensureEntry = (baseUrl: string): CustomProviderConfig => {
			if (!entry) entry = { baseUrl, createdAt: Date.now() };
			return entry;
		};
		if (urlParam) {
			const b = normalizeBaseUrl(String(urlParam));
			ensureEntry(b).baseUrl = b;
		}
		if (key !== undefined) ensureEntry(entry?.baseUrl ?? preset?.baseUrl ?? "").apiKey = key;
		if (keyEnv !== undefined) ensureEntry(entry?.baseUrl ?? preset?.baseUrl ?? "").apiKeyEnv = keyEnv;
		if (headers) {
			const e = ensureEntry(entry?.baseUrl ?? preset?.baseUrl ?? "");
			e.headers = { ...(e.headers ?? {}), ...headers };
		}
		const requestedModel =
			params.model !== undefined && params.model !== null && String(params.model).trim()
				? String(params.model).trim()
				: undefined;
		const auto = requestedModel === "auto";
		const effBase = entry?.baseUrl ?? preset?.baseUrl ?? "";
		if (!effBase) throw new Error(`Provider "${name}" has no base URL. Pass --url <api-route>.`);
		const envKeyFromPreset = preset?.envKeys.map((k) => process.env[k]).find((v) => v && v.trim());
		const effKey =
			entry?.apiKey ??
			(entry?.apiKeyEnv ? process.env[entry.apiKeyEnv] : undefined) ??
			envKeyFromPreset ??
			process.env.INCEPTION_API_KEY ??
			(preset?.apiKeyOptional ? "" : undefined);

		let chosen: string | undefined;
		if (!auto && requestedModel) chosen = requestedModel;
		if (!chosen && !auto) {
			if (cfg.provider === name && cfg.model) chosen = cfg.model;
			else if (entry?.model) chosen = entry.model;
			else if (preset?.defaultModel) chosen = preset.defaultModel;
		}
		if (!chosen) {
			let res: { baseUrl: string; models: string[] } | null = null;
			try {
				res = await detectModels({
					baseUrl: effBase,
					apiKey: effKey,
					headers: entry?.headers ?? preset?.headers,
				});
			} catch (err: any) {
				if (auto) {
					throw new Error(
						`Could not auto-detect models for provider "${name}": ${err?.message ?? err}. Pass --model <model-id> to set a model id directly.`,
					);
				}
			}
			if (res && res.models.length) {
				const e = ensureEntry(res.baseUrl);
				e.baseUrl = res.baseUrl;
				e.models = [...new Set([...(e.models ?? []), ...res.models])];
				setCachedModels(name, res.baseUrl, res.models);
				const picked = pickAutoModel(res.models) ?? res.models[0];
				if (!e.model) e.model = picked;
				if (auto) chosen = picked;
				else chosen = e.model ?? picked;
			} else {
				chosen = entry?.models?.[0] ?? preset?.defaultModel ?? preset?.models?.[0];
			}
		}
		if (!chosen) {
			throw new Error(
				`No model selected for provider "${name}". Pass --model <model-id> or --model auto, or run 'inception model <id>'.`,
			);
		}
		const patch: Partial<InceptionConfig> = { provider: name, model: chosen };
		if (entry) {
			entry.model = chosen;
			patch.providers = { ...(cfg.providers ?? {}), [name]: entry };
		}
		const next = saveConfig(patch);
		this.config = next;
		this.provider = null;
		try {
			const info = resolveProviderDetailed(next, { requireModel: false });
			return {
				provider: info.name,
				model: next.model ?? chosen,
				baseUrl: info.baseUrl,
				source: info.source,
				keySource: info.keySource,
				keyConfigured: Boolean(info.apiKey) || info.keySource === "optional",
			};
		} catch {
			return {
				provider: name,
				model: chosen,
				baseUrl: effBase,
				source: "config",
				keySource: effKey ? "config" : "none",
				keyConfigured: Boolean(effKey),
			};
		}
	}

	async removeProvider(rawName: any): Promise<any> {
		const name = String(rawName ?? "").trim();
		if (!name) throw new Error("Provider name is required.");
		const cfg = loadConfig();
		const providers = { ...(cfg.providers ?? {}) };
		const existed = Object.prototype.hasOwnProperty.call(providers, name);
		const preset = getPreset(name);
		if (!existed && !preset) throw new Error(`Unknown provider "${name}".`);
		delete providers[name];
		const patch: Partial<InceptionConfig> = { providers };
		if (cfg.provider === name) {
			if (preset) {
				patch.provider = name;
				patch.model = preset.defaultModel ?? preset.models?.[0] ?? undefined;
			} else {
				patch.provider = undefined;
				patch.model = undefined;
			}
		}
		const next = saveConfig(patch);
		this.config = next;
		this.provider = null;
		return { ok: true, removed: name, wasOverride: existed, presetRemains: Boolean(preset) };
	}

	async listModels(params: any = {}): Promise<any> {
		const cfg = loadConfig();
		const rawUrl = params.url ?? params.baseUrl;
		const { key, keyEnv } = this.detectKeyFromParams(params);
		const headers = this.normalizeHeadersInput(params.headers);
		if (rawUrl) {
			const base = normalizeBaseUrl(String(rawUrl));
			const apiKey =
				key ?? (keyEnv ? process.env[keyEnv] : undefined) ?? cfg.apiKey ?? process.env.INCEPTION_API_KEY;
			try {
				const res = await detectModels({ baseUrl: base, apiKey, headers });
				setCachedModels("url:" + res.baseUrl, res.baseUrl, res.models);
				return {
					provider: "custom",
					baseUrl: res.baseUrl,
					models: res.models,
					source: "live",
					recommended: pickAutoModel(res.models) ?? null,
				};
			} catch (err: any) {
				const cached = getCachedModels("url:" + base, base);
				if (cached) {
					return {
						provider: "custom",
						baseUrl: base,
						models: cached.models,
						source: "cache",
						fetchedAt: cached.fetchedAt,
						warning: err?.message ?? String(err),
					};
				}
				throw new Error(`Could not detect models from ${rawUrl}: ${err?.message ?? err}`);
			}
		}
		let name = params.provider ? String(params.provider).trim() : "";
		// When the caller did not name a provider we list the models of the route the
		// runtime actually resolved (env/config base URL, a pi provider, openkodo, or a
		// registered provider). Named providers ("builtin" | "custom") are re-resolved by
		// name below; the other routes ("legacy" | "pi" | "openkodo") are NOT registered
		// provider names, so resolveNamedProvider would throw
		//   Provider "legacy" has no base URL. Set one with "inception providers add ..."
		// and break the bare /model command. Use the resolution itself for those.
		let active: ProviderResolution | null = null;
		if (!name) {
			try {
				active = resolveProviderDetailed(cfg, { requireModel: false });
				name = active.name;
			} catch {
				name = "";
				active = null;
			}
		}
		if (!name) {
			throw new Error(
				"No provider selected. Pass a provider name (e.g. 'inception models openai') or add one with 'inception providers add <name> --url <api-route>'.",
			);
		}
		if (active && active.kind !== "builtin" && active.kind !== "custom") {
			// Legacy (INCEPTION_BASE_URL / config baseUrl), pi (resolution.source "pi:<name>")
			// and openkodo routes have no registered provider entry to re-resolve, so use
			// the resolution's own baseUrl / apiKey / headers and cache under a stable
			// "route:<baseUrl>" key.
			const routeBase = normalizeBaseUrl(active.baseUrl);
			const cacheKey = "route:" + routeBase;
			const routeKey = active.keySource === "optional" ? "" : active.apiKey;
			const routeHeaders = { ...(active.headers ?? {}), ...(headers ?? {}) };
			const routeHeaderArg = Object.keys(routeHeaders).length ? routeHeaders : undefined;
			try {
				const res = await detectModels({ baseUrl: routeBase, apiKey: routeKey, headers: routeHeaderArg });
				setCachedModels(cacheKey, res.baseUrl, res.models);
				return {
					provider: active.name,
					baseUrl: res.baseUrl,
					models: res.models,
					source: "live",
					recommended: pickAutoModel(res.models) ?? null,
				};
			} catch (err: any) {
				const cached = getCachedModels(cacheKey, routeBase);
				const fallback = cached?.models ?? active.models;
				if (fallback && fallback.length) {
					return {
						provider: active.name,
						baseUrl: routeBase,
						models: fallback,
						source: cached ? "cache" : "static",
						fetchedAt: cached?.fetchedAt,
						recommended: pickAutoModel(fallback) ?? null,
						warning: err?.message ?? String(err),
					};
				}
				throw new Error(
					`Could not fetch models for provider "${active.name}" from ${routeBase}: ${err?.message ?? err}`,
				);
			}
		}
		const resolved = resolveNamedProvider(name, cfg);
		const preset = getPreset(name);
		const entry = cfg.providers?.[name];
		const apiKey = resolved.keySource === "optional" ? "" : resolved.apiKey;
		try {
			const res = await detectModels({ baseUrl: resolved.baseUrl, apiKey, headers });
			setCachedModels(name, res.baseUrl, res.models);
			if (entry) {
				const providers = { ...(cfg.providers ?? {}) };
				providers[name] = { ...entry, baseUrl: res.baseUrl, models: res.models };
				const next = saveConfig({ providers });
				this.config = next;
				this.provider = null;
			}
			return {
				provider: name,
				baseUrl: res.baseUrl,
				models: res.models,
				source: "live",
				recommended: pickAutoModel(res.models) ?? null,
			};
		} catch (err: any) {
			const cached = getCachedModels(name, resolved.baseUrl);
			const fallback = cached?.models ?? entry?.models ?? resolved.models ?? preset?.models;
			if (fallback && fallback.length) {
				return {
					provider: name,
					baseUrl: resolved.baseUrl,
					models: fallback,
					source: cached ? "cache" : "static",
					fetchedAt: cached?.fetchedAt,
					recommended: pickAutoModel(fallback) ?? null,
					warning: err?.message ?? String(err),
				};
			}
			throw new Error(`Could not fetch models for provider "${name}" from ${resolved.baseUrl}: ${err?.message ?? err}`);
		}
	}

	/**
	 * Switch the active model. `rawProvider` is optional: when present (the
	 * OpenCode-style model picker selects a provider/model pair), the provider
	 * is persisted together with the model atomically; when omitted the model
	 * applies to the currently active provider (legacy `model.set { model }`).
	 */
	async setModel(rawModel: any, rawProvider?: any): Promise<any> {
		const model = String(rawModel ?? "").trim();
		if (!model) throw new Error("Model id is required. Usage: inception model <model-id>");
		const provider = String(rawProvider ?? "").trim();
		const cfg = loadConfig();
		this.config = cfg;
		if (model === "auto") {
			let name = provider || cfg.provider || process.env.INCEPTION_PROVIDER || "";
			if (!name) {
				try {
					name = resolveProviderDetailed(cfg, { requireModel: false }).name;
				} catch {
					name = "";
				}
			}
			if (!name) {
				throw new Error(
					"No provider selected. Use 'inception providers use <name>' or add one with 'inception providers add <name> --url <api-route>'.",
				);
			}
			const res = await this.listModels({ provider: name });
			const picked = res.recommended ?? res.models?.[0];
			if (!picked) throw new Error(`No models detected for provider "${name}". Pass an explicit model id instead.`);
			const next = saveConfig({ provider: name, model: picked });
			this.config = next;
			this.provider = null;
			return { provider: name, model: picked, detected: res.models.length };
		}
		const next = saveConfig(provider ? { provider, model } : { model });
		this.config = next;
		this.provider = null;
		const info = this.getModelInfo();
		return { provider: info.provider, model, baseUrl: info.baseUrl };
	}

	// Expose recursion helpers for tests/debugging.
	getAgentDefs(): AgentDef[] {
		return [...this.agents.values()].map((a) => ({ ...a.def }));
	}

	getAgentAncestors(agentId: string): AgentDef[] {
		return getAncestors(this.getAgentDefs(), agentId);
	}
}
