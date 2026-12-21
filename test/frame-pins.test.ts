/**
 * test/frame-pins.test.ts — PROOF that the golden-frame pin harness works.
 *
 * Runnable on its own:
 *
 *     bun test test/frame-pins.test.ts
 *
 * It exercises `test/helpers/frame-pins.ts` in all three modes against a
 * throwaway golden file in the OS temp dir, so it never touches the real
 * `test/fixtures/frames.json` and can be run in any order or in parallel with
 * the rest of the suite:
 *
 *   1. DEFAULT   — match passes; drift fails with a readable side-by-side;
 *                  a missing key fails (a pin can never be silently skipped).
 *   2. UPDATE    — `UPDATE_PINS=1` writes the new frame, prints exactly which
 *                  key changed, and passes; a follow-up default-mode run matches.
 *   3. PINS_CHECK— `PINS_CHECK=1` reports drift and FAILS but never writes,
 *                  even when UPDATE_PINS=1 is also set.
 *
 * Plus the guards that stop a real regression being laundered into "expected":
 * empty frames, whitespace-only frames, CR, ANSI escapes and bad keys are all
 * rejected — in every mode, including update mode.
 *
 * The default-golden assertions at the bottom run against the REAL committed
 * `test/fixtures/frames.json`, proving the repo-relative path resolution works
 * on Windows and on Linux CI.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_GOLDEN_FILE,
	expectFrame,
	expectFrameLines,
	expectPlainFrame,
	frameDiff,
	isCheckMode,
	isUpdateMode,
	pinKeys,
	pinUpdateSummary,
	readPin,
	REPO_ROOT,
	stripAnsi,
	TEST_DIR,
} from "./helpers/frame-pins";

// ---------------------------------------------------------------------------
// Temp golden file + console capture
// ---------------------------------------------------------------------------

const SCRATCH = join(tmpdir(), `inception-frame-pins-${process.pid}-${Date.now()}`);
const SCRATCH_GOLDEN = join(SCRATCH, "frames.json");

function scratchGolden(): string {
	mkdirSync(SCRATCH, { recursive: true });
	return SCRATCH_GOLDEN;
}

/** Run `fn` with the pin mode env vars set, restoring them afterwards. */
function withEnv<T>(env: { update?: string; check?: string }, fn: () => T): T {
	const prevUpdate = process.env.UPDATE_PINS;
	const prevCheck = process.env.PINS_CHECK;
	const restore = () => {
		if (prevUpdate === undefined) delete process.env.UPDATE_PINS;
		else process.env.UPDATE_PINS = prevUpdate;
		if (prevCheck === undefined) delete process.env.PINS_CHECK;
		else process.env.PINS_CHECK = prevCheck;
	};
	delete process.env.UPDATE_PINS;
	delete process.env.PINS_CHECK;
	if (env.update !== undefined) process.env.UPDATE_PINS = env.update;
	if (env.check !== undefined) process.env.PINS_CHECK = env.check;
	try {
		return fn();
	} finally {
		restore();
	}
}

type Capture = { out: string; err: string };

/** Run `fn`, capturing console.log / console.error into one transcript. */
function capture<T>(fn: () => T): { result: T; threw: unknown; log: Capture } {
	const log: Capture = { out: "", err: "" };
	const realLog = console.log;
	const realErr = console.error;
	console.log = (...parts: unknown[]) => {
		log.out += `${parts.map((p) => String(p)).join(" ")}\n`;
	};
	console.error = (...parts: unknown[]) => {
		log.err += `${parts.map((p) => String(p)).join(" ")}\n`;
	};
	let result!: T;
	let threw: unknown = undefined;
	try {
		result = fn();
	} catch (err) {
		threw = err;
	} finally {
		console.log = realLog;
		console.error = realErr;
	}
	return { result, threw, log };
}

/**
 * `capture()` with the pin env forced to DEFAULT mode. Used by every test that
 * asserts a failure, so this file still proves the default behaviour even when
 * the whole suite is being run with `UPDATE_PINS=1`.
 */
