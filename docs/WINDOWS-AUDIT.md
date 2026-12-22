# INCEPTION — Windows compatibility audit (Agent W3)

Read-only audit of `src/`, `bin/`, `package.json`, `README.md`, `test/` against `docs/SPEC-PROVIDERS-WINDOWS.md`.
Snapshot taken while W1/W2 and transport work were landing; line numbers are from the current tree.

Line numbers refer to the tree at snapshot time; the TUI has since been redesigned and several of these anchors
(notably B1 and M9 in `src/tui.ts`, m6 in `src/render.ts`) have moved. See docs/REFERENCE.md "The TUI" for current behaviour.

Already covered elsewhere (not repeated below): `src/protocol.ts` TCP transport/auth (`test/protocol-transport.test.ts`),
`src/endpoint.ts` + `src/daemon.ts` + `src/cli.ts` TCP discovery/token wiring, `buildShellCommand` /
`buildInterpreterCommand` in `src/tools.ts`, `powershell` in `src/library.ts` + `create_tool` (incl. `runtime.ts:1265-1272`),
`bin/inception.mjs|.cmd|.ps1` + `package.json` bin, README "Windows" section.

Verified OK: `homedir()` (`node:os`) resolves `%USERPROFILE%` on Windows; `resolveToolPath`/`isInsideDir`/`sessionFilePath`
use `node:path` (`isAbsolute`, `resolve`, `relative`, `sep`) so drive letters/UNC work; TUI frames already use `\r\n` and the
key parser accepts both `\r` and `\n` and raw `\x03`; `Bun.spawn` accepts numeric fds for stdio on Windows per its types.

---

## BLOCKER

### B1. TUI signal registration is unguarded and self-kills with POSIX signals — `src/tui.ts:1165-1177`
`for (const sig of ["SIGINT","SIGTERM","SIGHUP"]) process.on(sig, ...)` runs outside the `try` at `src/tui.ts:1179`
and is not wrapped in try/catch (contrast `src/daemon.ts:325-346`, which guards exactly because not all signals exist on
Windows). The handler then calls `process.kill(process.pid, sig)`; on Windows `SIGHUP` is not a real signal and
`process.kill(pid, "SIGHUP")` throws `ERR_UNKNOWN_SIGNAL` (caught → `process.exit(1)`), and `SIGTERM`/`SIGINT` self-kill is
`TerminateProcess` (no graceful exit code). If `process.on("SIGHUP")` throws in Bun on Windows, the TUI never draws.
**Fix:** wrap each registration in try/catch (filter to signals that register); after `cleanup()` call
`process.exit(process.platform === "win32" ? 0 : 130)` instead of re-raising a signal on win32 (or `process.kill` only on POSIX).
Also listen for `SIGBREAK` on win32 if you want Ctrl+Break handled.

### B2. Test suite forces Unix sockets on Windows — `test/daemon.test.ts:54-62,94,142,428,441,459,463`, `test/protocol.test.ts:21`
`startTestDaemon` always passes `socketPath`, and `connectClient` connects to that string, which pins `RpcServer`/`RpcClient`
to the Unix transport even on win32 (Bun on Windows has no Unix domain sockets). `test/protocol.test.ts:21` hardcodes
`/tmp/inc-<pid>-<n>.sock`. `await bun test` therefore cannot run on Windows, which blocks verifying any Windows build.
**Fix:** make tests transport-agnostic — omit `socketPath` on win32 (or pass `tcp: {port:0}`), connect via
`handle.server.address()` / `toRpcEndpoint(readEndpointFile())`, assert `existsSync(getPaths().endpointFile)` and pid file
instead of `existsSync(socketPath)`; in `test/protocol.test.ts` use `join(tmpdir(), ...)` and skip Unix cases on win32
(or run them through TCP). `test/protocol-transport.test.ts` unix sections need the same treatment.

---

## MAJOR

