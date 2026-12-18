/**
 * Session persistence for INCEPTION.
 *
 * Sessions are stored as JSON files at `$INCEPTION_HOME/sessions/<id>.json`.
 * Paths are resolved dynamically through `getPaths()` so runtime overrides of
 * `INCEPTION_HOME` (e.g. tests) always apply. Writes are atomic (tmp + rename)
 * and debounced per session.
 */

import {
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

interface PendingWrite {
	session: PersistedSession;
	timer: ReturnType<typeof setTimeout>;
}

export class Store {
	private readonly persist: boolean;
	private readonly debounceMs: number;
	private readonly pending = new Map<string, PendingWrite>();
	private tmpCounter = 0;

	constructor(opts?: { persist?: boolean; debounceMs?: number }) {
		this.persist = opts?.persist !== false;
		const raw = opts?.debounceMs;
		this.debounceMs =
			typeof raw === "number" && Number.isFinite(raw) && raw >= 0
				? Math.floor(raw)
				: DEFAULT_DEBOUNCE_MS;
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

	/** Schedule a debounced atomic write for this session. */
	saveSession(session: PersistedSession): void {
		if (!this.persist) return;
		const id = session?.session?.id;
		if (!isValidSessionId(id)) return;

		const existing = this.pending.get(id);
		if (existing) clearTimeout(existing.timer);

		const timer = setTimeout(() => {
			const entry = this.pending.get(id);
			if (!entry || entry.timer !== timer) return;
			this.pending.delete(id);
			try {
				this.writeNow(session);
			} catch {
				// Best-effort debounced write; callers who need errors use saveSessionNow/flush.
			}
		}, this.debounceMs);

		this.pending.set(id, { session, timer });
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
		for (const [, entry] of entries) clearTimeout(entry.timer);

		let firstError: unknown;
		for (const [, entry] of entries) {
			try {
				this.writeNow(entry.session);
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
		try {
			rmSync(file, { force: true });
		} catch {
			// Ignore filesystem errors on delete.
		}
	}

	private cancelPending(id: string): void {
		const existing = this.pending.get(id);
		if (!existing) return;
		clearTimeout(existing.timer);
		this.pending.delete(id);
	}

	private writeNow(session: PersistedSession): void {
		const id = session?.session?.id;
		if (!isValidSessionId(id)) return;
		const file = sessionFilePath(id);
		if (!file) return;

		const dir = getPaths().sessionsDir;
		mkdirSync(dir, { recursive: true });

		atomicWriteFile(file, JSON.stringify(session), { mode: 0o600 });
	}
}
