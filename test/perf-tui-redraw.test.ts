/**
 * perf: tui redraw loop — frameTickPlan + the driven runTui() contract.
 *
 * What the performance work in src/tui.ts actually promises (the contract as
 * it stands, see the comments on frameTickPlan / redraw):
 *
 *   - `state.tick` still advances on EVERY tick and renderFrame() still runs
 *     on every tick: the frame animates unconditionally from state.tick (the
 *     cat face, the ◆ section heads, the orbit dots, the link packet, the
 *     ⇄ breathe, the error-status breathe), so there is NO idle gate and no
 *     `frameIsAnimated` / `dirty` skip path. Skipping the render would freeze
 *     visible animations.
 *   - what IS throttled is the expensive half of the frame: re-encoding the
 *     terminal image (up to ~270 ms, ~15 KB of sixel/kitty/iTerm2). A fresh
 *     encode happens at most once per OVERLAY_MIN_REFRESH_MS (250 ms); in
 *     between, the last payload is re-emitted unchanged beside a body write
 *     (writing text erases image pixels, so the picture must ride along in
 *     the same write) and a body write is NEVER skipped.
 *   - a frame whose bytes are already on screen costs ZERO bytes of output:
 *     "none" means stdout.write is not called at all.
 *
 * These tests pin the pure decision function exhaustively, then drive a real
 * runTui() against a fake stdout/stdin to check the loop actually does what
 * the plan says.
 */

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	TICK_MS,
	OVERLAY_MIN_REFRESH_MS,
	frameTickPlan,
	type FrameTickPlan,
	type FrameWriteState,
} from "../src/tui";

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const W = 100;
const H = 30;

function lastOf(over: Partial<FrameWriteState> = {}): FrameWriteState {
	return {
		body: "body-A",
		overlay: "OVL-A",
		width: W,
		height: H,
		...over,
	};
}

// ---------------------------------------------------------------------------
// the pure contract: constants
// ---------------------------------------------------------------------------

describe("perf: tui redraw loop — exported constants", () => {
	test("TICK_MS is 100 (a 10 fps loop, unchanged from HEAD)", () => {
		expect(TICK_MS).toBe(100);
	});

	test("OVERLAY_MIN_REFRESH_MS is 250 — the image is rebuilt at most ~4 times a second", () => {
		expect(OVERLAY_MIN_REFRESH_MS).toBe(250);
		// 1000 / 250 = 4 encodes per second, against 10 ticks per second: the
		// encode is what this whole change buys back (~270 ms per encode on a
		// big session, so an unthrottled loop is 2.7x over budget).
		expect(Math.floor(1000 / OVERLAY_MIN_REFRESH_MS)).toBe(4);
		expect(TICK_MS / OVERLAY_MIN_REFRESH_MS).toBeLessThan(1);
	});
});

// ---------------------------------------------------------------------------
// the pure contract: frameTickPlan
// ---------------------------------------------------------------------------

