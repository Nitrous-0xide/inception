/**
 * Built-in voice dictation for INCEPTION (request R7): a key starts listening,
 * the user speaks, and the recognised text lands in the prompt input.
 *
 * This module is deliberately PURE and INJECTABLE: it never touches the
 * terminal, never reads `process.stdin`, and every side effect (spawning the
 * speech engine, showing a banner, syncing the slash palette) is passed in.
 * That is what lets the test suite exercise the whole feature with no
 * microphone and no `powershell.exe`.
 *
 * ── The key ────────────────────────────────────────────────────────────────
 * PRIMARY: `Ctrl+G` = the legacy control byte 0x07 (`DICTATION_CTRL_BYTE`).
 * It is free (the TUI's key parser drops every unbound control byte) and
 * Windows Terminal does not bind it.
 *
 * ALSO: the two `Ctrl+Tab` encodings — kitty keyboard protocol `CSI 9;5u`
 * and xterm modifyOtherKeys `CSI 27;5;9~` (`DICTATION_CSI_ALIASES`) — are
 * accepted as aliases for the SAME action.
 *
 * **BE PLAIN ABOUT THIS: `Ctrl+Tab` itself cannot reach INCEPTION in Windows
 * Terminal.** WT binds `ctrl+tab` to `Terminal.NextTab` and consumes it before
 * it ever hits the pty, and in a legacy terminal Ctrl+Tab *is* the byte 0x09,
 * which is indistinguishable from Tab — and Tab is already "next agent". So
 * the aliases only fire where the terminal actually emits them (and WT only
 * emits them if the user removes its own `nextTab` binding). We do not pretend
 * otherwise: the user-facing key is Ctrl+G.
 *
 * ── The engine ─────────────────────────────────────────────────────────────
 * Windows SAPI desktop dictation, driven through
 * `powershell.exe -NoProfile -NonInteractive -Sta -EncodedCommand <base64>`.
 * OFFLINE ONLY — no network provider. (`-EncodedCommand` takes base64 of
 * UTF-16LE; that sidesteps every layer of Windows command-line quoting.)
 * WinRT `Windows.Media.SpeechRecognizer` is NOT used: its installed recogniser
 * language is empty on this machine, so its grammars would never load.
 *
 * ── The kill switch ───────────────────────────────────────────────────────
 * `INCEPTION_DICTATION` — DEFAULT ON (Windows SAPI built-in; Ctrl+G works out
 * of the box). Set it to `0` / `off` / `no` / `none` / `false` / `disabled` to
 * turn dictation off; `1` / `on` / `true` / `yes` / `force` / `enabled` keep it
 * on. An unrecognised value or an absent variable falls back to the default.
 * `INCEPTION_DICTATION_CMD` — optional: an argv string that replaces the
 * engine command entirely (used by tests and by anyone plugging in another
 * backend). When set and dictation is not explicitly disabled, it also works
 * on non-Windows platforms. Env only: there is no config key in this slice.
 *
 * Nothing here throws. A missing microphone, a missing recogniser or a missing
 * `powershell.exe` all degrade to a message the caller shows as a banner.
 */

/** Kill switch. Default ON — set to `off` / `0` / `false` / `no` to disable. */
export const DICTATION_ENV = "INCEPTION_DICTATION";
/** Optional argv override that replaces the SAPI command (tests / alt backend). */
export const DICTATION_CMD_ENV = "INCEPTION_DICTATION_CMD";

/** Ctrl+G. The only byte we bind; 0x07 is unbound today (see the header). */
export const DICTATION_CTRL_BYTE = 0x07;

/**
 * Ctrl+Tab as the terminals that *can* express it encode it.
 *  - kitty keyboard protocol: `CSI 9 ; 5 u` (9 = Tab's key code, 5 = 1 + ctrl)
 *  - xterm modifyOtherKeys:   `CSI 27 ; 5 ; 9 ~`
 * Indistinguishable from plain Tab in a legacy terminal (both are 0x09), and
 * Windows Terminal eats Ctrl+Tab itself — see the header.
 */
