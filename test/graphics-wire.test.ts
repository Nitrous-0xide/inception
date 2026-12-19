import { afterEach, describe, expect, test } from "bun:test";
import { configGraphicsMode } from "../src/config";
import { DEFAULT_CELL, type GraphicsProtocol } from "../src/graphics";
import {
	GRAPHICS_PROBE_QUERIES,
	GRAPHICS_PROBE_TIMEOUT_MS,
	currentGraphicsCap,
	graphicsOverlayFor,
	probeGraphicsCapability,
	resolveGraphicsMode,
	setGraphicsCap,
	setMapOverlayRenderer,
	type GraphicsOverlayCap,
	type GraphicsProbeIO,
	type MapOverlayRenderer,
} from "../src/tui";
import type { ClientState } from "../src/types";

// ---------------------------------------------------------------------------
// The graphics WIRING seam in src/tui.ts: capability probe, overlay emission
// and the env > config > auto precedence. Nothing here touches a real TTY:
// the probe takes a structural stdin/stdout pair, and the overlay takes its
// renderer as an argument.
// ---------------------------------------------------------------------------

/** A fake TTY pair that records what the probe wrote and replays a reply. */
function fakeTty(opts: { stdinTTY?: boolean; stdoutTTY?: boolean; reply?: string; answer?: boolean } = {}) {
	const written: string[] = [];
	const listeners: Array<(chunk: Buffer | string) => void> = [];
	const rawCalls: boolean[] = [];
	let paused = false;
	let resumed = false;

	const stdin = {
		isTTY: opts.stdinTTY !== false,
		get isRaw() {
			return rawCalls.length > 0 ? rawCalls[rawCalls.length - 1]! : false;
		},
		on(_event: "data", handler: (chunk: Buffer | string) => void) {
			listeners.push(handler);
			// A terminal answers almost immediately; deliver after the write below.
			if (opts.answer !== false && opts.reply) {
				setTimeout(() => {
					for (const l of [...listeners]) l(opts.reply!);
				}, 1);
			}
			return stdin;
		},
		off(_event: "data", handler: (chunk: Buffer | string) => void) {
			const i = listeners.indexOf(handler);
			if (i >= 0) listeners.splice(i, 1);
			return stdin;
		},
		setRawMode(mode: boolean) {
			rawCalls.push(mode);
			return stdin;
		},
		resume() {
			resumed = true;
			return stdin;
		},
		pause() {
			paused = true;
			return stdin;
		},
	};

	const stdout = {
		isTTY: opts.stdoutTTY !== false,
		write(chunk: string) {
			written.push(chunk);
			return true;
		},
	};

	return { stdin, stdout, written, rawCalls, listeners, isPaused: () => paused, isResumed: () => resumed };
}

const noTTY = { isTTY: false, on: () => {}, off: () => {}, write: () => {} };

function resetCap(): void {
	setGraphicsCap(null);
	setMapOverlayRenderer(null);
}

afterEach(() => {
	resetCap();
});

describe("graphics wiring: env > config > auto precedence", () => {
	test("the env var wins over the config key, in both directions", () => {
		expect(resolveGraphicsMode({ INCEPTION_GRAPHICS: "1" }, "off")).toBe("force");
		expect(resolveGraphicsMode({ INCEPTION_GRAPHICS: "0" }, "force")).toBe("off");
	});

	test("the config key wins over auto when the env var is silent", () => {
		expect(resolveGraphicsMode({}, "force")).toBe("force");
		expect(resolveGraphicsMode({}, "off")).toBe("off");
		expect(resolveGraphicsMode({}, true)).toBe("force");
		expect(resolveGraphicsMode({}, false)).toBe("off");
	});

	test("no env var and no config key means auto", () => {
		expect(resolveGraphicsMode({})).toBe("auto");
		expect(resolveGraphicsMode({}, undefined)).toBe("auto");
		expect(resolveGraphicsMode({}, "nonsense")).toBe("auto");
	});

	test("configGraphicsMode accepts the three words and JSON booleans", () => {
		expect(configGraphicsMode("off")).toBe("off");
		expect(configGraphicsMode("force")).toBe("force");
		expect(configGraphicsMode("auto")).toBe("auto");
		expect(configGraphicsMode(true)).toBe("force");
		expect(configGraphicsMode(false)).toBe("off");
		expect(configGraphicsMode(undefined)).toBe("auto");
		expect(configGraphicsMode("  FORCE  ")).toBe("force");
	});
});