function captureDefault<T>(fn: () => T): ReturnType<typeof capture<T>> {
	return withEnv({}, () => capture(fn));
}

/** The on-disk truth, bypassing the helper's in-process cache. */
function goldenOnDisk(file: string): Record<string, string | string[]> {
	return JSON.parse(readFileSync(file, "utf8")) as Record<string, string | string[]>;
}

function seedGolden(file: string, pins: Record<string, string>): void {
	const shape: Record<string, string[]> = {};
	for (const [key, value] of Object.entries(pins)) shape[key] = value.split("\n");
	mkdirSync(join(file, ".."), { recursive: true });
	writeFileSync(file, `${JSON.stringify(shape, null, 2)}\n`, "utf8");
}

afterAll(() => {
	if (existsSync(SCRATCH)) rmSync(SCRATCH, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. DEFAULT MODE — match passes, drift fails, missing key fails
// ---------------------------------------------------------------------------

const FRAME_A = ["┌────┐", "│ ok │", "└────┘"].join("\n");
const FRAME_B = ["┌──────┐", "│ ok   │", "└──────┘"].join("\n"); // 2 columns wider

describe("default mode (no env vars)", () => {
	test("a matching frame passes and nothing is written", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/match": FRAME_A });
		const before = readFileSync(golden, "utf8");

		const { threw, log } = captureDefault(() => expectFrame(FRAME_A, "selftest/match", { file: golden }));

		expect(threw).toBeUndefined();
		expect(readFileSync(golden, "utf8")).toBe(before);
		// A passing pin is silent — no update banner, no drift banner.
		expect(log.out).not.toContain("[frame-pins]");
		expect(log.err).not.toContain("FRAME PIN");
	});

	test("a drifted frame FAILS (exact string equality, not a prefix match)", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/drift": FRAME_A });

		const { threw, log } = captureDefault(() => expectFrame(FRAME_B, "selftest/drift", { file: golden }));

		// It must actually fail: a pin is still an exact equality.
		expect(threw).toBeDefined();
		// Both frames are in the failure text (bun escapes the newlines, so check
		// the individual rows rather than the joined string).
		for (const row of [...FRAME_A.split("\n"), ...FRAME_B.split("\n")]) {
			expect(String(threw)).toContain(row);
		}
		// …and it must be a real bun assertion, not a bare throw.
		expect(String(threw)).toMatch(/expect\(received\)\.toBe\(expected\)/);

		// The report says what changed, in reviewable terms.
		expect(log.err).toContain("FRAME PIN MISMATCH");
		expect(log.err).toContain("selftest/drift");
		expect(log.err).toContain("first differing line: 1");
		expect(log.err).toContain("width 6 -> 8");
		expect(log.err).toContain("UPDATE_PINS=1");
	});

	test("drift is detected on a LATER line too, and the diff points at it", () => {
		const golden = scratchGolden();
		const expected = ["aa", "bb", "cc", "dd"].join("\n");
		const actual = ["aa", "bb", "cc", "dX"].join("\n");
		seedGolden(golden, { "selftest/late-line": expected });

		const { threw, log } = captureDefault(() => expectFrame(actual, "selftest/late-line", { file: golden }));

		expect(threw).toBeDefined();
		expect(log.err).toContain("first differing line: 4");
		// gutter width follows the largest line number (4 here), so the marker
		// sits one column in: "  -4 │ dd" / "  +4 │ dX".
		expect(log.err).toContain("-4 │ dd");
		expect(log.err).toContain("+4 │ dX");
		expect(log.err).toContain('^ col 2: expected "d" got "X"');
	});

	test("trailing whitespace is a real difference and is called out", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/trailing-ws": "│ a │" });
		const { threw, log } = captureDefault(() =>
			expectFrame("│ a  │".replace("  │", " │ "), "selftest/trailing-ws", { file: golden }),
		);
		expect(threw).toBeDefined();
		expect(log.err).toContain("trailing whitespace");
	});

	test("a MISSING key fails loudly instead of silently skipping the pin", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/match": FRAME_A });

		const { threw, log } = captureDefault(() => expectFrame(FRAME_A, "selftest/never-pinned", { file: golden }));

		expect(threw).toBeDefined();
		expect(String(threw)).toContain("FRAME PIN MISSING");
		expect(String(threw)).toContain("selftest/never-pinned");
		expect(log.err).toContain("UPDATE_PINS=1");
	});

	test("a golden file that does not exist at all is treated as empty, not as a pass", () => {
		const golden = join(SCRATCH, "does-not-exist-yet.json");
		const { threw } = captureDefault(() => expectFrame(FRAME_A, "selftest/absent", { file: golden }));
		expect(threw).toBeDefined();
		expect(existsSync(golden)).toBe(false); // reading never creates the file
	});
});

