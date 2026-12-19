import { describe, expect, test } from "bun:test";
import { mapPaneGeometry, renderMapOverlay, renderMapRaster } from "../src/mapgfx";
import type { GraphicsProtocol } from "../src/graphics";
import { OVERLAY_CELL, OVERLAY_H, OVERLAY_W, deepClone, perfAgent, perfOverlayState } from "./perf-kit";

// ---------------------------------------------------------------------------
// PERFORMANCE REGRESSION — the overlay memo in src/mapgfx.ts.
//
// The pixel overlay is re-encoded every tick (7-274 ms/tick measured before the
// memo). The memo is an OPTIMISATION and must be INVISIBLE: `renderMapOverlay`
// is a pure function of (state, width, height, protocol, cell, tick), so a
// memoised call must return exactly the bytes a cold renderer would.
//
// The clock inside the overlay is PHASE-LOCKED with the character map:
//   BLINK_PERIOD = 6 (orbit dots)  x  PACKET_PERIOD = 8 (wire packets)
//   => the encoded picture repeats with period lcm(6, 8) = 24 ticks.
// A memo that bucketed the tick more coarsely (e.g. tick % 6) would silently
// freeze the animation; a memo that never misses would freeze it too. Both are
// pinned here.
//
// All assertions are PAIRS: "what a warm cache returned" vs "what a
// never-rendered deep clone of the same state returns".
// ---------------------------------------------------------------------------

const SIXEL_CELL = OVERLAY_CELL;

function overlay(
	state: any,
	opts: { protocol: GraphicsProtocol; tick?: number; cell?: { widthPx: number; heightPx: number } },
	w = OVERLAY_W,
	h = OVERLAY_H,
): string {
	return renderMapOverlay(state, w, h, opts);
}

/** A cold cache: same content, all-new object identities. */
function cold(state: any) {
	return deepClone(state);
}

describe("perf: mapgfx overlay memo — repeated calls are stable", () => {
	test("the same (state, width, height, opts) returns the identical string every time", () => {
		const state = perfOverlayState();
		for (const protocol of ["sixel", "kitty", "iterm2"] as GraphicsProtocol[]) {
			const a = overlay(state, { protocol, cell: SIXEL_CELL, tick: 0 });
			expect(a.length).toBeGreaterThan(0);
			expect(overlay(state, { protocol, cell: SIXEL_CELL, tick: 0 })).toBe(a);
			expect(overlay(state, { protocol, cell: SIXEL_CELL, tick: 0 })).toBe(a);
		}
	});

	test("a deep clone rendered cold equals the warm call, for every tick of one period", () => {
		const state = perfOverlayState();
		const original = cold(state); // a private copy to compare against, never reused
		for (let tick = 0; tick < 24; tick++) {
			const warm = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick });
			const coldRender = overlay(cold(original), { protocol: "sixel", cell: SIXEL_CELL, tick });
			expect(coldRender).toBe(warm);
		}
	});

	test("the tick comes from opts.tick, else state.tick — and both routes agree", () => {
		for (const tick of [0, 5, 13, 24]) {
			const viaOpts = overlay(perfOverlayState({ tick: 999 }), { protocol: "sixel", cell: SIXEL_CELL, tick });
			const viaState = overlay(perfOverlayState({ tick }), { protocol: "sixel", cell: SIXEL_CELL });
			expect(viaState).toBe(viaOpts);
		}
	});

	test("an in-place state.tick bump is picked up (the animation clock is not frozen)", () => {
		const state = perfOverlayState();
		const at0 = overlay(state, { protocol: "sixel", cell: SIXEL_CELL });
		// Bump the tick IN PLACE on the very object the cache just saw.
		(state as any).tick = 5;
		const at5 = overlay(state, { protocol: "sixel", cell: SIXEL_CELL });
		expect(at5).not.toBe(at0);
		expect(at5).toBe(overlay(cold(state), { protocol: "sixel", cell: SIXEL_CELL }));
	});
});