describe("graphics wiring: the capability probe", () => {
	test("a non-TTY never gets graphics and the probe writes NOTHING", async () => {
		const tty = fakeTty({ stdinTTY: false, reply: "\x1b[?61;4c\x1b[6;20;10t" });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: {},
			configGraphics: undefined,
		});
		expect(cap.protocol).toBe("none");
		expect(currentGraphicsCap().protocol).toBe("none");
		expect(tty.written).toEqual([]);
		expect(tty.rawCalls).toEqual([]);
	});

	test("graphics off (config) skips the probe: not one query byte is written", async () => {
		const tty = fakeTty({ reply: "\x1b[?61;4c\x1b[6;20;10t" });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: {},
			configGraphics: "off",
			timeoutMs: 20,
		});
		expect(cap.protocol).toBe("none");
		expect(tty.written).toEqual([]);
		expect(tty.listeners.length).toBe(0);
	});

	test("graphics off (env) beats a force config key and skips the probe", async () => {
		const tty = fakeTty({ reply: "\x1b[?61;4c\x1b[6;20;10t" });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: { INCEPTION_GRAPHICS: "0" },
			configGraphics: "force",
			timeoutMs: 20,
		});
		expect(cap.protocol).toBe("none");
		expect(tty.written).toEqual([]);
	});

	test("auto + a sixel DA1 reply enables sixel and reads the cell size", async () => {
		const tty = fakeTty({ reply: "\x1b[?61;4c\x1b[6;20;10t" });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: { TERM: "xterm-256color" },
			configGraphics: undefined,
			timeoutMs: 80,
		});
		expect(cap.protocol).toBe("sixel");
		expect(cap.cell).toEqual({ widthPx: 10, heightPx: 20 });
		expect(tty.written).toEqual([GRAPHICS_PROBE_QUERIES]);
		expect(currentGraphicsCap().protocol).toBe("sixel");
		// raw mode was turned on for the probe and turned back off again
		expect(tty.rawCalls).toEqual([true, false]);
		expect(tty.listeners.length).toBe(0);
		expect(tty.isPaused()).toBe(true);
	});

	test("auto + a silent terminal costs the timeout and yields none", async () => {
		const tty = fakeTty({ answer: false });
		const started = Date.now();
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: { TERM: "dumb" },
			configGraphics: undefined,
			timeoutMs: 25,
		});
		const elapsed = Date.now() - started;
		expect(cap.protocol).toBe("none");
		expect(elapsed).toBeGreaterThanOrEqual(15);
		expect(elapsed).toBeLessThan(2000);
		expect(tty.listeners.length).toBe(0);
		expect(tty.rawCalls).toEqual([true, false]);
	});

	test("auto + garbage reply yields none (never a crash)", async () => {
		const tty = fakeTty({ reply: "not an escape sequence at all" });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: {},
			configGraphics: undefined,
			timeoutMs: 30,
		});
		expect(cap.protocol).toBe("none");
	});

	test("force (config key) skips the probe and resolves a protocol", async () => {
		const tty = fakeTty({ answer: false });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: {},
			configGraphics: "force",
			timeoutMs: 20,
		});
		expect(cap.protocol).toBe("sixel");
		expect(tty.written).toEqual([]);
	});

	test("a cell size that did not parse falls back to DEFAULT_CELL", async () => {
		const tty = fakeTty({ reply: "\x1b[?61;4c" });
		const cap = await probeGraphicsCapability({
			stdin: tty.stdin as any,
			stdout: tty.stdout,
			env: {},
			configGraphics: undefined,
			timeoutMs: 40,
		});
		expect(cap.protocol).toBe("sixel");
		expect(cap.cell).toEqual({ ...DEFAULT_CELL });
	});

	test("the query timeout constant is the documented 120 ms", () => {
		expect(GRAPHICS_PROBE_TIMEOUT_MS).toBe(120);
	});

	test("the injected query seam is used instead of the TTY when given", async () => {
		let seenPayload = "";
		let seenTimeout = -1;
		const io: GraphicsProbeIO = {
			stdin: noTTY as any,
			stdout: noTTY as any,
			env: { TERM: "xterm-256color" },
			query: async (payload, timeoutMs) => {
				seenPayload = payload;
				seenTimeout = timeoutMs;
				return "\x1b[?61;4c\x1b[6;20;10t";
			},
		};
		const cap = await probeGraphicsCapability(io);
		expect(seenPayload).toBe(GRAPHICS_PROBE_QUERIES);
		expect(seenTimeout).toBe(GRAPHICS_PROBE_TIMEOUT_MS);
		expect(cap.protocol).toBe("sixel");
	});
});

