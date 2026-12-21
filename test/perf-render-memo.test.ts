import { describe, expect, test } from "bun:test";
import { renderFrame, renderInputLines } from "../src/render";
import { plainWidth, strWidth, stripAnsi } from "../src/format";
import { applyEvent, createClientState, scrollTranscript, toggleCollapsed, cycleAgent } from "../src/tui";
import { PERF_STATE, PERF_T0, assertFrameDims, deepClone, perfLog, perfState } from "./perf-kit";

// ---------------------------------------------------------------------------
// PERFORMANCE REGRESSION — the per-entry memo in src/render.ts.
//
// `renderFrame` re-wraps every log entry on every frame (the conversation pane
// is the hot path: 35-41 ms/tick was measured before the memo). The memo is an
// OPTIMISATION and must be INVISIBLE: whatever it keys on (object identity, a
// WeakMap per LogEntry, a field hash), the bytes it returns must equal the
// bytes an uncached renderer would produce.
//
// These tests therefore assert only INVARIANTS, never the cache:
//   * repeated calls on the same state → identical string
//   * a freshly deep-cloned (identity-distinct) state → identical string
//   * an in-place MUTATION of the live state (which is exactly what applyEvent
//     and the tick loop do) → identical to a clone taken after the mutation
//   * the frame shape contract (exactly `height` lines of exactly `width`
//     display columns) across the width/height sweep
// ---------------------------------------------------------------------------

/** A cold cache: a structurally equal state whose object identities are all new. */
function cold(state = PERF_STATE) {
	return deepClone(state);
}

