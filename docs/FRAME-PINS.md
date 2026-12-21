# Golden-frame pins (`test/helpers/frame-pins.ts`)

The suite pins rendered ASCII frames as hand-written string literals across
~11 test files. A purely cosmetic geometry change — "map boxes are 2 columns
wider" — therefore costs a hand-repin in a dozen files and routinely leaves
stale pins behind. **That is how the tree ends up red for hours.**

Golden-frame pins move the expected frames into ONE committed golden file,
`test/fixtures/frames.json`, keyed by pin key. A geometry change becomes:

```powershell
$env:UPDATE_PINS = '1'
bun test
Remove-Item Env:UPDATE_PINS
git diff -- test/fixtures/frames.json      # READ THIS. See the warning below.
```

One command instead of a manual re-typing exercise.

---

## READ THIS FIRST — what a pin is, and what it is NOT

A pin is **still an exact string equality** between the rendered frame and the
golden text. Nothing here is a fuzzy match, a prefix match, a "close enough",
or a tolerance. If the frame changes by one space, the pin fails.

What the harness does **not** do:

| It does NOT | Consequence |
| --- | --- |
| Verify the new frame is **correct** | `UPDATE_PINS=1` records whatever the renderer produced. It cannot know whether that is the frame you wanted. |
| Review the diff for you | It prints a loud per-key line and stops. The review is `git diff -- test/fixtures/frames.json` and it is YOUR job. |
| Snapshot ANSI colour | Values containing ESC (or any C0 control char except LF/TAB) are **rejected**. Pins are plain text: pass the frame through `stripAnsi()` (or use `expectPlainFrame`). Colour is a separate concern — see `test/render-theme.test.ts`. |
| Snapshot partial matches | `toContain(...)`, regex, single-glyph and geometry-invariant assertions are **not pins**. Leave them as literals. Replacing them with a golden value would *weaken* them. |
| Replace a semantic test | A pin says "the bytes are these bytes". It does not say "the box is 5 columns wide", "the root is in the top band" or "there is exactly one connector row". Those are structural assertions and must stay as code. |

> ### The one rule that matters
>
> **Regenerating pins is not a substitute for reviewing the diff.**
>
> `UPDATE_PINS=1` will happily bless a real regression as "expected". It exists
> to save you *typing*, not *thinking*. The failure mode this harness must
> never have is a green suite that no longer means anything.
>
> **A pin change must be committed as its own reviewable diff** — no feature
> work, no formatting churn, no version bump in the same commit. If a commit
> touches both `src/` and `test/fixtures/frames.json`, the reviewer cannot tell
> which frame change was intended.

---

## The three modes

| Mode | Env | Reads golden | Writes golden | On drift |
| --- | --- | --- | --- | --- |
| default | *(unset)* | yes | **no** | fails (real `expect().toBe()`) |
| update | `UPDATE_PINS=1` | yes | **yes** | passes, prints every changed key |
| check | `PINS_CHECK=1` | yes | **never** | fails with a `FRAME PIN DRIFT` banner |

* `PINS_CHECK=1` **overrides** `UPDATE_PINS=1`. CI must never be able to rewrite
  a golden file, even if someone exports both.
* A **missing** key fails in every mode. A pin can never be silently skipped.
* A matching pin is completely silent — no output, no write.
* An unchanged pin is not rewritten in update mode (the file is not touched).

## Guards (what stops a regression being laundered into "expected")

Enforced in **every** mode, including `UPDATE_PINS=1`:

* the value must be a non-empty string — an empty golden makes the assertion vacuous;
* it must not be whitespace-only;

These two are checked on **read as well as on write**: a hand-edited or
merge-mangled golden entry that is blank is rejected with an error in every
mode, rather than quietly turning the pin into `expect(actual).toBe("   ")`,
which would pass for any whitespace-only renderer output.
* it must not contain **CR** (`\r`) — the golden file is committed, and CRLF
  would differ between Windows and Linux CI;
* it must not contain any other C0 control character, in particular **ESC**
  (the error message tells you to `stripAnsi()` first);
* the pin key must be non-empty, unpadded, and free of control characters;
* the golden file must parse as a flat JSON object of `key -> string | string[]`;
* after a write, the value is read back and compared byte-for-byte (round-trip
  self-check) — a silently truncated write is a hard error, not a pass.

## TRAP: never read the pin-mode env *after* `withEnv` restores it

Pin mode is read from the environment **at call time**, so a test that inspects
`isCheckMode()` / `isUpdateMode()` *after* a `withEnv(...)` helper has restored
the ambient environment is testing the runner's env, not the mode it just forced.

This bit the harness's own self-test: it asserted
`expect(isCheckMode()).toBe(false)` outside the `withEnv` block. That passes on a
developer box (env unset) and **fails under the CI command**
`PINS_CHECK=1 bun test`, because the "restored" value is the ambient `1`.

The rule: **assert the mode inside the forced env, and assert restoration
separately** — e.g. check the override while `PINS_CHECK=1` and `UPDATE_PINS=1`
are both set, then assert that `withEnv` put the ambient value back. Any test
that reads pin-mode env after `withEnv` has returned is a trap.

## TRAP: never assert on the checkout directory NAME

A test that pins where the repo is checked out — e.g.
`expect(norm(REPO_ROOT).endsWith("/inception")).toBe(true)` — passes on a plain
`actions/checkout@v4` but fails on:

* any `actions/checkout` that sets `path:`,
* a self-hosted runner with a different work directory,
* a git worktree (e.g. `$HOME\baseline-head`),
* a tarball or copy extracted anywhere else (a CI dry run hit exactly this).

Assert **containment in the repo root** instead, which is the property you
actually mean, and check the root is a real checkout without naming it:

