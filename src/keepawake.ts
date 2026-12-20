/**
 * Keep the machine awake for as long as the interactive TUI is open (R8).
 *
 * `SetThreadExecutionState` (kernel32.dll) is asked for
 * `ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED`, so Windows does
 * not idle-sleep and does not blank the screen while the CLI is in use. On
 * exit the request is cleared with `ES_CONTINUOUS` alone. That is ALL this
 * module does: one call at TUI start, one call at exit, and nothing at all in
 * between — no timer, no tick hook, no render hook, no per-frame work.
 *
 * Design constraints (all deliberate):
 *
 *   - **No dependency.** `bun:ffi` is built into bun and kernel32.dll is part
 *     of Windows; there is no npm package, no koffi, no helper process, no
 *     registry key and **no `powercfg /change`** (that would permanently
 *     mutate the user's power plan). The dlopen survives `bun build --compile`.
 *   - **Windows only.** On darwin/linux the platform gate returns before any
 *     dlopen, and the whole module never throws: every entry point answers
 *     `false` on failure.
 *   - **Per-thread, so no orphan.** The request belongs to the calling OS
 *     thread and is dropped by the OS when the thread exits, so a hard kill
 *     cannot leave the machine awake forever. The explicit release below is
 *     cheap and makes the intent testable, not load-bearing.
 *   - **Kill-switch mirroring the graphics feature.** `INCEPTION_KEEP_AWAKE`
 *     (env) beats the `keepAwake` config key, which beats the default — and
 *     the default is ON for the interactive TUI. PRECEDENCE: env > config >
 *     default on. `0|off|no|none|false` disables, `1|on|yes|true` enables.
 *   - **Interactive TUI only.** The request is taken inside `runTui` (never in
 *     cli.ts / daemon.ts / at module scope), so one-shot print and the
 *     background daemon never acquire it.
 *   - **Testable without touching Windows.** Decision logic is pure
 *     (`resolveKeepAwake`), and the effectful half takes an injectable
 *     `io.call(flags)` seam so tests pin the flag words without ever invoking
 *     the real API or shelling out to `powercfg`.
 *
 * Reference: `C:\Users\elliot\recon-keepawake.md` (empirically verified on
 * this box: dlopen ok, SET returns the previous state, and a fresh
 * `CallNtPowerInformation(16)` read-back shows 0x00000003 while held and back
 * to 0x00000000 after the release — all un-elevated, also from a compiled exe).
 */

import { dlopen, FFIType } from "bun:ffi";
import { readKeepAwakeConfig } from "./config";

// ---------------------------------------------------------------------------
// Constants (Win32 winbase.h — verified)
// ---------------------------------------------------------------------------

/** Environment variable that force-enables / force-disables keep-awake. */
export const KEEP_AWAKE_ENV = "INCEPTION_KEEP_AWAKE";

/** ES_CONTINUOUS — keep the request in force until the next call. */
export const ES_CONTINUOUS = 0x80000000;
/** ES_SYSTEM_REQUIRED — no idle sleep. */
export const ES_SYSTEM_REQUIRED = 0x00000001;
/** ES_DISPLAY_REQUIRED — the display does not turn off from idle. */
export const ES_DISPLAY_REQUIRED = 0x00000002;

/**
 * The word handed to `SetThreadExecutionState` to ACQUIRE:
 * `ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED` = `0x80000003`.
 * (`>>> 0` re-signs the JS 32-bit bitwise result back into a u32 literal.)
 */
export const KEEP_AWAKE_SET_FLAGS = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED) >>> 0;

/**
 * The word handed to `SetThreadExecutionState` to RELEASE: `ES_CONTINUOUS`
 * alone = `0x80000000`, which clears both REQUIRED bits for this thread.
 */
export const KEEP_AWAKE_RELEASE_FLAGS = ES_CONTINUOUS >>> 0;

// ---------------------------------------------------------------------------
// 1. Pure decision logic — no FFI, no `process`, no config read
// ---------------------------------------------------------------------------

/** Tri-state of the `INCEPTION_KEEP_AWAKE` override, like `GraphicsMode`. */
export type KeepAwakeMode = "on" | "off" | "auto";

const OFF_WORDS = new Set(["0", "off", "no", "none", "false"]);
const ON_WORDS = new Set(["1", "on", "yes", "true"]);

/**
 * Read the `INCEPTION_KEEP_AWAKE` tri-state out of an env map.
 *
 *   `0|off|no|none|false` → "off"
 *   `1|on|yes|true`       → "on"
 *   anything else         → "auto" (fall through to the config key → default)
 *
 * Trimmed and case-insensitive, exactly like `graphicsEnabled`.
 */
export function keepAwakeEnvMode(env: Record<string, string | undefined>): KeepAwakeMode {
	const raw = String(env?.[KEEP_AWAKE_ENV] ?? "")
		.trim()
		.toLowerCase();
	if (OFF_WORDS.has(raw)) return "off";
	if (ON_WORDS.has(raw)) return "on";
	return "auto";
}

/**
 * Normalise the `keepAwake` config value. A JSON boolean is accepted for
 * convenience (`true` → "on", `false` → "off"), plus the same words the env
 * var takes. Anything unrecognised → "auto" (i.e. absent → default ON).
 */
export function configKeepAwakeMode(value: unknown): KeepAwakeMode {
	if (value === true) return "on";
	if (value === false) return "off";
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (OFF_WORDS.has(raw)) return "off";
	if (ON_WORDS.has(raw)) return "on";
	return "auto";
}