describe("perf: render.ts memo — output equivalence", () => {
	test("repeated renderFrame calls on one state return the identical string", () => {
		for (const [w, h] of [
			[80, 24],
			[100, 30],
			[60, 20],
		] as const) {
			const a = renderFrame(PERF_STATE, w, h);
			const b = renderFrame(PERF_STATE, w, h);
			const c = renderFrame(PERF_STATE, w, h);
			expect(b).toBe(a);
			expect(c).toBe(a);
		}
	});

	test("a deep-cloned state (a cold cache) renders byte-identically to the warm one", () => {
		for (const [w, h] of [
			[80, 24],
			[100, 30],
			[140, 40],
		] as const) {
			// Warm the cache on the original, then render an equal-but-distinct
			// object graph: the memo must not change a single byte.
			const warm = renderFrame(PERF_STATE, w, h);
			const coldRender = renderFrame(cold(), w, h);
			expect(coldRender).toBe(warm);
			// ... and the clone is stable across its own repeats too.
			expect(renderFrame(cold(), w, h)).toBe(warm);
		}
	});

	test("two independently built, equal states render identically", () => {
		// Not a clone: built from scratch. No shared object identity anywhere.
		const a = perfState();
		const b = perfState();
		expect(renderFrame(b, 100, 30)).toBe(renderFrame(a, 100, 30));
	});

	test("the tick (which recolours but never reflows the transcript) never changes the cache result", () => {
		// state.tick is bumped in place every 100 ms frame. The conversation pane's
		// wrapped lines must not depend on it, but the frame as a whole does
		// (animation colour), so the cached render must equal a fresh clone at
		// the SAME tick.
		for (const tick of [0, 1, 3, 7, 8, 24, 25, 1001]) {
			const live = perfState({ tick });
			const cachedFirst = renderFrame(live, 100, 30);
			// Bump the tick IN PLACE on the very object the cache just saw.
			live.tick = tick + 1;
			const afterBump = renderFrame(live, 100, 30);
			const freshAtNextTick = renderFrame(perfState({ tick: tick + 1 }), 100, 30);
			expect(afterBump).toBe(freshAtNextTick);
			expect(afterBump).not.toBe(cachedFirst); // the animation really did move
		}
	});

	test("an in-place LogEntry field edit is invalidated (memo must not serve stale lines)", () => {
		const state = perfState();
		// At 100x30 the conversation pane is bottom-anchored, so the FIRST entry
		// ("Please inspect the repo") is scrolled off the top of the window: pick
		// an entry whose text is actually in the rendered frame, else the test
		// would assert against bytes the renderer legitimately never produced.
		const entry = state.logs["a0"]!.find((e) => e.id === "p6")!;
		const before = renderFrame(state, 100, 30);
		expect(stripAnsi(before)).toContain("Scout is now running.");

		// Mutate the entry OBJECT in place — no new object, no new array.
		entry.text = "REPLACED-IN-PLACE-MARKER scout is now running";
		const after = renderFrame(state, 100, 30);
		expect(after).not.toBe(before);
		expect(stripAnsi(after)).toContain("REPLACED-IN-PLACE-MARKER");
		// ... and it equals a clone of the mutated state.
		expect(after).toBe(renderFrame(deepClone(state), 100, 30));
	});

	test("a tool_result's `ok` flag flipping in place is invalidated", () => {
		const state = perfState();
		const entry = state.logs["a0"]!.find((e) => e.id === "p11")!;
		expect(entry.ok).toBe(false);
		const before = renderFrame(state, 100, 30);
		entry.ok = true;
		const after = renderFrame(state, 100, 30);
		expect(after).toBe(renderFrame(deepClone(state), 100, 30));
		expect(after).not.toBe(before);
	});

	test("pushing a new entry into the SAME logs array is picked up", () => {
		const state = perfState();
		const before = renderFrame(state, 100, 30);
		// applyEvent pushes into state.logs[id] in place: same array object.
		applyEvent(
			state,
			{
				event: "agent.log",
				sessionId: "s1",
				data: { agentId: "a0", entry: perfLog({ id: "new1", ts: PERF_T0 + 20_000, type: "user", text: "FRESH-ENTRY-MARKER hi" }) },
			},
			PERF_T0,
		);
		const after = renderFrame(state, 100, 30);
		expect(after).not.toBe(before);
		expect(stripAnsi(after)).toContain("FRESH-ENTRY-MARKER");
		expect(after).toBe(renderFrame(deepClone(state), 100, 30));
	});

	test("a streaming delta on the same pending object is picked up", () => {
		const state = perfState();
		const before = renderFrame(state, 100, 30);
		expect(stripAnsi(before)).toContain("I will re-run the test suite");
		applyEvent(
			state,
			{ event: "agent.delta", sessionId: "s1", data: { agentId: "a0", text: " STREAM-DELTA-MARKER", kind: "content" } },
			PERF_T0,
		);
		const after = renderFrame(state, 100, 30);
		expect(after).not.toBe(before);
		expect(stripAnsi(after)).toContain("STREAM-DELTA-MARKER");
		// The pending record is mutated in place by applyEvent, so the memo must
		// be revalidated on the mutated record, not on its identity.
		expect(after).toBe(renderFrame(deepClone(state), 100, 30));
	});

	test("in-place selection / scroll / input / collapse changes are all reflected", () => {
		const cases: Array<[string, (s: ReturnType<typeof perfState>) => void]> = [
			["selectedAgentId", (s) => void (s.selectedAgentId = "a2")],
			["scrollOffset", (s) => void (s.scrollOffset = 3)],
			["input", (s) => void (s.input = "a different composer line")],
			// The editing caret is an insertion point drawn INSIDE the input line: it
			// moves the block and the visible window without touching the transcript,
			// so the memo must not serve a stale input row either.
			["inputCursor", (s) => void (s.inputCursor = 6)],
			["collapsed", (s) => void (s.collapsed = true)],
			["banner", (s) => void (s.banner = { level: "info", text: "a banner", ts: PERF_T0 })],
			["agent.status", (s) => void (s.agents["a1"]!.status = "idle")],
			// The boxed genealogy chart draws a task snippet for the SELECTED agent
			// only (the trailing `▸ [Ln] name … — task` detail row); every other
			// agent's box carries just `[Ln] name <glyph>`. selectedAgentId is "a0",
			// so the task mutation has to target a0 or the frame is legitimately
			// byte-identical (nothing on screen changed).
			["agent.task", (s) => void (s.agents["a0"]!.task = "a rewritten task line")],
			// Only a running/queued agent is visible in the map: a new agent cloned
			// from the IDLE a4 would be filtered out of visibleAgents() and the
			// frame would legibly be unchanged. Clone a running one instead.
			["agent added", (s) => void (s.agents["a8"] = { ...s.agents["a5"]!, id: "a8", name: "Newcomer", layer: 5, parentId: "a4", createdAt: 99 })],
			// a4 is idle (filtered out of the map), so removing it is invisible:
			// remove the QUEUED a3, which does render.
			["agent removed", (s) => void delete s.agents["a3"]],
			["wire message", (s) => void s.wire.push({ ...s.wire[0]!, id: "w9", preview: "a fresh wire message" })],
		];
		for (const [name, mutate] of cases) {
			const state = perfState();
			const before = renderFrame(state, 100, 30);
			mutate(state);
			const after = renderFrame(state, 100, 30);
			// Whatever the mutation did, the cached render must equal a cold one.
			expect(after).toBe(renderFrame(deepClone(state), 100, 30));
			// ... and a mutation that changes the visible state must change bytes.
			if (name === "wire message") expect(after).toBe(before);
			else if (name !== "banner") expect(after).not.toBe(before);
		}
	});

	test("renderInputLines (the other wrapping hot path) is pure and clone-stable", () => {
		for (const w of [30, 40, 66, 100]) {
			const a = renderInputLines(PERF_STATE, w);
			const b = renderInputLines(cold(), w);
			expect(b).toEqual(a);
			expect(renderInputLines(PERF_STATE, w)).toEqual(a);
			for (const line of a) expect(strWidth(line)).toBe(w);
		}
	});
});