```ts
expect(norm(DEFAULT_GOLDEN_FILE).startsWith(`${norm(REPO_ROOT)}/`)).toBe(true);
expect(existsSync(join(REPO_ROOT, "package.json"))).toBe(true);
```

## The golden file format

`test/fixtures/frames.json` is a flat object. Every value is stored as an
**array of lines, one per line**, keys sorted:

```json
{
  "mapview/root-two-kids": [
    "┌────────┐  ┌────────┐",
    "│ [L1]A  │  │ [L1]B  │",
    "└────────┘  └────────┘"
  ]
}
```

That is deliberate: a frame change becomes a line-level diff in `git diff`
instead of one enormous changed line. `\n` inside a value is also accepted on
read (a hand-written string pin migrates as-is).

## Pin key convention

```
<test-file-stem>/<short-kebab-description>
```

e.g. `mapview/root-two-kids`, `render/agent-map-120x40`, `menu/dialog-wide`.
Keys are global across the suite, so the file stem prefix keeps them unique and
makes the diff readable.

## API

```ts
import { expectFrame, expectFrameLines, expectPlainFrame, readPin } from "./helpers/frame-pins";

expectFrame(actualFrame, "mapview/root-two-kids");            // exact string equality
expectFrameLines(texts(rows), "mapchart/three-gen");          // joins with "\n" first
expectPlainFrame(colouredFrame, "render/header-120x40");      // strips ANSI first
readPin("mapview/root-two-kids");                             // string | undefined
```

`opts.file` selects another golden file (relative to `test/`), for a test file
that wants a smaller diff:

```ts
expectFrame(frame, "render/full-120x40", { file: "fixtures/frames-render.json" });
```

`frameDiff(expected, actual, pinKey)` is exported if you want the same readable
side-by-side in your own assertion.

The module is dependency-free apart from `node:fs` / `node:path` / `node:url`
and `expect` from `bun:test`. Paths are resolved with
`fileURLToPath(import.meta.url)` + `path.join`, so it works on Linux CI as well
as on Windows.

---

## Commands — Windows / PowerShell

Run from the repository root with Bun and Git for Windows installed.

```powershell
$env:INCEPTION_BASH = 'C:\Program Files\Git\bin\bash.exe'
$env:INCEPTION_SHELL = 'bash'

# --- normal run (read-only, exact equality) ---
bun test                       # whole suite
bun test test/frame-pins.test.ts   # the harness's own test

# --- update mode: rewrite the golden, then REVIEW and commit it on its own ---
$env:UPDATE_PINS = '1'
bun test
Remove-Item Env:UPDATE_PINS
git diff -- test/fixtures/frames.json

# --- check mode: what CI must use; never writes ---
$env:PINS_CHECK = '1'
bun test
Remove-Item Env:PINS_CHECK
```

PowerShell 5.1 has no `&&` — run the lines one at a time.

## Commands — Linux / CI

No env vars are needed on Linux (`INCEPTION_BASH` / `INCEPTION_SHELL` are
Windows-only workarounds).

```bash
cd ~/inception

# --- normal run ---
bun test
bun test test/frame-pins.test.ts

# --- update mode (local only, never in CI) ---
UPDATE_PINS=1 bun test
git diff -- test/fixtures/frames.json

# --- check mode: the CI gate ---
PINS_CHECK=1 bun test
```

CI should run **`PINS_CHECK=1 bun test`**. If it also sets `UPDATE_PINS=1` by
mistake, check mode wins and the run still cannot write.

---

## Adopting it in a test file (the migration)

1. Add the import:
   ```ts
   import { expectFrame } from "./helpers/frame-pins";
   ```
2. Replace an exact literal frame assertion:
   ```ts
   // before
   expect(texts(rows)).toEqual([
     "┌────────┐",
     "│ [L0]TO │",
     "└────────┘",
   ]);

   // after
   expectFrameLines(texts(rows), "mapview/lone-root");
   ```
3. Run `UPDATE_PINS=1 bun test <that file>` to create the golden entries.
4. **Read the diff.** Confirm each new frame is the frame you meant.
5. Commit `test/fixtures/frames.json` **on its own**.

Do **not** migrate:

* `expect(frame).toContain("...")` — partial match; a golden would weaken it;
* regex assertions on rendered rows;
* geometry invariants (`box.width`, `box.left`, row counts, the `boxGlyph`
  truth table, "exactly one connector row between bands");
* single-glyph checks like `expect(boxGlyph(...)).toBe("│")`.

## When a pin fails

The failure report is a side-by-side: line and column counts for both frames,
the first differing line, the exact differing column with the two characters,
and a `·`-visible rendering of trailing spaces. It ends with the command to
fix it.

Typical geometry change:

```
FRAME PIN MISMATCH
  pin:      mapview/root-two-kids
  golden:   test/fixtures/frames.json
  expected: 3 line(s), widest 26 cols
  actual:   3 line(s), widest 30 cols
  first differing line: 1
  (· = trailing space)
   1 │ ┌────────┐  ┌────────┐
  -2 │ │ [L1]A  │  │ [L1]B  │
  +2 │ │ [L1]A   │  │ [L1]B   │
       │      ^ col 8: expected " " got "│" (width 17 -> 19)
  If the new frame is CORRECT:  UPDATE_PINS=1 <your bun test command>
  then READ the diff and commit test/fixtures/ on its own.
```

## The harness's own proof

`test/frame-pins.test.ts` proves all three modes and every guard, against a
throwaway golden in the OS temp dir (it never touches the real golden file):

```powershell
bun test test/frame-pins.test.ts
```

```bash
bun test test/frame-pins.test.ts
```
