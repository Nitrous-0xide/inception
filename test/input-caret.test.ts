/**
 * R5 — arrow-key caret in the prompt input.
 *
 * The caret is `ClientState.inputCursor?: number`, a CODEPOINT index into the
 * CLEANED input string (render.ts `cleanInput`). `undefined` means "at the
 * end": every state that never touched the field behaves exactly as before.
 *
 * These tests pin the pure helpers and the key table, plus the reset sites so
 * a stale caret can never survive a rewrite of `state.input`.
 */
import { describe, expect, test } from "bun:test";
import {
	KeyParser,
	backspaceInput,
	clearComposer,
	createClientState,
	deleteInputAtCaret,
	inputCaretIndex,
	insertIntoInput,
	moveInputCaret,
	parseKeys,
	setInputCaret,
	syncCommandPalette,
	submitInput,
	type DispatchContext,
} from "../src/tui";
import type { ClientState, SessionSnapshot } from "../src/types";

/** A minimal TuiClient: these tests never reach the network. */
class FakeClient {
	readonly calls: Array<{ method: string; params: any }> = [];
	async call(method: string, params?: any): Promise<any> {
		this.calls.push({ method, params });
		return {};
	}
}

function makeState(): ClientState {
	const snapshot: SessionSnapshot = {
		session: { id: "s1", title: "Main", cwd: "/tmp", createdAt: 1, updatedAt: 2, rootAgentId: "a-to" },
		agents: [
			{
				id: "a-to",
				name: "TO",
				layer: 0,
				parentId: null,
				status: "idle",
				model: "m",
				provider: "p",
			} as any,
		],
		logs: { "a-to": [] },
		wire: [],
		maxAgents: 20,
		slots: { running: 0, max: 20, queued: 0, totalAgents: 1, sessions: 1 },
	};
	return createClientState(snapshot);
}

function makeCtx(state = makeState()): DispatchContext {
	return { state, client: new FakeClient() as any, sessionId: "s1" };
}

/** Type a string into the prompt the way processKeys does (at the caret). */
function type(state: ClientState, text: string): void {
	for (const ch of text) insertIntoInput(state, ch);
}

/** Left n times / Right n times. */
function left(state: ClientState, n = 1): void {
	for (let i = 0; i < n; i++) moveInputCaret(state, -1);
}
function right(state: ClientState, n = 1): void {
	for (let i = 0; i < n; i++) moveInputCaret(state, 1);
}

// ---------------------------------------------------------------------------
// The key table
// ---------------------------------------------------------------------------

describe("caret keys parse", () => {
	// Narrowed to the payload-free Key variants so `{ type }` is a valid
	// Key literal for toEqual(Key[]).
	type SimpleKey = "left" | "right" | "home" | "end" | "delete";
	const cases: Array<[string, SimpleKey]> = [
		["\x1b[D", "left"],
		["\x1bOD", "left"],
		["\x1b[C", "right"],
		["\x1bOC", "right"],
		["\x1b[H", "home"],
		["\x1bOH", "home"],
		["\x1b[1~", "home"],
		["\x1b[F", "end"],
		["\x1bOF", "end"],
		["\x1b[4~", "end"],
		["\x1b[3~", "delete"],
	];
	for (const [seq, type] of cases) {
		test(`${JSON.stringify(seq)} -> ${type}`, () => {
			expect(parseKeys(seq)).toEqual([{ type }]);
		});
	}

	test("a sequence split across two chunks still resolves", () => {
		const p = new KeyParser();
		expect(p.feed("\x1b[")).toEqual([]);
		expect(p.feed("D")).toEqual([{ type: "left" }]);
	});

	test("modified arrows and Insert stay dropped (pre-existing negatives)", () => {
		expect(parseKeys("\x1b[1;5C")).toEqual([]);
		expect(parseKeys("\x1ba")).toEqual([]);
		expect(parseKeys("\x1b[2~")).toEqual([]);
	});

	test("Up / Down still scroll the transcript, not the caret", () => {
		expect(parseKeys("\x1b[A")).toEqual([{ type: "up" }]);
		expect(parseKeys("\x1b[B")).toEqual([{ type: "down" }]);
	});
});

