# INCEPTION — Providers + Windows build spec (phase 2)

Shared types already updated in `src/types.ts`:
- `CustomProviderConfig { baseUrl; apiKey?; apiKeyEnv?; model?; models?; headers?; label?; createdAt? }`
- `InceptionConfig { maxAgents; baseUrl?; apiKey?; model?; maxSteps?; maxTokens?; defaultCwd?; provider?; providers?: Record<string, CustomProviderConfig> }`
- `ProviderConfig { baseUrl; apiKey; model; maxTokens?; source; provider?; headers? }`
- `ProviderInfo`, `ActiveProviderInfo`
- `ChatOptions.headers?: Record<string,string>` (llm.ts now sends them)
- `LibraryToolMeta.interpreter` now includes `"powershell"`.

`src/config.ts` paths now include `endpointFile` (`<home>/daemon.json`) and `modelsCacheFile` (`<home>/models-cache.json`).

---

## Agent P1 — `src/providers.ts` + `test/providers.test.ts`

You own `src/providers.ts` and `test/providers.test.ts` only. Do not edit other files.

### Built-in presets (OpenAI-compatible endpoints)

`export interface ProviderPreset { id: string; label: string; baseUrl: string; envKeys: string[]; apiKeyOptional?: boolean; defaultModel?: string; models?: string[]; headers?: Record<string,string>; docs?: string; }`