describe("perf: mapgfx overlay memo — the 24-tick animation period is preserved", () => {
	test("tick and tick+24 produce the identical string (period = lcm(6, 8))", () => {
		const state = perfOverlayState();
		for (let tick = 0; tick < 24; tick++) {
			const a = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick });
			const b = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: tick + 24 });
			const c = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: tick + 48 });
			expect(b).toBe(a);
			expect(c).toBe(a);
			// ... and the cold (never-cached) render at tick+24 agrees too, so the
			// period is a property of the renderer, not of the memo.
			expect(overlay(deepClone(state), { protocol: "sixel", cell: SIXEL_CELL, tick: tick + 24 })).toBe(a);
		}
	});

	test("tick and tick+25 produce DIFFERENT strings (the tick is not bucketed more coarsely)", () => {
		const state = perfOverlayState();
		// tick 0 vs tick 25: differs at HEAD and must still differ after memoising.
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 25 })).not.toBe(
			overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }),
		);
		// tick 10 vs tick 11: adjacent ticks also differ (the blink phase moves).
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 11 })).not.toBe(
			overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 10 }),
		);
	});

	test("the period holds for all three protocols", () => {
		const state = perfOverlayState();
		for (const protocol of ["sixel", "kitty", "iterm2"] as GraphicsProtocol[]) {
			for (const tick of [0, 4, 9, 17]) {
				expect(overlay(state, { protocol, cell: SIXEL_CELL, tick: tick + 24 })).toBe(
					overlay(state, { protocol, cell: SIXEL_CELL, tick }),
				);
				expect(overlay(state, { protocol, cell: SIXEL_CELL, tick: tick + 24 })).toBe(
					overlay(cold(state), { protocol, cell: SIXEL_CELL, tick: tick + 24 }),
				);
			}
		}
	});
});

describe("perf: mapgfx overlay memo — a changed state matches the uncached expectation", () => {
	/** Warm the cache on `before`, then compare the mutated state to a cold clone of it. */
	function mutateAndCompare(
		mutate: (state: any) => void,
		opts: { protocol: GraphicsProtocol; tick?: number; cell?: { widthPx: number; heightPx: number } } = {
			protocol: "sixel",
			cell: SIXEL_CELL,
			tick: 0,
		},
	): { before: string; after: string; coldAfter: string } {
		const state = perfOverlayState();
		const before = overlay(state, opts);
		mutate(state);
		const after = overlay(state, opts);
		const coldAfter = overlay(cold(state), opts);
		expect(after).toBe(coldAfter);
		return { before, after, coldAfter };
	}

	test("an agent added in place is detected", () => {
		const { before, after } = mutateAndCompare((s) => {
			s.agents["a5"] = perfAgent({
				id: "a5",
				name: "Child5",
				layer: 1,
				parentId: "a0",
				status: "running",
				createdAt: 6,
			});
		});
		expect(after).not.toBe(before);
	});

	test("an agent removed in place is detected", () => {
		const { before, after } = mutateAndCompare((s) => {
			delete s.agents["a4"];
		});
		expect(after).not.toBe(before);
	});

	test("a status change on a visible agent is detected", () => {
		const { before, after } = mutateAndCompare((s) => {
			s.agents["a1"].status = "idle";
			s.agents["a3"].status = "running";
		});
		expect(after).not.toBe(before);
	});

	test("selectedAgentId changed in place is detected", () => {
		const { before, after } = mutateAndCompare((s) => {
			s.selectedAgentId = "a2";
		});
		expect(after).not.toBe(before);
	});

	test("a link change is detected", () => {
		const { before, after } = mutateAndCompare((s) => {
			s.links["a0|a1"] = {
				key: "a0|a1",
				aId: "a0",
				bId: "a1",
				aName: "TO",
				bName: "Child1",
				aLayer: 0,
				bLayer: 1,
				lastFrom: "a",
				lastTs: 200,
				count: 1,
				preview: "hello",
			};
		});
		expect(after).not.toBe(before);
	});

	test("protocol change re-encodes (sixel != kitty != iterm2)", () => {
		const state = perfOverlayState();
		const sixel = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 });
		const kitty = overlay(state, { protocol: "kitty", cell: SIXEL_CELL, tick: 0 });
		const iterm = overlay(state, { protocol: "iterm2", cell: SIXEL_CELL, tick: 0 });
		expect(kitty).not.toBe(sixel);
		expect(iterm).not.toBe(sixel);
		expect(kitty).not.toBe(iterm);
		// ... and each protocol's memo entry is independent of the others.
		expect(overlay(state, { protocol: "kitty", cell: SIXEL_CELL, tick: 0 })).toBe(kitty);
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 })).toBe(sixel);
		expect(overlay(cold(state), { protocol: "kitty", cell: SIXEL_CELL, tick: 0 })).toBe(kitty);
	});

	test("a cell-size change is detected", () => {
		const state = perfOverlayState();
		const small = overlay(state, { protocol: "sixel", cell: { widthPx: 10, heightPx: 20 }, tick: 0 });
		const big = overlay(state, { protocol: "sixel", cell: { widthPx: 12, heightPx: 24 }, tick: 0 });
		expect(big).not.toBe(small);
		expect(overlay(state, { protocol: "sixel", cell: { widthPx: 10, heightPx: 20 }, tick: 0 })).toBe(small);
		expect(overlay(cold(state), { protocol: "sixel", cell: { widthPx: 12, heightPx: 24 }, tick: 0 })).toBe(big);
	});

	test("a width or height change is detected, and each size caches independently", () => {
		const state = perfOverlayState();
		const at100 = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 30);
		const at110 = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 110, 30);
		const atTall = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 36);
		expect(at110).not.toBe(at100);
		expect(atTall).not.toBe(at100);
		// The cache must not confuse the geometries.
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 30)).toBe(at100);
		expect(overlay(cold(state), { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 110, 30)).toBe(at110);
		expect(overlay(cold(state), { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 36)).toBe(atTall);
	});

	test("a failed geometry gate still returns \"\" after a successful render (negatives are not poisoned)", () => {
		const state = perfOverlayState();
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 30).length).toBeGreaterThan(0);
		// Too small for the round map: the memo must not serve the big picture.
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 40, 12)).toBe("");
		expect(overlay(state, { protocol: "none" }, 100, 30)).toBe("");
		expect(overlay(state, { protocol: "bogus" as GraphicsProtocol }, 100, 30)).toBe("");
		// ... and the good geometry still renders afterwards.
		expect(overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 30)).toBe(
			overlay(cold(state), { protocol: "sixel", cell: SIXEL_CELL, tick: 0 }, 100, 30),
		);
	});
});

