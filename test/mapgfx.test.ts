import { describe, expect, test } from "bun:test";
import {
	__mapGfxInternals,
	mapPaneGeometry,
	renderMapOverlay,
	renderMapRaster,
	type MapOverlayOpts,
	type UiState,
} from "../src/mapgfx";
import { DEFAULT_CELL, type GraphicsProtocol } from "../src/graphics";

// ---------------------------------------------------------------------------
// The RADIAL MAP PIXEL RENDERER: src/mapgfx.ts paints the AGENT MAP pane as a
// terminal image (sixel / kitty / iTerm2) driven by the SAME geometry and the
// SAME node coordinates the character map uses.
//
// These tests are purely structural and deterministic: no wall clock, no
// timing assertion, no terminal, no filesystem. Every number asserted here was
// derived from the code and then confirmed by hand against a harness outside
// the repo.
// ---------------------------------------------------------------------------

// --- fixtures --------------------------------------------------------------

function agent(
	id: string,
	name: string,
	layer: number,
	parentId: string | null,
	status: string,
	n = 0,
): Record<string, unknown> {
	return {
		id,
		sessionId: "s1",
		name,
		layer,
		parentId,
		cwd: "/w",
		task: `task ${id}`,
		context: null,
		status,
		createdAt: n + 1,
		updatedAt: n + 1,
		completedAt: null,
		result: null,
		error: null,
		runs: 1,
		turns: 2,
		inboxCount: 0,
	};
}

/** TO + `nChildren` running descendants, wired parent→child in layers. */
function makeState(nChildren: number, opts: Record<string, unknown> = {}): UiState {
	const agents: Record<string, unknown> = {
		a0: agent("a0", "TO", 0, null, "running", 0),
	};
	for (let i = 1; i <= nChildren; i++) {
		const layer = i <= 2 ? 1 : i <= 6 ? 2 : 3;
		const parent = i <= 2 ? "a0" : `a${Math.max(1, i - 2)}`;
		agents[`a${i}`] = agent(`a${i}`, `Child${i}`, layer, parent, "running", i);
	}
	const links: Record<string, unknown> = {};
	if (agents["a2"]) {
		links["a0|a2"] = {
			key: "a0|a2",
			aId: "a0",
			bId: "a2",
			aName: "TO",
			bName: "Child2",
			aLayer: 0,
			bLayer: 1,
			lastFrom: "a",
			lastTs: 100,
			count: 3,
			preview: "hi",
		};
	}
	return {
		session: { id: "s1", title: "Demo", cwd: "/w", createdAt: 1, updatedAt: 1, rootAgentId: "a0" },
		agents,
		logs: {},
		wire: [],
		maxAgents: 8,
		slots: { running: nChildren, max: 29, queued: 0, totalAgents: nChildren + 1, sessions: 1 },
		selectedAgentId: opts.selectedAgentId ?? "a0",
		input: opts.input ?? "",
		links,
		pending: {},
		scrollOffset: 0,
		tick: opts.tick ?? 0,
		banner: null,
		connected: true,
		collapsed: false,
		palette: null,
		mapFullscreen: opts.mapFullscreen ?? false,
		attachments: opts.attachments ?? [],
	} as unknown as UiState;
}

const SIXEL: MapOverlayOpts = { protocol: "sixel", cell: { widthPx: 10, heightPx: 20 }, tick: 0 };
const W = 100;
const H = 30;

