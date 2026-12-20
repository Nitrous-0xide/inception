import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readKeepAwakeConfig } from "../src/config";
import * as keepawake from "../src/keepawake";
import {
	ES_CONTINUOUS,
	ES_DISPLAY_REQUIRED,
	ES_SYSTEM_REQUIRED,
	KEEP_AWAKE_ENV,
	KEEP_AWAKE_RELEASE_FLAGS,
	KEEP_AWAKE_SET_FLAGS,
	acquireKeepAwake,
	configKeepAwakeMode,
	isKeepAwakeHeld,
	keepAwakeEnvMode,
	keepAwakeRelease,
	keepAwakeRequest,
	releaseKeepAwake,
	resolveKeepAwake,
} from "../src/keepawake";

// ---------------------------------------------------------------------------
// R8 keep-awake. NOTHING in this file invokes the real Win32 API: the FFI
// call is behind the injectable `io.call(flags)` seam, and every effectful
// test passes a fake. No test shells out to `powercfg` either (it needs
// admin). The real call was verified by hand — see the module docstring.
// ---------------------------------------------------------------------------

/** A recording fake for `io.call`: captures the flag word, answers `prev`. */
function fakeCall(answer: number = ES_CONTINUOUS) {
	const calls: number[] = [];
	return {
		calls,
		call(flags: number): number {
			calls.push(flags);
			return answer;
		},
	};
}

/**
 * A fake that throws. Typed as the interface's `call` and stashed on an
 * object literal, so the TS "function always throws" narrowing does not turn
 * the module's own try/catch into unreachable code.
 */
function throwingIo(platform: NodeJS.Platform = "win32") {
	const io: { platform: NodeJS.Platform; call: (flags: number) => number } = {
		platform,
		call: (_flags: number): number => {
			throw new Error("kernel32 exploded");
		},
	};
	return io;
}

// Every effectful test starts and ends with nothing held, so no held-state
// can leak from one test into the next.
beforeEach(() => {
	releaseKeepAwake();
});
afterEach(() => {
	releaseKeepAwake();
});

// ---------------------------------------------------------------------------
// 1. The constants are the Win32 ones
// ---------------------------------------------------------------------------

describe("keep-awake constants", () => {
	test("the env var name and the ES_* bits are the Win32 values", () => {
		expect(KEEP_AWAKE_ENV).toBe("INCEPTION_KEEP_AWAKE");
		expect(ES_CONTINUOUS).toBe(0x80000000);
		expect(ES_SYSTEM_REQUIRED).toBe(0x1);
		expect(ES_DISPLAY_REQUIRED).toBe(0x2);
	});

	test("SET word = ES_CONTINUOUS|ES_SYSTEM_REQUIRED|ES_DISPLAY_REQUIRED = 0x80000003", () => {
		expect(KEEP_AWAKE_SET_FLAGS).toBe(0x80000003);
		expect(KEEP_AWAKE_SET_FLAGS).toBe(2147483651);
		expect(KEEP_AWAKE_SET_FLAGS).toBe((ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) >>> 0);
	});

	test("RELEASE word = ES_CONTINUOUS alone = 0x80000000", () => {
		expect(KEEP_AWAKE_RELEASE_FLAGS).toBe(0x80000000);
		expect(KEEP_AWAKE_RELEASE_FLAGS).toBe(2147483648);
		expect(KEEP_AWAKE_RELEASE_FLAGS).toBe(ES_CONTINUOUS >>> 0);
	});

	test("both words are unsigned 32-bit and differ exactly in the two REQUIRED bits", () => {
		expect(KEEP_AWAKE_SET_FLAGS >>> 0).toBe(KEEP_AWAKE_SET_FLAGS);
		expect(KEEP_AWAKE_RELEASE_FLAGS >>> 0).toBe(KEEP_AWAKE_RELEASE_FLAGS);
		expect(KEEP_AWAKE_SET_FLAGS & ~KEEP_AWAKE_RELEASE_FLAGS).toBe(
			ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED,
		);
	});
});

// ---------------------------------------------------------------------------
// 2. The pure word-parsers (mirroring the graphicsEnabled table)
// ---------------------------------------------------------------------------

describe("keepAwakeEnvMode", () => {
	test("falsy words → off, truthy words → on, everything else → auto", () => {
		expect(keepAwakeEnvMode({})).toBe("auto");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "0" })).toBe("off");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "off" })).toBe("off");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "no" })).toBe("off");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "none" })).toBe("off");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "false" })).toBe("off");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "1" })).toBe("on");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "on" })).toBe("on");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "yes" })).toBe("on");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "true" })).toBe("on");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: " OFF " })).toBe("off");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: " YES " })).toBe("on");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "" })).toBe("auto");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "maybe" })).toBe("auto");
		// "force" is a graphics word, not a keep-awake word.
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: "force" })).toBe("auto");
		expect(keepAwakeEnvMode({ INCEPTION_KEEP_AWAKE: undefined })).toBe("auto");
		// Another variable does not leak in.
		expect(keepAwakeEnvMode({ INCEPTION_GRAPHICS: "off" })).toBe("auto");
	});
});

