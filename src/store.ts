/**
 * Session persistence for INCEPTION.
 *
 * Sessions are stored as JSON files at `$INCEPTION_HOME/sessions/<id>.json`.
 * Paths are resolved dynamically through `getPaths()` so runtime overrides of
 * `INCEPTION_HOME` (e.g. tests) always apply. Writes are atomic (tmp + rename)
 * and debounced per session.
 *
 * Write pacing (all three knobs default to the historical behaviour, i.e. a
 * plain trailing-edge debounce of `debounceMs` with no throttling):
 *
 *   - `debounceMs`        quiet period after the last schedule before a write.
 *   - `maxWaitMs`         hard cap: pending data is written at the latest
 *                         `firstAt + maxWaitMs` after the first un-written
 *                         schedule, so a caller that keeps re-scheduling (e.g.
 *                         an agent logging on every turn) can never starve the
 *                         write. The cap WINS over `minWriteIntervalMs`; a
 *                         write that has been waiting a whole `maxWaitMs` is
 *                         never postponed further.
 *   - `minWriteIntervalMs`
 *                         minimum spacing between two writes of the SAME
 *                         session id, measured from the end of the last
 *                         successful write. Only consulted when the session's
 *                         last payload was at least `throttleAboveBytes`
 *                         bytes: small sessions keep plain debounce pacing, so
 *                         enabling a throttle is a no-op for test-sized data.
 *
 * `saveSessionNow()` and `flush()` are immediate and bypass the pacing knobs
 * entirely - they are the "write this to disk right now" escape hatches.
 *
 * Lazy scheduling: `scheduleSession(id, () => session)` stores only a closure.
 * The payload is produced at WRITE time, so callers may schedule on every hot
 * mutation without paying for a serialize until a write actually happens.
 *
 * Identical-payload skip: after a successful write the store remembers the
 * payload length + hash for that session id, and an immediate write (or the
 * debounced write of a freshly produced payload) whose bytes are identical to
 * what is already on disk is skipped. The fingerprint is recorded ONLY after
 * the atomic write returns, and is cleared on a write error and on
 * `deleteSession()`, so a crash can never leave a stale fingerprint behind.
 */