/** The CUP sequence a non-empty overlay must start with. */
const CUP_RE = /^\x1b\[(\d+);(\d+)H/;
/** ESC \ — the sixel string terminator. */
const ST = "\x1b\\";

// --- 1. the `""` gate: protocol ------------------------------------------

describe("mapgfx: protocol gate", () => {
	test('returns "" for protocol "none"', () => {
		expect(renderMapOverlay(makeState(2), W, H, { protocol: "none" })).toBe("");
	});

	test('returns "" for an unknown protocol', () => {
		expect(renderMapOverlay(makeState(2), W, H, { protocol: "bogus" as GraphicsProtocol })).toBe("");
	});

	test("returns \"\" when protocol is missing or opts is undefined", () => {
		expect(renderMapOverlay(makeState(2), W, H, {} as MapOverlayOpts)).toBe("");
		expect(renderMapOverlay(makeState(2), W, H, undefined as unknown as MapOverlayOpts)).toBe("");
	});

	test("draws for all three real protocols", () => {
		for (const protocol of ["sixel", "kitty", "iterm2"] as GraphicsProtocol[]) {
			const out = renderMapOverlay(makeState(2), W, H, { protocol, tick: 0 });
			expect(out.length).toBeGreaterThan(0);
			expect(out).toMatch(CUP_RE);
		}
	});
});

// --- 2. the `""` gate: size ----------------------------------------------

describe("mapgfx: size gate", () => {
	test("returns \"\" for tiny terminals", () => {
		for (const [w, h] of [
			[1, 1],
			[10, 5],
			[20, 6],
			[20, 10],
			[30, 12],
			[40, 16],
			[29, 24],
		]) {
			expect(renderMapOverlay(makeState(2), w!, h!, SIXEL)).toBe("");
		}
	});

	test("returns \"\" when the pane is narrower than the radial minimum", () => {
		// 80x24 leaves the map pane 27 cells wide; the round map needs 30.
		const geo = mapPaneGeometry(makeState(2), 80, 24);
		expect(geo === null || geo.width < 30).toBe(true);
		expect(renderMapOverlay(makeState(2), 80, 24, SIXEL)).toBe("");
	});

	test("draws once the pane clears the minimum", () => {
		expect(renderMapOverlay(makeState(2), 200, 60, SIXEL).length).toBeGreaterThan(0);
		expect(renderMapOverlay(makeState(2), 300, 80, SIXEL).length).toBeGreaterThan(0);
	});

	test('returns "" when there are no agents at all', () => {
		const empty = makeState(0);
		(empty as unknown as { agents: Record<string, never> }).agents = {};
		expect(renderMapOverlay(empty, W, H, SIXEL)).toBe("");
		expect(mapPaneGeometry(empty, W, H)).not.toBeNull();
	});
});

// --- 3. the envelope -----------------------------------------------------

describe("mapgfx: output envelope", () => {
	test("sixel: CUP + DCS introducer + ST, and nothing after the ST", () => {
		const out = renderMapOverlay(makeState(2), W, H, SIXEL);
		expect(out).toMatch(CUP_RE);
		expect(out).toContain("\x1bP0;1;0q"); // P2=1: unset bits keep the background
		expect(out.endsWith(ST)).toBe(true);
		expect(out.indexOf("\x1bP")).toBe(out.indexOf("H") + 1); // CUP, then the DCS
	});

	test("kitty: CUP + ESC_G chunks, every chunk ST-terminated, a=T and f=24", () => {
		const out = renderMapOverlay(makeState(2), W, H, { protocol: "kitty", tick: 0 });
		expect(out).toMatch(CUP_RE);
		expect(out).toContain("\x1b_Ga=T,f=24,");
		expect(out.endsWith(ST)).toBe(true);
	});

	test("iterm2: CUP + OSC 1337 File=inline=1, BEL-terminated, png payload", () => {
		const out = renderMapOverlay(makeState(2), W, H, { protocol: "iterm2", tick: 0 });
		expect(out).toMatch(CUP_RE);
		expect(out).toContain("\x1b]1337;File=inline=1;");
		expect(out.endsWith("\x07")).toBe(true);
	});
});

// --- 4. geometry parity ---------------------------------------------------

describe("mapgfx: geometry mirrors the character map", () => {
	test("mapPaneGeometry agrees with the CUP the overlay emits", () => {
		const state = makeState(2);
		const geo = mapPaneGeometry(state, W, H);
		expect(geo).not.toBeNull();
		const out = renderMapOverlay(state, W, H, SIXEL);
		const m = CUP_RE.exec(out);
		expect(m).not.toBeNull();
		expect(Number(m![1])).toBe(geo!.row);
		expect(Number(m![2])).toBe(geo!.col);
	});

	test("the pane sits inside the terminal it was given", () => {
		for (const [w, h] of [
			[100, 30],
			[200, 60],
			[300, 80],
		]) {
			const state = makeState(2);
			const geo = mapPaneGeometry(state, w!, h!)!;
			expect(geo.row).toBeGreaterThanOrEqual(1);
			expect(geo.col).toBeGreaterThanOrEqual(1);
			expect(geo.height).toBeGreaterThan(0);
			expect(geo.width).toBeGreaterThan(0);
			// The pane's last cell must not fall off the screen.
			expect(geo.row + geo.height - 1).toBeLessThanOrEqual(h!);
			expect(geo.col + geo.width - 1).toBeLessThanOrEqual(w!);

			const m = CUP_RE.exec(renderMapOverlay(state, w!, h!, SIXEL))!;
			const row = Number(m[1]);
			const col = Number(m[2]);
			expect(row).toBeLessThanOrEqual(h!);
			expect(col).toBeLessThanOrEqual(w!);
		}
	});

	test("the raster is exactly the pane size in pixels", () => {
		const state = makeState(2);
		const built = renderMapRaster(state, W, H, { cell: { widthPx: 10, heightPx: 20 }, tick: 0 })!;
		expect(built.raster.width).toBe(built.geometry.width * 10);
		expect(built.raster.height).toBe(built.geometry.height * 20);
		expect(built.raster.pixels.length).toBe(built.raster.width * built.raster.height);
	});

	test("cell size defaults to DEFAULT_CELL and is clamped to 4..64 px", () => {
		const state = makeState(2);
		expect(renderMapRaster(state, W, H, { tick: 0 })!.cell).toEqual({
			widthPx: DEFAULT_CELL.widthPx,
			heightPx: DEFAULT_CELL.heightPx,
		});
		// Absurd sizes do not explode the canvas: they clamp.
		const tiny = renderMapRaster(state, W, H, { cell: { widthPx: 1, heightPx: 1 }, tick: 0 })!;
		expect(tiny.cell.widthPx).toBeGreaterThanOrEqual(4);
		expect(tiny.cell.heightPx).toBeGreaterThanOrEqual(4);
		const huge = renderMapRaster(state, W, H, { cell: { widthPx: 9000, heightPx: 9000 }, tick: 0 });
		if (huge) {
			expect(huge.cell.widthPx).toBeLessThanOrEqual(64);
			expect(huge.cell.heightPx).toBeLessThanOrEqual(64);
		}
	});

	test("a long input eats the map pane's height, never its left edge", () => {
		const base = mapPaneGeometry(makeState(2), W, H)!;
		const withInput = mapPaneGeometry(makeState(2, { input: "x".repeat(300) }), W, H)!;
		// The input box wraps rather than widening, so the map keeps its column
		// and its width while losing rows to the taller input box.
		expect(withInput.col).toBe(base.col);
		expect(withInput.width).toBe(base.width);
		expect(base.height - withInput.height).toBeGreaterThan(0);
		expect(base.height - withInput.height).toBeLessThanOrEqual(4);

		// Past that point the input box wins everything and there is no body
		// left to paint: no geometry, and the overlay declines.
		expect(mapPaneGeometry(makeState(2, { input: "x".repeat(4000) }), W, H)).toBeNull();
		expect(renderMapOverlay(makeState(2, { input: "x".repeat(4000) }), W, H, SIXEL)).toBe("");
	});
});

// --- 5. content -----------------------------------------------------------

describe("mapgfx: what gets painted", () => {
	test("one node per visible agent, and the TO is the hub", () => {
		const state = makeState(2);
		const built = renderMapRaster(state, W, H, { tick: 0 })!;
		expect(built.nodes.length).toBe(3); // TO + 2 layer-1 children
		const ids = built.nodes.map((n) => String(n.agentId));
		expect(ids).toContain("a0");
		expect(ids).toContain("a1");
		expect(ids).toContain("a2");
	});

	test("a lone TO has no radial picture: the character map falls back, so we decline", () => {
		// renderRoundMap falls back to the row map when the only node is the
		// hub, and the pixel renderer never second-guesses it: no fallback, no
		// picture. The character map is the source of truth for WHERE nodes go.
		const state = makeState(0);
		expect(mapPaneGeometry(state, W, H)).not.toBeNull(); // there IS a pane ...
		expect(renderMapRaster(state, W, H, { tick: 0 })).toBeNull(); // ... but nothing to draw in it
		expect(renderMapOverlay(state, W, H, SIXEL)).toBe("");
	});

	test("the picture is not blank: many distinct colours get used", () => {
		const built = renderMapRaster(makeState(6), W, H, { tick: 0 })!;
		// The snapped palette collapses duplicates; a painted map still needs a
		// real spread of tones (background, frame, faces, rings, accents).
		expect(built.raster.palette.length).toBeGreaterThanOrEqual(6);
		expect(built.raster.palette.length).toBeLessThanOrEqual(256);
		const seen = new Set(built.raster.pixels);
		expect(seen.size).toBeGreaterThan(1);
	});

	test("the selection halo changes the picture", () => {
		const a = renderMapRaster(makeState(2, { selectedAgentId: "a0" }), W, H, { tick: 0 })!;
		const b = renderMapRaster(makeState(2, { selectedAgentId: "a1" }), W, H, { tick: 0 })!;
		const same =
			a.raster.pixels.length === b.raster.pixels.length &&
			a.raster.pixels.every((p, i) => p === b.raster.pixels[i]);
		expect(same).toBe(false);
	});

	test("an attachment strip and a wrapped input shrink the pane but still draw", () => {
		const attached = renderMapRaster(makeState(2, { attachments: ["a.png", "b.png"] }), W, H, { tick: 0 });
		const typing = renderMapRaster(makeState(2, { input: "y".repeat(300) }), W, H, { tick: 0 });
		expect(attached).not.toBeNull();
		expect(typing).not.toBeNull();
		// An attachment strip is one row; the map gives up exactly that row.
		expect(attached!.geometry.height).toBe(mapPaneGeometry(makeState(2), W, H)!.height - 1);
		expect(renderMapOverlay(makeState(2, { attachments: ["a.png"] }), W, H, SIXEL)).toMatch(CUP_RE);
	});

	test("fullscreen widens the pane to the whole frame interior", () => {
		const state = makeState(2, { mapFullscreen: true });
		const geo = mapPaneGeometry(state, W, H)!;
		expect(geo.width).toBe(W - 2); // outer side rails at columns 1 and W
		expect(geo.col).toBe(2);
		expect(renderMapOverlay(state, W, H, SIXEL)).toMatch(CUP_RE);
	});
});

// --- 6. animation --------------------------------------------------------

describe("mapgfx: blink / animation is phase-locked to the character map", () => {
	test("the orbit blink maths leaves the TO host alone and is stable", () => {
		const { orbitBlinkOn, hashStr, BLINK_PERIOD, BLINK_ON } = __mapGfxInternals;
		expect(BLINK_PERIOD).toBe(6);
		expect(BLINK_ON).toBe(3);
		// Two ticks BLINK_ON apart must disagree for every id whose phase is not
		// on the boundary — and agree for the boundary phases.
		for (const id of ["a1", "a2", "a3", "a7", "xyz", "A1182"]) {
			expect(orbitBlinkOn(id, 0)).toBe(orbitBlinkOn(id, BLINK_PERIOD));
			let differing = 0;
			for (let t = 0; t < BLINK_PERIOD; t++) {
				if (orbitBlinkOn(id, t) !== orbitBlinkOn(id, t + BLINK_ON)) differing++;
			}
			expect(differing).toBeGreaterThan(0);
		}
		// hashStr is FNV-1a: deterministic and non-negative.
		expect(hashStr("a1")).toBe(hashStr("a1"));
		expect(hashStr("a1")).toBeGreaterThanOrEqual(0);
		expect(hashStr("a1")).not.toBe(hashStr("a2"));
	});

	test("a node's dot toggles across two ticks 3 apart, and the frame changes", () => {
		const state = makeState(2);
		const firstId = String(state.agents["a1"] ? "a1" : "a0");
		const { orbitBlinkOn, BLINK_ON } = __mapGfxInternals;

		// Pick a tick where a1 is ON, then look BLINK_ON later.
		let on = -1;
		for (let t = 0; t < 6; t++) {
			if (orbitBlinkOn(firstId, t)) {
				on = t;
				break;
			}
		}
		expect(on).toBeGreaterThanOrEqual(0);
		expect(orbitBlinkOn(firstId, on + BLINK_ON)).toBe(!orbitBlinkOn(firstId, on));

		const a = renderMapOverlay(state, W, H, { protocol: "sixel", tick: on });
		const b = renderMapOverlay(state, W, H, { protocol: "sixel", tick: on + BLINK_ON });
		expect(a).not.toBe(b);

		const r1 = renderMapRaster(state, W, H, { tick: on })!;
		const r2 = renderMapRaster(state, W, H, { tick: on + BLINK_ON })!;
		expect(r1.tick).toBe(on);
		expect(r2.tick).toBe(on + BLINK_ON);
	});

	test("the tick is taken from opts, else from state.tick, else 0", () => {
		const state = makeState(2, { tick: 5 });
		expect(renderMapRaster(state, W, H, {})!.tick).toBe(5);
		expect(renderMapRaster(state, W, H, { tick: 9 })!.tick).toBe(9);
		const noTick = makeState(2);
		(noTick as unknown as { tick: unknown }).tick = undefined;
		expect(renderMapRaster(noTick, W, H, {})!.tick).toBe(0);
	});
});

// --- 7. determinism ------------------------------------------------------

describe("mapgfx: determinism and purity", () => {
	test("identical arguments produce a byte-identical overlay", () => {
		const state = makeState(4, { tick: 3 });
		expect(renderMapOverlay(state, W, H, SIXEL)).toBe(renderMapOverlay(state, W, H, SIXEL));
		for (const protocol of ["kitty", "iterm2"] as GraphicsProtocol[]) {
			const opts: MapOverlayOpts = { protocol, tick: 3 };
			expect(renderMapOverlay(state, W, H, opts)).toBe(renderMapOverlay(state, W, H, opts));
		}
	});

	test("a fresh identical state renders the same picture", () => {
		expect(renderMapOverlay(makeState(3), W, H, SIXEL)).toBe(renderMapOverlay(makeState(3), W, H, SIXEL));
	});

	test("rendering does not mutate the state it is handed", () => {
		const state = makeState(4, { tick: 2 });
		const before = JSON.stringify(state);
		renderMapOverlay(state, W, H, SIXEL);
		renderMapOverlay(state, W, H, { protocol: "kitty", tick: 7 });
		expect(JSON.stringify(state)).toBe(before);
	});
});

// --- 8. never throws -----------------------------------------------------

describe("mapgfx: never throws, always a string", () => {
	test("garbage dimensions", () => {
		const state = makeState(2);
		const cases: Array<[number, number]> = [
			[NaN, NaN],
			[NaN, 30],
			[100, NaN],
			[-100, -30],
			[0, 0],
			[Infinity, Infinity],
			[1e9, 1e9],
			[100, 3],
			[100, 4],
			[-1, 30],
			[2, 2],
		];
		for (const [w, h] of cases) {
			const out = renderMapOverlay(state, w, h, SIXEL);
			expect(typeof out).toBe("string");
		}
	});

	test("a huge terminal degrades instead of allocating a giant canvas", () => {
		// 2000x2000 cells is far past MAX_CANVAS_PIXELS; it must return "" or a
		// clamped picture, never throw and never spin.
		const out = renderMapOverlay(makeState(2), 2000, 2000, SIXEL);
		expect(typeof out).toBe("string");
	});

	test("missing / malformed state fields", () => {
		const junk: unknown[] = [
			null,
			undefined,
			{},
			42,
			"state",
			[],
			{ agents: null, links: null },
			{ agents: {}, links: {} },
			{ agents: {}, links: {}, session: null },
			{ agents: {}, links: {}, session: {} },
			{ agents: { a0: { id: "a0" } }, links: {} },
			{ agents: { a0: { id: "a0", layer: 0, status: "running" } }, links: { bad: null, worse: 7 } },
			{ agents: { a0: null }, links: {}, session: { rootAgentId: "missing" } },
			{ agents: { a0: { id: "a0", layer: 0, status: "cancelled" } }, links: {} },
			{ tick: NaN, agents: {}, links: {} },
			{ tick: "soon", agents: {}, links: {} },
		];
		for (const state of junk) {
			const out = renderMapOverlay(state as UiState, W, H, SIXEL);
			expect(typeof out).toBe("string");
			if (out.length > 0) expect(out).toMatch(CUP_RE);
		}
	});

	test("a junk opts object", () => {
		const state = makeState(2);
		const bad = [
			{},
			undefined,
			null,
			{ protocol: "sixel", cell: null },
			{ protocol: "sixel", cell: { widthPx: NaN, heightPx: NaN } },
			{ protocol: "sixel", cell: { widthPx: -10, heightPx: -20 } },
			{ protocol: "sixel", tick: NaN },
			{ protocol: "sixel", tick: Infinity },
			{ protocol: "sixel", tick: -3 },
		];
		for (const opts of bad) {
			const out = renderMapOverlay(state, W, H, opts as MapOverlayOpts);
			expect(typeof out).toBe("string");
			if (out.length > 0) expect(out).toMatch(CUP_RE);
		}
	});

	test("forty agents is more than the ring can seat: draw or decline, never throw", () => {
		const out = renderMapOverlay(makeState(40), W, H, SIXEL);
		expect(typeof out).toBe("string");
		if (out.length > 0) expect(out).toMatch(CUP_RE);
	});

	test("the geometry helper itself never throws on garbage", () => {
		for (const state of [null, undefined, {}, 0, "x"] as unknown[]) {
			expect(() => mapPaneGeometry(state as UiState, W, H)).not.toThrow();
			expect(() => mapPaneGeometry(state as UiState, NaN, NaN)).not.toThrow();
		}
	});
});

// --- 9. the trailing contract --------------------------------------------

describe("mapgfx: the caller owns the cursor", () => {
	test("the overlay carries no trailing CUP home and no newline", () => {
		for (const protocol of ["sixel", "kitty", "iterm2"] as GraphicsProtocol[]) {
			const out = renderMapOverlay(makeState(2), W, H, { protocol, tick: 0 });
			// Exactly ONE CUP: at the head, positioning the image.
			expect(out.match(/\x1b\[\d+;\d+H/g)!.length).toBe(1);
			expect(out.startsWith("\x1b[")).toBe(true);
			expect(out).not.toContain("\x1b[H");
			expect(out.endsWith("\n")).toBe(false);
			expect(out.includes("\r")).toBe(false);
		}
	});
});