describe("configKeepAwakeMode", () => {
	test("JSON booleans and the same words as the env var", () => {
		expect(configKeepAwakeMode(true)).toBe("on");
		expect(configKeepAwakeMode(false)).toBe("off");
		expect(configKeepAwakeMode("off")).toBe("off");
		expect(configKeepAwakeMode("no")).toBe("off");
		expect(configKeepAwakeMode("none")).toBe("off");
		expect(configKeepAwakeMode("false")).toBe("off");
		expect(configKeepAwakeMode("0")).toBe("off");
		expect(configKeepAwakeMode("on")).toBe("on");
		expect(configKeepAwakeMode("yes")).toBe("on");
		expect(configKeepAwakeMode("true")).toBe("on");
		expect(configKeepAwakeMode("1")).toBe("on");
		expect(configKeepAwakeMode("  OFF  ")).toBe("off");
		// Anything unrecognised means "absent" → the default (ON).
		expect(configKeepAwakeMode(undefined)).toBe("auto");
		expect(configKeepAwakeMode(null)).toBe("auto");
		expect(configKeepAwakeMode(0)).toBe("auto");
		expect(configKeepAwakeMode(1)).toBe("auto");
		expect(configKeepAwakeMode({})).toBe("auto");
		expect(configKeepAwakeMode("maybe")).toBe("auto");
	});
});

// ---------------------------------------------------------------------------
// 3. The decision table — env > config > default ON, platform gate first
// ---------------------------------------------------------------------------