export const DICTATION_CSI_ALIASES: readonly string[] = ["\x1b[9;5u", "\x1b[27;5;9~"];

/** True when a raw CSI sequence is one of the Ctrl+Tab aliases. */
export function isDictationCsiAlias(seq: string): boolean {
	return DICTATION_CSI_ALIASES.includes(seq);
}

/** Banner shown while a listen window is open (the footer row, not a new row). */
export const DICTATION_BANNER = "listening… speak now (Esc cancels)";

/** How long one listen window stays open before the engine gives up. */
export const DICTATION_LISTEN_MS = 15_000;
/**
 * Hard cap on the whole child. A warm powershell.exe costs ~1-2s (the clipboard
 * path's precedent is 0.5-1.3s), so the listen window plus generous headroom.
 */
export const DICTATION_TIMEOUT_MS = 30_000;

/** Result of the engine child — the same shape `runClipboardCommand` returns. */
export interface DictationRunResult {
	code: number;
	stdout: string;
	stderr: string;
	/** True when the executable itself is absent (ENOENT): not installed here. */
	missing?: boolean;
}

/** How the runner may be controlled from the outside. */
export interface DictationRunControl {
	/** Kill the child after this long (the runner reports code 124). */
	timeoutMs: number;
	/** The runner hands back its kill switch so `cancelDictation()` can stop it. */
	onSpawn?: (kill: () => void) => void;
}

/** Injectable child runner (tests pass a fake; production uses the default). */
export type DictationRunner = (
	argv: string[],
	control: DictationRunControl,
) => Promise<DictationRunResult>;

export type DictationEnv = Record<string, string | undefined>;

// ---------------------------------------------------------------------------
// Resolve the kill switch
// ---------------------------------------------------------------------------

export interface DictationResolution {
	enabled: boolean;
	/** The argv split out of `INCEPTION_DICTATION_CMD`, when that is set. */
	command?: string[];
	/** Machine-readable why: "off" | "on" | "override" | "unsupported-platform". */
	reason: "off" | "on" | "override" | "unsupported-platform";
}

const TRUTHY = new Set(["1", "on", "true", "yes", "force", "enabled"]);
const FALSY = new Set(["0", "off", "false", "no", "none", "disabled"]);

/** `1` / `on` / `true` (etc., case-insensitive) explicitly enable it. */
export function isTruthyFlag(v: string | undefined | null): boolean {
	if (typeof v !== "string") return false;
	return TRUTHY.has(v.trim().toLowerCase());
}

/** `0` / `off` / `false` / `no` / `none` / `disabled` explicitly disable it. */
export function isFalsyFlag(v: string | undefined | null): boolean {
	if (typeof v !== "string") return false;
	return FALSY.has(v.trim().toLowerCase());
}

/**
 * Split an argv string, honouring double quotes (`"C:\a b\x.exe" -n 1`).
 * Deliberately tiny: no backslash escaping, no single quotes — this only ever
 * carries a command NAME AND FLAGS, never the dictation text itself.
 */
export function splitArgv(cmd: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quoted = false;
	let has = false;
	for (const ch of cmd) {
		if (ch === '"') {
			quoted = !quoted;
			has = true;
			continue;
		}
		if (!quoted && /\s/.test(ch)) {
			if (has || cur.length > 0) {
				out.push(cur);
				cur = "";
				has = false;
			}
			continue;
		}
		cur += ch;
		has = true;
	}
	if (has || cur.length > 0) out.push(cur);
	return out.filter((s) => s.length > 0);
}

/**
 * Decide whether dictation is on, from the environment alone.
 *
 * DEFAULT ON: with neither variable set, Windows uses the built-in SAPI engine
 * (`Ctrl+G` works for everyone out of the box). Explicit falsy values in
 * `INCEPTION_DICTATION` (`off`/`0`/`false`/`no`/`none`/`disabled`) are the
 * only way to turn it off. `INCEPTION_DICTATION_CMD` replaces the built-in
 * SAPI command and, unless dictation is explicitly disabled, also enables a
 * custom backend on non-Windows platforms; on a non-Windows platform with no
 * override there is no engine to run, so it reports `unsupported-platform`.
 */