describe("perf: render.ts memo — the frame shape contract survives the sweep", () => {
	test("every swept width x height is exactly height lines of width columns", () => {
		const widths = [30, 34, 40, 60, 80, 100, 120, 200];
		const heights = [4, 5, 6, 8, 10, 12, 20, 24, 30, 45];
		for (const w of widths) {
			for (const h of heights) {
				const frame = renderFrame(PERF_STATE, w, h);
				assertFrameDims(frame, w, h);
				// Second call (memo hit) must be byte-identical.
				expect(renderFrame(PERF_STATE, w, h)).toBe(frame);
			}
		}
	});

	test("the shape contract holds for every scroll offset 0 / mid / max", () => {
		const state = perfState();
		// Find the scroll ceiling by walking to the end.
		let last = state.scrollOffset;
		for (let i = 0; i < 200; i++) {
			if (!scrollTranscript(state, 10)) break;
			last = state.scrollOffset;
		}
		expect(last).toBeGreaterThan(0);
		for (const offset of [0, Math.floor(last / 2), last]) {
			const s = perfState({ scrollOffset: offset });
			const frame = renderFrame(s, 100, 30);
			assertFrameDims(frame, 100, 30);
			expect(renderFrame(deepClone(s), 100, 30)).toBe(frame);
		}
	});

	test("collapsed and expanded states both hold the shape and differ from each other", () => {
		const expanded = perfState();
		const collapsedState = perfState();
		toggleCollapsed(collapsedState);
		expect(collapsedState.collapsed).toBe(true);
		for (const [w, h] of [
			[80, 24],
			[100, 30],
			[40, 12],
		] as const) {
			const a = renderFrame(expanded, w, h);
			const b = renderFrame(collapsedState, w, h);
			assertFrameDims(a, w, h);
			assertFrameDims(b, w, h);
			expect(b).not.toBe(a);
			expect(renderFrame(deepClone(collapsedState), w, h)).toBe(b);
		}
	});

	test("a narrow terminal (<30 cols) stacks the panes and still renders identically cached vs cold", () => {
		for (const w of [20, 24, 29, 30, 31]) {
			const frame = renderFrame(PERF_STATE, w, 24);
			assertFrameDims(frame, w, 24);
			expect(renderFrame(cold(), w, 24)).toBe(frame);
		}
	});

	test("a state built through createClientState + applyEvent renders clone-stably", () => {
		// createClientState (src/tui.ts:379) reads `snapshot.agents` as an ARRAY
		// (for (const a of list)) and derives the selection from
		// session.rootAgentId. Passing the Record shape silently yields 0 agents.
		const snapshot = {
			session: PERF_STATE.session,
			agents: Object.values(PERF_STATE.agents),
			logs: PERF_STATE.logs,
			wire: PERF_STATE.wire,
			maxAgents: PERF_STATE.maxAgents,
			slots: PERF_STATE.slots,
		} as any;
		const state = createClientState(snapshot);
		expect(Object.keys(state.agents).length).toBe(Object.keys(PERF_STATE.agents).length);
		expect(state.selectedAgentId).toBe("a0");
		const before = renderFrame(state, 100, 30);
		expect(stripAnsi(before)).toContain("Scout is now running.");
		applyEvent(
			state,
			{
				event: "agent.log",
				sessionId: "s1",
				data: { agentId: "a0", entry: perfLog({ id: "cx1", ts: PERF_T0 + 30_000, type: "assistant", text: "CREATE-STATE-MARKER ok" }) },
			},
			PERF_T0,
		);
		const after = renderFrame(state, 100, 30);
		expect(stripAnsi(after)).toContain("CREATE-STATE-MARKER");
		expect(after).toBe(renderFrame(deepClone(state), 100, 30));
	});

	test("cycleAgent across every agent keeps the frame valid and clone-stable", () => {
		const state = perfState();
		for (let i = 0; i < 10; i++) {
			cycleAgent(state, i % 2 === 0 ? 1 : -1);
			const frame = renderFrame(state, 100, 30);
			assertFrameDims(frame, 100, 30);
			expect(renderFrame(deepClone(state), 100, 30)).toBe(frame);
		}
	});

	test("a very long log (many entries, all cached) still renders exactly height lines", () => {
		const logs = [] as ReturnType<typeof perfLog>[];
		for (let i = 0; i < 120; i++) {
			logs.push(
				perfLog({
					id: `bulk${i}`,
					ts: PERF_T0 + i * 1000,
					type: i % 3 === 0 ? "assistant" : i % 3 === 1 ? "user" : "info",
					text: `entry ${i}: ` + "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(1 + (i % 4)),
				}),
			);
		}
		const state = perfState({ logs: { a0: logs, a2: [] }, scrollOffset: 5 });
		for (const h of [10, 24, 45]) {
			const frame = renderFrame(state, 100, h);
			assertFrameDims(frame, 100, h);
			expect(renderFrame(deepClone(state), 100, h)).toBe(frame);
		}
	});

	test("switching width between two frames does not serve the other width's wrapped lines", () => {
		// The memo keeps variants per width; a width switch must not leak.
		const state = perfState();
		const wide = renderFrame(state, 120, 30);
		const narrow = renderFrame(state, 60, 30);
		expect(narrow).not.toBe(wide);
		expect(renderFrame(state, 120, 30)).toBe(wide);
		expect(renderFrame(state, 60, 30)).toBe(narrow);
		// Every conversation column of the narrow frame is within the narrower pane.
		for (const line of stripAnsi(narrow).split("\n")) {
			expect(plainWidth(line)).toBe(60);
		}
	});
});