describe("resolveKeepAwake", () => {
	test("default is ON on win32 (no env, no config)", () => {
		expect(resolveKeepAwake({}, undefined, "win32")).toBe(true);
		expect(resolveKeepAwake({}, "auto", "win32")).toBe(true);
		expect(resolveKeepAwake({}, "maybe", "win32")).toBe(true);
	});

	test("falsy env words win over everything, including a true config", () => {
		for (const word of ["0", "off", "no", "none", "false", " OFF "]) {
			const env = { INCEPTION_KEEP_AWAKE: word };
			expect(resolveKeepAwake(env, undefined, "win32")).toBe(false);
			expect(resolveKeepAwake(env, true, "win32")).toBe(false);
			expect(resolveKeepAwake(env, "on", "win32")).toBe(false);
		}
	});

	test("truthy env words win over a false config", () => {
		for (const word of ["1", "on", "yes", "true", " YES "]) {
			const env = { INCEPTION_KEEP_AWAKE: word };
			expect(resolveKeepAwake(env, undefined, "win32")).toBe(true);
			expect(resolveKeepAwake(env, false, "win32")).toBe(true);
			expect(resolveKeepAwake(env, "off", "win32")).toBe(true);
		}
	});

	test("a word the env does not recognise falls through to the config key", () => {
		expect(resolveKeepAwake({ INCEPTION_KEEP_AWAKE: "maybe" }, false, "win32")).toBe(false);
		expect(resolveKeepAwake({ INCEPTION_KEEP_AWAKE: "maybe" }, true, "win32")).toBe(true);
		expect(resolveKeepAwake({ INCEPTION_KEEP_AWAKE: "" }, false, "win32")).toBe(false);
	});

	test("with the env absent, the config key decides", () => {
		expect(resolveKeepAwake({}, false, "win32")).toBe(false);
		expect(resolveKeepAwake({}, "off", "win32")).toBe(false);
		expect(resolveKeepAwake({}, "no", "win32")).toBe(false);
		expect(resolveKeepAwake({}, "0", "win32")).toBe(false);
		expect(resolveKeepAwake({}, true, "win32")).toBe(true);
		expect(resolveKeepAwake({}, "on", "win32")).toBe(true);
		expect(resolveKeepAwake({}, "1", "win32")).toBe(true);
	});

	test("non-win32 is ALWAYS false — the platform gate runs before env and config", () => {
		expect(resolveKeepAwake({}, undefined, "darwin")).toBe(false);
		expect(resolveKeepAwake({}, true, "darwin")).toBe(false);
		expect(resolveKeepAwake({ INCEPTION_KEEP_AWAKE: "1" }, true, "darwin")).toBe(false);
		expect(resolveKeepAwake({ INCEPTION_KEEP_AWAKE: "on" }, "on", "linux")).toBe(false);
		expect(resolveKeepAwake({}, true, "freebsd")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 4. The effectful seam — flags, idempotence, failure and throw safety
// ---------------------------------------------------------------------------

describe("keepAwakeRequest / keepAwakeRelease with a fake io", () => {
	test("request hands SetThreadExecutionState the SET word (0x80000003)", () => {
		const io = fakeCall();
		expect(keepAwakeRequest({ platform: "win32", call: io.call })).toBe(true);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS]);
		expect(isKeepAwakeHeld()).toBe(true);
		expect(keepAwakeRelease({ platform: "win32", call: io.call })).toBe(true);
	});

	test("release hands it ES_CONTINUOUS alone (0x80000000) and clears held", () => {
		const io = fakeCall();
		keepAwakeRequest({ platform: "win32", call: io.call });
		expect(keepAwakeRelease({ platform: "win32", call: io.call })).toBe(true);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS, KEEP_AWAKE_RELEASE_FLAGS]);
		expect(isKeepAwakeHeld()).toBe(false);
	});

	test("a second request is a no-op: no second FFI call, still held", () => {
		const io = fakeCall();
		expect(keepAwakeRequest({ platform: "win32", call: io.call })).toBe(true);
		expect(keepAwakeRequest({ platform: "win32", call: io.call })).toBe(true);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS]);
		expect(isKeepAwakeHeld()).toBe(true);
	});

	test("release is idempotent: nothing held → NO call at all", () => {
		const io = fakeCall();
		expect(isKeepAwakeHeld()).toBe(false);
		expect(keepAwakeRelease({ platform: "win32", call: io.call })).toBe(false);
		expect(io.calls).toEqual([]);

		// Held → released → released again: exactly two calls total.
		keepAwakeRequest({ platform: "win32", call: io.call });
		expect(keepAwakeRelease({ platform: "win32", call: io.call })).toBe(true);
		expect(keepAwakeRelease({ platform: "win32", call: io.call })).toBe(false);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS, KEEP_AWAKE_RELEASE_FLAGS]);
		expect(isKeepAwakeHeld()).toBe(false);
	});

	test("a failing call (return 0) is reported false and leaves nothing held", () => {
		const io = fakeCall(0);
		expect(keepAwakeRequest({ platform: "win32", call: io.call })).toBe(false);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS]);
		expect(isKeepAwakeHeld()).toBe(false);
		// Nothing was acquired, so a release makes no call.
		expect(keepAwakeRelease({ platform: "win32", call: io.call })).toBe(false);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS]);
	});

	test("a throwing io.call is swallowed: request false, release false, nothing held", () => {
		expect(keepAwakeRequest(throwingIo())).toBe(false);
		expect(isKeepAwakeHeld()).toBe(false);

		// And on the way out: a hold that was taken can still be released even
		// when the injected call throws — the module must not stay "held".
		const ok = fakeCall();
		expect(keepAwakeRequest({ platform: "win32", call: ok.call })).toBe(true);
		expect(keepAwakeRelease(throwingIo())).toBe(true);
		expect(isKeepAwakeHeld()).toBe(false);
	});

	test("non-win32 never calls the seam at all — the gate precedes the FFI", () => {
		const io = fakeCall();
		expect(keepAwakeRequest({ platform: "darwin", call: io.call })).toBe(false);
		expect(keepAwakeRequest({ platform: "linux", call: io.call })).toBe(false);
		expect(io.calls).toEqual([]);
		expect(isKeepAwakeHeld()).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 5. acquireKeepAwake / releaseKeepAwake — the two calls the TUI makes
// ---------------------------------------------------------------------------

describe("acquireKeepAwake / releaseKeepAwake", () => {
	test("INCEPTION_KEEP_AWAKE=off → never acquires, no FFI call", () => {
		const io = fakeCall();
		const held = acquireKeepAwake(
			{ INCEPTION_KEEP_AWAKE: "off" },
			true, // a true config cannot override the env word
			{ platform: "win32", call: io.call },
		);
		expect(held).toBe(false);
		expect(io.calls).toEqual([]);
		expect(isKeepAwakeHeld()).toBe(false);
	});

	test("default ON: an empty env and undefined config → acquires with the SET word", () => {
		const io = fakeCall();
		const held = acquireKeepAwake({}, undefined, { platform: "win32", call: io.call });
		expect(held).toBe(true);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS]);
		expect(isKeepAwakeHeld()).toBe(true);
		expect(releaseKeepAwake({ platform: "win32", call: io.call })).toBe(true);
		expect(isKeepAwakeHeld()).toBe(false);
	});

	test("config keepAwake:false turns it off when the env is silent", () => {
		const io = fakeCall();
		expect(acquireKeepAwake({}, false, { platform: "win32", call: io.call })).toBe(false);
		expect(io.calls).toEqual([]);
		expect(isKeepAwakeHeld()).toBe(false);
	});

	test("non-win32 acquire is a no-op", () => {
		const io = fakeCall();
		expect(acquireKeepAwake({}, true, { platform: "darwin", call: io.call })).toBe(false);
		expect(io.calls).toEqual([]);
	});

	test("releaseKeepAwake is idempotent and safe with no io", () => {
		// Nothing held: no call, false, and it does not touch kernel32.
		expect(releaseKeepAwake({})).toBe(false);
		expect(isKeepAwakeHeld()).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// 6. Zero per-tick cost — this module has no hook of any kind
// ---------------------------------------------------------------------------

describe("no per-tick involvement", () => {
	test("the module exports no tick / render / frame / interval hook", () => {
		const names = Object.keys(keepawake);
		// The whole surface is constants + the pure resolvers + acquire/release.
		expect(names.sort()).toEqual(
			[
				"ES_CONTINUOUS",
				"ES_DISPLAY_REQUIRED",
				"ES_SYSTEM_REQUIRED",
				"KEEP_AWAKE_ENV",
				"KEEP_AWAKE_RELEASE_FLAGS",
				"KEEP_AWAKE_SET_FLAGS",
				"acquireKeepAwake",
				"configKeepAwakeMode",
				"isKeepAwakeHeld",
				"keepAwakeEnvMode",
				"keepAwakeRelease",
				"keepAwakeRequest",
				"releaseKeepAwake",
				"resolveKeepAwake",
			].sort(),
		);
		for (const bad of ["tick", "onTick", "renderFrame", "frame", "interval", "onExit", "setup"]) {
			expect(names.some((n) => n.toLowerCase().includes(bad))).toBe(false);
		}
	});

	test("every export is data or a function — no timers, no objects with a tick method", () => {
		for (const [name, value] of Object.entries(keepawake)) {
			const kind = typeof value;
			expect(["function", "number", "string"]).toContain(kind);
			if (name === "KEEP_AWAKE_ENV") expect(kind).toBe("string");
			else if (kind !== "function") expect(kind).toBe("number");
		}
	});

	test("naming a request/release pair takes exactly 2 FFI calls — the whole feature", () => {
		// Setup at start, one release at exit. Nothing in between.
		const io = fakeCall();
		keepAwakeRequest({ platform: "win32", call: io.call });
		// ... a whole TUI session could run here: the module is never called again.
		keepAwakeRelease({ platform: "win32", call: io.call });
		expect(io.calls.length).toBe(2);
		expect(io.calls).toEqual([KEEP_AWAKE_SET_FLAGS, KEEP_AWAKE_RELEASE_FLAGS]);
	});
});

// ---------------------------------------------------------------------------
// 7. The config key: readKeepAwakeConfig reads `keepAwake` beside `graphics`
// ---------------------------------------------------------------------------

describe("readKeepAwakeConfig", () => {
	let home: string;
	const prevHome = process.env.INCEPTION_HOME;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "inception-keepawake-test-"));
		process.env.INCEPTION_HOME = home;
	});

	afterEach(() => {
		if (prevHome === undefined) delete process.env.INCEPTION_HOME;
		else process.env.INCEPTION_HOME = prevHome;
		try {
			rmSync(home, { recursive: true, force: true });
		} catch {
			// ignore
		}
	});

	test("undefined when there is no config.json at all", () => {
		expect(readKeepAwakeConfig()).toBeUndefined();
	});

	test("reads the keepAwake key out of config.json (boolean or word)", () => {
		writeFileSync(join(home, "config.json"), JSON.stringify({ keepAwake: false }), "utf8");
		expect(readKeepAwakeConfig()).toBe(false);
		writeFileSync(join(home, "config.json"), JSON.stringify({ keepAwake: "off" }), "utf8");
		expect(readKeepAwakeConfig()).toBe("off");
		writeFileSync(join(home, "config.json"), JSON.stringify({ keepAwake: true }), "utf8");
		expect(readKeepAwakeConfig()).toBe(true);
	});

	test("a config with only other keys reads as undefined (absent → default ON)", () => {
		writeFileSync(join(home, "config.json"), JSON.stringify({ maxAgents: 4, graphics: "off" }), "utf8");
		expect(readKeepAwakeConfig()).toBeUndefined();
		// and the decision from an absent key is ON
		expect(resolveKeepAwake({}, readKeepAwakeConfig(), "win32")).toBe(true);
	});

	test("a corrupt config.json does not throw — it reads as absent", () => {
		writeFileSync(join(home, "config.json"), "{not json", "utf8");
		expect(readKeepAwakeConfig()).toBeUndefined();
	});
});
