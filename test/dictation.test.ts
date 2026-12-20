import { describe, expect, test } from "bun:test";
import {
	DICTATION_BANNER,
	DICTATION_CMD_ENV,
	DICTATION_CSI_ALIASES,
	DICTATION_CTRL_BYTE,
	DICTATION_ENV,
	DICTATION_EXIT,
	DICTATION_LISTEN_MS,
	DICTATION_TIMEOUT_MS,
	cancelDictation,
	cleanTranscript,
	defaultDictationRunner,
	dictateIntoInput,
	dictationActive,
	encodePowerShellCommand,
	getDictationRunner,
	insertDictatedText,
	isDictationCsiAlias,
	isTruthyFlag,
	resetDictation,
	resolveDictation,
	sapiDictationPlan,
	sapiScript,
	setDictationRunner,
	splitArgv,
	startDictation,
	type DictationOutcome,
	type DictationRunControl,
	type DictationRunResult,
	type DictationStateLike,
} from "../src/dictation";

/**
 * R7 — built-in voice dictation.
 *
 * NOTHING in this file touches a microphone or spawns powershell.exe. Every
 * test either exercises a pure function or feeds a FAKE runner, which is the
 * whole reason `src/dictation.ts` takes its side effects as arguments.
 */

/** A composer state with the dictation fields a caller would add. */
function host(overrides: Partial<DictationStateLike> = {}): DictationStateLike & {
	banner: { level: "info" | "error"; text: string } | null;
} {
	return { input: "", banner: null, ...overrides } as any;
}

const okRunner =
	(stdout: string, code = 0) =>
	async (): Promise<DictationRunResult> => ({ code, stdout, stderr: "" });

describe("dictation keys", () => {
	test("Ctrl+G is the legacy byte 0x07 and collides with nothing else", () => {
		expect(DICTATION_CTRL_BYTE).toBe(0x07);
		// It is NOT one of the other bytes the key parser maps: enter (0x0d),
		// backspace (0x7f/0x08), tab (0x09), Ctrl+C/U/L/T/A/N/V. (src/tui.ts
		// binds 0x07 to {type:"ctrl",key:"g"} — see the TUI-wiring block below.)
		expect([0x0d, 0x0a, 0x7f, 0x08, 0x09, 0x03, 0x15, 0x0c, 0x14, 0x01, 0x0e, 0x16]).not.toContain(
			DICTATION_CTRL_BYTE,
		);
	});

	test("both Ctrl+Tab encodings are accepted as the same action", () => {
		expect(DICTATION_CSI_ALIASES).toEqual(["\x1b[9;5u", "\x1b[27;5;9~"]);
		expect(isDictationCsiAlias("\x1b[9;5u")).toBe(true); // kitty keyboard protocol
		expect(isDictationCsiAlias("\x1b[27;5;9~")).toBe(true); // xterm modifyOtherKeys
		// Shift-Tab and plain Tab stay exactly what they were: agent cycling.
		expect(isDictationCsiAlias("\x1b[Z")).toBe(false);
		expect(isDictationCsiAlias("\x1b[A")).toBe(false);
		expect(isDictationCsiAlias("\x1b[1;5C")).toBe(false); // still an unknown CSI
		expect(isDictationCsiAlias("\x09")).toBe(false);
	});

	test("exactly two aliases — no accidental broad matching", () => {
		expect(DICTATION_CSI_ALIASES.length).toBe(2);
	});
});