// ---------------------------------------------------------------------------
// 2. UPDATE MODE — writes, prints the change, passes; then matches
// ---------------------------------------------------------------------------

describe("UPDATE_PINS=1 (write mode)", () => {
	test("stores a NEW key, prints the pin key, and passes", () => {
		const golden = scratchGolden();
		seedGolden(golden, {});

		const { threw, log } = withEnv({ update: "1" }, () =>
			capture(() => expectFrame(FRAME_A, "selftest/new-key", { file: golden })),
		);

		expect(threw).toBeUndefined();
		expect(log.out).toContain("[frame-pins] PIN ADDED: selftest/new-key");
		expect(log.out).toContain("REVIEW THIS");

		// On-disk truth: one line per array element, canonical form.
		const disk = goldenOnDisk(golden);
		expect(disk["selftest/new-key"]).toEqual(FRAME_A.split("\n"));
		expect(readPin("selftest/new-key", { file: golden })).toBe(FRAME_A);
	});

	test("stores a CHANGED key, prints the old-vs-new diff, and passes", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/changed": FRAME_A });

		const { threw, log } = withEnv({ update: "1" }, () =>
			capture(() => expectFrame(FRAME_B, "selftest/changed", { file: golden })),
		);

		expect(threw).toBeUndefined();
		expect(log.out).toContain("[frame-pins] PIN UPDATED: selftest/changed");
		// The banner must show what it changed, so the git diff is reviewable.
		expect(log.out).toContain("first differing line: 1");
		expect(log.out).toContain("width 6 -> 8");
		expect(log.out).toContain("git diff --");

		expect(goldenOnDisk(golden)["selftest/changed"]).toEqual(FRAME_B.split("\n"));
	});

	test("an UNCHANGED pin is not rewritten and prints nothing", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/stable": FRAME_A });
		const before = readFileSync(golden, "utf8");

		const { threw, log } = withEnv({ update: "1" }, () =>
			capture(() => expectFrame(FRAME_A, "selftest/stable", { file: golden })),
		);

		expect(threw).toBeUndefined();
		expect(readFileSync(golden, "utf8")).toBe(before);
		expect(log.out).toBe("");
	});

	test("UPDATE THEN MATCH: the value written by update mode satisfies default mode", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/roundtrip": FRAME_A });

		withEnv({ update: "1" }, () => capture(() => expectFrame(FRAME_B, "selftest/roundtrip", { file: golden })));

		// Default mode, fresh process semantics: read back from disk and match.
		const { threw, log } = captureDefault(() => expectFrame(FRAME_B, "selftest/roundtrip", { file: golden }));
		expect(threw).toBeUndefined();
		expect(log.err).toBe("");

		// …and the OLD frame is now a genuine failure (the pin really moved).
		const stale = captureDefault(() => expectFrame(FRAME_A, "selftest/roundtrip", { file: golden }));
		expect(stale.threw).toBeDefined();
		expect(stale.log.err).toContain("FRAME PIN MISMATCH");
	});

	test("keys are written sorted, one array element per line — a reviewable git diff", () => {
		const golden = scratchGolden();
		seedGolden(golden, {});

		withEnv({ update: "1" }, () => {
			capture(() => expectFrame(FRAME_A, "selftest/zeta", { file: golden }));
			capture(() => expectFrame(FRAME_A, "selftest/alpha", { file: golden }));
		});

		const raw = readFileSync(golden, "utf8");
		expect(raw.indexOf('"selftest/alpha"')).toBeLessThan(raw.indexOf('"selftest/zeta"'));
		expect(raw.endsWith("\n")).toBe(true);
		expect(raw).not.toContain("\r");
		// One array element per line: the frame's rows are separate JSON lines.
		expect(raw).toContain('    "┌────┐",\n');
		expect(raw).toContain('    "│ ok │",\n');
		expect(pinKeys({ file: golden })).toEqual(["selftest/alpha", "selftest/zeta"]);
	});

	test("pinUpdateSummary() lists exactly the keys this process changed", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/sum-changed": FRAME_A });
		const before = pinUpdateSummary();

		withEnv({ update: "1" }, () => {
			capture(() => expectFrame(FRAME_B, "selftest/sum-changed", { file: golden }));
			capture(() => expectFrame(FRAME_A, "selftest/sum-added", { file: golden }));
		});

		const after = pinUpdateSummary();
		expect(after.updated).toContain("selftest/sum-changed");
		expect(after.added).toContain("selftest/sum-added");
		expect(after.updated.length).toBeGreaterThanOrEqual(before.updated.length);
	});
});