import {
	statSync,
	openSync,
	readSync,
	closeSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { getPaths } from "./config";
import { atomicWriteFile, isWindowsUnsafeName } from "./fsutil";
import type {
	AgentDef,
	InboxMessage,
	LlmMessage,
	LogEntry,
	SessionDef,
	WireMessage,
} from "./types";

export interface PersistedAgent {
	def: AgentDef;
	messages: LlmMessage[];
	log: LogEntry[];
	inbox: InboxMessage[];
	initialDone?: boolean;
}

export interface PersistedSession {
	version: 1;
	session: SessionDef;
	agents: PersistedAgent[];
	wire: WireMessage[];
}

const DEFAULT_DEBOUNCE_MS = 250;
/** Hard cap on how long pending data may wait. The cap wins over throttling. */
const DEFAULT_MAX_WAIT_MS = 30_000;
/** Payloads below this size are never throttled (keeps small/test sessions at HEAD pacing). */
const DEFAULT_THROTTLE_ABOVE_BYTES = 4 * 1024 * 1024;

/** A lazily-produced persisted session: only called when a write actually runs. */
export type PersistedSessionProvider = () => PersistedSession | null | undefined;

export interface StoreOptions {
	persist?: boolean;
	debounceMs?: number;
	maxWaitMs?: number;
	minWriteIntervalMs?: number;
	throttleAboveBytes?: number;
}

/** Fingerprint of the payload that is currently on disk for a session id. */
interface WrittenPayload {
	/** UTF-8 byte length of the payload that was written (== the on-disk size). */
	bytes: number;
	hash: number | bigint;
	/** Content witness: hash of the sampled byte windows (see witnessWindows). */
	witness: number | bigint;
}

function nonNegativeMs(raw: unknown, fallback: number): number {
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
	return Math.floor(raw);
}

/** Bytes sampled per window for the on-disk content witness. */
const WITNESS_BYTES = 16 * 1024;

/** A byte range [offset, offset+length) of the serialized payload. */
interface WitnessWindow {
	offset: number;
	length: number;
}

/**
 * The ONE definition of which byte ranges of a payload of `size` bytes the
 * content witness covers: the head, the midpoint and the tail (all WITNESS_BYTES
 * wide, clamped to the payload, overlapping ranges merged). It is a pure
 * function of the BYTE LENGTH, so the writer and the reader sample exactly the
 * same ranges - and because both hash raw BYTES (never decoded text), a
 * multi-byte character straddling a window edge cannot make them disagree.
 *
 * For a payload of <= 3 * WITNESS_BYTES the windows tile the whole payload, so
 * every tamper is caught. Longer payloads are sampled: a same-size replacement
 * that differs ONLY inside an unsampled region is not detected here, and heals
 * on the next payload change (the payload hash then differs and a full write
 * happens).
 */
function witnessWindows(size: number): WitnessWindow[] {
	const w = WITNESS_BYTES;
	if (size <= 0) return [];
	if (size <= 3 * w) return [{ offset: 0, length: size }];
	const mid = Math.max(0, Math.min(size - w, Math.floor(size / 2 - w / 2)));
	const raw: WitnessWindow[] = [
		{ offset: 0, length: w },
		{ offset: mid, length: w },
		{ offset: size - w, length: w },
	];
	// merge overlapping / adjacent windows
	const sorted = raw.slice().sort((a, b) => a.offset - b.offset);
	const merged: WitnessWindow[] = [];
	for (const win of sorted) {
		const last = merged[merged.length - 1];
		if (last && win.offset <= last.offset + last.length) {
			const end = Math.max(last.offset + last.length, win.offset + win.length);
			last.length = end - last.offset;
		} else {
			merged.push({ offset: win.offset, length: win.length });
		}
	}
	return merged;
}

/** Hash of the concatenated byte windows (order: ascending offset). */
function hashWindows(chunks: Uint8Array[]): number | bigint {
	let total = 0;
	for (const c of chunks) total += c.length;
	const joined = new Uint8Array(total);
	let at = 0;
	for (const c of chunks) {
		joined.set(c, at);
		at += c.length;
	}
	const bun = (globalThis as any).Bun;
	if (bun && typeof bun.hash === "function") {
		try {
			return bun.hash(joined);
		} catch {
			// fall through to the identity fallback
		}
	}
	return -1;
}

/** Write-side witness: the same windows, taken from the encoded BYTES. */
function payloadWitness(buf: Uint8Array): number | bigint {
	const chunks: Uint8Array[] = [];
	for (const win of witnessWindows(buf.length)) chunks.push(buf.subarray(win.offset, win.offset + win.length));
	return hashWindows(chunks);
}

/**
 * Read-side witness check. True only when `file` still holds exactly the payload
 * recorded in `previous`: the same BYTE size and the same content witness over
 * the sampled windows (head / midpoint / tail). A truncated file, a torn write
 * or a same-size external replacement inside a sampled window all fail, so the
 * write is re-issued.
 *
 * mtime is deliberately NOT consulted: a parked or rewound mtime is legal
 * (archive restores, tests) and must not force a rewrite when the bytes are
 * intact. `ino` is not consulted either (an atomic tmp+rename write changes it
 * on every write, and Windows reuses ids freely).
 *
 * Only the sampled windows are read, via one fd, never the whole file: on a
 * 300 MB session a full read costs ~150-650 ms, while 3 preads of 16 KB are
 * well under a millisecond.
 */
function fileStillMatches(file: string, previous: WrittenPayload): boolean {
	let fd: number | null = null;
	try {
		const st = statSync(file);
		if (!st.isFile()) return false;
		if (st.size !== previous.bytes) return false;
		const windows = witnessWindows(st.size);
		if (windows.length === 0) return previous.bytes === 0;
		fd = openSync(file, "r");
		const chunks: Buffer[] = [];
		for (const win of windows) {
			const buf = Buffer.allocUnsafe(win.length);
			let got = 0;
			while (got < win.length) {
				const n = readSync(fd, buf, got, win.length - got, win.offset + got);
				if (n <= 0) break;
				got += n;
			}
			if (got !== win.length) return false;
			chunks.push(buf);
		}
		return hashWindows(chunks) === previous.witness;
	} catch {
		return false;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// ignore
			}
		}
	}
}