Include at least these presets (verify URLs are right; extra headers where standard, e.g. OpenRouter `HTTP-Referer`/`X-Title` optional — don't require):
- openai (`https://api.openai.com/v1`, `OPENAI_API_KEY`, static fallback models gpt-4.1, gpt-4.1-mini, gpt-4o, gpt-4o-mini, o3, o4-mini)
- openrouter (`https://openrouter.ai/api/v1`, `OPENROUTER_API_KEY`)
- deepseek (`https://api.deepseek.com/v1`, `DEEPSEEK_API_KEY`, static deepseek-chat/deepseek-reasoner)
- groq (`https://api.groq.com/openai/v1`, `GROQ_API_KEY`)
- together (`https://api.together.xyz/v1`, `TOGETHER_API_KEY`)
- fireworks (`https://api.fireworks.ai/inference/v1`, `FIREWORKS_API_KEY`)
- mistral (`https://api.mistral.ai/v1`, `MISTRAL_API_KEY`)
- xai (`https://api.x.ai/v1`, `XAI_API_KEY`)
- perplexity (`https://api.perplexity.ai`, `PERPLEXITY_API_KEY`, static sonar/sonar-pro/sonar-reasoning)
- cerebras (`https://api.cerebras.ai/v1`, `CEREBRAS_API_KEY`)
- sambanova (`https://api.sambanova.ai/v1`, `SAMBANOVA_API_KEY`)
- nebius (`https://api.studio.nebius.ai/v1`, `NEBIUS_API_KEY`)
- hyperbolic (`https://api.hyperbolic.xyz/v1`, `HYPERBOLIC_API_KEY`)
- novita (`https://api.novita.ai/v3/openai`, `NOVITA_API_KEY`)
- siliconflow (`https://api.siliconflow.cn/v1`, `SILICONFLOW_API_KEY`)
- moonshot (`https://api.moonshot.cn/v1`, `MOONSHOT_API_KEY`)
- zhipu (`https://open.bigmodel.cn/api/paas/v4`, `ZHIPU_API_KEY`)
- dashscope (`https://dashscope-intl.aliyuncs.com/compatible-mode/v1`, `DASHSCOPE_API_KEY`)
- ark (`https://ark.cn-beijing.volces.com/api/v3`, `ARK_API_KEY`)
- gemini (`https://generativelanguage.googleapis.com/v1beta/openai`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`)
- github (`https://models.inference.ai.azure.com`, `GITHUB_TOKEN`)
- huggingface (`https://router.huggingface.co/v1`, `HF_TOKEN`, `HUGGINGFACE_TOKEN`)
- requesty (`https://router.requesty.ai/v1`, `REQUESTY_API_KEY`)
- openkodo (`https://api.openkodo.ai/v1`, `INCEPTION_OPENKODO_API_KEY`, `OPENKODO_API_KEY`)
- ollama (`http://localhost:11434/v1`, apiKeyOptional, `OLLAMA_API_KEY`)
- lmstudio (`http://localhost:1234/v1`, apiKeyOptional, `LMSTUDIO_API_KEY`)
- llamacpp (`http://localhost:8080/v1`, apiKeyOptional)
- vllm (`http://localhost:8000/v1`, apiKeyOptional, `VLLM_API_KEY`)

Order matters for auto-selection from env keys: put hosted providers in a sensible order, openkodo after them, local providers near the end (never auto-select a local provider unless explicitly requested or config.provider set).

### Exports (exact names)

```ts
export interface ProviderPreset { ... }
export const PROVIDER_PRESETS: ProviderPreset[];
export function getPreset(id: string): ProviderPreset | undefined;

// URL handling
export function normalizeBaseUrl(raw: string): string;
export function candidateBaseUrls(raw: string): string[];

// model helpers
export function isLikelyChatModel(id: string): boolean;
export function pickAutoModel(models: string[], preferred?: string[]): string | undefined;
export interface ModelCacheEntry { baseUrl: string; models: string[]; fetchedAt: number; }
export function readModelCache(): Record<string, ModelCacheEntry>;
export function getCachedModels(key: string, baseUrl?: string): { models: string[]; fetchedAt: number } | null;
export function setCachedModels(key: string, baseUrl: string, models: string[]): void;

// auto-detection against a user-provided API route
export interface DetectModelsResult { baseUrl: string; models: string[]; tried: Array<{ url: string; ok: boolean; status?: number; error?: string }>; }
export async function detectModels(opts: { baseUrl: string; apiKey?: string; apiKeyEnv?: string; headers?: Record<string,string>; timeoutMs?: number; signal?: AbortSignal; }): Promise<DetectModelsResult>;

// resolution
export interface ProviderResolution { name: string; kind: "builtin" | "custom" | "legacy" | "pi" | "openkodo"; baseUrl: string; apiKey: string; model: string; headers?: Record<string,string>; source: string; keySource: string; models: string[]; maxTokens?: number; }
export function resolveProviderDetailed(config?: InceptionConfig, opts?: { requireModel?: boolean }): ProviderResolution;
export async function resolveProviderAsync(config?: InceptionConfig): Promise<ProviderResolution>;
export function resolveProvider(config?: InceptionConfig): ProviderConfig; // wrapper -> {baseUrl, apiKey, model, maxTokens, source, provider, headers}
export function listProviders(config?: InceptionConfig): { active: ActiveProviderInfo | null; providers: ProviderInfo[] };
export function resolveNamedProvider(name: string, config?: InceptionConfig): { name: string; kind: "builtin" | "custom"; baseUrl: string; apiKey: string; keySource: string; headers?: Record<string,string>; model: string; models: string[]; preset?: ProviderPreset; entry?: CustomProviderConfig };
```

### Behavior requirements

- `normalizeBaseUrl`: trim; if no scheme prepend `http://` for localhost/127.*/0.0.0.0/[::1]/10.*/192.168.* else `https://`; strip trailing `/`; strip trailing `/chat/completions`; keep API version paths (`/v1`, `/v1beta/openai`, `/api/paas/v4`, `/api/v3`, `/v3/openai`, `/compatibility/v1`, etc.).
- `candidateBaseUrls(raw)`: normalized plus a `/v1` variant when the path does not already end in a version-like segment. Deduplicate. Order: if normalized has an explicit version-like path use it first then `/v1` variant; if bare host try normalized then `${normalized}/v1` (for localhost prefer `${normalized}/v1` first maybe — choose sensible).
- `detectModels`: for each candidate, `GET {base}/models` with `Accept: application/json`, optional `Authorization: Bearer <key>` when key non-empty (resolve `apiKey || env[apiKeyEnv]`), plus custom headers. Timeout 12s (AbortSignal.any). Accept JSON shapes: array of strings, `{data:[{id}]}`, `{models:[{id|name}]}`, `{data:[...strings]}`. Deduplicate/non-empty ids, sort case-insensitively. Return first candidate with non-empty models (set canonical `baseUrl` to that candidate). If all fail/empty, throw Error with a concise summary of tried URLs/statuses.
- `isLikelyChatModel`: filter obvious non-chat ids (`embed`, `whisper`, `tts`, `dall-e`, `moderation`, `realtime`, `audio`, `transcribe`, `speech`, `rerank`, `guard`, `image`, `sora`, `stable-diffusion`, `flux`).
- `pickAutoModel(models, preferred?)`: pick first from `preferred` present in models; else first chat-likely model preferring sensible families (chat/gpt-4/gpt-4o/deepseek-chat/claude/gemini-flash etc.) then first model; undefined on empty.
- Cache: read/write `<getPaths().modelsCacheFile>` (import `getPaths`, `loadConfig`, `saveConfig` from `./config` — no cycle: config does not import providers). Atomic write, ignore corrupt. Key strings like `"openrouter"` or `"url:<normalized>"`.
- Key resolution for custom entries: inline `apiKey` (non-empty) → `env[apiKeyEnv]` → `env[INCEPTION_<UPPER_SLUG>_API_KEY]` → `env[<UPPER_SLUG>_API_KEY]` → preset env keys if name matches preset → `""` (custom keys are optional). keySource strings: `"config"`, `"env:VARNAME"`, `"none"`, `"optional"` (for apiKeyOptional presets with no key).
- Provider selection precedence:
  1. `INCEPTION_PROVIDER` env → named provider (custom entry in config.providers, else preset). Env `INCEPTION_BASE_URL`, `INCEPTION_API_KEY`, `INCEPTION_MODEL` override fields.
  2. `config.provider` → named provider (env overrides still apply).
  3. Legacy direct route: `INCEPTION_BASE_URL`/`OPENAI_BASE_URL`/`config.baseUrl` (+ key from `INCEPTION_API_KEY`/`OPENAI_API_KEY`/`config.apiKey`; allow empty key when baseUrl came from env and is local, otherwise require a key) and model `INCEPTION_MODEL`/`OPENAI_MODEL`/`config.model`.
  4. Auto-select first preset (in preset order) whose envKeys has a non-empty env value. Model: `INCEPTION_MODEL`/`OPENAI_MODEL`/`config.model` > preset.defaultModel > static models[0] > cached models[0].
  5. Auto-select first configured custom provider in `config.providers` (with baseUrl and either key or any key allowed) — model entry.model > config.model > entry.models[0] > cached[0].
  6. `~/.pi/agent/models.json` first provider with baseUrl+apiKey (model env `INCEPTION_MODEL`/`config.model` > first model id).
  7. `~/.config/openkodo/config.json` (`base_url + "/v1"`, api_key, model `INCEPTION_MODEL`/`config.model` > "deepseek-v4.1-flash-1214").
  8. Throw a helpful Error mentioning `inception providers add`, `inception providers use`, or `INCEPTION_BASE_URL/API_KEY/MODEL`.
- If a named provider is selected but no key for a non-optional built-in: throw clear error naming the missing env vars and `inception providers use <name> --key ...`. If no model available and `requireModel` is true (default): throw mentioning `inception model <id>` / `inception models`. `resolveProviderDetailed({requireModel:false})` returns model possibly `""`.
- `resolveProviderAsync(config?)`: try `resolveProviderDetailed(config, {requireModel:false})`; if selection has no model, call `detectModels` with its baseUrl/key/headers; `pickAutoModel`; if still none throw. Persist chosen model via `saveConfig({ ...(selection.kind === "builtin" || selection.kind === "custom" ? { provider: selection.name } : {}), model: picked })` ONLY when the selection came from env/config auto (not legacy/pi/openkodo with explicit model? Saving `model` is fine; for legacy/pi/openkodo just return without saving to avoid surprising config writes — but for auto-selected builtin/custom, save provider+model so next time it's stable). Also update cache entry `setCachedModels(selection.name, baseUrl, models)`.
- `listProviders(config?)`: entries for all PROVIDER_PRESETS (kind builtin) plus any config.providers entries not matching presets (kind custom); when a preset also has an override entry, include entry fields (baseUrl/model/models/headers merged) and kind builtin. `configured` = baseUrl present and (key resolvable or apiKeyOptional) or entry exists; `keySource`; `envKeys`; `models` (entry.models || cached || preset.models || []); `cachedModels`/`fetchedAt` if cache; `defaultModel` (entry.model || preset.defaultModel); `active` comparing resolved provider name (try resolveProviderDetailed with requireModel false in try/catch; env INCEPTION_PROVIDER/config.provider/auto detection); `docs`. `active` in result = `{provider, model, baseUrl, source, keySource}` from resolution or null.

Tests `test/providers.test.ts` (mock `Bun.serve` HTTP server, temp `INCEPTION_HOME` = temp dir for cache/config; restore env vars):
- normalizeBaseUrl cases (bare host, localhost http, trailing slash, `/chat/completions` suffix, version paths preserved).
- candidateBaseUrls dedupe/order.
- detectModels: `{data:[{id}]}`, array, `{models:[{name}]}`, fallback from bare host to `/v1/models`, Authorization header sent when key set and absent when empty, custom headers, all-fail error, timeout/abort maybe.
- pickAutoModel/isLikelyChatModel filtering.
- cache roundtrip/corrupt ignored.
- resolution precedence: INCEPTION_PROVIDER custom, config.provider builtin + env key, legacy env route, auto-select env key preset, custom provider auto-select, pi models.json fallback (write temp HOME? models.json uses homedir() — can't easily override os.homedir; skip pi/openkodo tests or test via exported helper? Keep robust; you may not need to test pi path).
- resolveProviderAsync auto-detects model from mock server when no model configured and persists provider+model; custom provider with `--model` works without detection.
- listProviders includes active marker and all presets.

Run `bun test test/providers.test.ts` and `bunx tsc --noEmit` (repo should stay clean). Report results + any deviations.

---

## Agent W1 — Windows transport: `src/protocol.ts` + tests

You own `src/protocol.ts` and new `test/protocol-transport.test.ts` (keep existing `test/protocol.test.ts` passing; do not edit other src files).

Requirements:
- Keep existing API backward compatible: `RpcClient.connect(socketPath: string, timeoutMs?)`, `RpcServer({socketPath, onRequest, onOpen, onClose})`.
- Add `export type RpcEndpoint = { transport?: "unix"; path: string } | { transport: "tcp"; host: string; port: number; token?: string };`
- `RpcClient.connect(endpoint: string | RpcEndpoint, timeoutMs?)`: string = unix path as before. TCP endpoint uses `Bun.connect({ hostname, port, socket })`. If endpoint has `token` (or string? no), perform automatic auth handshake first: send `{id: 0-ish, method: "__auth", params: { token }}` and await `{result:{ok:true}}` before resolving connect. If auth fails, reject connect and close.
- `RpcServer` constructor opts add:
  ```ts
  export interface RpcServerOptions {
    socketPath?: string;
    tcp?: { host?: string; port?: number; token?: string };
    token?: string; // optional auth token for unix mode too
    onRequest: (req: RpcRequest) => Promise<any> | any;
    onOpen?: () => void;
    onClose?: () => void;
  }
  ```
  Support `socketPath` (unix) OR `tcp` (`Bun.listen({ hostname, port, socket })`, port 0 = ephemeral; host default "127.0.0.1"). Expose `address(): RpcEndpoint` returning actual bound endpoint (tcp port from server.port or fallback; unix path) and keep `clientCount`, `start()`, `broadcast()`, `close()`. `start()` unlinks stale unix socket as before; TCP no file.
- Auth: when token configured (tcp.token or opts.token), each incoming connection starts unauthenticated; the first request must be `method === "__auth"` with `params.token` equal (constant-time-ish compare fine); reply `{id, result:{ok:true}}` and mark authed. Any other request before auth → reply error `"Unauthorized"` and close connection. Wrong token → reply error `"Unauthorized"` and close. Do not forward `__auth` to `onRequest`. Broadcast only to authed connections. When no token configured, no handshake required (existing tests unaffected). `onOpen` fires on socket open as before; `onClose` on close.
- Handle partial NDJSON/chunk/multibyte as before; close cleanly (remove unix socket only in unix mode; close all clients); `close()` idempotent.
- Tests `test/protocol-transport.test.ts`: TCP server on 127.0.0.1 port 0 with token; `address()` gives actual port; client with token works (call + event broadcast); wrong/missing token rejected; TCP without token works; Unix with token works; old tests `bun test test/protocol.test.ts test/protocol-transport.test.ts` pass; `bunx tsc --noEmit` clean.

---

## Agent W2 — Windows tooling, launchers, docs

You own `src/tools.ts`, `src/library.ts`, `src/daemon.ts`?? NO — do not edit daemon/cli/runtime/protocol/config/types. Own: `src/tools.ts`, `src/library.ts`, `bin/inception.cmd`, `bin/inception.ps1`, `bin/inception.mjs`, `package.json` (bin field only), `README.md` (add Windows section; do not remove existing content), `test/windows-tools.test.ts`. Do not run bun install.

Requirements:
- `src/tools.ts`: add exported `buildShellCommand(command: string, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string[]`:
  - POSIX: default `["bash","-lc",command]`; `env.INCEPTION_SHELL` override: if basename is sh/bash/zsh → `[shell,"-lc",command]`, else `[shell,"-c",command]`.
  - win32: default `["powershell.exe","-NoLogo","-NoProfile","-NonInteractive","-Command",command]`; `env.INCEPTION_SHELL` values: `cmd` → `["cmd.exe","/d","/s","/c",command]`, `pwsh` → `["pwsh.exe","-NoLogo","-NoProfile","-NonInteractive","-Command",command]`, `powershell` → powershell.exe form, `bash` → `["bash","-lc",command]`; unknown value → use `[value,"-Command",command]` for win32? Better `[value, "-c", command]` generic.
  - Use it in `execShell` instead of hard-coded bash. Keep timeout/abort/output behavior and existing tests passing.
- `execCustomTool` interpreters:
  - Add export `buildInterpreterCommand(tool: {meta:{interpreter,scriptPath}}, platform?: NodeJS.Platform, env?: NodeJS.ProcessEnv): string[]`.
  - `powershell`/`pwsh`: on win32 prefer `pwsh.exe` if found (`Bun.which("pwsh")`) else `powershell.exe`, args `-NoLogo -NoProfile -NonInteractive -File <scriptPath>`; on POSIX if `pwsh` available use `pwsh -NoLogo -NoProfile -NonInteractive -File <scriptPath>`, else throw clear Error.
  - `python`: env `INCEPTION_PYTHON` override; win32 default `python`; POSIX default `python3`.
  - `node`: env `INCEPTION_NODE` override or `node`.
  - `bash`: env `INCEPTION_BASH` override; on win32 check `Bun.which("bash")`; if none throw Error "bash interpreter not available on Windows; use python, node, or powershell".
  - Keep passing args JSON on stdin + env vars; timeout 60s; output formatting unchanged.
- `src/tools.ts` `create_tool` schema enum add `"powershell"` (interpreter property).
- `src/library.ts`: support interpreter `"powershell" | "pwsh"` normalized to `"powershell"`: extension `.ps1`, metadata interpreter "powershell", script written with `# INCEPTION custom tool (PowerShell)` comment if no `#` header; validation error message updated; `toolDefs()` picks up metadata automatically. Update `LibraryToolMeta` type already includes powershell (types.ts updated). Existing library tests must keep passing (check if tests assert error message or enum length; adjust code not tests unless a test asserts old behavior — if old tests fail because enum expanded, update those specific assertions in `test/library.test.ts`? You own only listed files, so report if needed instead of editing library.test? Actually best to keep toolDefs schema same except enum expanded; library tests probably fine).
- Launchers:
  - `bin/inception.mjs`: `#!/usr/bin/env bun` cross-platform launcher that resolves and imports `../src/cli.ts` via `import.meta.url` / `fileURLToPath` / `path.resolve` (no bash). Test `bun bin/inception.mjs --version`.
  - `bin/inception.cmd`: `@echo off` + `setlocal` + `bun "%~dp0inception.mjs" %*` (or `%~dp0..\src\cli.ts`; mjs safer).
  - `bin/inception.ps1`: `#!/usr/bin/env pwsh`-less PowerShell script: `$ErrorActionPreference = "Stop"; & bun (Join-Path $PSScriptRoot "inception.mjs") @args`.
  - Update `package.json` `"bin": {"inception": "./bin/inception.mjs"}` (keeps existing bash launcher working for the symlink).
- `README.md`: add a clear "Windows" section: requires Bun for Windows; run via `bin\inception.cmd`, PowerShell `bin\inception.ps1`, or `bun bin\inception.mjs` / `bun src\cli.ts`; data under `%USERPROFILE%\.inception`; daemon uses loopback TCP + token discovery file instead of Unix sockets automatically on Windows; default `shell` tool runs PowerShell (override with `INCEPTION_SHELL=cmd|pwsh|bash`); custom tools support `python`, `node`, `powershell` (bash only if available); terminal needs ANSI support (Windows Terminal recommended); note provider commands (being added) without breaking existing docs.
- `test/windows-tools.test.ts`: buildShellCommand for linux/darwin/win32 with/without INCEPTION_SHELL; buildInterpreterCommand for python/node/powershell/bash including win32 defaults and unavailable bash error (pass platform explicitly, avoid depending on host); library createTool with powershell interpreter in temp INCEPTION_HOME produces .ps1 + metadata + toolDefs; existing tests `bun test test/tools.test.ts test/library.test.ts test/windows-tools.test.ts` pass; `bunx tsc --noEmit` clean.

---

## Agent W3 — Windows compatibility audit (read-only)

Do NOT edit source. Scan all of `src/` (and `bin/`, `package.json`, README) for POSIX-only assumptions and report concrete Windows issues with file:line and recommended fix. Read `docs/SPEC-PROVIDERS-WINDOWS.md` to know what W1/W2 are changing (ignore those already-covered items). Focus on:
- path handling (`/tmp`, `/`, `~`, path separators, `readlink -f`, bash launcher, shebangs, chmod, symlink assumptions)
- process/signal handling (`SIGHUP`, SIGTERM, `process.kill`, detached spawn, pid files, openSync fds)
- Unix-socket assumptions vs TCP discovery (coordinated with W1)
- terminal/TUI raw mode (`process.stdin.setRawMode`, ANSI escapes, alt screen, resize events, `\r\n`) on Windows terminals
- shell/tool/path edge cases (`resolveToolPath`, `isAbsolute`, drive letters, `execShell` bash, custom tool interpreters)
- atomic file replace (renameSync), file modes 0o600, config/home resolution (`os.homedir()` vs USERPROFILE), session id validation on Windows reserved names
- tests that hardcode `/tmp` or Unix sockets (list them, note whether core code affected)
Write `docs/WINDOWS-AUDIT.md` with prioritized findings (blocker/major/minor) and end with a summary of what still needs changing after W1/W2's scope. Keep it concise and actionable.
