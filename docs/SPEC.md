# INCEPTION — internal build spec

INCEPTION is a standalone CLI agent harness (Bun/TypeScript, zero runtime deps) for
high-concurrency, fully autonomous, layered agents.

## Core concepts

- **TO (The Orchestrator)** = layer 0 agent. The user communicates only with TO.
- Layer N agents are spawned by layer N-1 agents. Never call them "subagents" in code,
  UI, prompts, or docs — call them "layer N agents" / "lower-layer agents".
- Every agent can spawn children indefinitely (no depth limit).
- Every agent can message any other agent (round table), EXCEPT:
  - Only **layer 1** agents may exchange direct messages with TO (both directions).
  - TO may only directly message layer 1 agents (relay deeper via layer 1).
  - Layer >=2 agents that need TO escalate to their **layer 1 ancestor**
    (`escalate_to_to` tool).
- Global concurrency cap across ALL sessions, controlled by `/maxagents N`
  (`maxagents.get` / `maxagents.set` RPC). Default 20, persisted in config.
  TO (layer 0) is never blocked by the cap and always runs; the cap limits how many
  layer >=1 agents may run concurrently. Agents that want to run while the cap is full
  are queued FIFO and start automatically when a slot frees.
- Agents are heavily encouraged (in prompts) to spawn lower-layer agents whenever free
  slots exist. Names are assigned by the spawning agent and are unique per session.
- Tools available to all agents: `read`, `write`, `shell` (bash), `web_search`,
  `spawn_agent`, `list_agents`, `send_message`, `escalate_to_to`, `wait_for_agents`,
  `cancel_agent`. Layer 0 and layer 1 additionally get `create_skill` and
  `create_tool`. Only TO gets `read_agent_md` and `update_agent_md` (agent prompt MD
  files: `to.md`, `layer1.md`, `layer.md`).
- `cancel_agent` takes `{ target, subtree?, dismiss? }`. `dismiss: true` (aliases
  `retire`, `done`; `isDismissFlag` also accepts `"true"` / `"1"` / `"yes"`) cancels
  the agent AND marks it dismissed — `cancelReason = "dismissed"`, log line
  `Dismissed by <name>.`, tool output `Dismissed N agent(s): <names>.` — so it leaves
  the agent map. A plain cancel keeps `cancelReason = "cancel"`, logs
  `Cancelled by <name>.` and returns `Cancelled N agent(s): <names>.`. The
  `src/tools.ts` schema advertises `dismiss` as an optional boolean (only `target` is
  required); `retire` / `done` are accepted by the runtime but are not schema props.
- Agent prompt MD files live in `$INCEPTION_HOME/prompts/` (default `~/.inception`).
- Skills live in `$INCEPTION_HOME/skills/<slug>/SKILL.md`; custom tools (metadata JSON
  + executable script) live in `$INCEPTION_HOME/tools/`.
- The daemon (`src/daemon.ts`) owns all runtime state, listening on the Unix socket
  `$INCEPTION_HOME/daemon.sock`. CLI clients connect over newline-delimited JSON RPC.
  Agents keep running autonomously when the UI disconnects. Sessions persist to
  `$INCEPTION_HOME/sessions/<id>.json`.

## Shared files already written (do not edit unless assigned)

- `src/types.ts` — all shared types (`AgentDef`, `SessionDef`, `SessionSnapshot`,
  `ClientState`, `RuntimeEvent`, `ChatFn`, `ChatOptions`, `ChatResult`, `LogEntry`,
  `WireMessage`, `SlotsInfo`, `LibraryTool`, `SkillMeta`, etc.)
- `src/config.ts` — paths (`getPaths()`), config load/save, provider resolution
  (`resolveProvider`, `resolveChatEndpoint`).
- `src/format.ts` — ANSI + unicode width/wrap/pad/truncate helpers.
- `src/logo.ts` — `CAT_FACE_ONE_LINE` (`≽^•⩊•^≼`, 7 columns), `CAT_LOGO`,
  `CAT_FACE_SMALL`, `CAT_FACE_ONE_LINE_WIDTH`, `LOGO_PINK`: pure data for the brand mark
  (header, empty-transcript splash, no-agent pane). No multi-line art.
- `src/tree.ts` — `buildTree`, `renderTreeRows`, `treeText`, `getAncestors`,
  `getDescendants`, `isDescendant`, `findLayer1Ancestor`, `statusGlyph`.
- `src/markdown.ts` — `markdownLines`, `markdownToPlain`, `MdSeg`: Markdown → styled
  terminal lines (headings, bold, italic, inline code, fenced code blocks, bullet and
  ordered lists, blockquotes, horizontal rules, links, strikethrough).
- `src/mapview.ts` — `boxGlyph`, `planFamilyTree`, `renderFamilyTree`, `mapRowText`,
  `mapLinkCount`, `MapRole`, `MapSpan`, `MapRow`, `MapLinkLike`, `MapOptions`, `TreePlan`,
  `TreePlanNode`: pure layout of the AGENT MAP — ONE renderer, `renderFamilyTree`, a
  plain-CLI top-down **boxed genealogy chart** (one 3-row box per agent — top rule
  `┌──┬──┐`, ONE content row `│ … │`, bottom rule `└──┴──┘`; root on the TOP band,
  descendants below, depth-first; exactly ONE connector row of pure `│`/`┼` geometry
  between generation bands, so one generation costs 4 rows; box interior
  `[L<n>] name <glyph> status ⇄ peer`; one `⇄ <peer>` marker per visible link inside its
  sender's box; `boxGlyph(up, down, left, right)` is the single 4-bit source of every
  connector glyph). It never clocks, never
  reads disk and never touches ANSI. The module-private `visibleAgents` / `visibleLinks`
  filter to live work by default: TO is always shown; any other agent only while it is
  `running` / `queued` / `error`, plus the currently selected agent while `idle`; `idle`
  (unselected) and `cancelled` (dismissed agents stay in the snapshot) are hidden,
  cancelled winning over selected; any link touching a hidden agent is dropped.
  `MapOptions.includeAll: true` (the full-screen map) bypasses that filter completely —
  every agent passed in gets a box and no link is dropped.
- `docs/SPEC.md` — this file.

Read these before coding. Every module imports types from `./types` (relative paths).
Use Bun APIs where helpful. No external runtime dependencies.

## File ownership (for parallel build)

- `src/llm.ts` (owner: llm agent)
- `src/store.ts` (owner: store agent)
- `src/library.ts` + `src/prompts.ts` (owner: library agent)
- `src/protocol.ts` (owner: protocol agent)
- `src/render.ts` (owner: render agent)
- `src/markdown.ts` + `src/mapview.ts` + `src/logo.ts` (owner: render agent)
- `src/tui.ts` (owner: tui agent)
- `src/daemon.ts` + `src/print.ts` (owner: daemon agent)
- `src/runtime.ts` + `src/tools.ts` + `src/cli.ts` (owner: main agent)
- Tests go in `test/<module>.test.ts` for your own module.

Do NOT edit files owned by others. If a contract is missing, code against the spec
and report the mismatch in your final result.

## Module contracts

### src/llm.ts

```ts
export const streamChat: ChatFn; // implements ChatOptions -> ChatResult from types.ts
export function parseToolArguments(raw: string): { ok: true; value: any } | { ok: false; error: string };
export function buildUserContent(text: string, images?: { path: string; dataUrl: string }[]): string | LlmContentPart[];
export function imageMimeFromPath(path: string): string | null;  // png/jpg/jpeg/gif/webp -> image/*
export function isImageDataUrl(s: string): boolean;             // data:image/<mime>;base64,<payload>
```

OpenAI-compatible `POST {resolveChatEndpoint(baseUrl)}` with `Authorization: Bearer`,
a default `User-Agent: inception/<VERSION>` (overridable through `opts.headers`),
`Content-Type: application/json`, body `{ model, messages, tools?, stream: true,
max_tokens?, temperature? }`. Parse SSE (`data: {...}` lines, `[DONE]`), accumulate
`delta.content`, `delta.reasoning_content` (also accept `delta.reasoning`), and
`delta.tool_calls` by index. Call `onContent` / `onReasoning` per delta. Also accept a
non-streaming JSON response. Retry transient failures (network, 408/409/425/429/5xx)
up to 4 attempts with exponential backoff and `onRetry(attempt, msg)`; abort cleanly on
`signal`. Throw `Error` with useful message on HTTP errors. Return tool calls as
`ToolCall[]` (`{id, type:"function", function:{name, arguments}}`), generate IDs when
missing.

Multimodal user content: `buildUserContent(text, images)` returns the plain `text`
string when no images are given (text-only messages serialize exactly as before),
otherwise an array — `{ type: "text", text }` first (omitted when `text` is empty),
then one `{ type: "image_url", image_url: { url: "data:image/png;base64,…" } }` part per
image, in order. `imageMimeFromPath` maps the extension (png/jpg/jpeg/gif/webp,
case-insensitive) and returns `null` otherwise; `isImageDataUrl` validates the data-URL
shape. The runtime reads each file and builds the data URL — `src/llm.ts` only takes
already-prepared URLs, so base64 never reaches a snapshot or an event.

### src/store.ts

```ts
export interface PersistedAgent { def: AgentDef; messages: LlmMessage[]; log: LogEntry[]; inbox: InboxMessage[]; initialDone?: boolean; }
export interface PersistedSession { version: 1; session: SessionDef; agents: PersistedAgent[]; wire: WireMessage[]; }
export interface StoreOptions {
  persist?: boolean;
  debounceMs?: number;           // quiet period after the last schedule (default 250)
  maxWaitMs?: number;            // hard cap on how long pending data may wait (default 30 000)
  minWriteIntervalMs?: number;   // per-session write spacing, only above throttleAboveBytes (default 0 = off)
  throttleAboveBytes?: number;   // size gate for minWriteIntervalMs (default 4 MiB)
}
export class Store {
  constructor(opts?: StoreOptions);
  listSessionIds(): string[];
  loadSession(id: string): PersistedSession | null;
  loadAll(): PersistedSession[];
  saveSession(session: PersistedSession): void;      // debounced atomic write
  scheduleSession(id: string, provider: () => PersistedSession | null | undefined): void;  // debounced; payload produced lazily AT WRITE TIME
  saveSessionNow(session: PersistedSession): void;   // immediate atomic write (bypasses the pacing knobs)
  flush(): Promise<void>;                            // write everything pending now (bypasses the pacing knobs)
  deleteSession(id: string): void;
  stats(): { writes: number; skips: number; deferred: number };  // deterministic tallies
}
```

The interfaces are unchanged by the persistence tuning (no type break), but for a cancelled
non-root agent `messages` / `log` hold only the bounded tail described under
"Persisted-payload trim" below.

Uses `getPaths()` dynamically (so `INCEPTION_HOME` override works). Writes
`<sessionsDir>/<id>.json` atomically (tmp + rename, mkdir -p). Debounce ~250ms per
session. Corrupt files are ignored by `loadSession`/`loadAll`. No-op when
`persist:false`. Validate session ids (no path traversal).

**Write pacing.** All knobs default to the historical behaviour (a plain trailing-edge
debounce, no throttling), so small/test sessions are paced exactly as before:

- `debounceMs` (default 250) — quiet period after the last schedule before a write.
- `maxWaitMs` (default 30 000) — hard cap: pending data is written at the latest
  `firstAt + maxWaitMs` after the FIRST un-written schedule, so a caller that re-schedules
  faster than the debounce (an agent logging on every turn) can never starve the write.
  The cap WINS over both the debounce and `minWriteIntervalMs`.
- `minWriteIntervalMs` (default 0 = off) — minimum spacing between two writes of the SAME
  session id, measured from the end of the last successful write. It is consulted only when
  that session's last payload was at least `throttleAboveBytes` (default 4 MiB) bytes and a
  payload of unknown size is never throttled, so enabling the throttle is a no-op for
  test-sized data. The gate reads the size recorded for the PREVIOUS payload (the
  fingerprint), never the new one, and the pacing decision is taken BEFORE the payload is
  produced — so a deferred tick costs no `JSON.stringify` at all: the lazy
  `scheduleSession` provider simply runs later, when the re-armed timer fires (and if it
  then yields nothing, e.g. the session was deleted, the write is a no-op). Only the first
  write past the threshold serializes once before it can be deferred.

`saveSessionNow()` and `flush()` are immediate escape hatches that bypass the pacing knobs.
`scheduleSession(id, provider)` stores only a closure: the payload is produced at WRITE time,
so hot callers can schedule on every mutation without paying for a serialize the debounce
would have coalesced away. `InceptionRuntime` builds its store with
`minWriteIntervalMs: PERSIST_MIN_INTERVAL_MS` (15 000) and `maxWaitMs: PERSIST_MAX_WAIT_MS`
(30 000), leaving the 250 ms debounce and the 4 MiB gate at their defaults.

**Identical-payload skip.** After a successful write the store remembers the payload's UTF-8
BYTE length + hash, and a later write whose bytes are identical is skipped — but ONLY when
the file on disk still provably holds that payload (the same byte size AND the same content
witness), so a vanished, truncated, torn or externally replaced file IS rewritten. The
witness (`witnessWindows`, `WITNESS_BYTES` 16 KiB per window) hashes the RAW bytes of the
head, the midpoint and the tail (overlapping windows merged). It is a pure function of the
byte length, so writer and reader sample exactly the same ranges, and because both hash
bytes (never decoded text) a multi-byte character straddling a window edge cannot make them
disagree. A payload of <= 3 * `WITNESS_BYTES` (48 KiB) is tiled in full, so every tamper is
caught; longer payloads are SAMPLED, and a same-size replacement that differs only inside an
unsampled region is NOT detected — it heals on the next payload change (the payload hash
then differs and a full write happens). Only the sampled windows are read, through one fd,
never the whole file (3 preads of 16 KiB instead of a 150–650 ms full read on a 300 MB
session). `mtime` is deliberately NOT consulted (a parked or rewound mtime is legal) and
neither is `ino`. The fingerprint is recorded only AFTER the atomic write returns; a write
error clears it, and `deleteSession()` cancels the pending timer and clears it too.
`stats()` returns the deterministic `{ writes, skips, deferred }` tallies — tests assert on
those rather than on mtime, since a skipped identical payload legitimately leaves the file
(and its mtime) untouched. A skip still advances the pacing clock (`lastWriteAt`) and counts
in `stats().skips`, never in `writes`.

