import { describe, expect, test } from "bun:test";
import {
	BORDER_FX_ADVANCE,
	BORDER_FX_COLORS,
	BORDER_FX_COUNT,
	BORDER_FX_GLYPHS,
	BORDER_FX_TRAIL,
	decorateFrameBorder,
	perimeterCells,
	trailCells,
} from "../src/borderfx";
import { ANSI, charWidth, fg, plainWidth, stripAnsi, strWidth } from "../src/format";

// ---------------------------------------------------------------------------
// Fixtures: ANSI-styled frames that look like renderFrame() output
// ---------------------------------------------------------------------------

/** A 1-row border: `╭` + `─` fill + `╮`, every row exactly `width` columns. */
function boxedRow(width: number, left = "│", right = "│"): string {
	const inner = Math.max(0, width - 2);
	return fg(238) + left + "─".repeat(inner) + right + ANSI.reset;
}

/** A frame of `height` rows, each exactly `width` display columns and reset-terminated. */
function makeFrame(width: number, height: number): string[] {
	const lines: string[] = [];
	for (let r = 0; r < height; r++) {
		if (r === 0) lines.push(boxedRow(width, "╭", "╮"));
		else if (r === height - 1) lines.push(boxedRow(width, "╰", "╯"));
		else lines.push(boxedRow(width, "│", "│"));
	}
	return lines;
}

/** Every escape sequence in a row, in order. */
function escapes(row: string): string[] {
	return row.match(/\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g) ?? [];
}