describe("resolveDictation (default ON, env kill switch)", () => {
	test("unset → enabled on win32; other platforms have no built-in engine", () => {
		const r = resolveDictation({}, "win32");
		expect(r.enabled).toBe(true);
		expect(r.reason).toBe("on");
		expect(r.command).toBeUndefined();
		const linux = resolveDictation({}, "linux");
		expect(linux.enabled).toBe(false);
		expect(linux.reason).toBe("unsupported-platform");
		expect(resolveDictation({}, "darwin").enabled).toBe(false);
	});

	test("truthy keeps it on, falsy words disable it, unrecognised falls back to default ON", () => {
		for (const v of ["1", "on", "true", "TRUE", "True", " on ", "yes", "force", "enabled"]) {
			expect(resolveDictation({ [DICTATION_ENV]: v }, "win32").enabled).toBe(true);
		}
		for (const v of ["0", "off", "OFF", "false", "no", "none", "disabled"]) {
			const r = resolveDictation({ [DICTATION_ENV]: v }, "win32");
			expect(r.enabled).toBe(false);
			expect(r.reason).toBe("off");
		}
		for (const v of ["", "2", "-1", "maybe"]) {
			expect(resolveDictation({ [DICTATION_ENV]: v }, "win32").enabled).toBe(true);
		}
		expect(resolveDictation({ [DICTATION_ENV]: "1" }, "win32").reason).toBe("on");
	});

	test("non-win32 with no override → disabled, and says why", () => {
		const r = resolveDictation({ [DICTATION_ENV]: "1" }, "linux");
		expect(r.enabled).toBe(false);
		expect(r.reason).toBe("unsupported-platform");
		expect(r.command).toBeUndefined();
	});

	test("INCEPTION_DICTATION_CMD override wins (and implies enabled)", () => {
		const r = resolveDictation(
			{ [DICTATION_ENV]: "1", [DICTATION_CMD_ENV]: "my-asr --stdout --lang en" },
			"win32",
		);
		expect(r.enabled).toBe(true);
		expect(r.reason).toBe("override");
		expect(r.command).toEqual(["my-asr", "--stdout", "--lang", "en"]);
		// ... and it is honoured on a platform with no built-in engine.
		const linux = resolveDictation({ [DICTATION_ENV]: "on", [DICTATION_CMD_ENV]: "whisper-cli" }, "linux");
		expect(linux.enabled).toBe(true);
		expect(linux.command).toEqual(["whisper-cli"]);
	});

	test("the override alone enables the custom backend on any platform unless explicitly disabled", () => {
		const r = resolveDictation({ [DICTATION_CMD_ENV]: "my-asr" }, "win32");
		expect(r.enabled).toBe(true);
		expect(r.reason).toBe("override");
		expect(r.command).toEqual(["my-asr"]);
		const linux = resolveDictation({ [DICTATION_CMD_ENV]: "whisper-cli" }, "linux");
		expect(linux.enabled).toBe(true);
		expect(linux.reason).toBe("override");
		expect(linux.command).toEqual(["whisper-cli"]);
		const off = resolveDictation({ [DICTATION_ENV]: "off", [DICTATION_CMD_ENV]: "my-asr" }, "win32");
		expect(off.enabled).toBe(false);
		expect(off.reason).toBe("off");
	});

	test("isTruthyFlag and splitArgv are total functions", () => {
		expect(isTruthyFlag(undefined)).toBe(false);
		expect(isTruthyFlag(null)).toBe(false);
		expect(isTruthyFlag("1")).toBe(true);
		expect(splitArgv("")).toEqual([]);
		expect(splitArgv("   ")).toEqual([]);
		expect(splitArgv('"C:\\Program Files\\asr.exe" -n 1')).toEqual([
			"C:\\Program Files\\asr.exe",
			"-n",
			"1",
		]);
		expect(splitArgv("a  b\tc")).toEqual(["a", "b", "c"]);
	});
});

