# Frame-pin migration plan — measured cost per test file

**Status: ADVISORY / NOT APPLIED.** Written 2026-12-21 for the v0.1.19 decision.
Nothing in this document has been applied to any test file.

The question this answers: *for each test file, what does it cost to move its
frame assertions onto the golden harness (`test/helpers/frame-pins.ts`), and
should we?*

## Headline: the repin pain is not where it was assumed to be

An exact-literal frame pin is the only assertion a golden file can replace: a
multi-line box-drawing literal compared with `toBe`/`toEqual`.

Counted mechanically across the 11 files that render frames
(4,475 + 7,859 lines), there are **21 such pins in total**, and **15 of them
sit in one file** (`test/markdown.test.ts`).

| file | exact-literal pins | partial (`toContain`/regex) | verdict |
|---|---|---|---|
| test/mapview.test.ts | 1 | ~579 | keep as-is for now — 1 pin |
| test/family-tree.test.ts | 0 | ~57 | **do not migrate** |
| test/mapchart.test.ts | 0 | ~124 | **do not migrate** |
| test/render.test.ts | 0 | ~622 | **do not migrate** (see §3) |
| test/tree.test.ts | 3 | ~13 | 3-row block in one test only |
| test/regressions.test.ts | 0 | ~89 | **do not migrate** |
| test/acceptance.test.ts | 0 | ~89 | **do not migrate** |
| test/acceptance-features.test.ts | 0 | ~166 | **do not migrate** |
| test/markdown.test.ts | **15** | ~27 | **the one real migration** |
| test/menu.test.ts | 6 (non-geometry) | ~133 | recommend **0** |
| test/borderfx.test.ts | 0 | ~17 | **must be excluded** |

The frames that are hard to repin today are *partial* assertions
(`toContain("│ [L1] Alice")`, `/┌─+┐/`), and a golden snapshot does **not**
replace them: each one names the single fact that matters, while a golden
silently re-blesses whatever the renderer emits next.

## 1. `test/markdown.test.ts` — the only worthwhile migration

- **Cost**: 15 pins, 89 source lines → 12. Golden payload ≈ **2.75 KB**.
- **Why it is clean**: every pin is a GFM pipe-table frame from
  `markdownLines(src, width)`. No ANSI, no theme roles, no spinner tick, no
  wall-clock text, no paths. Nothing in a markdown table can change for a
  reason unrelated to table geometry, so the golden has **no false-positive
  classes** — the thing that makes a snapshot worthless in `render.test.ts`.
- **File facts**: CRLF on disk, no BOM, tabs for indent.
- **Pin key convention**: `markdown/table-<what>`.

### Patch shape (first three; the rest are the same one-liner)

```ts
// 1. add the import next to the existing ones
import { expectFrameLines } from "./helpers/frame-pins";
```

```ts
// 2. test/markdown.test.ts:591 — "a basic 3-column table renders as an aligned box"
//    REPLACE the 6-line literal array with:
		expectFrameLines(textOf(markdownLines(BASIC, 40)), "markdown/table-basic-3col-w40");
```

```ts
// 3. :635 — "colon placement sets per-column alignment"
		expectFrameLines(textOf(markdownLines(src, 40)), "markdown/table-alignment-colons-w40");

// 4. :646 — same fixture at a narrower width (a DIFFERENT pin key)
		expectFrameLines(textOf(markdownLines(src, 20)), "markdown/table-alignment-colons-w20");
```

Then once, locally, to generate the golden:

```powershell
$env:UPDATE_PINS = '1'
& $HOME\.bun\bin\bun.exe test test/markdown.test.ts
Remove-Item Env:UPDATE_PINS
git diff -- test/fixtures/frames.json     # TO commits this on its own
```

The 12 remaining pins, by line (re-verify before applying — another agent owns
this file):

| line | what it pins | proposed key |
|---|---|---|
| 286 | 3-row fence/gutter frame | `markdown/gutter-fence-w40` |
| 685 | wide-cell table | `markdown/table-wide-cell-w40` |
| 696 | empty-cell table | `markdown/table-empty-cell-w40` |
| 710 | ragged-row table | `markdown/table-ragged-rows-w40` |
| 721 | 3-row minimal table | `markdown/table-minimal-w40` |
| 730 | inline-code cell | `markdown/table-inline-code-w40` |
| 741 | emphasis cell | `markdown/table-emphasis-w40` |
| 754 | CJK + emoji cell | `markdown/table-wide-glyph-w40` |
| 859 | doc-level render | `markdown/doc-table-w40` |
| 883 | long-doc render | `markdown/doc-long-w40` |

**Do NOT migrate** the negative literals at 826/833/840/843 (they assert a
table does *not* render) nor the list/quote/fence-gutter literals — those are
behaviour specs, not geometry.

## 2. `test/mapview.test.ts` — 1 pin, worth it, but not this cycle

`test/mapview.test.ts:346-358` is the single hard pin in the whole map/render
group: an 11-row × 46-col box chart via `expect(texts(rows)).toEqual([...])`.