// ---------------------------------------------------------------------------
// 3. PINS_CHECK=1 — never writes, reports drift
// ---------------------------------------------------------------------------

describe("PINS_CHECK=1 (check mode, for CI)", () => {
	test("a matching frame passes silently", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/check-match": FRAME_A });
		const { threw, log } = withEnv({ check: "1" }, () =>
			capture(() => expectFrame(FRAME_A, "selftest/check-match", { file: golden })),
		);
		expect(threw).toBeUndefined();
		expect(log.err).toBe("");
	});

	test("drift is reported as DRIFT and FAILS, and the golden file is NOT written", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/check-drift": FRAME_A });
		const before = readFileSync(golden, "utf8");

		const { threw, log } = withEnv({ check: "1" }, () =>
			capture(() => expectFrame(FRAME_B, "selftest/check-drift", { file: golden })),
		);

		expect(threw).toBeDefined();
		expect(log.err).toContain("FRAME PIN DRIFT");
		expect(log.err).toContain("selftest/check-drift");
		expect(readFileSync(golden, "utf8")).toBe(before);
	});

	test("PINS_CHECK=1 OVERRIDES UPDATE_PINS=1 — CI must never rewrite a golden", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/check-wins": FRAME_A });
		const before = readFileSync(golden, "utf8");

		const { threw, log } = withEnv({ check: "1", update: "1" }, () =>
			capture(() => expectFrame(FRAME_B, "selftest/check-wins", { file: golden })),
		);

		// `withEnv` restored whatever the AMBIENT env was — do not assume it was
		// "no mode set". Under the CI gate (PINS_CHECK=1 bun test) this process
		// really is in check mode, and asserting `false` here made the harness's
		// own self-test fail in exactly the configuration it is meant to guard.
		expect(threw).toBeDefined();
		expect(log.err).toContain("FRAME PIN DRIFT");
		expect(readFileSync(golden, "utf8")).toBe(before);
		expect(goldenOnDisk(golden)["selftest/check-wins"]).toEqual(FRAME_A.split("\n"));

		// The override itself is asserted INSIDE the forced env, where it is true
		// regardless of what the ambient env says.
		withEnv({ check: "1", update: "1" }, () => {
			expect(isCheckMode()).toBe(true);
			expect(isUpdateMode()).toBe(false);
		});
		// And `withEnv` restores the ambient env rather than clearing it.
		const ambientCheck = process.env.PINS_CHECK;
		withEnv({ check: "1" }, () => expect(isCheckMode()).toBe(true));
		expect(process.env.PINS_CHECK).toBe(ambientCheck);
	});

	test("a missing key in check mode says CI cannot fix it", () => {
		const golden = scratchGolden();
		seedGolden(golden, {});
		const { threw, log } = withEnv({ check: "1" }, () =>
			capture(() => expectFrame(FRAME_A, "selftest/check-missing", { file: golden })),
		);
		expect(threw).toBeDefined();
		expect(log.err).toContain("FRAME PIN DRIFT (missing)");
		expect(log.err).toContain("CI cannot fix this");
		expect(existsSync(golden)).toBe(true);
		expect(goldenOnDisk(golden)["selftest/check-missing"]).toBeUndefined();
	});

	test("mode helpers read the env at call time", () => {
		withEnv({}, () => {
			expect(isUpdateMode()).toBe(false);
			expect(isCheckMode()).toBe(false);
		});
		withEnv({ update: "1" }, () => {
			expect(isUpdateMode()).toBe(true);
			expect(isCheckMode()).toBe(false);
		});
		withEnv({ check: "1", update: "1" }, () => {
			expect(isCheckMode()).toBe(true);
			expect(isUpdateMode()).toBe(false);
		});
		// "1" is not the only truthy spelling, but junk is not truthy.
		withEnv({ update: "0" }, () => expect(isUpdateMode()).toBe(false));
	});
});

