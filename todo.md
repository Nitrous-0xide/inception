# TODO — INCEPTION

Small, pre-scoped tasks. Each entry is self-contained: read it, do it, verify it, done.

---

## 2. Blank separator row between different speaker classes

**Status:** deferred (dropped mid-flight) · **Effort:** medium · **Risk:** medium

**Goal:** in the TUI transcript, insert one blank row whenever the speaker class changes
(user → assistant, user → agent, agent → tool), so a new block is visually separated.

**Why it was dropped (2026-12-20):** it changes the row count of the transcript, which cascades
into index-based assertions across a 3455-line `test/render.test.ts`. Two pinned tests block it
directly and must be rewritten as part of the change:

- `test/render.test.ts:951` — `consecutive speakers sit tight with no blank separator rows`
  (asserts `i2 - i1 === 1`, `i5 - i4 === 1`).
- `test/render.test.ts:1237` — `the image line never introduces a blank separator or breaks
  geometry` (asserts `iAsst === iImg + 1`).

It also interacts with the collapsed-details renderer (`entryLinesRaw`), where every
`message_in`/`message_out` becomes a single line. Do this AFTER the theme threading has landed,
and check the `EntryLinesSlot` memo cache — the separator changes line *counts*, so any cached
per-entry line arrays keyed only on `(w, showTs, collapsed)` must be invalidated or re-keyed.

---

## 1. Make the compacted-history stub advertise the recall archive

**Status:** not started · **Effort:** small (1 file + 1 test) · **Risk:** low

### Context

R6 RAG (`src/rag.ts`) already makes compaction *recoverable*: `Runtime.compact()` in
`src/runtime.ts` calls `recordCompaction()` (synchronously, before the cut) to index every
message in `[0, tailStart)` verbatim into `$INCEPTION_HOME/rag/<sessionId>.jsonl`.

The gap is that the model never learns the archive exists. After compaction the prefix is
replaced by exactly:

```ts
// src/runtime.ts, inside Runtime.compact(), in the `build` helper (~line 900)
{
	role: "user",
	content:
		`[compacted history — ${tailStart} earlier messages summarised]\n` +
		String(text).trim(),
}
```

The model only ever sees the ~600-word summary (`SUMMARIZER_SYSTEM_PROMPT`, runtime.ts ~line 242)
and a bare marker line. Recovery therefore depends on the model *guessing* that a `recall` tool
exists and choosing to call it. Usually it will not.

This is the cheapest fix for the weakest link in the "lossless compaction" story.

### What to do

1. In `src/runtime.ts`, `Runtime.compact()`, extend the `build()` helper's marker line so the
   model is told the full text is retrievable, and how. Suggested wording (keep it one line, it
   is re-sent on every request after this point):

   ```
   [compacted history — ${tailStart} earlier messages summarised; full text of those messages is
   archived and searchable with the `recall` tool (query with distinctive words, file paths or ids)]
   ```

   Keep the `[compacted history — N earlier messages summarised` prefix **intact and first**.
   **WATCH OUT:** eight existing assertions in `test/runtime.test.ts` match this string —
   lines 3250, 3286, 3424, 3466, 3521, 3548, 3598, 3615 — plus two more references in
   `src/runtime.ts` at lines 237 and 835. Any of them may pin the exact marker text; fix the
   *test*, never the invariant. `readRagConfig()` is already exported from `src/rag.ts`.

2. Only mention the archive when it is actually enabled — read
   `readRagConfig().enabled` from `src/rag.ts` (env `INCEPTION_RAG` > `config.json` `rag` key >
   default ON). When disabled, emit the old, bare marker unchanged. Do not claim a capability
   that is off.

3. Do **not** change `recordCompaction()`, the cut point, the summary prompt, or the retrieval
   ranking. This task is wording only.

### Done means

- `src/runtime.ts` updated as above, with the enabled/disabled branch.
- A test in `test/runtime.test.ts` (or a new `test/compact-recall-hint.test.ts`) asserting:
  - with RAG enabled, the compacted prefix message contains both `compacted history` and
    `recall`;
  - with `INCEPTION_RAG=off`, the message contains `compacted history` and does **not**
    contain `recall`.
- `bun test` green for the touched files (see the `inception-toolchain-windows` skill for the
  exact bun path and the two required env vars — without them 6 bogus failures appear).

### Related gaps deliberately NOT in scope here

- **Images are lost.** `src/rag.ts` (~line 272) archives only the `[N images attached]`
  placeholder; base64 payloads are never indexed. Fixing this is a much larger change.
- **Retrieval is lexical only.** BM25 over `[A-Za-z0-9_]+` tokens plus a char-3-gram fallback
  (`TRIGRAM_MIN_RATIO = 0.34`), no embeddings. If you cannot guess the words, you cannot find
  the chunk. A semantic index would be a separate project.
- **Archive writes are fail-open.** Both `recordCompaction()` and `RagIndexer.pushLog()` are
  wrapped in `try {} catch {}` in `runtime.ts`, so a failed write lets compaction proceed
  silently and lossily. Consider surfacing a log entry on archive failure.
- **`logAgent` clamps before archiving** (`clampLogText`: assistant 12k, tool_result 3k, user
  4k chars; `MAX_LOG_ENTRIES = 1500`), so *log-sourced* chunks carry clamped text. The
  compaction path reads `agent.messages` directly and is unclamped, i.e. genuinely verbatim.

---

## 3. Markdown table padding cells get themed as body text

**Status:** not started (cosmetic) · **Effort:** tiny · **Risk:** very low

### Context

GFM pipe tables landed in `src/markdown.ts` (Md Tables, session sf50134). Cell padding is emitted
as its own segment whose `codes` array is EMPTY:

```ts
{ text: "   ", codes: [] }   // <- the pad segments in the table renderer
```

`src/render.ts` treats an empty `codes` array as "no colour given, use `fallbackCodes`" and
therefore fills those spaces with the surrounding body-text colour. Invisible in practice (they
are spaces) but it means the pad cells are not really "unstyled" and would become visible if the
renderer ever gained a background fill or an underline.

### What to do

Either give the pad segments an explicit empty-but-present style so `render.ts` stops
substituting, or drop the substitution for whitespace-only segments in `bodyFromMarkdown`.
One line, in whichever direction is cleaner.

### Related notes from the same change (no action planned)

- No cell wrapping — long cells are truncated with `…`, never wrapped. Deliberate ("pick ONE").
- No colspan/rowspan, no setext headings, no tables nested inside cells. Out of scope.
- The `…` in `ellipsizeRuns` is hard-coded. If the ellipsis ever needs to be themed, that is the
  single place to change.
- A table inside a *quote* renders (the quote bar is prefixed to every box line, inner width
  respected). A table inside a *list item* degrades to plain pipes at narrow widths rather than
  nesting prettily.
- Borders and `│` use `C_BOX = C_RULE` (reusing the existing `fg(240)` value) — no new palette
  literal was introduced, so Theme Renderer's conversion has one more constant to find but no
  renumbering to do.