export function resolveDictation(
	env: DictationEnv = process.env as DictationEnv,
	platform: string = process.platform,
): DictationResolution {
	const rawFlag = env?.[DICTATION_ENV];
	if (isFalsyFlag(rawFlag)) return { enabled: false, reason: "off" };
	const rawCmd = env?.[DICTATION_CMD_ENV];
	const command = typeof rawCmd === "string" ? splitArgv(rawCmd) : [];
	if (command.length > 0) return { enabled: true, command, reason: "override" };
	if (platform !== "win32") return { enabled: false, reason: "unsupported-platform" };
	return { enabled: true, reason: "on" };
}

// ---------------------------------------------------------------------------
// The engine command (pure: argv + a stdout parser)
// ---------------------------------------------------------------------------

export interface DictationPlan {
	/** Direct argv — no shell, no bash wrapper (the runClipboardCommand rule). */
	argv: string[];
	/** Turn the child's stdout into the text to type into the prompt. */
	parse(stdout: string): string;
}

/** Exit codes the SAPI script uses, mirrored here for the error messages. */
export const DICTATION_EXIT = {
	engine: 2,
	noRecognizer: 3,
	noMicrophone: 4,
	recognize: 5,
	timedOut: 124,
	missing: 127,
} as const;

/**
 * The PowerShell script that opens the microphone, runs ONE dictation pass and
 * writes the transcript to stdout.
 *
 * stdout carries the transcript and nothing else. Anything diagnostic goes to
 * stderr, and every failure is a distinct exit code (see `DICTATION_EXIT`) so
 * the caller can say something truthful instead of "dictation failed".
 */
export function sapiScript(listenMs: number = DICTATION_LISTEN_MS): string {
	const ms = Math.max(500, Math.floor(listenMs));
	return [
		"$ErrorActionPreference = 'Stop'",
		"try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }",
		"try { Add-Type -AssemblyName System.Speech } catch { [Console]::Error.Write('no System.Speech'); exit 2 }",
		"$recs = $null",
		"try { $recs = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers() } catch { }",
		"if ($null -eq $recs -or $recs.Count -le 0) { [Console]::Error.Write('no recognizer'); exit 3 }",
		"$engine = $null",
		"try {",
		"  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($recs[0])",
		"  $engine.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))",
		"} catch { [Console]::Error.Write('engine: ' + $_.Exception.Message); exit 2 }",
		"try { $engine.SetInputToDefaultAudioDevice() } catch { [Console]::Error.Write('no microphone: ' + $_.Exception.Message); exit 4 }",
		"$result = $null",
		"try { $result = $engine.Recognize([TimeSpan]::FromMilliseconds(" + ms + ")) } catch { [Console]::Error.Write('recognize: ' + $_.Exception.Message); try { $engine.Dispose() } catch { }; exit 5 }",
		"try { $engine.Dispose() } catch { }",
		"if ($null -ne $result) { [Console]::Out.Write($result.Text) }",
		"exit 0",
	].join("\n");
}

/** UTF-16LE base64, the encoding `powershell.exe -EncodedCommand` expects. */
export function encodePowerShellCommand(script: string): string {
	return Buffer.from(script, "utf16le").toString("base64");
}

/**
 * The default engine: SAPI desktop dictation through `powershell.exe`.
 *
 * Returns `{ argv, parse }` and does nothing else — no spawn, no I/O — so it
 * is fully testable. The argv is a direct exec (no `bash -c`, no shell), the
 * same shape the clipboard helpers use.
 */
export function sapiDictationPlan(listenMs: number = DICTATION_LISTEN_MS): DictationPlan {
	const argv = [
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-Sta",
		"-EncodedCommand",
		encodePowerShellCommand(sapiScript(listenMs)),
	];
	return { argv, parse: cleanTranscript };
}