describe("the SAPI engine command (pure)", () => {
	test("argv is a direct powershell exec with an encoded command, no shell wrapper", () => {
		const plan = sapiDictationPlan();
		expect(plan.argv[0]).toBe("powershell.exe");
		expect(plan.argv.slice(1, 5)).toEqual(["-NoProfile", "-NonInteractive", "-Sta", "-EncodedCommand"]);
		expect(plan.argv.length).toBe(6);
		// No bash / cmd wrapper: the payload is ONE base64 token, never a script path.
		expect(plan.argv.some((a) => /\s/.test(a))).toBe(false);
		expect(plan.argv.some((a) => /bash|cmd\.exe|\/c/i.test(a))).toBe(false);
	});

	test("the encoded payload round-trips to the script, UTF-16LE base64", () => {
		const plan = sapiDictationPlan();
		const decoded = Buffer.from(plan.argv[5], "base64").toString("utf16le");
		expect(decoded).toBe(sapiScript(DICTATION_LISTEN_MS));
		expect(encodePowerShellCommand("x")).toBe(Buffer.from("x", "utf16le").toString("base64"));
	});

	test("the script binds SAPI desktop dictation and never the WinRT recognizer", () => {
		const script = sapiScript();
		expect(script).toContain("Add-Type -AssemblyName System.Speech");
		expect(script).toContain("SpeechRecognitionEngine]::InstalledRecognizers()");
		expect(script).toContain("DictationGrammar");
		expect(script).toContain("SetInputToDefaultAudioDevice()");
		// WinRT's recognizer is unusable on this box (empty RecognizerLanguage).
		expect(script).not.toContain("Windows.Media.SpeechRecognition");
		// Offline only: no network provider anywhere.
		expect(script.toLowerCase()).not.toContain("http");
		expect(script).not.toContain("RecognizeAsync");
	});

	test("the listen window is baked into the script and is bounded", () => {
		expect(sapiScript(1234)).toContain("FromMilliseconds(1234)");
		expect(sapiScript(0)).toContain("FromMilliseconds(500)"); // floored
		expect(DICTATION_LISTEN_MS).toBeGreaterThan(0);
		expect(DICTATION_TIMEOUT_MS).toBeGreaterThan(DICTATION_LISTEN_MS);
	});

	test("every failure mode has its own exit code and a truthful message", async () => {
		expect(Object.values(DICTATION_EXIT)).toEqual([2, 3, 4, 5, 124, 127]);
		const cases: Array<[number, RegExp]> = [
			[DICTATION_EXIT.noRecognizer, /no speech recogniser installed/],
			[DICTATION_EXIT.noMicrophone, /no microphone available/],
			[DICTATION_EXIT.engine, /speech engine would not start/],
			[DICTATION_EXIT.recognize, /recogniser failed/],
		];
		for (const [code, re] of cases) {
			const out = await startDictation({
				env: { [DICTATION_ENV]: "1" },
				platform: "win32",
				run: okRunner("", code),
			});
			expect(out.ok).toBe(false);
			expect(String(out.reason)).toMatch(re);
		}
	});
});

describe("cleanTranscript (engine output → something safe to type)", () => {
	test("trims and collapses whitespace without rewriting the words", () => {
		expect(cleanTranscript("  hello   world  \r\n")).toBe("hello world");
		expect(cleanTranscript("Hello, world. How are you?")).toBe("Hello, world. How are you?");
	});

	test("newlines and tabs become single spaces, other control bytes vanish", () => {
		expect(cleanTranscript("hello\nworld")).toBe("hello world");
		expect(cleanTranscript("hello\r\nworld")).toBe("hello world");
		expect(cleanTranscript("hello\tworld")).toBe("hello world");
		expect(cleanTranscript("hello\x00\x07world")).toBe("helloworld");
	});

	test("ANSI escapes are stripped — a transcript can never move the cursor", () => {
		expect(cleanTranscript("\x1b[31mred\x1b[0m")).toBe("red");
		expect(cleanTranscript("\x1b[2Jhello")).toBe("hello");
	});

	test("PowerShell CLIXML progress noise is dropped, not typed into the prompt", () => {
		const noisy = '#< CLIXML\r\n<Objs Version="1.1.0.1"><Obj>S</Obj></Objs>hello world';
		expect(cleanTranscript(noisy)).toBe("hello world");
		expect(cleanTranscript('<Objs Version="1.1.0.1">junk</Objs>hi')).toBe("hi");
	});

	test("a BOM and non-strings are handled", () => {
		expect(cleanTranscript("\uFEFFhello")).toBe("hello");
		expect(cleanTranscript(undefined as any)).toBe("");
		expect(cleanTranscript(null as any)).toBe("");
	});

	test("empty / whitespace-only output cleans to the empty string (a no-op)", () => {
		expect(cleanTranscript("")).toBe("");
		expect(cleanTranscript("   \r\n\t ")).toBe("");
	});

	test("the plan's parse is the same function (one implementation)", () => {
		expect(sapiDictationPlan().parse("  hi  there ")).toBe("hi there");
	});
});