**Persisted-payload trim (`serializeSession`, `src/runtime.ts`).** The serializer trims ONLY
agents that are gone for good: a non-root agent whose `def.status === "cancelled"`
(`src/runtime.ts:1116-1125`). Its `log` is sliced to the last `PERSIST_TERMINAL_LOG_ENTRIES`
(20) entries and its `messages` to a TAIL of ~`PERSIST_TERMINAL_MESSAGES` (8) via
`computeTailStart(messages, PERSIST_TERMINAL_MESSAGES)` — the same alignment the compaction
path uses: the tail never opens on an orphan `tool` message (a `tool` result, or an assistant
message carrying `tool_calls`, walks the start back until the boundary is safe), so a reload
can never begin mid tool-call. When the walk finds no safe boundary it returns 0 and the whole
message list is kept — the trim is a no-op and never drops everything. Both constants live
next to the other runtime limits (`src/runtime.ts:141-142`), beside
`PERSIST_MIN_INTERVAL_MS` (15 000) and `PERSIST_MAX_WAIT_MS` (30 000), the two pacing knobs
the runtime passes to its `Store`. NOT trimmed: the session ROOT (the `a.def.id !== rootId`
term — the root's log/transcript is the one the user reads) and `idle` / `error` /
`running` / `queued` agents. `error` is kept because `requestRun` can put an error agent back
to idle and re-run it, while a `cancelled` agent is a dead end (`requestRun` returns early on
`status === "cancelled"`). In-memory state is untouched — the trim lives in the SERIALIZER,
so it only affects what is written to disk; `inbox` and `wire` are not touched by this path.
Measured on a 346 MB session: persisted payload 323.4 → 220.1 MB (−31.8 %) and
`JSON.stringify` 1160.9 → 642.0 ms (−44.7 %); with the pacing enabled at a 250 ms save
interval, writes drop 10.04 → 2.65 per minute and the `writeNow` duty cycle
95.8 % → 4.7 %.

### src/library.ts + src/prompts.ts

```ts
export type AgentPromptFile = "to.md" | "layer1.md" | "layer.md";
export const PROMPT_FILES: readonly AgentPromptFile[];
export const DEFAULT_PROMPTS: Record<AgentPromptFile, string>;

export class Library {
  constructor(home?: string);
  ensureDefaultPrompts(): void;
  promptFiles(): AgentPromptFile[];
  readPrompt(file: AgentPromptFile): string;
  writePrompt(file: AgentPromptFile, content: string): void;
  listSkills(): SkillMeta[];
  readSkill(slugOrName: string): { meta: SkillMeta; content: string } | null;
  createSkill(input: { name: string; description: string; instructions: string }, createdBy?: string): SkillMeta;
  listTools(): LibraryTool[];
  getTool(name: string): LibraryTool | null;
  createTool(input: { name: string; description: string; parameters: Record<string, any>; script: string; interpreter?: "bash" | "python" | "node" }, createdBy?: string): LibraryTool;
  toolDefs(): ChatToolDef[];
}

export function promptFileForLayer(layer: number): AgentPromptFile; // 0->to.md, 1->layer1.md, >=2->layer.md
export function composeSystemPrompt(args: {
  agent: AgentDef; parent: AgentDef | null; children: AgentDef[]; allAgents: AgentDef[];
  session: SessionDef; slots: SlotsInfo; maxAgents: number; skills: SkillMeta[]; promptText: string;
}): string;
```

Library: names slugified safely; reject duplicate skill/tool names; validate tool name
`^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$`, non-empty script/description, parameters must be a
JSON-schema object. Tool script files: `tools/<slug>.sh|.py|.js`, metadata JSON
`tools/<slug>.json`. `DEFAULT_PROMPTS` must strongly encode the behavior rules
(layer identity, round-table comms, TO contact rules + escalation, spawn lower-layer
agents aggressively when slots free, when to finish, skill/tool creation rules, TO-only
MD editing, working directory, etc.) in a sharp, practical tone. `composeSystemPrompt`
produces: identity/session preamble, the MD prompt text, runtime-enforced rules,
live slots + agents tree (`treeText`), skills list with paths. Keep it clear and
token-efficient. Skills listed with name/description/path, telling agents to `read` the
SKILL.md before using.

### src/protocol.ts

```ts
export interface RpcRequest { id: number; method: string; params?: any }
export interface RpcResponse { id: number; result?: any; error?: string }
export class RpcClient {
  static connect(socketPath: string, timeoutMs?: number): Promise<RpcClient>;
  call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T>;
  onEvent(cb: (ev: { event: string; sessionId?: string; data: any }) => void): () => void;
  readonly connected: boolean;
  close(): void;
}
export class RpcServer {
  constructor(opts: {
    socketPath: string;
    onRequest: (req: RpcRequest) => Promise<any> | any;
    onOpen?: () => void;
    onClose?: () => void;
  });
  start(): Promise<void>;
  broadcast(event: string, data: any, sessionId?: string): void;
  readonly clientCount: number;
  close(): Promise<void>;
}
```

Newline-delimited JSON over Unix socket (`Bun.listen`/`Bun.connect`). Server sends
`{id, result}` / `{id, error}` replies and `{event, sessionId?, data}` events.
Requests from a connection are processed asynchronously; handle partial lines and
chunk boundaries; remove socket file on start/close; close cleanly. `RpcClient`
dispatches incoming events to subscribers, rejects pending calls on close. Events are
broadcast to all connected clients (clients filter by sessionId).

### src/render.ts

```ts
export function renderFrame(state: ClientState, width: number, height: number): string;
```

Pure, deterministic ANSI frame renderer. Must return exactly `height` lines; every line
must have display width exactly `width` (use `padAnsi`, `truncateAnsi`, `wrapText` from
format.ts). Layout:

- Header (1 line, **clean soft rounded top border**): `composeBorder` wraps the header as
  `╭ <content> ─── <connection> ╮` with NO full-width background fill. Left content is the
  cat face `≽^•⩊•^≼` (`CAT_FACE_ONE_LINE`, 7 columns, `cycleColor(tick, LOGO_PINK)`),
  muted slate `INCEPTION`, and the session title (` · <title>`, truncated to 40 cols);
  the right side carries `/help` or `○ offline`. The old
  `session <id> · slots · queued · agents` metadata is intentionally gone from the top
  bar. Fit priority: brand + title + connection; drop the title; drop the connection
  (brand truncates last). Still 1 row / exact W.
- **Complete outer frame (when `H >= 4 && W >= 12`, i.e. `boxedPrompt`):** the header's
  `╭`/`╮` corners flow into `│` side rails at columns 0 and W-1 on every body row,
  dialog/picker row, attachment row and input row. The body interior is W-2 wide
  (`innerW`); the split keeps the right pane's historical width by taking the two frame
  columns from the conversation pane: `leftW = max(1, floor(W * 0.66) - 2)`,
  `rightW = innerW - 1 - leftW` (the pane divider sits at column `1 + leftW`). Prompt
  bar top border becomes `├` + `─`×(W−2) + `┤` (T connectors joining the rails to the
  prompt box), and the bottom border `╰─ … ─╯` closes the frame. In the wide split layout
  the conversation/map divider column (`1 + leftW`) also joins both horizontal borders:
  `composeBorder` replaces the header fill at that column with `┬` (when it falls in the
  border fill) and `renderPromptTop(W, splitCol)` replaces the prompt-divider dash with
  `┴`; fullscreen and `W < 30` stacked layouts have no divider and no junctions.
  `renderFrame` helpers: `paneSplit` (shared width/divider geometry), `renderPromptTop`
  (T-border + optional `┴`), `frameBodyRow(line W-2, W)` → `│` + line + `│`,
  `frameInsetRow(line W-4, W)` → `│ ` + line + ` │` for dialogs. `H < 4` / `W < 12`
  uses the legacy unframed rows.
- Body: left conversation pane + divider `│` + right map pane (width split as above for
  wide terminals; on narrow terminals width < 30 stacks the map pane above the
  conversation at `innerW`; must never throw at 60x15 or 40x10).
- Full screen (`state.mapFullscreen`, toggled by Ctrl+A): the AGENT MAP owns the
  whole body — no conversation pane, no `│` divider, no ROUND TABLE feed.
  `renderRightPane(state, innerW, bodyH, true)` gets every body row (`mapH = h`,
  `wireH = 0`), wrapped between the outer rails, and its section header reads
  `◆ AGENT MAP — full screen (Ctrl+A to exit)`. Full screen also **bypasses the live-work
  filter**: `renderRightPane` passes `includeAll: fullscreen` in the `MapOptions` and
  hands `planFamilyTree` the unfiltered `allAgents` / `allLinks`, so the chart shows the
  WHOLE family — every depth boxed, `idle`, `cancelled` and dismissed agents included — and the
  header counts (`N agents · N links`) are the true totals. The split pane keeps the
  compact live-work view. Header, rails/input, footer and palette
  keep their rows, so the frame is still exactly `height` lines of `width` columns. Read
  defensively (`state.mapFullscreen === true`), so a state without the field simply
  means off.
- Left = conversation of `state.selectedAgentId`: title line with agent name, layer,
  status glyph (plus a `⌄ collapsed (Ctrl+T)` hint while `state.collapsed`; the
  Tab-to-switch hint lives only in the footer — R2 removed the duplicated title hint and
  the `─` rubric row, so the title is followed directly by the transcript);
  then log entries from `state.logs[id]`
  (types: user, assistant, tool_call, tool_result, info, error, message_in,
  message_out) with colors/icons. Every user / assistant / message_in / message_out
  entry opens with a speaker label (`YOU` in caps; otherwise the agent, sender or recipient
  name as-is — the `←` / `→` arrows are kept) and carries a two-column speaker
  bar `▌ ` on ALL of its lines, including wrapped continuations (one cool slate accent
  family over a neutral grey ramp: slate 111 for you, slate 110 for agent output, slate 109
  incoming, slate 103 outgoing — the hues are gone); tool_call /
  tool_result / info / error rows stay bar-less (icons `⚙`, `↳`/`✗`, `·`, `✕`). Entries sit
  directly adjacent — no blank separator rows between speakers and no per-row timestamp
  gutter in the transcript (`showTs` is false there). `assistant` bodies — and the
  streaming `pending.content` — are rendered as styled Markdown via `markdownLines()`
  (`src/markdown.ts`): headings, bold, italic, inline code, fenced code blocks, bullet
  and ordered lists, blockquotes, horizontal rules, links. Live pending stream from
  `state.pending[id]` (reasoning shown dim italic as `… thinking: ...`, content
  appended with a steady cursor `▍`). When `state.collapsed` is true (Ctrl+T), reasoning folds
  to a single `… thinking (N chars)` line and tool_call / tool_result rows are capped at
  one line each (their `⚙`/`↳` prefixes stay — unless the run folds, below). **R1:** in
  collapsed mode a run of consecutive tool-bucket entries containing **≥ 1 `tool_call`
  entry** folds into ONE pure summary row — `[✓] N tool calls · <name> ×<n> · …` (singular
  `[✓] 1 tool call · read ×1`; first-seen tool order, counts of `tool_call` entries, names
  clamped like a single tool row, middle-dot separators) — and if any `tool_result` in the
  run has `ok === false` the row appends ` · M failed` in bold red (the run stays folded).
  The icon changes to `[⚙]` while pending and `[✕]` on failure. Ctrl+E toggles a group by its first call ID; ↑/↓ moves the selection and Esc exits inspection.
  A run with no `tool_call` at all (an orphan `tool_result`) renders per-entry as before; the
  expanded view is byte-identical to the pre-R1 renderer. The summary is built directly
  with `blockLines()` (never through the per-entry memo) and reads only entry fields (no
  `state.tick`). A `user` entry carrying `images` (file
  paths) closes its `▌ ` block with one dim `🖼 N images: a.png, b.jpg` line — same
  speaker bar, same continuation indent, truncated to the pane width. Honor
  `state.scrollOffset` lines up from bottom; show scroll indicator when > 0. An empty transcript (and the no-agent pane) shows the same cat face
  (`faceSplash()`, centred, steady in `LOGO_PINK[0]` — the constant keeps
  its historical name — `null` when it does not fit) above the hint text;
  there is no multi-line art. The conversation pane title uses `chrome = 1` (title only, no
  rubric row), so the transcript receives every remaining body row.
- The conversation title row also carries the CONTEXT GAUGE for the selected agent
  (`contextGauge(agent, room)`): ` ctx <N>%` plus an 8-cell bar `[███░░░░░]`
  (`CONTEXT_BAR_CELLS` 8, `█`/`░`, rounded from the same number as the label). Colour by fill
  (`contextGaugeCodes`): < 60% dim muted green (108), 60–80% muted
  amber-grey (180), ≥ 80% muted red (167), ≥ 95% bold muted red. The figures come from the
  optional snapshot fields `contextTokens` /
  `contextLimit` (ground truth, `tokens / limit`) with `contextPercent` as the fallback
  (`contextUseOf`); a snapshot carrying none of them draws no gauge. The gauge is
  tick-stable — it never reads `state.tick`, so it is byte-identical every frame. It is
  dropped bar-first and then entirely as the row runs out of room, and is never drawn
  below `CONTEXT_GAUGE_MIN_W` (40 columns of conversation pane).
- Right top = **AGENT MAP** (`◆ AGENT MAP`, the single section that replaces the old AGENT
  TREE + LIVE LINKS pair). There is **ONE** map renderer: `renderFamilyTree()` in
  `src/mapview.ts`, a plain-CLI, top-down **boxed genealogy chart** — the only map the
  TUI draws, in the split pane AND full screen. It is pure layout (`MapRow` = role-tagged
  `MapSpan`s); `render.ts` (`mapRowLine` / `mapSpanCodes`) owns the colouring, the
  selection band and the width padding.
  - **Shape — a box per agent.** Every agent is a **three-row box**: a TOP rule, ONE
    content row, a BOTTOM rule — `┌──┬──┐` / `│ … │` / `└──┴──┘`. The root (TO, resolved
    from `rootAgentId`; falls back to a layer-0 agent with no parent) is the ONLY box on
    the top band; every other agent is a child of its `parentId`, drawn on the band of its
    TREE DEPTH, left to right in agent order. **Bands are tree depth, not the `layer`
    field** — in a well-formed family they coincide, but an agent re-parented under the
    root is drawn on band 1 and its own `[Ln]` chip still shows its real layer. Leaf slots
    are `BOX_W` columns wide with a 2-column gutter (`GUTTER`) between siblings; an
    internal node is centred over the span of its children (classic tidy tree: leaf
    centres are sequential, a parent's centre is the midpoint of its first and last
    child's centre).
  - **Connectors — ONE row per generation.** Between two generation bands there is
    EXACTLY ONE connector row: pure `│` / `┼` / `┬` / `┴` / `┌` / `┐` / `─` geometry with
    no letters in it, and every other column of that row is a space. So vertical rhythm
    is EXACTLY 4 rows per generation (3 box rows + 1 connector row); the LAST band has no
    connector row after it, so a chart with B bands is `4 * B - 1` rows tall, and a
    parent's content row is always at `4 * depth + 1`. Each box has a CENTRE COLUMN; a
    parent's drop leaves its bottom border at a `┬` on that column and enters each child's
    top border at a `┴` on the child's centre column (a `┬`/`┴` is only drawn where a drop
    really leaves / enters — the root band has no `┴` on top, a leaf has no `┬`
    underneath). A parent with exactly ONE child draws a single `│` on the shared centre
    column; a parent with 2+ children draws one horizontal run between its first and last
    child's centre column. Every connector glyph is chosen by ONE exported pure 4-bit
    helper, `boxGlyph(up, down, left, right)` (`false,true,false,false` → `│`,
    `false,true,false,true` → `┌`, `false,true,true,true` → `┬`, all four true → `┼`, all
    false → `" "`), asked per column, so the layout and the geometry tests cannot
    disagree. `MapRole` carries `box` (the frame: `┌ ┐ └ ┘ ─ │ ┬ ┴`) and `connector` (the
    rail row) for this; the legacy `prefix` / `dot` / `wire` roles are RETIRED — they
    stay in the union only so an old `MapRow` cannot type-break, and nothing emits them
    (the `├─ ` / `└─ ` list, its `│  `/`   ` rails, `elidePrefix` and the `══●══` wire
    rows are all gone). Box drawing only: never a ring, a robot face or a dot.
  - **Row text — the box interior.** `[L<n>] name <glyph> status ⇄ peer`: the `[L<n>]`
    layer chip, the name, the status glyph + status label (`statusGlyph` / `statusLabel`
    from `src/tree.ts`) and the peer marker. The box WIDTH adapts to the pane: the widest
    content that fits is chosen, clamped to `[BOX_MIN_W, BOX_MAX_W]` = `[8, 22]`, and
    shrunk toward the minimum before the chart resorts to horizontal scrolling. Drop
    order, highest priority kept last: the status WORD goes first, then the `[L<n>]` layer
    chip, then the `⇄ <peer>` marker, then the status GLYPH, and the NAME is
    `…`-truncated only as a last resort — so a narrow pane still names every agent
    (`│ [L1] Alice ◐ ⇄ Bob │` at the 22-column maximum, `│ Alice ◉ │` narrow).
  - **The task never goes in a box.** It would steal width from the name and could push
    the `⇄` marker out. Instead, with `showTask: true`, a selected agent that has a task,
    and one spare row of height, ONE trailing detail row is appended after the chart:
    `▸ [L2] Amy ◉ running — <task snippet>` (roles `sep` / `layer` / `name` / `status` /
    `task`; `agentId` set, `selected` NOT set — the box's content row is the one and only
    selected row). It is appended AFTER windowing, so it can never displace a chart row
    and never touches the 4-rows-per-generation rhythm. **Task text is SELECTED-agent
    only**: no other agent's task is drawn anywhere in the map (v0.1.17 put a `— <task>`
    snippet on every row; that is gone, so the map shows every agent's name and status at
    all times but exactly one task — the selected agent's).
  - **Links.** Each visible link (both endpoints on the map) puts one `⇄ <peer>` marker
    INSIDE its SENDER's box — the marker is steady (never flickers), several peers from
    one sender are comma-joined, and a link touching a hidden agent is dropped so there is
    no dangling arrow. At a box too narrow for the marker the name wins and the marker is
    dropped. `mapLinkCount(rows)` counts the markers actually drawn.
  - **Colour / selection.** Colour by layer, one cool slate ramp brightest at the root
    (L0 near-white bold, L1 111, L2 110, L3 109, L4 103, L5+ 60), for the name and the
    layer chip inside the box. The box FRAME is drawn in `rule` (the role every other
    border in the TUI uses, deliberately dim) and the connector rails in `accentSoft` — a
    colour of its own beside the frame. SELECTION is carried by COLOUR, not by a caret:
    the selected agent's box turns `accent` + bold and its rows carry the theme's
    `selectionBg` (midnight: 236) with `selectionFg` on the name (the old `▸ ` gutter swap
    is gone — two columns of caret would push the frame off the columns the layout
    computed). A box whose agent has an active link gets the derived `talkingBg()` (one
    step darker — midnight: 235), and neither band is ever painted across a connector
    rail (a rail is recognised as "has a `connector` span and no content role"). A frame
    row shared by several boxes on one band is only promoted to selected when the row
    carries a single box, so a neighbour's frame is never lit by mistake. All of it comes
    from `CURRENT_ROLES`, so the map follows the active theme.
  - **Overflow — width.** The chart is never wrapped. When it is wider than the pane it is
    HORIZONTALLY WINDOWED (shifted) so the selected box stays fully visible — the pane is
    centred on the selected box's centre column and the whole box is preferred when it
    still fits — and every returned row is a clean `min(chartWidth, width)`-column slice,
    so no scroll marker is drawn and the geometry stays intact for the tests.
  - **Overflow — height.** When the chart is taller than the pane the rows are WINDOWED
    around the SELECTED agent's BAND so the box being read is always on screen, and the
    cut is reported with `… N more agents` rows above and/or below, where N is the number
    of agents ACTUALLY cut on that side (an agent counts as cut when its content row is
    outside the window; a `more` row carries no agent id and is a hint, not an agent). The
    row count never exceeds `height`; `height <= 1` and `width <= 0` return something
    safe, never throw.
  - **Which agents are drawn.** The **split pane** shows LIVE WORK ONLY: `renderRightPane`
    filters `state.agents` itself, and `mapview` (`visibleAgents` / `visibleLinks`)
    re-applies the same rule inside `planFamilyTree` — TO always; other agents only while
    `running` / `queued` / `error`, or while selected and not cancelled; `cancelled`
    never, even when selected; a link touching a hidden agent is dropped. `MapOptions.
    includeAll` is passed as `includeAll: fullscreen`: in **full screen** the filter is
    bypassed, so the tree draws the WHOLE family — `idle`, `cancelled` and dismissed
    agents included — and keeps every link. An empty session (`state.agents.length ===
    0`) shows the `(no agents)` placeholder; a session whose agents were all cancelled
    still renders the TO-only map.
  - **Header counts.** The section header counts what is actually drawn (`N agents · N
    links` of the visible agents and surviving links), while the top session header still
    counts every agent in the session (`slots.totalAgents` — idle and cancelled
    included).
- There is **no canvas, ring, robot face, orbit dot or `══●══` wire** any more: the
  graphical stack (`src/mapgfx.ts`, the radial `renderRoundMap` canvas, and the row view
  `renderAgentMap` with its wire connectors) was deleted on purpose. `test/family-tree.
  test.ts` and `test/mapchart.test.ts` are the guards that keep it deleted: `o_o`, `╭`,
  `╮`, `╰`, `╯`, `●`, `═`, `·`, `◆`, `║`, `◎`, `▣` must never appear in a map row, and the
  only glyphs a map row may carry are the box frame (`┌ ┐ └ ┘ ─ │`), the connector tees
  (`┬ ┴ ├ ┤ ┼`), `⇄`, `…`, `▸`, `—` and the status glyphs. The `◆` in a section header is
  chrome, not a map row.
- **Task text is flattened, never trusted.** An agent task can be long and multi-line
  (real ones run to several KB), so the row builder collapses control characters and
  newlines to single spaces and clips the snippet to whatever width is left — no
  newline, tab or escape can ever reach the frame through a task.
- The map occupies the full pane. `state.wire` stays available to the backend; the renderer shows only peer links. Ctrl+B toggles the pane.
- Bottom — OpenCode-style prompt bar (when `H >= 4` and `W >= 12`): top border
  `renderPromptTop(W)` → `├` + `─`×(W−2) + `┤` (T connectors where the outer side rails
  join the prompt box); input rows are rendered by `renderInputLines(state, W - 4)` then
  `frameInputLines()` wraps each as `│ ` + exact-width inner line + ` │`, wrapped across
  up to 4 lines and tail-windowed around the caret; the footer row is the rounded bottom
  border (`renderFooter(state, W, true)`): connection, context percentage, model and session ID, with focus-specific key hints when space permits. Banners and the disconnected state take over the same border row
  with their alert background (`bg(95)` / `bg(237)`) and closing corner at column W
  (`alertBorder`), keeping the text and geometry; `H < 4` / `W < 12` uses the plain
  input + footer rows. `renderAttachmentsLine` only draws the fallback strip
  `📎 N attached: <leftover names> (Ctrl+U clears)` when queued images are NOT all
  represented inline as `[Pasted image]` tokens in `state.input` (it slices off
  `min(queued.length, countPastedImageTokens(state.input))` leading paths and returns
  null when none remain). It is rendered at `innerW = W - 2` and wrapped in
  `frameBodyRow`, paid for out of the body budget, so the frame stays exactly `height`
  lines.
- `state.modelPicker` (OpenCode-style model dialog): drawn by `renderModelPicker()`
  directly above the prompt bar whenever set and `H >= 10`; height is
  `modelPickerH = min(2 + clamp(visibleCount || 1, 1, 8), max(4, min(12, H - chromeH -
  inputH - attachH - 2)))`, taken out of the body budget (the command palette is
  suppressed while the dialog is open). The dialog is rendered at `dialogW = W - 4` and
  wrapped by `frameInsetRow` → `│ ` + dialog row + ` │`, keeping the outer side rails
  intact. Dialog rows: top border `╭─ Select model ──── search: <query> ─╮` (the search
  hint is dropped on narrow panes so the title stays whole); one boxed row per visible
  item `│ ▸ ● openai/gpt-4o  active   │` / `│   openai/gpt-4o-mini  live │` with
  provider dim, `/` dim, model bright, selected row `bg(236)` full width
  (`boxContentRow`), the active row marked `●` + `active`; empty results show
  `no models match "<query>"`; bottom border `╰─ ↑↓ select · Enter switch · type to
  search · Esc close ──── N/M ─╯` with the position count right-aligned. The list
  windows around the selection. Every line is exact width W and total rows equal
  `rows`.
- `state.themePicker` (the `/theme` dialog): drawn by `renderThemePicker()` at the same
  `dialogW = W - 4` / `frameInsetRow` inset as the model picker, with height
  `themePickerH = min(2 + clamp(visibleThemeRows(picker).length || 1, 1, 8), maxDialog)` where
  `maxDialog = max(4, min(12, H - chromeH - inputH - attachH - 2))`; it is a thin
  `renderMenu(spec, W, rows)` call (`title: "Select theme"`, one row per visible theme in
  registry order with `label` = the theme name and `hint` = its description, `active` → `●` on
  the live theme, hint `↑↓ select · Enter apply · type to search · Esc close`, empty text
  `no themes match "<query>"` / `no themes available`, `roles: dialogRoles(state)`), so the
  dialog follows the active theme. `visibleThemeRows` duplicates `visibleThemeItems` from
  `src/tui.ts` on purpose (a 5-line predicate duplicated rather than imported, because
  `src/tui.ts` imports `renderFrame` — importing back would be a runtime cycle).
  **Dialog precedence in the layout budget** — exactly one overlay is paid for and painted:
  `modelPicker` > `themePicker` > `sessionPicker` > `palette`; the rest get zero rows (the
  `else if` chain), so at most one dialog is ever on screen.
- Command palette (while the input starts with `/`): drawn directly above the input
  rule, only when `H >= 10`; its rows come out of the body budget. **Softer bordered
  dialog** matching the model picker, rendered at `dialogW = W - 4` and wrapped inset in
  the outer frame via `frameInsetRow` → `│ ╭─ ◆ COMMANDS ─────╮ │`: top border
  `composeBorder` → `╭─ ◆ COMMANDS ─────╮` (muted bold-110 title, no filled background);
  middle rows via `boxContentRow` → `│ ▸ /usage  description │` (selected row
  full-width `bg(236)`, usage bold-110/231, description fg 252/244; empty result row
  `  No matching commands — press Esc to clear` dim italic); bottom border
  `╰─ ↑/↓ select · Tab complete · Enter run · Esc close ── N/M ─╯` with the selected
  position (`selected+1/items.length`, or `0`) right-aligned. Height
  `paletteH = Math.min(2 + items.length, Math.max(4, Math.min(12, H - chromeH - inputH -
  attachH - 2)))` — two border rows plus up to 10 windowed item rows; with the 19
  registered commands the list can never show them all: at the full 12-row cap several
  are hidden (and a shorter terminal hides more). `start = clamp(selected - floor(itemRows
  / 2), 0, items.length - itemRows)`; the denominator in `N/M` is the FILTERED count.
- Use sensible 256-color styling; reset at line ends. No `Date.now()` dependence for
  determinism except static formatting of timestamps already in entries.
- **Animation (R4 calm frame)**, pure function of `state.tick`:
  - Main pane / chrome are steady: the streaming cursor `▍` is always drawn in
    `STREAM_CURSOR_COLOR` 110 (no blink, no tick colour; `pendingLines` slot fields are
    constant), the `◆` brand marks are static bold 110, `● connected` / `○ offline` are
    static fg 108 / 167, a saturated slots counter is static 167, queued/error status
    colours are static 180 / 167, the unread-inbox badge is static bold 180, the
    empty-transcript splash face is static `LOGO_PINK[0]`.
  - The agent map is steady as well: the box frames (`box` role, `rule` colour), the
    connector rows between generations (`connector` role, `accentSoft`), the `[L<n>]`
    chips, the `⇄ <peer>` link markers and the selected box's band are all fixed colour —
    nothing on the map blinks, pulses, shimmers or travels. The chart's GEOMETRY is a pure
    function of the agent list and the pane width: `renderFamilyTree` reads `opts.tick`
    only to pass it to `statusGlyph`, so the tick can never move a box, a connector glyph
    or a row's band membership (test-pinned: the same `MapOptions` at any tick yields
    byte-identical geometry, and the tick never changes which box a row belongs to).
  - Still tick-driven and test-pinned: the header cat face walks `LOGO_PINK` (`cycleColor`)
    and the running status spinner glyph cycles (`statusGlyph`). `CURSOR_BLINK_PERIOD` /
    `BRAND_PULSE` / `breatheColor` are gone.