/** Strip ANSI escapes (a terminal-ish engine must never inject them here). */
function stripEscapes(text: string): string {
	// eslint-disable-next-line no-control-regex
	return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[()][A-Za-z0-9]/g, "");
}

/**
 * Drop PowerShell's out-of-band CLIXML progress noise. It goes to stderr, but
 * a redirected handle has surprised us before, and a transcript that starts
 * `<Objs Version=…` is never something the user said.
 */
function stripPowerShellNoise(text: string): string {
	let out = text;
	const start = out.indexOf("#< CLIXML");
	if (start >= 0) {
		const end = out.indexOf("</Objs>", start);
		out = end >= 0 ? out.slice(0, start) + out.slice(end + "</Objs>".length) : out.slice(0, start);
	}
	return out.replace(/<Objs[\s\S]*?<\/Objs>/g, "");
}

/**
 * Turn raw engine output into something safe to drop into the prompt:
 * no escapes, no control characters, one line, no doubled spaces.
 *
 * The engine's own formatting is already word-perfect ("hello world."), so
 * nothing is rewritten — punctuation and capitalisation are left alone.
 */
export function cleanTranscript(raw: string): string {
	if (typeof raw !== "string") return "";
	let text = raw.replace(/^\uFEFF/, "");
	text = stripPowerShellNoise(text);
	text = stripEscapes(text);
	text = text.replace(/\r\n?/g, "\n");
	// Newlines and tabs become spaces; every other control byte is dropped.
	// eslint-disable-next-line no-control-regex
	text = text.replace(/[\x00-\x1f\x7f]/g, (ch) => (ch === "\n" || ch === "\t" ? " " : ""));
	text = text.replace(/\s+/g, " ");
	return text.trim();
}

// ---------------------------------------------------------------------------
// The default runner (never used by the test suite)
// ---------------------------------------------------------------------------

/**
 * Spawn the engine, exactly like `runClipboardCommand` in src/tui.ts does:
 * direct argv, `stdin: "ignore"`, piped stdout/stderr, `windowsHide`, and a
 * timer that kills the child. Never throws.
 */
export const defaultDictationRunner: DictationRunner = async (argv, control) => {
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(argv, {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
			env: process.env as any,
		});
	} catch (err: any) {
		return {
			code: DICTATION_EXIT.missing,
			stdout: "",
			stderr: String(err?.message ?? err),
			missing: true,
		};
	}
	let timedOut = false;
	const kill = () => {
		try {
			proc.kill();
		} catch {
			// ignore
		}
	};
	try {
		control.onSpawn?.(kill);
	} catch {
		// a bad hook must not break the run
	}
	const timer = setTimeout(() => {
		timedOut = true;
		kill();
	}, Math.max(1000, control.timeoutMs));
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited,
		]);
		return {
			code: timedOut ? DICTATION_EXIT.timedOut : (code ?? 1),
			stdout: String(stdout ?? ""),
			stderr: timedOut ? `timed out after ${control.timeoutMs}ms` : String(stderr ?? ""),
			missing: false,
		};
	} catch (err: any) {
		return { code: 1, stdout: "", stderr: String(err?.message ?? err), missing: false };
	} finally {
		clearTimeout(timer);
	}
};

// ---------------------------------------------------------------------------
// Module-level runner override (so the TUI key path is injectable)
// ---------------------------------------------------------------------------

let runnerOverride: DictationRunner | null = null;
/** Install (or clear, with `null`) the runner the key path uses. Tests / e2e. */
export function setDictationRunner(runner: DictationRunner | null): void {
	runnerOverride = runner;
}
/** The runner the key path would use right now. */
export function getDictationRunner(): DictationRunner {
	return runnerOverride ?? defaultDictationRunner;
}

// ---------------------------------------------------------------------------
// Start / cancel
// ---------------------------------------------------------------------------

