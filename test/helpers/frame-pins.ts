/**
 * test/helpers/frame-pins.ts — GOLDEN-FRAME PINS for the INCEPTION TUI.
 *
 * WHY THIS EXISTS
 * ---------------
 * The suite pins rendered ASCII frames as hand-written string literals spread
 * over ~11 test files. A cosmetic geometry change ("map boxes are 2 columns
 * wider") therefore costs a hand-repin across a dozen files, and routinely
 * leaves stale pins behind — which is exactly how the tree ends up red for
 * hours. This module moves the expected frames into ONE committed golden file
 * (`test/fixtures/frames.json`) keyed by pin key, so a geometry change becomes
 * one command instead of a manual re-typing exercise.
 *
 * WHAT A PIN IS (and is NOT)
 * --------------------------
 * A pin is still an EXACT string equality between the rendered frame and the
 * golden text. Nothing here is a fuzzy match, a prefix match or a "close
 * enough". `toContain(...)` / regex / geometry-invariant assertions are NOT
 * pins and must stay as literals in the test files: replacing them with a
 * golden value would WEAKEN them.
 *
 * WHAT IT DOES NOT DO — read docs/FRAME-PINS.md before adopting it.
 *   - It does not verify that the new frame is CORRECT. It only records it.
 *     Regenerating a pin is not a substitute for reading the diff.
 *   - It does not review anything for you. It prints a loud per-key line and
 *     leaves the review to `git diff -- test/fixtures/frames.json`.
 *   - It does not snapshot ANSI colour. Values containing ESC (or any C0
 *     control char other than LF/TAB) are REJECTED, so pins must be plain
 *     text: run the frame through `stripAnsi()` first. Colour is a separate
 *     concern (test/render-theme.test.ts).
 *
 * MODES (read from the environment AT CALL TIME, so tests can flip them)
 * ---------------------------------------------------------------------
 *   (unset)        read-only. Assert actual === golden. Fail on drift or on a
 *                  missing key.
 *   UPDATE_PINS=1  write mode. Store the new value in the golden file, print
 *                  exactly which keys changed, and PASS. Intended to be run by
 *                  a human, reviewed with `git diff`, and committed on its own.
 *   PINS_CHECK=1   check mode. Never writes — even if UPDATE_PINS is also set.
 *                  Reports drift with an unmistakable banner. This is what CI
 *                  must use.
 *
 * DEPENDENCIES: node:fs / node:path / node:url only (plus `expect` from
 * bun:test so a mismatch is a real assertion failure).
 *
 * PATH HANDLING: everything is resolved with `fileURLToPath(import.meta.url)`
 * + `path.join`, so it works on Linux CI as well as on Windows.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "bun:test";

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url));

/** `.../inception/test` */
export const TEST_DIR = resolve(HERE, "..");
/** `.../inception` */
export const REPO_ROOT = resolve(TEST_DIR, "..");
/** `.../inception/test/fixtures` */
export const FIXTURE_DIR = join(TEST_DIR, "fixtures");
/** The committed golden file every pin reads from by default. */
export const DEFAULT_GOLDEN_FILE = join(FIXTURE_DIR, "frames.json");

/** A golden file is a flat object: pin key -> the expected frame. */
export type PinOptions = {
	/**
	 * Golden file to use instead of the default. Relative paths resolve against
	 * `test/`. Use one golden per test file if you prefer smaller diffs
	 * (`file: "fixtures/frames-render.json"`).
	 */
	file?: string;
};

/** A stored value is either a plain string or an array of lines (canonical). */
type StoredPin = string | string[];
type GoldenShape = Record<string, StoredPin>;

// ---------------------------------------------------------------------------
// Modes
// ---------------------------------------------------------------------------

function truthyEnv(name: string): boolean {
	const raw = process.env[name];
	if (raw === undefined) return false;
	const v = raw.trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes";
}

/** True when `PINS_CHECK=1` is in effect: never write, only report drift. */
export function isCheckMode(): boolean {
	return truthyEnv("PINS_CHECK");
}