- **Per-entry render memo.** `entryLines()` is a pure function of (the entry's fields, `w`,
  `showTs`, `collapsed`), so the wraps it produces are memoised: a `WeakMap` keyed by the
  entry OBJECT (so the cache dies with the state and cannot leak between tests) holding up
  to `ENTRY_LINES_VARIANTS` (4) renders per entry, one per `(w, showTs, collapsed)` shape.
  Object identity is only the bucket — correctness comes from re-validating **every** field
  the renderer reads (`type ts text name args ok from to images`, images compared element by
  element against a shallow copy) on each call, so an entry mutated in place simply misses
  and is re-rendered; the memo can never serve a stale line, and a miss is byte-identical
  to the old path. `renderFrame` still runs on every tick; without the memo the same 271
  entries were re-wrapped 10 times a second. Measured at 271 log entries / 160x45:
  conversation-pane work in `renderFrame` 18.58 ms → 0.07 ms.

### src/theme.ts

```ts
export interface ThemeRoles {
  brand: number; accent: number; accentSoft: number;
  text: number; textDim: number; muted: number; faint: number; rule: number;
  user: number; assistant: number; messageIn: number; messageOut: number;
  ok: number; warn: number; error: number; info: number;
  selectionBg: number; selectionFg: number;
  layer: readonly number[];          // 6-entry agent-layer ramp, L0..L5+
}
export interface Theme { id: string; name: string; description: string; roles: ThemeRoles; }
export const THEMES: readonly Theme[];       // frozen; /theme display order
export const DEFAULT_THEME_ID: string;       // "midnight"
export function themeIds(): string[];        // fresh array, display order
export function getTheme(id?: string | null): Theme;
export function isValidThemeId(id: unknown): boolean;
export function resolveThemeId(id?: unknown): string;
```

Pure theme registry: **a theme is a flat bag of 256-colour (xterm) palette indices, one per
render role**. The renderer picks a role, never a raw number, so a `/theme` switch is a pure
data swap with no render code change. Nothing in the module does I/O, reads the environment or
depends on another module — every theme is a literal, so `getTheme()` is deterministic and
side-effect free. Those eight names are the contract; do not rename them.

- **Eight themes, in `THEMES` (== `/theme` display) order:** `midnight` (Midnight — "the classic
  slate-blue look", the default), `sunset`, `forest`, `violet`, `amber`, `daylight` (high
  contrast for bright terminals), `light` (true-colour surfaces), `mono` (greyscale, no colour). `themeIds()` returns the ids in
  that order as a fresh array the caller may keep/sort.
- **`midnight` is the legacy palette.** `DEFAULT_THEME_ID` is `midnight` and it mirrors the
  pre-theme hard-coded literals in `src/render.ts` one-for-one — brand 110, accent 110,
  accentSoft 109, text 252, textDim 255, muted 244, faint 240, rule 238, assistant 110,
  messageIn 109, messageOut 103, ok 108, warn 180, error 167, info 109, selectionBg 236,
  selectionFg 231, layer `[255, 111, 110, 109, 103, 60]` — so a user who never runs `/theme`
  sees the identical frame (a default-theme frame and a `theme: "midnight"` frame are
  byte-identical). The **one** deliberate deviation: `user` is **215** (warm peach), not the
  legacy 111, because 111 and `assistant` 110 were both bold slate blue — numerically different
  indices, one perceptual colour — and the user could not tell their own message from TO's.
- **Invariant (test-pinned for EVERY theme): `user` and `assistant` differ in hue family, or —
  for an achromatic theme like `mono` (user 255 / assistant 250) — by a large lightness gap.**
  "Different palette index" is not enough.
- **Ids are forgiving.** Lookups are matched case-insensitively after trimming
  (`" Midnight "` == `midnight`). `isValidThemeId()` is true only for a known id after that
  normalization. `resolveThemeId()` coerces ANY input to a valid id: the normalized id when
  known, otherwise `DEFAULT_THEME_ID`. `getTheme()` returns the theme when known and the
  DEFAULT theme for unknown / empty / `null` / `undefined` / wrong-typed input. **No function
  here ever throws**, and the default is never "no theme".
- **Immutable.** Every theme, its `roles` bag and its `layer` ramp are deep frozen, as is the
  `THEMES` array, so `getTheme()` returns the registry's OWN frozen object (no per-call copies
  to keep in sync) and a caller cannot corrupt the registry through it — a write throws under
  ESM strict mode. `themeIds()` returns a fresh array every call.
- **Persistence.** `theme` is a client-side preference, not session data. `InceptionConfig.theme?:
  string` and `ClientState.theme?: string` (`src/types.ts`) are plain string keys — neither
  `src/types.ts` nor `src/config.ts` imports `./theme` (a bad id is harmless because
  `getTheme()` already falls back to the default, and importing would risk a config ↔ theme
  cycle). `loadConfig()` / `saveConfig()` pass the key through untouched by their
  `{ ...raw, maxAgents }` / `{ ...current, ...patch }` spreads, so it round-trips with no code
  in `src/config.ts`. `applyThemeChoice(state, id, now)` writes it with
  `saveConfig({ theme })`; `seedThemeFromConfig(state)` reads it back at TUI boot.
- **ClientState.** `theme?: string` (absent/unknown ⇒ `DEFAULT_THEME_ID`) and
  `themePicker?: ThemePickerState | null` (`{ items: ThemePickerItem[]; query: string; selected:
  number }`, `ThemePickerItem { id; name; description; active? }`) — `themePicker` starts `null`
  in `createClientState()`, and `attachSession` carries `theme` across while closing the picker
  (the theme is the client's, not the session's).
- **Renderers.** `stateTheme(state)` resolves `state.theme` through
  `resolveThemeId`/`getTheme`, `stateRoles(state)` is that theme's role bag, and
  `isDefaultTheme(state)` is true when the resolved id is `DEFAULT_THEME_ID`. `renderFrame`
  resolves the active theme once per call, publishes the bag for the duration of the frame and
  restores the previous one in a `finally` (a throw cannot leak a palette into the next frame).
  Every colour in `src/render.ts` comes from that bag; the module-private `CURRENT_ROLES` /
  `CURRENT_THEME_ID` are never read from outside.
- **Tests:** `test/theme.test.ts` (registry contract, fallbacks, immutability, the
  user-vs-assistant invariant for all eight themes), `test/render-theme.test.ts` (midnight is
  byte-identical to the legacy look, per-theme render smoke, the 3.0:1 banner-band contrast
  assertion in every theme), `test/theme-command.test.ts` (`/theme`, the picker, persistence).

### src/menu.ts + src/borderfx.ts

```ts
export interface MenuItem { label: string; hint?: string; group?: string; active?: boolean; labelAccent?: string; id?: string; }
export interface MenuRoles extends Partial<ThemeRoles> { hintFg?: number; selectedHintFg?: number;
  gutterAccentFg?: number; labelAccentFg?: number; labelAccentSelectedFg?: number; }
export interface MenuSpec { title: string; items: MenuItem[]; selected: number; query?: string;
  hint?: string; emptyText?: string; searchable?: boolean; roles?: MenuRoles; }
export function renderMenu(spec: MenuSpec, width: number, rows: number): string[];
export function clampMenuSelection(selected: number, itemCount: number): number;
export function menuWindow(itemCount: number, selected: number, itemRows: number): { start: number; end: number };
export const DEFAULT_MENU_HINT: string;                     // "↑↓ select · Enter choose · type to search · Esc close"
export const DEFAULT_MENU_HINT_NOSEARCH: string;            // "↑↓ select · Enter choose · Esc close"

export interface BorderFxOptions {
  tick: number; active: boolean;
  colors?: readonly number[]; count?: number; trail?: number;
}
export function decorateFrameBorder(lines: string[], width: number, options: BorderFxOptions): string[];
export function perimeterCells(width: number, height: number): Array<{ row: number; col: number }>;
```