/** One listen+transcribe pass. */
export interface DictationOutcome {
	ok: boolean;
	/** The cleaned transcript (present only when `ok`). */
	text?: string;
	/** Why it did not produce text: "disabled" | "empty" | "cancelled" | … */
	code?: "disabled" | "empty" | "cancelled" | "timeout" | "missing" | "engine" | "error";
	/** A short sentence fit for the banner (present when `ok` is false). */
	reason?: string;
}

export interface StartDictationOptions {
	/** Environment to read the kill switch from (defaults to `process.env`). */
	env?: DictationEnv;
	/** Platform to resolve for (defaults to `process.platform`). */
	platform?: string;
	/** Replace the child runner (tests). Falls back to `setDictationRunner`. */
	run?: DictationRunner;
	/** Replace the whole engine command (tests). */
	plan?: DictationPlan;
	/** Listen window for the built-in SAPI engine. */
	listenMs?: number;
	/** Hard cap on the child. */
	timeoutMs?: number;
}

/** Generation counter: `cancelDictation()` bumps it, a late result is dropped. */
let generation = 0;
let active = false;
let activeKill: (() => void) | null = null;

/** True while a listen window is open. */
export function dictationActive(): boolean {
	return active;
}

/** Forget any in-flight run (tests; also called on cancel). */
export function resetDictation(): void {
	generation++;
	active = false;
	activeKill = null;
}

/** Message for a non-zero engine exit. Never blamed on the user's speech. */
function failureFor(result: DictationRunResult): { code: DictationOutcome["code"]; reason: string } {
	if (result.missing) {
		return { code: "missing", reason: "dictation: no speech engine on this platform" };
	}
	if (result.code === DICTATION_EXIT.timedOut) {
		return { code: "timeout", reason: "dictation: timed out" };
	}
	if (result.code === DICTATION_EXIT.noRecognizer) {
		return { code: "engine", reason: "dictation: no speech recogniser installed" };
	}
	if (result.code === DICTATION_EXIT.noMicrophone) {
		return { code: "engine", reason: "dictation: no microphone available" };
	}
	if (result.code === DICTATION_EXIT.engine) {
		return { code: "engine", reason: "dictation: the speech engine would not start" };
	}
	if (result.code === DICTATION_EXIT.recognize) {
		return { code: "engine", reason: "dictation: the recogniser failed" };
	}
	const detail = cleanTranscript(String(result.stderr ?? "")).slice(0, 120);
	return { code: "error", reason: detail ? `dictation: ${detail}` : "dictation: failed" };
}

/**
 * Open the microphone, listen once, and return the transcript.
 *
 * Never throws. With dictation off (the default) it returns immediately and
 * spawns NOTHING. A second call while one is running is refused rather than
 * queued: two listen windows on one microphone give you half a sentence each.
 */
export async function startDictation(
	opts: StartDictationOptions = {},
): Promise<DictationOutcome> {
	const env = opts.env ?? (process.env as DictationEnv);
	const resolved = resolveDictation(env, opts.platform ?? process.platform);
	if (!resolved.enabled) return { ok: false, code: "disabled", reason: "dictation is off" };
	if (active) return { ok: false, code: "cancelled", reason: "dictation is already listening" };

	const plan =
		opts.plan ??
		(resolved.command && resolved.command.length > 0
			? { argv: resolved.command, parse: cleanTranscript }
			: sapiDictationPlan(opts.listenMs ?? DICTATION_LISTEN_MS));
	const run = opts.run ?? runnerOverride ?? defaultDictationRunner;
	const timeoutMs = opts.timeoutMs ?? DICTATION_TIMEOUT_MS;

	const mine = ++generation;
	active = true;
	let result: DictationRunResult;
	try {
		result = await run(plan.argv, {
			timeoutMs,
			onSpawn: (kill) => {
				activeKill = kill;
			},
		});
	} catch (err: any) {
		if (mine !== generation) return { ok: false, code: "cancelled", reason: "dictation cancelled" };
		active = false;
		activeKill = null;
		return { ok: false, code: "error", reason: `dictation: ${String(err?.message ?? err)}` };
	} finally {
		if (mine === generation) activeKill = null;
	}
	if (mine !== generation) {
		// Esc arrived while the engine was listening: the text is dropped, the
		// microphone is already closed.
		return { ok: false, code: "cancelled", reason: "dictation cancelled" };
	}
	active = false;
	activeKill = null;

	if (!result || typeof result.code !== "number" || result.code !== 0) {
		const fail = failureFor(result ?? { code: 1, stdout: "", stderr: "" });
		return { ok: false, ...fail };
	}
	const text = plan.parse(String(result.stdout ?? ""));
	if (text.length === 0) return { ok: false, code: "empty", reason: "dictation: nothing was recognised" };
	return { ok: true, text };
}