// ---------------------------------------------------------------------------
// The caret index itself
// ---------------------------------------------------------------------------

describe("inputCaretIndex", () => {
	test("undefined means end of input", () => {
		const s = makeState();
		expect(s.input).toBe("");
		expect(inputCaretIndex(s)).toBe(0);
		s.input = "hello";
		expect(inputCaretIndex(s)).toBe(5);
	});

	test("is clamped into [0, len] and floors a fraction", () => {
		const s = makeState();
		s.input = "abc";
		s.inputCursor = 999;
		expect(inputCaretIndex(s)).toBe(3);
		s.inputCursor = -5;
		expect(inputCaretIndex(s)).toBe(0);
		s.inputCursor = 1.9;
		expect(inputCaretIndex(s)).toBe(1);
		s.inputCursor = Number.NaN;
		expect(inputCaretIndex(s)).toBe(3);
	});

	test("counts CODEPOINTS, not UTF-16 units", () => {
		const s = makeState();
		s.input = "a😀b"; // 3 codepoints, 4 UTF-16 units
		expect(inputCaretIndex(s)).toBe(3);
		setInputCaret(s, 2);
		expect(inputCaretIndex(s)).toBe(2);
		insertIntoInput(s, "X");
		expect(s.input).toBe("a😀Xb");
	});

	test("is measured over the CLEANED string (tabs expand to two spaces)", () => {
		const s = makeState();
		s.input = "a\tb"; // cleaned: "a  b" -> 4 codepoints
		expect(inputCaretIndex(s)).toBe(4);
		setInputCaret(s, 1);
		insertIntoInput(s, "X");
		// the tab is normalised on the way through, so the result is clean text
		expect(s.input).toBe("aX  b");
		expect(inputCaretIndex(s)).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// Typing at the caret
// ---------------------------------------------------------------------------

describe("insertIntoInput", () => {
	test("appends and leaves the caret at the end (undefined)", () => {
		const s = makeState();
		type(s, "abc");
		expect(s.input).toBe("abc");
		expect(inputCaretIndex(s)).toBe(3);
		// at the end the field stays sparse
		expect(s.inputCursor).toBeUndefined();
	});

	test("a mid-string caret splits the line: abc, Left Left, X -> aXbc", () => {
		const s = makeState();
		type(s, "abc");
		left(s, 2);
		expect(inputCaretIndex(s)).toBe(1);
		expect(s.inputCursor).toBe(1);
		expect(insertIntoInput(s, "X")).toBe(true);
		expect(s.input).toBe("aXbc");
		// the caret sits AFTER the just-typed X
		expect(inputCaretIndex(s)).toBe(2);
		expect(s.inputCursor).toBe(2);
	});

	test("returns false for empty text and never touches state", () => {
		const s = makeState();
		type(s, "ab");
		expect(insertIntoInput(s, "")).toBe(false);
		expect(s.input).toBe("ab");
		expect(inputCaretIndex(s)).toBe(2);
	});

	test("inserts at Home (0) and at End (len)", () => {
		const s = makeState();
		type(s, "bc");
		setInputCaret(s, 0);
		insertIntoInput(s, "a");
		expect(s.input).toBe("abc");
		expect(inputCaretIndex(s)).toBe(1);
		setInputCaret(s, Number.MAX_SAFE_INTEGER);
		insertIntoInput(s, "d");
		expect(s.input).toBe("abcd");
		expect(s.inputCursor).toBeUndefined();
	});

	test("typing onto an empty input puts the caret after it", () => {
		const s = makeState();
		expect(insertIntoInput(s, "hi")).toBe(true);
		expect(s.input).toBe("hi");
		expect(inputCaretIndex(s)).toBe(2);
	});

	test("resyncs the slash palette at the caret", () => {
		const s = makeState();
		insertIntoInput(s, "/");
		expect(s.palette?.items.length ?? 0).toBeGreaterThan(0);
		// a caret edit keeps the palette in step with the (split) input
		setInputCaret(s, 0);
		insertIntoInput(s, "x");
		expect(s.input).toBe("x/");
		expect(s.palette).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Moving the caret
// ---------------------------------------------------------------------------

describe("moveInputCaret / setInputCaret", () => {
	test("Left at 0 and Right at len are no-ops that report false", () => {
		const s = makeState();
		type(s, "ab");
		expect(moveInputCaret(s, 1)).toBe(false); // already at end
		expect(inputCaretIndex(s)).toBe(2);
		setInputCaret(s, 0);
		expect(moveInputCaret(s, -1)).toBe(false);
		expect(inputCaretIndex(s)).toBe(0);
	});

	test("moves one codepoint at a time and lands back at undefined at the end", () => {
		const s = makeState();
		type(s, "abc");
		expect(moveInputCaret(s, -1)).toBe(true);
		expect(s.inputCursor).toBe(2);
		expect(moveInputCaret(s, -1)).toBe(true);
		expect(s.inputCursor).toBe(1);
		expect(moveInputCaret(s, 1)).toBe(true);
		expect(s.inputCursor).toBe(2);
		expect(moveInputCaret(s, 1)).toBe(true);
		expect(s.inputCursor).toBeUndefined();
		expect(inputCaretIndex(s)).toBe(3);
	});

	test("Home / End via setInputCaret", () => {
		const s = makeState();
		type(s, "hello");
		setInputCaret(s, 0);
		expect(s.inputCursor).toBe(0);
		setInputCaret(s, Number.MAX_SAFE_INTEGER);
		expect(s.inputCursor).toBeUndefined();
		expect(inputCaretIndex(s)).toBe(5);
	});

	test("moving the caret on an empty input never invents an index", () => {
		const s = makeState();
		expect(moveInputCaret(s, -1)).toBe(false);
		expect(moveInputCaret(s, 1)).toBe(false);
		expect(s.inputCursor).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// Backspace / Delete
// ---------------------------------------------------------------------------

describe("backspaceInput / deleteInputAtCaret", () => {
	test("Backspace removes the codepoint BEFORE the caret and steps back", () => {
		const s = makeState();
		type(s, "abcd");
		setInputCaret(s, 2); // a b | c d
		expect(backspaceInput(s)).toBe(true);
		expect(s.input).toBe("acd");
		expect(inputCaretIndex(s)).toBe(1);
		expect(s.inputCursor).toBe(1);
	});

	test("Backspace at caret 0 is a no-op", () => {
		const s = makeState();
		type(s, "ab");
		setInputCaret(s, 0);
		expect(backspaceInput(s)).toBe(false);
		expect(s.input).toBe("ab");
		expect(inputCaretIndex(s)).toBe(0);
	});

	test("Backspace on empty input is a no-op", () => {
		const s = makeState();
		expect(backspaceInput(s)).toBe(false);
		expect(s.input).toBe("");
	});

	test("Delete removes the codepoint AT the caret, caret unchanged", () => {
		const s = makeState();
		type(s, "abcd");
		setInputCaret(s, 1); // a | b c d
		expect(deleteInputAtCaret(s)).toBe(true);
		expect(s.input).toBe("acd");
		expect(inputCaretIndex(s)).toBe(1);
		expect(s.inputCursor).toBe(1);
	});

	test("Delete at the end is a no-op", () => {
		const s = makeState();
		type(s, "ab");
		expect(deleteInputAtCaret(s)).toBe(false);
		expect(s.input).toBe("ab");
		expect(inputCaretIndex(s)).toBe(2);
	});

	test("Delete on an emoji removes the whole codepoint", () => {
		const s = makeState();
		s.input = "a😀b";
		setInputCaret(s, 1);
		expect(deleteInputAtCaret(s)).toBe(true);
		expect(s.input).toBe("ab");
		expect(inputCaretIndex(s)).toBe(1);
	});

	test("Backspace at the end keeps the old tail behaviour", () => {
		const s = makeState();
		type(s, "abc");
		expect(backspaceInput(s)).toBe(true);
		expect(s.input).toBe("ab");
		expect(s.inputCursor).toBeUndefined();
		expect(backspaceInput(s)).toBe(true);
		expect(backspaceInput(s)).toBe(true);
		expect(s.input).toBe("");
		expect(backspaceInput(s)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Reset sites — a stale caret must never outlive a cleared prompt
// ---------------------------------------------------------------------------

describe("the caret resets when the prompt is cleared", () => {
	test("Ctrl+U (clearComposer)", () => {
		const s = makeState();
		type(s, "hello");
		setInputCaret(s, 2);
		expect(s.inputCursor).toBe(2);
		expect(clearComposer(s)).toBe(true);
		expect(s.input).toBe("");
		expect(s.inputCursor).toBeUndefined();
		// follow-up typing appends at the (single) end
		insertIntoInput(s, "x");
		expect(s.input).toBe("x");
	});

	test("Esc clears the input through clearComposer too", () => {
		const s = makeState();
		type(s, "abc");
		setInputCaret(s, 1);
		clearComposer(s);
		expect(s.inputCursor).toBeUndefined();
		expect(inputCaretIndex(s)).toBe(0);
	});

	test("Enter (submitInput) resets the caret", async () => {
		const s = makeState();
		const ctx = makeCtx(s);
		s.input = "please run the tests";
		setInputCaret(s, 7);
		expect(s.inputCursor).toBe(7);
		await submitInput(ctx, s.input);
		expect(s.input).toBe("");
		expect(s.inputCursor).toBeUndefined();
		expect(inputCaretIndex(s)).toBe(0);
		// a fresh line starts at the end, i.e. empty then appended
		insertIntoInput(s, "next");
		expect(s.input).toBe("next");
	});

	test("an empty-submit still resets the caret", async () => {
		const s = makeState();
		const ctx = makeCtx(s);
		s.input = "   ";
		setInputCaret(s, 1);
		await submitInput(ctx, "   ");
		expect(s.inputCursor).toBeUndefined();
	});

	test("syncCommandPalette does not disturb the caret", () => {
		const s = makeState();
		type(s, "/comp");
		setInputCaret(s, 2);
		syncCommandPalette(s);
		expect(s.inputCursor).toBe(2);
		expect(inputCaretIndex(s)).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// End-to-end-ish: a sequence of edits, the way the key loop applies them
// ---------------------------------------------------------------------------

describe("an editing session", () => {
	test("type, move, insert, delete, backspace, submit", async () => {
		const s = makeState();
		const ctx = makeCtx(s);
		type(s, "please run tets");
		expect(s.input).toBe("please run tets");
		// fix the typo: go to the end, step back over "ts", insert "s"
		setInputCaret(s, Number.MAX_SAFE_INTEGER);
		left(s, 2);
		expect(inputCaretIndex(s)).toBe(13);
		insertIntoInput(s, "s");
		expect(s.input).toBe("please run tests");
		// Delete the "p" at the front
		setInputCaret(s, 0);
		expect(deleteInputAtCaret(s)).toBe(true);
		expect(s.input).toBe("lease run tests");
		// Home then type the p back
		setInputCaret(s, 0);
		insertIntoInput(s, "p");
		expect(s.input).toBe("please run tests");
		await submitInput(ctx, s.input);
		expect(s.input).toBe("");
		expect(s.inputCursor).toBeUndefined();
	});
});