/** True when `UPDATE_PINS=1` is in effect AND check mode is not overriding it. */
export function isUpdateMode(): boolean {
	return truthyEnv("UPDATE_PINS") && !isCheckMode();
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

// ESC, C0 controls other than TAB (0x09) and LF (0x0A), and DEL.
// CR (0x0D) is rejected separately with its own message.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const ANSI_CSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g;

/** Strip ANSI colour/SGR sequences. Pins are always plain text. */
export function stripAnsi(input: string): string {
	return input.replace(ANSI_CSI, "");
}

/** Display width, surrogate-pair aware. Box-drawing glyphs are width 1. */
function cols(line: string): number {
	return [...line].length;
}

function rel(absPath: string): string {
	return relative(REPO_ROOT, absPath).split("\\").join("/");
}

// ---------------------------------------------------------------------------
// Guards — never let a regression be laundered into "expected"
// ---------------------------------------------------------------------------

function assertPinKey(pinKey: string): void {
	if (typeof pinKey !== "string" || pinKey.length === 0) {
		throw new Error("[frame-pins] pinKey must be a non-empty string");
	}
	if (pinKey !== pinKey.trim()) {
		throw new Error(`[frame-pins] pinKey must not have leading/trailing whitespace: ${JSON.stringify(pinKey)}`);
	}
	if (CONTROL_CHARS.test(pinKey) || pinKey.includes("\n") || pinKey.includes("\r")) {
		throw new Error(`[frame-pins] pinKey contains a control character: ${JSON.stringify(pinKey)}`);
	}
}

/**
 * Reject any value we refuse to store as a pin. Throws with an actionable
 * message; this runs in EVERY mode, including UPDATE_PINS=1, so a bad frame
 * can never be written into the golden file.
 */
function assertPinnable(value: string, pinKey: string, what: string): void {
	if (typeof value !== "string") {
		throw new Error(`[frame-pins] ${what} for "${pinKey}" must be a string, got ${typeof value}`);
	}
	if (value.length === 0) {
		throw new Error(
			`[frame-pins] refusing to pin an EMPTY frame for "${pinKey}". ` +
				`An empty golden would make the assertion vacuous. ` +
				`If the renderer really returns "" here, assert that directly with expect(...).toBe("").`,
		);
	}
	if (value.trim().length === 0) {
		throw new Error(
			`[frame-pins] refusing to pin a WHITESPACE-ONLY frame for "${pinKey}" ` +
				`(${value.length} chars, nothing visible). A blank golden proves nothing.`,
		);
	}
	if (value.includes("\r")) {
		throw new Error(
			`[frame-pins] ${what} for "${pinKey}" contains CR (\\r). ` +
				`Pins must be LF-only — the golden file is committed and CRLF would ` +
				`differ between Windows and Linux CI. Normalise the frame first.`,
		);
	}
	const ctrl = CONTROL_CHARS.exec(value);
	if (ctrl) {
		const code = ctrl[0].charCodeAt(0).toString(16).padStart(4, "0");
		throw new Error(
			`[frame-pins] ${what} for "${pinKey}" contains a control character U+${code} ` +
				`at index ${ctrl.index}. ` +
				(code === "001b"
					? `That looks like an ANSI escape — pins must be plain text: pass the frame through stripAnsi() first (colour belongs in test/render-theme.test.ts).`
					: `Pins must be printable text.`),
		);
	}
}

// ---------------------------------------------------------------------------
// Golden file I/O
// ---------------------------------------------------------------------------

function resolveGolden(opts?: PinOptions): string {
	const file = opts?.file;
	if (!file) return DEFAULT_GOLDEN_FILE;
	return isAbsolute(file) ? file : resolve(TEST_DIR, file);
}

function parseGolden(raw: string, file: string): GoldenShape {
	if (raw.trim() === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (err) {
		throw new Error(`[frame-pins] ${rel(file)} is not valid JSON: ${(err as Error).message}`);
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`[frame-pins] ${rel(file)} must be a flat JSON object of pinKey -> frame`);
	}
	return parsed as GoldenShape;
}

/**
 * Always read from disk. There is deliberately NO in-process cache: the golden
 * file is a few hundred KB at most, `bun test` reads it a few hundred times,
 * and a stale cache would mean a pin written by `UPDATE_PINS=1` could be
 * compared against a pre-update value later in the same run. Correctness first.
 */
function loadGolden(file: string): GoldenShape {
	if (!existsSync(file)) return {};
	return parseGolden(readFileSync(file, "utf8"), file);
}

function storedToString(stored: StoredPin, pinKey: string, file: string): string {
	let value: string;
	if (typeof stored === "string") value = stored;
	else if (Array.isArray(stored) && stored.every((l) => typeof l === "string")) value = stored.join("\n");
	else
		throw new Error(
			`[frame-pins] golden entry "${pinKey}" in ${rel(file)} must be a string or an array of ` +
				`strings (one per line); got ${JSON.stringify(stored)}`,
		);
	// A blank golden entry would make the assertion vacuous: `expect(x).toBe("")`
	// passes for any whitespace-only renderer output. Validate on READ, so a
	// hand-edited or merge-mangled golden file cannot disarm the pin either.
	// `assertPinnable` is the same guard that protects writes, so the two sides
	// can never disagree about what a legal pin is.
	assertPinnable(value, pinKey, "golden entry");
	return value;
}

function writeGolden(file: string, shape: GoldenShape): void {
	mkdirSync(dirname(file), { recursive: true });
	// Sorted keys + one array element per line = a reviewable `git diff`.
	const ordered: GoldenShape = {};
	for (const key of Object.keys(shape).sort()) {
		const value = shape[key]!;
		ordered[key] = typeof value === "string" ? value.split("\n") : value;
	}
	const body = `${JSON.stringify(ordered, null, 2)}\n`;
	const tmp = `${file}.tmp-${process.pid}`;
	writeFileSync(tmp, body, "utf8");
	renameSync(tmp, file);
}

// ---------------------------------------------------------------------------
// Public read API
// ---------------------------------------------------------------------------

/** Every pin key in a golden file, sorted. */
export function pinKeys(opts?: PinOptions): string[] {
	return Object.keys(loadGolden(resolveGolden(opts))).sort();
}

/** The expected frame for `pinKey`, or undefined when the key is not pinned. */
export function readPin(pinKey: string, opts?: PinOptions): string | undefined {
	assertPinKey(pinKey);
	const file = resolveGolden(opts);
	const stored = loadGolden(file)[pinKey];
	if (stored === undefined) return undefined;
	return storedToString(stored, pinKey, file);
}

// ---------------------------------------------------------------------------
// Readable diff
// ---------------------------------------------------------------------------

/** Make trailing spaces visible in the DIFF DISPLAY only. */
function show(line: string): string {
	return line.replace(/[ ]+$/, (m) => "\u00b7".repeat(m.length));
}

function firstDiffColumn(a: string, b: string): number {
	const la = [...a];
	const lb = [...b];
	const n = Math.min(la.length, lb.length);
	for (let i = 0; i < n; i++) if (la[i] !== lb[i]) return i;
	return n;
}

/**
 * A compact, human-readable side-by-side of the first differing region.
 * Header lines give the line/column counts — which is usually the whole story
 * for a geometry change ("expected 62 cols, actual 64 cols").
 */
export function frameDiff(expected: string, actual: string, pinKey: string, goldenFile?: string): string {
	const e = expected.split("\n");
	const a = actual.split("\n");
	const out: string[] = [];

	out.push(`  pin:     ${pinKey}`);
	if (goldenFile) out.push(`  golden:  ${rel(goldenFile)}`);
	out.push(`  expected: ${e.length} line(s), widest ${Math.max(0, ...e.map(cols))} cols`);
	out.push(`  actual:   ${a.length} line(s), widest ${Math.max(0, ...a.map(cols))} cols`);

	let first = 0;
	while (first < e.length && first < a.length && e[first] === a[first]) first++;

	const start = Math.max(0, first - 2);
	const end = Math.min(Math.max(e.length, a.length), first + 3);
	const gutter = String(Math.max(e.length, a.length)).length;

	out.push(`  first differing line: ${first + 1}`);
	out.push(`  (\u00b7 = trailing space)`);

	for (let i = start; i < end; i++) {
		const el = e[i];
		const al = a[i];
		const label = String(i + 1).padStart(gutter, " ");
		if (el === al) {
			out.push(`   ${label} \u2502 ${show(el ?? "")}`);
			continue;
		}
		out.push(`  -${label} \u2502 ${el === undefined ? "<no such line>" : show(el)}`);
		out.push(`  +${label} \u2502 ${al === undefined ? "<no such line>" : show(al)}`);
		if (el !== undefined && al !== undefined) {
			const col = firstDiffColumn(el, al);
			out.push(
				`   ${" ".repeat(gutter)} \u2502 ${" ".repeat(col)}^ col ${col + 1}: ` +
					`expected ${JSON.stringify([...el][col] ?? "<end of line>")} ` +
					`got ${JSON.stringify([...al][col] ?? "<end of line>")}` +
					` (width ${cols(el)} -> ${cols(al)})`,
			);
			if (el.trimEnd() === al.trimEnd()) {
				out.push(`   ${" ".repeat(gutter)} \u2502 NOTE: these lines differ ONLY in trailing whitespace`);
			}
		}
	}
	if (e.length !== a.length) {
		out.push(`  line count differs: expected ${e.length}, actual ${a.length}`);
	}
	return out.join("\n");
}

// ---------------------------------------------------------------------------
// Update log (so `UPDATE_PINS=1` prints exactly what it changed)
// ---------------------------------------------------------------------------

const updatedKeys: string[] = [];
const addedKeys: string[] = [];

/** Keys written by `UPDATE_PINS=1` in this process, in the order they changed. */
export function pinUpdateSummary(): { added: string[]; updated: string[] } {
	return { added: [...addedKeys], updated: [...updatedKeys] };
}

function banner(line: string): void {
	// eslint-disable-next-line no-console
	console.log(line);
}

// ---------------------------------------------------------------------------
// The assertion
// ---------------------------------------------------------------------------

/**
 * Assert that `actual` is EXACTLY the pinned frame for `pinKey`.
 *
 * - default      : fails (real assertion failure) on drift or on a missing key
 * - UPDATE_PINS=1: stores `actual` in the golden file, prints what changed, passes
 * - PINS_CHECK=1 : never writes; reports drift loudly and fails
 */
export function expectFrame(actual: string, pinKey: string, opts?: PinOptions): void {
	assertPinKey(pinKey);
	assertPinnable(actual, pinKey, "actual frame");

	const file = resolveGolden(opts);
	const stored = loadGolden(file)[pinKey];
	const expected = stored === undefined ? undefined : storedToString(stored, pinKey, file);

	// ---- UPDATE MODE ------------------------------------------------------
	if (isUpdateMode()) {
		if (expected === actual) return; // already correct: no write, no noise
		const fresh = loadGolden(file);
		fresh[pinKey] = actual.split("\n");
		writeGolden(file, fresh);

		const kind = expected === undefined ? "ADDED" : "UPDATED";
		if (expected === undefined) addedKeys.push(pinKey);
		else updatedKeys.push(pinKey);

		banner(`[frame-pins] PIN ${kind}: ${pinKey}`);
		if (expected !== undefined) {
			banner(frameDiff(expected, actual, pinKey, file));
		} else {
			banner(`  golden:  ${rel(file)}`);
			banner(`  value:   ${actual.split("\n").length} line(s), widest ${Math.max(0, ...actual.split("\n").map(cols))} cols`);
		}
		banner(`  >>> REVIEW THIS before committing: git diff -- ${rel(file)}`);

		// Round-trip self-check: the value we just wrote must read back byte-identical.
		const readBack = readPin(pinKey, opts);
		if (readBack !== actual) {
			throw new Error(
				`[frame-pins] ROUND-TRIP FAILURE for "${pinKey}": the value written to ${rel(file)} ` +
					`does not read back identically (got ${readBack === undefined ? "undefined" : `${readBack.length} chars`}, ` +
					`expected ${actual.length} chars).`,
			);
		}
		return;
	}

	// ---- MISSING KEY ------------------------------------------------------
	if (expected === undefined) {
		const why = isCheckMode()
			? `FRAME PIN DRIFT (missing): "${pinKey}" is not pinned in ${rel(file)}`
			: `FRAME PIN MISSING: "${pinKey}" has no entry in ${rel(file)}`;
		const how = isCheckMode()
			? `CI cannot fix this: run the suite locally with UPDATE_PINS=1, review the diff, commit the golden.`
			: `Create it with:  UPDATE_PINS=1 <your bun test command>  — then REVIEW the golden diff.`;
		const msg = `\n${why}\n  actual: ${actual.split("\n").length} line(s), widest ${Math.max(0, ...actual.split("\n").map(cols))} cols\n  ${how}\n`;
		// eslint-disable-next-line no-console
		console.error(msg);
		throw new Error(msg);
	}

	// ---- MATCH ------------------------------------------------------------
	if (expected === actual) return;

	// ---- DRIFT ------------------------------------------------------------
	const head = isCheckMode() ? `FRAME PIN DRIFT` : `FRAME PIN MISMATCH`;
	const report =
		`\n${head}\n${frameDiff(expected, actual, pinKey, file)}\n` +
		`  If the new frame is CORRECT:  UPDATE_PINS=1 <your bun test command>\n` +
		`  then READ the diff and commit test/fixtures/ on its own.\n`;
	// eslint-disable-next-line no-console
	console.error(report);

	// The real assertion. Exact string equality — never weakened.
	expect(actual).toBe(expected);
}

/** Convenience for the common `string[]`-of-lines shape (e.g. texts(rows)). */
export function expectFrameLines(lines: readonly string[], pinKey: string, opts?: PinOptions): void {
	expectFrame(lines.join("\n"), pinKey, opts);
}

/** Convenience: strip ANSI then pin. Colour is not part of a pin. */
export function expectPlainFrame(colouredFrame: string, pinKey: string, opts?: PinOptions): void {
	expectFrame(stripAnsi(colouredFrame), pinKey, opts);
}

// ---------------------------------------------------------------------------
// Per-file update summary
// ---------------------------------------------------------------------------

// Registered at import time; bun:test attaches it to the importing test file.
// Wrapped in try/catch so the helper can also be imported outside a test run.
try {
	afterAll(() => {
		if (!isUpdateMode()) return;
		const { added, updated } = pinUpdateSummary();
		if (added.length === 0 && updated.length === 0) return;
		banner(`[frame-pins] UPDATE_PINS summary — ${added.length} added, ${updated.length} updated`);
		for (const k of added) banner(`[frame-pins]   + ${k}`);
		for (const k of updated) banner(`[frame-pins]   ~ ${k}`);
		banner(`[frame-pins] now READ the diff: git diff -- test/fixtures/`);
	});
} catch {
	// Not running under bun:test — nothing to register.
}
