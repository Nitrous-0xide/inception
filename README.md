<div align="center">

# INCEPTION

### One prompt. An entire engineering team.

Recursive, autonomous AI agents for engineering work — in a terminal you already know.

[![CI](https://github.com/Nitrous-0xide/inception/actions/workflows/ci.yml/badge.svg)](https://github.com/Nitrous-0xide/inception/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/Nitrous-0xide/inception?display_name=tag&sort=semver)](https://github.com/Nitrous-0xide/inception/releases/latest)

</div>

![INCEPTION agent hierarchy](site/assets/og.png)

INCEPTION gives one request to **TO**, the layer-0 orchestrator. TO breaks the work into parallel streams, delegates to layer N agents, coordinates their findings, and brings one answer back to you. The daemon keeps the session alive while the work runs.

## Why it feels different

| Recursive by design | Persistent by default | Bring your own model | Made for the terminal |
| --- | --- | --- | --- |
| Agents can delegate to another layer whenever the work needs it. | Close the UI, reopen it later, and pick up the same session and transcript. | Use OpenAI-compatible APIs, hosted providers, or local runtimes. | Watch the family tree, messages, tools, and progress in a focused TUI. |

## Start in under a minute

Prebuilt binaries need no Bun installation.

### Linux

```sh
curl -fsSL https://github.com/Nitrous-0xide/inception/releases/latest/download/install.sh | sudo sh
inception
```

### Windows PowerShell

```powershell
irm https://github.com/Nitrous-0xide/inception/releases/latest/download/install.ps1 | iex
inception
```

Then ask for something with enough surface area to branch:

```text
Audit the authentication flow, identify the risky paths, and propose a small patch with tests.
```

TO handles the decomposition. You stay in one conversation.

## A run, at a glance

```text
You
 └─ TO [L0]  understands the request and assigns the work
     ├─ [L1] traces the authentication flow
     │   └─ [L2] checks the edge cases
     ├─ [L1] drafts the patch
     └─ [L1] writes and runs the tests

     findings travel back through the tree and return to TO
```

The global agent cap keeps concurrency predictable. Work that exceeds the available slots queues automatically, while the daemon persists the session and continues working in the background.

## Use it your way

```sh
# Interactive TUI with the agent map and live transcript
inception

# One-shot automation for scripts and CI
inception -p "Review src/runtime.ts for cancellation bugs"

# Reattach to a saved session
inception --resume <session-id>

# Inspect the background runtime
inception daemon status
```

The TUI includes searchable model and theme pickers, slash commands, image attachments, voice dictation, context compaction, and lossless recall. The print mode streams TO's answer to stdout so INCEPTION also works as a shell building block.

## Use the model you already have

INCEPTION speaks the OpenAI-compatible chat-completions protocol. Select a hosted provider or point it at a local runtime:

```sh
export OPENROUTER_API_KEY=...
inception providers use openrouter --model auto

# Local models need no API key
inception providers use ollama --model llama3.2
```

Provider discovery, custom routes, model selection, environment variables, and Windows setup are covered in the [reference](docs/REFERENCE.md).

## Explore the docs

- [Complete reference](docs/REFERENCE.md) — installation details, commands, providers, daemon behavior, TUI controls, files, tests, and troubleshooting.
- [Architecture and runtime rules](docs/SPEC.md) — how layers, messages, scheduling, and tools fit together.
- [Documentation index](docs/README.md) — implementation notes, Windows guidance, frame pins, and release notes.

## Develop locally

Requires [Bun](https://bun.sh).

```sh
bun install
bun src/cli.ts       # run the TUI from source
bun test
bun run typecheck
```

The project is written in Bun and TypeScript with zero runtime dependencies. Changes to rendering and runtime behavior are covered by the test suite in `test/`.

## Find INCEPTION

- [Releases](https://github.com/Nitrous-0xide/inception/releases)
- [Issues](https://github.com/Nitrous-0xide/inception/issues)

<div align="center">

**One prompt in. A coordinated result out.**

</div>