function hashPayload(bytes: Uint8Array): number | bigint {
	const bun = (globalThis as any).Bun;
	if (bun && typeof bun.hash === "function") {
		try {
			return bun.hash(bytes);
		} catch {
			// fall through to the identity fallback
		}
	}
	return -1;
}

/**
 * Session ids become file names, so they must be safe path components:
 * non-empty, bounded, no separators / NUL / dot-directories.
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

export function isValidSessionId(id: unknown): id is string {
	if (typeof id !== "string") return false;
	if (id === "." || id === "..") return false;
	if (isWindowsUnsafeName(id)) return false;
	return SAFE_SESSION_ID.test(id);
}

/** Resolve the JSON file for a session id, or null if the id is unsafe. */
function sessionFilePath(id: string): string | null {
	if (!isValidSessionId(id)) return null;
	const dir = resolve(getPaths().sessionsDir);
	const file = resolve(dir, `${id}.json`);
	// Defense in depth: the resolved path must stay directly inside sessionsDir.
	if (!file.startsWith(dir + sep)) return null;
	if (file !== join(dir, `${id}.json`)) return null;
	return file;
}

function isRecord(value: unknown): value is Record<string, any> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidPersistedSession(value: unknown): value is PersistedSession {
	if (!isRecord(value)) return false;
	if (value.version !== 1) return false;

	const session = value.session;
	if (!isRecord(session)) return false;
	if (typeof session.id !== "string" || session.id.length === 0) return false;
	if (typeof session.title !== "string") return false;
	if (typeof session.cwd !== "string") return false;
	if (typeof session.rootAgentId !== "string") return false;
	if (typeof session.createdAt !== "number" || !Number.isFinite(session.createdAt)) return false;
	if (typeof session.updatedAt !== "number" || !Number.isFinite(session.updatedAt)) return false;

	if (!Array.isArray(value.agents)) return false;
	if (!Array.isArray(value.wire)) return false;

	for (const agent of value.agents) {
		if (!isRecord(agent)) return false;
		if (!isRecord(agent.def) || typeof agent.def.id !== "string") return false;
		if (!Array.isArray(agent.messages) || !Array.isArray(agent.log) || !Array.isArray(agent.inbox)) {
			return false;
		}
	}

	for (const msg of value.wire) {
		if (!isRecord(msg)) return false;
	}

	return true;
}

/**
 * Pacing timers are safety nets, not work: they must NEVER be the reason a
 * process stays alive. A debounce/cap/deferral timer still pending when the
 * process is otherwise finished should be dropped along with the process -
 * without this, opting into minWriteIntervalMs would hang exit for up to that
 * whole interval (15 s for the runtime's PERSIST_MIN_INTERVAL_MS).
 */
function unrefTimer(timer: ReturnType<typeof setTimeout> | null | undefined): void {
	const maybeUnref = timer as any;
	if (maybeUnref && typeof maybeUnref.unref === "function") maybeUnref.unref();
}

interface PendingWrite {
	/** Exactly one of these two is set: a ready payload, or a provider to call at write time. */
	session?: PersistedSession;
	provider?: PersistedSessionProvider;
	/** Trailing-edge debounce timer. Re-armed by every schedule. */
	timer: ReturnType<typeof setTimeout>;
	/**
	 * Hard-cap timer, armed ONCE when the entry first became pending and left
	 * alone by later schedules. It is what makes the debounce non-starving: a
	 * caller that re-schedules faster than `debounceMs` never lets the debounce
	 * fire, so without this timer its data would never reach the disk.
	 */
	capTimer: ReturnType<typeof setTimeout> | null;
	/** When this entry first became pending (drives the `maxWaitMs` cap). */
	firstAt: number;
}