/** The non-SGR escape sequences of a row (cursor moves, etc. — must never change). */
function nonSgrEscapes(row: string): string[] {
	return escapes(row).filter((e) => !/^\x1b\[[0-9;]*m$/.test(e));
}

/** Count of plain glyphs (code points) in a row. */
function glyphCount(row: string): number {
	return [...stripAnsi(row)].length;
}

/** The index-pairs of cells the overlay actually lit, decoded from the rendered output. */
function litGlyphs(row: string): string[] {
	return [...stripAnsi(row)].filter((ch) => BORDER_FX_GLYPHS.includes(ch));
}

// ---------------------------------------------------------------------------
// perimeterCells
// ---------------------------------------------------------------------------

describe("perimeterCells", () => {
	test("is a closed loop with no duplicates and the right length", () => {
		for (const [W, H] of [
			[4, 4],
			[5, 4],
			[4, 5],
			[10, 6],
			[80, 24],
			[200, 50],
			[7, 17],
		]) {
			const cells = perimeterCells(W, H);
			expect(cells.length).toBe(2 * (W + H) - 4);
			// no duplicate cells
			const keys = new Set(cells.map((c) => `${c.row},${c.col}`));
			expect(keys.size).toBe(cells.length);
			// every cell is on the outer rectangle
			for (const c of cells) {
				expect(c.row).toBeGreaterThanOrEqual(0);
				expect(c.row).toBeLessThan(H);
				expect(c.col).toBeGreaterThanOrEqual(0);
				expect(c.col).toBeLessThan(W);
				expect(c.row === 0 || c.row === H - 1 || c.col === 0 || c.col === W - 1).toBe(true);
			}
			// every outer-rectangle cell is covered exactly once
			let borderCount = 0;
			for (let r = 0; r < H; r++) {
				for (let c = 0; c < W; c++) {
					const onBorder = r === 0 || r === H - 1 || c === 0 || c === W - 1;
					if (onBorder) borderCount++;
				}
			}
			expect(borderCount).toBe(cells.length);
		}
	});

	test("starts at (0,0) and walks the rectangle clockwise", () => {
		const cells = perimeterCells(4, 3);
		expect(cells[0]).toEqual({ row: 0, col: 0 });
		expect(cells).toEqual([
			{ row: 0, col: 0 },
			{ row: 0, col: 1 },
			{ row: 0, col: 2 },
			{ row: 0, col: 3 }, // top edge, left -> right
			{ row: 1, col: 3 }, // right edge, top -> bottom
			{ row: 2, col: 3 },
			{ row: 2, col: 2 }, // bottom edge, right -> left
			{ row: 2, col: 1 },
			{ row: 2, col: 0 },
			{ row: 1, col: 0 }, // left edge, bottom -> top, no repeated corner
		]);
	});

	test("consecutive cells are grid-adjacent, including the wrap-around", () => {
		const cells = perimeterCells(9, 5);
		for (let i = 0; i < cells.length; i++) {
			const a = cells[i]!;
			const b = cells[(i + 1) % cells.length]!;
			const dist = Math.abs(a.row - b.row) + Math.abs(a.col - b.col);
			expect(dist).toBe(1);
		}
	});

	test("guards tiny and degenerate sizes without crashing or duplicating", () => {
		expect(perimeterCells(0, 0)).toEqual([]);
		expect(perimeterCells(0, 5)).toEqual([]);
		expect(perimeterCells(5, 0)).toEqual([]);
		expect(perimeterCells(-3, -3)).toEqual([]);

		// single row / single column collapse to that row / column
		expect(perimeterCells(3, 1)).toEqual([
			{ row: 0, col: 0 },
			{ row: 0, col: 1 },
			{ row: 0, col: 2 },
		]);
		expect(perimeterCells(1, 3)).toEqual([
			{ row: 0, col: 0 },
			{ row: 1, col: 0 },
			{ row: 2, col: 0 },
		]);
		expect(perimeterCells(1, 1)).toEqual([{ row: 0, col: 0 }]);

		// no duplicates anywhere in the degenerate range either
		for (let W = 1; W <= 6; W++) {
			for (let H = 1; H <= 6; H++) {
				const cells = perimeterCells(W, H);
				const keys = new Set(cells.map((c) => `${c.row},${c.col}`));
				expect(keys.size).toBe(cells.length);
				for (const c of cells) {
					expect(c.row).toBeGreaterThanOrEqual(0);
					expect(c.row).toBeLessThan(H);
					expect(c.col).toBeGreaterThanOrEqual(0);
					expect(c.col).toBeLessThan(W);
				}
			}
		}
	});

	test("minimal 2x2 frame is a 4-cell loop", () => {
		const cells = perimeterCells(2, 2);
		expect(cells.length).toBe(4);
		expect(new Set(cells.map((c) => `${c.row},${c.col}`)).size).toBe(4);
	});
});

// ---------------------------------------------------------------------------
// trailCells
// ---------------------------------------------------------------------------

describe("trailCells", () => {
	test("defaults: two squares, a long trail, a brisk advance", () => {
		// Two squares, 8 lit cells each (head included) and 2 cells per 100 ms
		// tick = 20 cells/second. These are the retuned values: a long trail that
		// moves fast enough to read as motion rather than drift.
		expect(BORDER_FX_COUNT).toBe(2);
		expect(BORDER_FX_TRAIL).toBe(8);
		expect(BORDER_FX_ADVANCE).toBe(2);

		// The colour ramp must have a step for every trail level, so the tail
		// fades through COLOUR (the glyph ramp is only 4 long and clamps).
		expect(BORDER_FX_COLORS.length).toBeGreaterThanOrEqual(BORDER_FX_TRAIL);
		// Head colour is unchanged by the retune.
		expect(BORDER_FX_COLORS[0]!).toBe(39);
		// A de-saturated blue ramp that darkens monotonically: in this ramp a
		// lower 256-colour index is a darker shade of blue.
		for (let i = 1; i < BORDER_FX_COLORS.length; i++) {
			expect(BORDER_FX_COLORS[i]!).toBeLessThan(BORDER_FX_COLORS[i - 1]!);
		}
		// The glyph ramp stays at 4 entries; the clamp at its last entry is what
		// makes levels 4..7 render `░`.
		expect(BORDER_FX_GLYPHS.length).toBe(4);
	});

	test("returns the requested number of squares, phase-offset around the loop", () => {
		const L = 40;
		const cells = trailCells(0, L, { count: 2, trail: 1 });
		expect(cells.length).toBe(2);
		const heads = cells.map((c) => c.index).sort((a, b) => a - b);
		// default 2 squares are half a perimeter apart
		expect(heads[1]! - heads[0]!).toBe(L / 2);
		for (const h of heads) expect(h).toBeGreaterThanOrEqual(0);
		for (const h of heads) expect(h).toBeLessThan(L);

		const three = trailCells(0, 90, { count: 3, trail: 1 });
		expect(three.length).toBe(3);
		expect(three.map((c) => c.index)).toEqual([0, 30, 60]);
	});

	test("leading square is level 0 and levels decay monotonically behind each head", () => {
		const L = 30;
		const cells = trailCells(0, L, { count: 1, trail: 4 });
		expect(cells.length).toBe(4);
		// at tick 0 the head sits at index 0; the trail runs backwards and wraps
		const byIndex = new Map(cells.map((c) => [c.index, c.level]));
		expect(byIndex.get(0)).toBe(0);
		expect(byIndex.get(L - 1)).toBe(1);
		expect(byIndex.get(L - 2)).toBe(2);
		expect(byIndex.get(L - 3)).toBe(3);
		// monotonically decaying: level grows with distance behind the head
		const levels = cells.map((c) => c.level).sort((a, b) => a - b);
		expect(levels).toEqual([0, 1, 2, 3]);
	});

	test("with two squares every head is level 0 and every index is in range", () => {
		const L = 24;
		for (let tick = 0; tick < 40; tick++) {
			const cells = trailCells(tick, L, { count: 2, trail: 4 });
			const heads = cells.filter((c) => c.level === 0).map((c) => c.index).sort((a, b) => a - b);
			expect(heads.length).toBe(2);
			// Each head advances BORDER_FX_ADVANCE cells per tick (2), and the two
			// squares stay half a perimeter apart.
			expect(heads).toEqual(
				[(tick * BORDER_FX_ADVANCE) % L, (tick * BORDER_FX_ADVANCE + L / 2) % L].sort(
					(a, b) => a - b,
				),
			);
			for (const c of cells) {
				expect(c.index).toBeGreaterThanOrEqual(0);
				expect(c.index).toBeLessThan(L);
				expect(c.level).toBeGreaterThanOrEqual(0);
				expect(c.level).toBeLessThan(4);
			}
			// no index appears twice (deduplicated)
			expect(new Set(cells.map((c) => c.index)).size).toBe(cells.length);
		}
	});

	test("advancing tick by 1 advances every head by BORDER_FX_ADVANCE modulo the perimeter", () => {
		// This is the smoothness guarantee: motion is continuous, never a jump/stall.
		// One tick moves each head by exactly BORDER_FX_ADVANCE cells (2 since the
		// retune, i.e. 20 cells/second at the TUI's 100 ms tick).
		const L = 17; // odd on purpose, so the two heads are not evenly spaced
		const count = 3;
		for (let tick = -3; tick < 60; tick++) {
			const a = trailCells(tick, L, { count, trail: 2 });
			const b = trailCells(tick + 1, L, { count, trail: 2 });
			const headsA = a.filter((c) => c.level === 0).map((c) => c.index).sort((x, y) => x - y);
			const headsB = b.filter((c) => c.level === 0).map((c) => c.index).sort((x, y) => x - y);
			const shifted = headsA
				.map((h) => (h + BORDER_FX_ADVANCE) % L)
				.sort((x, y) => x - y);
			expect(headsB).toEqual(shifted);
			// never a stall: consecutive frames always differ
			expect(b).not.toEqual(a);
		}
	});

	test("a full lap reproduces the same lit set", () => {
		const L = 26;
		const a = trailCells(5, L, { count: 2, trail: 4 });
		const b = trailCells(5 + L, L, { count: 2, trail: 4 });
		expect(b).toEqual(a);
		// and nothing in between repeats too early
		const mid = trailCells(5 + 3, L, { count: 2, trail: 4 });
		expect(mid).not.toEqual(a);
	});

	test("negative and huge ticks stay in range and keep moving", () => {
		const L = 20;
		for (const tick of [-1, -20, -21, 0, 12345, 1e9]) {
			const cells = trailCells(tick, L, { count: 2, trail: 3 });
			for (const c of cells) {
				expect(c.index).toBeGreaterThanOrEqual(0);
				expect(c.index).toBeLessThan(L);
			}
			expect(cells.filter((c) => c.level === 0).length).toBe(2);
		}
		const a = trailCells(-1, L, { count: 2, trail: 1 });
		const b = trailCells(0, L, { count: 2, trail: 1 });
		expect(a).not.toEqual(b);
	});

	test("degenerate perimeter lengths do not crash or go out of range", () => {
		expect(trailCells(0, 0)).toEqual([]);
		expect(trailCells(0, -5)).toEqual([]);
		for (const L of [1, 2, 3]) {
			for (let tick = 0; tick < 5; tick++) {
				const cells = trailCells(tick, L, { count: 2, trail: 4 });
				expect(cells.length).toBe(L);
				for (const c of cells) {
					expect(c.index).toBeGreaterThanOrEqual(0);
					expect(c.index).toBeLessThan(L);
				}
			}
		}
	});
});

// ---------------------------------------------------------------------------
// decorateFrameBorder — the frame-integrity guarantees
// ---------------------------------------------------------------------------

describe("decorateFrameBorder", () => {
	const W = 20;
	const H = 6;

	test("active:false returns the lines untouched", () => {
		const lines = makeFrame(W, H);
		const snapshot = lines.slice();
		const out = decorateFrameBorder(lines, W, { tick: 7, active: false });
		expect(out).toEqual(snapshot);
		// byte-identical, row for row
		for (let i = 0; i < lines.length; i++) expect(out[i]).toBe(lines[i]);
		// and the input array was not mutated
		expect(lines).toEqual(snapshot);
	});

	test("active:false is untouched for every tick, i.e. an idle frame is unchanged", () => {
		const lines = makeFrame(W, H);
		for (const tick of [0, 1, 5, 99, 12345]) {
			expect(decorateFrameBorder(lines, W, { tick, active: false })).toEqual(lines);
		}
	});

	test("active:true keeps row count, row widths and glyph counts", () => {
		const lines = makeFrame(W, H);
		const widthsBefore = lines.map((l) => strWidth(l));
		const glyphsBefore = lines.map((l) => glyphCount(l));
		for (const tick of [0, 1, 2, 3, 11, 42, 1000]) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			expect(out.length).toBe(H);
			expect(out.map((l) => strWidth(l))).toEqual(widthsBefore);
			expect(out.map((l) => glyphCount(l))).toEqual(glyphsBefore);
			// every row is still exactly W columns of border glyphs
			for (const row of out) expect(strWidth(row)).toBe(W);
		}
	});

	test("at least one border cell is lit and only border cells are lit", () => {
		const lines = makeFrame(W, H);
		for (const tick of [0, 1, 7, 23]) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			const lit = out.flatMap((row) => litGlyphs(row));
			expect(lit.length).toBeGreaterThan(0);
			// the perimeter still consists only of border-ish glyphs
			for (const row of out) {
				for (const ch of stripAnsi(row)) {
					expect(charWidth(ch.codePointAt(0)!)).toBe(1);
				}
			}
		}
	});

	test("the lit set is the same size at every tick (nothing blinks out)", () => {
		const lines = makeFrame(W, H);
		const sizes = new Set<number>();
		// Rail track for 20x6 = 2*(20+6)-4 - 4 corners = 44 cells; two trails of 8
		// (16 cells) are 22 cells apart, so they never overlap and the lit count
		// stays exactly BORDER_FX_COUNT * BORDER_FX_TRAIL at every tick.
		expect(perimeterCells(W, H).length - 4).toBe(44);
		for (let tick = 0; tick < 48; tick++) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			sizes.add(out.flatMap((r) => litGlyphs(r)).length);
		}
		expect([...sizes]).toEqual([BORDER_FX_COUNT * BORDER_FX_TRAIL]);
	});

	test("the animation actually moves: tick N and N+1 differ, a full lap returns", () => {
		const lines = makeFrame(W, H);
		// One lap = the RAIL track: the perimeter minus the four corners, which
		// are joints rather than track and are never painted.
		const L = perimeterCells(W, H).length - 4;
		const a = decorateFrameBorder(lines, W, { tick: 3, active: true });
		const b = decorateFrameBorder(lines, W, { tick: 4, active: true });
		expect(a).not.toEqual(b);

		// consecutive frames differ at every tick of a whole lap (never stalls)
		let prev = decorateFrameBorder(lines, W, { tick: 0, active: true });
		for (let tick = 1; tick <= L; tick++) {
			const next = decorateFrameBorder(lines, W, { tick, active: true });
			expect(next).not.toEqual(prev);
			prev = next;
		}

		// after a full lap the frame returns to exactly the same bytes
		expect(decorateFrameBorder(lines, W, { tick: 3 + L, active: true })).toEqual(a);
	});

	test("is deterministic: repeated calls give byte-identical output", () => {
		const lines = makeFrame(W, H);
		const first = decorateFrameBorder(lines, W, { tick: 9, active: true });
		for (let i = 0; i < 5; i++) {
			const again = decorateFrameBorder(lines, W, { tick: 9, active: true });
			expect(again).toEqual(first);
			for (let r = 0; r < first.length; r++) expect(again[r]).toBe(first[r]);
		}
		// and it returns a new array (the caller's array is never mutated)
		expect(first).not.toBe(lines);
		expect(lines).toEqual(makeFrame(W, H));
	});

	test("never overwrites text: a label sitting on the border survives", () => {
		// footer-style row: border, label, border  ->  ╰─ hints ─╯
		const label = "send → TO";
		const inner = W - 2;
		const padding = inner - plainWidth(label) - 2;
		const row =
			fg(238) +
			"╰" +
			"─" +
			" " +
			fg(250) +
			label +
			ANSI.reset +
			" " +
			"─".repeat(Math.max(0, padding - 1)) +
			"╯" +
			ANSI.reset;
		expect(strWidth(row)).toBe(W);

		const lines = makeFrame(W, H);
		lines[H - 1] = row;
		for (let tick = 0; tick < 60; tick++) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			expect(stripAnsi(out[H - 1]!)).toContain(label);
			expect(strWidth(out[H - 1]!)).toBe(W);
			// the label's own colouring is still in place
			expect(out[H - 1]!).toContain(fg(250));
		}
	});

	test("never overwrites an interior row's content", () => {
		// a body row: │ text ... │
		const body = fg(238) + "│" + ANSI.reset + " hello world " + fg(238) + "│" + ANSI.reset;
		const lines = makeFrame(W, H);
		lines[2] = body;
		for (let tick = 0; tick < 60; tick++) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			expect(stripAnsi(out[2]!)).toContain("hello world");
			expect(strWidth(out[2]!)).toBe(strWidth(body));
		}
	});

	test("wide (2-column) glyphs are never touched and never shift the frame", () => {
		const wide = fg(238) + "│" + "漢".repeat(3) + "│" + ANSI.reset;
		const lines = makeFrame(W, H);
		lines[1] = wide;
		const before = strWidth(wide);
		for (let tick = 0; tick < 20; tick++) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			expect(strWidth(out[1]!)).toBe(before);
			expect(stripAnsi(out[1]!)).toContain("漢漢漢");
		}
	});

	test("ANSI integrity: no escape is lost, added rows still end in a reset", () => {
		const lines = makeFrame(W, H);
		for (const tick of [0, 2, 5, 13]) {
			const out = decorateFrameBorder(lines, W, { tick, active: true });
			for (let r = 0; r < H; r++) {
				// non-SGR escapes are never added or removed
				expect(nonSgrEscapes(out[r]!)).toEqual(nonSgrEscapes(lines[r]!));
				// the row still ends with a reset, exactly as renderFrame emits it
				expect(out[r]!.endsWith(ANSI.reset)).toBe(true);
				// the original leading colour escape is still present
				for (const esc of escapes(lines[r]!)) expect(out[r]!).toContain(esc);
				// no stray/unterminated escape
				expect(out[r]!.match(/\x1b/g)!.length).toBe(escapes(out[r]!).length);
			}
		}
	});

	test("the lit glyphs are the bright ramp, brightest at the head", () => {
		const lines = makeFrame(W, H);
		const out = decorateFrameBorder(lines, W, { tick: 0, active: true });
		const lit = out.flatMap((r) => litGlyphs(r));
		expect(lit).toContain(BORDER_FX_GLYPHS[0]!);
		// heads are bold
		expect(out.join("")).toContain(ANSI.bold);
		// trailing cells are dimmer levels, never the head glyph
		expect(lit.filter((g) => g === BORDER_FX_GLYPHS[0]).length).toBe(BORDER_FX_COUNT);
	});

	test("levels 4..7 clamp to the last glyph, so the tail fades through colour", () => {
		// The glyph ramp is 4 long but the trail is 8 cells: levels 0..3 render
		// █ ▓ ▒ ░ and levels 4..7 all render ░ (the clamp). The tail still decays
		// because each level gets its own, darker entry in the colour ramp.
		const lines = makeFrame(W, H);
		const out = decorateFrameBorder(lines, W, { tick: 0, active: true });
		const joined = out.join("");
		const counts = new Map<string, number>();
		for (const g of out.flatMap((r) => litGlyphs(r))) counts.set(g, (counts.get(g) ?? 0) + 1);
		// one head glyph per square; the other 7 cells of each trail are the
		// three remaining glyphs plus the clamped tail.
		expect(counts.get(BORDER_FX_GLYPHS[0]!)).toBe(BORDER_FX_COUNT);
		expect(counts.get(BORDER_FX_GLYPHS[1]!)).toBe(BORDER_FX_COUNT);
		expect(counts.get(BORDER_FX_GLYPHS[2]!)).toBe(BORDER_FX_COUNT);
		// levels 3, 4, 5, 6 and 7 all clamp to the last glyph: 5 cells per square
		expect(counts.get(BORDER_FX_GLYPHS[3]!)).toBe(
			BORDER_FX_COUNT * (BORDER_FX_TRAIL - (BORDER_FX_GLYPHS.length - 1)),
		);
		// every level of the trail has its own colour, and the tail's colour is
		// the darkest entry of the ramp (the fade the glyph clamp gives up).
		for (const c of BORDER_FX_COLORS.slice(0, BORDER_FX_TRAIL)) {
			expect(joined).toContain(fg(c));
		}
		expect(joined).toContain(fg(BORDER_FX_COLORS[BORDER_FX_TRAIL - 1]!));
	});

	test("uses the default blue ramp when no colours are supplied", () => {
		const lines = makeFrame(W, H);
		const out = decorateFrameBorder(lines, W, { tick: 0, active: true });
		const joined = out.join("");
		expect(BORDER_FX_COLORS.length).toBeGreaterThanOrEqual(BORDER_FX_TRAIL);
		expect(joined).toContain(fg(BORDER_FX_COLORS[0]!));
		expect(joined).toContain(fg(BORDER_FX_COLORS[1]!));
		// the default ramp is a blue ramp: blue channel dominates
		expect(BORDER_FX_COLORS[0]!).toBeGreaterThanOrEqual(16);
	});

	test("honours a custom colour ramp and custom trail length", () => {
		const lines = makeFrame(W, H);
		const out = decorateFrameBorder(lines, W, {
			tick: 0,
			active: true,
			colors: [196, 202, 208],
			trail: 3,
			count: 2,
		});
		const joined = out.join("");
		expect(joined).toContain(fg(196));
		expect(joined).toContain(fg(202));
		expect(joined).toContain(fg(208));
		expect(out.flatMap((r) => litGlyphs(r)).length).toBe(6);
		// a single-colour ramp must not crash or emit "undefined"
		const mono = decorateFrameBorder(lines, W, { tick: 0, active: true, colors: [45] });
		expect(mono.join("")).toContain(fg(45));
		expect(mono.join("")).not.toContain("undefined");
	});

	test("degenerate sizes are returned unchanged instead of mangled", () => {
		for (const [w, h] of [
			[0, 0],
			[1, 1],
			[2, 2],
			[3, 3],
			[3, 10],
			[10, 3],
			[4, 1],
			[4, 2],
			[4, 3],
			[1, 4],
			[2, 4],
			[3, 4],
			[-5, 8],
		]) {
			const width = Math.max(0, w);
			const lines = Array.from({ length: Math.max(0, h) }, () => "─".repeat(width));
			const out = decorateFrameBorder(lines, width, { tick: 5, active: true });
			expect(out).toEqual(lines);
		}
		// empty frame
		expect(decorateFrameBorder([], 20, { tick: 5, active: true })).toEqual([]);
	});

	test("works on a frame with no ANSI escapes at all", () => {
		const lines = makeFrame(W, H).map((r) => stripAnsi(r));
		const out = decorateFrameBorder(lines, W, { tick: 2, active: true });
		expect(out.length).toBe(H);
		for (const row of out) expect(strWidth(row)).toBe(W);
		expect(out.flatMap((r) => litGlyphs(r)).length).toBeGreaterThan(0);
	});

	test("re-decorating its own output is stable (no drift, no width change)", () => {
		const lines = makeFrame(W, H);
		const once = decorateFrameBorder(lines, W, { tick: 6, active: true });
		const twice = decorateFrameBorder(once, W, { tick: 6, active: true });
		expect(twice.length).toBe(H);
		for (let r = 0; r < H; r++) expect(strWidth(twice[r]!)).toBe(W);
		expect(twice.flatMap((r) => litGlyphs(r)).length).toBe(once.flatMap((r) => litGlyphs(r)).length);
	});

	test("a frame whose rows already had the wrong width is left alone", () => {
		// simulate a caller passing a mismatched width: the row width assertion
		// must protect the frame rather than silently reflow it
		const lines = makeFrame(W, H);
		const broken = lines.slice();
		broken[0] = stripAnsi(lines[0]!).slice(0, 5); // 5 columns, not 20
		const out = decorateFrameBorder(broken, W, { tick: 1, active: true });
		expect(strWidth(out[0]!)).toBe(strWidth(broken[0]!));
		expect(out[0]).toBe(broken[0]);
	});

	test("tick 0 lights the very first RAIL cell, and the corners stay geometry", () => {
		const lines = makeFrame(W, H);
		const out = decorateFrameBorder(lines, W, { tick: 0, active: true });
		const row0 = [...stripAnsi(out[0]!)];
		// The track starts at (0,1) — the first rail cell after the corner. The
		// corners are joints, not track: they keep their box-drawing glyphs so the
		// frame's silhouette (and ┬/┴ where the divider meets it) always reads.
		expect(row0[0]).toBe("╭");
		expect(row0[1]).toBe(BORDER_FX_GLYPHS[0]!);
		expect(row0[row0.length - 1]).toBe("╮");
	});

	test("corners and junctions are never repainted", () => {
		for (let tick = 0; tick < 44; tick++) {
			const out = decorateFrameBorder(makeFrame(W, H), W, { tick, active: true });
			const rows = out.map((r) => [...stripAnsi(r)]);
			expect(rows[0]![0]).toBe("╭");
			expect(rows[0]![W - 1]).toBe("╮");
			expect(rows[H - 1]![0]).toBe("╰");
			expect(rows[H - 1]![W - 1]).toBe("╯");
		}
	});
});
