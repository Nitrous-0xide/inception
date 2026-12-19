/**
 * The INCEPTION brand mark: a pink cat face, `≽^•⩊•^≼`.
 *
 * Pure data — no I/O, no imports — so it can be rendered anywhere: the TUI
 * header brand mark, the empty-transcript splash, the no-agent-selected pane,
 * docs and tests.
 *
 * THE FACE. `≽^•⩊•^≼` is ONE glyph string, 7 code points:
 *
 *   ≽ U+227D (1 col, whisker / cat ear)
 *   ^ U+005E (1 col, eye)
 *   • U+2022 (1 col, whisker dot)
 *   ⩊ U+2A4A (1 col, mouth — the little cat smile)
 *   • U+2022 (1 col, whisker dot)
 *   ^ U+005E (1 col, eye)
 *   ≼ U+227C (1 col, whisker / cat ear)
 *
 * Every glyph is width 1 in ./format's `charWidth()` table (none of them falls
 * in the combining, zero-width or East-Asian-wide ranges), so
 * `plainWidth(CAT_FACE_ONE_LINE) === 7` exactly and the face occupies 7
 * terminal columns wherever it is drawn.
 *
 * The pink palette `LOGO_PINK` is a 256-colour cycle that reads as pink on a
 * dark terminal; `src/render.ts` walks it with `cycleColor(tick, LOGO_PINK)`
 * so the face pulses. Colours are picked by the caller — this module holds no
 * ANSI codes so it stays trivially importable and testable.
 */

/**
 * The cat face: `≽^•⩊•^≼`. PLAIN WIDTH: 7 columns.
 *
 * Used as the top-left brand mark of the TUI header, as the empty-transcript
 * splash, and in the no-agent-selected pane.
 */
export const CAT_FACE_ONE_LINE = "≽^•⩊•^≼";

/** Display width of `CAT_FACE_ONE_LINE` (7 columns, every glyph width 1). */
export const CAT_FACE_ONE_LINE_WIDTH = 7;

/**
 * The splash logo. There is NO multi-line art: the splash is the same single
 * face, centred in the pane. Kept as a one-element array so callers can
 * iterate "logo lines" uniformly.
 */
export const CAT_LOGO = [CAT_FACE_ONE_LINE];

/** Max plain display width of `CAT_LOGO` (7 columns — the face). */
export const CAT_LOGO_WIDTH = 7;

/**
 * The compact form for tight spaces (the no-agent-selected pane). Identical to
 * the splash: the face is the logo everywhere.
 */
export const CAT_FACE_SMALL = [CAT_FACE_ONE_LINE];

/** Max plain width of `CAT_FACE_SMALL` (7). */
export const CAT_FACE_SMALL_WIDTH = 7;

/** Per-line plain widths of `CAT_FACE_SMALL` (one line, 7 columns). */
export const CAT_FACE_SMALL_LINE_WIDTHS = [7];

/**
 * The 256-colour pink cycle: magenta → pink → bright pink → hot pink.
 *
 * All four read unmistakably as PINK on a dark terminal and step far enough
 * apart that the tick-driven cycle is visible without being garish. Index 0
 * (213, the layer-0 magenta) is the resting colour, so tick 0 is sane.
 */
export const LOGO_PINK = [213, 211, 219, 205];
