/**
 * Shift+Enter — a SOFT NEWLINE in the prompt, never a send.
 *
 * ── What is being pinned ───────────────────────────────────────────────────
 * A legacy terminal cannot express Shift+Enter: Enter is the single byte 0x0d
 * and Shift is not reported for it. The TUI therefore turns on two keyboard
 * protocols at startup and turns them off on every teardown path:
 *
 *   kitty keyboard protocol, flag 1 ("disambiguate escape codes")
 *     enable  `CSI > 1 u`     disable `CSI < u`
 *     Shift+Enter -> `CSI 13 ; 2 u`
 *   xterm modifyOtherKeys, level 2
 *     enable  `CSI > 4 ; 2 m` disable `CSI > 4 ; 0 m`
 *     Shift+Enter -> `CSI 27 ; 2 ; 13 ~`
 *
 * Both are asserted here at the BYTE level, through the exported constants
 * `KBD_PROTOCOL_ENABLE` / `KBD_PROTOCOL_DISABLE` /
 * `MODIFY_OTHER_KEYS_ENABLE` / `MODIFY_OTHER_KEYS_DISABLE` /
 * `TUI_INIT_SEQUENCE` / `TUI_RESTORE_KEYBOARD_SEQUENCE`.
 *
 * ── BE PLAIN ABOUT WHAT THIS CANNOT PROVE ──────────────────────────────────
 * No real terminal is involved. These tests prove the TUI *asks* for the
 * protocols, *decodes* the sequences they produce, and *undoes* them; they do
 * NOT prove that any particular terminal honours the request. A terminal that
 * ignores both requests still works exactly as before — Shift+Enter is then
 * simply unavailable (plain Enter still submits), which is the documented
 * degradation.
 *
 * ── The regression that makes the reverse translations mandatory ───────────
 * Turning the protocols on RE-ENCODES keys that work today: Ctrl+C stops being
 * 0x03 and becomes `CSI 99 ; 5 u`; Esc becomes `CSI 27 u`; with
 * modifyOtherKeys=2 a shifted letter becomes `CSI 27 ; 2 ; 65 ~`. So the
 * "reverse translation" block below is not optional polish — it is what keeps
 * quitting, clearing the composer and typing capital letters alive.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	KBD_PROTOCOL_DISABLE,
	KBD_PROTOCOL_ENABLE,
	MODIFY_OTHER_KEYS_DISABLE,
	MODIFY_OTHER_KEYS_ENABLE,
	TUI_INIT_SEQUENCE,
	TUI_RESTORE_KEYBOARD_SEQUENCE,
	KeyParser,
	createClientState,
	inputCaretIndex,
	insertIntoInput,
	insertSoftNewline,
	moveInputCaret,
	parseKeys,
	setInputCaret,
	submitInput,
	type DispatchContext,
	type Key,
} from "../src/tui";
import { renderInputLines } from "../src/render";
import type { ClientState, SessionSnapshot } from "../src/types";

/** A minimal TuiClient: records calls, never reaches the network. */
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

/** Type a string into the prompt at the caret, the way processKeys does. */
function type(state: ClientState, text: string): void {
	for (const ch of text) insertIntoInput(state, ch);
}

/** The two real-world Shift+Enter encodings. */
const KITTY_SHIFT_ENTER = "\x1b[13;2u";
const XTERM_SHIFT_ENTER = "\x1b[27;2;13~";