describe("graphics wiring: setGraphicsCap normalisation", () => {
	test("unknown protocols and bad cell sizes normalise to none / DEFAULT_CELL", () => {
		expect(setGraphicsCap({ protocol: "bogus" as GraphicsProtocol }).protocol).toBe("none");
		expect(setGraphicsCap({ protocol: "sixel", cell: { widthPx: 0, heightPx: -4 } }).cell).toEqual({
			...DEFAULT_CELL,
		});
		expect(setGraphicsCap(null).protocol).toBe("none");
		expect(setGraphicsCap(undefined).protocol).toBe("none");
	});

	test("currentGraphicsCap reflects what was installed", () => {
		setGraphicsCap({ protocol: "kitty", cell: { widthPx: 8, heightPx: 16 } });
		expect(currentGraphicsCap()).toEqual({ protocol: "kitty", cell: { widthPx: 8, heightPx: 16 } });
	});
});

describe("graphics wiring: the per-frame overlay", () => {
	const state = { tick: 7 } as unknown as ClientState;

	test("no capability means no overlay string at all", () => {
		let called = 0;
		const render: MapOverlayRenderer = () => {
			called++;
			return "IMAGE";
		};
		expect(graphicsOverlayFor(state, 80, 24, { protocol: "none", cell: { ...DEFAULT_CELL } }, { render })).toBe("");
		expect(called).toBe(0);
	});

	test("with a capability the renderer's string is returned verbatim", () => {
		const cap: GraphicsOverlayCap = { protocol: "sixel", cell: { widthPx: 10, heightPx: 20 } };
		let seen: any = null;
		const render: MapOverlayRenderer = (s, w, h, o) => {
			seen = { s, w, h, o };
			return "\x1b[3;1H<image>";
		};
		const out = graphicsOverlayFor(state, 80, 24, cap, { render, tick: 42 });
		expect(out).toBe("\x1b[3;1H<image>");
		expect(seen.w).toBe(80);
		expect(seen.h).toBe(24);
		expect(seen.o.protocol).toBe("sixel");
		expect(seen.o.cell).toEqual({ widthPx: 10, heightPx: 20 });
		expect(seen.o.tick).toBe(42);
	});

	test("a throwing renderer yields '' (the text frame always survives)", () => {
		const cap: GraphicsOverlayCap = { protocol: "sixel", cell: { ...DEFAULT_CELL } };
		const render: MapOverlayRenderer = () => {
			throw new Error("boom");
		};
		expect(graphicsOverlayFor(state, 80, 24, cap, { render })).toBe("");
	});

	test("a renderer that returns a non-string yields ''", () => {
		const cap: GraphicsOverlayCap = { protocol: "kitty", cell: { ...DEFAULT_CELL } };
		const render = ((() => 123) as unknown) as MapOverlayRenderer;
		expect(graphicsOverlayFor(state, 80, 24, cap, { render })).toBe("");
	});

	test("the installed renderer is the default overlay source", () => {
		setGraphicsCap({ protocol: "iterm2", cell: { ...DEFAULT_CELL } });
		setMapOverlayRenderer(() => "INSTALLED");
		expect(graphicsOverlayFor(state, 80, 24)).toBe("INSTALLED");
		setMapOverlayRenderer(null);
		expect(graphicsOverlayFor(state, 80, 24)).toBe("");
	});
});
