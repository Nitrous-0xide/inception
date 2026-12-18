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
- `src/tree.ts` — `buildTree`, `renderTreeRows`, `treeText`, `getAncestors`,
  `getDescendants`, `isDescendant`, `findLayer1Ancestor`, `statusGlyph`.
- `src/markdown.ts` — `markdownLines`, `markdownToPlain`, `MdSeg`: Markdown → styled
  terminal lines (headings, bold, italic, inline code, fenced code blocks, bullet and
  ordered lists, blockquotes, horizontal rules, links, strikethrough).
- `src/mapview.ts` — `renderAgentMap`, `mapRowText`, `mapLinkCount`, `MapRow`, `MapSpan`:
  pure layout of the AGENT MAP rows (hierarchy + inline link connectors `══●══⇄══`,
  animated dot, peer name, message preview). The module-private `visibleAgents` /
  `visibleLinks` filter both entry points (`renderAgentMap`, `renderRoundMap`) to live
  work: TO is always shown; any other agent only while it is `running` / `queued` /
  `error`, plus the currently selected agent while `idle`; `idle` (unselected) and
  `cancelled` (dismissed agents stay in the snapshot) are hidden, cancelled winning
  over selected; any link touching a hidden agent is dropped.
- `docs/SPEC.md` — this file.

Read these before coding. Every module imports types from `./types` (relative paths).
Use Bun APIs where helpful. No external runtime dependencies.

## File ownership (for parallel build)

