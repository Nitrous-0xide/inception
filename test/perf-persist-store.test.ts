// ---------------------------------------------------------------------------
// PERFORMANCE REGRESSION TESTS — write pacing in src/store.ts.
//
// The persistence performance work makes the daemon cheap to run while an
// agent is logging on every turn:
//
//   * `scheduleSession(id, provider)` defers the SERIALIZE to write time, so a
//     hot caller pays nothing for a payload the debounce would coalesce away.
//   * `maxWaitMs` is a HARD CAP: a writer that keeps re-scheduling faster than
//     `debounceMs` can never starve the write, and the cap WINS over
//     `minWriteIntervalMs`.
//   * `minWriteIntervalMs` + `throttleAboveBytes` throttle BIG sessions only;
//     test-sized payloads keep plain HEAD debounce pacing.
//   * a byte-identical payload is not rewritten, but the skip never lies: a
//     file that was truncated, deleted or stale on disk IS rewritten.
//
// Every one of these is a TO ruling. The negative case they guard against is
// severe: a throttle that silently drops the last write loses a transcript.
//
// Timing uses tens/hundreds of milliseconds of real wall clock (the Store's
// clock is `Date.now()`, no fake-timer seam exists). Every bound is a generous
// ceiling, never a tight one.
// ---------------------------------------------------------------------------

import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPaths } from "../src/config";
import { Store, type PersistedSession } from "../src/store";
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
	const dir = mkdtempSync(join(tmpdir(), "inception-perf-persist-"));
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
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// ignore cleanup errors
		}
	}
	restoreEnv();
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Fixture: one persisted session, one root agent, a little of everything.
// Deliberately SMALL (a few hundred bytes) so the throttle's size gate can be
// exercised both ways.
// ---------------------------------------------------------------------------

const T0 = 1_700_000_000_000;