// ---------------------------------------------------------------------------
// 3b. THE CI GATE MUST NOT PASS VACUOUSLY
//
// `PINS_CHECK=1` is the CI gate for the whole suite, so the harness has to be
// provably strict in the exact way a sloppy implementation would not be:
//
//   * a golden key that is ABSENT must fail (not "nothing to compare -> pass")
//   * a golden value that differs by EXACTLY ONE CHARACTER must fail
//   * that includes a SINGLE TRAILING SPACE, which is the realistic TUI bug
//     (a padded frame that lost its padding is a layout change)
//   * a golden entry that is EMPTY or WHITESPACE-ONLY must be rejected on
//     READ, because `expect(actual).toBe("   ")` proves nothing
//
// Every test here runs under PINS_CHECK=1 with UPDATE_PINS=1 ALSO set, which is
// the worst case: a harness that let update mode win would silently rewrite the
// golden and go green in CI.
// ---------------------------------------------------------------------------

describe("PINS_CHECK=1 cannot pass vacuously (the CI gate)", () => {
	/** Run under the CI gate AND the update flag, capturing output. */
	function underGate<T>(fn: () => T) {
		return withEnv({ check: "1", update: "1" }, () => capture(fn));
	}

	test("a golden key that is MISSING fails under PINS_CHECK=1", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/other-key": FRAME_A });
		const before = readFileSync(golden, "utf8");

		const { threw, log } = underGate(() => expectFrame(FRAME_A, "selftest/absent-key", { file: golden }));

		expect(threw).toBeDefined();
		expect(String(threw)).toContain("FRAME PIN DRIFT (missing)");
		expect(String(threw)).toContain("selftest/absent-key");
		expect(log.err).toContain("CI cannot fix this");
		// The gate must never heal the golden file, not even to "help".
		expect(readFileSync(golden, "utf8")).toBe(before);
		expect(goldenOnDisk(golden)["selftest/absent-key"]).toBeUndefined();
	});

	test("a golden value that differs by EXACTLY ONE CHARACTER fails under PINS_CHECK=1", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/one-char": FRAME_A });
		const before = readFileSync(golden, "utf8");

		// Same length, same line count: one glyph changed in the middle.
		const oneChar = FRAME_A.replace("ok", "oK");
		expect(oneChar.length).toBe(FRAME_A.length);
		expect(oneChar).not.toBe(FRAME_A);

		const { threw, log } = underGate(() => expectFrame(oneChar, "selftest/one-char", { file: golden }));

		expect(threw).toBeDefined();
		expect(log.err).toContain("FRAME PIN DRIFT");
		expect(log.err).toContain("selftest/one-char");
		expect(readFileSync(golden, "utf8")).toBe(before);
	});

	test("a SINGLE TRAILING SPACE difference fails under PINS_CHECK=1", () => {
		// A fixed-width frame is space-padded on every row, so "the renderer lost
		// one column of padding" is the realistic regression. It must fail on a
		// MIDDLE row and on the LAST row: a harness that compared with
		// `expected.trimEnd() === actual.trimEnd()` would sail past the last-row
		// case, and that is exactly the weakening this test exists to forbid.
		const cases = [
			// [label, pinned, actual-one-column-shorter]
			["mid-frame", "│ ok │   \n└────┘", "│ ok │  \n└────┘"],
			["last-line", "│ ok │\n└────┘   ", "│ ok │\n└────┘  "],
		] as const;

		for (const [label, pinned, actual] of cases) {
			const golden = scratchGolden();
			const key = `selftest/trailing-space-${label}`;
			seedGolden(golden, { [key]: pinned });
			const before = readFileSync(golden, "utf8");

			expect(actual.length).toBe(pinned.length - 1); // exactly ONE character

			const { threw, log } = underGate(() => expectFrame(actual, key, { file: golden }));

			expect(threw).toBeDefined();
			expect(log.err).toContain("FRAME PIN DRIFT");
			expect(log.err).toContain(key);
			expect(log.err).toContain("trailing whitespace"); // and it names the KIND of drift
			expect(readFileSync(golden, "utf8")).toBe(before); // CI never heals the golden
		}
	});

	test("a golden entry containing only WHITESPACE is rejected on READ, in every mode", () => {
		const golden = scratchGolden();
		// Hand-edited / merge-mangled golden: the value is blank.
		seedGolden(golden, { "selftest/blank-golden": "   \n  " });

		for (const [label, env] of [
			["default", {}],
			["check", { check: "1" }],
			["update", { update: "1" }],
		] as const) {
			const { threw } = withEnv(env, () => capture(() => expectFrame(FRAME_A, "selftest/blank-golden", { file: golden })));
			expect(threw).toBeDefined();
			expect(String(threw)).toContain("WHITESPACE-ONLY");
			expect(label).toBeTruthy();
		}
		// A blank golden can never be silently upgraded into a real pin either.
		expect(goldenOnDisk(golden)["selftest/blank-golden"]).toEqual(["   ", "  "]);
	});

	test("an EMPTY golden entry is rejected on READ, in every mode", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/empty-golden": "" });

		for (const env of [{}, { check: "1" }, { update: "1" }]) {
			const { threw } = withEnv(env, () => capture(() => expectFrame(FRAME_A, "selftest/empty-golden", { file: golden })));
			expect(threw).toBeDefined();
			expect(String(threw)).toContain("EMPTY frame");
		}
		expect(goldenOnDisk(golden)["selftest/empty-golden"]).toEqual([""]);
	});

	test("a golden entry that differs only by line COUNT fails under PINS_CHECK=1", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/line-count": FRAME_A });
		const before = readFileSync(golden, "utf8");

		// One row dropped — the classic "the chart collapsed" regression.
		const dropped = FRAME_A.split("\n").slice(0, 2).join("\n");

		const { threw, log } = underGate(() => expectFrame(dropped, "selftest/line-count", { file: golden }));

		expect(threw).toBeDefined();
		expect(log.err).toContain("FRAME PIN DRIFT");
		expect(readFileSync(golden, "utf8")).toBe(before);
	});

	test("readPin() surfaces a blank golden instead of hiding it", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/blank-read": " \n " });
		expect(() => readPin("selftest/blank-read", { file: golden })).toThrow(/WHITESPACE-ONLY/);
	});
});