describe("perf: mapgfx raster memo — renderMapRaster stays consistent with the overlay", () => {
	test("renderMapRaster is pure and clone-stable across a period", () => {
		const state = perfOverlayState();
		for (let tick = 0; tick < 24; tick++) {
			const a = renderMapRaster(state, OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick });
			const b = renderMapRaster(cold(state), OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick });
			expect(a).not.toBeNull();
			expect(b).not.toBeNull();
			expect(b!.raster.width).toBe(a!.raster.width);
			expect(b!.raster.height).toBe(a!.raster.height);
			expect(b!.raster.width).toBe(a!.geometry.width * SIXEL_CELL.widthPx);
			expect(b!.raster.height).toBe(a!.geometry.height * SIXEL_CELL.heightPx);
			expect(b!.geometry).toEqual(a!.geometry);
			expect(b!.tick).toBe(a!.tick);
			expect(b!.nodes.length).toBe(a!.nodes.length);
			expect(Array.from(b!.raster.pixels)).toEqual(Array.from(a!.raster.pixels));
		}
	});

	test("renderMapRaster returns the same picture the overlay encodes (no split-brain memo)", () => {
		const state = perfOverlayState();
		for (const tick of [0, 7, 24, 31]) {
			const raster = renderMapRaster(state, OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick })!;
			const over = overlay(state, { protocol: "sixel", cell: SIXEL_CELL, tick });
			expect(raster).not.toBeNull();
			expect(over.startsWith(`\x1b[${raster.geometry.row};${raster.geometry.col}H`)).toBe(true);
			// A cold raster must match the warm one exactly (pixel-for-pixel).
			const coldRaster = renderMapRaster(cold(state), OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick })!;
			expect(Array.from(coldRaster.raster.pixels)).toEqual(Array.from(raster.raster.pixels));
		}
	});

	test("a tick and tick+24 raster are identical; tick and tick+25 differ", () => {
		const state = perfOverlayState();
		const r0 = renderMapRaster(state, OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick: 0 })!;
		const r24 = renderMapRaster(state, OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick: 24 })!;
		const r25 = renderMapRaster(state, OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick: 25 })!;
		expect(Array.from(r24.raster.pixels)).toEqual(Array.from(r0.raster.pixels));
		expect(Array.from(r25.raster.pixels)).not.toEqual(Array.from(r0.raster.pixels));
	});

	test("geometry is stable: mapPaneGeometry returns the same pane the raster paints into", () => {
		const state = perfOverlayState();
		const geo = mapPaneGeometry(state, OVERLAY_W, OVERLAY_H);
		expect(geo).not.toBeNull();
		for (const tick of [0, 3, 24, 47]) {
			const raster = renderMapRaster(state, OVERLAY_W, OVERLAY_H, { cell: SIXEL_CELL, tick })!;
			expect(raster.geometry).toEqual(geo!);
		}
	});
});