export class Store {
	private readonly persist: boolean;
	private readonly debounceMs: number;
	private readonly maxWaitMs: number;
	private readonly minWriteIntervalMs: number;
	private readonly throttleAboveBytes: number;
	private readonly pending = new Map<string, PendingWrite>();
	/** Wall-clock ms at which the last successful write for an id finished. */
	private readonly lastWriteAt = new Map<string, number>();
	/** Fingerprint of the payload known to be on disk for an id. */
	private readonly lastWritten = new Map<string, WrittenPayload>();
	/** Deterministic tallies for tests: real writes, identical-payload skips, deferred writes. */
	private readonly counters = { writes: 0, skips: 0, deferred: 0 };
	private tmpCounter = 0;

	constructor(opts?: StoreOptions) {
		this.persist = opts?.persist !== false;
		this.debounceMs = nonNegativeMs(opts?.debounceMs, DEFAULT_DEBOUNCE_MS);
		this.maxWaitMs = nonNegativeMs(opts?.maxWaitMs, DEFAULT_MAX_WAIT_MS);
		// Default 0: no throttling unless a caller opts in. Existing callers keep HEAD pacing.
		this.minWriteIntervalMs = nonNegativeMs(opts?.minWriteIntervalMs, 0);
		this.throttleAboveBytes = nonNegativeMs(opts?.throttleAboveBytes, DEFAULT_THROTTLE_ABOVE_BYTES);
	}