// ---------------------------------------------------------------------------
// 4. GUARDS — never launder a regression into "expected"
// ---------------------------------------------------------------------------

describe("guards", () => {
	test("an EMPTY frame is refused in default AND update mode", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/empty": FRAME_A });

		const dflt = captureDefault(() => expectFrame("", "selftest/empty", { file: golden }));
		expect(dflt.threw).toBeDefined();
		expect(String(dflt.threw)).toContain("EMPTY frame");
		expect(String(dflt.threw)).toContain("vacuous");

		const upd = withEnv({ update: "1" }, () =>
			capture(() => expectFrame("", "selftest/empty", { file: golden })),
		);
		expect(upd.threw).toBeDefined();
		// The golden still holds the real frame: nothing was laundered away.
		expect(goldenOnDisk(golden)["selftest/empty"]).toEqual(FRAME_A.split("\n"));
	});

	test("a WHITESPACE-ONLY frame is refused", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/blank": FRAME_A });
		const { threw } = captureDefault(() => expectFrame("   \n  \n", "selftest/blank", { file: golden }));
		expect(threw).toBeDefined();
		expect(String(threw)).toContain("WHITESPACE-ONLY");
	});

	test("a frame containing CR is refused (CRLF would break Linux CI)", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/crlf": FRAME_A });
		const { threw } = withEnv({ update: "1" }, () =>
			capture(() => expectFrame("┌────┐\r\n│ ok │\r\n└────┘", "selftest/crlf", { file: golden })),
		);
		expect(threw).toBeDefined();
		expect(String(threw)).toContain("contains CR");
		expect(goldenOnDisk(golden)["selftest/crlf"]).toEqual(FRAME_A.split("\n"));
	});

	test("a frame containing an ANSI escape is refused, with a stripAnsi hint", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/ansi": FRAME_A });
		const { threw } = withEnv({ update: "1" }, () =>
			capture(() => expectFrame("\u001b[32m┌────┐\u001b[0m", "selftest/ansi", { file: golden })),
		);
		expect(threw).toBeDefined();
		expect(String(threw)).toContain("control character U+001b");
		expect(String(threw)).toContain("stripAnsi");
	});

	test("stripAnsi + expectPlainFrame let a coloured frame be pinned as plain text", () => {
		const golden = scratchGolden();
		seedGolden(golden, {});
		const coloured = "\u001b[1m┌────┐\u001b[0m\n\u001b[32m│ ok │\u001b[0m\n\u001b[1m└────┘\u001b[0m";

		expect(stripAnsi(coloured)).toBe(FRAME_A);
		const { threw } = withEnv({ update: "1" }, () =>
			capture(() => expectPlainFrame(coloured, "selftest/plain", { file: golden })),
		);
		expect(threw).toBeUndefined();
		expect(readPin("selftest/plain", { file: golden })).toBe(FRAME_A);
	});

	test("a bad pin key is refused", () => {
		const golden = scratchGolden();
		seedGolden(golden, {});
		for (const bad of ["", "  ", " padded ", "with\nnewline", "with\r"]) {
			const { threw } = captureDefault(() => expectFrame(FRAME_A, bad, { file: golden }));
			expect(threw).toBeDefined();
			expect(String(threw)).toContain("pinKey");
		}
	});

	test("a corrupt golden file is reported, not silently ignored", () => {
		const golden = join(SCRATCH, "corrupt.json");
		mkdirSync(join(golden, ".."), { recursive: true });
		writeFileSync(golden, "{ not json", "utf8");
		const { threw } = captureDefault(() => expectFrame(FRAME_A, "selftest/corrupt", { file: golden }));
		expect(threw).toBeDefined();
		expect(String(threw)).toContain("not valid JSON");
	});

	test("a golden entry that is neither a string nor a string[] is reported", () => {
		const golden = join(SCRATCH, "badshape.json");
		mkdirSync(join(golden, ".."), { recursive: true });
		writeFileSync(golden, JSON.stringify({ "selftest/bad": 42 }), "utf8");
		const { threw } = captureDefault(() => expectFrame(FRAME_A, "selftest/bad", { file: golden }));
		expect(threw).toBeDefined();
		expect(String(threw)).toContain("must be a string or an array");
	});
});