```ts
// replace the array literal with:
const rows = renderFamilyTree(opts({ width: 80 }));
expectFrameLines(texts(rows), "mapview/three-gen-width80");
```

Golden ≈ 600 B. **The trailing spaces are load-bearing** — rows 3-6 and 8 are
centred by padding, and the harness's diff calls out a trailing-whitespace-only
difference explicitly, so a lost padding column is reported as a layout change
rather than hiding inside a diff.

This file is being repinned by another agent right now; take it in v0.1.19.

## 3. `test/render.test.ts` — deliberately NOT migrated

Three independent reasons a full-frame golden would be a net loss here:

1. **ANSI** — a full `renderFrame` carries 130+ SGR sequences, and the file
   contains 131 `not.toContain` guards proving colour is tracked on purpose.
   A pin is plain text by contract (`assertPinnable` *rejects* ESC).
2. **Spinner tick** — the frame changes with the animation tick.
3. **Wall-clock text** — `formatShortClock` output is embedded (~line 2493).

A 40×120 golden would be ≈ 4.8 KB and would fail on palette retunes, tick
changes and clock rollovers: three false-positive classes for one true
positive. If a pin is wanted here, scope it to the pure helpers
(`renderFamilyTree`, `mapRowText`, `treeText`) and never to `renderFrame`.

### 3a. `not.toContain(X)` — the safe-negation rule (verified)

`render.test.ts:2263/2264` and `:2392/2393` negate the DELETED `├─`/`└─` map
grammar on the lonely-root frame. **These are not four vacuous passes.** Measured
glyph presence in the map pane for a lone root at 120×40:

| line | assertion | pane | verdict |
|---|---|---|---|
| 2263 | `not.toContain("├─")` | `├─` ABSENT | passes |
| 2264 | `not.toContain("└─")` | `└─` **PRESENT** | **latent FAILURE** |
| 2392 | `not.toContain("├─")` | `├─` ABSENT | passes |
| 2393 | `not.toContain("└─")` | `└─` **PRESENT** | **latent FAILURE** |

`└─` is the **box bottom edge** of the new boxed chart, so negating it is a
*false* assertion. The two failures are hidden today only because both blocks
die earlier on their count assertion (`:2233 toBe(7)` and `:2352 toBe(6)`, both
receiving 1) — they go red as soon as the count helper is fixed.

**Rule:** a `not.toContain(X)` on this renderer is safe only if `X` is not a
substring of a glyph the boxed chart legitimately draws.

- `┌─` and `└─` — **box edges. Never negate.**
- `┬` / `┴` — connectors; genuinely absent for a lone root. **Safe to negate.**
- `├─` and `└─ ` (with a trailing space) — the deleted grammar. Safe to negate.

The falsifiable replacement, verified against the pane:

```ts
expect(lonelyMap).not.toContain("┬");
expect(lonelyMap).not.toContain("┴");
expect(lonelyMap).toContain("┌─");   // …and the box IS drawn
expect(lonelyMap).toContain("└─");
```

## 4. Files that must stay off the harness

- **`test/borderfx.test.ts`** — asserts border *invariants* (strWidth === W,
  glyph count preserved, corners never repainted, full-lap byte identity). A
  golden freezes one tick and stops checking the invariants that make the
  animation safe.
- **`test/menu.test.ts`** — its 6 literals are single tokens (`"dark"`,
  `"1/2"`), not geometry; the ~90 colour-bearing partials would need `\u001b`
  escapes in JSON and would churn on every palette retune. Optional additive
  work (a NEW repin cost, not a saving): 2 plain-text whole-dialog pins.
- **`test/acceptance*.test.ts`** — every rendered assertion is a `toContain`,
  a `plain.some(...)`, or a grammar regex such as `/^╰─ .* ─+ 1\/2 ─╯$/` that
  deliberately does not pin the hint text. A golden would **weaken** them.
  Also note these two files render at different sizes (120×40 vs 100×30), so
  their pin keys must keep the file stem: `acceptance/…` vs
  `acceptance-features/…`.

## 5. Two things no golden file fixes

1. **`test/family-tree.test.ts` duplicates `test/mapview.test.ts`** — the same
   helper block (`planIds`/`drawnNames`/`boxRow`/`connectorRows`) and
   near-identical tests. That duplication costs more maintenance than any pin.
2. **`test/tree.test.ts:247` is a tautology** — it compares `treeText` against
   recomputed rows. A golden would genuinely strengthen it (the 3-row literal
   block at 165-193 is the natural candidate).

## 6. Encoding rules for whoever applies this

- `test/fixtures/frames.json` must be **UTF-8, no BOM, LF line endings**.
- Generate it with `UPDATE_PINS=1 bun test`, **never** with a PowerShell
  redirect: `Get-Content` on this box returns `â•­` for `╭`, and a mis-encoded
  golden is worse than no golden.
- Pin keys are `<file-stem>/<kebab-case-what>`; they must be unique across the
  whole golden file.
- A pin regeneration is **its own commit** with no feature work in it.