describe("startDictation (injectable runner, no microphone)", () => {
	test("explicitly disabled (INCEPTION_DICTATION=off): nothing is spawned and nothing is returned", async () => {
		resetDictation();
		let called = 0;
		const run = async (): Promise<DictationRunResult> => {
			called++;
			return { code: 0, stdout: "should never happen", stderr: "" };
		};
		const off = await startDictation({ env: { [DICTATION_ENV]: "off" }, platform: "win32", run });
		expect(off.ok).toBe(false);
		expect(off.code).toBe("disabled");
		expect(called).toBe(0);
		expect(dictationActive()).toBe(false);
	});

	test("default ON: an unset env on win32 runs the engine and yields the transcript", async () => {
		resetDictation();
		let called = 0;
		const out = await startDictation({
			env: {},
			platform: "win32",
			run: async () => {
				called++;
				return { code: 0, stdout: "hello by default", stderr: "" };
			},
		});
		expect(called).toBe(1);
		expect(out).toEqual({ ok: true, text: "hello by default" });
	});

	test("a fake runner returning `hello world` yields the transcript", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: okRunner("  hello world \r\n"),
		});
		expect(out).toEqual({ ok: true, text: "hello world" });
		expect(dictationActive()).toBe(false);
	});

	test("the runner receives the SAPI argv and a bounded timeout", async () => {
		resetDictation();
		let seenArgv: string[] = [];
		let seenControl: DictationRunControl | null = null;
		await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async (argv, control) => {
				seenArgv = argv;
				seenControl = control;
				return { code: 0, stdout: "ok", stderr: "" };
			},
		});
		expect(seenArgv).toEqual(sapiDictationPlan().argv);
		expect(seenControl!.timeoutMs).toBe(DICTATION_TIMEOUT_MS);
		expect(typeof seenControl!.onSpawn).toBe("function");
	});

	test("INCEPTION_DICTATION_CMD replaces the argv and parses with cleanTranscript", async () => {
		resetDictation();
		let seenArgv: string[] = [];
		const out = await startDictation({
			env: { [DICTATION_ENV]: "on", [DICTATION_CMD_ENV]: 'fake-asr --json "a b"' },
			platform: "win32",
			run: async (argv) => {
				seenArgv = argv;
				return { code: 0, stdout: "  hello   from whisper \n", stderr: "" };
			},
		});
		expect(seenArgv).toEqual(["fake-asr", "--json", "a b"]);
		expect(out).toEqual({ ok: true, text: "hello from whisper" });
	});

	test("a non-zero exit is an error result, never an exception", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: okRunner("", 1),
		});
		expect(out.ok).toBe(false);
		expect(out.text).toBeUndefined();
		expect(out.code).toBe("error");
		expect(dictationActive()).toBe(false);
	});

	test("a thrown runner is caught and reported, never rethrown", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => {
				throw new Error("spawn ENOENT");
			},
		});
		expect(out.ok).toBe(false);
		expect(out.code).toBe("error");
		expect(String(out.reason)).toContain("spawn ENOENT");
		expect(dictationActive()).toBe(false);
	});

	test("a missing executable degrades to a platform message", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => ({ code: DICTATION_EXIT.missing, stdout: "", stderr: "ENOENT", missing: true }),
		});
		expect(out.ok).toBe(false);
		expect(out.code).toBe("missing");
		expect(out.reason).toBe("dictation: no speech engine on this platform");
	});

	test("a timeout is reported as a timeout (code 124, like the clipboard path)", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => ({ code: DICTATION_EXIT.timedOut, stdout: "", stderr: "timed out after 30000ms" }),
		});
		expect(out.code).toBe("timeout");
		expect(out.reason).toBe("dictation: timed out");
	});

	test("empty stdout is a no-op with a message, not empty text inserted", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: okRunner("   \r\n  "),
		});
		expect(out.ok).toBe(false);
		expect(out.code).toBe("empty");
		expect(out.text).toBeUndefined();
	});

	test("a stderr detail is surfaced (one line, bounded)", async () => {
		resetDictation();
		const out = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => ({ code: 1, stdout: "", stderr: "boom\nsecond line" }),
		});
		expect(out.reason).toBe("dictation: boom second line");
		expect(String(out.reason).length).toBeLessThan(200);
	});

	test("a second start while one is running is refused, not queued", async () => {
		resetDictation();
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const first = startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => {
				await gate;
				return { code: 0, stdout: "first", stderr: "" };
			},
		});
		await Promise.resolve();
		expect(dictationActive()).toBe(true);
		const second = await startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: okRunner("second"),
		});
		expect(second.ok).toBe(false);
		expect(second.code).toBe("cancelled");
		release();
		expect(await first).toEqual({ ok: true, text: "first" });
		expect(dictationActive()).toBe(false);
	});

	test("cancelDictation drops a late result instead of inserting it", async () => {
		resetDictation();
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const pending = startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => {
				await gate;
				return { code: 0, stdout: "too late", stderr: "" };
			},
		});
		await Promise.resolve();
		expect(cancelDictation()).toBe(true);
		expect(dictationActive()).toBe(false);
		release();
		const out = await pending;
		expect(out.ok).toBe(false);
		expect(out.code).toBe("cancelled");
		expect(out.text).toBeUndefined();
	});

	test("cancelDictation calls the runner's kill switch", async () => {
		resetDictation();
		let killed = 0;
		const pending = startDictation({
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			timeoutMs: 60_000,
			run: async (_argv, control) => {
				control.onSpawn?.(() => {
					killed++;
				});
				await new Promise((r) => setTimeout(r, 50));
				return { code: 0, stdout: "killed", stderr: "" };
			},
		});
		await Promise.resolve();
		await Promise.resolve();
		cancelDictation();
		await pending;
		expect(killed).toBe(1);
	});

	test("cancelDictation with nothing running is harmless", () => {
		resetDictation();
		expect(cancelDictation()).toBe(false);
		expect(dictationActive()).toBe(false);
	});
});