// ---------------------------------------------------------------------------
// 5. Convenience helpers + the diff renderer
// ---------------------------------------------------------------------------

describe("convenience helpers", () => {
	test("expectFrameLines pins a string[] of rendered rows", () => {
		const golden = scratchGolden();
		seedGolden(golden, { "selftest/lines": FRAME_A });
		const { threw } = captureDefault(() => expectFrameLines(FRAME_A.split("\n"), "selftest/lines", { file: golden }));
		expect(threw).toBeUndefined();
	});

	test("frameDiff reports counts, the first differing line and the column", () => {
		const report = frameDiff(FRAME_A, FRAME_B, "selftest/diff", DEFAULT_GOLDEN_FILE);
		expect(report).toContain("pin:     selftest/diff");
		expect(report).toContain("expected: 3 line(s), widest 6 cols");
		expect(report).toContain("actual:   3 line(s), widest 8 cols");
		expect(report).toContain("first differing line: 1");
		expect(report).toContain("^ col 6");
		expect(report).toContain("(width 6 -> 8)");
	});

	test("frameDiff reports a line-count change", () => {
		const report = frameDiff("a\nb", "a\nb\nc", "selftest/lines-diff");
		expect(report).toContain("line count differs: expected 2, actual 3");
		expect(report).toContain("<no such line>");
	});

	test("frameDiff makes trailing spaces visible", () => {
		const report = frameDiff("│ a │", "│ a │ ", "selftest/ws");
		expect(report).toContain("\u00b7");
	});
});