- **`src/menu.ts` is the one shared dialog renderer.** `renderMenu` draws the bordered dialog
  every overlay uses (`╭─ <title> ──── search: <query> ─╮`, one `boxContentRow` per visible item
  with a full-width `selectionBg` band on the selected row, `●` + `active` on the active row, the
  hint on the bottom border with the `N/M` position right-aligned, an empty-result row, and
  windowing around the selection). `searchable: false` drops the search slot from the border.
  `MenuRoles extends Partial<ThemeRoles>` (a TYPE-ONLY import, so there is no runtime cycle:
  `theme.ts` imports nothing), so a full `stateRoles(state)` is assignable as-is and one call
  themes the whole dialog; the extra `…Fg` pins cover greys the theme has no role for, so a
  themed dialog reproduces the legacy `renderModelPicker` byte-for-byte. Every row is exact
  width `width` and the returned array is exactly `rows` long. The model picker, the `/theme`
  picker, the `/sessions` picker and the command palette are all thin `renderMenu` specs — none
  of them hand-draws a box.
- **`src/borderfx.ts` is the "working" border animation.** While work is in flight,
  `BORDER_FX_COUNT` (2) bright squares travel the frame's outer perimeter, each dragging a
  `BORDER_FX_TRAIL`-cell (8, head included) decaying trail, advancing `BORDER_FX_ADVANCE` (2)
  cells per 100 ms tick. `BORDER_FX_COLORS` is a fixed de-saturated blue ramp
  `[39, 33, 27, 26, 25, 24, 20, 19]` (brightest first) and `BORDER_FX_GLYPHS` is
  `["█", "▓", "▒", "░"]` — levels past the glyph ramp clamp to `░` and fade through COLOUR.
  **The animation is deliberately NOT themed** (it is not the `layer` ramp: those are
  agent-identity colours and reusing them would read as "this border cell is agent L3").
- **It is pure and deterministic**: the whole animation derives from the single integer `tick`
  (`state.tick`, bumped every `TICK_MS` 100 ms) — no clock, no RNG, no I/O, no timers — so the
  same `(lines, width, options)` always renders the same bytes.
- **It is ANSI-aware and geometry-preserving.** A "column" is a display column, never a string
  index; rows are re-emitted with every original escape sequence intact, and ONLY cells whose
  plain glyph is a straight rail (`─` / `│`) or one of the overlay's own trail glyphs may be
  replaced. Corners (`╭ ╮ ╰ ╯`) and junctions (`├ ┤ ┬ ┴`) are excluded on purpose — they carry the
  frame's silhouette and the joints where the pane divider meets the borders. Labels sitting on
  the border (footer hints, dialog titles) are skipped, so no row's display width ever changes.
  Below `MIN_SIZE` (4), or with `active !== true`, it returns `lines` untouched.
- **Wiring** is one call at the very end of `renderFrame`, after the exactly-`H`-line safety net:
  `decorateFrameBorder(frame, W, { tick: tickOf(state), active: isWorkingState(state) })`.
  `isWorkingState(state)` (`src/render.ts`) is the "work is in flight" predicate — any agent
  `running` / `queued`, or a streaming `state.pending` reply with content — so idle / error /
  cancelled frames keep the plain undecorated border and are byte-identical to it.
- **Tests:** `test/menu.test.ts` (dialog geometry, windowing, roles) and
  `test/borderfx.test.ts` (perimeter order, trail decay, determinism, ANSI/width preservation,
  corner/junction exclusion, idle no-op).

### src/tui.ts

```ts
export interface TuiOptions { sessionId: string; client: RpcClient; initial: SessionSnapshot; }
export async function runTui(opts: TuiOptions): Promise<void>;
export function createClientState(snapshot: SessionSnapshot): ClientState;
export function applyEvent(state: ClientState, ev: { event: string; sessionId?: string; data: any }): boolean;
```

