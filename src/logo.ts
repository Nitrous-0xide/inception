/**
 * The INCEPTION brand mark: a pink ASCII cat face.
 *
 * Pure data — no I/O, no imports — so it can be rendered anywhere: the TUI
 * header (one-line face), the empty-transcript splash (big logo), the
 * no-agent-selected pane (small face), docs and tests.
 *
 * Every glyph below is PLAIN ASCII, so `charWidth()` in ./format reports
 * width 1 for every character and the display widths documented here are
 * exact (no ambiguity about East-Asian-wide or box-drawing rendering).
 *
 * The pink palette `LOGO_PINK` is a 256-colour cycle that reads as pink on a
 * dark terminal; `src/render.ts` walks it with `cycleColor(tick, LOGO_PINK)`
 * so the mark pulses. Colours are picked by the caller — this module holds no
 * ANSI codes so it stays trivially importable and testable.
 */

/**
 * Compact single-line cat face for the top-left brand mark: `=^.^=`
 * (whiskers `=`, eyes `^`, nose/mouth `.`). PLAIN WIDTH: 5 columns.
 */
export const CAT_FACE_ONE_LINE = "=^.^=";

/** Display width of `CAT_FACE_ONE_LINE` (5). */
export const CAT_FACE_ONE_LINE_WIDTH = 5;

/**
 * 3-line face for tight spaces (the "no agent selected" pane).
 *
 * PLAIN WIDTHS, per line, leading indentation included:
 *   line 0 ` /\_/\`  -> 6 columns
 *   line 1 `( o.o )` -> 7 columns
 *   line 2 ` > ^ <`  -> 6 columns
 *
 * Lines are 6/7/6 wide (the cheeks `(` `)` stick out by half a column on the
 * middle row), so the widest row is 7 columns: `CAT_FACE_SMALL_WIDTH`. Centre
 * each line individually. No line has trailing whitespace.
 */
export const CAT_FACE_SMALL: string[] = [" /\\_/\\", "( o.o )", " > ^ <"];

/** Max plain width of `CAT_FACE_SMALL` (7). */
export const CAT_FACE_SMALL_WIDTH = 7;

/** Per-line plain widths of `CAT_FACE_SMALL` (mirrors the doc comment above). */
export const CAT_FACE_SMALL_LINE_WIDTHS: number[] = [6, 7, 6];

/**
 * The splash logo: a sitting cat face with ears, whiskers, eyes, a `^` nose,
 * a `~` smile and paws resting on the bottom edge. 6 lines, 15 columns.
 *
 * PLAIN WIDTHS, per line, leading indentation included:
 *   line 0 `    /\_____/\`     -> 13
 *   line 1 `   ( o     o )`    -> 14
 *   line 2 `   (    ^    )`    -> 14
 *   line 3 `    \  ~~~  /`     -> 13
 *   line 4 `   __|     |__`    -> 14
 *   line 5 `  (__|_____|__)`   -> 15
 *
 * No line has trailing whitespace; `CAT_LOGO_WIDTH` is the max (15).
 */
export const CAT_LOGO: string[] = [
	"    /\\_____/\\",
	"   ( o     o )",
	"   (    ^    )",
	"    \\  ~~~  /",
	"   __|     |__",
	"  (__|_____|__)",
];

/** Max plain display width of `CAT_LOGO` (15 columns). */
export const CAT_LOGO_WIDTH = 15;

/**
 * The 256-colour pink cycle: magenta → pink → bright pink → hot pink.
 *
 * All four read unmistakably as PINK on a dark terminal and step far enough
 * apart that a tick-driven cycle is visible without being garish. Index 0
 * (213, the layer-0 magenta) is the resting colour, so tick 0 is sane.
 */
export const LOGO_PINK: number[] = [213, 211, 219, 205];
