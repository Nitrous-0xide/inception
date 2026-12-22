# INCEPTION reference

> The root [README](../README.md) is the project showcase. Browse the [documentation index](README.md) for the rest of the project notes. This page keeps the complete operator and implementation reference in one place.

**Layered, autonomous, high-concurrency CLI agent harness** — Bun/TypeScript, zero runtime dependencies.

INCEPTION runs a live family tree of LLM agents that work in parallel on your machine. You talk to **TO** (**The Orchestrator**, layer 0). TO delegates to layer 1 agents, they spawn layer 2 agents, and so on — with no depth limit. Agents run autonomously in a background daemon, keep working after you close the UI, and coordinate through a shared round table.

> Terminology: **TO** is the layer 0 orchestrator. Children are **layer N agents** (or lower-layer agents) — never "subagents". A **session** is one independent conversation tree rooted at a TO agent.

---

## Architecture

```
┌────────────┐   Unix socket / TCP (NDJSON) ┌──────────────────────────────┐
│ CLI / TUI  │ ◄──────────────────────────► │  inception daemon            │
│ (client)   │    calls + broadcast events  │  • runtime & agent graph     │
└────────────┘                              │  • LLM loop / tools          │
                                            │  • global slot scheduler     │
                                            │  • persistence (sessions)    │
                                            └──────────────┬───────────────┘
                                                           │
                                       $INCEPTION_HOME/sessions/<id>.json
                                       $INCEPTION_HOME/prompts|skills|tools
```

- **The daemon** (`src/daemon.ts`) owns all runtime state: agents, sessions, the global concurrency cap, provider selection, persistence, and LLM calls. It exposes newline-delimited JSON RPC over a **Unix socket** on POSIX (`$INCEPTION_HOME/daemon.sock`) or a **loopback TCP listener with a random auth token** on Windows; both write a discovery file `$INCEPTION_HOME/daemon.json` (mode 0600; `INCEPTION_TRANSPORT=tcp` forces TCP on POSIX). Runtime events (`agent.update`, `agent.log`, `agent.delta`, `message`, `slots`, …) are broadcast to every connected client.
- **CLI / TUI** (`src/cli.ts`, `src/tui.ts`, `src/render.ts`) is a thin client. It auto-starts the daemon when needed, then attaches over the discovered endpoint. Closing the UI (`Ctrl+C`, `/quit`) only detaches — agents keep running, messages keep flowing, and results are persisted.
- **Persistence** (`src/store.ts`) atomically writes each session (agents, transcripts, inboxes, wire traffic) to `$INCEPTION_HOME/sessions/<id>.json`. The root transcript is complete, but a **cancelled** non-root agent keeps only a bounded tail on disk (its last 20 log entries and ~8 messages) — a cancelled agent can never run again. On daemon restart, sessions are reloaded; agents that were running/queued are restored as idle.
- **Idle lifecycle:** the daemon exits on its own after 15 minutes with no connected clients and no running or queued agents.

Source layout:

| Path | Role |
| --- | --- |
| `src/cli.ts` | argument parsing, daemon auto-start, TUI / print / daemon / maxagents / sessions / providers / models commands |
| `src/daemon.ts`, `src/protocol.ts`, `src/endpoint.ts` | RPC server/client (Unix socket or authenticated loopback TCP), endpoint discovery, daemon lifecycle |
| `src/providers.ts` | built-in provider presets (30), custom provider routes, auto model detection (`/models` + `/v1` probing), model cache, provider resolution |
| `src/runtime.ts` | agent graph, scheduler, messaging rules, agent loop, tool dispatch, persistence hooks |
| `src/tools.ts`, `src/library.ts`, `src/prompts.ts` | built-in/custom tools, skills, prompt MD files, system prompt composition |
| `src/llm.ts` | OpenAI-compatible streaming client (SSE, tool calls, retries/backoff), multimodal user content (`buildUserContent`: text + base64 `image_url` parts) |
| `src/tui.ts`, `src/render.ts`, `src/markdown.ts`, `src/mapview.ts`, `src/logo.ts`, `src/tree.ts`, `src/format.ts` | interactive TUI, deterministic ANSI frame renderer, Markdown → styled lines, agent-map rows, the ASCII cat logo, tree helpers |
| `src/theme.ts`, `src/menu.ts`, `src/borderfx.ts` | colour theme registry (7 palettes of render roles), the shared rounded dialog/menu component every overlay draws with, the working-state border animation |
| `src/graphics.ts` | pure terminal-graphics library: capability detection (DA1 / `CSI 16t` / kitty reply), sixel, kitty and iTerm2 encoders, the anti-aliased rasteriser and the 256-colour quantiser |
| `src/store.ts`, `src/config.ts`, `src/fsutil.ts`, `src/print.ts`, `src/types.ts` | persistence, paths/config, atomic cross-platform file writes, one-shot print mode, shared types |

---

## Install (prebuilt binaries — no Bun required)