/**
 * Abort the run in flight (Esc, or leaving the screen).
 *
 * Bumps the generation so the in-flight result is dropped, and kills the child
 * so the microphone actually closes. Returns true when there WAS something to
 * cancel. When a state is passed, its `dictating` flag is cleared too.
 */
export function cancelDictation(host?: DictationStateLike): boolean {
	const was = active;
	generation++;
	active = false;
	const kill = activeKill;
	activeKill = null;
	try {
		kill?.();
	} catch {
		// ignore
	}
	if (host) host.dictating = false;
	return was;
}

// ---------------------------------------------------------------------------
// Transcript → prompt input (the ONE seam)
// ---------------------------------------------------------------------------

/**
 * The slice of the client state this module touches. Structural on purpose:
 * `src/dictation.ts` must not import `src/tui.ts` (that would be a cycle) and
 * must not depend on `render.ts` either. `inputCursor` is the field the caret
 * work already added to `ClientState` (src/types.ts), defined exactly as
 * `render.ts:inputCaretIndex` reads it — a CODEPOINT index into the cleaned
 * input, with `undefined` meaning "at the end". `dictating` is ours and is
 * optional, so a state/fixture that never sets any of it is byte-identical.
 */
export interface DictationStateLike {
	input: string;
	/** Caret: CODEPOINT index into the cleaned input. Undefined → at the end. */
	inputCursor?: number | null;
	/** True while a listen window is open (ours). */
	dictating?: boolean;
	/** Live partial transcript (reserved for the streaming slice). */
	dictationPartial?: string;
}

/**
 * Split a string into code points, so the caret arithmetic below is in the
 * SAME units `render.ts:inputCaretIndex` draws in. With plain ASCII the two
 * are identical; with an emoji or an astral glyph, `String.slice` on UTF-16
 * units would tear a surrogate pair in half and put the transcript inside a
 * character.
 */
function codePoints(s: string): string[] {
	return Array.from(s);
}

/**
 * Type the transcript into the composer.
 *
 * ONE function, so the caret work lands in one place: when `inputCursor` is a
 * number the text goes in AT THE CARET and the caret moves past it by the
 * text's own codepoint count (that is exactly what `insertIntoInput` in
 * src/tui.ts does — this body is replaced by a call to it, or kept as-is, when
 * that helper lands); with no cursor it is appended, which is today's
 * behaviour.
 *
 * The caller's `sync` (i.e. `syncCommandPalette(state)`) runs after every
 * insert that changed anything. Returns the new input, or `null` when nothing
 * was inserted.
 */
export function insertDictatedText(
	host: DictationStateLike,
	text: string,
	sync?: () => void,
): string | null {
	const addition = typeof text === "string" ? text : "";
	if (addition.length === 0) return null;
	const before = typeof host.input === "string" ? host.input : "";
	const cursorRaw = host.inputCursor;
	const hasCursor = typeof cursorRaw === "number" && Number.isFinite(cursorRaw);
	const beforeCps = codePoints(before);
	const at = hasCursor
		? Math.max(0, Math.min(beforeCps.length, Math.floor(cursorRaw as number)))
		: beforeCps.length;
	host.input = beforeCps.slice(0, at).join("") + addition + beforeCps.slice(at).join("");
	if (hasCursor) host.inputCursor = at + codePoints(addition).length;
	try {
		sync?.();
	} catch {
		// a palette rebuild must never cost the user the transcript
	}
	return host.input;
}