### M1. Daemon autostart spawns a visible console window on Windows — `src/cli.ts:196-204`
`Bun.spawn([bunBin, daemonScript, "--daemon"], { detached: true, ... })` without `windowsHide`. On Windows a detached
spawn gets its own console (visible window flash on every implicit daemon start, and a window that can be closed/terminated).
**Fix:** add `windowsHide: true` (supported by `Bun.spawn`, see `bun-types` `windowsHide`); keep `detached: true` so the
daemon survives the launching CLI exiting. (Numeric `logFd` for stdout/stderr is supported on Windows per Bun types.)

### M2. Daemon CLI messages always print `daemon.sock`, even on TCP — `src/cli.ts:606,613`
`daemon run` / `daemon start` print `paths.socketFile`; on Windows the daemon listens on loopback TCP and no such file exists.
**Fix:** print the actual endpoint from `readEndpointFile()` / `server.address()` (e.g. `tcp 127.0.0.1:<port>` vs `unix <path>`).

### M3. `proc.kill()` does not kill the process tree on Windows — `src/tools.ts:504-507` (execShell), `src/tools.ts:716-719` (execCustomTool)
On Windows `Subprocess.kill()` is `TerminateProcess` on the direct child only. `shell` runs `powershell.exe`/`cmd.exe`,
and custom tools may spawn children; on timeout, abort/cancel, the grandchildren keep running and may hold files/locks.
**Fix:** on win32 kill the tree — e.g. `Bun.spawn(["taskkill","/PID",String(proc.pid),"/T","/F"], {stdout:"ignore",stderr:"ignore"})`
(or `cmd /c taskkill ...`), or create the child in a Job Object with kill-on-close. Apply to both execShell and execCustomTool.

### M4. PowerShell `-Command` argument quoting is fragile — `src/tools.ts:386-403` (`buildShellCommand` win32 branch)
The agent's command string is passed as one `-Command` argv element through Bun's Windows command-line escaping and then
PowerShell's own parser: embedded double quotes, `$variables`, newlines, `&`/`|` and `%` can be re-parsed/mangled differently
than in bash. **Fix:** for the win32 default and `pwsh`/`powershell` overrides, wrap the command and send it via
`-EncodedCommand <base64(UTF-16LE)>` instead of `-Command <raw>`, so quoting is deterministic. Same consideration for
`buildInterpreterCommand` PowerShell tools if args contain user text (there args go via stdin/env, so `-File` is fine).

### M5. PowerShell 5.1 redirected stdout is not UTF-8 — `src/tools.ts:393-395` (`shell` win32 default) and `src/tools.ts:443-456` (powershell custom tools)
`powershell.exe` writes non-ASCII output in the OEM code page when stdout is redirected, so `stdout` captured by Bun
(e.g. `Get-ChildItem`, file listings, box-drawing/Chinese text) becomes mojibake. **Fix:** prepend
`[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding;` to the command
(or in the `.ps1` header written by `library.ts` for powershell tools), and/or set `PYTHONIOENCODING=utf-8` /
`chcp 65001` context for cmd.

### M6. Atomic replace has no retry/fallback on Windows — `src/store.ts:254-255`, `src/config.ts:105-106`, `src/library.ts:72-81`
`renameSync(tmp, target)` over an existing file can fail with `EPERM`/`EBUSY` on Windows when the target is momentarily
open (antivirus/indexer, another reader). `library.ts:atomicWrite` deletes the tmp and rethrows; `store.writeNow` throws
(caught best-effort on debounced saves, surfaced on `flush()`); `saveConfig` throws to the CLI. `src/endpoint.ts:66-78` and
`src/daemon.ts:365-375` already have a direct-write fallback; the other three do not.
**Fix:** extract one shared `atomicWriteFile(path, data, opts)` helper: write tmp → `renameSync` with 3-5 retries + small
delay → fallback direct `writeFileSync(target)` (and unlink tmp). Use it in store/config/library/endpoint/daemon/pid.