- `src/llm.ts` (owner: llm agent)
- `src/store.ts` (owner: store agent)
- `src/library.ts` + `src/prompts.ts` (owner: library agent)
- `src/protocol.ts` (owner: protocol agent)
- `src/render.ts` (owner: render agent)
- `src/markdown.ts` + `src/mapview.ts` (owner: render agent)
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
export class Store {
  constructor(opts?: { persist?: boolean; debounceMs?: number });
  listSessionIds(): string[];
  loadSession(id: string): PersistedSession | null;
  loadAll(): PersistedSession[];
  saveSession(session: PersistedSession): void;      // debounced atomic write
  saveSessionNow(session: PersistedSession): void;   // immediate atomic write
  flush(): Promise<void>;
  deleteSession(id: string): void;
}
```

Uses `getPaths()` dynamically (so `INCEPTION_HOME` override works). Writes
`<sessionsDir>/<id>.json` atomically (tmp + rename, mkdir -p). Debounce ~250ms per
session. Corrupt files are ignored by `loadSession`/`loadAll`. No-op when
`persist:false`. Validate session ids (no path traversal).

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

- Header (1 line, inverse/colored bar): ` INCEPTION · session <id> · <title> · slots
  <running>/<max> · queued <q> · agents <total> ` (colors).
- Body: left conversation pane + divider `│` + right map pane (width split ~66% / 34%
  for wide terminals; on narrow terminals width < 30 stacks the map pane above the
  conversation instead; must never throw at 60x15 or 40x10).
- Left = conversation of `state.selectedAgentId`: title line with agent name, layer,
  status glyph, `(Tab: switch agent)` (replaced by a `⌄ collapsed (Ctrl+T)` hint while
  `state.collapsed`); then log entries from `state.logs[id]`
  (types: user, assistant, tool_call, tool_result, info, error, message_in,
  message_out) with colors/icons. Every user / assistant / message_in / message_out
  entry opens with a speaker label (`YOU` in caps; otherwise the agent, sender or recipient
  name as-is — the `←` / `→` arrows are kept) and carries a two-column speaker
  bar `▌ ` on ALL of its lines, including wrapped continuations (magenta 213 for you,
  cyan 51 for agent output, green 114 incoming, blue 75 outgoing); tool_call /
  tool_result / info / error rows stay bar-less (icons `⚙`, `↳`/`✗`, `·`, `✕`). One blank
  line separates consecutive entries of different speakers (buckets user / agent /
  tool / meta); entries of the same speaker stay tight. `assistant` bodies — and the
  streaming `pending.content` — are rendered as styled Markdown via `markdownLines()`
  (`src/markdown.ts`): headings, bold, italic, inline code, fenced code blocks, bullet
  and ordered lists, blockquotes, horizontal rules, links. Live pending stream from
  `state.pending[id]` (reasoning shown dim italic as `… thinking: ...`, content
  appended with cursor `▍`). When `state.collapsed` is true (Ctrl+T), reasoning folds
  to a single `… thinking (N chars)` line and tool_call / tool_result rows are capped at
  one line each (their `⚙`/`↳` prefixes stay). A `user` entry carrying `images` (file
  paths) closes its `▌ ` block with one dim `🖼 N images: a.png, b.jpg` line — same
  speaker bar, same continuation indent, truncated to the pane width. Honor
  `state.scrollOffset` lines up from bottom; show scroll indicator when > 0.
- Right top = **AGENT MAP** (`◆ AGENT MAP`, the single section that replaces the old AGENT
  TREE + LIVE LINKS pair): rows from `renderAgentMap()` (`src/mapview.ts`), built on
  `renderTreeRows` with `showTask: true`, `tick: state.tick` and `talkingPeers` derived
  from `state.links` (both directions); color by layer (L0 magenta bold 213, L1 cyan 51,
  L2 green 114, L3 yellow 220, L4 purple 141, L5+ blue 75); selected agent row
  highlighted (`▸ ` marker + bg 236/bold); rows with an active link highlighted (bg 235).
  Each active link (in `state.links` order) is drawn inline on its sender's row as a
  connector `══●══⇄══` with a dot animated toward the receiver (use `state.tick` and
  `link.lastFrom`), followed by the peer's `Name[L2]` and the message
  `"preview"` — the connector never leaves the sender's own row: on a narrow pane it
  degrades in place (dropped preview, shorter wire, clipped peer label, dropped layer
  chip). Extra links from the same sender each get a continuation row under that node.
  If more rows than fit, window so the selected row is visible. Only VISIBLE agents and
  links are drawn: `renderRightPane` applies the live-work filter itself and `mapview`
  (`visibleAgents` / `visibleLinks`) re-applies the same rule in `renderAgentMap` /
  `renderRoundMap`. TO always; other agents only while `running` / `queued` / `error`,
  or while selected and not cancelled; `cancelled` never, even when selected; a link
  touching a hidden agent is dropped. The section header counts what is drawn
  (`N agents · N links` of the visible agents and surviving links), while the top
  session header still counts every agent in the session (`slots.totalAgents` — idle
  and cancelled included).
- Right bottom = **ROUND TABLE** (`◆ ROUND TABLE`, below the agent map, bottom-anchored):
  recent `state.wire` entries `HH:MM A[L1] → B[L2]: preview`, newest at bottom, fit
  remaining rows.
- Bottom: horizontal rule, input line `> <state.input>█` (cursor block) wrapped across up
  to 4 lines and tail-windowed so the caret stays visible, footer with
  key help and `send → TO`. When `state.attachments` is non-empty one extra row
  `📎 N attached: a.png, b.jpg  (Ctrl+U clears)` is drawn directly above the input rule
  and paid for out of the body budget, so the frame stays exactly `height` lines. Show
  `state.banner.text` prominently (colored by level) in place of / next to footer when
  present. Show disconnected state if
  `!state.connected`.
- Use sensible 256-color styling; reset at line ends. No `Date.now()` dependence for
  determinism except static formatting of timestamps already in entries.

### src/tui.ts

```ts
export interface TuiOptions { sessionId: string; client: RpcClient; initial: SessionSnapshot; }
export async function runTui(opts: TuiOptions): Promise<void>;
export function createClientState(snapshot: SessionSnapshot): ClientState;
export function applyEvent(state: ClientState, ev: { event: string; sessionId?: string; data: any }): boolean;
```

Implements the interactive terminal UI: raw mode stdin, alternate screen, hide cursor,
`renderFrame` redraw at ~10fps (animation `tick`), resize handling, clean restore on
exit. Keyboard: printable chars → input; Enter sends: `/` commands handled locally —
`/maxagents [N]`, `/model [id|auto]` (bare `/model` shows the active provider/model and
lists up to 5 model ids from the active provider via `models.list`, then `… (+N more)`;
`/model <id>` / `/model auto` switch the model), `/models [provider]`, `/providers`,
`/image <path|clear>` (alias `/img`), `/cleanup`, `/help`, `/cancel <name>`,
`/sessions`, `/select <name>`, `/quit`, `/exit`; other text →
`client.call("session.prompt", { sessionId, text, images? })` (send `images` only when
`state.attachments` is non-empty, so a plain prompt's params stay `{ sessionId, text }`);
clear input, select TO, scroll bottom. Backspace, Ctrl+U, Esc (clear input), Tab /
Shift-Tab and Up/Down (when input empty) cycle selected agent (tree order via
`renderTreeRows`), PgUp/PgDn scroll transcript, Ctrl+T toggles `state.collapsed`
(folds reasoning and
tool_call / tool_result rows to single lines), Ctrl+C exits (detaches; daemon keeps
running), Ctrl+L
redraw. `applyEvent` mutates state (`agent.update`, `agent.log`, `agent.delta`,
`agent.delta_end`, `message`, `slots`, `maxagents`, `session.update`, `notice`),
ignores other sessions' session-scoped events, updates links (`LinkState`, pair key =
sorted ids joined by `|`, TTL 12s pruned by the tick loop), pending streams, and
returns true when a redraw is needed. Catch RPC errors and show in `state.banner`.

`HELP_TEXT` (shown by `/help`) lists `/image` and `/cleanup` in its command run
(`/image /maxagents /model /models /providers /cleanup /cancel /sessions /select /help
/quit`) and reads `Ctrl+U: clear input + images` on the key line.

`/cleanup` → `client.call("wire.clear", { sessionId })`, expecting `{ ok, cleared }`;
on success it resets the local round-table view (`state.wire = []`, `state.links = {}`)
and shows the info banner `cleared the round table (N messages)`, on failure
`cleanup: <msg>`. `/image` (alias `/img`) owns `state.attachments`: at most
`MAX_ATTACHMENTS = 4` paths, `png|jpg|jpeg|gif|webp`, ≤ 5 MB, the file must exist, paths
resolved against the session cwd with `~` expansion (`checkImagePath` / `resolveImagePath`).
Bare `/image` lists the queue (`attachments (none) — usage: /image <path>` or
`attachments (N): a.png, b.jpg`), `/image <path>` queues one, `/image rm <path>` drops
one, `/image clear` (also `-`, `remove`, `detach`) drops them all.
`pendingAttachments(state)` feeds the prompt's `images` array and is cleared once the
prompt is accepted (kept on failure); `Ctrl+U` (`clearComposer`) clears input, palette
and attachments, and an image-only prompt (no text) is allowed.

### src/daemon.ts + src/print.ts

`daemon.ts`: exports `startDaemon(opts?: { runtime?: InceptionRuntime; socketPath?: string })
: Promise<{ runtime: InceptionRuntime; server: RpcServer; stop: () => Promise<void> }>`
and runs when `import.meta.main`. Methods to handle (delegate to runtime; wrap errors):
`ping`, `session.create`, `session.list`, `session.attach`, `session.prompt`,
`agent.cancel`, `session.delete`, `wire.clear`, `maxagents.get`, `maxagents.set`,
`daemon.stop`. `session.prompt` accepts an optional `images: string[]` (local file
paths) and may omit `text` for an image-only prompt — it forwards to
`runtime.prompt(sessionId, text, params.images)`. `wire.clear` takes `{ sessionId }` and
returns `{ ok, cleared }` from `runtime.clearWire`.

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
  prompt(sessionId: string, text: string, images?: string[]): Promise<{ ok: boolean; error?: string }>;
  cancelAgent(sessionId: string, target: string, subtree?: boolean): Promise<{ ok: boolean; cancelled?: string[]; error?: string }>;
  deleteSession(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  clearWire(sessionId: string): Promise<{ ok: boolean; cleared: number }>;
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

## Verification

Each module owner writes `test/<module>.test.ts` with fast deterministic tests (mock
servers/fake chat functions; never require network in tests). Run `bun test
test/<module>.test.ts`. Report files written, tests run, and any contract deviations.