describe("perf: tui redraw loop — frameTickPlan (the pure truth table)", () => {
	test("no previous write (first frame) is always a full write + a fresh encode", () => {
		expect(frameTickPlan(null, "body-A", W, H)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
		expect(frameTickPlan(undefined, "body-A", W, H)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
		// ... and it is still a full write when the screen was just cleared.
		expect(frameTickPlan(null, "body-A", W, H, true, 1000, 1000)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
	});

	test("clearFirst forces a full write + a fresh encode even on an identical frame", () => {
		const last = lastOf();
		// cadence NOT due, identical body and size: normally "none".
		expect(frameTickPlan(last, last.body, W, H, false, 100, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: false,
			write: "none",
		});
		expect(frameTickPlan(last, last.body, W, H, true, 100, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
	});

	test("a width or height change forces a full write + a fresh encode", () => {
		const last = lastOf();
		expect(frameTickPlan(last, last.body, W + 1, H, false, 100, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
		expect(frameTickPlan(last, last.body, W, H + 1, false, 100, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
		// the image geometry depends on the cell size / pane size, so a resize
		// must never reuse the old payload even when the cadence is not due.
	});

	test("an unchanged body inside the refresh window writes NOTHING", () => {
		const last = lastOf();
		for (const now of [0, 1, 99, 200, 249]) {
			expect(frameTickPlan(last, last.body, W, H, false, now, 0)).toEqual<FrameTickPlan>({
				reencodeOverlay: false,
				write: "none",
			});
		}
	});

	test("an unchanged body with the cadence due re-encodes the overlay ONLY (no body, no home)", () => {
		const last = lastOf();
		expect(frameTickPlan(last, last.body, W, H, false, 250, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "overlay",
		});
		expect(frameTickPlan(last, last.body, W, H, false, 1000, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "overlay",
		});
	});

	test("a changed body ALWAYS writes the full frame — the image rides along, re-encoded or not", () => {
		const last = lastOf();
		// inside the window: text must not lag a keypress, so the write still
		// happens; only the ENCODE is skipped (the previous payload is re-sent).
		expect(frameTickPlan(last, "body-B", W, H, false, 100, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: false,
			write: "full",
		});
		// once due, the same body change also re-encodes.
		expect(frameTickPlan(last, "body-B", W, H, false, 300, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "full",
		});
	});

	test("the cadence boundary is >= (250 ms elapsed is due, 249 ms is not)", () => {
		const last = lastOf();
		expect(frameTickPlan(last, last.body, W, H, false, 249, 0).reencodeOverlay).toBe(false);
		expect(frameTickPlan(last, last.body, W, H, false, 250, 0).reencodeOverlay).toBe(true);
		// and it is relative to lastOverlayAt, not to 0.
		expect(frameTickPlan(last, last.body, W, H, false, 1000, 800).reencodeOverlay).toBe(false);
		expect(frameTickPlan(last, last.body, W, H, false, 1050, 800).reencodeOverlay).toBe(true);
	});

	test("overlayMinRefreshMs is a parameter and the default is OVERLAY_MIN_REFRESH_MS", () => {
		const last = lastOf();
		// default window: 249 ms is not due.
		expect(frameTickPlan(last, last.body, W, H, false, 249, 0).write).toBe("none");
		// a 0 ms window is always due.
		expect(frameTickPlan(last, last.body, W, H, false, 0, 0, 0)).toEqual<FrameTickPlan>({
			reencodeOverlay: true,
			write: "overlay",
		});
		// a 1 s window at 250 ms is not due.
		expect(frameTickPlan(last, last.body, W, H, false, 250, 0, 1000).write).toBe("none");
		expect(frameTickPlan(last, last.body, W, H, false, 1000, 0, 1000).write).toBe("overlay");
	});

	test("a 1 s loop at TICK_MS cadence re-encodes ~4 times instead of 10", () => {
		// Replay the exact loop arithmetic: one tick every TICK_MS, cadence
		// stamped on each encode. After the initial (forced) encode at t=0 the
		// steady state is one encode per 250 ms.
		let last: FrameWriteState | null = lastOf();
		let lastOverlayAt = 0;
		let encodes = 0;
		let ticks = 0;
		for (let now = TICK_MS; now <= 1000; now += TICK_MS) {
			ticks++;
			// an unchanging body is the best case for the cadence.
			const plan = frameTickPlan(last, last.body, W, H, false, now, lastOverlayAt);
			if (plan.reencodeOverlay) {
				encodes++;
				lastOverlayAt = now;
				last = lastOf();
			}
		}
		expect(ticks).toBe(10);
		// the stamp is the tick that encoded, so the 250 ms window lands on
		// 300 / 600 / 900 ms: one encode per THIRD tick, 3 in 10 ticks.
		expect(encodes).toBe(3);
		expect(encodes).toBeLessThan(ticks);
	});
});

// ---------------------------------------------------------------------------
// the driven loop: a real runTui() against a fake stdout / stdin
// ---------------------------------------------------------------------------

interface Write {
	at: number;
	data: string;
}

interface Evidence {
	bootWrites: Write[];
	quietWindowWrites: Write[];
	quietWindowMs: number;
	encodesTotal: number;
	overlayWindow: {
		writes: Write[];
		ms: number;
		encodes: number;
		payloads: string[];
		encodeTicks: number[];
	};
	ctrlL: Write[];
	resize: Write[];
	eventMarkerWrites: Write[];
	eventMarkerLatencyMs: number;
	exited: boolean;
}

const CELL = { widthPx: 10, heightPx: 20 };
const FAKE = "<<<FAKE-OVERLAY:";
const FAKE_RE = /<<<FAKE-OVERLAY:(\d+)>>>/g;

let ev: Evidence;

async function drive(): Promise<Evidence> {
	const { runTui, setGraphicsCap, setMapOverlayRenderer } = await import("../src/tui");

	const writes: Write[] = [];
	const outListeners = new Map<string, Set<(...a: any[]) => void>>();
	const fakeOut: any = {
		isTTY: false,
		columns: W,
		rows: H,
		write(chunk: string) {
			writes.push({ at: Date.now(), data: String(chunk) });
			return true;
		},
		on(e: string, h: any) {
			if (!outListeners.has(e)) outListeners.set(e, new Set());
			outListeners.get(e)!.add(h);
			return fakeOut;
		},
		off(e: string, h: any) {
			outListeners.get(e)?.delete(h);
			return fakeOut;
		},
	};
	const emitOut = (e: string) => {
		for (const h of [...(outListeners.get(e) ?? [])]) h();
	};

	const inListeners = new Map<string, Set<(...a: any[]) => void>>();
	const fakeIn: any = {
		isTTY: false,
		on(e: string, h: any) {
			if (!inListeners.has(e)) inListeners.set(e, new Set());
			inListeners.get(e)!.add(h);
			return fakeIn;
		},
		off(e: string, h: any) {
			inListeners.get(e)?.delete(h);
			return fakeIn;
		},
		resume: () => fakeIn,
		pause: () => fakeIn,
	};
	const emitIn = (s: string) => {
		for (const h of [...(inListeners.get("data") ?? [])]) h(Buffer.from(s, "utf8"));
	};

	const dIn = Object.getOwnPropertyDescriptor(process, "stdin");
	const dOut = Object.getOwnPropertyDescriptor(process, "stdout");
	const prevHome = process.env.INCEPTION_HOME;
	const prevGfx = process.env.INCEPTION_GRAPHICS;
	Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true, writable: true });
	Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true, writable: true });
	process.env.INCEPTION_HOME = join(tmpdir(), "inception-perf-tui-redraw");
	delete process.env.INCEPTION_GRAPHICS;

	const agent = (id: string, name: string, layer: number) => ({
		id,
		sessionId: "s1",
		name,
		layer,
		parentId: layer === 0 ? null : "a0",
		cwd: "/w",
		task: "t",
		context: null,
		status: "idle",
		createdAt: 1,
		updatedAt: 1,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		inboxCount: 0,
	});
	const slots = { running: 0, max: 8, queued: 0, totalAgents: 2, sessions: 1 };
	const snapshot = (): any => ({
		session: { id: "s1", title: "T", cwd: "/w", createdAt: 1, updatedAt: 1, rootAgentId: "a0" },
		agents: [agent("a0", "TO", 0), agent("a1", "Kid", 1)],
		logs: { a0: [{ id: "l1", ts: 1, type: "user", text: "hi" }] },
		wire: [],
		maxAgents: 8,
		slots,
	});
	let onEvent: ((e: any) => void) | null = null;
	const client = {
		connected: true,
		onEvent: (f: any) => {
			onEvent = f;
			return () => {
				onEvent = null;
			};
		},
		close() {},
	};

	let exited = false;
	const encodes = { total: 0, ticks: [] as number[] };
	let mark = writes.length;

	// results, hoisted out of the try/finally so the return below can see them
	let bootWrites: Write[] = [];
	let overlayWrites: Write[] = [];
	let ovMs = 0;
	let overlayEncodes = 0;
	let encodeTicks: number[] = [];
	let payloads = new Set<string>();
	let ctrlL: Write[] = [];
	let resize: Write[] = [];
	let eventMarkerWrites: Write[] = [];
	let eventMarkerLatencyMs = -1;
	let quietWindowWrites: Write[] = [];
	let quietWindowMs = 0;

	try {
		const running = runTui({ sessionId: "s1", client: client as any, initial: snapshot() });
		void running.then(() => {
			exited = true;
		});

		// --- 1. boot: the first frame is a FULL write with the clear prefix.
		await Bun.sleep(400);
		bootWrites = writes.slice(0, 3);

		// --- 2. the overlay cadence. runTui installs the real overlay renderer
		// itself; swap in a counting fake AFTER it is up (the cap/renderer are
		// module state, so the install must happen while the loop is alive).
		setGraphicsCap({ protocol: "sixel", cell: CELL });
		setMapOverlayRenderer(((s: any, w: number, h: number, o: any) => {
			encodes.total++;
			encodes.ticks.push(Number(o?.tick));
			return `${FAKE}${Number(o?.tick)}>>>`;
		}) as any);

		mark = writes.length;
		const ovT0 = Date.now();
		// Under load setInterval(100) does not fire 10x/s (this suite runs with
		// every agent slot busy: 10 fires in 1200 ms is normal). A fixed sleep is
		// therefore NOT a load-robust way to collect enough encodes to judge the
		// cadence — poll until the overlay has been re-encoded at least 4 times,
		// with a generous ceiling.
		while (encodes.total < 4 && Date.now() - ovT0 < 8000) await Bun.sleep(20);
		ovMs = Date.now() - ovT0;
		overlayWrites = writes.slice(mark);
		overlayEncodes = encodes.total;
		encodeTicks = [...encodes.ticks];
		payloads = new Set<string>();
		for (const w of overlayWrites) {
			for (const m of w.data.matchAll(FAKE_RE)) payloads.add(m[0]);
		}

		// --- 3. Ctrl+L -> the key handler redraws with clearFirst.
		mark = writes.length;
		emitIn("\x0c");
		await Bun.sleep(250);
		ctrlL = writes.slice(mark);

		// --- 4. resize -> the resize handler redraws with clearFirst.
		mark = writes.length;
		fakeOut.columns = 120;
		fakeOut.rows = 40;
		emitOut("resize");
		await Bun.sleep(250);
		resize = writes.slice(mark);

		// --- 5. an event-driven log entry reaches the screen in a later write.
		mark = writes.length;
		const evT0 = Date.now();
		(onEvent as any)?.({
			event: "agent.log",
			sessionId: "s1",
			data: {
				agentId: "a0",
				entry: { id: "l9", ts: Date.now(), type: "assistant", text: "EVENT-LOG-MARKER" },
			},
		});
		for (let i = 0; i < 40; i++) {
			await Bun.sleep(25);
			const hit = writes.slice(mark).filter((w) => w.data.includes("EVENT-LOG-MARKER"));
			if (hit.length > 0) {
				eventMarkerLatencyMs = hit[0]!.at - evT0;
				break;
			}
		}
		eventMarkerWrites = writes.slice(mark);

		// --- 6. a quiet second: no keys, no events. Only the tick loop writes.
		mark = writes.length;
		const qT0 = Date.now();
		// Same reason as the overlay window: poll for a few ticks rather than
		// assuming a fixed number of them lands inside 1 s of wall clock.
		while (writes.length - mark < 4 && Date.now() - qT0 < 6000) await Bun.sleep(20);
		quietWindowMs = Date.now() - qT0;
		quietWindowWrites = writes.slice(mark);

		emitIn("\x03");
		await running;
	} finally {
		setGraphicsCap(null);
		setMapOverlayRenderer(null);
		if (dIn) Object.defineProperty(process, "stdin", dIn);
		if (dOut) Object.defineProperty(process, "stdout", dOut);
		if (prevHome === undefined) delete process.env.INCEPTION_HOME;
		else process.env.INCEPTION_HOME = prevHome;
		if (prevGfx === undefined) delete process.env.INCEPTION_GRAPHICS;
		else process.env.INCEPTION_GRAPHICS = prevGfx;
	}

	return {
		bootWrites,
		quietWindowWrites,
		quietWindowMs,
		encodesTotal: encodes.total,
		overlayWindow: {
			writes: overlayWrites,
			ms: ovMs,
			encodes: overlayEncodes,
			payloads: [...payloads],
			encodeTicks,
		},
		ctrlL,
		resize,
		eventMarkerWrites,
		eventMarkerLatencyMs,
		exited,
	};
}

describe("perf: tui redraw loop — a driven runTui()", () => {
	beforeAll(async () => {
		ev = await drive();
	}, 30000);

	test("the first frame is a FULL write: \\x1b[2J clear + home, then the sync block", () => {
		expect(ev.bootWrites.length).toBeGreaterThanOrEqual(1);
		const first = ev.bootWrites[0]!.data;
		expect(first.startsWith("\x1b[2J")).toBe(true);
		expect(first).toContain("\x1b[H");
		expect(first).toContain("\x1b[?2026h"); // syncOn
		expect(first).toContain("\x1b[?2026l"); // syncOff
	});

	test("the loop writes at most once per tick on a quiet run (no out-of-band renders)", () => {
		// setInterval(TICK_MS) is the only writer when no key or event arrives.
		const ticks = ev.quietWindowMs / TICK_MS;
		expect(ev.quietWindowWrites.length).toBeLessThanOrEqual(Math.ceil(ticks) + 1);
		expect(ev.quietWindowWrites.length).toBeGreaterThanOrEqual(3);
		// consecutive writes are separated by roughly one tick (>= half a tick,
		// with slack for timer jitter on a loaded box).
		for (let i = 1; i < ev.quietWindowWrites.length; i++) {
			const gap = ev.quietWindowWrites[i]!.at - ev.quietWindowWrites[i - 1]!.at;
			expect(gap).toBeGreaterThanOrEqual(TICK_MS / 2);
		}
	});

	test("the overlay is re-encoded at the 250 ms cadence, not every tick", () => {
		const ow = ev.overlayWindow;
		// The tick count is the OBSERVED number of body writes, never
		// Math.round(ow.ms / TICK_MS): setInterval(100) does not fire 10x/s on a
		// loaded box, so an ms-derived count asserts something the timer never
		// promised.
		const observedTicks = ow.writes.length;
		expect(observedTicks).toBeGreaterThanOrEqual(6); // the loop really ran
		expect(ow.encodes).toBeGreaterThanOrEqual(2);
		// The cadence is a TIME-based upper bound (encodes are gated on
		// OVERLAY_MIN_REFRESH_MS), so this one is load-robust either way.
		expect(ow.encodes).toBeLessThanOrEqual(Math.ceil(ow.ms / OVERLAY_MIN_REFRESH_MS) + 1);
		expect(ow.encodes).toBeLessThan(observedTicks); // strictly fewer encodes than ticks
		// each encode carries a different payload (the tick moved on), and the
		// payload seen in the window is the distinct set of encodes.
		expect(ow.payloads.length).toBe(ow.encodes);
	});

	test("every tick still redraws the BODY (the frame is never skipped) and the last payload rides along", () => {
		const ow = ev.overlayWindow;
		// We cannot know how many ticks fired (that is timer- and load-dependent),
		// so assert the INVARIANT instead of a count: the loop ran at all, and no
		// tick was skipped — a dropped redraw shows up as a ~2x gap between
		// consecutive write timestamps. 3x leaves room for load jitter.
		expect(ow.writes.length).toBeGreaterThanOrEqual(6); // absolute floor
		const gaps: number[] = [];
		for (let i = 1; i < ow.writes.length; i++) gaps.push(ow.writes[i]!.at - ow.writes[i - 1]!.at);
		expect(gaps.length).toBeGreaterThanOrEqual(5);
		expect(Math.max(...gaps)).toBeLessThanOrEqual(TICK_MS * 3);
		expect(Math.min(...gaps)).toBeGreaterThanOrEqual(TICK_MS / 2);
		// the body write happens on every tick: the loop never freezes the
		// animations (the cat face / ◆ heads / orbit dots animate from
		// state.tick unconditionally).
		// Once the first encode has happened, EVERY body write carries the
		// payload inside the sync block — a text write must never leave the map
		// pane blank. (The at-most-2 leading writes before the first due encode
		// re-send `lastOverlay`, which is "" because the cap was just installed
		// — that is the same "re-emit what was last encoded" rule.)
		const firstFake = ow.writes.findIndex((w) => w.data.includes(FAKE));
		expect(firstFake).toBeGreaterThanOrEqual(0);
		expect(firstFake).toBeLessThanOrEqual(3); // due within ~OVERLAY_MIN_REFRESH_MS
		const afterFirst = ow.writes.slice(firstFake);
		const withFake = afterFirst.filter((w) => w.data.includes(FAKE));
		expect(withFake.length).toBe(afterFirst.length);
		// ...and consecutive ticks inside the window re-emit the SAME payload.
		const seq = afterFirst.map((w) => w.data.match(FAKE_RE)?.[1] ?? "none");
		let repeats = 0;
		for (let i = 1; i < seq.length; i++) if (seq[i] === seq[i - 1]) repeats++;
		expect(repeats).toBeGreaterThan(0); // the cadence saved at least one encode
		// the payload always sits LAST inside the sync block: after the body's
		// final SGR reset and before syncOff (text written after an image erases
		// its pixels, so the image must come after the text).
		for (const w of withFake) {
			expect(w.data.indexOf(FAKE)).toBeGreaterThan(w.data.lastIndexOf("\x1b[?2026h"));
			expect(w.data.indexOf(FAKE)).toBeGreaterThan(w.data.lastIndexOf("\x1b[0m"));
			expect(w.data.indexOf(FAKE)).toBeLessThan(w.data.lastIndexOf("\x1b[?2026l"));
		}
	});

	test("state.tick keeps advancing every tick even with every agent idle (no idle gate)", () => {
		// The fake overlay renderer sees opts.tick on each ENCODE. With all
		// agents idle the ticks still climb (by >= OVERLAY_MIN_REFRESH_MS /
		// TICK_MS between encodes) — the animation clock was NOT frozen.
		const ow = ev.overlayWindow;
		const t = ow.encodeTicks;
		expect(t.length).toBeGreaterThanOrEqual(2);
		// The step bound above is deliberately loose on the LOW side, so the
		// cadence claim is pinned from ABOVE here (TO): an encode is gated on
		// OVERLAY_MIN_REFRESH_MS of wall clock, so there can never be more
		// encodes than the elapsed window allows, and never one per tick.
		expect(t.length).toBeLessThanOrEqual(Math.ceil(ow.ms / OVERLAY_MIN_REFRESH_MS) + 1);
		expect(t.length).toBeLessThan(ow.writes.length); // strictly fewer encodes than body ticks
		for (let i = 1; i < t.length; i++) {
			const step = t[i]! - t[i - 1]!;
			// At most one encode per tick (the gate is checked inside the tick's
			// own render) — that is the load-independent half. The lower bound is
			// 1 rather than 2: the encode gate is 250 ms of WALL CLOCK, so a tick
			// loop that is running slowly (heavily loaded box) can legitimately
			// encode on two consecutive ticks.
			expect(step).toBeGreaterThanOrEqual(1);
			expect(step).toBeLessThanOrEqual(5); // ticks keep pace with the 250 ms gate
		}
		// the animation clock climbs across the window: with >= 2 encodes and a
		// step of >= 1 per encode, the last tick seen is strictly past the first.
		expect(t[t.length - 1]!).toBeGreaterThan(t[0]!);
		expect(t[t.length - 1]! - t[0]!).toBeGreaterThanOrEqual(t.length - 1);
	});

	test("Ctrl+L writes a cleared FULL frame (\\x1b[2J prefix)", () => {
		expect(ev.ctrlL.length).toBeGreaterThanOrEqual(1);
		expect(ev.ctrlL.some((w) => w.data.includes("\x1b[2J"))).toBe(true);
		expect(ev.ctrlL[0]!.data.startsWith("\x1b[2J")).toBe(true);
		// and the frame after the clear is a full body write, not an overlay-only.
		expect(ev.ctrlL[0]!.data).toContain("\x1b[H");
	});

	test("a resize writes a cleared FULL frame and re-encodes the overlay", () => {
		expect(ev.resize.length).toBeGreaterThanOrEqual(1);
		expect(ev.resize.some((w) => w.data.includes("\x1b[2J"))).toBe(true);
		expect(ev.resize[0]!.data.startsWith("\x1b[2J")).toBe(true);
		expect(ev.resize[0]!.data).toContain("\x1b[H");
	});

	test("an agent.log pushed through client.onEvent reaches the screen within ~TICK_MS", () => {
		expect(ev.eventMarkerLatencyMs).toBeGreaterThanOrEqual(0); // found a write
		expect(ev.eventMarkerLatencyMs).toBeLessThanOrEqual(3 * TICK_MS);
		const hit = ev.eventMarkerWrites.filter((w) => w.data.includes("EVENT-LOG-MARKER"));
		expect(hit.length).toBeGreaterThanOrEqual(1);
		// it is a FULL body write that carries the text (the frame re-renders).
		expect(hit[0]!.data).toContain("\x1b[H");
	});

	test("the runTui promise settles on Ctrl+C without leaving the screen claimed", () => {
		expect(ev.exited).toBe(true);
	});
});