function makeSession(id: string, title = "Perf Persist", pad = ""): PersistedSession {
	const session: SessionDef = {
		id,
		title,
		cwd: "/tmp/work",
		createdAt: T0,
		updatedAt: T0 + 1,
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
		createdAt: T0,
		updatedAt: T0,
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
				{ id: "tc_1", type: "function", function: { name: "shell", arguments: '{"cmd":"echo hi"}' } },
			],
		},
		{ role: "tool", tool_call_id: "tc_1", name: "shell", content: "hi" },
	];
	if (pad) messages.push({ role: "user", content: pad });

	const log: LogEntry[] = [
		{ id: "l1", ts: T0, type: "user", text: "Hello" },
		{ id: "l2", ts: T0 + 1, type: "assistant", text: "Hi there" },
	];
	if (pad) log.push({ id: "l3", ts: T0 + 2, type: "info", text: pad });

	const inbox: InboxMessage[] = [
		{
			id: "m1",
			ts: T0,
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
			ts: T0,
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

	return { version: 1, session, agents: [{ def, messages, log, inbox, initialDone: true }], wire };
}

// ---------------------------------------------------------------------------
// File probes.
//
// The write detector is mtime BEFORE vs AFTER a save. Two rules learned the
// hard way: (1) mtime is NOT parked in the past to mark a file "unwritten" —
// the store's own `fileStillMatches()` guard treats a clearly-older mtime as
// evidence the file was tampered with and rewrites, so parking would force the
// very rewrite we are trying to detect; (2) always sleep >= 20 ms between the
// two probes, so a real rewrite is unambiguously distinguishable.
// ---------------------------------------------------------------------------

function sessionFile(id: string): string {
	return join(getPaths().sessionsDir, `${id}.json`);
}

function mtimeOf(file: string): number {
	return statSync(file).mtimeMs;
}

function sizeOf(file: string): number {
	return statSync(file).size;
}

function readDisk(file: string): string {
	return readFileSync(file, "utf8");
}

/** Title currently on disk, or null when the file is absent/unreadable. */
function titleOnDisk(file: string): string | null {
	try {
		if (!existsSync(file)) return null;
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		return typeof parsed?.session?.title === "string" ? parsed.session.title : null;
	} catch {
		return null;
	}
}

/**
 * True when `fn()` did NOT write: the file's mtime is untouched across the
 * call. The 20 ms sleep before the probe makes a real write visible (NTFS
 * stamps mtime with sub-millisecond resolution).
 */
async function writeWasSkipped(file: string, fn: () => void): Promise<boolean> {
	await sleep(20);
	const before = mtimeOf(file);
	fn();
	const after = mtimeOf(file);
	return after === before;
}

// ===========================================================================
// (a) NO STARVING — the max-interval cap WINS over every other pacing rule.
// ===========================================================================

describe("perf: persistence write pacing (src/store.ts)", () => {
	test("a writer that re-schedules faster than debounceMs is still written (maxWaitMs beats the debounce)", async () => {
		// debounceMs 60 / maxWaitMs 220 / sleep 5 ms: the separation is wide
		// enough that even on a loaded box (where a sleep can overshoot by tens of
		// ms) the trailing edge cannot win first, so the CAP is what lands the
		// write. A caller re-scheduling every 5 ms keeps pushing the trailing edge
		// forward forever - exactly the starvation the cap exists to prevent.
		setTempHome();
		const store = new Store({ debounceMs: 60, maxWaitMs: 220 });
		const id = "sess_cap_vs_debounce";
		const file = sessionFile(id);
		const s = makeSession(id, "seed");

		const start = Date.now();
		let schedules = 0;
		let landedTitle: string | null = null;
		// The cap fires at firstAt + 220 ms; 1500 ms is the (generous) ceiling.
		while (Date.now() - start < 1500) {
			s.session.title = `burst-${++schedules}`;
			store.saveSession(s);
			await sleep(5);
			const t = titleOnDisk(file);
			if (t !== null && t !== "seed") {
				landedTitle = t;
				break;
			}
		}

		// The write landed WHILE the burst was still running: the cap, not the
		// trailing edge, produced it. Floor of 3 schedules (not 4): on a loaded
		// box the very first sleep can still overshoot the debounce, so the loop
		// may legitimately break after a handful of iterations - never after one,
		// because one iteration means the trailing edge fired before the cap.
		expect(landedTitle).not.toBeNull();
		expect(schedules).toBeGreaterThanOrEqual(3);
		expect(Date.now() - start).toBeLessThan(1500);
		expect(titleOnDisk(file)).toBe(landedTitle);
		expect(landedTitle).not.toBe("seed");
	});

	test("the cap WINS over minWriteIntervalMs (a throttled, starving writer still lands within maxWaitMs)", async () => {
		// minWriteIntervalMs is 2000 ms and maxWaitMs is 200 ms, with
		// throttleAboveBytes: 0 so the throttle is definitely engaged for this
		// payload. After the seed write, a second write would normally be 2 s
		// away — the ruling is that the cap overrides it.
		setTempHome();
		const store = new Store({
			debounceMs: 10,
			maxWaitMs: 200,
			minWriteIntervalMs: 2000,
			throttleAboveBytes: 0,
		});
		const id = "sess_cap_vs_mininterval";
		const file = sessionFile(id);
		const s = makeSession(id, "v0");

		// Seed write: records the fingerprint + last-write time the throttle
		// measures from.
		store.saveSessionNow(s);
		expect(titleOnDisk(file)).toBe("v0");

		const start = Date.now();
		let schedules = 0;
		let landed = false;
		// If the throttle won, nothing would land until ~2000 ms. Ceiling: 1000.
		while (Date.now() - start < 1000) {
			s.session.title = `v${++schedules}`;
			store.saveSession(s);
			await sleep(20);
			const t = titleOnDisk(file);
			if (t !== null && t !== "v0") {
				landed = true;
				break;
			}
		}

		expect(landed).toBe(true);
		expect(schedules).toBeGreaterThan(2);
		// Strictly inside the 2000 ms min-interval: the cap won.
		expect(Date.now() - start).toBeLessThan(1500);
		// Coalescing still holds: the LAST payload is what reached the disk.
		expect(titleOnDisk(file)).toBe(`v${schedules}`);
	});

	// -----------------------------------------------------------------------
	// (b) IDENTICAL-PAYLOAD SKIP
	// -----------------------------------------------------------------------

	test("a byte-identical payload is not rewritten; one changed field is", async () => {
		setTempHome();
		const store = new Store();
		const id = "sess_identical_skip";
		const file = sessionFile(id);
		const s = makeSession(id, "identical");

		store.saveSessionNow(s);
		expect(existsSync(file)).toBe(true);
		expect(titleOnDisk(file)).toBe("identical");

		// Same object, same bytes → no rewrite at all.
		expect(await writeWasSkipped(file, () => store.saveSessionNow(s))).toBe(true);

		// A structural clone with identical content is also byte-identical, so
		// the skip is on the PAYLOAD, not on object identity.
		const clone = JSON.parse(JSON.stringify(s)) as PersistedSession;
		expect(await writeWasSkipped(file, () => store.saveSessionNow(clone))).toBe(true);

		// One changed field → a real rewrite.
		const changed = JSON.parse(JSON.stringify(s)) as PersistedSession;
		changed.session.title = "identical!";
		expect(await writeWasSkipped(file, () => store.saveSessionNow(changed))).toBe(false);
		expect(titleOnDisk(file)).toBe("identical!");

		// The NEW payload is now the fingerprint: re-saving it is a skip, while
		// re-saving the OLD one is a rewrite again.
		expect(await writeWasSkipped(file, () => store.saveSessionNow(changed))).toBe(true);
		expect(await writeWasSkipped(file, () => store.saveSessionNow(s))).toBe(false);
		expect(titleOnDisk(file)).toBe("identical");
	});

	test("the skip never lies: a file that vanished, was truncated, or went stale on disk IS rewritten", async () => {
		// These are the data-loss cases the on-disk re-check exists for. Skipping
		// on hash+length alone would leave a truncated or tampered file on disk
		// forever, because the memo would keep saying "already written".
		setTempHome();
		const store = new Store();
		const id = "sess_skip_must_rewrite";
		const file = sessionFile(id);
		const s = makeSession(id, "resilient");

		store.saveSessionNow(s);
		const full = readDisk(file);
		const fullSize = sizeOf(file);
		expect(fullSize).toBeGreaterThan(100);

		// 1. file removed underneath us → rebuilt with the full payload.
		rmSync(file, { force: true });
		expect(existsSync(file)).toBe(false);
		store.saveSessionNow(s);
		expect(readDisk(file)).toBe(full);

		// 2. file truncated to 0 bytes → repaired, not left empty.
		truncateSync(file, 0);
		expect(sizeOf(file)).toBe(0);
		store.saveSessionNow(s);
		expect(sizeOf(file)).toBe(fullSize);
		expect(readDisk(file)).toBe(full);

		// 3. file replaced by a stale copy (clearly older mtime than our write)
		//    → the guard refuses to trust the memo and rewrites.
		const stale = readDisk(file).replace("resilient", "TAMPERED!");
		writeFileSync(file, stale);
		utimesSync(file, new Date(2001, 0, 1), new Date(2001, 0, 1));
		store.saveSessionNow(s);
		expect(readDisk(file)).toBe(full);
		expect(titleOnDisk(file)).toBe("resilient");

		// And after all that repair the skip still works for a clean payload.
		expect(await writeWasSkipped(file, () => store.saveSessionNow(s))).toBe(true);
	});

	test("a FAILED write clears the recorded fingerprint, so the next save still writes", async () => {
		setTempHome();
		const store = new Store();
		const id = "sess_failed_write";
		const file = sessionFile(id);
		const a = makeSession(id, "A");
		const b = makeSession(id, "B");

		// 1. A lands, so the store now remembers A's fingerprint.
		store.saveSessionNow(a);
		expect(titleOnDisk(file)).toBe("A");
		const aBytes = readDisk(file);

		// 2. Make the write path fail: put a DIRECTORY where the file belongs so
		//    the atomic rename (and any direct-write fallback) cannot land.
		rmSync(file, { force: true });
		mkdirSync(file, { recursive: true });
		expect(() => store.saveSessionNow(b)).toThrow();

		// 3. Put back the exact bytes of A, with a FRESH mtime so the store's
		//    on-disk guard has no reason to distrust the file. Now the ONLY thing
		//    that can tell us the fingerprint was cleared is whether the store
		//    rewrites: had the stale A-fingerprint survived the failure, the
		//    store would skip and the mtime would not move.
		rmSync(file, { recursive: true, force: true });
		writeFileSync(file, aBytes);

		expect(await writeWasSkipped(file, () => store.saveSessionNow(a))).toBe(false);
		expect(titleOnDisk(file)).toBe("A");
	});

	test("deleteSession() cancels the pending timer AND clears the recorded fingerprint", async () => {
		setTempHome();
		const store = new Store({ debounceMs: 40 });
		const id = "sess_delete_clears";
		const file = sessionFile(id);
		const a = makeSession(id, "A");

		// The pending timer is cancelled: nothing lands after the delete.
		store.saveSessionNow(a);
		store.saveSession(makeSession(id, "pending"));
		store.deleteSession(id);
		await sleep(160);
		expect(existsSync(file)).toBe(false);

		// The fingerprint is cleared: rewrite A's bytes by hand (same bytes,
		// fresh mtime) and save A again. A surviving fingerprint would skip.
		store.saveSessionNow(a);
		store.deleteSession(id);
		expect(existsSync(file)).toBe(false);
		writeFileSync(file, JSON.stringify(a));

		expect(await writeWasSkipped(file, () => store.saveSessionNow(a))).toBe(false);
		expect(titleOnDisk(file)).toBe("A");
	});

	// -----------------------------------------------------------------------
	// THROTTLE — only BIG sessions, and the cap always wins.
	// -----------------------------------------------------------------------

	test("a big payload IS throttled inside minWriteIntervalMs, then lands", async () => {
		// The throttle's size gate is met (the payload is a few hundred bytes and
		// throttleAboveBytes is 200), so the second write really is deferred.
		setTempHome();
		const store = new Store({
			debounceMs: 10,
			minWriteIntervalMs: 400,
			maxWaitMs: 5000,
			throttleAboveBytes: 200,
		});
		const id = "sess_big_throttled";
		const file = sessionFile(id);
		const s = makeSession(id, "big-0");

		store.saveSessionNow(s);
		expect(sizeOf(file)).toBeGreaterThan(200); // gate is met
		expect(titleOnDisk(file)).toBe("big-0");

		// Change one field and schedule: the debounce fires at ~10 ms but the
		// write must be deferred to ~400 ms after the seed write.
		s.session.title = "big-1";
		store.saveSession(s);

		await sleep(120);
		// Still deferred: the throttle is doing its job (this is the whole point
		// of the pacing change — no write per log line on a large session).
		expect(titleOnDisk(file)).toBe("big-0");

		const start = Date.now();
		let landed = false;
		while (Date.now() - start < 1200) {
			if (titleOnDisk(file) === "big-1") {
				landed = true;
				break;
			}
			await sleep(15);
		}
		expect(landed).toBe(true);
		expect(titleOnDisk(file)).toBe("big-1");
	});

	test("small sessions are never throttled even when a caller opts into minWriteIntervalMs", async () => {
		// The size gate: a session whose last written payload was below
		// throttleAboveBytes keeps plain debounce pacing. This fail-safe is what
		// keeps the 10 persist:true runtime tests (and every test-sized session)
		// on HEAD behaviour.
		setTempHome();
		const store = new Store({ debounceMs: 10, minWriteIntervalMs: 10_000 });
		const id = "sess_small_not_throttled";
		const file = sessionFile(id);
		const s = makeSession(id, "small-0");

		store.saveSessionNow(s); // records a SMALL fingerprint
		expect(sizeOf(file)).toBeLessThan(4 * 1024 * 1024);
		expect(titleOnDisk(file)).toBe("small-0");

		const start = Date.now();
		s.session.title = "small-1";
		store.saveSession(s);
		let landed = false;
		// 10 000 ms of throttle would never land inside this window.
		while (Date.now() - start < 600) {
			if (titleOnDisk(file) === "small-1") {
				landed = true;
				break;
			}
			await sleep(10);
		}
		expect(landed).toBe(true);
		expect(Date.now() - start).toBeLessThan(600);
	});

	// -----------------------------------------------------------------------
	// (c) DEFAULT CHANGES NOTHING — `new Store({ debounceMs: 40 })` is HEAD.
	// -----------------------------------------------------------------------

	test("defaults change nothing: plain debounce pacing, no throttling (protects the persist:true runtime tests)", async () => {
		// TO ruling (c): with no new options, minWriteIntervalMs defaults to 0,
		// so the throttle branch is never entered and HEAD behaviour is exact.
		setTempHome();
		const store = new Store({ debounceMs: 40 });
		const id = "sess_defaults";
		const file = sessionFile(id);
		const s = makeSession(id, "first");

		// Seed write, then an identical write → skipped, still "first".
		store.saveSessionNow(s);
		expect(await writeWasSkipped(file, () => store.saveSessionNow(s))).toBe(true);
		expect(titleOnDisk(file)).toBe("first");

		// A burst of schedules faster than debounceMs coalesces to one write.
		const start = Date.now();
		for (let i = 1; i <= 5; i++) {
			s.session.title = `burst${i}`;
			store.saveSession(s);
			await sleep(15); // < debounceMs, so the trailing edge keeps moving
		}
		let landed = false;
		while (Date.now() - start < 700) {
			if (titleOnDisk(file) === "burst5") {
				landed = true;
				break;
			}
			await sleep(10);
		}
		expect(landed).toBe(true);

		// A fresh save after the burst is equally prompt: HEAD pacing is a plain
		// trailing-edge debounce (~debounceMs), not a throttle window.
		s.session.title = "after";
		const t1 = Date.now();
		store.saveSession(s);
		let landed2 = false;
		while (Date.now() - t1 < 400) {
			if (titleOnDisk(file) === "after") {
				landed2 = true;
				break;
			}
			await sleep(10);
		}
		expect(landed2).toBe(true);
		expect(titleOnDisk(file)).toBe("after");
	});

	test("flush() writes a pending payload immediately, bypassing the throttle", async () => {
		// `flush()` is the "write this to disk right now" escape hatch: it must
		// not be deferred by minWriteIntervalMs / maxWaitMs.
		setTempHome();
		const store = new Store({
			debounceMs: 10_000, // never fires on its own
			minWriteIntervalMs: 10_000,
			maxWaitMs: 10_000,
			throttleAboveBytes: 0,
		});
		const id = "sess_flush_bypass";
		const file = sessionFile(id);
		const s = makeSession(id, "flushed-0");

		store.saveSessionNow(s); // big fingerprint recorded
		s.session.title = "flushed-1";
		store.saveSession(s);
		await sleep(50);
		expect(titleOnDisk(file)).toBe("flushed-0"); // still pending

		await store.flush();
		expect(titleOnDisk(file)).toBe("flushed-1"); // immediate, not throttled
	});

	// -----------------------------------------------------------------------
	// LAZY PAYLOADS — the serialize is deferred to write time, which is WHY the
	// hot path got cheap. Same "one write per coalesced burst" contract, seen
	// from the provider's side.
	// -----------------------------------------------------------------------

	test("scheduleSession() produces the payload at WRITE time, once per write", async () => {
		setTempHome();
		const store = new Store({ debounceMs: 30 });
		const id = "sess_lazy_provider";
		const file = sessionFile(id);

		let serializes = 0;
		let title = "lazy-0";
		const provider = () => {
			serializes++;
			return makeSession(id, title);
		};

		// 5 hot schedules inside one debounce window: zero serializes yet, and
		// the provider's payload is the LIVE state at write time.
		for (let i = 0; i < 5; i++) {
			title = `lazy-${i}`;
			store.scheduleSession(id, provider);
			expect(serializes).toBe(0);
			expect(existsSync(file)).toBe(false);
		}

		const start = Date.now();
		while (Date.now() - start < 600 && serializes === 0) await sleep(10);
		expect(serializes).toBe(1);
		expect(titleOnDisk(file)).toBe("lazy-4");

		// No second serialize afterwards: the coalesced burst cost ONE payload.
		await sleep(120);
		expect(serializes).toBe(1);
	});

	test("scheduleSession() with a provider that returns null (or throws) at write time writes nothing", async () => {
		setTempHome();
		const store = new Store({ debounceMs: 20 });
		const id = "sess_lazy_null";
		const file = sessionFile(id);

		let calls = 0;
		store.scheduleSession(id, () => {
			calls++;
			return null;
		});
		await sleep(200);
		expect(calls).toBe(1);
		expect(existsSync(file)).toBe(false);

		// A throwing provider must never escape: a serialize failure while the
		// daemon is shutting down must not take the daemon down.
		store.scheduleSession(id, () => {
			throw new Error("provider boom");
		});
		await sleep(200);
		expect(existsSync(file)).toBe(false);
	});

	test("scheduleSession() rejects an unsafe session id and never writes outside sessionsDir", async () => {
		setTempHome();
		const store = new Store({ debounceMs: 10 });
		let calls = 0;
		const provider = () => {
			calls++;
			return null;
		};
		for (const bad of ["../escape", "..", "a/b", "a\\b", ""]) {
			store.scheduleSession(bad, provider);
		}
		await sleep(120);
		expect(calls).toBe(0);
	});

	// -----------------------------------------------------------------------
	// (e2) PACING IS DECIDED BEFORE THE PROVIDER RUNS — a deferred tick pays NO
	//      serialize, and the deferral timer must not hold the process open.
	//
	// `writeEntry` reads the RECORDED fingerprint (the byte size of the payload
	// known to be on disk) to decide whether to defer, and when it defers it
	// re-stores the ORIGINAL entry — provider closure included — instead of the
	// resolved payload. Pre-fix, resolveEntry() ran first, so a throttled big
	// session paid a full JSON.stringify on EVERY debounce tick that the
	// throttle then threw away (measured: 7 serializes for 2 writes).
	// -----------------------------------------------------------------------

	test("a deferred write does NOT serialize: the pacing decision runs before the provider", async () => {
		setTempHome();
		const store = new Store({
			debounceMs: 8,
			maxWaitMs: 6000,
			minWriteIntervalMs: 600,
			throttleAboveBytes: 200,
		});
		const id = "sess_defer_no_serialize";
		const file = sessionFile(id);

		// Seed a BIG fingerprint (above the throttle gate) with one real write.
		store.saveSessionNow(makeSession(id, "seed", "x".repeat(600)));
		expect(sizeOf(file)).toBeGreaterThan(200);
		expect(titleOnDisk(file)).toBe("seed");
		const afterSeed = store.stats();

		let serializes = 0;
		const provider = () => {
			serializes++;
			return makeSession(id, "later", "x".repeat(600));
		};

		// 8 ms debounce inside a 600 ms pacing window: the debounce fires and the
		// write is DEFERRED — and the provider must not have run at all.
		store.scheduleSession(id, provider);
		await sleep(120);
		expect(serializes).toBe(0);
		expect(store.stats().deferred).toBeGreaterThanOrEqual(1);
		expect(store.stats().writes).toBe(afterSeed.writes);
		expect(titleOnDisk(file)).toBe("seed");

		// Re-scheduling while the entry is parked (what a hot caller does on every
		// log line) still costs nothing: those ticks are coalesced away too.
		store.scheduleSession(id, provider);
		store.scheduleSession(id, provider);
		await sleep(40);
		expect(serializes).toBe(0);
		expect(store.stats().writes).toBe(afterSeed.writes);

		// The provider runs EXACTLY once — when the write actually lands.
		const start = Date.now();
		while (Date.now() - start < 2500 && serializes === 0) await sleep(5);
		expect(serializes).toBe(1);
		expect(titleOnDisk(file)).toBe("later");

		// ... and there is no second serialize afterwards.
		await sleep(120);
		expect(serializes).toBe(1);
		expect(store.stats().writes).toBe(afterSeed.writes + 1);
	});

	test("the deferral timer is unref'd: a process with a parked deferred write still exits promptly", async () => {
		// Asserted BEHAVIOURALLY in a child process, not by poking at bun's timer
		// object (whose shape is not a stable contract): the child opts into
		// pacing, leaves the deferral timer parked, never calls process.exit(),
		// and must still drain and exit far sooner than minWriteIntervalMs.
		// A ref'd deferral timer would hold the child open for the whole 8 s.
		// A control child holds a deliberately REF'D timer, proving the
		// measurement can see a ref'd timer at all.
		const home = setTempHome();
		const storePath = JSON.stringify(join(import.meta.dir, "..", "src", "store.ts"));
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
		env.INCEPTION_HOME = home;

		const run = async (script: string) => {
			const started = Date.now();
			const proc = Bun.spawn([process.execPath, "-e", script], {
				cwd: join(import.meta.dir, ".."),
				env,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout as ReadableStream).text(),
				new Response(proc.stderr as ReadableStream).text(),
				proc.exited,
			]);
			return { stdout, stderr, exitCode, elapsed: Date.now() - started };
		};

		// The child never exits explicitly: only the event loop can end it.
		const childScript = `
const { Store } = await import(${storePath});
const mk = (id, title, pad) => ({ version: 1, session: { id, title, cwd: "c", rootAgentId: "A1", createdAt: 1, updatedAt: 1 }, agents: [], wire: [{ role: "user", content: "x".repeat(pad) }] });
const store = new Store({ debounceMs: 5, maxWaitMs: 9000, minWriteIntervalMs: 8000, throttleAboveBytes: 1000 });
store.saveSessionNow(mk("sess_drain", "seed", 20000));
store.scheduleSession("sess_drain", () => mk("sess_drain", "later", 20000));
setTimeout(() => { console.log("parked deferred=" + store.stats().deferred); }, 60);
`;

		const drained = await run(childScript);
		expect(drained.stderr).toBe("");
		expect(drained.stdout).toContain("parked deferred=1");
		expect(drained.exitCode).toBe(0);
		expect(drained.elapsed).toBeLessThan(4000);

		// Control: a REF'D timer does hold the child open, so the drain bound above
		// is really measuring the event loop and not just process start-up cost.
		const control = await run(`setTimeout(() => { console.log("ref'd timer fired"); }, 700);`);
		expect(control.exitCode).toBe(0);
		expect(control.stdout).toContain("ref'd timer fired");
		expect(control.elapsed).toBeGreaterThanOrEqual(600);
	});

	// -----------------------------------------------------------------------
	// (e3) THE REORDER'S FAIL-SAFES — each one is a way the throttle could
	//      silently drop a transcript, so each gets its own pin.
	// -----------------------------------------------------------------------

	test("the FIRST write of a session is never deferred, even with a zero-byte throttle gate", async () => {
		// There is no recorded fingerprint yet, so the size gate cannot be met:
		// the very first payload must still be written on the plain debounce.
		setTempHome();
		const store = new Store({
			debounceMs: 10,
			maxWaitMs: 500,
			minWriteIntervalMs: 5000,
			throttleAboveBytes: 0,
		});
		const id = "sess_first_never_deferred";
		const file = sessionFile(id);

		let serializes = 0;
		store.scheduleSession(id, () => {
			serializes++;
			return makeSession(id, "first", "x".repeat(300));
		});
		await sleep(200);
		expect(serializes).toBe(1);
		expect(store.stats().deferred).toBe(0);
		expect(store.stats().writes).toBe(1);
		expect(titleOnDisk(file)).toBe("first");
	});

	test("a DEFERRED entry whose provider later returns null (session deleted) writes nothing", async () => {
		// The parked entry keeps the PROVIDER, not a resolved payload, so a session
		// deleted (or unreadable) while its write was deferred resolves to a no-op
		// instead of resurrecting a payload captured at schedule time.
		setTempHome();
		const store = new Store({
			debounceMs: 5,
			maxWaitMs: 6000,
			minWriteIntervalMs: 600,
			throttleAboveBytes: 200,
		});
		const id = "sess_deferred_gone";
		const file = sessionFile(id);

		store.saveSessionNow(makeSession(id, "seed", "x".repeat(600)));
		const afterSeed = store.stats();

		let serializes = 0;
		store.scheduleSession(id, () => {
			serializes++;
			return null;
		});
		await sleep(120);
		expect(store.stats().deferred).toBeGreaterThanOrEqual(1);
		expect(serializes).toBe(0); // deferred, so still not serialized

		// Resolve the parked entry: the provider reports the session is gone.
		await store.flush();
		expect(store.stats().writes).toBe(afterSeed.writes);
		expect(titleOnDisk(file)).toBe("seed");
	});


	// -----------------------------------------------------------------------
	// (f) THE CONTENT WITNESS — the skip guard is computed over BYTES on BOTH
	//     sides, and a same-size replacement on disk can never be skipped.
	//
	// These are the pins for a real defect: the witness was hashed over a
	// UTF-16 STRING window at write time but over a UTF-8-decoded BYTE window
	// at read time. For ANY payload with a multi-byte character straddling the
	// 16 KiB window edge the two hashes differed FOREVER, so the identical-
	// payload skip never fired and every save re-wrote the whole session.
	// An ascii-only payload has string length == byte length, so an ascii test
	// passes even with the bug — hence the non-ASCII cases below.
	// -----------------------------------------------------------------------

	/** A session whose serialized payload is comfortably past the 16 KiB window. */
	function bigSession(id: string, chunk: string, repeats: number): PersistedSession {
		const s = makeSession(id, "witness");
		const pad = chunk.repeat(repeats);
		s.agents[0]!.messages.push({ role: "user", content: pad });
		return s;
	}

	test("the identical-payload skip fires for a NON-ASCII payload larger than the witness window", async () => {
		// The boundary math must land a multi-byte character straddling byte
		// 16384: 3-byte chunks never divide 16384, and the JSON prefix is an
		// arbitrary number of bytes, so both fixtures below straddle it.
		setTempHome();
		const store = new Store();

		for (const [id, chunk, repeats] of [
			["sess_witness_cjk", "中文abc", 6000],
			["sess_witness_eacute", "éééé", 6000],
		] as Array<[string, string, number]>) {
			const file = sessionFile(id);
			const s = bigSession(id, chunk, repeats);
			const payload = JSON.stringify(s);

			// The test is only meaningful if the payload really is past the
			// 16 KiB witness window AND really is multi-byte on disk.
			expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(20 * 1024);
			expect(Buffer.byteLength(payload, "utf8")).toBeGreaterThan(payload.length);

			const w0 = store.stats().writes;
			const k0 = store.stats().skips;

			store.saveSessionNow(s);
			// The file on disk is the BYTE length of the payload, not its string
			// length — the read side of the witness compares bytes.
			expect(sizeOf(file)).toBe(Buffer.byteLength(payload, "utf8"));
			expect(readDisk(file)).toBe(payload);

			// Identical replay: MUST be a skip. This is the assertion that fails
			// when the witness hashes a string on one side and bytes on the other.
			store.saveSessionNow(s);
			expect(store.stats().writes - w0).toBe(1);
			expect(store.stats().skips - k0).toBe(1);

			// A structural clone (identical bytes, different object) skips too.
			store.saveSessionNow(JSON.parse(payload) as PersistedSession);
			expect(store.stats().writes - w0).toBe(1);
			expect(store.stats().skips - k0).toBe(2);
		}
	});

	test("a same-BYTE-length external replacement on disk is never skipped", async () => {
		// mtime is deliberately NOT consulted by the guard, so a tampered file
		// with a fresh mtime is the interesting case: only the content witness
		// can catch it. The replacement has the SAME byte length and only a
		// character in the head window differs.
		setTempHome();
		const store = new Store();
		const id = "sess_witness_samesize";
		const file = sessionFile(id);
		const s = bigSession(id, "中文abc", 3000);

		store.saveSessionNow(s);
		const good = readDisk(file);
		const tampered = good.replace("中文abc", "中文abz");
		expect(tampered).not.toBe(good);
		expect(Buffer.byteLength(tampered, "utf8")).toBe(Buffer.byteLength(good, "utf8"));
		writeFileSync(file, tampered);

		const w0 = store.stats().writes;
		const k0 = store.stats().skips;
		store.saveSessionNow(s);
		expect(store.stats().writes - w0).toBe(1); // re-issued
		expect(store.stats().skips - k0).toBe(0);
		expect(readDisk(file)).toBe(good); // the corrupted bytes are gone
	});

	test("a truncated payload file is rewritten, and the skip resumes afterwards", async () => {
		setTempHome();
		const store = new Store();
		const id = "sess_witness_truncate";
		const file = sessionFile(id);
		const s = bigSession(id, "日本語—", 2000);

		store.saveSessionNow(s);
		const good = readDisk(file);
		const goodSize = sizeOf(file);

		// Truncated to a prefix that still parses as neither a session nor the
		// recorded witness → the guard must refuse the memo.
		truncateSync(file, Math.floor(goodSize / 2));
		const w0 = store.stats().writes;
		store.saveSessionNow(s);
		expect(store.stats().writes - w0).toBe(1);
		expect(sizeOf(file)).toBe(goodSize);
		expect(readDisk(file)).toBe(good);

		// ...and once the bytes are whole again the skip works.
		const k0 = store.stats().skips;
		store.saveSessionNow(s);
		expect(store.stats().skips - k0).toBe(1);
	});

	test("a parked/rewound mtime with INTACT bytes does not defeat the skip", async () => {
		// mtime is not evidence of anything any more: archive restores and
		// file copies rewind it. The bytes decide.
		setTempHome();
		const store = new Store();
		const id = "sess_witness_mtime";
		const file = sessionFile(id);
		const s = bigSession(id, "中文abc", 1500);

		store.saveSessionNow(s);
		const old = new Date(2001, 0, 1);
		utimesSync(file, old, old);

		const w0 = store.stats().writes;
		const k0 = store.stats().skips;
		store.saveSessionNow(s);
		expect(store.stats().writes - w0).toBe(0);
		expect(store.stats().skips - k0).toBe(1);
	});

	test("a deleted payload file is always rewritten (the memo is not a licence to lose data)", async () => {
		setTempHome();
		const store = new Store();
		const id = "sess_witness_deleted";
		const file = sessionFile(id);
		const s = bigSession(id, "中文abc", 1500);

		store.saveSessionNow(s);
		const good = readDisk(file);
		rmSync(file, { force: true });

		const w0 = store.stats().writes;
		store.saveSessionNow(s);
		expect(store.stats().writes - w0).toBe(1);
		expect(readDisk(file)).toBe(good);
	});
});