Standalone binaries for **Linux** and **Windows** (x86_64 + arm64) are attached to every [GitHub Release](https://github.com/Nitrous-0xide/inception/releases). The installers download the right binary, verify its SHA-256 checksum, install it system-wide, and add `inception` to `PATH` so it works from any shell.

### Linux

```sh
curl -fsSL https://github.com/Nitrous-0xide/inception/releases/latest/download/install.sh | sudo sh
```

- Installs `/usr/local/bin/inception` (plus a `/usr/bin/inception` symlink so even minimal `PATH`s find it).
- Detects `x86_64` → `inception-linux-x64`, `aarch64` → `inception-linux-arm64`.
- Optional env overrides: `INCEPTION_VERSION=v0.1.9`, `INCEPTION_INSTALL_DIR=~/.local/bin` (no sudo needed if writable), `INCEPTION_RELEASE_URL=...`.

### Windows (PowerShell 5.1+)

```powershell
irm https://github.com/Nitrous-0xide/inception/releases/latest/download/install.ps1 | iex
```

- In an **Administrator** PowerShell (or with `-Machine`): installs `%ProgramFiles%\Inception\inception.exe` and adds it to the Machine `PATH` for all users.
- Otherwise: installs per-user to `%LOCALAPPDATA%\Programs\Inception\inception.exe` and adds it to the User `PATH` — no admin prompt.
- Detects ARM64 vs x64 (`inception-windows-arm64.exe` / `inception-windows-x64.exe`), verifies SHA-256, and works from PowerShell, `cmd.exe`, Git Bash, and Windows Terminal. Open a new shell after installing, then run `inception`.
- Options when called as a script: `-Version v0.1.0`, `-User`, `-Machine`, `-InstallDir <dir>`, `-NoVerify`.

### Auto-update

Installed standalone binaries **check for a newer release on every start** and update themselves automatically:

1. Ask `https://github.com/Nitrous-0xide/inception/releases/latest` for the latest release tag (GitHub API fallback; silent, ~2.5s timeout, fail-open when offline).
2. If the tag is newer than the embedded version, download the matching asset for your OS/arch and verify its **SHA-256** against the release `SHA256SUMS` (missing/mismatched checksum aborts the update).
3. Atomically replace the binary:
   - If the executable's directory is writable (e.g. `~/.local/bin` or a per-user Windows install), it replaces itself in place (POSIX `rename`; Windows rename-old + rename-new).
   - If the install directory is not writable (e.g. system-wide `/usr/local/bin` or `Program Files` installed by root/admin), the update is stored in `$INCEPTION_HOME/bin/inception[.exe]` with a `.version` sidecar and executed from there on this and all future starts — the original system binary stays untouched and re-execs the cached update.
4. Re-executes the new binary with the same arguments. If an older daemon is running with **no active agents**, it is stopped first so the updated daemon starts; a daemon with running/queued agents is left alone so autonomous work is never interrupted.
5. Prints `inception: updated to vX.Y.Z — restarting` to stderr only when a new binary was downloaded/installed; up-to-date starts are silent.
6. While the asset downloads, one live progress line goes to **stderr** (never stdout, which would corrupt `-p` print mode and the TUI): `inception: downloading vX.Y.Z — 42% [██████░░░░░░░░░░] 48.1/115.8 MB`. On a TTY it is redrawn in place with `\r` at most 10×/s; when stderr is redirected only the start line, every 10% step and the final 100% line are printed. Without a `Content-Length` the bar is omitted (`inception: downloading vX.Y.Z — 48.1 MB`). It is followed by `inception: verifying checksum…`, and a failure prints `inception: update failed (<reason>)` (never suppressed).

Disable or customize with env vars: `INCEPTION_NO_UPDATE=1` (skip checks), `INCEPTION_UPDATE_BASE=<url>` (mirror/repo base), `INCEPTION_RELEASE_URL=<url>` (download base), `INCEPTION_UPDATE_TIMEOUT_MS=<ms>` (latest-check timeout), `INCEPTION_UPDATE_DEBUG=1` (diagnostics), `INCEPTION_UPDATE_QUIET=1` (silence the download-progress output; failures still print). Auto-update is skipped in development/source mode (`bun src/cli.ts`) and in the internal `--daemon` child. The internal `INCEPTION_JUST_UPDATED` guard prevents re-update loops.

### Manual download

Release assets: `inception-linux-x64`, `inception-linux-arm64`, `inception-windows-x64.exe`, `inception-windows-arm64.exe`, `install.sh`, `install.ps1`, `SHA256SUMS`.

```sh
# Linux: manual install
curl -fsSL -o inception https://github.com/Nitrous-0xide/inception/releases/latest/download/inception-linux-x64
chmod +x inception && sudo install -m 0755 inception /usr/local/bin/inception
```

After installing, verify with `inception --version` and run `inception` from any shell. The compiled binary embeds Bun and the full harness (daemon, TUI, providers, tools) — no separate runtime or Node/Bun install is required. Build releases yourself with `bash scripts/build-release.sh`.

---

## Install from source (development)

Requires [Bun](https://bun.sh). No external runtime dependencies.

```bash
cd /path/to/inception
bun install                 # dev deps only (types + type checker)
bun src/cli.ts              # or: ./bin/inception
```

`./bin/inception` is a launcher around `bun src/cli.ts "$@"`. To call it from anywhere:

```bash
ln -s "$PWD/bin/inception" ~/.local/bin/inception   # or any directory on your PATH
# then simply:
inception
```

### Windows

INCEPTION runs on Windows with [Bun for Windows](https://bun.sh) (no WSL required).

```powershell
# PowerShell
.\bin\inception.ps1
.\bin\inception.ps1 --version

# Command Prompt
bin\inception.cmd --version

# Or invoke Bun directly
bun bin\inception.mjs
bun src\cli.ts
```

- **Data directory:** `%USERPROFILE%\.inception` (same layout as `~/.inception`; override with `INCEPTION_HOME`).
- **Daemon transport:** on Windows the daemon uses a loopback TCP endpoint with an auth token and a JSON discovery file (`daemon.json`) under `%USERPROFILE%\.inception` instead of a Unix socket. This is automatic; CLI/TUI clients discover it without configuration.
- **Shell tool:** `shell` runs PowerShell by default on Windows (`powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`, with UTF-8 output encoding forced so redirected output is not mojibake). Set `INCEPTION_SHELL=cmd` for `cmd.exe`, `INCEPTION_SHELL=pwsh` for PowerShell 7+, or `INCEPTION_SHELL=bash` if Git Bash/WSL bash is on `PATH`. Idle/timed-out shell commands are killed as a process tree (`taskkill /T /F`) on Windows.
- **Custom tools:** `create_tool` supports `powershell` (`.ps1`), `python` (`.py`), and `node` (`.js`) on Windows; `bash` works only when a `bash` executable is available. Override executable lookup with `INCEPTION_POWERSHELL`, `INCEPTION_PYTHON`, `INCEPTION_NODE`, or `INCEPTION_BASH`.
- **Terminal:** use Windows Terminal (or another ANSI-capable terminal); the legacy `cmd.exe` console may render the TUI colors and box drawing incorrectly.
- **Providers:** the provider commands and preset/custom endpoints described under [Configuration & providers](#configuration--providers) work the same on Windows; API keys can come from environment variables set via `setx` or PowerShell `$env:NAME = "..."`.

### Commands

```bash
inception                       # open the TUI with a new session
inception --resume <sessionId>  # open the TUI on an existing session
inception -p "<message>"        # one-shot: ask TO, wait for completion, print result
inception maxagents [N]         # show or set the global concurrent agent cap
inception sessions              # list sessions (--json for machine output)
inception daemon [run|start|stop|status]

inception providers [list]      # list built-in + custom providers, active marker
inception providers add <name> --url <route> [--key KEY | --key-env VAR] [--model ID] [--no-detect] [--no-use]
inception providers use <name> [--model ID|auto] [--key KEY] [--url <route>]
inception providers detect --url <route> [--key KEY]     # detect models without saving
inception providers remove <name>
inception models [provider] [--refresh] [--json]         # list models for a provider
inception model [model-id|auto]                          # show or set the active model
```

Options:

| Flag | Meaning |
| --- | --- |
| `-C, --cwd <dir>` | working directory for the session (default: current dir) |
| `--title <text>` | session title (otherwise derived from the first prompt) |
| `--timeout <ms>` | print-mode timeout (default `600000`) |
| `--no-wait-agents` | print mode returns as soon as TO's turn ends, without waiting for descendants |
| `--json` | JSON output for `sessions` / `maxagents` |
| `-h, --help`, `-v, --version` | help / version |

`inception "message"` is shorthand for print mode. In print mode, TO's assistant output streams to stdout while concise tool/agent activity goes to stderr; it waits for TO and (by default) all agents in the session, and exits `0` on success or `1` on failure/timeout.

### Configuration & providers

Everything lives under `$INCEPTION_HOME` (default `~/.inception`). Override it to run isolated instances:

```bash
INCEPTION_HOME=/tmp/inception-dev ./bin/inception
```

INCEPTION works with any **OpenAI-compatible** endpoint (`POST <baseUrl>/chat/completions`). Provider settings are managed while the daemon runs — changes take effect on the next model call, no restart needed.

#### Built-in providers

30 presets ship in `src/providers.ts`: `openai`, `openrouter`, `deepseek`, `groq`, `together`, `fireworks`, `deepinfra`, `mistral`, `xai`, `perplexity`, `cerebras`, `sambanova`, `nebius`, `hyperbolic`, `novita`, `siliconflow`, `moonshot`, `zhipu`, `dashscope` (Qwen), `ark` (Volcengine), `gemini` (Google AI Studio), `github`, `huggingface`, `requesty`, `opencode-go` (OpenCode Go subscription), `openkodo`, plus local `ollama`, `lmstudio`, `llamacpp`, `vllm`. Each reads its standard API-key environment variable (e.g. `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `HF_TOKEN`/`HUGGINGFACE_TOKEN`, `OPENCODE_API_KEY`, …). Local presets need no key.

```bash
export OPENROUTER_API_KEY=...                 # auto-selected when no provider is configured
inception providers list                      # shows configured status, active marker, models
inception providers use openrouter --model auto   # auto-detect and pick a model
inception providers use openrouter --model anthropic/claude-sonnet-4
inception model                               # show active provider/model/baseUrl
inception models openrouter                   # list models (live /models, cached fallback)
inception model openai/gpt-4o-mini            # switch model id directly (no validation)
```

#### OpenCode Go

The `opencode-go` preset connects to the **OpenCode Go** subscription gateway at `https://opencode.ai/inference/go/openai/v1`, using a Console API key from `OPENCODE_API_KEY` (personal or service-account). Every Go text model is reachable through its OpenAI-compatible Chat Completions route; the preset ships a static chat catalog — default `deepseek-v4.1-flash`, plus models such as `deepseek-v4-pro`, `glm-5.3`, `grok-4.7`, `gpt-6-luna`, `claude-haiku-5-5` and `kimi-k3` — and `inception models opencode-go` refreshes the live list from `/models`. Requests identify INCEPTION with `User-Agent: inception/<version>` and automatically send a stable `x-opencode-session: <session-id>` header, which OpenCode Go uses for routing and prompt caching.

```bash
export OPENCODE_API_KEY=oc_sk_...              # auto-selected when no provider is configured
inception providers use opencode-go            # default model: deepseek-v4.1-flash
inception providers use opencode-go --model glm-5.3
inception models opencode-go                   # live /models list, cached/static fallback
```

#### Custom providers & auto model detection

Add any OpenAI-compatible API route; INCEPTION probes `<route>/models` (and `<route>/v1/models` if needed), parses OpenAI/Ollama-style model lists, picks a sensible chat model, stores the provider, and activates it:

```bash
inception providers add myapi --url https://api.example.com/v1 --key sk-...
inception providers add myapi --url https://api.example.com --key-env MY_API_KEY   # key from env
inception providers add local --url http://localhost:11434                  # bare host -> probes /models then /v1/models
inception providers add local --url http://localhost:11434 --model llama3.2 --no-detect   # add by model id only
inception providers detect --url https://api.example.com/v1 --key sk-...    # inspect without saving
inception providers remove myapi
```

- `--url` accepts a base URL, a bare host (scheme defaults to `https://`, `http://` for localhost/LAN), or a full `…/v1/chat/completions` route (normalized); version suffixes like `/v1`, `/v1beta/openai`, `/api/paas/v4`, `/api/v3`, `/compatibility/v1`, `/v3/openai` are preserved.
- With `--model <id>`, that model id is used directly and added to the provider's model list; detection still runs best-effort unless `--no-detect` is passed. If detection fails and no `--model` was given, you get a clear error telling you to pass `--model <id>`.
- Extra headers: `--header "Name: Value"` (repeatable). API keys can be stored in `config.json` (mode 0600) via `--key` or referenced from the environment via `--key-env VAR`; custom providers also check `INCEPTION_<NAME>_API_KEY` and `<NAME>_API_KEY`.
- Detected model lists are cached in `$INCEPTION_HOME/models-cache.json`; `inception models` falls back to cache/static lists with a warning when the route is unreachable.
- An explicit model id always wins over detection. `inception model <id>` sets the active model for the current provider; `inception model auto` re-detects and picks one.

#### Resolution order

1. `INCEPTION_PROVIDER` (provider name) + optional `INCEPTION_BASE_URL` / `INCEPTION_API_KEY` / `INCEPTION_MODEL` overrides
2. `provider` field in `$INCEPTION_HOME/config.json` (+ `model`, `providers.<name>` entry or built-in preset)
3. Legacy direct route: `INCEPTION_BASE_URL` / `OPENAI_BASE_URL` / `config.json` `baseUrl` + `apiKey` + `model`
4. Auto-select the first built-in provider whose env key is set (static default/cached model, or live detection if no model is known yet — then persisted to config)
5. First configured custom provider in `config.json` `providers`
6. First provider in `~/.pi/agent/models.json`
7. `~/.config/openkodo/config.json`

`config.json` is written atomically with mode `0600` when settings change. Never commit or paste real API keys into issues or docs.

Config fields: `maxAgents` (default 20, or `INCEPTION_MAX_AGENTS`), `provider`, `model`, `providers` (custom routes), legacy `baseUrl`/`apiKey`, `maxTokens`, `maxSteps` (default **unlimited** — see Limits), `defaultCwd`.

---

## How INCEPTION works

### Rules

- **You ↔ TO only.** The user talks only to TO (layer 0); TO talks only to the user.
- **TO ↔ layer 1 only.** Only layer 1 agents may exchange direct messages with TO, in both directions. TO may only `send_message` to layer 1 agents.
- **Escalation.** Layer ≥2 agents cannot message TO directly. `escalate_to_to` delivers to their **layer 1 ancestor** (for a layer 1 agent it goes straight to TO), and that ancestor relays to TO when needed.
- **Round table.** Every other pair of agents — any layer, any branch — may message each other directly with `send_message`.
- **Global slots.** `/maxagents N` (or `inception maxagents N`) sets the maximum number of concurrently running agents **across all sessions** (default 20, persisted in `config.json`; `0` is allowed). TO is never blocked by the cap. Layer ≥1 agents that need to run while the cap is full are queued **FIFO** and start automatically when a slot frees.
- **Aggressive delegation.** System prompts include live slot counts and explicitly push agents to spawn lower-layer agents whenever free slots exist, even if extra agents will queue.
- **Naming.** The spawning agent assigns each child a unique name within the session (reserved names like `TO`, `user`, `system` are rejected).
- **Limits.** Messages are capped at 16,000 chars and 120/minute per sender; inboxes hold 100 pending messages; the spawn queue holds 500 waiting agents. **There is no step cap on an agent run**: a run continues until the model answers without calling a tool (its natural end), the run is aborted, or the daemon shuts down. `maxSteps` in `config.json` is an optional explicit ceiling (a positive integer; anything else, including absent or `0`, means unlimited) — set it only if you want a hard budget.

### Agent tools

All agents:

`read`, `write`, `shell`, `web_search`, `recall`, `spawn_agent`, `list_agents`, `send_message`, `escalate_to_to`, `wait_for_agents`, `cancel_agent`

Layer 0 and layer 1 only:

`create_skill`, `create_tool`

TO (layer 0) only:

`read_agent_md`, `update_agent_md`

Plus any custom tools in the shared library (`$INCEPTION_HOME/tools`), which appear in every agent's tool list. Tools unavailable to a layer are not offered to it, and the runtime enforces the same restrictions server-side.

Notes:
- `spawn_agent` creates a child in the layer directly below the caller; it starts immediately or queues FIFO. The child's final result is delivered back to its parent's inbox.
- `wait_for_agents` blocks until targets (default: direct children) finish or a new message arrives, up to 300s.
- `cancel_agent` cancels a descendant (optionally a whole subtree). Pass `dismiss: true` (aliases `retire`, `done`) to also mark it dismissed — the agent's log reads `Dismissed by <name>.`, the tool output is `Dismissed N agent(s): <names>.`, and the agent leaves the agent map for good. A plain cancel logs `Cancelled by <name>.`, returns `Cancelled N agent(s): <names>.`, and keeps the row on the map as `⊘` cancelled.
- `web_search` uses DuckDuckGo Lite (`INCEPTION_SEARCH_ENDPOINT` overrides the endpoint).
- `recall(query, limit?, agent?, before?)` searches the session's lossless-RAG archive for the verbatim messages and log entries that compaction or the log ring dropped (offline BM25 lexical search with a char-3-gram typo fallback) — see [Lossless RAG](#lossless-rag-recall--ragsearch).
- `shell` runs bash in the agent's working directory with a default 120s timeout (max 600s). On Windows it runs PowerShell unless `INCEPTION_SHELL` is set (see [Windows](#windows)).
- `read`/`write` resolve relative paths against the agent's working directory and `~`.

### Skills, custom tools, and prompt MD files

**Prompt MD files** (`$INCEPTION_HOME/prompts/`): `to.md`, `layer1.md`, `layer.md` — the role instructions for TO, layer 1 agents, and layer ≥2 agents respectively. Defaults are created on first start. **Only TO may edit them**, via `read_agent_md` / `update_agent_md`; edits take effect on every agent's next turn. Each agent's system prompt is composed from the relevant MD file, runtime-enforced contact rules, the live slots count, the live agent tree, and the skills list.

**Skills** (`$INCEPTION_HOME/skills/<slug>/SKILL.md`): reusable playbooks listed in every agent's system prompt with name, description, and file path. Agents are instructed to `read` the `SKILL.md` before using a skill. TO and layer 1 agents can create them with `create_skill`; you can also add one by hand:

```markdown
---
name: Release Checklist
description: Steps to verify and tag a release
---

1. Run the test suite...
```

**Custom tools** (`$INCEPTION_HOME/tools/`): metadata JSON `<slug>.json` plus an executable script `<slug>.sh|.py|.js|.ps1`. TO and layer 1 agents can create them with `create_tool` (name, description, JSON-Schema `parameters`, script, interpreter `bash|python|node|powershell`). At call time the tool receives its arguments as JSON on **stdin** and in `$INCEPTION_TOOL_ARGS`, with `INCEPTION_AGENT_NAME`, `INCEPTION_AGENT_ID`, `INCEPTION_LAYER`, `INCEPTION_SESSION_ID`, `INCEPTION_CWD` also set; it prints its result to stdout and times out after 60s. Invalid entries on disk are ignored.

---

## The TUI

Layout (wide terminals):

- **Header:** the cat logo, session title and `/help` shortcut. An offline warning replaces the shortcut when the daemon disconnects.
- **Complete outer frame:** the header's top border flows into `│` side rails down both edges of the screen, enclosing the body, dialogs and attach strip, and meets the prompt bar's top border at `├`/`┤` T connectors: `├──────────────────────────────────────┤`. The conversation/map divider is joined to both horizontal borders too — `┬` on the header and `┴` on the prompt divider — so the panes sit inside a fully connected frame. The prompt box closes the frame with `╰─ … ─╯` at the bottom; `H < 4` / `W < 12` keeps the plain unframed rows.
- **Left — conversation pane (~66% of the width):** transcript of the selected agent (default TO), with assistant output rendered as styled Markdown (headings, bold, italic, inline code, fenced code blocks, bullet and ordered lists, blockquotes, horizontal rules, links), live streaming text (`▍` cursor), dim italic reasoning (`… thinking:`), and a scroll indicator when scrolled up. Each entry opens with a speaker label (`YOU`, or the agent's / peer's name with `←`/`→`) and every line of a user/assistant/message block carries a colored gutter bar (`▌ `) — one cool slate accent family over a neutral grey ramp (slate for you, slate for agent output, one tone per direction for incoming/outgoing — no hues); tool rows have no bar. The transcript is deliberately tight and clean: entries sit directly on top of each other with **no blank separator rows** and **no per-row timestamp gutter**, so the speaker bar/label does the separating and the full pane width goes to the text. `Ctrl+T` collapses thinking and tool-call/tool-result detail to single compact lines; press again to expand. A group shows `[✓]` when complete, `[⚙]` while pending or `[✕]` with a failure count. `Ctrl+E` opens the newest group. Use ↑/↓ to select another, `Ctrl+E` to toggle it, and `Esc` to return to scrolling. The title row carries a **context gauge** for the selected agent — `ctx 42% [███░░░░░]`, coloured dim muted green below 60%, muted amber-grey 60–80%, muted red from 80% and bold muted red from 95% (the bar is an 8-cell `█`/`░` meter, tick-stable, and drops to the bare percentage and then disappears as the pane narrows; it is never drawn below a 40-column conversation pane). A user message that carried attached images closes its `▌ ` block with one dim `🖼 N images: a.png, b.jpg` line. With no transcript yet the pane shows the same cat face, centred above the hint text (the no-agent pane does the same when it fits).
- **Right — agent map:** a plain-CLI, top-down **boxed genealogy chart**. Every agent is a **three-row box** — a top rule `┌──┬──┐`, ONE content row `│ … │`, a bottom rule `└──┴──┘` — and the root (TO, layer 0) sits on the TOP band with its descendants hanging BELOW it, one horizontal band per generation, laid out depth-first. Between two generation bands there is exactly **ONE connector row** of pure `│`/`┼` geometry carrying no letters, so one generation costs exactly **4 rows** (3 box rows + 1 connector row); a chart with B bands is `4 × B − 1` rows tall, and the last band has no connector row after it. That `4 × B − 1` is the **chart's own** row count only: the `… N more agents` overflow hints described below and the selected agent's trailing `▸` task-detail row are EXTRA rows on top of it, never part of the chart. A parent's vertical drop leaves its bottom border at a `┬` on its centre column and enters each child's top border at a `┴` on the child's centre column; a parent with exactly ONE child draws a single `│` (its centre column IS the child's), while 2+ children draw one horizontal run between the first and last child's centre column. Every connector glyph comes from ONE exported pure 4-bit helper, `boxGlyph(up, down, left, right)` in `src/mapview.ts` (`false,true,false,false` → `│`, `false,true,false,true` → `┌`, `false,true,true,true` → `┬`, all four true → `┼`, all false → `" "`), so the layout and the geometry tests can never disagree. Box drawing only: no canvas, no robot face, no ring, no orbit dot, and no `══●══` wire rows. Siblings on a band are laid out left to right with a 2-column gutter and an internal node is centred over the span of its children (classic tidy tree). The box interior reads `[L<n>] name <glyph> status ⇄ peer` and adapts to the pane: the widest content that fits is chosen inside `[8, 22]` columns, dropping the status word first, then the `[L<n>]` layer chip, then the `⇄ <peer>` marker, then the status glyph, with the name `…`-truncated only as a last resort (`│ [L1] Alice ◐ ⇄ Bob │` at the 22-column maximum, `│ Alice ◉ │` narrow). The task is never squeezed into a box, and **task text is shown for the SELECTED agent only** — unlike v0.1.17, where every agent row carried its own `— <task>` snippet, no other agent's task appears anywhere in the map: when the chart still leaves a spare row of height, the SELECTED agent gets one trailing detail row `▸ [L2] Amy ◉ running — <task>`, which is an ordinary map row (never a box row, never a connector) and can never displace a chart row. Select a different agent to read theirs. Who is talking to whom stays visible: each active link whose two endpoints are on the map appends one **steady** `⇄ <peer>` marker to its **sender's** row, so there is no dangling arrow and no travelling dot. The selected agent's **box** is highlighted — its frame turns the theme's `accent` + bold and its rows carry the theme's selection background (there is no `▸ ` caret on a box row: two columns of gutter would push the frame off the columns the layout computed) — and a box whose agent has an active link gets a slightly darker talking band, which is never painted across a connector rail; colour is by layer, one cool slate ramp brightest at the root (L0 near-white bold, L1 111, L2 110, L3 109, L4 103, L5+ 60), with the box frame drawn in the plain `rule` colour and the connectors in `accentSoft` so a box reads as chrome and the rails are distinguishable from it. When the chart is wider than the pane it is never wrapped or clipped per row: it is **shifted horizontally** so the selected box stays fully visible (every row is a clean `min(chartWidth, width)`-column slice, so the geometry stays intact), and when it is taller than the pane the rows are **windowed around the selected agent's band** — the box you are reading is never scrolled out — with the cut reported by `… N more agents` rows above and/or below, so the row count never exceeds the pane height. An agent whose parent is not on the map (hidden, unknown or missing) is attached under the root, and a cycle cannot spin, so nobody silently disappears. The **split pane** shows **live work only**: TO is always shown; every other agent appears only while its status is `running`, `queued` or `error`, plus the currently selected agent even while `idle`; `cancelled` agents (including dismissed ones) are always hidden — cancelled wins over selected — and a link touching a hidden agent is dropped. The `◆ AGENT MAP` header counts only the agents and links actually drawn (`2 agents · 1 link`), right-aligned in dim text with no decorative `────` ruler. Use `Tab` to focus the map and ↑/↓ to select an agent. `Ctrl+B` hides or restores the map. `Ctrl+A` expands it to the **full screen**: the map header reads `◆ AGENT MAP — full screen (Ctrl+A to exit)`, and the live-work filter is bypassed — the full-screen tree draws the **whole family**, idle, cancelled and dismissed agents included, with every link kept, so the hierarchy you expanded the map to read is the one you actually see.
- **Agent messages:** the map uses its full height. The round table still routes messages and tracks peer links in the background. `/cleanup` clears its history.
- **Bottom — prompt bar (OpenCode-style):** a rounded prompt box joined to the outer frame — top border `├───┤` (T connectors against the side rails), input rows framed as `│ > …█ │` (up to 4 wrapped rows, tail-windowed around the caret), and a bottom border `╰─ … ─╯` that shows the connection, selected agent’s context use, model and session ID. Shortcuts appear when space permits. The model is fetched on startup via `model.get` and refreshed after `/model` or a picker switch; banners and the disconnected indicator take over the bottom border with their alert colour. Scroll/quit and the longer key list live in `/help`. Pasted content stays compact inside the input: a long pasted text block collapses to one inline `[Pasted text ~N lines]` token, and a pasted image appears inline as `[Pasted image]` (see [Pasting into the prompt](#pasting-into-the-prompt)). A `📎 N attached: …  (Ctrl+U clears)` line is only a fallback strip above the prompt box for queued images that are **not** represented by an inline token (e.g. after you deleted a token by hand).
- **Command palette (autocomplete):** type `/` in the input to open a live list of every slash command with usage and description in the same softer bordered-dialog style as the model picker and prompt bar (`╭─ ◆ COMMANDS ─╮`, boxed rows `│ ▸ /usage  description │`, `╰─ ↑/↓ select · Tab complete · Enter run · Esc close ── N/M ─╯`), inset one cell inside the outer frame rails (`│ ╭─ ◆ COMMANDS ─╮ │`). Keep typing to filter by prefix, `↑/↓` to select, `Tab` to complete the selected command into the input, `Enter` to run it when the input exactly matches the selected command (or complete a partial command first), and `Esc` to close. The panel is capped at 12 rows (top/bottom borders plus up to 10 command rows) and windows with the selection, so the later commands are scrolled out of view: at the full cap several of the 19 registered commands (such as `/exit`, `/recall`, `/dictate`) are hidden at any time, and a short terminal hides more. The bottom border shows the selected position (`3/19`; the denominator is the filtered count, so typing `/c` narrows it to that subset). `/models` opens the separate OpenCode-style model picker dialog described below instead of the command palette.

Status glyphs: `◉` running, `○` idle, `◌` queued, `✕` error, `⊘` cancelled. On narrow terminals (<30 cols) the map pane stacks above the conversation.

### Slash commands

Type `/` to open the command palette (every command is in the list, filtered as you type, `↑/↓` select, `Tab` complete, `Enter` run, `Esc` close; the visible rows are capped and scroll with the selection).

| Command | Effect |
| --- | --- |
| `/maxagents [N]` | show or set the global concurrent agent cap (non-negative integer) |
| `/model [id\|auto]` | show the active provider/model and the active provider's models (up to 5 ids, then `… (+N more)`), or switch model id (or auto-detect one) |
| `/models [provider]` | open the OpenCode-style searchable model picker dialog (optional provider filter) — type to filter, `↑↓` select, `Enter` switch, `Esc` close |
| `/providers` | show the active provider and available provider count |
| `/image <path\|clear>` | queue an image (alias `/img`) for the next prompt, list what is queued, or clear/remove them — see [Image attachments](#image-attachments-in-chat) |
| `/paste` | attach the image on the OS clipboard to the next prompt (no arguments) — see [Image attachments](#image-attachments-in-chat) |
| `/compact [name]` | summarise that agent's conversation history to free context (no name = TO) |
| `/cleanup` | clear the round-table (wire) history for this session |
| `/help` | list commands and keys in the banner (one flattened, width-truncated footer line) |
| `/cancel <name>` | cancel an agent (or interrupt TO's current run if you name TO) |
| `/theme [id]` | change the colour theme: with no argument it opens the theme picker dialog (all 7 themes, the active one marked, filter as you type, `↑↓` select, `Enter` apply, `Esc` close, `Ctrl+U` clear the filter); `/theme <id>` applies and persists directly, and an unknown id shows an error banner without changing anything — see [Themes](#themes) |
| `/select <name>` | switch the conversation pane to that agent |
| `/sessions` | list sessions in the banner (current one marked `*`) and record the picker state — the picker is not drawn in this release, see [Session tabs and the session picker](#session-tabs-and-the-session-picker) |
| `/new [title]` | create a session (optional title) and attach this client to it |
| `/version` | print `INCEPTION <version>` in the banner, locally (no daemon round-trip) |
| `/recall <query>` | search this session's lossless-RAG archive (`rag.search`) and show the matching archived spans in the banner |
| `/dictate` | start one voice-dictation listen window (the slash-command twin of `Ctrl+G`; on by default, disable with `INCEPTION_DICTATION=off`) |
| `/quit` / `/exit` | exit the UI — daemon and agents keep running |

`/help` shows a compact banner. See the keyboard table below for the full controls.

Bare `/model` prints the active model and provider, then the active provider's model list taken from the `models.list` RPC: `model: <id> · provider: <name> · 42 models (live): <first 5 ids> … (+37 more)`. The source in the model list is `live`, `cache`, or `static` (an empty list renders as `0 models (<source>)` with no ids). If `models.list` fails, the banner keeps the model/provider line and instead shows the active route's base URL and its resolution source (e.g. `(config)`, `(no route)`, `(unknown)`), followed by `models unavailable: <error>`. `/model <id>` and `/model auto` switch the model, and `/models [provider]` still lists a provider's models explicitly.

Unknown `/…` input is never sent as a prompt — it shows the error banner `Unknown command <cmd> — type / for the command list (message not sent)`.

### Session tabs and the session picker

`/new [title]` creates a session (the `session.create` RPC, with an optional title) and
attaches this client to it — the visible success message is the banner `attached to session
<id>`, and a failure is `new: <msg>`. `/version` prints `INCEPTION <version>` from the
banner taken from the CLI's own version constant: it is local only, with no daemon
round-trip and no failure path.

`/sessions` still prints the session summary banner it always did, and now also sets up a
session picker over the sessions it just listed — state and key handling, not a drawn
overlay (see below): `Up`/`Down` move the selection (both wrap around at the ends), `Enter`
attaches the client to the highlighted session, and `Esc` closes the picker without
attaching. The row for the session you are attached to starts selected.

`Ctrl+N` cycles to the **next** session tab (forward only — there is no previous-tab
binding) and re-attaches to it; with fewer than two tabs it is a no-op.

**Neither the picker nor a tab strip is drawn in this release.** `renderFrame` is
unchanged, so the frame is byte-identical to v0.1.11 — for one session and for many. The
tab list (`state.tabs`, filled by `/new`), the visibility rule (`sessionTabStripVisible`,
true only with two or more tabs) and the picker state (`state.sessionPicker`) exist as
plumbing with working key handling, but nothing paints them: the banner the command
already printed is the only feedback you get, and there are no tab-strip rows.

### Image attachments in chat

`/image <path>` (alias `/img`) queues an image to ride along with your next prompt. At most **4** images per message, `png`/`jpg`/`jpeg`/`gif`/`webp`, **≤ 5 MB** each, and the file must exist; relative paths resolve against the session cwd and a leading `~` expands to your home directory. Duplicates are skipped, not stacked.

| Input | Effect |
| --- | --- |
| `/image <path>` | queue that image — `attached a.png (1/4) — it will be sent with your next message` |
| `/image` | list what is queued — `attachments (none) — usage: /image <path>`, or `attachments (2): a.png, b.jpg` |
| `/image rm <path>` | drop one queued image — `removed a.png (1/4)` |
| `/image clear` | drop them all — `cleared attachments` (`-`, `remove` and `detach` are accepted too) |

Queued images are represented inside the prompt input by one inline `[Pasted image]` token per image (inserted at the caret; `/image clear` and `/image rm` remove the matching token(s) too) and ride on the next prompt; text is optional, so an image-only prompt is allowed. On send the token is stripped from the prompt text and the paths travel in `params.images`. `Ctrl+U` clears the input, the slash palette, the compressed-paste store and the queue. The queue is dropped once the prompt is accepted and kept when it fails, so you never have to re-attach. The `📎 N attached: a.png, b.jpg  (Ctrl+U clears)` strip above the prompt box now only appears as a fallback for queued images not covered by inline tokens. The `🖼 N images: a.png, b.jpg` line under your message is drawn from the log entry, so it survives reattach and restart.

Under the hood: `ClientState.attachments` holds the queued paths, `session.prompt` carries them as `images: string[]`, `runtime.prompt(sessionId, text, images?)` validates and queues them with the prompt, and `buildUserContent()` in `src/llm.ts` turns the message into OpenAI multimodal content — `[{type:"text",text:"…"},{type:"image_url",image_url:{url:"data:image/png;base64,…"}}]` — with each file inlined by the daemon (`imageMimeFromPath` picks the MIME type, `isImageDataUrl` validates the shape). Base64 stays server-side: snapshots, events and `LogEntry.images` carry the file paths only, and `sanitizeMessages` keeps the multimodal parts on load so attached images survive a daemon restart.

`/paste` takes no arguments: it reads an image off the OS clipboard, writes it to a temp PNG (`inception-paste-<epoch-ms>.png` in `os.tmpdir()`) and queues it through the same attachment machinery as `/image`, so it lands in the prompt as `[Pasted image]` and rides the next prompt. Nothing is sent to TO, and an unreadable clipboard never falls through as prompt text.

| Outcome | Banner |
| --- | --- |
| image copied | `attached inception-paste-1720000000000.png (1/4) — it will be sent with your next message` |
| clipboard holds text | `paste: clipboard has text, not an image — use Ctrl+V` |
| nothing to paste | `paste: no image on the clipboard` |
| 4 already queued | `image: max 4 attachments per message` (shared with `/image`) |

`Ctrl+V` does the same thing from the keyboard: a transient `reading the clipboard…` banner appears while the probe runs, an image is attached exactly as `/paste` would, text on the clipboard is typed into the prompt instead, and an empty clipboard shows `paste: no image on the clipboard`.

The read is per platform: Windows runs `powershell.exe -NoProfile -NonInteractive -Sta -Command` with `[System.Windows.Forms.Clipboard]::GetImage()`, macOS uses `pngpaste` when installed and otherwise `osascript`, and Linux tries `wl-paste` then `xclip`; each probe times out after 30s (a cold `powershell.exe` can take ~11s to load; exit codes 3 = no image, 4 = the clipboard holds text, which is what produces the `use Ctrl+V` hint). A file copied in Explorer arrives as a file list rather than text, so it reports `no image on the clipboard` — copy the image itself (or paste its path, below).

Bracketed paste attaches too: a paste whose entire payload is exactly one existing image file path (quotes stripped, so Explorer's "Copy as path" works) is queued as an attachment and becomes an inline `[Pasted image]` token instead of being typed into the input.

### Pasting into the prompt

Pasting is handled like OpenCode: the composer stays a compact line even when the clipboard holds a huge block or an image.

- **Long pasted text → `[Pasted text ~N lines]`.** A paste of **≥ 4 lines** or **≥ 280 chars** (after normalising CRLF) is stored in `state.pastedTexts` (full sanitised text, newlines preserved) and only one inline token is inserted at the caret — e.g. `[Pasted text ~12 lines]` — plus separating spaces when it lands next to text. Short single-line pastes keep the old flattened plain-text behaviour. On submit the token expands back to the full multi-line text for the model, and the compact token is sent as `displayText` so the transcript logs `[Pasted text ~12 lines]` instead of re-flooding the screen with the whole block. The runtime uses `displayText` only for the user log/title; the model still receives the complete text.
- **Pasted images → `[Pasted image]`.** An image from the clipboard (`Ctrl+V` when it holds an image), `/paste`, `/image <path>`, or a pasted image file path is queued in `state.attachments` and inserts `[Pasted image]` at the caret (spaced from adjacent text). Duplicate paths add no token. On submit the inline tokens are stripped from the prompt text, and the paths travel in `params.images`; an image-only token prompt sends empty text plus the images. `/image rm` removes the matching token; `/image clear` removes all inline tokens; `Ctrl+U`/Esc clear input + tokens + queue.
- **Fallback strip.** The `📎 N attached: …  (Ctrl+U clears)` row is now only rendered (and only paid for out of the body budget) for queued images that are not represented by an inline `[Pasted image]` token in the input — e.g. a hand-deleted token or a direct state fixture.
- **Pure helpers** live in `src/paste.ts`: `shouldCompressPastedText`, `pastedTextLineCount`, `formatPastedTextToken`, `sanitizePastedBlock`, `expandPastedTexts`, `countPastedImageTokens`, `stripPastedImageTokens`, `removeNthPastedImageToken`.
- **No startup placeholder bar:** new sessions no longer log the `Session ready in <cwd>. Talk to TO; TO delegates to layer 1 agents.` info entry — the transcript starts clean.

### Context usage & compaction

Every agent carries a context gauge read off its snapshot (`contextTokens` / `contextLimit`, falling back to `contextPercent`); the conversation pane's title row shows it as ` ctx 42%` plus an 8-cell bar `[███░░░░░]`. Colours, all muted: dim green below 60%, amber-grey from 60%, red from 80%, bold red from 95%. When the pane runs out of width the bar is dropped first, then the whole gauge; below 40 columns of conversation pane it is never drawn.

`/compact [name]` summarises one agent's model-facing history to free context: no argument targets the session's root agent (TO), `[name]` any agent name or id. It never falls through to a prompt — the answer is a banner:

| Outcome | Banner |
| --- | --- |
| compacted | `compacted TO: 24 → 9 messages, 8400 → 2100 tokens (saved 75%)` |
| refused / failed | `compact: <message>` (e.g. `compact: Agent not found: Nope`) |

Compaction keeps the most recent messages verbatim (`INCEPTION_CONTEXT_COMPACT_KEEP`, default 8) and replaces the older prefix with one summariser call's summary as a single user message starting `[compacted history — N earlier messages summarised] — archived verbatim; use /recall <query>` (the dropped messages are archived in the R6 recall index, so `/recall <query>` can bring any of them back verbatim); if the summariser fails it falls back to a mechanical truncation (a `Context compaction warning: …` info line), and when even that would not shrink the history the agent is left untouched. A history shorter than 12 messages is never compacted. The runtime also auto-compacts before each model call once the estimate reaches `INCEPTION_CONTEXT_AUTOCOMPACT_THRESHOLD` (default 0.8 of the window; `0`/`off` disables it), and logs `Compacted context: N messages → summary (pct% → pct%)`. The window itself comes from `INCEPTION_CONTEXT_LIMIT`, `config.json` `contextLimit`, or a model table (default 128k). The gauge on the pane scales down after a manual `/compact` without waiting for a refresh.

### Lossless RAG (`/recall` + `rag.search`)

Context compaction never loses information: `src/rag.ts` is a dependency-free, offline lexical archive of everything the runtime drops.

- **What is archived.** When `/compact` (or auto-compaction) drops the message prefix `[0, tailStart)`, `recordCompaction()` writes every dropped message verbatim to the session's index BEFORE the history is replaced by the summary — indices, speakers, timestamps and the exact text are preserved. Log entries that scroll off the in-memory ring are buffered by `RagIndexer` and appended on a timer (never synchronously on the persist path).
- **Images / data URLs are never indexed**: image parts become a `[N images attached]` placeholder, base64 data URLs and blob runs are stripped.
- **Storage.** `$INCEPTION_HOME/rag/<sessionId>.jsonl` — one JSON record per chunk (`RAG_SCHEMA_VERSION` 1), written atomically via `atomicWriteFile`. It is a separate file from the session JSON.
- **Retrieval.** The model gets the `recall(query, limit?, agent?, before?)` tool; the user gets `/recall <query>` (RPC `rag.search` `{ sessionId, query, limit?, agent?, before? }`). Search is BM25 over lowercased `[A-Za-z0-9_]+` tokens with a char-3-gram similarity fallback for partial/typo'd queries — no embeddings, no network, deterministic. Hits return the verbatim archived text with speaker, message index range / log ids and timestamps.
- **Kill switch & tuning.** `INCEPTION_RAG=off` (also `0`/`false`/`no`/`none`/`disabled`) disables indexing, the tool and `/recall`; `config.json` `rag: false` (or `rag: { "enabled": false }`) does the same when the env is silent; env wins over config, default is ON. `rag: { "chunkChars": 200..8000, "maxResults": 1..20 }` tune chunking (default 1200) and result count (default 5).

### Voice dictation (`Ctrl+G` / `/dictate`)

Built-in speech-to-prompt dictation, **ON by default on Windows** — `Ctrl+G` works for everyone out of the box. Set `INCEPTION_DICTATION=off` (also `0` / `false` / `no` / `none` / `disabled`) to turn it off; truthy values (`1` / `on` / `true` / `yes` / `force` / `enabled`) or an absent variable keep it on. `INCEPTION_DICTATION_CMD` with an argv string replaces the speech backend and, unless explicitly disabled, also enables a custom backend on non-Windows platforms (non-Windows with no override reports `unsupported-platform` and is a no-op).

- **Keys.** `Ctrl+G` (byte `0x07`) is the key for everyone. The two `Ctrl+Tab` CSI encodings (`\x1b[9;5u` kitty keyboard protocol and `\x1b[27;5;9~` xterm modifyOtherKeys) are accepted as aliases for the same action — but Windows Terminal consumes `Ctrl+Tab` for its own next-tab binding and a legacy terminal sends the same `0x09` byte as `Tab` (which switches pane focus), so `Ctrl+G` is the reliable binding; the aliases only fire where the terminal actually delivers them. `/dictate` starts the same listen window.
- **Engine.** Windows SAPI desktop recognition (`System.Speech.Recognition` via `powershell.exe -NoProfile -Sta -EncodedCommand`), offline only — no network provider. No speech recogniser / microphone / engine failure produces an error banner, never an exception or a phantom insert.
- **Flow.** While listening, the footer banner reads `listening… speak now (Esc cancels)` and no frame row is added. On success the cleaned transcript is inserted into the prompt AT the caret (via `insertIntoInput`, not blindly appended), and the banner clears — the landed text is the feedback. `Esc` cancels dictation first and does NOT cancel the agent turn or clear the composer. A second key press while a window is open is ignored.

### Keep the machine awake while the TUI is open

While an interactive INCEPTION TUI is running on Windows, the machine will not idle-sleep and the display will not turn off. **ON by default for the interactive TUI only** — one-shot CLI commands and the background daemon never hold a request.

- **Mechanism.** `src/keepawake.ts` calls `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED)` (`0x80000003`) through `bun:ffi` → `kernel32.dll`, once when `runTui()` starts (right after the graphics probe) and releases it with `ES_CONTINUOUS` (`0x80000000`) in `cleanup()` and the synchronous `process.on("exit")` handler. No power-plan mutation, no helper process, no per-tick work. The request is per-thread, so a hard kill cannot leave the machine awake.
- **Kill switch.** `INCEPTION_KEEP_AWAKE=off` (also `0`/`no`/`none`/`false`) or `config.json` `keepAwake: false`; env wins over config. Non-Windows platforms are a no-op.

### Model picker & prompt bar (OpenCode-style)

**Prompt bar.** The input sits in a rounded, bordered box (see [The TUI](#the-tui)). Its bottom border is the footer: key hints on the left, `send → TO` and the active `provider/model` on the right. The model badge comes from `state.modelInfo` (`model.get` on TUI start, `providers.list.active`, `/model`, and picker switches); without model info the badge is simply omitted. When details are collapsed or the footer is too narrow, the model badge is dropped/truncated before the key hints, and `send → TO` is kept. Tiny frames (`H < 4` or `W < 12`) fall back to plain input/footer rows.

**`/models [provider]` — the searchable model dialog.** Opens a bordered panel directly above the prompt bar (`Select model` title on the top border, search query on the top-right, `N/M` position and key hints on the bottom border):

- **Catalog.** Merged from `providers.list` (configured, active, cached and custom providers — unconfigured presets are hidden when unfiltered; `/models <provider>` includes that provider even if unconfigured) plus the live `models.list` reply for the active route (or the named provider). The active provider's group comes first and its active model is selected first; rows read `provider/model` with the current one marked `● … active`, and selected rows get a full-width highlight. Duplicate provider/model pairs are removed.
- **Search.** Typing edits the search query; terms match provider id, provider label and model id, and whitespace-separated terms are ANDed (`claude opus`, `anthropic sonnet`). Backspace deletes one codepoint, `Ctrl+U` clears the query, pasted text appends to it. An empty result shows `no models match "<query>"`.
- **Selection & switching.** `↑`/`↓` move the selection with wrap-around over the visible rows; the list windows around the selection. `Enter` closes the dialog and calls `model.set` — `{ model }` when the item belongs to the already-active provider (keeping legacy / pi / openkodo routes working), or `{ model, provider }` when switching providers, which the daemon/runtime persists atomically. The prompt-bar badge updates immediately, the picker's `active` flag moves, and the banner reports `model set to <model> · <provider>` (or the error). `Esc` closes the dialog without changing the model. Keys behind the dialog (agent cycling, caret movement, scrolling) are inert while it is open.

**`/model`** stays the CLI-style shortcut: bare `/model` prints the active model + provider model list in the banner and syncs the prompt-bar badge; `/model <id>` and `/model auto` switch directly and sync the badge. The CLI `inception model` command is unchanged.

### Themes

The TUI is painted from a **theme registry** (`src/theme.ts`): a theme is a flat bag of 256-colour (xterm) palette indices, one per **render role** — the renderer picks a role, never a raw number, so a `/theme` switch is a pure data swap with no render code change. The roles are `brand`, `accent`, `accentSoft`, `text`, `textDim`, `muted`, `faint`, `rule`, `user`, `assistant`, `messageIn`, `messageOut`, `ok`, `warn`, `error`, `info`, `selectionBg`, `selectionFg` and a six-entry `layer` ramp (L0…L5+). Nothing in the module does I/O, reads the environment or depends on another module: every theme is a literal, so `getTheme()` is deterministic and side-effect free.

Eight themes ship, in `/theme` display order:

| Theme id | Name | Look |
| --- | --- | --- |
| `midnight` | Midnight | the classic slate-blue look — **the default** |
| `sunset` | Sunset | warm dusk oranges and pinks |
| `forest` | Forest | deep greens and moss |
| `violet` | Violet | purple twilight |
| `amber` | Amber | amber CRT glow on black |
| `daylight` | Daylight | high contrast for bright terminals |
| `light` | Light | true-colour pale frame, white conversation and blue-grey map |
| `mono` | Mono | greyscale, no colour |

- **The default is unchanged.** `DEFAULT_THEME_ID` is `midnight`, which mirrors the legacy hard-coded palette in `src/render.ts` one-for-one — so a user who never runs `/theme` sees the identical frame (a default-theme frame and a `theme: "midnight"` frame are byte-identical). The **one** deliberate deviation: `user` is 215 (warm peach) instead of the legacy 111, because 111 and `assistant` 110 were both bold slate blue and the user could not tell their own message from TO's.
- **`user` vs `assistant` are always distinguishable** — in every theme they differ in hue family, or (for the achromatic `mono` theme) by a large lightness gap. "Different palette index" is not enough: 111 and 110 are different indices and one perceptual colour.
- **Ids are forgiving.** Lookups are case-insensitive after trimming (`" Midnight "` == `midnight`). Unknown, empty, `null`, `undefined` and non-string input all fall back to `midnight`; no function in the module ever throws.
- **Immutable.** Every theme, its `roles` bag and its `layer` ramp are deep frozen, as is the `THEMES` array. `getTheme()` returns the registry's own frozen object (no per-call copies), so a caller cannot corrupt the registry through it; `themeIds()` returns a fresh array on every call.
- **Reading a theme in the renderer:** `stateTheme(state)` resolves `state.theme` through `resolveThemeId`/`getTheme` (absent or unknown ⇒ `midnight`), `stateRoles(state)` is just the role bag, and `isDefaultTheme(state)` is true for the legacy look. `renderFrame` resolves the active theme once per call and restores the previous bag in a `finally`, so a throw cannot leak a palette into the next frame.
- **Banner bands stay legible.** The error / info / disconnected band ink clears a 3.0:1 contrast ratio against its band in all eight themes (asserted per theme in `test/render-theme.test.ts`). The **working border animation is the one thing that is not themed**: its trail colours are a fixed de-saturated blue ramp in every theme, deliberately not the `layer` ramp (those are agent-identity colours, and reusing them would read as "this border cell is agent L3").

**`/theme` — switching.** With no argument it opens the **theme picker dialog** (title `Select theme`): one row per theme in registry order with the live one marked `●`, the description as the row hint, filter-as-you-type (whitespace-separated terms must all match the id, name or description — `dark`, `night`, `cy` all narrow sensibly), `↑↓` move, `Enter` apply, `Esc` close without changing anything, `Ctrl+U` clears the filter. The active theme starts highlighted, so `Enter` on an untouched dialog is a no-op re-selection. While the dialog is open it owns the keyboard: the composer, agent cycling, caret movement and scrolling are inert, and any stale banner is cleared.

`/theme <id>` is the non-interactive form: it applies and persists immediately. An unknown id changes nothing and shows the error banner `unknown theme "<id>" · try: midnight sunset forest violet amber daylight light mono`.

**Persistence.** The choice is a client-side preference, not session data: it is saved to `config.json` as the `theme` key and re-read at TUI boot (`seedThemeFromConfig`). A missing, corrupt or unknown persisted value falls back to `midnight` (the default is never "no theme"), and a failed save still applies the theme in-session with the banner `theme <id> applied but not saved: <error>`. Re-attaching to a session keeps the current client's theme.

### The working border

While work is in flight, **two bright square blocks travel the frame's outer border**, each dragging a long decaying trail behind it — `src/borderfx.ts`, wired in one call at the end of `renderFrame`.

- **When it runs.** Only while the agent system is busy: at least one agent is `running` or `queued`, or a streaming reply has pending content. Idle, error and cancelled frames are returned **byte-identical** to the plain render.
- **What it looks like.** Two heads, 8 lit cells each (the head plus a 7-cell tail), advancing 2 cells per 100 ms tick — 20 cells/second. The head glyph is `█`, then `▓`, `▒`, `░`, and the tail keeps fading through its colour after the glyph ramp clamps (levels 4–7 reuse `░`). The trail colour is a fixed de-saturated blue ramp (`39 → 19`, brightest at the head) in **every** theme.
- **It never eats the frame's geometry.** Only straight rails (`─`, `│`) and the overlay's own trail glyphs are eligible; corners (`╭ ╮ ╰ ╯`) and junctions (`├ ┤ ┬ ┴`) are excluded on purpose, so the silhouette and the pane-divider joints stay intact, and labels sitting on the border (footer hints, dialog titles) are skipped rather than corrupted. Frames smaller than 4×4 are left alone.
- **It is pure.** No clock, no randomness, no timers, no I/O: the whole animation is a function of one integer, `state.tick`, so the same `(lines, width, options)` always renders the same bytes. The overlay is ANSI-aware — a "column" is a display column, not a string index — every original escape sequence is re-emitted intact, and no row's display width ever changes.

### Key bindings

| Key | Action |
| --- | --- |
| `Enter` | send to TO (or run a slash command); the pane jumps to TO and scrolls to bottom |
| `Tab` / `Shift-Tab` | switch focus between conversation and map / select the previous agent; complete a command while the palette is open |
| `Up` / `Down` | move through an open menu, select an agent on the map, choose a tool group during inspection, or scroll chat |
| `PgUp` / `PgDn` | scroll the conversation transcript |
| `Left` / `Right` | move the prompt caret one codepoint within the text being typed |
| `Home` / `End` | jump the prompt caret to the start / end of the input |
| `Delete` | delete the character at the caret |
| `Backspace` | delete the character before the caret |
| `Ctrl+T` | collapse or expand all thinking and tool details |
| `Ctrl+E` | toggle the selected tool group, starting at the newest; ↑/↓ move, Esc finishes |
| `Ctrl+B` | hide or show the map |
| `Ctrl+G` | start voice dictation (on by default on Windows; disable with `INCEPTION_DICTATION=off`) |
| `Ctrl+A` | toggle the full-screen agent map (the map takes the whole body — the conversation pane and divider are hidden while it is on — and it shows the **whole** family tree, idle / cancelled / dismissed agents included, instead of the split pane's live-work view) |
| `Ctrl+N` | cycle to the next session tab (forward-only, and a no-op with fewer than two tabs) |
| `Esc` | cancel dictation if it is listening (dictation only); otherwise close the open dialog — the model picker, then the theme picker, then the session picker (closing a picker never interrupts, and `Esc` on the theme picker changes nothing); otherwise clear the input and the command palette; otherwise a second `Esc` within 600 ms interrupts TO's current run (`Esc Esc`) |
| `Ctrl+U` | clear input (also drops the slash palette and any queued image attachments); while the model or theme picker is open it clears that dialog's search filter instead |
| `Ctrl+V` | paste an image from the clipboard (attaches it like `/image`; if the clipboard holds text instead, that text is typed into the prompt at the caret) |
| `Ctrl+L` | force redraw |
| `Ctrl+C` | detach/exit (agents keep running) |

Bracketed paste is supported, and a paste that is exactly one existing image path is attached instead of typed (see [Image attachments](#image-attachments-in-chat)); pasted text lands at the prompt caret. The TUI redraws the text frame at ~10 fps (`TICK_MS` 100 ms) and every animation is a pure function of `state.tick`. The main pane is deliberately calm: the streaming cursor `▍` is steady (no blink, no tick colour), the `◆` section marks are static, `● connected` / `○ offline`, the slots counter, queued/error status colours and the unread-inbox badge are steady, the empty-transcript splash face is steady, and round-table rows (including the newest) do not shimmer. The agent-map chart is steady too: the box frames, the connector rows between generations, the `[L<n>]` layer chips, the `⇄ <peer>` link markers and the selected box's highlight never flicker — the chart's geometry is a pure function of the agent list and the pane width, so the animation tick can never move a box or a rail — and there is no canvas, orbit dot, travelling dot or pulse ring to animate. What still ticks is small: the header cat face walks `LOGO_PINK`, the running status spinner glyph cycles every tick, and — only while work is in flight — two bright squares with decaying trails travel the frame's outer border (`src/borderfx.ts`, see [The working border](#the-working-border)). Resize is handled cleanly.

### Terminal graphics (sixel / kitty / iTerm2)

`src/graphics.ts` is a pure terminal-graphics library: capability detection (DA1, `CSI 16t`
cell size, kitty APC replies), the **sixel**, **kitty** and **iTerm2** image encoders, an
anti-aliased ARGB rasteriser and a 256-colour quantiser. It has no `node:fs`, no
`process.stdout`, no clock and no RNG — the environment is always passed in as an explicit
parameter, so every decision is deterministic.

The TUI still runs the startup **capability probe** (DA1 plus a cell-size query, bounded by
`GRAPHICS_PROBE_TIMEOUT_MS` 120 ms, before the alternate screen is entered; a non-TTY skips
it and writes no query bytes) and honours the `graphics` config key / `INCEPTION_GRAPHICS`
tri-state (precedence env > config > auto). The protocol
choice is: kitty on `KITTY_WINDOW_ID` / `TERM=xterm-kitty` / `TERM_PROGRAM` `kitty` or
`ghostty`; sixel on DA1 attribute 4, a Windows Terminal hint, or a `TERM` hint when DA1
never answered; iTerm2 on `TERM_PROGRAM=iTerm.app` / `LC_TERMINAL=iTerm2`; `alacritty`,
`Apple_Terminal`, `vscode` and `mintty` are vetoed.

| Setting | Effect |
| --- | --- |
| `graphics` in `config.json` = `"auto"` | (default when the key is absent) believe the startup probe |
| `graphics` = `"force"` | report a protocol even if the terminal did not advertise sixel |
| `graphics` = `"off"` | never report one |
| `INCEPTION_GRAPHICS=0` / `off` / `no` / `none` / `false` | same as `"off"`, from the environment |
| `INCEPTION_GRAPHICS=1` / `on` / `yes` / `true` / `force` | same as `"force"`, from the environment |

`"off"`/`"on"`/`"yes"`/`"no"`/`"true"`/`"false"`/`"0"`/`"1"` are accepted as strings too,
and the JSON booleans `true`/`false` mean `"force"`/`"off"`; anything unrecognised is
`"auto"`. **Precedence is env > config > auto**: `INCEPTION_GRAPHICS` wins over the config
key, and the config key wins over the probe. Today the resolved mode and the detected
protocol are diagnostics only — nothing is drawn from them.

**No pixel map is drawn.** The graphical agent-map stack (`src/mapgfx.ts`, the radial canvas
with robot faces and orbit dots) was deleted on purpose: the AGENT MAP pane and the
full-screen map are the plain-CLI boxed genealogy chart from `src/mapview.ts`, drawn with
text cells only. The overlay plumbing that remains in `src/tui.ts` (`setMapOverlayRenderer`,
`graphicsOverlayFor`, `OVERLAY_MIN_REFRESH_MS` 250 ms) is inert — with no renderer installed
the overlay string is always empty, so the frame is byte-identical to the text TUI on every
terminal, including one that can display images. The encoders and rasteriser are library
code with unit tests, not a live surface: `test/graphics.test.ts` covers them byte-level and
nothing has been verified on real terminals across the sixel / kitty / iTerm2 matrix.

---

## Files under `$INCEPTION_HOME` (default `~/.inception`)

```
daemon.sock            Unix socket for CLI/TUI clients (POSIX)
daemon.json            daemon discovery endpoint (Unix path, or TCP host/port + auth token on Windows; mode 0600)
daemon.pid             daemon PID
daemon.log             daemon stdout/stderr (startup + runtime errors)
config.json            maxAgents, provider/model selection, custom providers, maxSteps (optional cap), defaultCwd,
                       plus optional graphics / rag / keepAwake keys (mode 0600)
models-cache.json      cached model lists per provider from live auto-detection
sessions/<id>.json     persisted sessions: agent defs, transcripts, inboxes, wire traffic
                       (cancelled non-root agents keep only a bounded tail: last 20 log entries, ~8 messages; the root transcript is complete)
rag/<id>.jsonl         lossless-RAG archive: verbatim chunks compaction / the log ring dropped
prompts/to.md          TO role prompt (layer 0)
prompts/layer1.md      layer 1 role prompt
prompts/layer.md       layer ≥2 role prompt
skills/<slug>/SKILL.md reusable skill playbooks
tools/<slug>.json      custom tool metadata (name, description, parameters, interpreter, scriptPath)
tools/<slug>.sh|.py|.js|.ps1  custom tool script
```

Session IDs look like `s<hex>`; agent IDs look like `A01`, `A02`, … (TO is the session's root agent).

**How often the session file is written.** Writes are debounced (~250 ms) and an
identical payload is not rewritten. A large session (over 4 MiB) is throttled to at most one
write per 15 s, but pending data is always flushed after at most 30 s, and `flush()`/shutdown
writes immediately. A write goes to a temp file that is renamed over the target (tmp + rename),
so a crash normally leaves the previous complete file rather than a half-written one.

---

## Testing & development

```bash
bun test               # unit tests in test/ (no network; mock chat/mock servers)
bun run typecheck      # tsc --noEmit
bun src/daemon.ts      # run the daemon in the foreground for debugging
```

The terminal-graphics library has two test files of its own: `test/graphics.test.ts`
(77 tests — encoders, detection, rasteriser, quantiser) and `test/graphics-wire.test.ts`
(21 — precedence, probe, per-frame overlay); 98 in total. The boxed agent-map chart has its
own guard: `test/mapchart.test.ts` (75 tests) pins the 3-row box grammar, the one connector
row per generation (the 4-rows-per-generation rhythm), the `boxGlyph` 4-bit truth table,
the `⇄ <peer>` link marker, the `… N more agents` cut and the fact that no canvas glyph
(robot face, ring, orbit dot, `══●══` wire) can come back; `test/family-tree.test.ts`
(31 tests) is the older companion suite that covers the same map through the renderer.

Tests use temporary `INCEPTION_HOME` directories so they never touch your real sessions or config. `bun run start` is an alias for `bun src/cli.ts`; `bun run daemon` runs `src/daemon.ts`.

### Windows (running the tests)

```powershell
$env:INCEPTION_BASH  = 'C:\Program Files\Git\bin\bash.exe'   # Git Bash, not the WSL stub
$env:INCEPTION_SHELL = 'bash'
bun test
```

- **Both variables are required for a meaningful `bun test` run on Windows:** the `shell` tool defaults to `powershell.exe`, and `bash` on `PATH` is usually the WSL stub, which hands Windows script paths to a Linux distribution that cannot see them (exit code 127). Without them five shell-dependent tests fail spuriously: three `execCustomTool` cases in `test/tools.test.ts` and two in `test/runtime.test.ts`.
- **12 tests skip on Windows by design:** the Unix-domain-socket cases in `test/protocol.test.ts` and `test/protocol-transport.test.ts` (the daemon uses a loopback TCP endpoint on Windows instead).
- **Ignore the red text:** PowerShell prints a `NativeCommandError` block quoting bun's own output (for example `$ tsc --noEmit`) for any bun command; it is not a failure — trust the exit code.
- **`bun run typecheck` is clean on Windows** and unaffected by the two variables above.

---

## Troubleshooting

- **Daemon won't start / "Could not start the INCEPTION daemon":** the CLI prints the tail of `$INCEPTION_HOME/daemon.log`. Check provider variables and permissions on `$INCEPTION_HOME`, then run `bun src/daemon.ts` in the foreground to see full output.
- **Check status:** `inception daemon status` (returns JSON with `ok`, `version`, `pid`, `maxAgents`, `slots`). Stop with `inception daemon stop`.
- **Stale endpoint/pid:** `inception daemon stop` waits for the endpoint to disappear; if the process was killed hard, remove `$INCEPTION_HOME/daemon.pid` and `daemon.json` (plus `daemon.sock` on POSIX) or use a fresh `INCEPTION_HOME`. The next daemon start overwrites the discovery file automatically.
- **Daemon exits when idle:** expected after 15 minutes with no connected clients and no running/queued agents; the next CLI command auto-starts it and reloads persisted sessions.
- **UI detached but work continues:** reattach with `inception --resume <sessionId>` (see `inception sessions`).
- **"older than this CLI" / unknown RPC method:** after a self-update the old daemon can survive while it is busy, so the fresh CLI/TUI attaches to it and newer RPCs (`wire.clear`, image prompts, `agent.compact`) fail. The update prints `inception: daemon vX.Y.Z is still running (busy) — new features need it restarted; it will exit when idle`; the TUI shows `daemon vX.Y.Z is older than this CLI vA.B.C — restart inception to enable new commands` on connect, and `/cleanup`, an image prompt or `/compact` reports `cleanup: the running daemon is older than this CLI (vA.B.C) and has no wire.clear — restart inception to enable it` (or `prompt: … has no image attachments …`, `compact: … has no agent.compact …`). Restart inception once the agents finish; nothing is lost.
- **Agent appears stuck queued:** the global cap is full — check `slots r/m` in the header or `inception maxagents`; raise the cap with `/maxagents N` or wait for running agents to finish. TO itself is never queued.
- **Provider errors:** run `inception providers list`, `inception model`, and `inception models <provider> --json` to check the active route/key/model. HTTP failures surface in agent logs and the TUI banner. Verify the endpoint is OpenAI-compatible (the harness posts to `<baseUrl>/chat/completions`). Add or fix a route with `inception providers add` / `inception providers use`; override a single model with `inception model <id>`.
- **Windows: no window flash / daemon survives terminal close:** the daemon is spawned detached with `windowsHide` and ignores `SIGHUP`; `/quit` or closing the TUI leaves agents running. To force-stop, use `inception daemon stop`.
- **Windows: a custom tool fails with "bash interpreter not available":** create tools with `powershell`, `python`, or `node` on Windows (or install Git Bash and ensure `bash` is on `PATH`).
- **Clean slate:** point `INCEPTION_HOME` at a new directory; existing `~/.inception` data is left untouched.
