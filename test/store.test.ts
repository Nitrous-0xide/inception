import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPaths } from "../src/config";
import { Store, isValidSessionId, type PersistedSession } from "../src/store";
import type {
	AgentDef,
	InboxMessage,
	LlmMessage,
	LogEntry,
	SessionDef,
	WireMessage,
} from "../src/types";

const originalHome = process.env.INCEPTION_HOME;
const tempDirs: string[] = [];

function setTempHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "inception-store-test-"));
	tempDirs.push(dir);
	process.env.INCEPTION_HOME = dir;
	return dir;
}

function restoreEnv(): void {
	if (originalHome === undefined) delete process.env.INCEPTION_HOME;
	else process.env.INCEPTION_HOME = originalHome;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 50,
			});
		} catch {
			// ignore cleanup errors
		}
	}
	restoreEnv();
});

afterAll(() => {
	restoreEnv();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function makeSession(id: string, title = "Test Session"): PersistedSession {
	const now = 1_700_000_000_000;
	const session: SessionDef = {
		id,
		title,
		cwd: "/tmp/work",
		createdAt: now,
		updatedAt: now + 1,
		rootAgentId: "a_root",
	};

	const def: AgentDef = {
		id: "a_root",
		sessionId: id,
		name: "TO",
		layer: 0,
		parentId: null,
		cwd: "/tmp/work",
		task: "orchestrate",
		context: null,
		status: "idle",
		createdAt: now,
		updatedAt: now,
		completedAt: null,
		result: null,
		error: null,
		runs: 1,
		turns: 2,
	};

	const messages: LlmMessage[] = [
		{ role: "user", content: "Hello" },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "tc_1",
					type: "function",
					function: { name: "shell", arguments: '{"cmd":"echo hi"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "tc_1", name: "shell", content: "hi" },
	];

	const log: LogEntry[] = [
		{ id: "l1", ts: now, type: "user", text: "Hello" },
		{ id: "l2", ts: now + 1, type: "assistant", text: "Hi there" },
	];

	const inbox: InboxMessage[] = [
		{
			id: "m1",
			ts: now,
			fromId: "a_child",
			fromName: "worker",
			fromLayer: 1,
			toId: "a_root",
			kind: "result",
			content: "done",
		},
	];

	const wire: WireMessage[] = [
		{
			id: "w1",
			ts: now,
			fromId: "a_root",
			fromName: "TO",
			fromLayer: 0,
			toId: "a_child",
			toName: "worker",
			toLayer: 1,
			kind: "message",
			preview: "go",
			sessionIds: [id],
		},
	];

	return {
		version: 1,
		session,
		agents: [{ def, messages, log, inbox, initialDone: true }],
		wire,
	};
}

describe("Store", () => {
	test("roundtrips unicode and large content via saveSessionNow/loadSession/loadAll", () => {
		const home = setTempHome();
		const store = new Store();
		const session = makeSession("sess_roundtrip", "Unicode 🌍 世界 — тест");
		const big = "λ".repeat(150_000) + "🚀".repeat(5_000);
		session.agents[0].messages.push({ role: "user", content: big });
		session.agents[0].log.push({ id: "l_big", ts: 1_700_000_000_002, type: "info", text: big });

		store.saveSessionNow(session);

		const file = join(getPaths().sessionsDir, "sess_roundtrip.json");
		expect(existsSync(file)).toBe(true);
		// Atomic write must not leave temp files behind.
		expect(readdirSync(getPaths().sessionsDir)).toEqual(["sess_roundtrip.json"]);

		const loaded = store.loadSession("sess_roundtrip");
		expect(loaded).toEqual(session);
		expect(loaded!.agents[0].messages[3]).toEqual({ role: "user", content: big });
		expect(loaded!.session.title).toBe("Unicode 🌍 世界 — тест");

		expect(store.listSessionIds()).toEqual(["sess_roundtrip"]);
		const all = store.loadAll();
		expect(all).toHaveLength(1);
		expect(all[0]).toEqual(session);

		// File must live under this test's INCEPTION_HOME.
		expect(file.startsWith(home)).toBe(true);
	});

	test("resolves getPaths() dynamically when INCEPTION_HOME changes", () => {
		const homeA = setTempHome();
		const store = new Store();
		const homeB = setTempHome();

		const session = makeSession("dynamic_id");
		store.saveSessionNow(session);

		expect(existsSync(join(homeB, "sessions", "dynamic_id.json"))).toBe(true);
		expect(existsSync(join(homeA, "sessions", "dynamic_id.json"))).toBe(false);
	});

	test("debounces per-session saves, coalesces to latest state, and flushes", async () => {
		setTempHome();
		const store = new Store({ debounceMs: 40 });
		const file = join(getPaths().sessionsDir, "sess_debounce.json");

		store.saveSession(makeSession("sess_debounce", "first"));
		expect(existsSync(file)).toBe(false);
		store.saveSession(makeSession("sess_debounce", "second"));
		expect(existsSync(file)).toBe(false);
		store.saveSession(makeSession("sess_debounce", "third"));
		expect(existsSync(file)).toBe(false);

		await sleep(120);
		expect(existsSync(file)).toBe(true);
		expect(store.loadSession("sess_debounce")!.session.title).toBe("third");

		// flush writes pending debounced sessions immediately and clears timers.
		const flushStore = new Store({ debounceMs: 60 });
		const flushFile = join(getPaths().sessionsDir, "sess_flush.json");
		flushStore.saveSession(makeSession("sess_flush", "flushed"));
		expect(existsSync(flushFile)).toBe(false);
		await flushStore.flush();
		expect(existsSync(flushFile)).toBe(true);
		expect(flushStore.loadSession("sess_flush")!.session.title).toBe("flushed");

		// Deleting right after flush must stick (no stale timer recreating the file).
		flushStore.deleteSession("sess_flush");
		await sleep(120);
		expect(existsSync(flushFile)).toBe(false);
	});

	test("ignores corrupt, missing, and unsafe session files", () => {
		setTempHome();
		const store = new Store();
		const sessionsDir = getPaths().sessionsDir;
		mkdirSync(sessionsDir, { recursive: true });

		writeFileSync(join(sessionsDir, "bad.json"), "{not valid json");
		writeFileSync(join(sessionsDir, "shape.json"), JSON.stringify({ version: 1, session: { id: "shape" } }));
		writeFileSync(join(sessionsDir, "array.json"), "[]");
		writeFileSync(join(sessionsDir, "wrongversion.json"), JSON.stringify({ ...makeSession("wrongversion"), version: 2 }));
		writeFileSync(join(sessionsDir, "valid.json"), JSON.stringify(makeSession("valid")));
		writeFileSync(join(sessionsDir, "notes.txt"), "ignore me");

		expect(store.loadSession("bad")).toBeNull();
		expect(store.loadSession("shape")).toBeNull();
		expect(store.loadSession("array")).toBeNull();
		expect(store.loadSession("wrongversion")).toBeNull();
		expect(store.loadSession("missing")).toBeNull();
		expect(store.loadSession("../escape")).toBeNull();
		expect(store.loadSession("..")).toBeNull();
		expect(store.loadSession("a/b")).toBeNull();

		// listSessionIds only reports safe .json basenames; loadAll filters bad content.
		expect(store.listSessionIds()).toEqual(["array", "bad", "shape", "valid", "wrongversion"]);
		const all = store.loadAll();
		expect(all).toHaveLength(1);
		expect(all[0].session.id).toBe("valid");

		// Unsafe ids are rejected and never write outside sessionsDir.
		expect(isValidSessionId("good-id_1.2")).toBe(true);
		expect(isValidSessionId("..")).toBe(false);
		expect(isValidSessionId("../escape")).toBe(false);
		expect(isValidSessionId("a/b")).toBe(false);
		expect(isValidSessionId("a\\b")).toBe(false);
		expect(isValidSessionId("")).toBe(false);

		expect(() => store.saveSessionNow(makeSession("../escape"))).not.toThrow();
		expect(() => store.saveSession(makeSession("a/b"))).not.toThrow();
		expect(() => store.deleteSession("../escape")).not.toThrow();
		expect(existsSync(join(sessionsDir, "..", "escape.json"))).toBe(false);
		expect(existsSync(join(sessionsDir, "a"))).toBe(false);
	});

	test("deleteSession removes files and cancels pending debounced writes", async () => {
		setTempHome();
		const store = new Store({ debounceMs: 40 });
		const file = join(getPaths().sessionsDir, "sess_delete.json");

		store.saveSessionNow(makeSession("sess_delete"));
		expect(existsSync(file)).toBe(true);
		store.deleteSession("sess_delete");
		expect(existsSync(file)).toBe(false);
		expect(store.loadSession("sess_delete")).toBeNull();

		// Delete before debounce fires must prevent the write.
		store.saveSession(makeSession("sess_delete"));
		store.deleteSession("sess_delete");
		await sleep(100);
		expect(existsSync(file)).toBe(false);

		// Deleting a nonexistent session is a no-op.
		expect(() => store.deleteSession("does_not_exist")).not.toThrow();
	});

	test("persist:false makes all mutations no-ops", async () => {
		const home = setTempHome();
		const store = new Store({ persist: false, debounceMs: 10 });
		const session = makeSession("sess_nopersist");

		store.saveSessionNow(session);
		store.saveSession(session);
		await store.flush();
		await sleep(40);

		expect(existsSync(join(home, "sessions"))).toBe(false);
		expect(store.listSessionIds()).toEqual([]);
		expect(store.loadSession("sess_nopersist")).toBeNull();
		expect(store.loadAll()).toEqual([]);

		store.deleteSession("sess_nopersist");
		expect(existsSync(join(home, "sessions"))).toBe(false);
	});
});