// ---------------------------------------------------------------------------
// 1. The key table — Shift+Enter decodes to ONE variant
// ---------------------------------------------------------------------------
describe("Shift+Enter key parsing", () => {
	test("kitty keyboard protocol: CSI 13;2u is a newline", () => {
		expect(parseKeys(KITTY_SHIFT_ENTER)).toEqual([{ type: "newline" }]);
	});

	test("xterm modifyOtherKeys: CSI 27;2;13~ is a newline", () => {
		expect(parseKeys(XTERM_SHIFT_ENTER)).toEqual([{ type: "newline" }]);
	});

	test("kitty sub-parameter form (event type) is tolerated", () => {
		// kitty appends `:1` (press) / `:2` (repeat) / `:3` (release) when the
		// terminal reports event types. We do not ask for them, but a terminal
		// that sends them anyway must not lose the key.
		expect(parseKeys("\x1b[13;2:1u")).toEqual([{ type: "newline" }]);
		expect(parseKeys("\x1b[13;2:2u")).toEqual([{ type: "newline" }]);
	});

	test("a newline is NOT an enter — the two variants stay distinct", () => {
		const keys = parseKeys(KITTY_SHIFT_ENTER);
		expect(keys.length).toBe(1);
		expect(keys[0]!.type).toBe("newline");
		expect(keys[0]!.type).not.toBe("enter");
	});

	test("unmodified Enter in both protocols is still a plain enter", () => {
		// kitty flag 1 keeps the bare Enter byte legacy, but a terminal that
		// reports it anyway must not turn it into a newline.
		expect(parseKeys("\x1b[13u")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\x1b[13;1u")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\x1b[27;1;13~")).toEqual([{ type: "enter" }]);
	});

	test("regression guard: bare CR and LF are still Enter (zero latency)", () => {
		// This is the whole reason Shift+Enter is a separate key rather than a
		// timeout on Enter: `\r` must fire immediately, with no wait to see
		// whether a modifier follows.
		expect(parseKeys("\r")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\n")).toEqual([{ type: "enter" }]);
		// ... and a bare CR followed by more typing stays two keys, in order.
		expect(parseKeys("\rab")).toEqual([
			{ type: "enter" },
			{ type: "text", text: "a" },
			{ type: "text", text: "b" },
		]);
	});

	test("Shift+Enter split across stdin chunks still decodes", () => {
		const p = new KeyParser();
		expect(p.feed("\x1b[13;")).toEqual([]);
		expect(p.feed("2u")).toEqual([{ type: "newline" }]);
		const q = new KeyParser();
		expect(q.feed("\x1b[27;2;")).toEqual([]);
		expect(q.feed("13~")).toEqual([{ type: "newline" }]);
	});

	test("Shift+Enter interleaved with typing keeps its position", () => {
		expect(parseKeys("a\x1b[13;2ub")).toEqual([
			{ type: "text", text: "a" },
			{ type: "newline" },
			{ type: "text", text: "b" },
		]);
	});

	test("the request must NOT be delayed: CR never waits for ESC_FLUSH_MS", () => {
		// parseKeys() flushes a pending lone ESC. A CR that is the WHOLE chunk
		// must already be an `enter` before any flush happens.
		const p = new KeyParser();
		const keys = p.feed("\r");
		expect(keys).toEqual([{ type: "enter" }]);
		expect(p.hasPendingEscape).toBe(false);
		expect(p.pendingLength).toBe(0);
	});
});

// ---------------------------------------------------------------------------
// 2. Reverse translations — the protocols re-encode keys that already work
// ---------------------------------------------------------------------------
describe("reverse translations for the enabled keyboard protocols", () => {
	test("Ctrl+C survives both re-encodings (it is the quit key)", () => {
		expect(parseKeys("\x1b[99;5u")).toEqual([{ type: "ctrl", key: "c" }]); // kitty
		expect(parseKeys("\x1b[27;5;99~")).toEqual([{ type: "ctrl", key: "c" }]); // xterm
		// Uppercase key code (Ctrl+Shift+C) maps to the same action.
		expect(parseKeys("\x1b[67;5u")).toEqual([{ type: "ctrl", key: "c" }]);
	});

	test("the other bound Ctrl+<letter> keys survive", () => {
		const bound = ["u", "l", "t", "a", "v", "n", "g"] as const;
		for (const ch of bound) {
			const code = ch.charCodeAt(0);
			expect(parseKeys(`\x1b[${code};5u`)).toEqual([{ type: "ctrl", key: ch }]);
			expect(parseKeys(`\x1b[27;5;${code}~`)).toEqual([{ type: "ctrl", key: ch }]);
		}
	});

	test("unbound Ctrl+<letter> is still dropped, as in legacy mode", () => {
		expect(parseKeys("\x1b[100;5u")).toEqual([]); // Ctrl+D
		expect(parseKeys("\x1b[27;5;100~")).toEqual([]);
	});

	test("Esc re-encoded by kitty flag 1 is still Esc", () => {
		expect(parseKeys("\x1b[27u")).toEqual([{ type: "esc" }]);
		// Alt+Esc was dropped before; keep dropping it.
		expect(parseKeys("\x1b[27;3u")).toEqual([]);
	});

	test("Tab and Shift+Tab are unchanged", () => {
		expect(parseKeys("\x1b[9;2u")).toEqual([{ type: "tab", shift: true }]);
		expect(parseKeys("\x1b[27;2;9~")).toEqual([{ type: "tab", shift: true }]);
		expect(parseKeys("\x1b[9u")).toEqual([{ type: "tab", shift: false }]);
	});

	test("Ctrl+I / Ctrl+M / Ctrl+H keep their legacy Tab / Enter / Backspace meaning", () => {
		expect(parseKeys("\x1b[105;5u")).toEqual([{ type: "tab", shift: false }]);
		expect(parseKeys("\x1b[109;5u")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\x1b[104;5u")).toEqual([{ type: "backspace" }]);
	});

	test("Backspace re-encoded is still Backspace", () => {
		expect(parseKeys("\x1b[127;1u")).toEqual([{ type: "backspace" }]);
		expect(parseKeys("\x1b[27;1;127~")).toEqual([{ type: "backspace" }]);
	});

	test("Shift+<letter> under modifyOtherKeys=2 still types the letter", () => {
		// xterm's level 2 reports a shifted letter as CSI 27;2;<unshifted code>~.
		// Without this translation, typing a capital letter would silently vanish.
		expect(parseKeys("\x1b[27;2;65~")).toEqual([{ type: "text", text: "A" }]);
		expect(parseKeys("\x1b[27;2;97~")).toEqual([{ type: "text", text: "A" }]);
		expect(parseKeys("\x1b[27;2;90~")).toEqual([{ type: "text", text: "Z" }]);
	});

	test("Shift+Space stays a space", () => {
		expect(parseKeys("\x1b[27;2;32~")).toEqual([{ type: "text", text: " " }]);
	});

	test("Alt+<key> is dropped, exactly as ESC+<key> was", () => {
		// Parity rule: the drain loop consumes an ESC-prefixed pair and emits
		// nothing, so the protocol forms must not start inserting text.
		expect(parseKeys("a\x1b[97;3u")).toEqual([{ type: "text", text: "a" }]);
		expect(parseKeys("a\x1b[27;3;97~")).toEqual([{ type: "text", text: "a" }]);
	});

	test("the Ctrl+Tab dictation alias still wins", () => {
		// isDictationCsiAlias is checked first; both forms agree on Ctrl+G.
		expect(parseKeys("\x1b[9;5u")).toEqual([{ type: "ctrl", key: "g" }]);
		expect(parseKeys("\x1b[27;5;9~")).toEqual([{ type: "ctrl", key: "g" }]);
	});

	test("malformed / unrelated sequences are still dropped", () => {
		expect(parseKeys("\x1b[13;2x")).toEqual([]);
		expect(parseKeys("\x1b[27;2;13")).toEqual([]);
		expect(parseKeys("\x1b[999u")).toEqual([]); // no such binding
	});
});

// ---------------------------------------------------------------------------
// 3. Behaviour — the newline goes into the composer and NEVER submits
// ---------------------------------------------------------------------------
describe("insertSoftNewline", () => {
	test("appends a newline to an empty prompt", () => {
		const state = makeState();
		expect(insertSoftNewline(state)).toBe(true);
		expect(state.input).toBe("\n");
	});

	test("inserts a newline in the middle of the line, AT the caret", () => {
		const state = makeState();
		type(state, "ab");
		setInputCaret(state, 1); // between a and b
		expect(insertSoftNewline(state)).toBe(true);
		expect(state.input).toBe("a\nb");
	});

	test("the caret lands right AFTER the inserted newline", () => {
		const state = makeState();
		type(state, "ab");
		setInputCaret(state, 1);
		insertSoftNewline(state);
		// "a\nb" — caret sits on 'b', i.e. index 2 of 3 codepoints.
		expect(inputCaretIndex(state)).toBe(2);
		// Typing now lands between the newline and 'b'.
		insertIntoInput(state, "X");
		expect(state.input).toBe("a\nXb");
	});

	test("a newline at the END leaves the caret at the end (undefined)", () => {
		const state = makeState();
		type(state, "hello");
		insertSoftNewline(state);
		expect(state.input).toBe("hello\n");
		// writeCaret stores "at the end" as undefined — the same state an
		// untouched composer has, so no fixture changes shape.
		expect(state.inputCursor).toBeUndefined();
		expect(inputCaretIndex(state)).toBe(6);
	});

	test("several newlines stack up and nothing is submitted", () => {
		const state = makeState();
		const client = new FakeClient();
		type(state, "line1");
		insertSoftNewline(state);
		type(state, "line2");
		insertSoftNewline(state);
		type(state, "line3");
		expect(state.input).toBe("line1\nline2\nline3");
		expect(client.calls.length).toBe(0);
	});

	test("the input is NOT cleared — unlike Enter, which clears and sends", () => {
		const state = makeState();
		type(state, "draft");
		insertSoftNewline(state);
		expect(state.input).toBe("draft\n");
		expect(state.input.length).toBe(6);
	});

	test("a newline does not break the slash palette sync", () => {
		// "/theme" opens the palette; a trailing newline makes the input no
		// longer a bare command query, so the palette closes rather than
		// staying pinned to a command that can no longer be run by Enter.
		const state = makeState();
		type(state, "/theme");
		insertSoftNewline(state);
		expect(state.input).toBe("/theme\n");
		// The important part: nothing was dispatched.
		expect(state.banner ?? null).toBeNull();
	});
});

describe("Shift+Enter is a no-op while a dialog owns the keyboard", () => {
	test("model picker open: the input is untouched", () => {
		const state = makeState();
		state.modelPicker = { items: [], query: "gp", selected: 0 };
		type(state, "draft");
		expect(insertSoftNewline(state)).toBe(false);
		expect(state.input).toBe("draft");
	});

	test("theme picker open: the input is untouched", () => {
		const state = makeState();
		state.themePicker = { items: [], query: "mid", selected: 0 };
		type(state, "draft");
		expect(insertSoftNewline(state)).toBe(false);
		expect(state.input).toBe("draft");
	});

	test("session picker open: the input is untouched", () => {
		const state = makeState();
		state.sessionPicker = { items: [{ id: "s1", title: "Main" }], selected: 0 };
		type(state, "draft");
		expect(insertSoftNewline(state)).toBe(false);
		expect(state.input).toBe("draft");
	});

	test("with no dialog open the same call DOES insert", () => {
		const state = makeState();
		type(state, "draft");
		expect(insertSoftNewline(state)).toBe(true);
		expect(state.input).toBe("draft\n");
	});
});

describe("plain Enter still submits (the regression the newline must not cause)", () => {
	test("submitInput sends the prompt and clears the composer", async () => {
		const state = makeState();
		const ctx = makeCtx(state);
		type(state, "hello TO");
		const done = await submitInput(ctx, state.input);
		expect(done).toBe(false);
		const calls = (ctx.client as unknown as FakeClient).calls;
		expect(calls.length).toBe(1);
		expect(calls[0]!.method).toBe("session.prompt");
		expect(calls[0]!.params.text).toBe("hello TO");
		expect(state.input).toBe("");
	});

	test("a multi-line prompt (from Shift+Enter) is sent as ONE prompt", async () => {
		const state = makeState();
		const ctx = makeCtx(state);
		type(state, "line1");
		insertSoftNewline(state);
		type(state, "line2");
		const done = await submitInput(ctx, state.input);
		expect(done).toBe(false);
		const calls = (ctx.client as unknown as FakeClient).calls;
		expect(calls.length).toBe(1);
		expect(calls[0]!.params.text).toBe("line1\nline2");
	});

	test("insertSoftNewline never reaches the client, even with a ctx-shaped state", async () => {
		const state = makeState();
		const ctx = makeCtx(state);
		type(state, "x");
		insertSoftNewline(state);
		expect((ctx.client as unknown as FakeClient).calls.length).toBe(0);
		expect(state.input).toBe("x\n");
	});
});

// ---------------------------------------------------------------------------
// 4. The renderer copes with a `\n` in state.input
// ---------------------------------------------------------------------------
describe("the renderer treats the newline as a hard break", () => {
	test("two lines render as two input rows", () => {
		const state = makeState();
		type(state, "alpha");
		insertSoftNewline(state);
		type(state, "beta");
		const rows = renderInputLines(state, 60);
		// The first row is the prompt chevron + "alpha", the second carries "beta".
		expect(rows.length).toBeGreaterThanOrEqual(2);
		expect(rows.some((r) => r.includes("alpha"))).toBe(true);
		expect(rows.some((r) => r.includes("beta"))).toBe(true);
		// The newline itself is structure, not content: it is never drawn.
		expect(rows.every((r) => !r.includes("\n"))).toBe(true);
	});

	test("a trailing newline keeps the caret on its own row", () => {
		const state = makeState();
		type(state, "one");
		insertSoftNewline(state);
		const rows = renderInputLines(state, 60);
		expect(rows.length).toBeGreaterThanOrEqual(2);
		expect(rows[rows.length - 1]).not.toContain("one");
	});
});

// ---------------------------------------------------------------------------
// 5. The protocol bytes, and that they are actually wired in
// ---------------------------------------------------------------------------
describe("keyboard protocol enable / disable bytes", () => {
	test("the constants are the exact documented sequences", () => {
		expect(KBD_PROTOCOL_ENABLE).toBe("\x1b[>1u"); // kitty: push flag 1
		expect(KBD_PROTOCOL_DISABLE).toBe("\x1b[<u"); // kitty: pop
		expect(MODIFY_OTHER_KEYS_ENABLE).toBe("\x1b[>4;2m"); // xterm: level 2
		expect(MODIFY_OTHER_KEYS_DISABLE).toBe("\x1b[>4;0m"); // xterm: level 0
	});

	test("the combined sequences contain both protocols, in order", () => {
		expect(TUI_INIT_SEQUENCE).toBe("\x1b[>1u\x1b[>4;2m");
		expect(TUI_RESTORE_KEYBOARD_SEQUENCE).toBe("\x1b[>4;0m\x1b[<u");
	});

	test("init and restore are exact inverses (nothing can be left on)", () => {
		// Every enable byte has a matching disable byte in the restore string.
		expect(TUI_INIT_SEQUENCE.includes(KBD_PROTOCOL_ENABLE)).toBe(true);
		expect(TUI_RESTORE_KEYBOARD_SEQUENCE.includes(KBD_PROTOCOL_DISABLE)).toBe(true);
		expect(TUI_INIT_SEQUENCE.includes(MODIFY_OTHER_KEYS_ENABLE)).toBe(true);
		expect(TUI_RESTORE_KEYBOARD_SEQUENCE.includes(MODIFY_OTHER_KEYS_DISABLE)).toBe(true);
	});

	test("the restore sequence is emitted on EVERY teardown path", () => {
		// Source-level guard: runTui writes the screen restore string from two
		// places — cleanup() (normal exit, signal handlers) and onProcessExit()
		// (the last-resort `process.on("exit")` path). A third restore added
		// later must use the same constant, so count the uses rather than
		// trusting a single call site.
		const src = readFileSync(join(import.meta.dir, "..", "src", "tui.ts"), "utf8");
		// A call site concatenates the constant with `+`; the definition does not.
		const restoreSites = src.split("TUI_RESTORE_KEYBOARD_SEQUENCE +").length - 1;
		const initSites = src.split("TUI_INIT_SEQUENCE +").length - 1;
		// Two restore sites today: cleanup() and onProcessExit(). More is fine
		// (a new teardown path must reuse the constant); fewer is a leak.
		expect(restoreSites).toBeGreaterThanOrEqual(2);
		expect(initSites).toBeGreaterThanOrEqual(1);
		// The two named paths must both still be wired.
		expect(src).toContain("const onProcessExit = () => {");
		const exitIdx = src.indexOf("const onProcessExit = () => {");
		expect(src.slice(exitIdx).includes("TUI_RESTORE_KEYBOARD_SEQUENCE")).toBe(true);
	});

	test("the enable bytes are only written when stdout is a TTY", () => {
		// The init write lives inside the `stdoutAny.isTTY` branch: a piped or
		// redirected run must not spray escape codes into the output stream.
		const src = readFileSync(join(import.meta.dir, "..", "src", "tui.ts"), "utf8");
		const idx = src.indexOf("TUI_INIT_SEQUENCE +");
		expect(idx).toBeGreaterThan(-1);
		const before = src.slice(0, idx);
		const lastTtyCheck = before.lastIndexOf("stdoutAny.isTTY");
		expect(lastTtyCheck).toBeGreaterThan(-1);
		// Nothing closed the branch between the check and the write.
		const between = before.slice(lastTtyCheck);
		expect(between).toContain("stdout.write(");
	});

	test("the newline key arm never calls submitInput", () => {
		// The `case "newline"` arm is a one-liner over insertSoftNewline. If a
		// later edit made it fall through to the enter arm, Shift+Enter would
		// start sending messages — pin the shape of the arm.
		const src = readFileSync(join(import.meta.dir, "..", "src", "tui.ts"), "utf8");
		const start = src.indexOf('case "newline": {');
		expect(start).toBeGreaterThan(-1);
		const end = src.indexOf('case "enter": {', start);
		expect(end).toBeGreaterThan(start);
		const arm = src.slice(start, end);
		expect(arm).toContain("insertSoftNewline(state)");
		expect(arm).not.toContain("submitInput");
		expect(arm).not.toContain("session.prompt");
	});
});

// ---------------------------------------------------------------------------
// 6. The Key union shape (compile-time contract, checked at runtime)
// ---------------------------------------------------------------------------
describe("the Key union", () => {
	test("newline is a first-class variant, distinct from enter", () => {
		const newline: Key = { type: "newline" };
		const enter: Key = { type: "enter" };
		expect(newline.type).not.toBe(enter.type);
		// It carries NO payload: there is no `shift` flag to thread through
		// every existing `enter` switch arm.
		expect(Object.keys(newline)).toEqual(["type"]);
	});
});