describe("the module-level runner override", () => {
	test("setDictationRunner swaps the runner the key path uses; null restores it", async () => {
		resetDictation();
		expect(getDictationRunner()).toBe(defaultDictationRunner);
		const fake = async (): Promise<DictationRunResult> => ({ code: 0, stdout: "from the fake", stderr: "" });
		setDictationRunner(fake);
		try {
			expect(getDictationRunner()).toBe(fake);
			const out = await startDictation({ env: { [DICTATION_ENV]: "1" }, platform: "win32" });
			expect(out).toEqual({ ok: true, text: "from the fake" });
		} finally {
			setDictationRunner(null);
		}
		expect(getDictationRunner()).toBe(defaultDictationRunner);
	});
});

describe("insertDictatedText (the ONE transcript→input seam)", () => {
	test("no caret → append at the end and sync the palette once", () => {
		let syncs = 0;
		const h = host({ input: "please " });
		const out = insertDictatedText(h, "run the tests", () => syncs++);
		expect(out).toBe("please run the tests");
		expect(h.input).toBe("please run the tests");
		expect(syncs).toBe(1);
	});

	test("typing into an empty composer just sets the text", () => {
		const h = host();
		expect(insertDictatedText(h, "hello world")).toBe("hello world");
		expect(h.input).toBe("hello world");
	});

	test("with inputCursor set the transcript lands AT THE CARET", () => {
		let syncs = 0;
		const h = host({ input: "run  tests", inputCursor: 4 });
		insertDictatedText(h, "the ", () => syncs++);
		expect(h.input).toBe("run the  tests");
		// ... and the caret moves past what was just dictated.
		expect(h.inputCursor).toBe(8);
		expect(syncs).toBe(1);
	});

	test("caret at 0 inserts at the front; out-of-range carets are clamped", () => {
		const front = host({ input: "world", inputCursor: 0 });
		insertDictatedText(front, "hello ");
		expect(front.input).toBe("hello world");
		expect(front.inputCursor).toBe(6);

		const over = host({ input: "ab", inputCursor: 99 });
		insertDictatedText(over, "XY");
		expect(over.input).toBe("abXY");
		expect(over.inputCursor).toBe(4);

		const under = host({ input: "ab", inputCursor: -5 });
		insertDictatedText(under, "Z");
		expect(under.input).toBe("Zab");
		expect(under.inputCursor).toBe(1);
	});

	test("a null/NaN cursor is treated as 'no caret' (append)", () => {
		const a = host({ input: "x", inputCursor: null });
		insertDictatedText(a, "y");
		expect(a.input).toBe("xy");
		const b = host({ input: "x", inputCursor: Number.NaN });
		insertDictatedText(b, "y");
		expect(b.input).toBe("xy");
	});

	test("an empty transcript inserts nothing and does not sync", () => {
		let syncs = 0;
		const h = host({ input: "keep me" });
		expect(insertDictatedText(h, "", () => syncs++)).toBeNull();
		expect(h.input).toBe("keep me");
		expect(syncs).toBe(0);
	});

	test("a throwing sync still leaves the transcript in the composer", () => {
		const h = host();
		expect(() =>
			insertDictatedText(h, "hello", () => {
				throw new Error("palette blew up");
			}),
		).not.toThrow();
		expect(h.input).toBe("hello");
	});

	test("the caret is a CODEPOINT index, like render.ts:inputCaretIndex", () => {
		// 😀 is one code point but two UTF-16 units. A caret at 1 sits BETWEEN
		// the emoji and the "x", so the transcript must not land inside it.
		const h = host({ input: "😀x", inputCursor: 1 });
		insertDictatedText(h, "AB");
		expect(h.input).toBe("😀ABx");
		expect(h.inputCursor).toBe(3); // 1 + 2 code points, not 1 + 2 UTF-16 units + 1
		expect(Array.from(h.input).length).toBe(4);
	});

	test("an astral character in the transcript advances the caret by ONE", () => {
		const h = host({ input: "ab", inputCursor: 2 });
		insertDictatedText(h, "😀");
		expect(h.input).toBe("ab😀");
		expect(h.inputCursor).toBe(3);
	});

	test("with no caret an astral input still appends at the very end", () => {
		const h = host({ input: "😀" });
		insertDictatedText(h, "z");
		expect(h.input).toBe("😀z");
	});
});