### M7. Windows reserved device names / trailing dots / case-insensitive collisions — `src/store.ts:36-51`, `src/library.ts:41-46, 42, 506-513, 303-318`
`SAFE_SESSION_ID` and `slugify` accept `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9` (case-insensitive, and
reserved with any extension: `CON.json`, `con.sh`, `nul.json`), and slugs may end with `.`/space. On Windows
`CON.json`/`tools\con.json`/`skills\con\SKILL.md` open the console/NUL device (write appears to succeed but vanishes,
or fails with EPERM). Also session ids differing only by case (`S1` vs `s1`) map to the same NTFS file, and
`listSessionIds()` cannot distinguish them.
**Fix:** add a shared `isWindowsSafeName(name)` check to `isValidSessionId` and to `slugify`/`createTool`/`createSkill`:
reject `/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i` and trailing `[. ]`; on win32 either reject or suffix
reserved slugs (e.g. append `-tool`) and lowercase/normalize session ids (or reject ids that collide case-insensitively
with an existing file).

### M8. `~` expansion is incomplete for Windows paths — `src/tools.ts:23-30`, `src/runtime.ts:567`, `src/config.ts:28-32`
- `resolveToolPath` expands only `~` and `~/...`, not `~\...` (what Windows users/agents write).
- `runtime.createSession` (`src/runtime.ts:567`) / `config.defaultCwd` do `resolvePath(opts.cwd || ...)` with no tilde
  expansion; PowerShell/cmd do not tilde-expand arguments to native executables, so `inception -C ~/proj` on Windows
  resolves to `<cwd>\~\proj` and fails.