/**
 * THE decision. Pure and total — never throws, never reads `process`.
 *
 * Order matters: the PLATFORM gate is first, so a keep-awake request on
 * darwin/linux is always false no matter what env/config says (there is no
 * `SetThreadExecutionState` to call).
 *
 * PRECEDENCE: env > config > default ON.
 */
export function resolveKeepAwake(
	env: Record<string, string | undefined>,
	configValue?: unknown,
	platform: NodeJS.Platform = process.platform,
): boolean {
	try {
		if (platform !== "win32") return false;
		const fromEnv = keepAwakeEnvMode(env);
		if (fromEnv !== "auto") return fromEnv === "on";
		const fromConfig = configKeepAwakeMode(configValue);
		if (fromConfig !== "auto") return fromConfig === "on";
		return true; // the default: ON while the interactive TUI is open
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// 2. The effectful half — injectable so tests never touch kernel32
// ---------------------------------------------------------------------------

/**
 * Test seam, mirroring `GraphicsProbeIO` in ./tui: `call(flags)` replaces the
 * FFI call and `platform` replaces `process.platform`.
 *
 * `call` receives the raw u32 flag word and returns the previous execution
 * state (0 = the Win32 call FAILED).
 */
export interface KeepAwakeIo {
	platform?: NodeJS.Platform;
	call?: (flags: number) => number;
}

/** Lazily dlopen kernel32.dll. Never called anywhere but `realCall`. */
function openKernel32() {
	return dlopen("kernel32.dll", {
		SetThreadExecutionState: {
			args: [FFIType.u32],
			returns: FFIType.u32,
		},
	});
}

type Kernel32Library = ReturnType<typeof openKernel32>;

/** Handle held between the request and the release; null when not loaded. */
let kernel32: Kernel32Library | null = null;

/**
 * The real Win32 call. `dlopen` happens on FIRST use, never at module scope,
 * so merely importing this module has no side effect at all.
 */
function realCall(flags: number): number {
	if (!kernel32) kernel32 = openKernel32();
	return kernel32.symbols.SetThreadExecutionState(flags);
}

/** True while this process holds a keep-awake request. */
let held = false;

/** Whether this process currently holds a keep-awake request. */
export function isKeepAwakeHeld(): boolean {
	return held;
}

/**
 * Ask Windows to stay awake for this thread. Returns true when the request is
 * (now) held: already held → true with no second call; off-Windows, a failing
 * call (return 0) or any throw → false. Never throws.
 */
export function keepAwakeRequest(io: KeepAwakeIo = {}): boolean {
	try {
		if (held) return true;
		const platform = io.platform ?? process.platform;
		if (platform !== "win32") return false;
		const call = io.call ?? realCall;
		const prev = call(KEEP_AWAKE_SET_FLAGS);
		// The Win32 return is the thread's PREVIOUS state; 0 means it failed.
		if (typeof prev !== "number" || prev === 0) return false;
		held = true;
		return true;
	} catch {
		return false;
	}
}

/**
 * Drop the request (ES_CONTINUOUS alone) and unload kernel32. Idempotent:
 * when nothing is held it makes NO call and returns false. Never throws.
 */
export function keepAwakeRelease(io: KeepAwakeIo = {}): boolean {
	try {
		if (!held) return false;
		// Cleared BEFORE the OS call so a throw cannot leave the module
		// convinced it still holds a request.
		held = false;
		const platform = io.platform ?? process.platform;
		if (platform !== "win32") return false;
		if (io.call) {
			try {
				io.call(KEEP_AWAKE_RELEASE_FLAGS);
			} catch {
				// ignore — an injected fake must not be able to break teardown
			}
			return true;
		}
		try {
			realCall(KEEP_AWAKE_RELEASE_FLAGS);
		} catch {
			// ignore — the request is per-thread and dies with the thread anyway
		}
		const lib = kernel32;
		kernel32 = null;
		try {
			lib?.close();
		} catch {
			// ignore
		}
		return true;
	} catch {
		return false;
	}
}

// ---------------------------------------------------------------------------
// 3. The two calls the TUI makes — resolve, then act
// ---------------------------------------------------------------------------

function processEnv(): Record<string, string | undefined> {
	return process.env as unknown as Record<string, string | undefined>;
}

/**
 * `runTui` calls this once, right after `probeGraphicsCapability()`. Resolves
 * the kill-switch (env > config > default ON) and, when enabled, takes the
 * request. Returns true when the request is held. Never throws.
 *
 * The env kill-switch is checked BEFORE config.json is read, so an explicit
 * `INCEPTION_KEEP_AWAKE=off` costs no disk I/O at all.
 *
 * `configValue === undefined` means "read the `keepAwake` key from
 * config.json" — the same convention as `io.configGraphics` in
 * `probeGraphicsCapability`.
 */
export function acquireKeepAwake(
	env: Record<string, string | undefined> = processEnv(),
	configValue?: unknown,
	io: KeepAwakeIo = {},
): boolean {
	try {
		const platform = io.platform ?? process.platform;
		if (platform !== "win32") return false;
		let cfg = configValue;
		if (cfg === undefined && keepAwakeEnvMode(env) === "auto") cfg = readKeepAwakeConfig();
		if (!resolveKeepAwake(env, cfg, platform)) return false;
		return keepAwakeRequest(io);
	} catch {
		return false;
	}
}

/**
 * The teardown half. `cleanup()` and the synchronous `process.on("exit")`
 * handler both call it; the second call is a no-op. Never throws.
 */
export function releaseKeepAwake(io: KeepAwakeIo = {}): boolean {
	try {
		return keepAwakeRelease(io);
	} catch {
		return false;
	}
}