describe("dictateIntoInput (banner + listen + insert, end to end on a fake runner)", () => {
	test("explicitly disabled (INCEPTION_DICTATION=off): no banner, no flag, no runner call, no insert", async () => {
		resetDictation();
		let called = 0;
		const h = host({ input: "keep" });
		const out = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "off" },
			platform: "win32",
			setBanner: (level, text) => {
				h.banner = { level, text };
			},
			run: async () => {
				called++;
				return { code: 0, stdout: "nope", stderr: "" };
			},
		});
		expect(out.code).toBe("disabled");
		expect(called).toBe(0);
		expect(h.banner).toBeNull();
		expect(h.dictating).toBeFalsy();
		expect(h.input).toBe("keep");
	});

	test("happy path (default ON with an unset env): listening banner first, then the transcript in the input", async () => {
		resetDictation();
		const h = host({ input: "please " });
		const seen: string[] = [];
		let syncs = 0;
		let done: DictationOutcome | null = null;
		const out = await dictateIntoInput(h, {
			env: {},
			platform: "win32",
			setBanner: (level, text) => {
				seen.push(`${level}:${text}`);
				h.banner = { level, text };
			},
			clearBanner: () => {
				h.banner = null;
			},
			sync: () => syncs++,
			done: (o) => {
				done = o;
			},
			run: async () => {
				// While the engine is listening the flag is up and the banner says so.
				expect(h.dictating).toBe(true);
				expect(h.banner).toEqual({ level: "info", text: DICTATION_BANNER });
				return { code: 0, stdout: " run the tests", stderr: "" };
			},
		});
		expect(seen[0]).toBe(`info:${DICTATION_BANNER}`);
		expect(out).toEqual({ ok: true, text: "run the tests" });
		expect(h.input).toBe("please run the tests");
		expect(h.dictating).toBe(false);
		expect(h.banner).toBeNull(); // the landed text is its own feedback
		expect(syncs).toBe(1);
		expect(done!.ok).toBe(true);
	});

	test("the transcript lands at the caret when the state has one", async () => {
		resetDictation();
		const h = host({ input: "ab", inputCursor: 1 });
		await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => ({ code: 0, stdout: "hello world", stderr: "" }),
		});
		expect(h.input).toBe("ahello worldb");
		expect(h.inputCursor).toBe(12);
	});

	test("an engine error leaves the input alone and shows an error banner", async () => {
		resetDictation();
		const h = host({ input: "keep" });
		const out = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			setBanner: (level, text) => {
				h.banner = { level, text };
			},
			run: async () => ({ code: 4, stdout: "", stderr: "no audio device" }),
		});
		expect(out.ok).toBe(false);
		expect(h.input).toBe("keep");
		expect(h.dictating).toBe(false);
		expect(h.banner!.level).toBe("error");
		expect(h.banner!.text).toBe("dictation: no microphone available");
	});

	test("nothing recognised surfaces as an error banner, not an empty insert", async () => {
		resetDictation();
		const h = host();
		await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			setBanner: (level, text) => {
				h.banner = { level, text };
			},
			run: async () => ({ code: 0, stdout: "", stderr: "" }),
		});
		expect(h.input).toBe("");
		expect(h.banner).toEqual({ level: "error", text: "dictation: nothing was recognised" });
	});

	test("Esc mid-listen: cancel drops the text and clears the flag, no insert", async () => {
		resetDictation();
		const h = host({ input: "keep" });
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const pending = dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			setBanner: (level, text) => {
				h.banner = { level, text };
			},
			clearBanner: () => {
				h.banner = null;
			},
			run: async () => {
				await gate;
				return { code: 0, stdout: "discard me", stderr: "" };
			},
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(h.dictating).toBe(true);
		expect(cancelDictation(h)).toBe(true);
		expect(h.dictating).toBe(false);
		release();
		const out = await pending;
		expect(out.code).toBe("cancelled");
		expect(h.input).toBe("keep");
	});

	test("a double key press cannot open two listen windows", async () => {
		resetDictation();
		const h = host();
		let release!: () => void;
		const gate = new Promise<void>((res) => {
			release = res;
		});
		const first = dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => {
				await gate;
				return { code: 0, stdout: "first", stderr: "" };
			},
		});
		await Promise.resolve();
		const second = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: async () => ({ code: 0, stdout: "second", stderr: "" }),
		});
		expect(second.ok).toBe(false);
		expect(second.reason).toBe("dictation is already listening");
		release();
		await first;
		expect(h.input).toBe("first");
	});

	test("leaving the screen mid-listen drops the transcript", async () => {
		resetDictation();
		const h = host({ input: "keep" });
		let exiting = false;
		const out = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			isExiting: () => exiting,
			run: async () => {
				exiting = true;
				return { code: 0, stdout: "too late", stderr: "" };
			},
		});
		expect(out.ok).toBe(true);
		expect(h.input).toBe("keep");
	});
});