// ---------------------------------------------------------------------------
// 6. The REAL committed golden file — path resolution on every platform
// ---------------------------------------------------------------------------

describe("committed golden file", () => {
	test("paths resolve inside the repo with forward slashes", () => {
		// Windows and Linux must both land on <repo>/test/fixtures/frames.json.
		// Do NOT pin the checkout directory NAME (e.g. `.../inception`): that
		// breaks on any `actions/checkout` with a `path:`, a self-hosted runner,
		// a git worktree, or a tarball extracted somewhere else. The property
		// under test is containment in the repo root, not what the root is called.
		const norm = (p: string) => p.split("\\").join("/");
		expect(norm(DEFAULT_GOLDEN_FILE)).toBe(`${norm(TEST_DIR)}/fixtures/frames.json`);
		expect(norm(DEFAULT_GOLDEN_FILE).endsWith("/test/fixtures/frames.json")).toBe(true);
		// The resolved golden really does live inside the repo root…
		expect(norm(DEFAULT_GOLDEN_FILE).startsWith(`${norm(REPO_ROOT)}/`)).toBe(true);
		// …and the repo root is a real checkout, whatever it is named.
		expect(existsSync(join(REPO_ROOT, "package.json"))).toBe(true);
	});

	test("test/fixtures/frames.json exists and is a flat JSON object", () => {
		expect(existsSync(DEFAULT_GOLDEN_FILE)).toBe(true);
		const raw = readFileSync(DEFAULT_GOLDEN_FILE, "utf8");
		expect(raw).not.toContain("\r");
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		expect(Array.isArray(parsed)).toBe(false);
		expect(typeof parsed).toBe("object");
	});

	test("the live pin in the committed golden matches the default (no `file:`) path", () => {
		// Proves the default golden file is read correctly end-to-end. In
		// UPDATE_PINS mode this is a no-op because the value already matches.
		const { threw } = captureDefault(() => expectFrame(FRAME_A, "frame-pins-selftest/default-golden", undefined));
		expect(threw).toBeUndefined();
		expect(readPin("frame-pins-selftest/default-golden")).toBe(FRAME_A);
	});
});