Implements the interactive terminal UI: raw mode stdin, alternate screen, hide cursor,
`renderFrame` redraw at ~10fps (animation `tick`, `TICK_MS` 100; the graphics overlay is
encoded at most once per `OVERLAY_MIN_REFRESH_MS` 250 — see "Terminal graphics"), resize
handling, clean restore on exit. Keyboard: printable chars → input; Enter sends: `/`
commands handled locally —
`/maxagents [N]`, `/model [id|auto]` (bare `/model` shows the active provider/model and
lists up to 5 model ids from the active provider via `models.list`, then `… (+N more)`;
`/model <id>` / `/model auto` switch the model and sync `state.modelInfo`),
`/models [provider]` (R-opencode — awaits `providers.list` and `models.list` in
parallel, builds the catalog with `buildModelCatalog({ providersRes, modelsRes,
active, providerFilter: arg || null })`, updates `state.modelInfo`, clears the composer
and opens `state.modelPicker = openModelPickerState(items)`; a `models.list` warning is
shown in the banner, failures set an error banner without opening the picker),
`/providers`,
`/image <path|clear>` (alias `/img`), `/cleanup`, `/help`, `/cancel <name>`,
`/theme [id]` (the `dispatchSlashCommand` `case "theme":` — **no argument** opens the theme
picker: `state.themePicker = openThemePickerState(state.theme)` (one row per theme in `THEMES`
order, the live one marked `●`, the description as the row hint, the active theme selected), and
the composer is reset exactly as `/models` and `/sessions` do because the dialog owns the
keyboard — `state.palette = null`, `state.input = ""`, `state.inputCursor = undefined`,
`state.pastedTexts = []`, and any stale `state.banner` cleared; **with an argument**:
`isValidThemeId(arg)` ? `applyThemeChoice(state, arg, now())` (applies in-session + persists,
case/space-insensitive, banners `theme: <id>`) : an error banner
`unknown theme "<arg>" · try: <themeIds().join(" ")>` with **no change to `state.theme` or to
`config.json`**),
`/sessions`, `/select <name>`, `/new [title]`, `/version`, `/recall <query>` (R6 — calls
`rag.search` with `{ sessionId, query }` and shows the formatted recall result in the banner;
no query → `Usage: /recall <query>`), `/dictate` (R7 — `launchDictation`, the slash twin of
Ctrl+G; on by default, a no-op when `INCEPTION_DICTATION=off`), `/quit`, `/exit`, `/paste` (attaches the OS clipboard
image; takes no arguments), `/compact [name]` (summarise that agent's model-facing history;
no name targets the session's root agent; never falls through to a prompt); other text →
`client.call("session.prompt", { sessionId, text, images? })` (send `images` only when
`state.attachments` is non-empty, so a plain prompt's params stay `{ sessionId, text }`);
clear input, select TO, scroll bottom. Backspace, Ctrl+U, Esc (dictation cancel first, then
the three tiers below), Ctrl+N
(cycle to the next session tab, forward only), Tab toggles pane focus and Shift-Tab selects the previous agent. Up/Down selects agents in map focus; otherwise it scrolls the
transcript `WHEEL_STEP_LINES` (3) lines per press, PgUp/PgDn scroll a page, Left/Right move
the prompt caret one codepoint (`moveInputCaret`), Home/End jump the caret
(`setInputCaret` 0 / end), Delete removes the codepoint at the caret (`deleteInputAtCaret`),
Ctrl+A toggles
`state.mapFullscreen` (full-screen map — the map takes the whole body and shows the WHOLE
family, every agent boxed, all depths with `idle` / `cancelled` agents included, instead
of the split pane's live-work view; see the render.ts contract above), Ctrl+T toggles
`state.collapsed` (folds reasoning and tool_call / tool_result rows to single lines; in
collapsed mode a run of ≥1 consecutive tool calls folds into one counted summary row via
`toolRunSummary`), Ctrl+G starts dictation (`launchDictation`; on by default on Windows,
disabled only by `INCEPTION_DICTATION=off`, custom backend via `INCEPTION_DICTATION_CMD`
on any platform; the two Ctrl+Tab CSI aliases map to the same key
`{ type: "ctrl", key: "g" }`),
Ctrl+V pastes the clipboard (`ctrlVPaste` / `pasteClipboard`: an image attaches, text is
typed into the prompt, an empty clipboard shows `paste: no image on the clipboard`, and the
transient `READING_CLIPBOARD_BANNER` — `reading the clipboard…` — covers the probe),
Ctrl+C exits (detaches; daemon keeps running), Ctrl+L redraw. While `state.modelPicker`
is open the dialog owns the keys: text/paste append to the search query
(`appendModelPickerQuery`), Backspace deletes one codepoint
(`backspaceModelPickerQuery`), Ctrl+U clears the query (`setModelPickerQuery(picker,
"")`), Up/Down wrap the selection over visible rows (`moveModelPicker(-1|1)`), Enter
closes the picker and calls `selectModelFromPicker(ctx, selectedModelItem(picker))` —
which sends `model.set { model }` when the item is on the already-active provider
(case-insensitive match with `state.modelInfo.provider`, preserving legacy/pi/openkodo
routes) or `{ model, provider }` when switching providers, updates `state.modelInfo`,
moves the picker's active flag via `markActiveModel`, and banners `model set to <model>
· <provider>` (or the error) — and Esc closes the picker first (after dictation
cancellation, before the session picker / composer clears); Tab, caret keys, Delete and
the palette are inert behind it. On startup `runTui` calls `refreshModelInfo(ctx)`
(fire-and-forget `model.get` with an 800 ms timeout; silent on failure) after the first
redraw so the prompt bar's model badge appears without blocking input.

**The `/theme` picker (`state.themePicker`) has the same keyboard contract**, one tier below
the model picker. While it is open the dialog owns the keys: text and paste append to its
filter (`appendThemePickerQuery`), Backspace deletes one codepoint
(`backspaceThemePickerQuery`), Ctrl+U clears the filter (`setThemePickerQuery(picker, "")`),
Up/Down move the selection with wrap-around over the visible rows (`moveThemePicker(-1|1)`),
Enter applies the highlighted theme and closes — `selectedThemeItem(state.themePicker)` →
`state.themePicker = null` → `applyThemeChoice(state, chosen.id, now)` (an empty result, i.e. a
query that matched nothing, closes only) — and Esc closes the dialog and changes NOTHING: the
live theme and the saved config are left exactly as they were. Tab, the caret keys
(Left/Right/Home/End), Delete, the composer, agent cycling and transcript scrolling are inert
while it is open. **Dialog precedence is `/models` > `/theme` > `/sessions` > the `/` command
palette > the composer** (the same order `renderFrame` paints them in); only one overlay is
open at a time and the ones below it never see the key. The filter is whitespace-separated AND
terms over `id`, `name` and `description`, case-insensitive (`dark`, `night`, `cy`); the render
side duplicates that predicate (`visibleThemeRows` in `src/render.ts`) rather than importing it,
because `src/tui.ts` imports `renderFrame` and importing back would be a runtime cycle.

**Theme seeding and persistence.** `runTui` calls `seedThemeFromConfig(state)` once at boot
(before the first redraw) so the frame is never painted from an undefined theme: it reads
`loadConfig().theme`, resolves it through `resolveThemeId` and assigns `state.theme`. A missing
file, a corrupt config (unreadable or unparseable — `loadConfig` already falls back to `{}`), an
unknown id and a non-string value all land on `DEFAULT_THEME_ID` (`midnight`); the function
never throws and the default is never "no theme". Applying a theme goes the other way:
`applyThemeChoice(state, id, now)` sets `state.theme = resolveThemeId(id)`, writes
`saveConfig({ theme: themeId })` (a spread patch — every other config key is preserved) and
banners `theme: <id>`; if the save throws it keeps the in-session theme and banners
`theme <id> applied but not saved: <error>`. `state.theme` is a CLIENT preference, not session
data: `attachSession` carries it across and closes `themePicker`, and no daemon RPC is involved.

`applyEvent` mutates state
(`agent.update`, `agent.log`, `agent.delta`, `agent.delta_end`, `message`, `slots`,
`maxagents`, `session.update`, `notice`), ignores other sessions' session-scoped events,
updates links (`LinkState`, pair key = sorted ids joined by `|`, TTL 12s pruned by the tick
loop), pending streams, and returns true when a redraw is needed. Catch RPC errors and show
in `state.banner`.

`HELP_TEXT` is a hand-maintained literal: a short prefix
(`Type / for commands (↑/↓ select · Tab complete · Enter run)`), the command chain and
the key help, joined by ` · `. It carries `/theme` (between `/cancel` and `/sessions`),
`/new /version /recall /dictate` on the chain,
the caret hints (`Left / Right / Home / End: move caret · Del: delete at caret`) and
`Ctrl+G: dictate` on the key tail. Both halves, verbatim:

    /image /maxagents /model /models /providers /cleanup /cancel /theme /sessions /select /help /quit /paste /compact /new /version /recall /dictate
    Tab: focus pane · ↑/↓: select agent on map or scroll chat · Shift-Tab: previous agent · Ctrl+B: show/hide map · Ctrl+A: full-screen map · Ctrl+T: collapse thinking/tool calls · Ctrl+E: inspect tool group

The literal is
hand-maintained, NOT derived from `SLASH_COMMANDS`: its order is not the registry order and
it omits `/exit`. It is shown as a single footer line — the banner takes over the footer row
and is flattened (`oneLine`) and truncated to `W - 4`, so the tail is cut off with `…` at
narrow widths.

`Esc` ladder, checked in this order (`tui.ts` `case "esc"`, `ESC_INTERRUPT_WINDOW_MS` 600):

0. **Dictation listening** — `cancelDictation(host)` bumps the generation, kills the engine
   child, drops any late transcript, clears `dictating` and the banner, and breaks. It never
   touches `state.input` and never interrupts the agent turn.
1. **An overlay dialog is open** — the model picker, then the `/theme` picker, then the session
   picker: `Esc` closes that one dialog and never interrupts. Nothing else happens on that
   press. The theme picker's `Esc` in particular changes NOTHING — `state.themePicker = null`,
   the live theme and the saved `config.json` are untouched. The session picker closes through
   `sessionPickerEsc` → `null`.
2. **Input non-empty, or the command palette open** — `Esc` clears `state.input` and
   `state.palette` and RE-ARMS the interrupt detector (`escState = { lastEscAt: null }`), so
   the next `Esc` starts the window over rather than completing a pair.
3. **Otherwise** — `escInterruptStep(escState, Date.now())` (600 ms window, window bound
   inclusive): a second `Esc` inside the window calls `interruptToRun`, which sends
   `agent.cancel` with `{ sessionId }` ONLY — no `target` — and the daemon defaults the
   target to `"me"`, the session's root agent. The banner reads `interrupted TO (cancelled:
   <ids>)` or `interrupted TO's current run`, and `interrupt: <error>` on failure.

Session tabs are client-side only. `state.tabs` (`SessionTab[]`: `{ id, title? }`) is filled
by `/new`; `withSessionTabs` sets it, `activeSessionTabId` reads it, and
`sessionTabStripVisible` returns `state.tabs.length >= 2`. `Ctrl+N` calls
`nextSessionTab(state, 1)` — forward only, and the helper returns `""` for fewer than two
tabs so the key is a no-op — then re-attaches through the same path as `/new`.

The `/sessions` picker is `state.sessionPicker` (`SessionPickerState`: `{ items, selected }`).
`openSessionPicker` seeds `items` from the `session.list` rows (`{ id, title }`, `title`
falling back to the id) and starts on the attached session's row (`cur >= 0 ? cur : 0`).
`moveSessionPicker` shifts `selected` by a delta reduced modulo the item count, so it wraps
in both directions; `sessionPickerEnter` returns the highlighted id (`""` when the list is
empty) and `sessionPickerEsc` returns `null`. While the picker is open those helpers own the
key loop: `Enter` reads the id, closes the picker and attaches through the same
`attachSession` path as `/new`, `Up`/`Down` move the selection by −1 / +1, and `Esc` closes it.

**No renderer consumes any of this yet.** `src/render.ts` is unchanged in this release: it
reads neither `state.tabs` nor `state.sessionPicker`, so there is no tab-strip row and the
picker paints nothing (so `chromeH` is untouched). A frame is byte-identical to the
pre-tabs release with one session and with many — the banner printed by `/sessions` is the
only visible feedback the picker gives.

`/cleanup` → `client.call("wire.clear", { sessionId })`, expecting `{ ok, cleared }`;
on success it resets the local round-table view (`state.wire = []`, `state.links = {}`)
and shows the info banner `cleared the round table (N messages)`, on failure
`cleanup: <msg>` (except the stale-daemon rewrite below). `/image` (alias `/img`) owns `state.attachments`: at most
`MAX_ATTACHMENTS = 4` paths, `png|jpg|jpeg|gif|webp`, ≤ 5 MB, the file must exist, paths
resolved against the session cwd with `~` expansion (`checkImagePath` / `resolveImagePath`).
Bare `/image` lists the queue (`attachments (none) — usage: /image <path>` or
`attachments (N): a.png, b.jpg`), `/image <path>` queues one, `/image rm <path>` drops
one, `/image clear` (also `-`, `remove`, `detach`) drops them all.
`pendingAttachments(state)` feeds the prompt's `images` array and is cleared once the
prompt is accepted (kept on failure); `Ctrl+U` (`clearComposer`) clears input, palette
and attachments, and an image-only prompt (no text) is allowed.

`/paste` takes no arguments and never falls through to a prompt: it calls
`readClipboardImage()` — temp file `join(tmpdir(), "inception-paste-<epoch-ms>.png")`
(`clipboardTempPath()`), `CLIPBOARD_TIMEOUT_MS` 30s, exit codes `NO_IMAGE_EXIT` 3 and
`TEXT_NOT_IMAGE_EXIT` 4 — then `queueImageAttachment(state, path, now)`, the same tail
`/image` uses, so the queue, the
`attached <basename> (N/4) — it will be sent with your next message` banner and the
`📎 N attached:` row are shared. Failures set an error banner prefixed `paste: ` —
`no image on the clipboard` or `clipboard has text, not an image — use Ctrl+V`
(`isTextNotImageError()` matches that wording); a full queue reports
`image: max 4 attachments per message`. `clipboardImageCommands()` picks the platform
probe: win32 `powershell.exe -NoProfile -NonInteractive -Sta -Command` with
`Add-Type -AssemblyName System.Drawing; ... [System.Windows.Forms.Clipboard]::GetImage()`
then `.Save(<dest>, Png)`; darwin `pngpaste <dest>` then `osascript` asking for the
`«class PNGf»` flavour; linux `wl-paste --type image/png --no-newline` then
`xclip -selection clipboard -t image/png -o` (both stream the PNG on stdout, which
`readClipboardImage()` writes to `dest`). A variant that exits 0 without producing a
non-empty file counts as "no image"; a missing binary is skipped and the next variant
is tried.

Bracketed paste attaches instead of typing when the whole paste is ONE existing image
file path: `tryAttachPastedImage()` trims the text, strips one layer of surrounding
double quotes (Explorer's "Copy as path") and requires `checkImagePath()` to accept it
(image extension, regular file, ≤ 5 MB, resolved against the session cwd). On success
the path is queued through `queueImageAttachment()` and is NOT appended to
`state.input`; when the queue is full the attach is refused and the text is appended as
usual. Prose, several paths and non-image files keep the plain `sanitizePaste()` +
append path.

Stale daemon (an update could not restart it while it was busy): `runTui` pings once,
non-blocking (800 ms), after the first redraw; when `ping().version` is semver-older than
`VERSION`, it sets `state.daemonOutdated = true`, `state.daemonVersion = <that version>`
and shows the info banner
`daemon v<old> is older than this CLI v<VERSION> — restart inception to enable new commands`
(non-fatal, auto-clears after `BANNER_TTL_MS`). `ClientState.daemonOutdated?: boolean` and
`ClientState.daemonVersion?: string` carry the condition; the `cleanup` / `prompt` banner
rewrites below come from it. On the CLI side `stopIdleOutdatedDaemon()`
(`src/cli.ts`) stops an idle outdated daemon after an update and, when it cannot because
`slots.running` / `slots.queued` are non-zero, writes to stderr
`inception: daemon v<old> is still running (busy) — new features need it restarted; it will exit when idle`.

`warnStaleDaemonRpc(state, what, method, err, ts)` turns that condition into an actionable
banner whenever an RPC rejects with `unknown RPC method`: `/cleanup` (`what` `cleanup`,
`method` `wire.clear`) shows
`cleanup: the running daemon is older than this CLI (v<VERSION>) and has no wire.clear — restart inception to enable it`,
and a rejected `session.prompt` with images attached (`what` `prompt`, `method`
`image attachments`) shows
`prompt: the running daemon is older than this CLI (v<VERSION>) and has no image attachments — restart inception to enable it`
while leaving the attachments queued; `/compact` (`what` `compact`, `method` `agent.compact`)
shows `compact: the running daemon is older than this CLI (v<VERSION>) and has no
agent.compact — restart inception to enable it`. Every other error keeps its ordinary
message.

### Compaction (runtime + TUI)

`context.get` (daemon case `context.get` → `runtime.contextInfo(sessionId, agentRef?)`) returns
`{ agent, agentId, tokens, limit, percent, messages, threshold }` and throws
`Session not found` / `Agent not found: <ref>`. `agent.compact` →
`runtime.compactAgent(sessionId, agentRef?)` returns
`{ ok, agent, agentId, before, after, messagesBefore, messagesAfter, error? }` and never
rejects for expected failures (it reports `ok: false` with `error`).

The compaction itself (`maybeAutoCompact` / `compact`) is guarded by
`MIN_COMPACT_MESSAGES` (12 — shorter histories are never touched), a per-agent
re-entrancy set, and `autoCompactThreshold()` (`INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD`,
default `DEFAULT_AUTOCOMPACT_THRESHOLD` 0.8; `0`/`off` disables). It keeps the last
`compactKeepCount()` messages verbatim (`INCEPTION_CONTEXT_COMPACT_KEEP`, default
`DEFAULT_COMPACT_KEEP` 8, floor 2; `computeTailStart` never orphans a `tool` message from
its assistant `tool_call`) and replaces the older prefix with ONE summariser chat call as a
single `user` message:
`[compacted history — <n> earlier messages summarised] — archived verbatim; use /recall <query>\n<summary>`
(`COMPACT_MARKER_PREFIX` = `[compacted history`, then the marker line closes with
`COMPACT_MARKER_SUFFIX`, which points the model and the user at the R6 recall archive: the
dropped messages are archived verbatim and `/recall <query>` retrieves them). If the
summariser throws or returns nothing it logs
`Context compaction warning: …` and falls back to `mechanicalSummary()` (a mechanical
truncation tagged with the original count); if even that would not shrink the history it
returns a no-op instead of making things worse. On success it logs
`Compacted context: <N> messages → summary (<before>% → <after>%)`, emits an update and
persists. The agent loop calls `maybeAutoCompact` before every model call and catches
failures (`Context compaction warning: … (continuing with the full history).`).

`contextLimitFor(provider, model, config)` resolves the window: `INCEPTION_CONTEXT_LIMIT`
env → `config.contextLimit` → model table → provider-family table →
`DEFAULT_CONTEXT_LIMIT` (128k). The model table matches most-specific-first: `gemini-1.5-pro`
2M, `gemini` 1M, `claude` 200k, `gpt-5` / `gpt-4.1` / `gpt-4o` / `gpt-4-turbo` 128k, `gpt-4-`
8192, `gpt-3.5` 16385, `o1`/`o3`/`o4` 128k, `deepseek` 65536, `qwen3` 128k, `qwen` 32768,
`llama-3` 128k, `llama` 32768, `mistral-large` 128k, `mistral`/`mixtral` 32768, `grok` 131072,
`kimi`/`moonshot` 128k, `glm` 128k, `command-r` 128k; a bare provider name still maps to a
family (anthropic/claude 200k, gemini/google 1M, deepseek 65536, qwen/dashscope 32768).

`estimateTokens(messages, extraText?)` is a cheap heuristic: ~4 chars per token for text
(`CHARS_PER_TOKEN` 4, `Math.ceil`), a flat `IMAGE_TOKEN_COST` (1000) per `image_url` part,
`MESSAGE_TOKEN_OVERHEAD` (4) per message, `tool_calls` JSON at chars/4, plus optional
`extraText` (e.g. a system prompt). Every agent snapshot carries `contextTokens`,
`contextLimit` and `contextPercent` (rounded to 0.1%) through an intersection cast —
`AgentSnapshot` in `src/types.ts` is NOT widened, so consumers read them as optional fields
(the same fields the TUI's title-row gauge reads, see the render.ts contract above).

`estimateTokensMemo(messages, extraText?)` is the memoised variant used by the snapshot hot
path (`snapshotAgent`): a module-level `WeakMap` keyed on the messages ARRAY, validated on
the length plus the identity of the first and last element — so a `push` is always a miss
and a compaction swap (a NEW array) is a clean miss — and bypassed when a non-empty
`extraText` is passed (the key would have to include it). `estimateTokens` itself is
unchanged and still exported, and `estimateTokensMemoStats()` exposes `{ hits, misses }` for
tests. The soundness rule — a message object inside `agent.messages` is never mutated after
it is pushed — is a source-comment invariant, NOT enforced by the types: a mid-array
in-place edit is undetected, so a producer that mutates in place must call `estimateTokens`
directly. Attach cost drops ~110 ms → ~2 ms warm with numerically identical snapshots
(`contextLimitForAgent()` is computed once per attach instead of once per agent, and the
token estimate is memoised).

In the TUI, `/compact [name]` calls `agent.compact` with `{ sessionId, agent: arg }` when a
name is given and `{ sessionId }` otherwise, then shows the info banner
`compacted <agent>: <messagesBefore> → <messagesAfter> messages, <before> → <after> tokens (saved <pct>%)`
and scales the cached snapshot fields down (`applyCompactedContext`) so the title-row gauge
updates without a refresh. A rejection or `ok: false` shows `compact: <message>` (except the
`unknown RPC method` case, which `warnStaleDaemonRpc` rewrites — see above). The transcript
pane is not touched: the runtime's own info log entry is what appears there.

### src/update.ts

`selfUpdate()` checks `/releases/latest`, downloads the platform asset, verifies the
SHA-256 against `SHA256SUMS`, replaces the binary (or writes
`$INCEPTION_HOME/bin/inception[.exe]` + `.version` when the install dir is not
writable) and re-execs. `downloadToFile(url, dest, timeoutMs, onProgress?)` gained the
optional `onProgress(received, total | null, done)` callback, which feeds
`createProgressReporter()` / `formatProgressLine()`.

While the asset downloads one live progress line is written to STDERR (never stdout —
that would corrupt `-p` print mode and the TUI):
`inception: downloading vX.Y.Z — 42% [██████░░░░░░░░░░] 48.1/115.8 MB`.
On a TTY it is redrawn in place with `\r`, throttled to at most 10 writes/s (default
`throttleMs` 100); when stderr is redirected only the start line, every 10% step and the
final 100% line are printed on their own lines. Without a `Content-Length` the bar and
percentage are omitted (`inception: downloading vX.Y.Z — 48.1 MB`). Then
`inception: verifying checksum…` and the existing
`inception: updated to vX.Y.Z — restarting`; a failure prints
`inception: update failed (<reason>)`. Progress is silent when up to date, offline or
disabled. `INCEPTION_UPDATE_QUIET=1|true|yes` suppresses the progress output — never
the failure line. The bar width is 16 columns, shrunk to fit narrow TTYs; every write
goes through a try/catch and the default sink is `process.stderr.write`.

### src/daemon.ts + src/print.ts

`daemon.ts`: exports `startDaemon(opts?: { runtime?: InceptionRuntime; socketPath?: string })
: Promise<{ runtime: InceptionRuntime; server: RpcServer; stop: () => Promise<void> }>`
and runs when `import.meta.main`. Methods to handle (delegate to runtime; wrap errors):
`ping`, `session.create`, `session.list`, `session.attach`, `session.prompt`,
`agent.cancel`, `session.delete`, `wire.clear`, `context.get`, `agent.compact`, `rag.search`, `models.list`, `model.get`, `model.set`, `maxagents.get`, `maxagents.set`,
`daemon.stop`. `model.set` requires a non-empty `model` and accepts an optional
`provider` (`runtime.setModel(params.model, params.provider)`) so the model picker can
switch provider+model atomically; `models.list`/`model.get` delegate to
`runtime.listModels(params)` / `runtime.getModelInfo()`. `rag.search` takes `{ sessionId, query?, q?, limit?, agent?, before? }` and
returns `{ ...RagSearchResult, text: formatRecallResult(res) }` from `runtime.ragSearch`.
`session.prompt` accepts an optional `images: string[]` (local file
paths), an optional `displayText: string` (compact transcript/log text when `text` is a
compressed paste expansion) and may omit `text` for an image-only prompt — it forwards to
`runtime.prompt(sessionId, text, params.images, params.displayText)`. `wire.clear` takes
`{ sessionId }` and returns `{ ok, cleared }` from `runtime.clearWire`.

`agent.cancel` takes `{ sessionId }` plus the target under any of `target`, `name`,
`agentId`, `agent` or `id`, and now **defaults the target to `"me"`** (the session's root
agent) when none of them is present — that is what lets `interruptToRun` send only
`{ sessionId }`. An explicitly empty or blank target is still an error: `agent.cancel
requires a 'target' parameter`. `params.subtree` is passed through as the third argument to
`runtime.cancelAgent`.

Forward runtime events via `server.broadcast(ev.event, ev.data, ev.sessionId)`.
Write `getPaths().pidFile`; remove on stop. Auto-exit after 15 min with no connected
clients and no running/queued agents. Signal handlers (SIGINT/SIGTERM) call stop.

Runtime API (main agent is writing `src/runtime.ts` to this contract):
```ts
class InceptionRuntime {
  constructor(opts?: { chatFn?: ChatFn; persist?: boolean; home?: string });
  onEvent(cb: (ev: RuntimeEvent) => void): () => void;
  getSlots(): SlotsInfo;
  getMaxAgents(): number;
  setMaxAgents(max: number): Promise<SlotsInfo>;
  createSession(opts?: { cwd?: string; title?: string }): Promise<SessionSnapshot>;
  listSessions(): SessionSummary[];
  attachSnapshot(sessionId: string): SessionSnapshot | null;
  prompt(sessionId: string, text: string, images?: string[], displayText?: string): Promise<{ ok: boolean; error?: string }>;
  cancelAgent(sessionId: string, target: string, subtree?: boolean): Promise<{ ok: boolean; cancelled?: string[]; error?: string }>;
  deleteSession(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  clearWire(sessionId: string): Promise<{ ok: boolean; cleared: number }>;
  contextInfo(sessionId: string, agentRef?: string | null): { agent: string; agentId: string; tokens: number; limit: number; percent: number; messages: number; threshold: number };
  compactAgent(sessionId: string, agentRef?: string | null): Promise<{ ok: boolean; agent: string; agentId: string; before: number; after: number; messagesBefore: number; messagesAfter: number; error?: string }>;
  ragSearch(sessionId: string, query: string, opts?: { limit?: number; agent?: string; before?: number }): RagSearchResult;
  ragFlush(): Promise<number>;
  setModel(rawModel: any, rawProvider?: any): Promise<{ provider: string; model: string; baseUrl?: string; detected?: number }>;
  getSession(sessionId: string): SessionDef | null;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}
```

`prompt(sessionId, text, images?)` accepts up to `MAX_IMAGES_PER_PROMPT` (4) image
paths (`png`/`jpg`/`jpeg`/`gif`/`webp`, ≤ `MAX_IMAGE_BYTES` (5 MB), must exist, resolved
against the session cwd with `~` expansion); with images the queued user turn becomes
multimodal content via `buildUserContent()` — each file inlined as a base64 `data:` URL
inside the daemon — and stays a plain string when there are none. `sanitizeMessages`
keeps the multimodal parts on load so images survive a restart, and `LogEntry.images` /
snapshots carry the file paths only, never base64. `clearWire(sessionId)` empties
`session.wire` (logs, agents and inboxes untouched), persists the session, emits
`session.update`, `slots` and a `notice` `Round table cleared (N messages).`, and
returns `{ ok, cleared }`.

`print.ts`: `export async function runPrint(client: RpcClient, opts: { sessionId: string;
rootAgentId: string; text: string; waitAgents?: boolean; timeoutMs?: number }):
Promise<number>`. Sends prompt, streams TO assistant content to stdout (from
`agent.delta`; fallback to `agent.log` assistant if no deltas), concise activity for
tools/other agents to stderr, waits until TO is idle/error/cancelled and (when
waitAgents) no agents in the session are running/queued; returns exit code 0/1.
Forwards slash `/cancel`? no. Handle timeout.

### src/runtime.ts + src/tools.ts + src/cli.ts (main agent)

Main agent owns the runtime core, tools, CLI arg parsing/daemon auto-start, tests and
integration.

### Terminal graphics (sixel / kitty / iTerm2)

`src/graphics.ts` is a PURE library: no `node:fs`, no `process.stdout`, no `Date.now`,
no `Math.random`, and no `process.env` read at module scope — the environment is always
passed in as an explicit parameter, so every decision is deterministic and testable. The
impure half (the DA1 / `CSI 16t` probe that has to talk to a live TTY) lives elsewhere.
The file is in three numbered sections: capability detection, image encoders, rasterizer.

```ts
export const GRAPHICS_ENV = "INCEPTION_GRAPHICS";
export const DEFAULT_CELL = { widthPx: 10, heightPx: 20 } as const;
export const MAX_COLORS = 256;
export const MAX_DIMENSION = 4096;            // per side; larger → 0x0
export const MAX_PIXELS = 4 * 1024 * 1024;    // width*height cap; above → 0x0
export type GraphicsProtocol = "sixel" | "kitty" | "iterm2" | "none";
export type GraphicsMode = "off" | "force" | "auto";
export interface GraphicsCapability { protocol: GraphicsProtocol; cell: { widthPx: number; heightPx: number } | null; reason: string; }
export interface RasterImage { width: number; height: number; palette: Array<[number, number, number]>; pixels: Uint8Array | number[]; }
export interface Canvas { width: number; height: number; pixels: Uint32Array; }
export function graphicsEnabled(env: Record<string, string | undefined>): GraphicsMode;
export function parseDa1(reply: string | undefined | null): { sixel: boolean; attributes: number[] };
export function parseCellSize(reply: string | undefined | null): { widthPx: number; heightPx: number } | null;
export function parseKittyReply(reply: string | undefined | null): { ok: boolean };
export function detectGraphics(env: Record<string, string | undefined>, da1: string, cell: string, kitty: string): GraphicsCapability;
export function encodeSixel(img: RasterImage): string;
export function encodeKitty(img: RasterImage, opts?: { chunkSize?: number }): string;
export function encodeIterm2(img: RasterImage): string;
export function encodeImage(img: RasterImage, protocol: GraphicsProtocol): string;
export function createCanvas(width: number, height: number): Canvas;
export function rgba(r: number, g: number, b: number, a = 1): number;
export function setPixel(canvas: Canvas, x: number, y: number, color: number): void;
export function plotBlend(canvas: Canvas, x: number, y: number, color: number, coverage = 1): void;
export function drawLine(canvas: Canvas, x0: number, y0: number, x1: number, y1: number, color: number): void;
export function fillRect(canvas: Canvas, x: number, y: number, w: number, h: number, color: number): void;
export function drawRect(canvas: Canvas, x: number, y: number, w: number, h: number, color: number): void;
export function drawDisc(canvas: Canvas, cx: number, cy: number, r: number, color: number): void;
export function drawCircle(canvas: Canvas, cx: number, cy: number, r: number, color: number): void;
export function quantizeColor(color: number): number;
export function toRaster(canvas: Canvas): RasterImage;
```

**Detection** is a pure function of four already-collected inputs: `detectGraphics(env,
da1, cell, kitty)`. It returns a `protocol`, the parsed `cell` (null when `CSI 16t` did
not answer — callers fall back to `DEFAULT_CELL`), and a short human-readable `reason`
explaining the choice. Every env value compared in it goes through one normalisation,
trim + lowercase. Precedence, first match wins:

1. **`INCEPTION_GRAPHICS`** — `0`/`off`/`no`/`none`/`false` → `off`: the decision is
   `none` no matter what the terminal said, including a positive DA1.
   `1`/`on`/`yes`/`true`/`force` → `force`; anything else → `auto` (believe the
   terminal). `graphicsEnabled(env)` is the only reader of that variable.
2. **kitty** — `KITTY_WINDOW_ID` set, `TERM=xterm-kitty`, `TERM_PROGRAM` in
   `KITTY_PROGRAMS` (`ghostty`, `kitty`), or a kitty query reply that parsed `ok`.
3. **sixel, from the terminal's own answer** — DA1 attribute 4.
4. **sixel, from a Windows Terminal env hint** — `WT_SESSION` set, or `TERM_PROGRAM` in
   the three spellings Windows Terminal uses (`windows terminal`, `windows_terminal`,
   `windowsterminal`). This branch is deliberately placed before the "DA1 did not say
   4" verdict, because a conhost-attached shell answers DA1 without attribute 4 even
   when the surrounding Windows Terminal supports sixel.
5. **iterm2** — `TERM_PROGRAM=iTerm.app`, or `LC_TERMINAL=iTerm2`. Evaluated *before*
   the TERM fallback below: iTerm2 exports `TERM=xterm-256color`, so a TERM-based
   fallback would otherwise swallow it whenever the DA1 probe came back empty.
6. **sixel, from the TERM hint** — only when there was **no** DA1 reply at all, `TERM`
   is in `SIXEL_TERMS` (`xterm-256color`, `xterm`, `mlterm`, `foot`, `contour`,
   `wezterm`, `konsole`, `st`), and the environment does not deny sixel.
7. **nothing detected** → `none`, except that mode `force` yields `sixel` (the `reason`
   says it was assumed).
8. **sixel deny-list** — `NO_SIXEL_PROGRAMS` (`alacritty`, `apple_terminal`, `vscode`,
   `mintty`) vetoes the TERM hint in step 6 and gives `none`. Those terminals all
   export `TERM=xterm-256color` but have no sixel, so without the veto the TERM
   fallback would hand sixel to every one of them.

**Parsers.** `parseDa1` scans every CSI … `c` sequence in the capture (an 8-bit `CSI`
spelling is accepted too), skips empty-parameter matches — those are our own echoed
query — and then asks `attributes.includes(4)`; it never greps the string for `4`, so
attributes `24`, `42` and `52` cannot false-positive into sixel. `parseCellSize` reads
the order the terminal actually sends, `CSI <row>;<cell-height>;<cell-width> t`
(`ESC[6;20;10t` → `{ widthPx: 10, heightPx: 20 }`), and returns null for garbage, a
missing reply and a zero dimension. `parseKittyReply` scans every APC sequence
`ESC _ G <control>;<message> ESC \`, skips the echoed query (`a=q`), and reports `ok`
only when a message starts with `OK`.

**Sizes.** Every canvas and encoder runs its dimensions through one clamp: a side must
be a finite positive integer no larger than `MAX_DIMENSION` (4096) and `width*height`
must not exceed `MAX_PIXELS` (4 194 304); anything else degrades to a 0×0 image instead
of throwing a typed-array `RangeError` or putting a literal `Infinity` on the wire.

**The rasterizer.** A `Canvas` holds one `0xAARRGGBB` word per pixel, row-major, alpha 0
meaning unset. Every drawing primitive is a pure function of its arguments and mutates
only the canvas it is handed; coordinates are rounded half-away-from-zero, and
out-of-bounds writes are ignored. `setPixel` replaces, `plotBlend` blends source-over
without gamma correction, `drawLine` is Xiaolin Wu — the segment is clipped to the
canvas first (Liang–Barsky), a zero-length line is one fully opaque pixel, and each
endpoint is given full coverage when it lands exactly on a pixel centre — and
`drawDisc`/`drawCircle` anti-alias their rim with a one-pixel coverage ramp. A colour
whose alpha byte is 0 is a no-op in every primitive, so a transparent colour can never
erase what is already on the canvas.

`toRaster(canvas)` composites every pixel over solid black, then emits an indexed
`RasterImage` whose palette is taken in first-seen row-major order, so the result is
deterministic. When the canvas holds more than 256 distinct colours every colour is
first collapsed with `quantizeColor()` — a fixed 6×6×6 colour cube (channel levels 0,
51, 102, 153, 204, 255) plus a 40-step grey ramp (8…242 in steps of 6, the step nearest
the mean channel; the index is clamped to 0…39, which is load-bearing — dropping the
clamp produces three extra greys and 259 colours) — 216 + 40 = 256 entries, no
randomness, no dependence on iteration order. **Quantisation is lossy by design**: this
is a posterising quantiser, and "≤256 colours" is not "lossless". Measured over the
whole 2^24 RGB space: worst-case Euclidean RGB error **43.30** (`#19197f` → `#000066`),
worst single-channel error **37** (`#194b4d` → `#3e3e3e`), mean ≈24; the function
produces exactly 256 distinct outputs.

**Encoders.** `encodeSixel` writes a DCS stream: `ESC P 0;1;0 q` (P2 = 1, so unset bits
keep the terminal's background rather than being painted), the raster attributes
`"1;1;<w>;<h>`, one `#i;2;r;g;b` per palette entry in 0…100 percent
(`Math.round(v * 100 / 255)`), the band data, and `ESC \`. Data chars are `0x3F..0x7E`
with the LSB as the top pixel of a 6-pixel band, `$` returns to x=0 inside a band, `-`
moves to the next band, and **the last band is never followed by a `-`** (a trailing one
would leave the terminal's sixel cursor 6 px below the image); the last used column of
each run is trimmed, zeros between painted columns are kept, runs of ≥4 identical chars
are run-length compressed as `!Pn<char>`, and an image with no pixels still yields a
valid minimal sequence. The band pass is **one pass per band, O(pixels)**: a
`MAX_COLORS × width` column-mask buffer accumulates each colour's 6-bit column mask and
tracks its last painted column, replacing the old per-colour full-band rescan that was
O(colours × pixels); the bytes emitted are **identical** (sha256 golden set).
`encodeKitty` writes `ESC _ G a=T,f=24,s=<w>,v=<h>,m=<0|1>;<b64>
ESC \` with a 24-bit RGB payload, split into chunks of at most 4096 base64 bytes: the
first chunk carries the keys (`a=T,f=24,s=…,v=…,m=…`), later chunks carry only `m=…`,
`m=1` on every chunk but the last, and `i=` is never sent so the terminal never answers.
`encodeIterm2` writes `ESC ] 1337 ; File=inline=1;width=<w>px;height=<h>px;
preserveAspectRatio=0:<base64 PNG> BEL`, where the payload is a real 8-bit indexed PNG
(colour type 3, one `PLTE`, one `IDAT`, stored-deflate zlib with an Adler-32 trailer,
one filter byte per scanline, CRC-32 per chunk — no `node:zlib` dependency); it returns
`''` for a zero dimension, since PNG forbids a 0 width or height. `encodeImage(img,
protocol)` dispatches to those three and returns `''` for `none`.

**The image is the map pane at cell resolution**: `cellPx × paneCells` — a 40-column ×
16-row map pane at the default 10 × 20 cell is a 400 × 320 pixel image, and
`DEFAULT_CELL` is used when `CSI 16t` did not answer.

**Emission point.** Writing text over a sixel image ERASES the image pixels — the glyph
cells overwrite the band of the text grid the image occupies — so the encoded payload is
emitted as its own string, **after** the text body of the same frame and **inside** the
existing synchronized-output block, re-emitted beside the body on **every frame that
writes a body** in the one `stdout.write` per frame (`redraw()` builds
`clearFirst ? ANSI.clear : ""` + `ANSI.home` + `ANSI.syncOn` + `body` + `overlay` +
`ANSI.syncOff`). What is *not* rebuilt every tick is the image itself: see "Encode
cadence" below. It is never concatenated into a rendered `lines[i]` string and never
wrapped by a render helper: the overlay is a separate string beside the frame, not a new
field of it.

**Encode cadence.** The overlay is **encoded at most once per
`OVERLAY_MIN_REFRESH_MS` (250 ms, ~4 fps)** — `src/tui.ts` exports `OVERLAY_MIN_REFRESH_MS`,
`TICK_MS` (100 ms, unchanged), `FrameWriteState` and the pure per-frame decision
`frameTickPlan(last, body, width, height, clearFirst, now, lastOverlayAt,
overlayMinRefreshMs) -> { reencodeOverlay, write: "none" | "overlay" | "full" }`. Between
encodes the last payload is re-sent **unchanged**, because the body write must never leave
the map pane blank. `renderFrame` still runs and `state.tick` still advances on **every**
`TICK_MS` tick — there is no idle gate (the animations read `state.tick`
unconditionally), so the redrawn body is not skipped and there is **no byte-volume
reduction**; the saving is CPU in the encoder. A frame whose padded text body is
byte-identical to what is already on screen writes nothing (`"none"`); when the cadence is
due it writes only the image (`"overlay"`, CUP + payload, no home and no body);
`clearFirst`, the first frame and a terminal size change force a full write and a fresh
encode. The price is that a pixel image may lag the text by up to ~250 ms, by design.

**Fallback guarantee.** On a terminal that did not advertise capability the frame is
byte-identical to today's text frame: the overlay is the empty string, no escape
sequence is produced, and no probe byte ever reaches the output.

**Teardown.** Nothing new is needed and nothing new was added: the image is written into
the alternate-screen text buffer, so the existing cleanup path — alternate screen off,
reset, cursor shown — is what takes it off the screen. The mechanism details are in the
notes under "Status" below.

One residual risk worth stating: the kitty placement is emitted as `a=T,f=24,s=<w>,v=<h>,m=<0|1>`
with **no `i=` image id**, so on a terminal that tracks such placements independently of the
text grid the image is not tied to the alternate-screen buffer by an id, and no image
delete (`a=d`) is emitted anywhere. Leaving the alternate screen therefore certainly
removes a sixel (its pixels are text-grid cells); for kitty and iTerm2 it is unverified.

**Status — what is landed and what is not.** Everything in this contract is now in the
tree and wired.

- `src/graphics.ts` — the pure library: detection, the three encoders, the rasterizer, the
  quantiser. Still live and still green-tested; `src/tui.ts` is its only importer.
- **`src/mapgfx.ts` no longer exists** — the pixel renderer for the agent map was deleted
  together with the radial canvas it painted, and `test/mapgfx.test.ts` went with it. The
  AGENT MAP is the plain-CLI boxed genealogy chart (`src/mapview.ts`). The overlay plumbing left in
  `src/tui.ts` (`MapOverlayRenderer`, `setMapOverlayRenderer`, `graphicsOverlayFor`,
  `currentGraphicsCap`, `setGraphicsCap`, `OVERLAY_MIN_REFRESH_MS`, `frameTickPlan`) is
  **inert**: `mapOverlayRenderer` starts `null`, no `src/` module installs one, and
  `graphicsOverlayFor` returns `""` when `render` is not a function — so in production the
  overlay string is ALWAYS empty and every frame is byte-identical to the text TUI. The
  pieces are kept because tests import them.
- `src/config.ts` — `GraphicsSetting = "off" | "force" | "auto"`, `configGraphicsMode(value)`
  and `readGraphicsConfig()` back the `graphics` key in `config.json`. The key is read
  out-of-band (one narrow cast at the point of use) and is deliberately **not** a field of
  the typed `InceptionConfig`; every malformed value degrades to `undefined` → `"auto"`.
- **Precedence is env > config > auto**: `INCEPTION_GRAPHICS`, unless it resolves to
  `"auto"`, decides; otherwise the config key; otherwise the startup probe.
- **`configGraphicsMode` has a caller.** `readGraphicsConfig()` reads the raw value and
  `resolveGraphicsMode()` in `src/tui.ts` runs it through `configGraphicsMode`, so the key
  is live, not a landed-but-unwired surface.
- **`src/tui.ts` is wired for detection, not for drawing.** `probeGraphicsCapability()` runs
  at startup **before raw mode and before the alternate screen is entered**, bounded by
  `GRAPHICS_PROBE_TIMEOUT_MS` (120 ms) and finishing early once the DA1 and `CSI 16t`
  answers arrive. A non-TTY skips it and writes no query bytes. The result is stored in
  `overlayCap` and readable through `currentGraphicsCap()`, but **nothing is painted from
  it**: with no renderer installed `graphicsOverlayFor` returns `""`, so the single frame
  write is `(clearFirst ? ANSI.clear : "")` + `ANSI.home` + `ANSI.syncOn` + `body` +
  `ANSI.syncOff`. The machinery for a pixel overlay is still here and still tested —
  `graphicsOverlayFor` appends the overlay after the body inside the same synchronised
  write, `frameTickPlan` throttles re-encodes to `OVERLAY_MIN_REFRESH_MS` (250 ms) and
  re-sends the last payload unchanged in between, and a render error is swallowed so the
  text frame always survives — it just has no renderer to call.
- **Teardown needs nothing new.** The image lives in the alternate-screen text buffer and
  the existing cleanup path removes it. **No DECSDM reset is emitted because nothing sets
  mode 80** — no `ESC [ ? 80 h` appears anywhere in `src/` — and the overlay payload
  contains no cursor or mode sequence of its own: one CUP, then the encoder's stream
  (sixel `DCS … ST`, kitty `ESC _ G …` APC, iTerm2 `OSC 1337 … BEL`) and nothing else. It
  is **never anchored on the last screen row**: the map content starts at frame row 3 and
  its last row is at most `H - 3`, leaving the rule, the input line and the footer beneath.
- **Known limits, honestly.** There is **no resize re-probe**: a resize changes columns and
  rows, not the physical pixel size of a cell, so the cell stays whatever the `CSI 16t`
  reply (or `DEFAULT_CELL`, 10 × 20, when it never answered) said. Encoding the overlay was
  the most expensive thing a frame did (up to ~270 ms on a big session); it now runs at the
  `OVERLAY_MIN_REFRESH_MS` cadence — measured overlay-encode CPU in a 1.2 s window at
  160x45 is 109 ms → 46 ms idle and 468 ms → 235 ms animated. And it has **not been verified
  on real terminals** across the sixel / kitty / iTerm2 matrix; the encoders are covered
  byte-level by unit tests, not by end-to-end terminal runs.
- **Tests.** Two files cover the library: `test/graphics.test.ts` (77 tests) and
  `test/graphics-wire.test.ts` (21) — 98 in total, green, with `bun run typecheck` clean.
  `test/mapgfx.test.ts` was deleted with the module it covered; the map's own guards are
  `test/mapchart.test.ts` (75 tests — the boxed-chart geometry contract) and
  `test/family-tree.test.ts` (31 tests — the same map pinned through the renderer). Two
  loose ends worth naming: `readGraphicsConfig` has no
  test reference (the tests inject `configGraphics` and read the cap back through
  `graphicsOverlayFor`), and no test isolates the
  `width * height > MAX_PIXELS` branch inside the `dim`/`dims` guard. `currentGraphicsCap`,
  by contrast, IS covered by `test/graphics-wire.test.ts` (5 references, including the
  dedicated `currentGraphicsCap reflects what was installed` test at :271).

## Verification

Each module owner writes `test/<module>.test.ts` with fast deterministic tests (mock
servers/fake chat functions; never require network in tests). Run `bun test
test/<module>.test.ts`. Report files written, tests run, and any contract deviations.

---

## Historical implementation notes (v0.1.12 onward)

For the current map, keyboard and status bar behaviour, see the renderer and TUI sections above.

This section records the shipped design of the pending-request batches (`PENDING-v0.1.12-REQUESTS.md`).

### R1 — collapsed tool-call runs (`src/render.ts`)

- `toolRunSummary(entries, w, showTs)` builds ONE `blockLines()` row per collapsed run of
  consecutive `"tool"`-bucket entries containing **≥ 1 `tool_call` entry**:
  `⚙ N tool calls · <name> ×<n> · …` (singular `⚙ 1 tool call · read ×1`; first-seen order;
  `×` count per raw tool name,
  clamped like a single call row; `· M failed` suffix in bold fg 167 when any
  `tool_result` in the run has `ok === false`; the run stays folded).
- The run scanner lives in `renderConversationPane` and is gated on `collapsed === true`; a
  run with no `tool_call` (an orphan `tool_result`) renders its entries exactly as before,
  and `entryLines`
  (expanded mode) is untouched. The summary never enters `ENTRY_LINES_CACHE`, never reads
  `state.tick`, and is deterministic for a deep-cloned state. Tests: `test/render.test.ts`
  `R1 collapsed tool-call runs …`.

### R2 — cleaner conversation frame (`src/render.ts`)

- The duplicated `(Tab: switch agent)` / `(Tab ⇄)` right-hand hint is removed from the
  conversation title row (both agent and no-agent branches); the footer keeps the single
  `Tab switch` hint.
- The `─` rubric row under the title is removed: `chrome = 1` for every `h`, so the title
  row is followed directly by transcript rows and the conversation gains one row of height.
  `slice(2, -3)` / `slice(1, -3)` body assertions still see the divider on every body row.
- **Follow-up declutter pass (v0.1.12 clean frame):**
  - The conversation transcript renders with `showTs = false` — **no per-row `HH:MM`
    gutter** (round-table rows keep their timestamps). `EntryCtx.showTs`/`blockLines`
    still support the gutter for callers/tests, but `renderConversationPane` passes false,
    freeing the 6 columns for message text.
  - **No blank separator rows between speakers**: `renderConversationPane` pushes entries
    (and folded tool summaries) directly adjacent; the `▌ ` speaker bar and speaker label
    carry the separation, so consecutive speakers are `i2 - i1 === 1` and the transcript
    holds more content per screen.
  - `sectionHeader` drops the decorative `────` fill: it draws steady `◆ <title>` on the
    left and right-aligns the dim metadata (`N agents · M links`, `N msgs` / `empty`) at
    the pane edge, dropping the metadata only when it cannot fit beside the title.
  - `renderFooter` shows only `Tab switch · ^T details · /help` on the left plus
    `send → TO` on the right; `PgUp/PgDn` and `^C quit` live in `/help` / `HELP_TEXT`.

### R3 — agent map names + animation (`src/mapview.ts`, `src/render.ts`) — historical — `mapgfx.ts` deleted

> **Superseded (v0.1.17):** `src/mapgfx.ts` and the radial canvas were deleted; the agent
> map is now the plain-CLI boxed genealogy chart in `src/mapview.ts` (a 3-row box per
> agent, root on top, one connector row between generation bands). Everything below about
> robot faces, orbit dots, halos and `mapgfx` geometry is historical and no longer in the
> tree.

> What survives of R3 in the live tree: a box carries the full agent name and the BOX is
> fitted instead (the box width adapts inside `[8, 22]` columns and the status word, the
> `[L<n>]` chip, the `⇄` marker and the status glyph are dropped in that order, with the name
> `…`-truncated only as a last resort; the whole chart is then shifted horizontally so the
> selected box stays visible), the map is steady (no shimmer, no blink, no pulse ring), and
> the only tick-driven value on a map row is the `running` status spinner glyph from
> `statusGlyph(status, tick)`. `statusColor` is static. `test/mapchart.test.ts` is the map
> geometry contract now, with `test/family-tree.test.ts` as its renderer-level companion.

- Face labels scale with width: `maxLabel = max(LABEL_MIN + 2, min(14, floor(width * 0.3)))`
  and step through caps `[maxLabel, 12, 10, 8, 6, 5, 4]` (never below `LABEL_MIN + 2` for a
  selected label so `▸` + ≥3 name chars + `…` fit). Dot labels start at `DOT_LABEL_MAX = 12`
  with ladder `[12, 10, 8, 6, 5, 4, 3]`. All collision/one-column-separation/anchor
  invariants still hold (the full label is always preferred before a shorter cap).
- Orbit bright glyphs: `orbitBrightGlyph(agentId, th, tick)` pulses cardinal dots (`o`)
  between `o` and `•` with period 4, phase from the agent-id hash, while the shared
  `orbitBlinkOn` 6-tick 3-on/3-off schedule and `∘` dim glyph are unchanged; the alphabet
  stays `{ o, ∘, • }` and the star cells stay fixed.
- `colourRoundLine`: non-selected face/hub **label** runs (`iz < 0`, `kind === "face"`)
  shimmer on a 4-value brightness ramp (layer 0 `[255,253,251,252]`; others
  `[base, base+8, base+4, base+6]` capped at 231), phase-offset by `hashStr(agentId) % 4`.
  Selected zones keep fixed bold 231 / bg 236. Robot-face boxes stay static.
- Pixel overlay (`mapgfx.ts` `drawFace`): besides the accent halo ring, a second
  `COL.accentSoft` ring expands over `mod(tick, 6) / 6` from `haloR` to `1.38 × haloR`.
  Period 6 divides the overlay's `lcm(6, 8) = 24` period, so `tick` vs `tick+24` stay
  byte-identical and the memo contract is preserved.
- *Historical tests:* `test/mapview.test.ts` `R3 — agent map shows fuller agent names` is
  gone (the map suites are now `test/mapchart.test.ts` and `test/family-tree.test.ts`).
  `test/render.test.ts` still
  carries a `describe("R3 map animation with only face nodes")` block — the block kept its
  R3 title but now asserts the steady map: a face/agent row renders as a tree row, and the
  only tick-driven value on a map row is the `running` spinner.

### R4 — calmer main pane (`src/render.ts`)

- Steady (no tick dependence): streaming cursor `▍` (`STREAM_CURSOR_COLOR = 110`, always
  drawn; the pending memo slot's cursor fields are constant), header `● connected` /
  `○ offline` (static 108 / 167), saturated slots counter (static 167), queued/error
  status colours (static 180 / 167), title `✉ N` inbox badge (static bold 180),
  `◆` brand marks in section headers and command palette (static bold 110), the
  empty-transcript splash face (static `LOGO_PINK[0]`), round-table rows including the
  newest (static 240 / 244 / 245), and row-wire `⇄` / `●` colours (static 109 / 110 — the
  dot still steps cell by cell). `BRAND_PULSE`, `breatheColor` and `CURSOR_BLINK_PERIOD`
  are removed.
- Still tick-driven: header cat face `cycleColor(tick, LOGO_PINK)` (pinned), running
  status spinner glyph (`statusGlyph`), and path wave `animPhase(tick, 8, -(col + row * 2))`.
  > **Superseded (v0.1.17):** the round-map orbit blink + colour, the link `●` pulse
  > (`DOT_PULSE`) and the R3 map animations went with `src/mapgfx.ts` and the radial
  > canvas. The live map row is steady apart from the `running` spinner.
- Tests: `test/render.test.ts` `R4 calmer main pane — fewer flashing lights`.

### R5 — prompt input caret (`src/tui.ts`, `src/render.ts`, `src/types.ts`)

- `Key` gains `left | right | home | end | delete`; `mapCsi` accepts CSI/SS3 arrows,
  Home/End (CSI + SS3 + rxvt `1~`/`4~`) and `\x1b[3~`; modified arrows and Insert stay
  dropped. `ClientState.inputCursor?: number` is a CODEPOINT index into the cleaned input
  (`undefined` = end). `inputCaretIndex`, `setInputCaret`, `moveInputCaret`,
  `insertIntoInput`, `backspaceInput`, `deleteInputAtCaret` are the pure helpers; all
  text input paths (typed text, bracketed paste, clipboard text, dictation) go through
  `insertIntoInput`, and every `state.input = ""` reset clears `inputCursor`.
- `wrapInputLines` now returns `{ text, start }` rows so `renderInputLines` draws the
  steady `█` block at the insertion point, splits the line around it, and windows the
  ≤4 rows to include the caret row (tail window when the caret is at the end).
  `cleanInput` is exported for the shared index math. `HELP_TEXT` documents
  `Left / Right / Home / End` and `Del`.
- Tests: `test/input-caret.test.ts`, `test/render.test.ts` `input caret`, `test/tui.test.ts`
  caret key/reset tests.

### R6 — built-in lossless RAG (`src/rag.ts`, `src/runtime.ts`, `src/tools.ts`, `src/daemon.ts`, `src/commands.ts`, `src/tui.ts`)

- Config `readRagConfig()`: env `INCEPTION_RAG` (off/0/false/no/none/disabled vs
  on/1/true/yes/force/enabled) > `config.json` `rag` key (boolean/string/`{ enabled }`) >
  default ON; chunkChars 200–8000 (default 1200), maxResults 1–20 (default 5).
- `recordCompaction()` archives every message in `[0, tailStart)` verbatim and durably
  (atomic append via `atomicWriteFile`) before `Runtime.compact()` replaces the history;
  `RagIndexer.pushLog()` buffers log entries in memory and flushes on an unref'd 5 s timer
  (never synchronously on `logAgent`), with `Runtime.flush()` / `shutdown()` / `ragFlush()`
  flushing too. `sanitizeForIndex` strips data URLs / long blobs and image parts become a
  placeholder; chunking is verbatim (oversize messages split without loss).
- Storage `$INCEPTION_HOME/rag/<sessionId>.jsonl` (`ragDir()`, `ragIndexPath()`,
  `appendRagChunks()` dedupe by chunk id, `loadRagChunks()` tolerates missing/corrupt lines).
- Search `searchRagChunks` / `ragSearch`: BM25 (`K1 = 1.2`, `B = 0.75`) over lowercased
  `[A-Za-z0-9_]+` tokens; if no BM25 hit, char-3-gram similarity fallback
  (`TRIGRAM_MIN_SHARED = 1`, `TRIGRAM_MIN_RATIO = 0.34`); deterministic tie-break by
  tsLast then id; `agent` matches id/name case-insensitively; `before` is an inclusive
  tsLast bound; `formatRecallResult` renders the verbatim parts with provenance.
- Wiring: BASE tool `recall(query, limit?, agent?, before?)` (also in `RESERVED_TOOLS`),
  `executeTool` `case "recall"` → `handleRecall`, `Runtime.ragSearch` / `ragFlush`,
  daemon RPC `rag.search` returning `{ ...res, text }`, slash `/recall <query>` (registry
  entry appended after `/exit`, TUI dispatch calls `rag.search` and shows the result in
  the banner; missing query → usage error).
- Tests: `test/rag.test.ts`, `test/rag-helpers.ts`, `test/tools.test.ts` base-tool array,
  `test/tui.test.ts` `/recall (R6 lossless RAG)`.

### R7 — built-in dictation (`src/dictation.ts`, `src/tui.ts`, `src/commands.ts`)

- Kill switch `INCEPTION_DICTATION` **default ON** on Windows (Ctrl+G works for everyone
  out of the box): absent/unrecognised or truthy (`1`/`on`/`true`/`yes`/`force`/`enabled`)
  keeps it on; falsy words (`0`/`off`/`false`/`no`/`none`/`disabled`) are the only way to
  turn it off (`isFalsyFlag`). Optional `INCEPTION_DICTATION_CMD` argv override replaces
  the backend and, unless explicitly disabled, also enables a custom backend on any
  platform; non-Windows with no override reports `unsupported-platform` and does nothing.
- Keys: `Ctrl+G` = byte `0x07` → `{ type: "ctrl", key: "g" }`; the two Ctrl+Tab encodings
  `\x1b[9;5u` and `\x1b[27;5;9~` (`DICTATION_CSI_ALIASES`) are accepted as aliases. Tab
  remains next-agent; the docs state plainly that Windows Terminal swallows Ctrl+Tab.
- Engine: Windows SAPI desktop via `powershell.exe -NoProfile -Sta -EncodedCommand`
  (`sapiDictationPlan()`; UTF-16LE base64 script using `System.Speech.Recognition` +
  `DictationGrammar`), bounded listen window 15 s / hard timeout 30 s; exit codes in
  `DICTATION_EXIT` map to truthful banner messages (no recogniser, no microphone, engine,
  timeout, missing). `cleanTranscript` trims/collapses whitespace, strips ANSI/control
  bytes and PowerShell CLIXML progress noise. Runner is injectable (`setDictationRunner`).
- Flow: `dictateIntoInput(host, opts)` returns before touching state when off; otherwise
  sets `host.dictating = true`, shows `DICTATION_BANNER` (`listening… speak now (Esc
  cancels)`) in the existing footer banner (no new frame row), awaits the run, and on
  success inserts the cleaned transcript at the caret via the `insert` option
  (`launchDictation` passes `insertIntoInput`), clears the banner, and calls `done` (which
  triggers a redraw). Failure sets an error banner and never inserts. Cancellation
  (`cancelDictation(host)`) bumps the generation, kills the child, clears `dictating`, and
  drops late results. Esc in `runTui` checks dictation first and breaks, leaving input and
  the agent turn alone. `/dictate` is appended to `SLASH_COMMANDS` and shares
  `launchDictation`; `HELP_TEXT` appends `Ctrl+G: dictate`.
- Tests: `test/dictation.test.ts`, `test/tui.test.ts` `/dictate (R7 built-in dictation)`.

### R8 — keep-awake while the TUI is open (`src/keepawake.ts`, `src/config.ts`, `src/tui.ts`)

- Constants: env `INCEPTION_KEEP_AWAKE`; `ES_CONTINUOUS = 0x80000000`,
  `ES_SYSTEM_REQUIRED = 0x1`, `ES_DISPLAY_REQUIRED = 0x2`, SET `0x80000003`, RELEASE
  `0x80000000`.
- Resolution `resolveKeepAwake(env, configValue, platform)`: non-win32 always false before
  any FFI; env falsy words (`0`/`off`/`no`/`none`/`false`) beat everything; env truthy
  (`1`/`on`/`yes`/`true`) beats config; config `keepAwake` via `readKeepAwakeConfig()`
  (boolean/string); default ON. FFI via `bun:ffi` `dlopen("kernel32.dll")` +
  `SetThreadExecutionState` (`keepAwakeRequest(io?)` / `keepAwakeRelease(io?)`, injectable
  `io.call`, idempotent, try/catch everything, never throws). No timer, tick, render or
  interval hook.
- Call sites: `acquireKeepAwake()` ONLY inside `runTui()` right after
  `probeGraphicsCapability()`; `releaseKeepAwake()` in `cleanup()` and the synchronous
  `process.on("exit")` handler. One-shot print and the daemon are skipped by construction.
  Per-thread request dies with the OS thread on hard kill; no helper, registry key or
  `powercfg` mutation.
- Tests: `test/keepawake.test.ts` (fake io only; never calls the real API or powercfg).

---

## OpenCode-style model system + prompt bar (follow-up after v0.1.12)

- **`src/modelpick.ts` (new, pure):**
  - Types in `src/types.ts`: `ModelPickerItem { provider; label?; model; active?; source? }`,
    `ModelPickerState { items; query; selected }`, `ActiveModelInfo { provider; model; baseUrl?; source? }`;
    optional `ClientState.modelPicker?: ModelPickerState | null` and
    `ClientState.modelInfo?: ActiveModelInfo | null` (defaults `null` in
    `createClientState`, carried across `attachSession` with the picker closed).
  - `buildModelCatalog({ providersRes, modelsRes, active, providerFilter })` merges the
    `models.list` live list (first, deduped by provider+model) with `providers.list`
    rows (configured/active/custom/cached providers only when unfiltered; an explicit
    filter includes that provider even when unconfigured; `cachedModels` then `models`
    then `defaultModel`); the active provider group is ordered first and its active
    model first; only the active provider+model pair gets `active: true`; the active
    route is added even if providers.list omits it; malformed payloads never throw.
  - `visibleModelItems(picker)` filters by whitespace-separated AND terms over
    `provider`, `label`, `model`; `clampModelPickerSelection`, `moveModelPicker`
    (wrap-around over visible rows), `setModelPickerQuery`, `appendModelPickerQuery`,
    `backspaceModelPickerQuery` (codepoint-safe), `selectedModelItem`,
    `openModelPickerState` (starts on the active row), `markActiveModel` (pure copy
    moving the active flag) are the dialog's complete logic.
- **TUI integration (`src/tui.ts`):** `applyModelInfo(state, res)` updates the badge from
  `model.get` / `providers.list.active` / `model.set` payloads and returns whether it
  changed; `refreshModelInfo(ctx)` fetches `model.get` (800 ms timeout, silent failure,
  calls `ctx.requestRedraw()` when changed) and is fired once after runTui's first
  redraw; `selectModelFromPicker(ctx, item)` sends `{ model }` on the active provider or
  `{ model, provider }` across providers, updates `state.modelInfo`, moves the picker's
  active flag, banners `model set to <model> · <provider>`, and surfaces errors as
  `model: <error>`. `/model` keeps its existing banner behaviour and now also calls
  `applyModelInfo`. `/models [provider]` opens the searchable dialog as described in the
  render.ts contract above. `DispatchContext` unchanged; `ClientState` gains the two
  optional fields.
- **Prompt bar + model dialog (`src/render.ts`):** `renderPromptTop`,
  `frameInputLines`, `composeBorder`, `boxContentRow`, `renderModelPicker`,
  `modelBadgeText`, and the boxed `renderFooter(state, W, boxed)` implement the rounded
  input box with `send → TO · provider/model` in the bottom border and the bordered
  model picker panel. `renderFrame` computes `modelPickerH` from the visible row count
  and takes it out of the body budget, suppressing the command palette while the dialog
  is open. `H < 4` / `W < 12` keeps the plain rows.
- **Daemon/runtime:** `model.set` passes optional `params.provider` to
  `runtime.setModel(params.model, params.provider)`; with a provider, non-`auto` setModel
  persists `{ provider, model }` atomically (without it, the legacy `{ model }` patch is
  kept for backward compatibility), and `auto` prefers the explicit provider.
- **Windows shell abort hardening (`src/tools.ts`, incidental):** `killProcessTree` uses
  synchronous `taskkill /PID <pid> /T /F` on Windows, and after a timeout/abort `execShell`
  drains stdout/stderr for at most 150 ms once `proc.exited` resolves instead of waiting
  for an orphaned Git Bash grandchild that inherited the pipes. This keeps timeout/abort
  paths prompt and deterministic.
- **Tests:** `test/modelpick.test.ts` (catalog construction, filtering, selection wrap,
  query edits, active flag), `test/tui.test.ts` `model picker dialog (/models)` (dispatch,
  filtering, error handling, `/model` badge sync, `selectModelFromPicker`,
  `refreshModelInfo`), `test/render.test.ts` `OpenCode-style prompt bar` and
  `OpenCode-style model picker dialog`, `test/providers-runtime.test.ts` (daemon
  `model.set { model, provider }` round-trip), plus updated dictation-default and clean
  frame tests. README documents the prompt bar and model picker under "The TUI" and
  "Model picker & prompt bar (OpenCode-style)".

---

## Composer paste tokens + softer chrome (follow-up after v0.1.13)

- **No startup placeholder bar:** `Runtime.createSession()` no longer logs the
  `Session ready in <cwd>. Talk to TO; TO delegates to layer 1 agents.` info entry — a new
  session's root transcript starts empty. Tests updated in `test/runtime.test.ts`.
- **`src/paste.ts` (new, pure):**
  - `PASTED_IMAGE_TOKEN = "[Pasted image]"`; `PASTED_TEXT_MIN_LINES = 4`,
    `PASTED_TEXT_MIN_CHARS = 280`, `PASTED_TEXT_TOKEN_RE = /\[Pasted text ~(\d+) lines?\]/g`.
  - `pastedTextLineCount(raw)` = newline count for multi-line text, else `ceil(len/80)`;
    `shouldCompressPastedText(raw)` = line count ≥ 4 or normalised length ≥ 280;
    `formatPastedTextToken(lines)` → `[Pasted text ~N lines]`;
    `sanitizePastedBlock(raw)` strips ANSI/control bytes, normalises CRLF→LF, expands
    tabs to two spaces, and KEEPS newlines for the model.
  - `expandPastedTexts(input, entries)` replaces each visible token with its stored full
    text in queue order (unknown/hand-typed tokens left literal);
    `countPastedImageTokens`, `stripPastedImageTokens` (removes all image tokens and
    tidies leftover gaps/blank lines), `removeNthPastedImageToken(input, n)` for
    `/image rm`.
- **State/types:** `PastedTextEntry { token; text; lines }`; `ClientState.pastedTexts?:
  PastedTextEntry[]` (default `[]` in `createClientState()`, cleared by every composer
  reset + `attachSession`). `ClientState.attachments` remains the path queue.
- **TUI composer (`src/tui.ts`):**
  - `insertComposerToken(state, token)` inserts at the caret with a separating space when
    adjacent to non-space text.
  - `insertPastedText(state, raw)` is shared by bracketed paste and the Ctrl+V text
    fallback: long blocks insert one `[Pasted text ~N lines]` token and append
    `{ token, text, lines }` to `state.pastedTexts`; short single-line pastes keep the
    flattening `sanitizePaste` behaviour.
  - `queueImageAttachment` keeps existing validation/cap/banner behavior and, for each
    newly queued (non-duplicate) path, inserts `[Pasted image]` via
    `insertComposerToken`. So `/image <path>`, `/paste`, Ctrl+V image and a bracketed
    pasted image path all show the inline token; `/image rm` removes the token at the
    removed queue index, `/image clear` strips all inline tokens from the input.
  - `clearComposer` (Ctrl+U) also clears `pastedTexts`; Esc clearing the input clears
    `pastedTexts`; palette completion clears them; `/models` clears the composer.
  - `submitInput`: captures/clears `pastedTexts`; slash commands use the raw line; normal
    prompts compute `surfaceText = attachments.length ? stripPastedImageTokens(text) :
    text`, `displayText = surfaceText.trim()`, `promptText = expandPastedTexts(
    surfaceText, pastedEntries).trim()`. `params = { sessionId, text: promptText }` plus
    `displayText` only when `displayText !== promptText` (i.e. a compressed paste
    expanded) and `images: [...attachments]` only when images are queued. An image-only
    token prompt sends `text: ""` + images; normal prompts keep byte-identical
    `{ sessionId, text }` params.
  - `daemon.ts` `session.prompt` forwards optional `params.displayText` as the 4th arg of
    `runtime.prompt(sessionId, text, images, displayText)`. `Runtime.prompt` uses
    `displayText` (when non-empty) for the title and logged user `LogEntry.text` while
    queuing `body` (full expanded text) in `pendingUser` for the model.
- **Render fallback strip (`src/render.ts`, historically also `src/mapgfx.ts`):**
  > **Superseded (v0.1.17):** `src/mapgfx.ts` and the radial canvas were deleted; the agent
  > map is now the plain-CLI boxed genealogy chart in `src/mapview.ts`. The
  > `mapgfx.attachRows` mirror described below is historical and no longer in the tree.
  - `renderAttachmentsLine` slices off `min(queued.length, countPastedImageTokens(
    state.input))` leading attachments; if none remain it returns null, so inline-token
    images render no `📎` strip. Leftover/unrepresented paths still get the strip.
  - *Historical:* `mapgfx.attachRows` mirrored the same rule (`valid.length > inlineTokens
    ? 1 : 0`) so the pixel-map geometry matched the text frame. Gone with the module.
- **Softer whole-UI chrome (`src/render.ts`):**
  - `renderHeader` reuses `composeBorder` as a rounded top bar `╭ ≽^•⩊•^≼ INCEPTION · … ───
    ● connected ╮`, no `bg(236)` fill; muted slate colors (INCEPTION bold 110, sid 250,
    title 252, counters muted, connection non-bold 108/167). Fit falls back through
    drop-title, then (below 76 cols) drop-connection so the left tokens truncate last
    from the tail.
  - `renderCommandPalette` restyled as a bordered dialog matching the model picker:
    `composeBorder` top row `╭─ ◆ COMMANDS ─────╮`, `boxContentRow` item rows with
    `▸` selection + `bg(236)` highlight, dim-italic empty row, bottom `composeBorder`
    hints with right-aligned count. `renderFrame` computes `paletteH = min(2 +
    items.length, max(4, min(12, H - chromeH - inputH - attachH - 2)))`.
  - Prompt bar/model picker/borders all share the same slate palette (`fg(238)` borders,
    `fg(242)` hints, `fg(110)` accents, `bg(236)` selection) for a consistent soft look.
- **Tests:** `test/paste.test.ts` (thresholds, token format, sanitize/expand, image token
  count/strip/remove), `test/tui.test.ts` `composer paste compression and image tokens`
  (insertPastedText, submit expansion + displayText, Ctrl+V long text, inline image
  tokens + caret spacing, image-only prompt, `/image` token sync, clearComposer),
  `test/render.test.ts` `pasted text and image tokens in the prompt bar` + `softer chrome
  (rounded header + palette)`, updated header/runtime/ctrlV expectations. README adds
  "Pasting into the prompt" and documents the soft rounded header + palette; `docs/SPEC.md`
  contract sections above are updated.

---

## OpenCode Go provider support (follow-up after v0.1.14)

- **`src/providers.ts`:** `PROVIDER_PRESETS` gains a 30th built-in preset, `opencode-go`
  (`label: "OpenCode Go"`), placed with the hosted providers before `openkodo`:
  - `baseUrl: "https://opencode.ai/inference/go/openai/v1"` (chat endpoint resolves to
    `https://opencode.ai/inference/go/openai/v1/chat/completions`, and `<base>/models`
    serves the Go model list);
  - `envKeys: ["OPENCODE_API_KEY"]`, `docs: "https://opencode.ai/docs/console/go/"`;
  - `defaultModel: "deepseek-v4.1-flash"` with a static chat-only `models` catalog
    (`deepseek-v4.1-flash`, `deepseek-v4-pro`, `glm-5.3`, `glm-5.3-flash`, `grok-4.7`,
    `gpt-5.6-luna`, `gpt-6-luna`, `claude-haiku-5-5`, `kimi-k3`, `kimi-k3.1-pro`,
    `mimo-v2.6-flash`, `mimo-v2.6-pro`, `minimax-m3`, `minimax-m3.1-flash`, `minimax-m4`,
    `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-plus`, `qwen4-max`, `gemini-4-argon`,
    `glm-5.4`, `longcat-2.5`, `hy4`, `hy4-flash`, `step-5`, `muse-ember-1.1`,
    `deepseek-v4.1-flash-fast`, `glm-5.3-fast`, `kimi-k3.1-pro-fast`,
    `iceman-contributor-free`, `beam-contributor`, `subq-savant-1.4-free`); decision
    and embedding models are excluded; live detection/caching and `--model auto` still
    work as for every preset;
  - `sessionHeader: "x-opencode-session"` on `ProviderPreset` (optional field) so the
    runtime knows the Go gateway requires a stable per-session id.
  - `detectModels()` now also sends `User-Agent: inception/<VERSION>` by default (custom
    `headers` still win).
- **`src/runtime.ts`:** new private `chatHeaders(provider, sessionId)` merges
  `provider.headers` and, when the resolved provider's preset declares a `sessionHeader`
  not already present (case-insensitive in configured headers), adds
  `<sessionHeader>: <sessionId>`. Both `runLoop` and `summarizePrefix` use it, so every
  OpenCode Go request (including compaction summaries and later turns/restarts of the
  same session) carries the same `x-opencode-session` value equal to the Inception session
  id; a user-supplied header of that name is respected.
- **`src/llm.ts`:** `streamChat` adds default `User-Agent: inception/${VERSION}` to every
  chat request (before `opts.headers`, so explicit custom headers can override); auth is
  the existing `Authorization: Bearer <OPENCODE_API_KEY>`.
- **`src/modelpick.ts`:** comment count updated from 29 to 30 presets.
- **Tests:** `test/providers.test.ts` (preset fields/default model/sessionHeader/catalog,
  hosted ordering before `openkodo`, `OPENCODE_API_KEY` auto-selection to `opencode-go`),
  `test/providers-runtime.test.ts` new `OpenCode Go chat requests` suite (`providers.use`
  default model + `OPENCODE_API_KEY`; real `streamChat` against a local mock: Bearer auth,
  `User-Agent: inception/<VERSION>`, `x-opencode-session` equal to the session id and
  stable across two turns, default model `deepseek-v4.1-flash`), `test/llm.test.ts`
  (`User-Agent` on streamed chat requests).
  `README.md` lists `opencode-go` among built-in providers and adds an "OpenCode Go"
  subsection; this section documents the contract.

---

## Clean header + complete outer frame (follow-up after v0.1.14)

- **Clean top bar (`src/render.ts` `renderHeader`):** the header is now only
  `╭ ≽^•⩊•^≼ INCEPTION · <title> ─── ● connected ╮` (or `○ offline`). The session id,
  `slots r/m`, `queued q` and `agents n` tokens are gone from the top bar; total counts
  stay in the panes (map header/`/providers`). Title truncation is 40 cols; fit drops the
  title first, then the connection, then truncates the brand last. No background fill.
- **Complete outer frame (`src/render.ts`):** for `boxedPrompt` (`H >= 4 && W >= 12`) the
  header's rounded top corners continue into `│` side rails at columns 0 and W-1 on every
  body row, attach row, dialog row and input row. Body interior width is `innerW = W - 2`;
  the split uses `leftW = max(1, floor(W * 0.66) - 2)` and
  `rightW = innerW - 1 - leftW` so the right pane keeps its historical width and the
  two frame columns come out of the conversation pane (`divider` at column `1 + leftW`).
  `frameBodyRow(line, W)` wraps a width-(W-2) line in `│` rails; `frameInsetRow(line, W)`
  wraps a width-(W-4) dialog row as `│ ` + line + ` │`.
- **T-connector prompt border:** `renderPromptTop(W, splitCol?)` returns
  `├` + `─`×(W−2) + `┤` (with `┴` at the pane-divider column in the wide split layout),
  joining the side rails to the prompt box; the input rows (`│ > … │`) and bottom border
  (`╰─ … ─╯`) close the same frame. `H === 4` uses the same T-border with no body rows;
  `H < 4` or `W < 12` keeps the legacy unframed rows.
- **Pane-divider junctions:** `paneSplit(W, boxedPrompt)` is shared by the body and the
  borders. In the wide non-fullscreen split, `renderHeader` / `composeBorder` put `┬` at
  `dividerCol` on the top header border (only when that column is in the border fill, so
  text is never overwritten) and `renderPromptTop` puts `┴` at the same column on the
  prompt top border, seating the vertical conversation/map divider between both
  horizontal rules.
- **Dialogs & attach row:** command palette and model picker render at `W - 4` and are
  wrapped by `frameInsetRow`, so outer rails stay continuous around them
  (`│ ╭─ ◆ COMMANDS ─…╮ │`); the optional attachment strip renders at `innerW` and is
  wrapped by `frameBodyRow`.
- **`src/mapgfx.ts` geometry mirror (historical):**
  > **Superseded (v0.1.17):** `src/mapgfx.ts` and the radial canvas were deleted; the agent
  > map is now the plain-CLI boxed genealogy chart in `src/mapview.ts`. Everything below
  > about `mapPaneGeometry` and `test/mapgfx.test.ts` is historical and no longer in the
  > tree.
  `mapPaneGeometry` used the framed interior: `framed = W >= 12`, `interiorW = W - 2`,
  `interiorCol0 = 1`, fullscreen/stacked `col = 2`, split `leftW = floor(W * 0.66) - 2`,
  `col = interiorCol0 + leftW + 2` (1-based), `paneW = interiorW - 1 - leftW`. The
  full-screen map still draws into that same framed interior (`col = 2`, `paneW =
  interiorW - 1`), now asserted from `test/render.test.ts`. `paletteRows` also matches the
  current bordered palette height (`2 + items`, clamped 4..12) and suppresses the palette
  while `modelPicker` is open.
- **Narrow-pane preservation:** the empty-transcript/no-agent placeholder drops its
  two-space indent when the pane is too narrow, so `No transcript yet.` / `No agent
  selected.` stay whole at 20x10 inside the frame.
- **Tests:** `test/render.test.ts` helper `frameGeo(width)` drives left/right pane
  slicing and divider positions; updated header assertions (clean title/connection, no
  counters/session id), frame rails/T-border prompt assertions, pane-divider `┬`/`┴`
  junction assertions (and absence in fullscreen), inset palette/model picker markers,
  full-screen interior geometry, narrow-stack placeholder checks;
  *historical:* `test/mapgfx.test.ts` fullscreen geometry expected the frame interior
  (`W - 2`, col 2) — that file was deleted with the module;
  `test/command-palette.test.ts` passes unchanged with the inset dialog. README and this
  section document the new layout.