// ---------------------------------------------------------------------------
// The whole TUI-facing flow: banner, listen, insert
// ---------------------------------------------------------------------------

export interface DictateIntoInputOptions extends StartDictationOptions {
	/** Show a banner (`setBanner(state, level, text, now())` in src/tui.ts). */
	setBanner?: (level: "info" | "error", text: string) => void;
	/** Clear the banner (the caller owns `state.banner`). */
	clearBanner?: () => void;
	/** Rebuild the slash palette after the insert (syncCommandPalette). */
	sync?: () => void;
	/**
	 * Type the transcript with the caller's own inserter — in src/tui.ts that
	 * is `insertIntoInput(state, text)`, the ONE "put text into the prompt"
	 * entry point (caret-aware, resyncs the palette). When absent,
	 * insertDictatedText does the same arithmetic itself.
	 */
	insert?: (text: string) => void;
	/** Called once when the run finishes, whatever the outcome. */
	done?: (outcome: DictationOutcome) => void;
	/** The screen is going away: drop the result instead of typing it. */
	isExiting?: () => boolean;
}

/**
 * The one call the TUI key handler makes. Fire-and-forget: it never throws and
 * never blocks the key loop.
 *
 * Order of events: `dictating = true` + the `listening…` banner, then the
 * engine runs off the key loop, then on success the transcript is inserted
 * into the composer (at the caret when there is one) and the banner is
 * cleared — the landed text is its own feedback, exactly like Ctrl+V. On
 * failure the banner carries the reason. With dictation explicitly disabled
 * (`INCEPTION_DICTATION=off`) this returns before touching anything.
 */
export async function dictateIntoInput(
	host: DictationStateLike,
	opts: DictateIntoInputOptions = {},
): Promise<DictationOutcome> {
	const alive = () => !(opts.isExiting ? opts.isExiting() : false);
	const banner = (level: "info" | "error", text: string) => {
		try {
			opts.setBanner?.(level, text);
		} catch {
			// ignore
		}
	};
	// Kill switch first: with dictation explicitly disabled (INCEPTION_DICTATION=off)
	// Ctrl+G must be a complete no-op — no flag, no banner, no child.
	const resolved = resolveDictation(opts.env ?? (process.env as DictationEnv), opts.platform ?? process.platform);
	if (!resolved.enabled) return { ok: false, code: "disabled", reason: "dictation is off" };
	if (active || host.dictating) return { ok: false, code: "cancelled", reason: "dictation is already listening" };

	host.dictating = true;
	host.dictationPartial = undefined;
	banner("info", DICTATION_BANNER);

	let outcome: DictationOutcome;
	try {
		outcome = await startDictation(opts);
	} catch (err: any) {
		outcome = { ok: false, code: "error", reason: `dictation: ${String(err?.message ?? err)}` };
	}

	host.dictating = false;
	host.dictationPartial = undefined;

	if (outcome.code === "cancelled") {
		// Esc already cleared the flag and the banner; say nothing.
		try {
			opts.done?.(outcome);
		} catch {
			// ignore
		}
		return outcome;
	}
	if (!alive()) {
		try {
			opts.done?.(outcome);
		} catch {
			// ignore
		}
		return outcome;
	}
	if (outcome.ok && outcome.text) {
		let inserted = false;
		if (opts.insert) {
			try {
				opts.insert(outcome.text);
				inserted = true;
			} catch {
				// fall back to our own arithmetic below
			}
		}
		if (!inserted) insertDictatedText(host, outcome.text, opts.sync);
		try {
			opts.clearBanner?.();
		} catch {
			// ignore
		}
	} else {
		banner("error", outcome.reason ?? "dictation: failed");
	}
	try {
		opts.done?.(outcome);
	} catch {
		// ignore
	}
	return outcome;
}