- `getHome()` does not expand `~` in `INCEPTION_HOME`.
**Fix:** add a shared `expandHome(p)` handling `~`, `~/`, `~\` (using `homedir()`), use it in `resolveToolPath`,
`InceptionRuntime.createSession`/`defaultCwd`, and `getHome()`.

### M9. TUI resize/raw-mode on Windows terminals — `src/tui.ts:1195, 1180-1181, 895-908`
The TUI relies on `stdout.on("resize", onResize)`; on Windows this depends on Bun emulating resize events for conhost,
which is not guaranteed (Windows has no SIGWINCH). `termSize()` re-reads `stdout.columns/rows` on every redraw, and the
redraw timer runs every `TICK_MS` (100 ms) and checks the size on every tick — before any frame-diff skip — so a width
change is picked up within one tick **if** Bun updates `columns/rows`; verify. `stdin.setRawMode(true)` on Windows is
Bun's console raw mode; verify arrow keys/Esc work in both Windows Terminal and legacy conhost (if raw mode is
unavailable, the TUI silently degrades to line input and is unusable).
**Fix:** track last `{width,height}` and call `redraw(true)` from the timer when `termSize()` changes (resize-event
independent); verify `setRawMode` on Bun/Windows and, if needed, fail with a clear message or document Windows Terminal
requirement; `stdin.on("data")` + `stdout.on("resize")` work only when stdin is a TTY.

### M10. `read` tool leaves CR before line breaks on CRLF files — `src/tools.ts:335`
`text.split("\n")` keeps the trailing `\r` in every line when `offset`/`limit` are used, and rejoins with `\n`
(mixed endings), so agents see `line\r` and string comparisons can fail. **Fix:** split on `/\r?\n/` for line slicing
and return clean lines (or preserve the detected EOL consistently).

---

## MINOR

### m1. File modes `0o600`/`0o755`/`0o644` are no-ops on Windows — `src/store.ts:254`, `src/config.ts:105`, `src/endpoint.ts:68,75`, `src/daemon.ts:365,370`, `src/library.ts:89,513,525`
Node ignores POSIX mode bits on Windows (only read-only toggle). `daemon.json` (auth token), config/session files and
`daemon.pid` inherit `%USERPROFILE%` NTFS ACLs (normally user-only); `chmodSync(0o755)` is a harmless no-op (scripts are
invoked through explicit interpreters, so no exec bit needed). Acceptable for single-user desktops; note in README/security
docs that shared Windows machines rely on profile ACLs (or tighten with `icacls`).

### m2. Provider fallback homes are POSIX-shaped — `src/config.ts:161,183`
`~/.pi/agent/models.json` and `~/.config/openkodo/config.json` via `homedir()` are consulted on Windows too; they work if
the tool uses `%USERPROFILE%`, but `%APPDATA%`/`%LOCALAPPDATA%` are not checked. Acceptable fallback; add `%APPDATA%`
candidates if the companion tools store config there.

### m3. README still has stale POSIX-only statements — `README.md:26,58,236,269`
Line 26/236 still say the daemon listens on `$INCEPTION_HOME/daemon.sock`; line 269 describes stale socket/pid cleanup only;
line 58 only shows `ln -s ... ~/.local/bin` for PATH install. Update to mention `daemon.json`/loopback TCP on Windows and
Windows install (`bun link`, `bin\inception.cmd`, copying `bin\` onto `PATH`). `bin/inception` (bash + `readlink -f`) stays
POSIX-only, which is fine now that `package.json` bin points at `bin/inception.mjs`.

### m4. Agent prompts still say custom tools are "bash/python/node" — `src/prompts.ts:52,86`
On Windows agents will keep asking for `bash` tools (which fail without Git Bash) unless told `powershell` is available.
**Fix:** parameterize the wording by platform (e.g. `powershell/python/node` on win32) or say `bash/python/node/powershell`.

### m5. Foreground `daemon run` registers duplicate signal handlers — `src/cli.ts:604-605`
`startDaemon()` already registers SIGINT/SIGTERM; `cmdDaemon` adds another handler that calls `started.stop()` then
`process.exit(0)`. Idempotent via `stopPromise`, but the `process.exit(0)` can race the async cleanup (runtime.flush/shutdown).
Remove the extra handlers or await stop only via the daemon's own handler then exit. Also handles no `SIGBREAK` on Windows
(Ctrl+Break in a console kills the process without `flush()`/`shutdown()`, losing up to the 250 ms debounce of session writes).

### m6. Legacy conhost rendering — `src/format.ts:15-24`, `src/render.ts`
Alt-screen (`?1049h`), bracketed paste (`?2004h`) and synchronized output (`?2026h/l`) require VT processing; Windows Terminal
supports them, legacy `cmd.exe`/conhost needs `ENABLE_VIRTUAL_TERMINAL_PROCESSING` (Bun enables it for TTY stdout on modern
Windows, but old builds may print raw escapes). README already recommends Windows Terminal. Optional: detect
`WT_SESSION`/`TERM_PROGRAM` and disable `syncOn/syncOff`/bracketed paste on conhost; box-drawing/emoji width in
`render.ts` depends on a Unicode console font.

### m7. Pid file is never used for liveness or stop; stale files after hard kill — `src/daemon.ts:52-63, 363-375`, `src/cli.ts:628-646`
`daemon stop` only works over RPC; on Windows a daemon killed via Task Manager / console close (no clean SIGHUP path)
leaves `daemon.pid` and `daemon.json` behind until the next daemon overwrites them. `tryConnect` tolerates the stale
endpoint, so this self-heals, but `daemon status` may attempt a TCP connect to a stale port. Optional: check pid liveness
(`process.kill(pid, 0)` works on Windows) and remove stale pid/endpoint on status/stop; document manual kill.

### m8. Module-scope shebangs in Windows-written scripts — `src/library.ts:31-35`
`#!/usr/bin/env bash|python3|node` lines are harmless when scripts are launched via `buildInterpreterCommand`, but
misleading on Windows (`python3` does not exist there; `python` is used by the launcher). No functional change needed;
powershell uses a `#` comment header already.

### m9. Tests with POSIX fixtures / expectations
- **Cwd assertions fail on win32:** `test/daemon.test.ts:204-208` expects `session.cwd === "/tmp"`, but
  `runtime.createSession` runs `resolvePath("/tmp")` → `C:\tmp` on Windows. Use `tmpdir()`/platform-aware expected path.
  Check `test/library.test.ts:498` (`toContain("/tmp/work")`) and other `/tmp` literal fixtures (`test/print.test.ts:44,65`,
  `test/store.test.ts:53,65`, `test/tui.test.ts:43,64`, `test/tree.test.ts:24`, `test/library.test.ts:424-468`,
  `test/daemon.test.ts:282,354`, `test/regressions.test.ts:605,644`, `test/windows-tools.test.ts:114`) — most are inert
  data strings, but any assertion on them breaks on Windows.