	/** Ids of sessions that have a `<id>.json` file on disk (sorted). */
	listSessionIds(): string[] {
		const dir = getPaths().sessionsDir;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return [];
		}
		const ids = new Set<string>();
		for (const name of entries) {
			if (!name.endsWith(".json")) continue;
			const id = name.slice(0, -".json".length);
			if (!isValidSessionId(id)) continue;
			ids.add(id);
		}
		return [...ids].sort();
	}

	/** Load a single session; returns null when missing, unsafe, or corrupt. */
	loadSession(id: string): PersistedSession | null {
		const file = sessionFilePath(id);
		if (!file) return null;
		try {
			if (!existsSync(file)) return null;
			const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
			return isValidPersistedSession(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}

	/** Load every valid session, ignoring corrupt/missing files. */
	loadAll(): PersistedSession[] {
		const out: PersistedSession[] = [];
		for (const id of this.listSessionIds()) {
			const session = this.loadSession(id);
			if (session) out.push(session);
		}
		out.sort((a, b) => {
			const byCreated = a.session.createdAt - b.session.createdAt;
			if (byCreated !== 0) return byCreated;
			return a.session.id.localeCompare(b.session.id);
		});
		return out;
	}

	/**
	 * Schedule a debounced atomic write for this session.
	 *
	 * `session` is captured by reference: the payload is whatever the object
	 * looks like when the write runs, so coalescing several schedules keeps the
	 * latest state.
	 */
	saveSession(session: PersistedSession): void {
		if (!this.persist) return;
		const id = session?.session?.id;
		if (!isValidSessionId(id)) return;
		this.schedule(id, { session });
	}

	/**
	 * Schedule a debounced write whose payload is produced lazily, at write
	 * time, by `provider`. Storing a closure instead of an object keeps hot
	 * callers (an agent logging on every turn) from paying for a serialize that
	 * the debounce would have coalesced away anyway. If the provider returns
	 * null/undefined at write time (e.g. the session was deleted) the write is
	 * a no-op.
	 */
	scheduleSession(id: string, provider: PersistedSessionProvider): void {
		if (!this.persist) return;
		if (!isValidSessionId(id)) return;
		if (typeof provider !== "function") return;
		this.schedule(id, { provider });
	}

	/** Write the session immediately (cancelling any pending debounce). */
	saveSessionNow(session: PersistedSession): void {
		if (!this.persist) return;
		const id = session?.session?.id;
		if (!isValidSessionId(id)) return;
		this.cancelPending(id);
		this.writeNow(session);
	}

	/** Write all pending debounced sessions immediately. */
	async flush(): Promise<void> {
		if (!this.persist) return;
		const entries = [...this.pending.entries()];
		this.pending.clear();
		for (const [, entry] of entries) {
			clearTimeout(entry.timer);
			if (entry.capTimer) clearTimeout(entry.capTimer);
		}

		let firstError: unknown;
		for (const [id, entry] of entries) {
			try {
				this.writeEntry(id, entry);
			} catch (err) {
				if (firstError === undefined) firstError = err;
			}
		}
		if (firstError !== undefined) throw firstError;
	}

	/** Delete a session file and cancel any pending debounced write. */
	deleteSession(id: string): void {
		if (!this.persist) return;
		const file = sessionFilePath(id);
		if (!file) return;
		this.cancelPending(id);
		// Drop the recorded fingerprint too: a later re-save of byte-identical
		// content must be written, not skipped.
		this.lastWritten.delete(id);
		this.lastWriteAt.delete(id);
		try {
			rmSync(file, { force: true });
		} catch {
			// Ignore filesystem errors on delete.
		}
	}

	private schedule(id: string, payload: { session?: PersistedSession; provider?: PersistedSessionProvider }): void {
		const existing = this.pending.get(id);
		const firstAt = existing ? existing.firstAt : Date.now();
		if (existing) clearTimeout(existing.timer);

		// Arm the hard cap ONCE per pending entry: later schedules move the
		// trailing edge but never move (or cancel) the cap.
		let capTimer: ReturnType<typeof setTimeout> | null = existing ? existing.capTimer : null;
		if (!existing && this.maxWaitMs > 0) {
			capTimer = setTimeout(() => this.fireCap(id), this.maxWaitMs);
			// Never keep a process alive for a pacing safety net.
			unrefTimer(capTimer);
		}

		const timer = setTimeout(() => {
			const entry = this.pending.get(id);
			if (!entry || entry.timer !== timer) return;
			this.pending.delete(id);
			if (entry.capTimer) clearTimeout(entry.capTimer);
			try {
				this.writeEntry(id, entry, { paced: true });
			} catch {
				// Best-effort debounced write; callers who need errors use saveSessionNow/flush.
			}
		}, this.debounceMs);

		this.pending.set(id, { ...payload, timer, capTimer, firstAt });
	}

	/**
	 * The hard cap fired: the data has been pending for a whole `maxWaitMs`, so
	 * it is written NOW. The cap wins over `minWriteIntervalMs` and over the
	 * debounce by construction - this is the anti-starvation guarantee.
	 */
	private fireCap(id: string): void {
		const entry = this.pending.get(id);
		if (!entry) return;
		clearTimeout(entry.timer);
		this.pending.delete(id);
		entry.capTimer = null;
		try {
			this.writeEntry(id, entry);
		} catch {
			// Best-effort; callers who need errors use saveSessionNow/flush.
		}
	}

	/**
	 * Deterministic write tallies since construction. Tests should assert on these
	 * rather than on mtime: a skipped identical payload legitimately leaves the
	 * file (and its mtime) untouched.
	 */
	stats(): { writes: number; skips: number; deferred: number } {
		return { ...this.counters };
	}

	private cancelPending(id: string): void {
		const existing = this.pending.get(id);
		if (!existing) return;
		clearTimeout(existing.timer);
		if (existing.capTimer) clearTimeout(existing.capTimer);
		this.pending.delete(id);
	}

	/** Resolve a pending entry's payload at write time, or null when there is nothing to write. */
	private resolveEntry(entry: PendingWrite): PersistedSession | null {
		if (entry.session) return entry.session;
		const provider = entry.provider;
		if (!provider) return null;
		try {
			const produced = provider();
			return produced ?? null;
		} catch {
			// A provider failure must never take the daemon down.
			return null;
		}
	}

	/**
	 * Write a pending entry, re-scheduling if the pacing knobs defer it.
	 *
	 * The pacing decision is made BEFORE resolveEntry(), on the recorded
	 * fingerprint alone: deferring a write must cost NO serialize, because the
	 * provider (serializeSession) is the expensive part - a JSON.stringify over
	 * the whole session - and it was previously paid on every debounce tick that
	 * the throttle then threw away (7 serializes for 2 writes, measured).
	 *
	 * The gate reads the size of the PREVIOUS payload (the one recorded from the
	 * last successful write), not the new one; the size is only a throttle hint.
	 * That is why the FIRST write above the threshold - or the first write after
	 * a payload grows past it - still serializes once before it can be deferred.
	 * Unavoidable, and harmless.
	 */
	private writeEntry(id: string, entry: PendingWrite, pacing?: { paced: boolean }): void {
		if (pacing?.paced && this.minWriteIntervalMs > 0) {
			const lastBytes = this.lastWritten.get(id)?.bytes ?? 0;
			// Unknown/small payloads are never throttled (fail-safe for test-sized data).
			const big = lastBytes > 0 && lastBytes >= this.throttleAboveBytes;
			const last = this.lastWriteAt.get(id) ?? 0;
			const wait = last === 0 ? 0 : last + this.minWriteIntervalMs - Date.now();
			if (big && wait > 0) {
				// Defer, but never past the cap: `capTimer` is still armed (if any)
				// and `fireCap` writes unconditionally when it lands.
				const capRemain = entry.capTimer ? entry.firstAt + this.maxWaitMs - Date.now() : Infinity;
				const delay = Math.min(wait, capRemain);
				if (delay > 0) {
					const timer = setTimeout(() => {
						const current = this.pending.get(id);
						if (!current || current.timer !== timer) return;
						this.pending.delete(id);
						if (current.capTimer) clearTimeout(current.capTimer);
						try {
							this.writeEntry(id, current, { paced: true });
						} catch {
							// best-effort
						}
					}, delay);
					// A deferred write must never hold the process open for up to
					// minWriteIntervalMs after the last real write.
					unrefTimer(timer);
					this.counters.deferred++;
					// Keep the ORIGINAL entry (provider and all), not the resolved
					// payload: a deferred tick therefore pays no serialize at all. The
					// provider runs the next time this fires, and if it now returns
					// null (session deleted) the write is a no-op as before.
					this.pending.set(id, { ...entry, timer });
					return;
				}
			}
		}

		const session = this.resolveEntry(entry);
		if (!session) return;
		const resolvedId = session?.session?.id;
		if (!isValidSessionId(resolvedId)) return;
		this.writeNow(session);
	}

	private writeNow(session: PersistedSession): void {
		const id = session?.session?.id;
		if (!isValidSessionId(id)) return;
		const file = sessionFilePath(id);
		if (!file) return;

		const dir = getPaths().sessionsDir;
		mkdirSync(dir, { recursive: true });

		const data = JSON.stringify(session);
		// On-disk size is the UTF-8 byte length, NOT String.length (UTF-16 units):
		// for a non-ASCII payload the two differ by up to ~2x.
		// Encode ONCE and derive everything from that buffer: the string hash and a
		// second Buffer.from would each re-walk 300 MB (243 + 260 ms measured).
		const encoded = Buffer.from(data, "utf8");
		const bytes = encoded.length;
		const hash = hashPayload(encoded);
		const witness = payloadWitness(encoded);

		// Skip an identical rewrite, but ONLY when the file on disk still provably
		// holds exactly what we wrote. Identity by hash+length alone is not enough:
		// a torn write, a full disk or an external kill can leave a truncated file,
		// and a second writer on the same home can replace it with same-length
		// content. So the file itself is re-inspected (exact BYTE size + content
		// witness over the sampled byte windows, see witnessWindows) before the
		// memo is trusted. mtime is NOT consulted.
		const previous = this.lastWritten.get(id);
		if (previous && previous.bytes === bytes && previous.hash === hash && fileStillMatches(file, previous)) {
			this.counters.skips++;
			this.lastWriteAt.set(id, Date.now());
			return;
		}

		try {
			atomicWriteFile(file, data, { mode: 0o600 });
		} catch (err) {
			// Never leave a fingerprint for a payload that did not reach the disk.
			this.lastWritten.delete(id);
			this.lastWriteAt.delete(id);
			throw err;
		}
		this.lastWritten.set(id, { bytes, hash, witness });
		this.lastWriteAt.set(id, Date.now());
		this.counters.writes++;
	}
}