describe("TUI wiring (src/tui.ts)", () => {
	// Imported lazily inside the tests so the module graph of the pure tests
	// above stays untouched.
	const tui = () => require("../src/tui") as typeof import("../src/tui");

	test("parseKeys: the bare Ctrl+G byte is {type:'ctrl',key:'g'}", () => {
		expect(tui().parseKeys("\x07")).toEqual([{ type: "ctrl", key: "g" }]);
		expect(tui().parseKeys("\x07").length).toBe(1);
	});

	test("parseKeys: both CSI aliases reach the same key", () => {
		for (const seq of DICTATION_CSI_ALIASES) {
			expect(tui().parseKeys(seq)).toEqual([{ type: "ctrl", key: "g" }]);
		}
	});

	test("parseKeys: neighbours are untouched by the new binding", () => {
		expect(tui().parseKeys("\x09")).toEqual([{ type: "tab", shift: false }]);
		expect(tui().parseKeys("\x1b[Z")).toEqual([{ type: "tab", shift: true }]);
		expect(tui().parseKeys("\x16")).toEqual([{ type: "ctrl", key: "v" }]);
		expect(tui().parseKeys("\x1b[A")).toEqual([{ type: "up" }]);
		expect(tui().parseKeys("g")).toEqual([{ type: "text", text: "g" }]);
	});

	test("dictateIntoInput: the insert option replaces the built-in arithmetic", async () => {
		resetDictation();
		const h = host({ input: "ab", inputCursor: 1 });
		const seen: string[] = [];
		const out = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: okRunner("hello"),
			insert: (text) => {
				seen.push(text);
				// simulate the caller's own inserter (caret-aware)
				const chars = Array.from(h.input);
				chars.splice(1, 0, ...Array.from(text));
				h.input = chars.join("");
				h.inputCursor = 1 + Array.from(text).length;
			},
		});
		expect(out.ok).toBe(true);
		expect(seen).toEqual(["hello"]);
		expect(h.input).toBe("ahellob");
		expect(h.inputCursor).toBe(6);
	});

	test("dictateIntoInput: a throwing insert falls back to insertDictatedText", async () => {
		resetDictation();
		const h = host();
		const out = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "1" },
			platform: "win32",
			run: okRunner("fallback"),
			insert: () => {
				throw new Error("boom");
			},
		});
		expect(out.ok).toBe(true);
		expect(h.input).toBe("fallback");
	});

	test("dictateIntoInput: insert is never called when dictation is explicitly off", async () => {
		resetDictation();
		const h = host();
		let called = 0;
		const out = await dictateIntoInput(h, {
			env: { [DICTATION_ENV]: "off" },
			platform: "win32",
			run: okRunner("nope"),
			insert: () => {
				called++;
			},
		});
		expect(out.code).toBe("disabled");
		expect(called).toBe(0);
		expect(h.input).toBe("");
		expect(h.dictating).toBeUndefined();
	});
});