- **POSIX file mode assertion:** `test/library.test.ts:222` (`mode & 0o111 !== 0`) fails on Windows (chmod no-op). Gate on
  `process.platform !== "win32"`.
- **bash/python3 dependency:** `test/tools.test.ts:353-390+` creates `#!/usr/bin/env bash` / `python3` tools with mode
  `0o755` and runs them via bash (and shell tests assume bash defaults). On Windows `execShell` now runs PowerShell and
  `buildInterpreterCommand("bash")` throws without Git Bash → many tests fail. Gate on platform or use node/python/powershell
  and `INCEPTION_SHELL`-aware expectations.
- **HOME isolation doesn't work on Windows:** `test/runtime.test.ts:2259,2261` sets `env.HOME = isolatedHome` to isolate the
  `~/.pi`/`~/.config/openkodo` provider fallbacks; on Windows `os.homedir()` uses `USERPROFILE`, so the real user's config can
  leak into the test. Set `USERPROFILE` (and `HOMEDRIVE`/`HOMEPATH`) on win32 too.
- **Temp-dir cleanup vs open daemon handles:** `test/regressions.test.ts:537-604` auto-starts a detached daemon from the CLI
  and `test/daemon.test.ts` stops the handle; on Windows an open `daemon.log`/session file handle makes `rmSync(tempHome)`
  fail with EPERM/EBUSY. Add `{ recursive: true, force: true, maxRetries: 5, retryDelay: 50 }` and ensure `daemon stop`
  completed before removal.

---

## Summary — what still needs changing after W1/W2

1. **TUI (blocker/major):** guard `process.on` signal registration and avoid POSIX self-kill on win32 (`src/tui.ts:1165-1177`);
   add size-change polling in the timer as a resize fallback (`src/tui.ts:895-908,1195`); verify Bun Windows raw mode /
   `columns` updates.
2. **CLI daemon spawn (major):** `windowsHide: true` on the detached spawn (`src/cli.ts:196-204`); print the real
   TCP/unix endpoint instead of `paths.socketFile` (`src/cli.ts:606,613`); drop duplicate signal handlers / handle
   `SIGBREAK` in `daemon run` (`src/cli.ts:604-605`).
3. **Tools (major, W2 follow-up):** kill process tree on timeout/abort on win32 (`src/tools.ts:506,718`); PowerShell UTF-8
   output + `-EncodedCommand` quoting for the win32 shell (`src/tools.ts:386-456`); `~\` tilde expansion (`src/tools.ts:23-30`);
   CRLF-safe `read` line slicing (`src/tools.ts:335`).
4. **Filesystem robustness (major):** shared retry/fallback `atomicWriteFile` for store/config/library (`src/store.ts:254`,
   `src/config.ts:105`, `src/library.ts:72`); reject/escape Windows reserved names and trailing dots, handle case-insensitive
   session-id collisions in `isValidSessionId` and `slugify` (`src/store.ts:36-51`, `src/library.ts:41-46`).
5. **Runtime/paths (major):** tilde-expand `--cwd`/`defaultCwd`/`INCEPTION_HOME` (`src/runtime.ts:567`, `src/config.ts:28-32`).
6. **Docs/prompts (minor):** stale socket/symlink lines in `README.md:26,58,236,269`; `powershell` in `src/prompts.ts:52,86`.
7. **Tests (blocker for CI on Windows):** transport-agnostic daemon/protocol tests, platform-gated bash/exec-bit tests,
   `USERPROFILE` isolation, win32-safe cwd assertions and `rmSync` retries (list in m9 and B2).

Core transport, launchers, shell/interpreter selection and `create_tool` PowerShell support are already in place from the
W1/W2 and transport work; the items above are the remaining gaps for a reliable Windows experience.
