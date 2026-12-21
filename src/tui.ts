/**
 * Interactive terminal UI for INCEPTION.
 *
 * Owns:
 *  - raw-mode terminal loop (alternate screen, hidden cursor, bracketed paste)
 *  - keyboard input decoding (including escape sequences split across chunks)
 *  - pure-ish client state helpers (createClientState / applyEvent)
 *  - local slash-command dispatch
 *
 * Rendering is delegated to renderFrame() in ./render; RPC transport to
 * RpcClient in ./protocol.
 */

import { StringDecoder } from "node:string_decoder";
import { statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import {
	buildPalette,
	completePaletteSelection,
	isExactSelectedCommand,
	movePaletteSelection,
	SLASH_COMMANDS,
} from "./commands";
import { configGraphicsMode, loadConfig, readGraphicsConfig, saveConfig } from "./config";
import { ANSI, oneLine, padAnsi, stripAnsi } from "./format";
import {
	DEFAULT_CELL,
	GRAPHICS_ENV,
	detectGraphics,
	graphicsEnabled,
	type GraphicsMode,
	type GraphicsProtocol,
} from "./graphics";
import {
	cancelDictation,
	dictateIntoInput,
	isDictationCsiAlias,
	type DictationStateLike,
} from "./dictation";
import { acquireKeepAwake, releaseKeepAwake } from "./keepawake";
import {
	appendModelPickerQuery,
	backspaceModelPickerQuery,
	buildModelCatalog,
	markActiveModel,
	moveModelPicker,
	openModelPickerState,
	selectedModelItem,
	setModelPickerQuery,
} from "./modelpick";
import {
	PASTED_IMAGE_TOKEN,
	expandPastedTexts,
	formatPastedTextToken,
	pastedTextLineCount,
	removeNthPastedImageToken,
	sanitizePastedBlock,
	shouldCompressPastedText,
	stripPastedImageTokens,
} from "./paste";
import { cleanInput, renderFrame } from "./render";
import type { RpcClient } from "./protocol";
import { THEMES, isValidThemeId, resolveThemeId, themeIds } from "./theme";
import { renderTreeRows } from "./tree";
import { compareSemver, parseSemver } from "./update";
import { VERSION } from "./version";
import type {
	ActiveModelInfo,
	AgentSnapshot,
	ClientState,
	LinkState,
	LogEntry,
	ModelPickerItem,
	SessionPickerState,
	SessionSnapshot,
	ThemePickerItem,
	ThemePickerState,
	SessionTab,
	SlotsInfo,
	WireMessage,
} from "./types";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Transient banner shown while the clipboard probe (powershell.exe) runs. */
export const READING_CLIPBOARD_BANNER = "reading the clipboard…";

export const LINK_TTL_MS = 12_000;
export const BANNER_TTL_MS = 12_000;
/**
 * Period of the redraw tick: the TEXT frame is refreshed at most this often
 * (~10 fps) while anything animates.
 */
export const TICK_MS = 100;
/**
 * Minimum interval between two graphics-overlay ENCODES (sixel / kitty /
 * iTerm2). Building the image is the single most expensive thing a frame does
 * (up to ~270 ms on a big session), and the picture is a slow animation, so it
 * is rebuilt at most this often — ~4 fps — while the TEXT frame keeps its
 * TICK_MS cadence. Between encodings the last payload is re-emitted unchanged
 * beside the body, because writing text over the image erases its pixels.
 */
export const OVERLAY_MIN_REFRESH_MS = 250;
const ESC_FLUSH_MS = 35;
/**
 * Double-Esc interrupt window: two Esc presses at most this many milliseconds
 * apart interrupt TO's current run (see escInterruptStep / interruptToRun).
 */
export const ESC_INTERRUPT_WINDOW_MS = 600;
const MAX_WIRE = 500;
const MAX_LOGS_PER_AGENT = 1000;
const MAX_SCROLL = 50_000;
/** Transcript lines scrolled per Up/Down press (PgUp/PgDn scroll a page). */
const WHEEL_STEP_LINES = 3;

export const HELP_TEXT =
	"Type / for commands (↑/↓ select · Tab complete · Enter run) · /image /maxagents /model /models /providers /cleanup /cancel /theme /sessions /select /help /quit /paste /compact /new /version /recall /dictate · " +
	"Tab: focus pane · ↑/↓: select agent on map or scroll chat · Shift-Tab: previous agent · Ctrl+B: show/hide map · Ctrl+A: full-screen map · Ctrl+T: collapse thinking/tool calls · Ctrl+E: inspect tool group (↑/↓ choose, Ctrl+E toggle, Esc done) · Ctrl+U: clear input + images · Ctrl+V: paste image · Ctrl+C: detach · Esc Esc: interrupt · Ctrl+N: next session tab · Left / Right / Home / End: move caret · Del: delete at caret · Ctrl+G: dictate";

// ---------------------------------------------------------------------------
// TUI options / minimal client contracts
// ---------------------------------------------------------------------------

export interface TuiOptions {
	sessionId: string;
	client: RpcClient;
	initial: SessionSnapshot;
}

export interface CommandClient {
	call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T>;
	readonly connected?: boolean;
}

export interface DispatchContext {
	state: ClientState;
	client: CommandClient;
	sessionId: string;
	requestExit?: () => void;
	/** Ask the interactive loop to repaint after an asynchronous local action. */
	requestRedraw?: () => void;
	now?: () => number;
}

// ---------------------------------------------------------------------------
// Key parsing
// ---------------------------------------------------------------------------

/**
 * Shift+Enter: the SOFT NEWLINE key. It inserts a `\n` at the caret and never
 * submits. It is a separate variant (not `{type:"enter",shift:true}`) so every
 * existing `enter` switch arm keeps its meaning untouched.
 */
export type Key =
	| { type: "text"; text: string }
	| { type: "paste"; text: string }
	| { type: "enter" }
	| { type: "newline" }
	| { type: "backspace" }
	| { type: "tab"; shift: boolean }
	| { type: "up" }
	| { type: "down" }
	| { type: "pgup" }
	| { type: "pgdn" }
	| { type: "left" }
	| { type: "right" }
	| { type: "home" }
	| { type: "end" }
	| { type: "delete" }
	| { type: "esc" }
	| { type: "ctrl"; key: BoundCtrlLetter };

// ---------------------------------------------------------------------------
// Shift+Enter — the keyboard-protocol negotiation
// ---------------------------------------------------------------------------
//
// WHY THIS IS NEEDED AT ALL: a legacy terminal cannot express Shift+Enter. The
// Enter key is the single byte 0x0d, and Shift is not reported for it, so the
// application sees a plain Enter and submits. The two protocols below are the
// only ways a terminal can say "this was SHIFT+Enter":
//
//   1. kitty keyboard protocol, flag 1 = "disambiguate escape codes".
//        enable:  CSI > 1 u        (push flags 1 onto the terminal's stack)
//        disable: CSI < u          (pop one entry; flags reset when empty)
//      With flag 1 on, Shift+Enter is `CSI 13 ; 2 u` — 13 is Enter's key code,
//      2 is the modifier parameter (1 + shift). kitty deliberately keeps
//      Enter/Tab/Backspace legacy ONLY when unmodified; the modified forms are
//      reported as CSI u (kitty key_encoding.c: `case GLFW_FKEY_ENTER: S(13,'u')`),
//      which is exactly what we need. It also makes Ctrl+<key> and Esc arrive
//      as CSI u — see the reverse translations in mapCsi below.
//
//   2. xterm modifyOtherKeys, level 2.
//        enable:  CSI > 4 ; 2 m
//        disable: CSI > 4 ; 0 m
//      With level 2, Shift+Enter is `CSI 27 ; 2 ; 13 ~` (27 = "other key"
//      prefix, 2 = shift, 13 = CR). Note that level 2 is the PROGRAM-FRIENDLY
//      mode: it also re-encodes Shift+<printable> as `CSI 27 ; 2 ; <code> ~`
//      (xterm input.c ModifyOtherKeys, case 2) — so the reverse translations
//      below are REQUIRED for typing to keep working, not an optional nicety.
//
// Both are emitted defensively: a terminal that does not understand a sequence
// ignores it, and the parser below still accepts the legacy bytes, so this can
// only add capability. Both are undone on EVERY restore path (cleanup and the
// SIGINT/SIGTERM/SIGBREAK last-resort handler).

/** kitty keyboard protocol: push flag 1 (disambiguate escape codes). */
export const KBD_PROTOCOL_ENABLE = "\x1b[>1u";
/** kitty keyboard protocol: pop one stack entry, restoring the host's flags. */
export const KBD_PROTOCOL_DISABLE = "\x1b[<u";
/** xterm modifyOtherKeys: level 2 (program-friendly modified keys). */
export const MODIFY_OTHER_KEYS_ENABLE = "\x1b[>4;2m";
/** xterm modifyOtherKeys: back to level 0 (feature off). */
export const MODIFY_OTHER_KEYS_DISABLE = "\x1b[>4;0m";

/**
 * Everything written once, at the same moment, when the TUI takes over the
 * screen. Exported so the test suite can assert the exact bytes without
 * duplicating them (and so a teardown path cannot silently forget one half).
 */
export const TUI_INIT_SEQUENCE =
	KBD_PROTOCOL_ENABLE + MODIFY_OTHER_KEYS_ENABLE;

/** The matching undo bytes. Must be written on every restore path. */
export const TUI_RESTORE_KEYBOARD_SEQUENCE =
	MODIFY_OTHER_KEYS_DISABLE + KBD_PROTOCOL_DISABLE;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** The Ctrl+<letter> keys the TUI actually binds (see the `ctrl` case). */
const BOUND_CTRL_LETTERS = ["c", "u", "l", "t", "a", "v", "n", "g", "b", "e"] as const;
type BoundCtrlLetter = (typeof BOUND_CTRL_LETTERS)[number];

/**
 * Reverse translations for the two keyboard protocols enabled above.
 *
 * THIS IS NOT OPTIONAL POLISH. Turning the protocols on CHANGES how the
 * terminal encodes keys that already work today, so anything we do not
 * translate back would silently stop working:
 *
 *   kitty flag 1 (disambiguate):
 *     Esc            -> `CSI 27 u`        (was 0x1b)
 *     Ctrl+C         -> `CSI 99 ; 5 u`    (was 0x03)  — Ctrl+C is our quit key
 *     Ctrl+U/L/T/A/V/N/G -> `CSI <code> ; 5 u`
 *     Shift+Enter    -> `CSI 13 ; 2 u`    (the new key)
 *     Alt+<key>      -> `CSI <code> ; 3 u` (was ESC+key, which we DROP: kept)
 *   xterm modifyOtherKeys=2:
 *     Shift+Enter    -> `CSI 27 ; 2 ; 13 ~` (the new key)
 *     Ctrl+<letter>  -> `CSI 27 ; 5 ; <code> ~`
 *     Shift+Tab      -> `CSI 27 ; 2 ; 9 ~`
 *     Alt+<key>      -> `CSI 27 ; 3 ; <code> ~`
 *
 * Parity rule: where the legacy byte was DROPPED (Alt+key) we still return
 * null, and where it meant a specific action (Ctrl+C, Ctrl+I == Tab, Ctrl+M ==
 * Enter, Ctrl+H == Backspace) we reproduce that action.
 *
 * @param seq a complete CSI sequence, e.g. "\x1b[13;2u" or "\x1b[27;2;13~"
 */
function mapProtocolKey(seq: string): Key | null {
	if (!seq.startsWith("\x1b[") || seq.length < 4) return null;
	const final = seq[seq.length - 1];
	if (final !== "u" && final !== "~") return null;
	const body = seq.slice(2, -1);
	if (!/^[0-9:;]+$/.test(body)) return null;

	let code = -1;
	let modParam = 1;

	if (final === "u") {
		// kitty: <key>[:<shifted>[:<base>]] [ ; <mods>[:<event>] [ ; <text>… ] ]
		// We only push flag 1, so in practice this is just `<key>;<mods>u`; the
		// sub-parameter and text fields are tolerated for terminals that report
		// event types on their own.
		const fields = body.split(";");
		if (fields.length > 3) return null;
		const keyField = fields[0] ?? "";
		const first = keyField.split(":")[0] ?? "";
		if (!/^\d+$/.test(first)) return null;
		code = Number(first);
		const modField = fields[1] ?? "";
		const modFirst = modField.split(":")[0] ?? "";
		if (modFirst) {
			if (!/^\d+$/.test(modFirst)) return null;
			modParam = Number(modFirst);
		}
	} else {
		// xterm modifyOtherKeys: `27 ; <mods> ; <code> ~`. The 27 prefix is what
		// keeps it unambiguous against the legacy function-key codes.
		const fields = body.split(";");
		if (fields.length !== 3 || fields[0] !== "27") return null;
		if (!/^\d+$/.test(fields[1]) || !/^\d+$/.test(fields[2])) return null;
		modParam = Number(fields[1]);
		code = Number(fields[2]);
	}
	if (!Number.isFinite(code) || code < 0 || !Number.isFinite(modParam)) return null;

	// The modifier parameter is 1 + bitmask: shift 1, alt 2, ctrl 4, then
	// super 8 / hyper 16 / meta 32 / caps 64 / num 128.
	const bits = (modParam > 0 ? modParam : 1) - 1;
	const shift = (bits & 1) !== 0;
	const alt = (bits & 2) !== 0;
	const ctrl = (bits & 4) !== 0;
	if (bits & ~7) return null; // super/hyper/meta/lock: nothing bound, drop
	// Alt+<key> arrived as ESC+<key> in legacy mode and the drain loop drops
	// that pair; dropping it here keeps the same behaviour.
	if (alt) return null;

	// Enter family. Shift+Enter is the whole point: a soft newline, never a send.
	if (code === 13) {
		if (ctrl) return null;
		return shift ? { type: "newline" } : { type: "enter" };
	}
	// Esc. kitty reports it as CSI 27 u once disambiguation is on.
	if (code === 27) return ctrl ? null : { type: "esc" };
	// Tab family. Ctrl+Tab is the dictation alias (see ./dictation).
	if (code === 9) {
		if (ctrl) return { type: "ctrl", key: "g" };
		return { type: "tab", shift };
	}
	if (code === 127 || code === 8) return { type: "backspace" };
	// Shift+Space under modifyOtherKeys=2 is still just a space.
	if (code === 32) return { type: "text", text: " " };

	if (ctrl) {
		// Ctrl+<letter> re-encoded. kitty sends the UNMODIFIED key code
		// (Ctrl+C -> CSI 99;5u); xterm sends the same number in CSI 27;5;99~.
		const lower = code >= 65 && code <= 90 ? code + 32 : code;
		// Ctrl+I / Ctrl+M / Ctrl+J / Ctrl+H are the legacy Tab / Enter / Enter /
		// Backspace bytes — keep those meanings.
		if (lower === 105) return { type: "tab", shift: false };
		if (lower === 109 || lower === 106) return { type: "enter" };
		if (lower === 104) return { type: "backspace" };
		if (lower >= 97 && lower <= 122) {
			const ch = String.fromCharCode(lower) as BoundCtrlLetter;
			if (BOUND_CTRL_LETTERS.includes(ch)) return { type: "ctrl", key: ch };
		}
		// Any other control byte was dropped in legacy mode too.
		return null;
	}

	// Shift + printable. xterm's modifyOtherKeys=2 only reports this for a key
	// whose shift is NOT already baked into the character, so the safe reading
	// is "the unshifted character with Shift held": letters become uppercase.
	if (shift && code >= 33 && code <= 126) {
		const ch = String.fromCharCode(code);
		return { type: "text", text: /[a-z]/.test(ch) ? ch.toUpperCase() : ch };
	}
	return null;
}

function mapCsi(seq: string): Key | null {
	switch (seq) {
		case "\x1b[A":
		case "\x1bOA":
			return { type: "up" };
		case "\x1b[B":
		case "\x1bOB":
			return { type: "down" };
		case "\x1b[Z":
			return { type: "tab", shift: true };
		case "\x1b[5~":
			return { type: "pgup" };
		case "\x1b[6~":
			return { type: "pgdn" };
		// Left / Right move the CARET inside the prompt, never the transcript
		// (Up / Down keep the scroll) and never the agent selection (Tab).
		case "\x1b[D":
		case "\x1bOD":
			return { type: "left" };
		case "\x1b[C":
		case "\x1bOC":
			return { type: "right" };
		// Home / End in their CSI, SS3 (application keypad) and rxvt tilde forms.
		case "\x1b[H":
		case "\x1bOH":
		case "\x1b[1~":
			return { type: "home" };
		case "\x1b[F":
		case "\x1bOF":
		case "\x1b[4~":
			return { type: "end" };
		// Delete removes the codepoint AT the caret. Insert (\x1b[2~) and the
		// modified arrows (\x1b[1;5C) stay unmapped and are dropped.
		case "\x1b[3~":
			return { type: "delete" };
		default:
			// Ctrl+G in its CSI-u (kitty keyboard protocol) and modifyOtherKeys
			// forms (see DICTATION_CSI_ALIASES): where the terminal emits them
			// the dictation key still works even if 0x07 is swallowed.
			if (isDictationCsiAlias(seq)) return { type: "ctrl", key: "g" };
			// Everything the two protocols we ENABLE re-encode: Shift+Enter,
			// and the reverse translations that keep typing and the Ctrl keys
			// working (see mapProtocolKey).
			return mapProtocolKey(seq);
	}
}

/**
 * Streaming keyboard decoder. Feeds raw stdin chunks and emits Key objects.
 * Handles escape sequences split across chunks and bracketed paste.
 */
export class KeyParser {
	private pending = "";
	private inPaste = false;

	feed(chunk: string): Key[] {
		if (!chunk) return [];
		this.pending += chunk;
		return this.drain();
	}

	/**
	 * True only when pending input is an ambiguous lone ESC (could be the Esc
	 * key or the start of an escape sequence). The caller may flush it after a
	 * short timeout.
	 */
	get hasPendingEscape(): boolean {
		return !this.inPaste && this.pending === "\x1b";
	}

	get pendingLength(): number {
		return this.pending.length;
	}

	/** Resolve an ambiguous lone ESC as the Esc key. */
	flush(): Key[] {
		if (!this.inPaste && this.pending === "\x1b") {
			this.pending = "";
			return [{ type: "esc" }];
		}
		return [];
	}

	reset(): void {
		this.pending = "";
		this.inPaste = false;
	}

	private drain(): Key[] {
		const keys: Key[] = [];
		while (this.pending.length > 0) {
			if (this.inPaste) {
				const idx = this.pending.indexOf(PASTE_END);
				if (idx === -1) break; // wait for the paste end marker
				const text = this.pending.slice(0, idx);
				this.pending = this.pending.slice(idx + PASTE_END.length);
				this.inPaste = false;
				if (text.length > 0) keys.push({ type: "paste", text });
				continue;
			}

			const first = this.pending[0];
			if (first === "\x1b") {
				if (this.pending.startsWith(PASTE_START)) {
					this.pending = this.pending.slice(PASTE_START.length);
					this.inPaste = true;
					continue;
				}
				// Proper prefix of the paste start marker (e.g. "\x1b[2") — wait.
				if (this.pending.length < PASTE_START.length && PASTE_START.startsWith(this.pending)) {
					break;
				}
				// CSI sequence: ESC [ params intermediates final
				if (this.pending.length >= 2 && this.pending[1] === "[") {
					let i = 2;
					let finalIdx = -1;
					for (; i < this.pending.length; i++) {
						const code = this.pending.charCodeAt(i);
						if (code >= 0x40 && code <= 0x7e) {
							finalIdx = i;
							break;
						}
						if (code < 0x20 || code > 0x3f) break; // malformed
					}
					if (finalIdx === -1) {
						if (i >= this.pending.length) break; // incomplete CSI, wait for more
						// Malformed: drop ESC [
						this.pending = this.pending.slice(2);
						continue;
					}
					const seq = this.pending.slice(0, finalIdx + 1);
					this.pending = this.pending.slice(finalIdx + 1);
					const k = mapCsi(seq);
					if (k) keys.push(k);
					continue;
				}
				// SS3 sequence: ESC O <final>
				if (this.pending.length >= 2 && this.pending[1] === "O") {
					if (this.pending.length < 3) break; // incomplete SS3
					const seq = this.pending.slice(0, 3);
					this.pending = this.pending.slice(3);
					const k = mapCsi(seq);
					if (k) keys.push(k);
					continue;
				}
				if (this.pending.length === 1) break; // lone ESC — wait for flush
				// Alt+key: consume both and ignore.
				const cp = this.pending.codePointAt(1)!;
				const step = 1 + String.fromCodePoint(cp).length;
				this.pending = this.pending.slice(step);
				continue;
			}

			const cp = this.pending.codePointAt(0)!;
			const ch = String.fromCodePoint(cp);
			this.pending = this.pending.slice(ch.length);
			if (cp === 0x0d || cp === 0x0a) {
				keys.push({ type: "enter" });
			} else if (cp === 0x7f || cp === 0x08) {
				keys.push({ type: "backspace" });
			} else if (cp === 0x09) {
				keys.push({ type: "tab", shift: false });
			} else if (cp === 0x02 || cp === 0x05) {
				keys.push({ type: "ctrl", key: cp === 2 ? "b" : "e" });
			} else if (cp === 0x03) {
				keys.push({ type: "ctrl", key: "c" });
			} else if (cp === 0x15) {
				keys.push({ type: "ctrl", key: "u" });
			} else if (cp === 0x0c) {
				keys.push({ type: "ctrl", key: "l" });
			} else if (cp === 0x14) {
				keys.push({ type: "ctrl", key: "t" });
			} else if (cp === 0x01) {
				keys.push({ type: "ctrl", key: "a" });
			} else if (cp === 0x0e) {
				// Ctrl+N cycles to the next session tab.
				keys.push({ type: "ctrl", key: "n" });
			} else if (cp === 0x07) {
				// Ctrl+G opens one dictation pass (see ./dictation). Dictation
				// is ON by default; with `INCEPTION_DICTATION=off` the handler is
				// a pure no-op.
				keys.push({ type: "ctrl", key: "g" });
			} else if (cp === 0x16) {
				// Ctrl+V. A real terminal usually delivers a paste as a
				// bracketed paste (see PASTE_START) and never sends 0x16, but
				// Windows Terminal in raw mode hands it to us literally.
				keys.push({ type: "ctrl", key: "v" });
			} else if (cp < 0x20) {
				// Other control characters: ignore.
			} else {
				keys.push({ type: "text", text: ch });
			}
		}
		return keys;
	}
}

/** Convenience: decode a complete input string. */
export function parseKeys(input: string): Key[] {
	const parser = new KeyParser();
	const keys = parser.feed(input);
	keys.push(...parser.flush());
	return keys;
}

// ---------------------------------------------------------------------------
// Double-Esc interrupt
// ---------------------------------------------------------------------------

/** State of the double-Esc detector: when the last unmatched Esc arrived. */
export interface EscInterruptState {
	lastEscAt: number | null;
}

/**
 * Advance the double-Esc detector by one Esc press.
 *
 * Pure: takes the previous state (undefined/null means unarmed) and the press
 * timestamp, and returns the next state plus whether THIS press interrupts.
 * The window is inclusive at the edge: exactly ESC_INTERRUPT_WINDOW_MS apart
 * still interrupts. A successful interrupt disarms, so the following Esc
 * re-arms instead of firing again.
 */
export function escInterruptStep(
	prev: EscInterruptState | null | undefined,
	nowMs: number,
	windowMs: number = ESC_INTERRUPT_WINDOW_MS,
): { interrupted: boolean; lastEscAt: number | null } {
	const last = prev && typeof prev.lastEscAt === "number" ? prev.lastEscAt : null;
	if (last !== null && nowMs - last >= 0 && nowMs - last <= windowMs) {
		return { interrupted: true, lastEscAt: null };
	}
	return { interrupted: false, lastEscAt: nowMs };
}

/**
 * Interrupt TO's current run: the same RPC the no-argument `/cancel` sends —
 * `agent.cancel` with `{ sessionId }` and NO target (the daemon targets "me",
 * which runtime.cancelAgent maps to the session's root agent).
 * Sets a banner either way. Returns true when the interrupt was accepted.
 */
export async function interruptToRun(ctx: DispatchContext): Promise<boolean> {
	const { state, client, sessionId } = ctx;
	const now = () => (ctx.now ? ctx.now() : Date.now());
	try {
		const res: any = await client.call("agent.cancel", { sessionId });
		if (res && typeof res === "object" && (res.ok === false || res.error)) {
			setBanner(state, "error", `interrupt: ${res.error ?? "failed"}`, now());
			return false;
		}
		const cancelled = Array.isArray(res?.cancelled) ? res.cancelled.join(", ") : "";
		setBanner(
			state,
			"info",
			cancelled ? `interrupted TO (cancelled: ${cancelled})` : "interrupted TO's current run",
			now(),
		);
		return true;
	} catch (err) {
		setBanner(state, "error", `interrupt: ${errorMessage(err)}`, now());
		return false;
	}
}

// ---------------------------------------------------------------------------
// Session tabs and the /sessions picker
// ---------------------------------------------------------------------------

/**
 * True when the tab strip should be drawn: two or more client-side tabs.
 * A single session keeps the pre-tab frame byte-identical (no extra chrome).
 */
export function sessionTabStripVisible(state: ClientState): boolean {
	const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
	return tabs.length >= 2;
}

/**
 * Replace the client-side tab list. Returns the same state for chaining; the
 * input rows may be bare ids or `{ id, title }` objects.
 */
export function withSessionTabs(
	state: ClientState,
	tabs: Array<string | { id?: string; title?: string }>,
): ClientState {
	const list: SessionTab[] = (Array.isArray(tabs) ? tabs : [])
		.map((t) => {
			if (typeof t === "string") return { id: t, title: t };
			const id = String(t?.id ?? "");
			const title = String(t?.title ?? "").trim();
			return { id, title: title || id };
		})
		.filter((t) => t.id.length > 0);
	state.tabs = list;
	return state;
}

/** Alias of withSessionTabs kept for callers that prefer the setter name. */
export function setSessionTabs(
	state: ClientState,
	tabs: Array<string | { id?: string; title?: string }>,
): ClientState {
	return withSessionTabs(state, tabs);
}

/** The tab id the TUI is attached to (the live session id wins over the list). */
export function activeSessionTabId(state: ClientState): string {
	return String(state?.session?.id ?? "");
}

/**
 * Move the /sessions picker selection by delta. `delta` is reduced modulo the
 * item count and the result wraps (Up from the first row lands on the last),
 * so an oversized delta clamps back into range instead of running off the end.
 */
export function moveSessionPicker(picker: SessionPickerState, delta: number): SessionPickerState {
	const items = Array.isArray(picker?.items) ? picker.items : [];
	const n = items.length;
	if (n === 0) return { items, selected: 0 };
	const cur = Math.max(0, Math.min(n - 1, Math.trunc(Number(picker?.selected) || 0)));
	const step = Math.trunc(Number(delta) || 0);
	const selected = (((cur + step) % n) + n) % n;
	return { items, selected };
}

/**
 * Fill and open the /sessions picker from a `session.list` result. Accepts both
 * the bare-array and the `{ sessions: [...] }` response shapes; the row for the
 * session this client is attached to starts selected.
 */
export function openSessionPicker(state: ClientState, list: any[], currentId: string): SessionPickerState {
	const raw = Array.isArray(list) ? list : [];
	const items = raw
		.map((item: any) => {
			const sess = item?.session ?? item;
			const id = String(sess?.id ?? item?.id ?? "");
			const title = String(sess?.title ?? item?.title ?? "").trim();
			if (!id) return null;
			return { id, title: title || id };
		})
		.filter((x): x is { id: string; title: string } => x !== null);
	const cur = items.findIndex((it) => it.id === currentId);
	const picker: SessionPickerState = { items, selected: cur >= 0 ? cur : 0 };
	state.sessionPicker = picker;
	return picker;
}

/**
 * The id of the next session tab after the live session, wrapping around.
 * Returns "" when there are fewer than two tabs (nothing to cycle to).
 */
export function nextSessionTab(state: ClientState, dir: 1 | -1 = 1): string {
	const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
	if (tabs.length < 2) return "";
	const liveId = String(state?.session?.id ?? "");
	const cur = tabs.findIndex((t) => t.id === liveId);
	const idx = cur < 0 ? (dir > 0 ? -1 : 0) : cur;
	const next = (((idx + dir) % tabs.length) + tabs.length) % tabs.length;
	const id = String(tabs[next]?.id ?? "");
	return id && id !== liveId ? id : "";
}

/** Enter in the /sessions picker: the id of the highlighted row ("" when empty). */
export function sessionPickerEnter(picker: SessionPickerState | null | undefined): string {
	const items = Array.isArray(picker?.items) ? picker!.items : [];
	if (items.length === 0) return "";
	const idx = Math.max(0, Math.min(items.length - 1, Math.trunc(Number(picker?.selected) || 0)));
	return String(items[idx]?.id ?? "");
}

/** Esc in the /sessions picker: closes it (returns null). */
export function sessionPickerEsc(_picker?: SessionPickerState | null): null {
	return null;
}

// ---------------------------------------------------------------------------
// /theme picker dialog: one row per theme in THEMES order, searchable
// ---------------------------------------------------------------------------

/**
 * Open a fresh /theme picker over the whole registry, in `THEMES` display
 * order (default `midnight` first). The currently active theme — `currentThemeId`
 * is resolved through `resolveThemeId`, so an unknown/empty value lands on the
 * default — carries `active: true` and starts highlighted, so Enter on an
 * untouched dialog is a no-op re-selection rather than a surprise jump.
 *
 * Pure: no I/O, no clock, no mutation of the registry (rows are fresh objects).
 */
export function openThemePickerState(currentThemeId?: string | null): ThemePickerState {
	const activeId = resolveThemeId(currentThemeId);
	const items: ThemePickerItem[] = THEMES.map((t) => {
		const row: ThemePickerItem = { id: t.id, name: t.name, description: t.description };
		if (t.id === activeId) row.active = true;
		return row;
	});
	const activeIdx = items.findIndex((it) => it.active === true);
	return { items, query: "", selected: activeIdx >= 0 ? activeIdx : 0 };
}

/**
 * Rows visible under the dialog's search query. Every whitespace-separated term
 * must appear in the row's `id`, `name` or `description` (case-insensitive) —
 * so `dark`, `night`, `cy` and `vi` all narrow sensibly. An empty query shows
 * every theme in registry order.
 */
export function visibleThemeItems(picker: ThemePickerState | null | undefined): ThemePickerItem[] {
	const items = Array.isArray(picker?.items) ? picker!.items : [];
	const text = String(picker?.query ?? "").trim().toLowerCase();
	if (!text) return items.slice();
	const terms = text.split(/\s+/).filter(Boolean);
	return items.filter((it) => {
		if (!it || typeof it !== "object") return false;
		const hay = `${it.id} ${it.name ?? ""} ${it.description ?? ""}`.toLowerCase();
		return terms.every((t) => hay.includes(t));
	});
}

/** Clamp the selected index against the currently visible rows. */
export function clampThemePickerSelection(picker: ThemePickerState): number {
	const n = visibleThemeItems(picker).length;
	if (n === 0) return 0;
	return Math.max(0, Math.min(n - 1, Math.trunc(Number(picker?.selected) || 0)));
}

/** Move selection by delta over the visible rows, wrapping both directions. */
export function moveThemePicker(picker: ThemePickerState, delta: number): ThemePickerState {
	const visible = visibleThemeItems(picker);
	const n = visible.length;
	const items = picker?.items ?? [];
	const query = String(picker?.query ?? "");
	if (n === 0) return { items, query, selected: 0 };
	const cur = clampThemePickerSelection(picker);
	const step = Math.trunc(Number(delta) || 0);
	const selected = (((cur + step) % n) + n) % n;
	return { items, query, selected };
}

/** Set/replace the dialog search query; the selection resets to the first match. */
export function setThemePickerQuery(picker: ThemePickerState, query: string): ThemePickerState {
	const q = String(query ?? "").slice(0, 120);
	return { items: picker?.items ?? [], query: q, selected: 0 };
}

/** Append typed text to the dialog search query. */
export function appendThemePickerQuery(picker: ThemePickerState, text: string): ThemePickerState {
	return setThemePickerQuery(picker, String(picker?.query ?? "") + String(text ?? ""));
}

/** Backspace one codepoint from the dialog search query. */
export function backspaceThemePickerQuery(picker: ThemePickerState): ThemePickerState {
	const cps = Array.from(String(picker?.query ?? ""));
	cps.pop();
	return setThemePickerQuery(picker, cps.join(""));
}

/** The highlighted visible row, or null when nothing matches the query. */
export function selectedThemeItem(picker: ThemePickerState | null | undefined): ThemePickerItem | null {
	if (!picker) return null;
	const visible = visibleThemeItems(picker);
	if (visible.length === 0) return null;
	return visible[clampThemePickerSelection(picker)] ?? null;
}

/**
 * Switch the live session to `id` AND persist it: sets `state.theme` (the id
 * `render.ts`'s `stateTheme()` reads), writes `{ theme }` through
 * `saveConfig()` — which spread-merges, so every other config key survives —
 * and banners `theme: <id>`.
 *
 * A blank/unknown id is coerced by `resolveThemeId()` to the default, so this
 * never leaves the session on a bogus theme. A persistence failure (read-only
 * disk, no HOME) does NOT undo the in-session switch: it only downgrades the
 * banner to an error explaining the choice was not saved. Returns the id that
 * was applied.
 */
export function applyThemeChoice(state: ClientState, id: string | null | undefined, now: number): string {
	const themeId = resolveThemeId(id);
	state.theme = themeId;
	try {
		saveConfig({ theme: themeId });
		setBanner(state, "info", `theme: ${themeId}`, now);
	} catch (err) {
		setBanner(state, "error", `theme ${themeId} applied but not saved: ${errorMessage(err)}`, now);
	}
	return themeId;
}

/**
 * Seed `state.theme` from the persisted config — called once at TUI boot so the
 * first frame is already drawn in the user's chosen palette. A missing key, a
 * corrupt file or an unreadable HOME all fall back to the default theme (the
 * default is never "no theme"). Returns the resolved id. Never throws.
 */
export function seedThemeFromConfig(state: ClientState): string {
	let id = resolveThemeId(undefined);
	try {
		id = resolveThemeId(loadConfig().theme);
	} catch {
		// Unreadable config: the default theme is the safe answer.
	}
	state.theme = id;
	return id;
}

// ---------------------------------------------------------------------------
// OpenCode-style model system: active model badge + model picker dialog
// ---------------------------------------------------------------------------

/**
 * Apply a `model.get` / `providers.list.active` / `model.set` payload to
 * `state.modelInfo` (the provider/model shown in the prompt bar). Returns true
 * when the badge changed.
 */
export function applyModelInfo(state: ClientState, res: any): boolean {
	if (!res || typeof res !== "object") return false;
	const src = res.active && typeof res.active === "object" ? res.active : res;
	const provider = String(src.provider ?? "").trim();
	const model = String(src.model ?? "").trim();
	if (!provider && !model) return false;
	const next: ActiveModelInfo = { provider, model };
	if (typeof src.baseUrl === "string" && src.baseUrl.trim()) next.baseUrl = src.baseUrl.trim();
	if (typeof src.source === "string" && src.source.trim()) next.source = src.source.trim();
	const prev = state.modelInfo;
	if (
		prev &&
		prev.provider === next.provider &&
		prev.model === next.model &&
		prev.baseUrl === next.baseUrl &&
		prev.source === next.source
	) {
		return false;
	}
	state.modelInfo = next;
	return true;
}

/** Fetch the active provider/model for the prompt bar (silent on failure). */
export async function refreshModelInfo(ctx: DispatchContext): Promise<boolean> {
	try {
		const res: any = await ctx.client.call("model.get", undefined, 800);
		if (!applyModelInfo(ctx.state, res)) return false;
		ctx.requestRedraw?.();
		return true;
	} catch {
		return false;
	}
}

/**
 * Switch to the item highlighted in the model picker dialog. When the item is
 * on the already-active provider only `{ model }` is sent (so legacy / pi /
 * openkodo routes keep working); switching to another provider sends
 * `{ model, provider }`, which the daemon applies atomically.
 */
export async function selectModelFromPicker(ctx: DispatchContext, item: ModelPickerItem): Promise<boolean> {
	const { state, client } = ctx;
	const now = () => (ctx.now ? ctx.now() : Date.now());
	const activeProvider = String(state.modelInfo?.provider ?? "").toLowerCase();
	const sameProvider = activeProvider.length > 0 && activeProvider === item.provider.toLowerCase();
	const params: any = sameProvider ? { model: item.model } : { model: item.model, provider: item.provider };
	try {
		const res: any = await client.call("model.set", params);
		if (res && typeof res === "object" && (res.ok === false || res.error)) {
			setBanner(state, "error", `model: ${res.error ?? "failed"}`, now());
			return false;
		}
		const provider = String(res?.provider ?? item.provider ?? "").trim();
		const model = String(res?.model ?? item.model ?? "").trim();
		applyModelInfo(state, {
			provider,
			model,
			...(typeof res?.baseUrl === "string" ? { baseUrl: res.baseUrl } : {}),
		});
		if (state.modelPicker) {
			state.modelPicker = {
				...state.modelPicker,
				items: markActiveModel(state.modelPicker.items, provider, model),
			};
		}
		setBanner(state, "info", `model set to ${model}${provider ? ` · ${provider}` : ""}`, now());
		return true;
	} catch (err) {
		setBanner(state, "error", `model: ${errorMessage(err)}`, now());
		return false;
	}
}

/**
 * Attach this client to another session: `session.attach { sessionId }` and, on
 * success, rebuild the client state from the returned snapshot in place.
 * Returns true when the state now tracks the new session.
 */
async function attachSession(ctx: DispatchContext, id: string): Promise<boolean> {
	const { state, client } = ctx;
	const now = () => (ctx.now ? ctx.now() : Date.now());
	try {
		const res: any = await client.call("session.attach", { sessionId: id });
		const snap: SessionSnapshot | null =
			res && typeof res === "object" && (res.session || Array.isArray(res.agents))
				? (res as SessionSnapshot)
				: null;
		if (snap) {
			const fresh = createClientState({
				session: { ...(snap.session ?? state.session), id },
				agents: Array.isArray(snap.agents) ? snap.agents : Object.values(state.agents),
				logs: snap.logs ?? state.logs,
				wire: Array.isArray(snap.wire) ? snap.wire : [],
				maxAgents: snap.maxAgents ?? state.maxAgents,
				slots: snap.slots ?? state.slots,
			});
			// Carry the client-side (non-snapshot) fields across the swap.
			fresh.tabs = state.tabs;
			fresh.sessionPicker = state.sessionPicker ?? null;
			fresh.modelPicker = null;
			// The theme is a client-side preference, not session data: a re-attach
			// must not snap the palette back to the default mid-session.
			fresh.themePicker = null;
			fresh.theme = state.theme;
			fresh.modelInfo = state.modelInfo ?? null;
			fresh.connected = state.connected;
			fresh.collapsed = state.collapsed;
			fresh.mapFullscreen = state.mapFullscreen;
			fresh.mapHidden = state.mapHidden;
			fresh.mapFocused = state.mapFocused;
			fresh.attachments = state.attachments;
			fresh.input = "";
			fresh.palette = null;
			Object.assign(state, fresh);
		} else {
			state.session = { ...state.session, id };
		}
		state.toolCursor = undefined;
		state.expandedTools = undefined;
		ctx.sessionId = id;
		setBanner(state, "info", `attached to session ${id}`, now());
		return true;
	} catch (err) {
		setBanner(state, "error", `attach ${id}: ${errorMessage(err)}`, now());
		return false;
	}
}

// ---------------------------------------------------------------------------
// Client state helpers
// ---------------------------------------------------------------------------

export function linkKey(aId: string, bId: string): string {
	return aId < bId ? `${aId}|${bId}` : `${bId}|${aId}`;
}

function previewOf(text: string | undefined, width = 80): string {
	return oneLine(text ?? "", width);
}

function wirePreview(msg: WireMessage): string {
	return previewOf(msg.preview || "");
}

function extractWireMessage(data: any): WireMessage | null {
	const msg = data?.message ?? data;
	if (!msg || typeof msg !== "object") return null;
	if (typeof msg.fromId !== "string" || typeof msg.toId !== "string") return null;
	return msg as WireMessage;
}

function applyWireToLinks(state: ClientState, msg: WireMessage): void {
	const senderIsA = msg.fromId < msg.toId;
	const aId = senderIsA ? msg.fromId : msg.toId;
	const bId = senderIsA ? msg.toId : msg.fromId;
	const key = `${aId}|${bId}`;
	const existing = state.links[key];
	const isNewer = !existing || msg.ts >= existing.lastTs;
	const next: LinkState = {
		key,
		aId,
		bId,
		aName: existing?.aName ?? "",
		bName: existing?.bName ?? "",
		aLayer: existing?.aLayer ?? 0,
		bLayer: existing?.bLayer ?? 0,
		lastFrom: existing?.lastFrom ?? "a",
		lastTs: existing?.lastTs ?? msg.ts,
		count: (existing?.count ?? 0) + 1,
		preview: existing?.preview ?? "",
	};
	if (senderIsA) {
		if (isNewer || !existing?.aName) {
			next.aName = msg.fromName ?? next.aName;
			next.aLayer = typeof msg.fromLayer === "number" ? msg.fromLayer : next.aLayer;
		}
		if (isNewer || !existing?.bName) {
			next.bName = msg.toName ?? next.bName;
			next.bLayer = typeof msg.toLayer === "number" ? msg.toLayer : next.bLayer;
		}
	} else {
		if (isNewer || !existing?.aName) {
			next.aName = msg.toName ?? next.aName;
			next.aLayer = typeof msg.toLayer === "number" ? msg.toLayer : next.aLayer;
		}
		if (isNewer || !existing?.bName) {
			next.bName = msg.fromName ?? next.bName;
			next.bLayer = typeof msg.fromLayer === "number" ? msg.fromLayer : next.bLayer;
		}
	}
	if (isNewer) {
		next.lastFrom = senderIsA ? "a" : "b";
		next.lastTs = msg.ts;
		next.preview = wirePreview(msg);
	}
	state.links[key] = next;
}

/** Remove links older than LINK_TTL_MS. Returns true if any were removed. */
export function pruneLinks(state: ClientState, now: number = Date.now()): boolean {
	let changed = false;
	for (const [key, link] of Object.entries(state.links)) {
		if (now - link.lastTs > LINK_TTL_MS) {
			delete state.links[key];
			changed = true;
		}
	}
	return changed;
}

export function createClientState(snapshot: SessionSnapshot): ClientState {
	const agents: Record<string, AgentSnapshot> = {};
	const list = Array.isArray(snapshot.agents) ? snapshot.agents : [];
	for (const a of list) agents[a.id] = { ...a };

	const logs: Record<string, LogEntry[]> = {};
	if (snapshot.logs && typeof snapshot.logs === "object") {
		for (const [id, entries] of Object.entries(snapshot.logs)) {
			logs[id] = Array.isArray(entries) ? [...entries] : [];
		}
	}

	const session = { ...snapshot.session };
	const rootId = session.rootAgentId;
	const selectedAgentId = agents[rootId] ? rootId : (list[0]?.id ?? rootId);

	const maxAgents =
		typeof snapshot.maxAgents === "number" && Number.isFinite(snapshot.maxAgents)
			? snapshot.maxAgents
			: (snapshot.slots?.max ?? 20);

	const slots: SlotsInfo = {
		running: snapshot.slots?.running ?? 0,
		max: snapshot.slots?.max ?? maxAgents,
		queued: snapshot.slots?.queued ?? 0,
		totalAgents: snapshot.slots?.totalAgents ?? Object.keys(agents).length,
		sessions: snapshot.slots?.sessions ?? 1,
	};

	const wire = Array.isArray(snapshot.wire) ? [...snapshot.wire] : [];

	const state: ClientState = {
		session,
		agents,
		logs,
		wire,
		maxAgents,
		slots,
		selectedAgentId,
		input: "",
		links: {},
		pending: {},
		scrollOffset: 0,
		tick: 0,
		banner: null,
		connected: true,
		palette: null,
		collapsed: false,
		mapFullscreen: false,
		tabs: [],
		sessionPicker: null,
		modelPicker: null,
		themePicker: null,
		modelInfo: null,
		pastedTexts: [],
	};

	// Reconstruct active links from recent wire history.
	for (const msg of wire) {
		if (!msg || typeof msg.fromId !== "string" || typeof msg.toId !== "string") continue;
		applyWireToLinks(state, msg);
	}

	return state;
}

function ignoreScoped(state: ClientState, ev: { event: string; sessionId?: string }): boolean {
	// slots / maxagents describe global runtime state and apply regardless of
	// which session triggered them.
	if (ev.event === "slots" || ev.event === "maxagents") return false;
	return ev.sessionId != null && ev.sessionId !== state.session.id;
}

/**
 * Apply a runtime event to the client state in place.
 * Returns true when the state changed and a redraw is warranted.
 */
export function applyEvent(
	state: ClientState,
	ev: { event: string; sessionId?: string; data: any },
	now: number = Date.now(),
): boolean {
	if (!ev || typeof ev.event !== "string") return false;
	if (ignoreScoped(state, ev)) return false;

	let changed = false;
	const data = ev.data ?? {};

	switch (ev.event) {
		case "agent.update": {
			const agent = data.agent ?? data;
			if (!agent || typeof agent !== "object" || typeof agent.id !== "string") break;
			if (typeof agent.sessionId === "string" && agent.sessionId !== state.session.id) break;
			state.agents[agent.id] = { ...(state.agents[agent.id] ?? {}), ...agent } as AgentSnapshot;
			if (agent.status && agent.status !== "running") delete state.pending[agent.id];
			changed = true;
			break;
		}

		case "agent.log": {
			const agentId = data.agentId;
			const entry = data.entry as LogEntry | undefined;
			if (typeof agentId !== "string" || !entry || typeof entry !== "object") break;
			const list = state.logs[agentId] ?? [];
			list.push(entry);
			if (list.length > MAX_LOGS_PER_AGENT) {
				list.splice(0, list.length - MAX_LOGS_PER_AGENT);
			}
			state.logs[agentId] = list;
			// A committed assistant log supersedes the live pending stream.
			if (entry.type === "assistant") delete state.pending[agentId];
			changed = true;
			break;
		}

		case "agent.delta": {
			const agentId = data.agentId;
			const text = typeof data.text === "string" ? data.text : "";
			if (typeof agentId !== "string" || text.length === 0) break;
			const pending = state.pending[agentId] ?? { content: "", reasoning: "" };
			if (data.kind === "reasoning") pending.reasoning += text;
			else pending.content += text;
			state.pending[agentId] = pending;
			changed = true;
			break;
		}

		case "agent.delta_end": {
			const agentId = data.agentId;
			if (typeof agentId !== "string") break;
			if (agentId in state.pending) {
				delete state.pending[agentId];
				changed = true;
			}
			break;
		}

		case "message": {
			const msg = extractWireMessage(data);
			if (!msg) break;
			if (
				Array.isArray(msg.sessionIds) &&
				msg.sessionIds.length > 0 &&
				!msg.sessionIds.includes(state.session.id)
			) {
				return false;
			}
			state.wire.push(msg);
			if (state.wire.length > MAX_WIRE) {
				state.wire.splice(0, state.wire.length - MAX_WIRE);
			}
			applyWireToLinks(state, msg);
			changed = true;
			break;
		}

		case "slots": {
			if (!data || typeof data !== "object") break;
			state.slots = { ...state.slots, ...(data as SlotsInfo) };
			if (typeof (data as SlotsInfo).max === "number" && Number.isFinite((data as SlotsInfo).max)) {
				state.maxAgents = Math.max(0, Math.floor((data as SlotsInfo).max));
			}
			changed = true;
			break;
		}

		case "maxagents": {
			const raw = typeof data === "number" ? data : data.max;
			if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) break;
			state.maxAgents = Math.floor(raw);
			state.slots = { ...state.slots, max: state.maxAgents };
			changed = true;
			break;
		}

		case "session.update": {
			const sess = data.session ?? data;
			if (!sess || typeof sess !== "object" || typeof sess.id !== "string") break;
			if (sess.id !== state.session.id) break;
			state.session = { ...state.session, ...sess };
			changed = true;
			break;
		}

		case "notice": {
			const level = data.level === "error" ? "error" : "info";
			const text = typeof data.text === "string" ? data.text : String(data.text ?? "");
			if (!text) break;
			state.banner = { level, text, ts: now };
			changed = true;
			break;
		}

		default:
			break;
	}

	if (pruneLinks(state, now)) changed = true;
	return changed;
}

// ---------------------------------------------------------------------------
// Selection / scrolling helpers
// ---------------------------------------------------------------------------

export function findAgentByName(state: ClientState, name: string): AgentSnapshot | null {
	const q = name.trim();
	if (!q) return null;
	const ql = q.toLowerCase();
	const agents = Object.values(state.agents);
	return (
		agents.find((a) => a.id === q) ??
		agents.find((a) => a.name === q) ??
		agents.find((a) => a.name.toLowerCase() === ql) ??
		agents.find((a) => a.id.toLowerCase() === ql) ??
		null
	);
}

export function switchPane(state: ClientState): void {
	state.toolCursor = undefined;
	if (state.mapFullscreen) {
		state.mapFullscreen = false;
		state.mapFocused = false;
	} else {
		state.mapHidden = false;
		state.mapFocused = !state.mapFocused;
	}
}

export function toggleMapVisibility(state: ClientState): void {
	state.mapHidden = !!state.mapFullscreen || !state.mapHidden;
	state.mapFullscreen = state.mapFocused = false;
}

/** Enter inspection at the newest group; move by whole runs or toggle the current run. */
export function inspectTool(state: ClientState, move: -1 | 0 | 1): boolean {
	const groups: string[] = [];
	let inRun = false;
	for (const entry of state.logs[state.selectedAgentId] ?? []) {
		if (entry.type === "tool_call" && !inRun) {
			groups.push(entry.id);
			inRun = true;
		} else if (entry.type !== "tool_call" && entry.type !== "tool_result") inRun = false;
	}
	if (!groups.length) return false;
	const index = groups.indexOf(state.toolCursor ?? "");
	const id = groups[index < 0 ? groups.length - 1 : Math.max(0, Math.min(groups.length - 1, index + move))]!;
	state.toolCursor = id;
	state.mapFocused = state.mapFullscreen = false;
	state.scrollOffset = 0;
	state.collapsed = true;
	if (!move) {
		const open = state.expandedTools ??= new Set();
		if (!open.delete(id)) open.add(id);
	}
	return true;
}

export function navigatePane(state: ClientState, dir: 1 | -1): boolean {
	if (state.mapFocused || state.mapFullscreen) return cycleAgent(state, dir, !state.mapFullscreen);
	if (state.toolCursor && inspectTool(state, dir)) return true;
	return scrollTranscript(state, -dir * WHEEL_STEP_LINES);
}

export function cycleAgent(state: ClientState, dir: 1 | -1, liveOnly = false): boolean {
	state.toolCursor = undefined;
	const rows = renderTreeRows(Object.values(state.agents), state.session.rootAgentId).filter(row => {
		if (!liveOnly || row.agentId === state.session.rootAgentId) return true;
		const status = state.agents[row.agentId]?.status;
		return status === "running" || status === "queued" || status === "error" || row.agentId === state.selectedAgentId;
	});
	if (rows.length === 0) return false;
	let idx = rows.findIndex((r) => r.agentId === state.selectedAgentId);
	if (idx === -1) idx = dir > 0 ? rows.length - 1 : 0;
	const nextIdx = (((idx + dir) % rows.length) + rows.length) % rows.length;
	const nextId = rows[nextIdx].agentId;
	if (nextId === state.selectedAgentId) {
		state.scrollOffset = 0;
		return false;
	}
	state.selectedAgentId = nextId;
	state.scrollOffset = 0;
	return true;
}

export function scrollTranscript(state: ClientState, delta: number): boolean {
	const next = Math.max(0, Math.min(MAX_SCROLL, state.scrollOffset + delta));
	if (next === state.scrollOffset) return false;
	state.scrollOffset = next;
	return true;
}

/**
 * Toggle collapsing of reasoning ("thinking") and tool-call detail (Ctrl+T).
 * Returns the new collapsed value.
 */
export function toggleCollapsed(state: ClientState): boolean {
	state.collapsed = !state.collapsed;
	state.toolCursor = undefined;
	state.expandedTools = undefined;
	return state.collapsed;
}

/**
 * Toggle the full-screen agent map (Ctrl+A). Returns the new value of
 * `state.mapFullscreen`. The renderer decides how to draw it; this is only the
 * flag. Selection and scroll position are left alone so toggling back restores
 * the previous view.
 */
export function toggleMapFullscreen(state: ClientState): boolean {
	state.mapFullscreen = !state.mapFullscreen;
	state.mapFocused = false;
	if (state.mapFullscreen) { state.mapZoom ??= 1; state.mapPanX ??= 0; state.mapPanY ??= 0; }
	state.toolCursor = undefined;
	return Boolean(state.mapFullscreen);
}

export function adjustMapViewport(state: ClientState, dx = 0, dy = 0, dz = 0): boolean {
	if (!state.mapFullscreen) return false;
	const before = `${state.mapPanX ?? 0},${state.mapPanY ?? 0},${state.mapZoom ?? 1}`;
	state.mapPanX = Math.max(0, (state.mapPanX ?? 0) + dx);
	state.mapPanY = Math.max(0, (state.mapPanY ?? 0) + dy);
	state.mapZoom = Math.max(0.5, Math.min(3, (state.mapZoom ?? 1) + dz));
	return before !== `${state.mapPanX},${state.mapPanY},${state.mapZoom}`;
}

// ---------------------------------------------------------------------------
// Image attachments (/image)
// ---------------------------------------------------------------------------

/** How many images may ride along with a single prompt (mirrors the runtime cap). */
export const MAX_ATTACHMENTS = 4;
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp)$/i;

/** Last path segment, tolerant of both "/" and "\\" separators on any platform. */
export function imageBaseName(p: string): string {
	const parts = String(p ?? "")
		.split(/[\\/]/)
		.filter((s) => s.length > 0);
	return parts.length > 0 ? parts[parts.length - 1] : String(p ?? "");
}

/** The images currently queued for the next prompt (never null). */
export function pendingAttachments(state: ClientState): string[] {
	const raw = state.attachments;
	if (!Array.isArray(raw)) return [];
	return raw.filter((p): p is string => typeof p === "string" && p.trim().length > 0);
}

/** Expand a leading "~" and resolve against the session cwd (the runtime does the same). */
export function resolveImagePath(p: string, cwd: string): string {
	let s = String(p ?? "").trim();
	if (s === "~") s = homedir();
	else if (s.startsWith("~/") || s.startsWith("~\\")) s = join(homedir(), s.slice(2));
	return isAbsolute(s) ? resolvePath(s) : resolvePath(cwd || process.cwd(), s);
}

function sameImage(a: string, b: string, cwd: string): boolean {
	if (a.trim() === b.trim()) return true;
	try {
		const ra = resolveImagePath(a, cwd);
		const rb = resolveImagePath(b, cwd);
		return process.platform === "win32" ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
	} catch {
		return false;
	}
}

type ImageCheck = { ok: true; path: string } | { ok: false; reason: string };

/** Cheap client-side validation so a bad path fails before the RPC round trip. */
export function checkImagePath(p: string, cwd: string): ImageCheck {
	const raw = String(p ?? "").trim();
	if (!raw) return { ok: false, reason: "empty path" };
	if (!IMAGE_EXT_RE.test(raw)) {
		return { ok: false, reason: `unsupported file type (png, jpg, jpeg, gif, webp): ${raw}` };
	}
	const abs = resolveImagePath(raw, cwd);
	let st: ReturnType<typeof statSync>;
	try {
		st = statSync(abs);
	} catch {
		return { ok: false, reason: `no such file: ${raw}` };
	}
	if (!st.isFile()) return { ok: false, reason: `not a regular file: ${raw}` };
	if (st.size > MAX_ATTACHMENT_BYTES) return { ok: false, reason: `too large (max 5 MB): ${raw}` };
	return { ok: true, path: raw };
}

/**
 * Clear the composer (Ctrl+U): the typed text, the slash palette and any queued
 * image attachments. Returns true when something was actually cleared.
 */
export function clearComposer(state: ClientState): boolean {
	const hadInput = state.input.length > 0;
	const hadPalette = Boolean(state.palette);
	const hadImages = pendingAttachments(state).length > 0;
	const hadPasted = Array.isArray(state.pastedTexts) && state.pastedTexts.length > 0;
	state.input = "";
	state.inputCursor = undefined;
	state.palette = null;
	state.pastedTexts = [];
	if (hadImages) state.attachments = [];
	return hadInput || hadPalette || hadImages || hadPasted;
}


// ---------------------------------------------------------------------------
// Clipboard images (/paste)
// ---------------------------------------------------------------------------

/** Result of a clipboard read: the temp PNG path, or why there is none. */
export type ClipboardImageResult =
	| { ok: true; path: string }
	| { ok: false; error: string };

/** Exit code the platform helpers use for "the clipboard holds no image". */
const NO_IMAGE_EXIT = 3;
/** Exit code the platform helpers use for "the clipboard holds text, not an image". */
const TEXT_NOT_IMAGE_EXIT = 4;
/**
 * How long a single clipboard probe may take before we give up. Generous on
 * purpose: a warm powershell.exe answers in ~0.5-1.3s, but the first call after
 * boot (cold System.Drawing load) has been measured at ~11s.
 */
const CLIPBOARD_TIMEOUT_MS = 30_000;

/** True when the clipboard error means "there is text, not an image". */
export function isTextNotImageError(error: string | undefined): boolean {
	return /text, not an image/i.test(String(error ?? ""));
}

interface ClipboardCommand {
	cmd: string[];
	env?: Record<string, string>;
}

/**
 * The per-platform commands that write the clipboard image to `dest`.
 *
 * Every variant must exit 0 and write `dest` on success, `NO_IMAGE_EXIT` when
 * the clipboard holds no image at all, and `TEXT_NOT_IMAGE_EXIT` when it holds
 * text (so the banner can say so).
 *
 *  - win32: PowerShell + System.Windows.Forms.Clipboard. `-Sta` is required,
 *    the clipboard APIs need a single-threaded apartment.
 *  - darwin: `pngpaste` (brew) if installed, else `osascript` asking for the
 *    «class PNGf» flavour of the clipboard.
 *  - linux: `wl-paste` (Wayland) then `xclip` (X11); both write raw bytes.
 */
export function clipboardImageCommands(dest: string): ClipboardCommand[] {
	if (process.platform === "win32") {
		// Single quotes are safe inside the double-quoted -Command argument:
		// PowerShell does not interpolate a single-quoted literal.
		const ps = [
			// $ProgressPreference=SilentlyContinue stops powershell.exe writing a
			// CLIXML progress record to stderr on the first Add-Type, which would
			// otherwise look like an error on the success path.
			"$ProgressPreference='SilentlyContinue';",
			"Add-Type -AssemblyName System.Drawing;",
			"Add-Type -AssemblyName System.Windows.Forms;",
			"$img=[System.Windows.Forms.Clipboard]::GetImage();",
			// GetImage() alone decides: a clipboard that carries BOTH text and an
			// image (a browser or Word copy) must still paste the image, so text is
			// only consulted to pick a better error message. $null on the left is
			// the safe comparison idiom.
			`if($null -eq $img){ if([System.Windows.Forms.Clipboard]::ContainsText()){ exit ${TEXT_NOT_IMAGE_EXIT} } exit ${NO_IMAGE_EXIT} };`,
			`$img.Save('${dest.replace(/'/g, "''")}',[System.Drawing.Imaging.ImageFormat]::Png);`,
		].join(" ");
		return [
			{
				cmd: [
					"powershell.exe",
					"-NoProfile",
					"-NonInteractive",
					"-Sta",
					"-Command",
					ps,
				],
			},
		];
	}
	if (process.platform === "darwin") {
		return [
			{ cmd: ["pngpaste", dest] },
			{
				cmd: [
					"osascript",
					"-e",
					`write (the clipboard as «class PNGf») to (POSIX file "${dest}")`,
				],
			},
		];
	}
	// linux / bsd: Wayland first, then X11.
	return [
		{ cmd: ["wl-paste", "--type", "image/png", "--no-newline"] },
		{ cmd: ["xclip", "-selection", "clipboard", "-t", "image/png", "-o"] },
	];
}

/** Run a command and collect its exit code (never throws). */
async function runClipboardCommand(
	spec: ClipboardCommand,
	timeoutMs: number,
): Promise<{ code: number; stdout: Uint8Array; stderr: string; missing: boolean }> {
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(spec.cmd, {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
			env: spec.env ? { ...(process.env as any), ...spec.env } : (process.env as any),
		});
	} catch (err: any) {
		// ENOENT etc: this variant is simply not installed.
		return { code: 127, stdout: new Uint8Array(), stderr: String(err?.message ?? err), missing: true };
	}
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {
			// ignore
		}
	}, timeoutMs);
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout as ReadableStream).arrayBuffer(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited,
		]);
		return {
			code: timedOut ? 124 : (code ?? 1),
			stdout: new Uint8Array(stdout),
			stderr: timedOut ? `timed out after ${timeoutMs}ms` : stderr,
			missing: false,
		};
	} catch (err: any) {
		return { code: 1, stdout: new Uint8Array(), stderr: String(err?.message ?? err), missing: false };
	} finally {
		clearTimeout(timer);
	}
}

/** Temp file a clipboard image is written to (never inside the repo). */
export function clipboardTempPath(nowMs: number = Date.now()): string {
	return join(tmpdir(), `inception-paste-${nowMs}.png`);
}

/**
 * Read an image off the OS clipboard and write it to a temp PNG.
 *
 * Never throws: the caller gets `{ ok: false, error }` and can show a banner.
 * `error` is one of `"no image on the clipboard"`,
 * `"clipboard has text, not an image — use Ctrl+V"`, or a short reason.
 */
export async function readClipboardImage(
	timeoutMs: number = CLIPBOARD_TIMEOUT_MS,
): Promise<ClipboardImageResult> {
	const dest = clipboardTempPath();
	const variants = clipboardImageCommands(dest);
	let lastReason = "no image on the clipboard";
	for (const spec of variants) {
		let res: Awaited<ReturnType<typeof runClipboardCommand>>;
		try {
			res = await runClipboardCommand(spec, timeoutMs);
		} catch {
			continue;
		}
		if (res.code === 0) {
			// Windows/macOS helpers write the file themselves; the linux ones
			// stream the PNG to stdout instead.
			if (res.stdout.length > 0) {
				try {
					writeFileSync(dest, res.stdout);
				} catch (err: any) {
					return { ok: false, error: String(err?.message ?? err) };
				}
			}
			let size = 0;
			try {
				size = statSync(dest).size;
			} catch {
				size = 0;
			}
			if (size > 0) return { ok: true, path: dest };
			lastReason = "no image on the clipboard";
			continue;
		}
		if (res.code === TEXT_NOT_IMAGE_EXIT) {
			return { ok: false, error: "clipboard has text, not an image — use Ctrl+V" };
		}
		if (res.code === NO_IMAGE_EXIT) {
			lastReason = "no image on the clipboard";
			continue;
		}
		if (res.missing) continue; // this platform tool is not installed
		const detail = oneLine(res.stderr ?? "", 120);
		if (detail) lastReason = detail;
	}
	return { ok: false, error: lastReason };
}

/**
 * The per-platform commands that print the clipboard TEXT on stdout.
 *
 * Only consulted when the clipboard holds no image (see pasteClipboard). The
 * point is that Ctrl+V must not silently do nothing: many terminals never
 * forward Ctrl+V as a keystroke at all, and the ones that do (Windows Terminal
 * in raw mode) send a bare 0x16 with no bracketed-paste wrapper.
 *
 *  - win32: `Get-Clipboard -Raw` (UTF-8 forced on stdout, no STA needed).
 *  - darwin: `pbpaste`.
 *  - linux: `wl-paste` (Wayland) then `xclip -o` (X11).
 */
export function clipboardTextCommands(): string[][] {
	if (process.platform === "win32") {
		return [
			[
				"powershell.exe",
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw",
			],
		];
	}
	if (process.platform === "darwin") return [["pbpaste"]];
	return [
		["wl-paste", "--no-newline"],
		["xclip", "-selection", "clipboard", "-o"],
	];
}

/**
 * Read the clipboard as TEXT — the no-image half of Ctrl+V.
 *
 * Returns null when the clipboard holds no text (or the platform helper is
 * missing / failed), so the caller can say "no image on the clipboard".
 * Never throws.
 */
export async function readClipboardText(
	timeoutMs: number = CLIPBOARD_TIMEOUT_MS,
): Promise<string | null> {
	for (const cmd of clipboardTextCommands()) {
		let res: Awaited<ReturnType<typeof runClipboardCommand>>;
		try {
			res = await runClipboardCommand({ cmd }, timeoutMs);
		} catch {
			continue;
		}
		if (res.code !== 0) continue;
		let out = "";
		try {
			out = new TextDecoder().decode(res.stdout);
		} catch {
			continue;
		}
		// Get-Clipboard -Raw appends a line terminator that was never on the
		// clipboard: strip ONE trailing CRLF/LF so a copied `foo` pastes as
		// `foo`, not as `foo` plus a space.
		out = out.replace(/\r?\n$/, "");
		if (out.length > 0) return out;
	}
	return null;
}

/** Options for pasteClipboard / ctrlVPaste (all injectable, so it is testable). */
export interface PasteClipboardOptions {
	/** Override the banner timestamp source (defaults to Date.now()). */
	now?: () => number;
	/** Per-probe timeout passed to the clipboard helpers. */
	timeoutMs?: number;
	/** Replace the image probe (tests). */
	readImage?: () => Promise<ClipboardImageResult>;
	/** Replace the text probe (tests). */
	readText?: () => Promise<string | null>;
}

/**
 * Ctrl+V — the keyboard twin of /paste.
 *
 *  1. An image on the clipboard is queued exactly like /paste does it
 *     (queueImageAttachment owns the `attached <name> (N/4) — …` banner, so
 *     the two paths stay byte-identical).
 *  2. No image but text on the clipboard → the sanitized text is typed into
 *     the composer, so Ctrl+V keeps working as a plain paste.
 *  3. Neither → the error banner `paste: no image on the clipboard`.
 *
 * The caller shows the transient `reading the clipboard…` banner first: a
 * clipboard probe shells out to powershell.exe (~0.5-1.3s warm, longer cold),
 * so this is awaited off the key loop, never inside it.
 *
 * Returns true when the banner or the composer changed.
 */
export async function pasteClipboard(
	state: ClientState,
	opts: PasteClipboardOptions = {},
): Promise<boolean> {
	const now = () => (opts.now ? opts.now() : Date.now());
	let res: ClipboardImageResult;
	try {
		res = opts.readImage ? await opts.readImage() : await readClipboardImage(opts.timeoutMs);
	} catch (err: any) {
		res = { ok: false, error: String(err?.message ?? err) };
	}
	if (res && res.ok) {
		queueImageAttachment(state, res.path, now());
		return true;
	}
	// No image: a clipboard that holds text pastes as text instead of vanishing.
	// The probe's own error string is deliberately dropped — `no image on the
	// clipboard` is the same wording /paste ends up with, so both read alike.
	let text: string | null = null;
	try {
		text = opts.readText ? await opts.readText() : await readClipboardText(opts.timeoutMs);
	} catch {
		text = null;
	}
	if (typeof text === "string" && text.length > 0) {
		// Text from the clipboard lands AT the caret, exactly like a bracketed
		// paste or a keystroke. Long blocks collapse into `[Pasted text ~N lines]`.
		if (insertPastedText(state, text)) {
			// No banner: the text landing in the composer is its own feedback,
			// exactly like a bracketed paste that carries no image.
			state.banner = null;
			return true;
		}
	}
	setBanner(state, "error", "paste: no image on the clipboard", now());
	return true;
}

/**
 * Fire-and-forget Ctrl+V for the terminal loop: show the transient
 * `reading the clipboard…` banner, run pasteClipboard, call `done` so the
 * caller can redraw. Never throws, never blocks the key loop.
 */
export async function ctrlVPaste(
	state: ClientState,
	opts: PasteClipboardOptions & { done?: () => void; isExiting?: () => boolean } = {},
): Promise<boolean> {
	const now = () => (opts.now ? opts.now() : Date.now());
	const alive = () => !(opts.isExiting ? opts.isExiting() : false);
	setBanner(state, "info", READING_CLIPBOARD_BANNER, now());
	let changed = false;
	try {
		changed = await pasteClipboard(state, opts);
		// The TUI may have exited while powershell.exe was answering: do not
		// write into a state nobody will ever render.
		if (!alive()) return false;
	} catch (err: any) {
		if (alive()) setBanner(state, "error", `paste: ${String(err?.message ?? err)}`, now());
		return false;
	} finally {
		try {
			opts.done?.();
		} catch {
			// ignore
		}
	}
	return changed;
}

// ---------------------------------------------------------------------------
// Slash commands / input submission
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (typeof err === "string") return err;
	try {
		return JSON.stringify(err);
	} catch {
		return String(err);
	}
}

/** True when `daemon` (version string from ping) is OLDER than `cli` (this CLI's VERSION). */
function isOlderVersion(daemon: string, cli: string): boolean {
	const a = parseSemver(daemon);
	const b = parseSemver(cli);
	if (!a || !b) return false;
	return compareSemver(a, b) < 0;
}

/**
 * A daemon older than this CLI answers "Unknown RPC method: X" — e.g. after a
 * self-update that could not stop a busy daemon. Rewrite that failure into
 * something actionable and remember the stale-daemon condition. Returns false
 * (caller keeps its own message) for every other error.
 */
function warnStaleDaemonRpc(
	state: ClientState,
	what: string,
	method: string,
	err: unknown,
	ts: number,
): boolean {
	const detail = errorMessage(err);
	if (!/unknown rpc method/i.test(detail)) return false;
	state.daemonOutdated = true;
	setBanner(
		state,
		"error",
		`${what}: the running daemon is older than this CLI (v${VERSION}) and has no ${method} — restart inception to enable it`,
		ts,
	);
	return true;
}

function setBanner(state: ClientState, level: "info" | "error", text: string, ts: number): void {
	state.banner = { level, text, ts };
}

/** A finite number from an RPC result, or `fallback` (undefined/garbage-safe). */
function finiteOr(v: unknown, fallback: number): number {
	const n = typeof v === "number" ? v : Number(v);
	return Number.isFinite(n) ? n : fallback;
}

/**
 * After a successful /compact the agent's cached context use is stale: the
 * model-facing history just shrank. Scale the snapshot fields the title-row
 * gauge reads (contextTokens / contextPercent) when they are present.
 *
 * Which agent? In order of authority:
 *   1. `res.agentId` — the runtime's own id (it always sends one; the primary path);
 *   2. the /compact argument, resolved by id or name (the user's intent);
 *   3. `res.agent` — the NAME the runtime reported. This is the fallback that
 *      keeps the gauge honest if a reply ever arrives with a name but no id;
 *      without it such a reply would refresh nothing and the gauge would sit
 *      on a stale percentage until the next snapshot.
 * Nothing is invented: no resolvable agent → no write; an agent without a
 * contextLimit keeps no percentage.
 *
 * The fields are not on AgentSnapshot in src/types.ts (the runtime attaches
 * them through a cast), so they are read and written through this local view.
 */
function applyCompactedContext(state: ClientState, res: any, arg: string): void {
	const after = typeof res?.after === "number" && Number.isFinite(res.after) ? res.after : null;
	if (after === null) return;
	const reportedName = typeof res?.agent === "string" ? res.agent : "";
	const agent =
		(typeof res?.agentId === "string" && res.agentId ? state.agents?.[res.agentId] : undefined) ??
		(arg ? findAgentByName(state, arg) : null) ??
		(reportedName ? findAgentByName(state, reportedName) : null) ??
		undefined;
	if (!agent) return;
	const widened = agent as AgentSnapshot & {
		contextTokens?: number;
		contextLimit?: number;
		contextPercent?: number;
	};
	widened.contextTokens = after;
	const limit = widened.contextLimit;
	if (typeof limit === "number" && Number.isFinite(limit) && limit > 0) {
		widened.contextPercent = Math.round((after / limit) * 1000) / 10;
	}
}

function extractMax(res: any, fallback: number): number {
	if (typeof res === "number" && Number.isFinite(res)) return Math.max(0, Math.floor(res));
	if (res && typeof res === "object") {
		if (typeof res.max === "number" && Number.isFinite(res.max)) return Math.max(0, Math.floor(res.max));
		if (typeof res.maxAgents === "number" && Number.isFinite(res.maxAgents)) {
			return Math.max(0, Math.floor(res.maxAgents));
		}
		if (res.slots && typeof res.slots.max === "number") return Math.max(0, Math.floor(res.slots.max));
	}
	return fallback;
}

/**
 * Recompute the slash-command palette from `state.input` (preserving the
 * selected command by name across filter changes). Call after any input edit.
 */
export function syncCommandPalette(state: ClientState): void {
	const previous = state.palette?.items?.[state.palette.selected]?.name;
	state.palette = buildPalette(state.input, previous);
}

/** Select a command by name in the palette (helper for tests/automation). */
export function selectPaletteCommand(state: ClientState, name: string): boolean {
	if (!state.palette) return false;
	const idx = state.palette.items.findIndex((it) => it.name === name);
	if (idx < 0) return false;
	state.palette = { ...state.palette, selected: idx };
	return true;
}

/**
 * Queue one image for the next prompt — the shared tail of /image and /paste.
 * Returns true when the image ended up queued (attached, or already attached).
 * Every outcome sets the banner, so callers do nothing else.
 */
export function queueImageAttachment(state: ClientState, imgPath: string, now: number): boolean {
	const cwd = state.session?.cwd || process.cwd();
	const queued = pendingAttachments(state);
	if (queued.some((q) => sameImage(q, imgPath, cwd))) {
		setBanner(
			state,
			"info",
			`already attached ${imageBaseName(imgPath)} (${queued.length}/${MAX_ATTACHMENTS})`,
			now,
		);
		return true;
	}
	if (queued.length >= MAX_ATTACHMENTS) {
		setBanner(state, "error", `image: max ${MAX_ATTACHMENTS} attachments per message`, now);
		return false;
	}
	const checked = checkImagePath(imgPath, cwd);
	if (!checked.ok) {
		setBanner(state, "error", `image: ${checked.reason}`, now);
		return false;
	}
	state.attachments = [...queued, checked.path];
	// OpenCode-style composer: every queued image is represented inline in the
	// prompt input as `[Pasted image]` (at the caret). On submit the token is
	// stripped from the text and the path rides in params.images.
	insertComposerToken(state, PASTED_IMAGE_TOKEN);
	setBanner(
		state,
		"info",
		`attached ${imageBaseName(checked.path)} (${state.attachments.length}/${MAX_ATTACHMENTS}) — it will be sent with your next message`,
		now,
	);
	return true;
}

/**
 * If a bracketed paste is exactly one existing image file path, queue it as an
 * attachment (same banner as /image) and return true, so the caller does not
 * also type the path into the input. Returns false for everything else — the
 * caller then appends the paste as usual.
 *
 * Safety comes from checkImagePath: the text has to be an image extension that
 * actually stat()s to a regular file under 5 MB. Prose, several paths, or a
 * non-image file all fail that check and keep the plain append behaviour.
 */
export function tryAttachPastedImage(state: ClientState, pasted: string, now: number): boolean {
	let text = String(pasted ?? "").trim();
	if (!text) return false;
	// Explorer's "Copy as path" wraps the path in double quotes.
	if (text.length > 2 && text.startsWith('"') && text.endsWith('"')) text = text.slice(1, -1).trim();
	const cwd = state.session?.cwd || process.cwd();
	if (!checkImagePath(text, cwd).ok) return false;
	// queueImageAttachment sets the banner either way; when it refuses (the
	// 4-image cap) fall through so the text still lands in the input.
	return queueImageAttachment(state, text, now);
}

/**
 * Handle a line starting with "/" if it matches a known local command.
 * Returns true when handled locally, false when the caller should send it as a
 * normal prompt (unknown slash commands are treated as prompt text).
 */
export async function dispatchSlashCommand(ctx: DispatchContext, rawLine: string): Promise<boolean> {
	const line = rawLine.trim();
	if (!line.startsWith("/")) return false;
	const match = /^\/([A-Za-z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(line);
	if (!match) return false;
	const name = match[1].toLowerCase();
	const arg = (match[2] ?? "").trim();
	const { state, client, sessionId } = ctx;
	const now = () => (ctx.now ? ctx.now() : Date.now());

	switch (name) {
		case "maxagents": {
			if (!arg) {
				try {
					const res = await client.call("maxagents.get");
					const max = extractMax(res, state.maxAgents);
					state.maxAgents = max;
					state.slots = { ...state.slots, max };
					setBanner(state, "info", `max agents: ${max}`, now());
				} catch (err) {
					setBanner(state, "error", `maxagents: ${errorMessage(err)}`, now());
				}
				return true;
			}
			if (!/^\d+$/.test(arg)) {
				setBanner(state, "error", `Usage: /maxagents [N] (N is a non-negative integer)`, now());
				return true;
			}
			const n = Number.parseInt(arg, 10);
			if (!Number.isFinite(n) || n < 0) {
				setBanner(state, "error", `Usage: /maxagents [N] (N is a non-negative integer)`, now());
				return true;
			}
			try {
				const res = await client.call("maxagents.set", { max: n });
				if (res && typeof res === "object" && (res.ok === false || res.error)) {
					setBanner(state, "error", `maxagents: ${res.error ?? "failed"}`, now());
					return true;
				}
				const max = extractMax(res, n);
				state.maxAgents = max;
				state.slots = { ...state.slots, max };
				setBanner(state, "info", `max agents set to ${max}`, now());
			} catch (err) {
				setBanner(state, "error", `maxagents: ${errorMessage(err)}`, now());
			}
			return true;
		}

		case "help": {
			setBanner(state, "info", HELP_TEXT, now());
			return true;
		}

		case "cleanup": {
			try {
				const res: any = await client.call("wire.clear", { sessionId });
				if (res && typeof res === "object" && (res.ok === false || res.error)) {
					setBanner(state, "error", `cleanup: ${res.error ?? "failed"}`, now());
					return true;
				}
				// The runtime emits no event carrying the wire, so reset the local
				// round-table view here: wire history plus the derived talking-peer
				// links (both keyed off the same messages).
				state.wire = [];
				state.links = {};
				setBanner(state, "info", `cleared the round table (${res?.cleared ?? 0} messages)`, now());
			} catch (err) {
				if (!warnStaleDaemonRpc(state, "cleanup", "wire.clear", err, now())) {
					setBanner(state, "error", `cleanup: ${errorMessage(err)}`, now());
				}
			}
			return true;
		}

		case "compact": {
			// /compact summarises the model-facing history of one agent (no argument →
			// the session's root agent) so the next turns fit the context window
			// again. It never falls through to a prompt: whatever the RPC says, the
			// answer is a banner. The transcript pane is left alone — the runtime
			// logs its own info entry for the compaction and the pane shows that.
			try {
				const res: any = await client.call(
					"agent.compact",
					arg ? { sessionId, agent: arg } : { sessionId },
				);
				if (res && typeof res === "object" && (res.ok === false || res.error)) {
					setBanner(state, "error", `compact: ${res.error ?? "failed"}`, now());
					return true;
				}
				const before = finiteOr(res?.before, 0);
				const after = finiteOr(res?.after, 0);
				const msgsBefore = finiteOr(res?.messagesBefore, 0);
				const msgsAfter = finiteOr(res?.messagesAfter, 0);
				const saved = before > 0 ? Math.round((1 - after / before) * 100) : 0;
				const who = String(res?.agent ?? (arg || "TO"));
				setBanner(
					state,
					"info",
					`compacted ${who}: ${msgsBefore} → ${msgsAfter} messages, ${before} → ${after} tokens (saved ${saved}%)`,
					now(),
				);
				applyCompactedContext(state, res, arg);
			} catch (err) {
				if (!warnStaleDaemonRpc(state, "compact", "agent.compact", err, now())) {
					setBanner(state, "error", `compact: ${errorMessage(err)}`, now());
				}
			}
			return true;
		}

		case "cancel": {
			if (!arg) {
				setBanner(state, "error", "Usage: /cancel <name>", now());
				return true;
			}
			const agent = findAgentByName(state, arg);
			const target = agent ? agent.id : arg;
			try {
				const res = await client.call("agent.cancel", { sessionId, target });
				if (res && typeof res === "object" && (res.ok === false || res.error)) {
					setBanner(state, "error", `cancel ${arg}: ${res.error ?? "failed"}`, now());
				} else {
					const cancelled = Array.isArray(res?.cancelled) ? res.cancelled.join(", ") : "";
					setBanner(
						state,
						"info",
						cancelled ? `cancelled: ${cancelled}` : `cancel requested: ${agent?.name ?? arg}`,
						now(),
					);
				}
			} catch (err) {
				setBanner(state, "error", `cancel ${arg}: ${errorMessage(err)}`, now());
			}
			return true;
		}

		case "theme": {
			// `/theme` with no argument opens the picker dialog; `/theme <id>` is
			// the non-interactive form (applies + persists immediately).
			if (!arg) {
				state.themePicker = openThemePickerState(state.theme);
				// The dialog owns the keyboard, so the composer is reset exactly as
				// /models and /sessions do: no half-typed prompt behind the overlay.
				state.palette = null;
				state.input = "";
				state.inputCursor = undefined;
				state.pastedTexts = [];
				// Any stale banner would draw over/behind the dialog for its TTL.
				state.banner = null;
				return true;
			}
			if (!isValidThemeId(arg)) {
				// Unknown id: leave the live theme AND the config untouched.
				setBanner(
					state,
					"error",
					`unknown theme "${arg}" · try: ${themeIds().join(" ")}`,
					now(),
				);
				return true;
			}
			// Valid id: apply in-session and persist (case/space-insensitive).
			applyThemeChoice(state, arg, now());
			return true;
		}

		case "sessions": {
			try {
				const res = await client.call("session.list");
				const list: any[] = Array.isArray(res)
					? res
					: Array.isArray(res?.sessions)
						? res.sessions
						: [];
				if (list.length === 0) {
					setBanner(state, "info", "sessions: (none)", now());
					return true;
				}
				const shown = list.slice(0, 6).map((item: any) => {
					const sess = item?.session ?? item;
					const id = String(sess?.id ?? item?.id ?? "?");
					const title = String(sess?.title ?? item?.title ?? "").trim();
					const count = item?.agentCount ?? item?.agents ?? "";
					const running = item?.running ?? 0;
					const queued = item?.queued ?? 0;
					const label = id === sessionId ? `*${id}` : id;
					const stats = [
						title ? `"${title}"` : "",
						count !== "" ? `agents ${count}` : "",
						`running ${running}`,
						`queued ${queued}`,
					]
						.filter(Boolean)
						.join(" ");
					return `${label} ${stats}`.trim();
				});
				const more = list.length > shown.length ? ` · +${list.length - shown.length} more` : "";
				setBanner(state, "info", `sessions: ${shown.join(" · ")}${more}`, now());
				// The banner stays the one-line summary it always was; the picker is
				// the navigable overlay (Up/Down move, Enter attaches, Esc closes).
				openSessionPicker(state, list, sessionId);
			} catch (err) {
				setBanner(state, "error", `sessions: ${errorMessage(err)}`, now());
			}
			return true;
		}

		case "new": {
			// /new [title] - create a session, then attach this client to it.
			let createdId = "";
			try {
				const params: any = arg ? { title: arg } : {};
				const res: any = await client.call("session.create", params);
				const sess = res?.session ?? res;
				createdId = String(sess?.id ?? res?.sessionId ?? "");
				if (!createdId) throw new Error("session.create returned no session id");
			} catch (err) {
				setBanner(state, "error", `new: ${errorMessage(err)}`, now());
				return true;
			}
			if (await attachSession(ctx, createdId)) {
				const tabs = Array.isArray(state.tabs) ? state.tabs.slice() : [];
				if (!tabs.some((t) => t.id === createdId)) {
					tabs.push({ id: createdId, title: arg || createdId });
				}
				state.tabs = tabs;
			}
			return true;
		}

		case "version": {
			// /version is local only: no RPC, the number comes from src/version.ts.
			setBanner(state, "info", `INCEPTION ${VERSION}`, now());
			return true;
		}

		case "select": {
			if (!arg) {
				setBanner(state, "error", "Usage: /select <name>", now());
				return true;
			}
			const agent = findAgentByName(state, arg);
			if (!agent) {
				setBanner(state, "error", `no agent named ${arg}`, now());
				return true;
			}
			state.selectedAgentId = agent.id;
			state.toolCursor = undefined;
			state.scrollOffset = 0;
			setBanner(state, "info", `selected ${agent.name} [L${agent.layer}]`, now());
			return true;
		}

		case "model": {
			try {
				if (!arg) {
					const res: any = await client.call("model.get");
					applyModelInfo(state, res);
					const head = `model: ${res?.model || "(none)"} · provider: ${res?.provider || "(none)"}`;
					let tail: string;
					try {
						const listRes: any = await client.call("models.list");
						const list: string[] = Array.isArray(listRes?.models) ? listRes.models : [];
						const source = listRes?.source ?? "?";
						if (list.length === 0) {
							tail = `0 models (${source})`;
						} else {
							const shown = list.slice(0, 5).join(", ");
							const more = list.length > 5 ? ` … (+${list.length - 5} more)` : "";
							tail = `${list.length} models (${source}): ${shown}${more}`;
						}
					} catch (err) {
						const route = `${res?.baseUrl || "(no route)"} (${res?.source || "unknown"})`;
						tail = `${route} · models unavailable: ${errorMessage(err)}`;
					}
					setBanner(state, "info", `${head} · ${tail}`, now());
				} else {
					const res: any = await client.call("model.set", { model: arg });
					applyModelInfo(state, { ...res, model: res?.model ?? arg });
					const extra = res?.detected ? ` (auto-detected from ${res.detected} models)` : "";
					setBanner(
						state,
						"info",
						`model set to ${res?.model ?? arg}${res?.provider ? ` · provider ${res.provider}` : ""}${extra}`,
						now(),
					);
				}
			} catch (err) {
				setBanner(state, "error", `model: ${errorMessage(err)}`, now());
			}
			return true;
		}

		case "models": {
			// OpenCode-style model system: `/models` opens a searchable provider/
			// model picker dialog. It merges the provider catalog (configured and
			// active providers) with the live model list for the active route (or
			// the named provider filter).
			try {
				const params: any = {};
				if (arg) params.provider = arg;
				const [providersRes, listRes] = await Promise.all([
					Promise.resolve(client.call("providers.list")).catch(() => null),
					client.call("models.list", arg ? params : undefined),
				]);
				const pr: any = providersRes;
				const active =
					pr && typeof pr === "object" && !Array.isArray(pr) && pr.active && typeof pr.active === "object"
						? pr.active
						: null;
				if (active) applyModelInfo(state, active);
				else if (listRes && typeof listRes === "object" && typeof (listRes as any).provider === "string") {
					applyModelInfo(state, {
						provider: (listRes as any).provider,
						model: state.modelInfo?.model ?? "",
						source: (listRes as any).source,
					});
				}
				const items = buildModelCatalog({
					providersRes,
					modelsRes: listRes,
					active: active ?? {
						provider: state.modelInfo?.provider ?? "",
						model: state.modelInfo?.model ?? "",
						source: (listRes as any)?.source,
					},
					providerFilter: arg || null,
				});
				state.modelPicker = openModelPickerState(items);
				state.palette = null;
				state.input = "";
				state.inputCursor = undefined;
				state.pastedTexts = [];
				const warning = (listRes as any)?.warning;
				if (typeof warning === "string" && warning.trim()) {
					setBanner(state, "info", `models: ${warning}`, now());
				} else {
					state.banner = null;
				}
			} catch (err) {
				setBanner(state, "error", `models: ${errorMessage(err)}`, now());
			}
			return true;
		}

		case "providers": {
			try {
				const res: any = await client.call("providers.list");
				const active = res?.active;
				const names: string[] = Array.isArray(res?.providers) ? res.providers.map((p: any) => p.name) : [];
				setBanner(
					state,
					"info",
					active
						? `active: ${active.provider} · model ${active.model || "(none)"} · ${names.length} providers`
						: `no active provider · ${names.length} providers available (inception providers list)`,
					now(),
				);
			} catch (err) {
				setBanner(state, "error", `providers: ${errorMessage(err)}`, now());
			}
			return true;
		}

		case "image":
		case "img": {
			const queued = pendingAttachments(state);
			const cwd = state.session?.cwd || process.cwd();
			const sub = arg.toLowerCase();

			// No argument: report what is queued (and how to use the command).
			if (!arg) {
				setBanner(
					state,
					"info",
					queued.length === 0
						? "attachments (none) — usage: /image <path>"
						: `attachments (${queued.length}): ${queued.map(imageBaseName).join(", ")}`,
					now(),
				);
				return true;
			}

			// clear / remove / detach / "-": drop every queued image (and its inline tokens).
			if (sub === "clear" || sub === "-" || sub === "remove" || sub === "detach") {
				state.attachments = [];
				const stripped = stripPastedImageTokens(state.input);
				if (stripped !== state.input) {
					state.input = stripped;
					state.inputCursor = undefined;
				}
				setBanner(state, "info", "cleared attachments", now());
				return true;
			}

			// rm <path>: drop a single attachment.
			if (sub === "rm" || sub.startsWith("rm ")) {
				const target = arg.slice(2).trim();
				if (!target) {
					setBanner(state, "error", "image: usage: /image rm <path>", now());
					return true;
				}
				const idx = queued.findIndex(
					(q) => sameImage(q, target, cwd) || imageBaseName(q) === imageBaseName(target),
				);
				if (idx < 0) {
					setBanner(state, "error", `image: not attached: ${target}`, now());
					return true;
				}
				const dropped = queued[idx]!;
				queued.splice(idx, 1);
				state.attachments = queued;
				const nextInput = removeNthPastedImageToken(state.input, idx);
				if (nextInput !== state.input) {
					state.input = nextInput;
					state.inputCursor = undefined;
				}
				setBanner(
					state,
					"info",
					`removed ${imageBaseName(dropped)} (${queued.length}/${MAX_ATTACHMENTS})`,
					now(),
				);
				return true;
			}

			// Anything else is a path to attach. Duplicates are skipped, not stacked.
			// queueImageAttachment owns the validation and the banner wording, so
			// /image and /paste stay byte-identical.
			queueImageAttachment(state, arg, now());
			return true;
		}


		case "paste": {
			// /paste takes no arguments (any text after it is ignored) and never
			// falls through to a prompt: it either attaches a clipboard image or
			// explains, in the banner, why it could not.
			const res = await readClipboardImage();
			if (!res.ok) {
				setBanner(state, "error", `paste: ${res.error}`, now());
				return true;
			}
			queueImageAttachment(state, res.path, now());
			return true;
		}

		case "recall": {
			// R6: /recall <query> searches the session's lossless-RAG archive over
			// the daemon (`rag.search`). The reply carries the same formatted text
			// the `recall` tool sees; the banner shows the summary line.
			if (!arg) {
				setBanner(state, "error", "Usage: /recall <query>", now());
				return true;
			}
			try {
				const res: any = await client.call("rag.search", { sessionId, query: arg });
				if (res && typeof res === "object" && (res.ok === false || res.error)) {
					setBanner(state, "error", `recall: ${res.error ?? "failed"}`, now());
					return true;
				}
				let text: string = typeof res?.text === "string" ? String(res.text) : "";
				if (!text) {
					const hits = Array.isArray(res?.hits) ? res.hits.length : 0;
					const total = finiteOr(res?.total, 0);
					text = `recall: ${hits} of ${total} archived chunk${total === 1 ? "" : "s"} for "${arg}"`;
				}
				const oneLineText = text
					.split(/\r?\n/)
					.map((l) => l.trim())
					.filter(Boolean)
					.join(" · ");
				setBanner(state, "info", oneLineText.slice(0, 600), now());
			} catch (err) {
				if (!warnStaleDaemonRpc(state, "recall", "rag.search", err, now())) {
					setBanner(state, "error", `recall: ${errorMessage(err)}`, now());
				}
			}
			return true;
		}

		case "dictate": {
			// R7: /dictate is the slash-command twin of Ctrl+G. It opens the same
			// single listen window; the transcript lands at the caret. With
			// dictation off (the default) launchDictation is a pure no-op.
			launchDictation(ctx, { onDone: () => ctx.requestRedraw?.() });
			return true;
		}

		case "quit":
		case "exit": {
			ctx.requestExit?.();
			return true;
		}

		default:
			return false;
	}
}

/**
 * Submit an input line: run local slash commands or send it as a prompt to TO.
 * Returns true when the line requested the TUI to exit.
 */
export async function submitInput(ctx: DispatchContext, raw: string): Promise<boolean> {
	const state = ctx.state;
	const text = raw.replace(/\r\n?/g, "\n").trim();
	// Capture compressed paste entries before the composer reset below clears them.
	const pastedEntries = Array.isArray(state.pastedTexts) ? state.pastedTexts.slice() : [];
	state.input = "";
	state.inputCursor = undefined;
	state.palette = null;
	state.pastedTexts = [];
	// Images queued with /image ride along with the next prompt, and an
	// image-only prompt (no text) is allowed — so send when either is present.
	const attachments = pendingAttachments(state);
	if (!text && attachments.length === 0) return false;

	const now = () => (ctx.now ? ctx.now() : Date.now());
	let exitRequested = false;
	const wrapped: DispatchContext = ctx.requestExit
		? {
				...ctx,
				requestExit: () => {
					exitRequested = true;
					ctx.requestExit?.();
				},
			}
		: { ...ctx };

	if (text.startsWith("/")) {
		const handled = await dispatchSlashCommand(wrapped, text);
		if (handled) return exitRequested;
		// Anything starting with "/" is a command attempt, never a prompt to TO.
		const cmd = text.split(/\s+/)[0] || "/";
		setBanner(
			state,
			"error",
			`Unknown command ${cmd} — type / for the command list (message not sent)`,
			now(),
		);
		return false;
	}

	// Normal prompt → TO. Clear input, select TO, scroll to bottom.
	state.toolCursor = undefined;
	state.mapFocused = false;
	const rootId = state.session.rootAgentId;
	if (rootId && state.agents[rootId]) {
		state.selectedAgentId = rootId;
	} else if (!state.selectedAgentId || !state.agents[state.selectedAgentId]) {
		state.selectedAgentId = rootId;
	}
	state.scrollOffset = 0;

	// Expand compressed `[Pasted text ~N lines]` tokens back to their full text.
	// Inline `[Pasted image]` placeholders are stripped from the text (the actual
	// image paths travel in params.images); if the prompt was image-only the
	// runtime accepts empty text alongside the images.
	const surfaceText = attachments.length > 0 ? stripPastedImageTokens(text) : text;
	const displayText = surfaceText.replace(/\r\n?/g, "\n").trim();
	const promptText = expandPastedTexts(surfaceText, pastedEntries).replace(/\r\n?/g, "\n").trim();
	// Only include `images` when something is attached, so the no-attachment
	// RPC params stay byte-identical: { sessionId, text }. When a compressed
	// `[Pasted text ~N lines]` token expanded into a longer model prompt, pass
	// the compact display form too so the transcript logs the placeholder.
	const params: any = { sessionId: ctx.sessionId, text: promptText };
	if (displayText !== promptText) params.displayText = displayText;
	if (attachments.length > 0) params.images = [...attachments];

	try {
		const res: any = await ctx.client.call("session.prompt", params);
		if (res && typeof res === "object" && (res.ok === false || res.error)) {
			setBanner(state, "error", `prompt failed: ${res.error ?? "unknown error"}`, now());
		} else if (attachments.length > 0) {
			// Sent: the paths now live on the user log entry (rendered from
			// entry.images), so drop the queue. On failure they stay put so the
			// user does not have to re-attach.
			state.attachments = [];
		}
	} catch (err) {
		if (!warnStaleDaemonRpc(state, "prompt", "image attachments", err, now())) {
			setBanner(state, "error", `prompt failed: ${errorMessage(err)}`, now());
		}
	}
	return exitRequested;
}

// ---------------------------------------------------------------------------
// Terminal loop
// ---------------------------------------------------------------------------

/**
 * The prompt input in the form the CARET is indexed against: render.ts's
 * `cleanInput` — ANSI stripped, control chars dropped, `\t` expanded to two
 * spaces. `state.input` is normalised through it before every edit, so the
 * index can never drift against the string the renderer actually wraps.
 */
function caretChars(state: ClientState): string[] {
	return Array.from(cleanInput(state.input ?? ""));
}

/**
 * Where the caret really is: a CODEPOINT index into the cleaned input, clamped
 * to `[0, len]`. `inputCursor === undefined` means "at the end", so any state
 * that never touched the field reports `len` — the old append-only behaviour.
 */
export function inputCaretIndex(state: ClientState): number {
	const len = caretChars(state).length;
	const raw = state.inputCursor;
	if (typeof raw !== "number" || !Number.isFinite(raw)) return len;
	return Math.min(Math.max(0, Math.floor(raw)), len);
}

/**
 * Store the caret. A caret AT the end is stored as `undefined` so "typed up to
 * the end" and "never moved" are the same state (and every fixture that omits
 * the field renders exactly as before). Returns true when it moved.
 */
function writeCaret(state: ClientState, index: number, len: number): boolean {
	const clamped = Math.min(Math.max(0, Math.floor(index)), len);
	const next = clamped >= len ? undefined : clamped;
	if (state.inputCursor === next) return false;
	state.inputCursor = next;
	return true;
}

/** Put the caret at an absolute CODEPOINT index (clamped). Home passes 0. */
export function setInputCaret(state: ClientState, index: number): boolean {
	return writeCaret(state, index, caretChars(state).length);
}

/** Move the caret by `delta` codepoints: Left = -1, Right = +1. */
export function moveInputCaret(state: ClientState, delta: number): boolean {
	return writeCaret(state, inputCaretIndex(state) + delta, caretChars(state).length);
}

/**
 * Insert `text` AT the caret, advance the caret past it and resync the slash
 * palette. The ONE "put text into the prompt" entry point: a typed chunk, a
 * bracketed paste, clipboard text and dictation all go through it. Returns
 * false when there was nothing to insert.
 */
export function insertIntoInput(state: ClientState, text: string): boolean {
	if (!text) return false;
	const chars = caretChars(state);
	const at = inputCaretIndex(state);
	const insert = Array.from(text);
	chars.splice(at, 0, ...insert);
	state.input = chars.join("");
	writeCaret(state, at + insert.length, chars.length);
	syncCommandPalette(state);
	return true;
}

/**
 * Shift+Enter: insert a SOFT NEWLINE at the caret. Returns true when the input
 * changed (the caller repaints), false when nothing happened.
 *
 * NO-OP WHILE A DIALOG IS OPEN, deliberately: the model picker, the /theme
 * picker and the session picker all own the keyboard — they take a typed
 * query, not a multi-line prompt — so a newline there would either corrupt the
 * filter text or do nothing visible. Returning false (rather than falling
 * through to something else) also guarantees Shift+Enter can never SUBMIT:
 * this function only ever edits the composer.
 *
 * `state.input` carries the `\n` verbatim: render.ts's `wrapInputLines`
 * hard-breaks on "\n" and drops the newline itself (it is structure, not
 * content), and `cleanInput` leaves 0x0a alone, so the caret index stays in
 * step with what is drawn.
 */
export function insertSoftNewline(state: ClientState): boolean {
	if (state.modelPicker || state.themePicker || state.sessionPicker) return false;
	return insertIntoInput(state, "\n");
}

/** Backspace: delete the codepoint BEFORE the caret and step back. */
export function backspaceInput(state: ClientState): boolean {
	const chars = caretChars(state);
	const at = inputCaretIndex(state);
	if (at <= 0 || chars.length === 0) return false;
	chars.splice(at - 1, 1);
	state.input = chars.join("");
	writeCaret(state, at - 1, chars.length);
	syncCommandPalette(state);
	return true;
}

/** Delete: remove the codepoint AT the caret; the caret itself stays put. */
export function deleteInputAtCaret(state: ClientState): boolean {
	const chars = caretChars(state);
	const at = inputCaretIndex(state);
	if (at >= chars.length) return false;
	chars.splice(at, 1);
	state.input = chars.join("");
	writeCaret(state, at, chars.length);
	syncCommandPalette(state);
	return true;
}

/**
 * Start one dictation pass for the interactive TUI (the Ctrl+G key and the
 * `/dictate` slash command share this). Dictation is ON by default; with
 * `INCEPTION_DICTATION=off` `dictateIntoInput` returns before touching the
 * state, so this is a no-op and returns false. When a listen window opens it
 * returns true and the caller
 * repaints once the transcript has landed (or an error banner is set).
 */
export function launchDictation(
	ctx: DispatchContext,
	opts: { isExiting?: () => boolean; onDone?: () => void } = {},
): boolean {
	const state = ctx.state;
	const host = state as ClientState & DictationStateLike;
	if (host.dictating) return false;
	const now = () => (ctx.now ? ctx.now() : Date.now());
	void dictateIntoInput(host, {
		setBanner: (level, text) => setBanner(state, level, text, now()),
		clearBanner: () => {
			state.banner = null;
		},
		insert: (text) => {
			insertIntoInput(state, text);
		},
		isExiting: opts.isExiting,
		done: () => {
			host.dictating = false;
			try {
				opts.onDone?.();
			} catch {
				// a repaint failure must not surface from the listener callback
			}
		},
	});
	// dictateIntoInput sets `dictating` synchronously before its first await when
	// the kill switch is on; reading it back through a cast keeps TS from
	// assuming the earlier `if (host.dictating)` guard still narrows it to false.
	return Boolean((state as unknown as { dictating?: boolean }).dictating);
}

/** Sanitize bracketed-paste text for the single-line input. */
export function sanitizePaste(text: string): string {
	return stripAnsi(text)
		.replace(/\r\n?|\n/g, " ")
		.replace(/[\x00-\x1f\x7f]/g, (ch) => (ch === "\t" ? " " : ""));
}

/**
 * Insert a visible composer token (`[Pasted image]`, `[Pasted text ~N lines]`)
 * at the caret, adding a separating space when it lands next to non-space text
 * so tokens never glue onto words or onto each other.
 */
function insertComposerToken(state: ClientState, token: string): boolean {
	const chars = caretChars(state);
	const at = inputCaretIndex(state);
	const before = chars[at - 1];
	const after = chars[at];
	const prefix = before !== undefined && before !== " " && before !== "\n" ? " " : "";
	const suffix = after !== undefined && after !== " " && after !== "\n" ? " " : "";
	return insertIntoInput(state, prefix + token + suffix);
}

/**
 * OpenCode-style paste into the composer (shared by bracketed paste and the
 * Ctrl+V text fallback):
 *   - a LONG pasted block (>= PASTED_TEXT_MIN_LINES lines or >= PASTED_TEXT_MIN_CHARS
 *     chars) collapses to ONE inline `[Pasted text ~N lines]` token at the caret;
 *     the full text is kept in `state.pastedTexts` and expanded again on submit;
 *   - a short single-line paste keeps the old flattened sanitizePaste behaviour.
 * Returns true when the composer changed.
 */
export function insertPastedText(state: ClientState, raw: string): boolean {
	if (typeof raw !== "string" || raw.length === 0) return false;
	if (shouldCompressPastedText(raw)) {
		const lines = pastedTextLineCount(raw);
		const token = formatPastedTextToken(lines);
		const text = sanitizePastedBlock(raw);
		if (!insertComposerToken(state, token)) return false;
		const entries = Array.isArray(state.pastedTexts) ? state.pastedTexts : [];
		state.pastedTexts = [...entries, { token, text, lines }];
		return true;
	}
	const clean = sanitizePaste(raw);
	if (!clean) return false;
	return insertIntoInput(state, clean);
}

function fallbackFrame(err: unknown, width: number, height: number): string {
	const msg = ` INCEPTION · render error: ${errorMessage(err)}`;
	const lines: string[] = [];
	lines.push(padAnsi(msg, width));
	for (let i = 1; i < height; i++) lines.push(" ".repeat(width));
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Terminal graphics (sixel / kitty / iTerm2): capability + overlay
// ---------------------------------------------------------------------------

/**
 * Hard timeout for the capability probe. The terminal is asked once, at
 * startup, BEFORE the alt screen; the reply is read for at most this long and
 * then the probe closes itself. It can never hang the TUI.
 */
export const GRAPHICS_PROBE_TIMEOUT_MS = 120;

/**
 * The two capability queries in one write: DA1 (`CSI c` → attribute 4 = sixel)
 * and cell size (`CSI 16t` → `CSI 6;H;W t`). One write, because the reply is
 * read once and both parsers fish their own sequence out of the same buffer.
 */
export const GRAPHICS_PROBE_QUERIES = "\x1b[c\x1b[16t";

/** The resolved graphics capability the redraw loop paints with. */
export interface GraphicsOverlayCap {
	protocol: GraphicsProtocol;
	cell: { widthPx: number; heightPx: number };
}

/** No graphics: the text frame is byte-identical to the plain text TUI. */
export const NO_GRAPHICS_CAP: GraphicsOverlayCap = { protocol: "none", cell: { ...DEFAULT_CELL } };

/**
 * Signature of the map's pixel-overlay renderer, kept structural here so the TUI
 * does not depend on the pixel renderer's internals. The graphical stack
 * (`src/mapgfx.ts`) has been deleted; the type + `setMapOverlayRenderer` remain
 * as inert plumbing (tests import them) and the overlay is empty by default.
 */
export type MapOverlayRenderer = (
	state: ClientState,
	width: number,
	height: number,
	opts: { protocol: GraphicsProtocol; cell?: { widthPx: number; heightPx: number }; tick?: number },
) => string;

let overlayCap: GraphicsOverlayCap = NO_GRAPHICS_CAP;
let mapOverlayRenderer: MapOverlayRenderer | null = null;

/** The capability currently in force (diagnostics + tests). */
export function currentGraphicsCap(): GraphicsOverlayCap {
	return overlayCap;
}

/**
 * Install the capability the redraw loop paints with.
 *
 * The capability probe is the production caller; tests use it to exercise the
 * overlay path without a real TTY (the probe itself refuses to run on a
 * non-TTY — see probeGraphicsCapability). Anything that is not a known
 * protocol normalises to "none"; a non-positive / non-finite cell size falls
 * back to DEFAULT_CELL.
 */
export function setGraphicsCap(cap: Partial<GraphicsOverlayCap> | null | undefined): GraphicsOverlayCap {
	const protocol: GraphicsProtocol =
		cap?.protocol === "sixel" || cap?.protocol === "kitty" || cap?.protocol === "iterm2" ? cap.protocol : "none";
	const w = Math.floor(Number(cap?.cell?.widthPx));
	const h = Math.floor(Number(cap?.cell?.heightPx));
	overlayCap =
		protocol === "none"
			? { protocol: "none", cell: { ...DEFAULT_CELL } }
			: {
					protocol,
					cell: {
						widthPx: Number.isFinite(w) && w > 0 ? w : DEFAULT_CELL.widthPx,
						heightPx: Number.isFinite(h) && h > 0 ? h : DEFAULT_CELL.heightPx,
					},
				};
	return overlayCap;
}

/** Install (or clear, with null) the pixel-overlay renderer redraw() calls. */
export function setMapOverlayRenderer(fn: MapOverlayRenderer | null | undefined): void {
	mapOverlayRenderer = typeof fn === "function" ? fn : null;
}

/**
 * Effective graphics mode. PRECEDENCE: env > config > auto.
 *
 * `INCEPTION_GRAPHICS` (env) decides when it is set to anything meaningful;
 * otherwise the `graphics` config key does; otherwise "auto" — believe the
 * probe. So a config `graphics: false` does NOT beat `INCEPTION_GRAPHICS=1`,
 * and `INCEPTION_GRAPHICS=0` turns graphics off even when the config file says
 * `graphics: "force"`.
 */
export function resolveGraphicsMode(
	env: Record<string, string | undefined>,
	configGraphics?: unknown,
): GraphicsMode {
	const fromEnv = graphicsEnabled(env);
	if (fromEnv !== "auto") return fromEnv;
	return configGraphicsMode(configGraphics);
}

/** The slice of a stdin stream the capability probe touches. */
export interface GraphicsProbeInput {
	readonly isTTY?: boolean;
	readonly isRaw?: boolean;
	on(event: "data", handler: (chunk: Buffer | string) => void): unknown;
	off(event: "data", handler: (chunk: Buffer | string) => void): unknown;
	setRawMode?(mode: boolean): unknown;
	resume?(): unknown;
	pause?(): unknown;
}

/** The slice of a stdout stream the capability probe touches. */
export interface GraphicsProbeOutput {
	readonly isTTY?: boolean;
	write(chunk: string): unknown;
}

export interface GraphicsProbeIO {
	stdin?: GraphicsProbeInput | null;
	stdout?: GraphicsProbeOutput | null;
	env?: Record<string, string | undefined>;
	timeoutMs?: number;
	/**
	 * Test seam: replaces the TTY round-trip. Resolves with the raw reply bytes
	 * the terminal would have sent ("" when it stays silent).
	 */
	query?: (payload: string, timeoutMs: number) => Promise<string>;
	/** Test seam: the `graphics` config value (skips reading config.json). */
	configGraphics?: unknown;
}

/**
 * Ask the terminal what it can draw, and resolve the protocol + cell size.
 *
 *  1. `INCEPTION_GRAPHICS=off` (env) or `graphics: "off"` (config) → "none",
 *     and the probe is SKIPPED: not a single query byte is written.
 *  2. NOT A TTY (stdin or stdout) → "none", probe skipped. Graphics are never
 *     enabled on a non-TTY, so a piped/redirected run cannot get DCS/APC
 *     garbage in its output.
 *  3. `INCEPTION_GRAPHICS=1` / `graphics: "force"` → the probe is skipped and
 *     detectGraphics()'s force path picks the protocol (sixel).
 *  4. Otherwise "auto": write DA1 + `CSI 16t` in ONE write, read the reply for
 *     at most `timeoutMs` (default 120 ms), then close. A terminal that never
 *     answers costs exactly that timeout and nothing else; an unparseable
 *     reply simply yields "none".
 *
 * MUST be awaited BEFORE the alt screen is entered: the query bytes go to the
 * primary screen and the reply bytes are read here directly off stdin, so they
 * can never leak into a frame (the TUI's key loop is not attached yet) nor
 * confuse the key decoder.
 */
export async function probeGraphicsCapability(io: GraphicsProbeIO = {}): Promise<GraphicsOverlayCap> {
	const env = io.env ?? (process.env as Record<string, string | undefined>);
	const stdin = io.stdin === undefined ? (process.stdin as unknown as GraphicsProbeInput) : io.stdin;
	const stdout = io.stdout === undefined ? (process.stdout as unknown as GraphicsProbeOutput) : io.stdout;
	const timeoutMs =
		typeof io.timeoutMs === "number" && io.timeoutMs >= 0 ? io.timeoutMs : GRAPHICS_PROBE_TIMEOUT_MS;

	const configGraphics = io.configGraphics === undefined ? readGraphicsConfig() : io.configGraphics;
	const mode = resolveGraphicsMode(env, configGraphics);
	if (mode === "off") return setGraphicsCap({ protocol: "none", cell: { ...DEFAULT_CELL } });

	// A real TTY is required for any graphics at all — unless the caller
	// injected its own query transport, which is by definition the TTY.
	if (!io.query && (!stdin?.isTTY || !stdout?.isTTY)) {
		return setGraphicsCap({ protocol: "none", cell: { ...DEFAULT_CELL } });
	}

	// Forced on: no probe. When the CONFIG forced it (env still "auto") hand
	// the detector a synthetic env override so it takes its documented force
	// path; forcing never downgrades a protocol that was actually detectable.
	const detectorEnv =
		mode === "force" && graphicsEnabled(env) === "auto" ? { ...env, [GRAPHICS_ENV]: "1" } : env;

	if (mode === "force") {
		const cap = detectGraphics(detectorEnv, "", "", "");
		return setGraphicsCap({ protocol: cap.protocol, cell: cap.cell ?? { ...DEFAULT_CELL } });
	}

	let reply = "";
	try {
		if (io.query) {
			reply = await io.query(GRAPHICS_PROBE_QUERIES, timeoutMs);
		} else if (stdin && stdout) {
			reply = await queryTerminalForCapability(stdin, stdout, GRAPHICS_PROBE_QUERIES, timeoutMs);
		}
	} catch {
		reply = "";
	}
	// ONE buffer holds both answers; parseDa1 and parseCellSize each fish their
	// own sequence out of it (both skip our own echoed query).
	const cap = detectGraphics(detectorEnv, reply, reply, "");
	return setGraphicsCap({ protocol: cap.protocol, cell: cap.cell ?? { ...DEFAULT_CELL } });
}

/**
 * Write the query and read the reply for at most `timeoutMs`.
 *
 * Guaranteed to: restore the raw-mode flag it changed, remove its `data`
 * listener, pause the stream, and resolve exactly once — even when the
 * terminal never answers or the stream throws. Raw mode is only enabled for
 * the duration so the reply is not echoed; runTui turns it on again for the
 * alt-screen session afterwards.
 */
function queryTerminalForCapability(
	stdin: GraphicsProbeInput,
	stdout: GraphicsProbeOutput,
	payload: string,
	timeoutMs: number,
): Promise<string> {
	return new Promise<string>((resolve) => {
		let buf = "";
		let settled = false;
		let rawChanged = false;
		let timer: ReturnType<typeof setTimeout> | null = null;

		const finish = () => {
			if (settled) return;
			settled = true;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			try {
				stdin.off("data", onData);
			} catch {
				// ignore
			}
			if (rawChanged) {
				try {
					stdin.setRawMode?.(false);
				} catch {
					// ignore
				}
			}
			try {
				stdin.pause?.();
			} catch {
				// ignore
			}
			resolve(buf);
		};

		const onData = (chunk: Buffer | string) => {
			buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			// Both answers are in: stop waiting instead of idling out the timeout.
			if (/\x1b\[(\??)[0-9;]+c/.test(buf) && /\x1b\[\d+;\d+;\d+t/.test(buf)) finish();
		};

		try {
			if (typeof stdin.setRawMode === "function" && !stdin.isRaw) {
				stdin.setRawMode(true);
				rawChanged = true;
			}
			stdin.on("data", onData);
			stdout.write(payload);
			try {
				stdin.resume?.();
			} catch {
				// ignore
			}
		} catch {
			finish();
			return;
		}
		// The hard stop: a silent terminal costs exactly `timeoutMs`, once.
		timer = setTimeout(finish, timeoutMs);
	});
}

/**
 * The graphics overlay for ONE frame: `CUP + encoded image`, or "" when
 * nothing must be drawn.
 *
 * Pure with respect to the TUI — it never touches stdout, never throws, and
 * its result is NEVER put into the text rows: the caller appends it to the
 * single frame write, AFTER the body (writing text erases image pixels, so the
 * image must come last; the payload is re-sent unchanged with every frame write
 * but is RE-ENCODED at most once per OVERLAY_MIN_REFRESH_MS — see frameTickPlan).
 */
export function graphicsOverlayFor(
	state: ClientState,
	width: number,
	height: number,
	cap: GraphicsOverlayCap | null | undefined = overlayCap,
	opts: { tick?: number; render?: MapOverlayRenderer | null } = {},
): string {
	const c = cap ?? NO_GRAPHICS_CAP;
	if (c.protocol === "none") return "";
	const render = opts.render === undefined ? mapOverlayRenderer : opts.render;
	if (typeof render !== "function") return "";
	try {
		const out = render(state, width, height, {
			protocol: c.protocol,
			cell: { ...c.cell },
			tick: opts.tick,
		});
		return typeof out === "string" ? out : "";
	} catch {
		// Same spirit as fallbackFrame(): a broken overlay must never cost the
		// user the text frame.
		return "";
	}
}

// ---------------------------------------------------------------------------
// Redraw-loop contract: idle detection + frame diffing
// ---------------------------------------------------------------------------

/** What the last successful write actually put on screen. */
export interface FrameWriteState {
	/** The height-padded text body: `lines.join("\r\n")`, no escapes. */
	body: string;
	/** The overlay written AFTER the body ("" when graphics are off). */
	overlay: string;
	width: number;
	height: number;
}

/**
 * What one redraw pass has to do, decided BEFORE any string is built.
 *
 * `reencodeOverlay` is the expensive half — building the sixel / kitty /
 * iTerm2 image costs up to ~270 ms on a big session and is the one thing that
 * must not run on every 100 ms tick. `write` is what actually reaches stdout:
 * "none" (the frame is already on screen), "overlay" (only the image — the
 * text is already there), or "full" (clear/home + body + image).
 */
export interface FrameTickPlan {
	/** Call the overlay renderer again (it is time-throttled). */
	reencodeOverlay: boolean;
	/** What to write, if anything. */
	write: "none" | "overlay" | "full";
}

/**
 * The pure per-frame decision of the redraw loop.
 *
 *  - `clearFirst`, no previous write, or a changed terminal size -> a FULL
 *    write and a fresh image: the screen cannot be trusted to hold anything,
 *    and the image geometry itself depends on the size.
 *  - a changed body -> a FULL write: writing text over the image erases its
 *    pixels, so the image payload must ride along in the same write. Whether
 *    it is RE-ENCODED is the cadence question below — until
 *    `OVERLAY_MIN_REFRESH_MS` has elapsed the previous payload is re-sent
 *    unchanged, which keeps the picture on screen for zero CPU.
 *  - an unchanged body -> the frame is already on screen: NOTHING is written,
 *    not even the escape prefix. When the cadence is due the image alone is
 *    re-encoded and re-sent (CUP + payload, no home, no body), so the picture
 *    still animates at ~4 fps on a text frame that is not moving.
 */
export function frameTickPlan(
	last: FrameWriteState | null | undefined,
	body: string,
	width: number,
	height: number,
	clearFirst = false,
	now = 0,
	lastOverlayAt = 0,
	overlayMinRefreshMs = OVERLAY_MIN_REFRESH_MS,
): FrameTickPlan {
	const sameSize = !!last && last.width === width && last.height === height;
	if (clearFirst || !last || !sameSize) {
		return { reencodeOverlay: true, write: "full" };
	}
	const due = now - lastOverlayAt >= overlayMinRefreshMs;
	if (last.body !== body) return { reencodeOverlay: due, write: "full" };
	if (!due) return { reencodeOverlay: false, write: "none" };
	return { reencodeOverlay: true, write: "overlay" };
}

export async function runTui(opts: TuiOptions): Promise<void> {
	const { sessionId, client, initial } = opts;
	const state = createClientState(initial);
	const clientConnected = (client as any)?.connected;
	state.connected = typeof clientConnected === "boolean" ? clientConnected : true;
	// Boot in the user's persisted palette: a missing/corrupt config.json falls
	// back to the default theme, so the first frame is never undefined.
	seedThemeFromConfig(state);

	const parser = new KeyParser();
	const decoder = new StringDecoder("utf8");
	const stdin = process.stdin;
	const stdout = process.stdout;
	const stdinAny = stdin as any;
	const stdoutAny = stdout as any;

	let exiting = false;
	// Re-entrancy guard for Ctrl+V: a clipboard probe shells out to
	// powershell.exe and takes ~0.5-1.3s, so a double tap must not attach the
	// same image twice or interleave two `reading the clipboard…` banners.
	let pasting = false;
	// Dictation (Ctrl+G) state rides on the client state: `dictating` is true
	// while a listen window is open, and Esc cancels it before anything else.
	const dictState = state as ClientState & DictationStateLike;
	// Double-Esc detector state (see escInterruptStep).
	let escState: EscInterruptState = { lastEscAt: null };
	let restored = false;
	let screenActive = false;
	let resolveDone!: () => void;
	const done = new Promise<void>((resolve) => {
		resolveDone = resolve;
	});

	let timer: ReturnType<typeof setInterval> | null = null;
	let escTimer: ReturnType<typeof setTimeout> | null = null;
	let unsubscribe: (() => void) | null = null;
	const signalHandlers: Array<[string, () => void]> = [];

	const termSize = () => {
		const cols = Number(stdoutAny.columns);
		const rows = Number(stdoutAny.rows);
		const width = Math.max(20, Math.floor(Number.isFinite(cols) && cols > 0 ? cols : 80));
		const height = Math.max(6, Math.floor(Number.isFinite(rows) && rows > 0 ? rows : 24));
		return { width, height };
	};

	// What the last successful write put on screen, the wall-clock stamp of the
	// last overlay encode, and that encode's payload (re-emitted unchanged
	// beside a body write until the cadence expires — see frameTickPlan).
	let lastWrite: FrameWriteState | null = null;
	let lastOverlayAt = 0;
	let lastOverlay = "";
	/** Forget what is on screen: the next redraw must be a FULL one. */
	const resetFrameDiff = () => {
		lastWrite = null;
		lastOverlayAt = 0;
		lastOverlay = "";
	};

	const redraw = (clearFirst = false) => {
		if (exiting || restored) return;
		const { width, height } = termSize();
		let frame: string;
		try {
			frame = renderFrame(state, width, height);
		} catch (err) {
			frame = fallbackFrame(err, width, height);
		}
		const lines = String(frame ?? "").split("\n");
		if (lines.length > height) lines.length = height;
		while (lines.length < height) lines.push(" ".repeat(width));
		const body = lines.join("\r\n");

		// Frame diffing + overlay cadence (see frameTickPlan): the text body is
		// re-rendered on every call, but a frame that is already on screen
		// costs ZERO bytes of output — and the encoded image, by far the most
		// expensive part of a frame (up to ~270 ms, ~15 KB), is only rebuilt
		// when it can actually be shown: on clearFirst, when the body changed,
		// or when OVERLAY_MIN_REFRESH_MS has elapsed.
		const plan = frameTickPlan(
			clearFirst ? null : lastWrite,
			body,
			width,
			height,
			clearFirst,
			Date.now(),
			lastOverlayAt,
		);
		if (plan.write === "none") return;

		// Terminal graphics overlay (sixel / kitty / iTerm2). It goes LAST and
		// inside the sync block: writing text over an image erases its pixels,
		// so the picture must be re-emitted after the body. It is never part of
		// the text rows, "" when graphics are off, and it never throws (see
		// graphicsOverlayFor) — a broken overlay cannot cost the user the text
		// frame. When the plan says the image may not be re-encoded yet, the
		// last payload is re-emitted unchanged: the text write must never leave
		// the map pane blank, and re-sending 15 KB is free next to building it.
		let overlay = lastOverlay;
		if (plan.reencodeOverlay) {
			overlay = graphicsOverlayFor(state, width, height, overlayCap, {
				tick: state.tick,
				render: mapOverlayRenderer,
			});
			lastOverlay = overlay;
			lastOverlayAt = Date.now();
		}
		try {
			// "overlay" = the body is already on screen and re-writing it would
			// only repaint identical text, so ONLY the CUP + image goes out (no
			// home, no body, no clear).
			stdout.write(
				plan.write === "overlay"
					? ANSI.syncOn + overlay + ANSI.syncOff
					: (clearFirst ? ANSI.clear : "") +
							ANSI.home +
							ANSI.syncOn +
							body +
							overlay +
							ANSI.syncOff,
			);
			lastWrite = { body, overlay, width, height };
		} catch {
			// Terminal went away; cleanup happens via signals/end. Nothing is
			// known to be on screen any more, so the next frame is a full one.
			lastWrite = null;
		}
	};

	const cleanup = () => {
		if (restored) {
			if (!exiting) {
				exiting = true;
				resolveDone();
			}
			return;
		}
		releaseKeepAwake();
		// Closing the screen mid-listen must close the microphone too.
		try {
			cancelDictation();
		} catch {
			// ignore
		}
		restored = true;
		exiting = true;
		// The screen is about to be torn down: never claim it still holds the
		// last frame (a later redraw, if any, must be a full one).
		resetFrameDiff();

		if (timer) {
			clearInterval(timer);
			timer = null;
		}
		if (escTimer) {
			clearTimeout(escTimer);
			escTimer = null;
		}
		try {
			unsubscribe?.();
		} catch {
			// ignore
		}
		unsubscribe = null;

		try {
			stdin.off("data", onData);
		} catch {
			// ignore
		}
		try {
			stdin.off("end", onEnd);
		} catch {
			// ignore
		}
		try {
			stdout.off("resize", onResize);
		} catch {
			// ignore
		}
		try {
			process.off("exit", onProcessExit);
		} catch {
			// ignore
		}
		for (const [sig, handler] of signalHandlers) {
			try {
				process.off(sig as any, handler as any);
			} catch {
				// ignore
			}
		}
		signalHandlers.length = 0;

		try {
			if (stdinAny.isTTY && typeof stdinAny.setRawMode === "function") {
				stdinAny.setRawMode(false);
			}
		} catch {
			// ignore
		}
		try {
			stdin.pause();
		} catch {
			// ignore
		}
		if (screenActive) {
			try {
				// The keyboard protocol goes back FIRST: kitty keeps a separate
				// flag stack per screen, so the pop has to happen while we are
				// still on the alternate screen we pushed it on.
				stdout.write(
					TUI_RESTORE_KEYBOARD_SEQUENCE +
						ANSI.bracketedPasteOff +
						ANSI.showCursor +
						ANSI.altScreenOff +
						ANSI.reset,
				);
			} catch {
				// ignore
			}
			screenActive = false;
		}
		try {
			(client as any)?.close?.();
		} catch {
			// ignore
		}
		resolveDone();
	};

	const requestExit = () => {
		cleanup();
	};

	const ctx: DispatchContext = {
		state,
		client,
		sessionId,
		requestExit,
		requestRedraw: () => {
			if (!exiting) redraw();
		},
		now: () => Date.now(),
	};

	const pageLines = () => Math.max(1, Math.floor(termSize().height / 2));

	const processKeys = (keys: Key[]) => {
		let needsRedraw = false;
		for (const key of keys) {
			if (exiting) return;
			switch (key.type) {
				case "text": {
					if (state.mapFullscreen && (key.text === "+" || key.text === "=" || key.text === "-" || key.text === "0")) {
						const changed = key.text === "0"
							? adjustMapViewport(state, - (state.mapPanX ?? 0), - (state.mapPanY ?? 0), 1 - (state.mapZoom ?? 1))
							: adjustMapViewport(state, 0, 0, key.text === "-" ? -0.25 : 0.25);
						if (changed) needsRedraw = true;
						break;
					}
					if (state.modelPicker) {
						// The picker dialog owns typing: it edits the search query.
						state.modelPicker = appendModelPickerQuery(state.modelPicker, key.text);
						needsRedraw = true;
						break;
					}
					if (state.themePicker) {
						// Same contract for the /theme picker: typing filters the list.
						state.themePicker = appendThemePickerQuery(state.themePicker, key.text);
						needsRedraw = true;
						break;
					}
					// Typed text lands AT the caret: a mid-string caret splits the line.
					if (insertIntoInput(state, key.text)) needsRedraw = true;
					break;
				}
				case "paste": {
					const clean = sanitizePaste(key.text);
					if (!clean) break;
					if (state.modelPicker) {
						state.modelPicker = appendModelPickerQuery(state.modelPicker, clean);
						needsRedraw = true;
						break;
					}
					if (state.themePicker) {
						// A paste into the dialog filters too — never an attachment, never
						// a `[Pasted text]` token behind the overlay.
						state.themePicker = appendThemePickerQuery(state.themePicker, clean);
						needsRedraw = true;
						break;
					}
					// A bracketed paste whose entire payload is ONE existing image file
					// (a file copied in Explorer, or a path pasted on its own) becomes an
					// attachment instead of being typed into the composer: a path sitting
					// in the input would just be sent to TO as text. Everything else —
					// prose, several paths, a non-image file — keeps the plain append.
					if (tryAttachPastedImage(state, clean, ctx.now?.() ?? Date.now())) {
						needsRedraw = true;
						break;
					}
					// A pasted chunk lands at the caret too (it may be mid-line). Short
					// single-line pastes insert as text; long blocks collapse to a
					// `[Pasted text ~N lines]` token.
					if (insertPastedText(state, key.text)) needsRedraw = true;
					break;
				}
				case "backspace": {
					if (state.modelPicker) {
						state.modelPicker = backspaceModelPickerQuery(state.modelPicker);
						needsRedraw = true;
						break;
					}
					if (state.themePicker) {
						state.themePicker = backspaceThemePickerQuery(state.themePicker);
						needsRedraw = true;
						break;
					}
					// Deletes the codepoint BEFORE the caret, which may be mid-string.
					if (backspaceInput(state)) needsRedraw = true;
					break;
				}
				case "newline": {
					// Shift+Enter: a SOFT newline in the composer. It NEVER submits —
					// only the "enter" arm below does — and it is a no-op while a
					// dialog owns the keyboard (see insertSoftNewline).
					if (insertSoftNewline(state)) needsRedraw = true;
					break;
				}
				case "enter": {
					if (state.modelPicker) {
						const item = selectedModelItem(state.modelPicker);
						state.modelPicker = null;
						needsRedraw = true;
						if (item) {
							void selectModelFromPicker(ctx, item).then(() => {
								if (!exiting) redraw();
							});
						}
						break;
					}
					if (state.themePicker) {
						// Enter applies the highlighted theme, persists it, and closes the
						// dialog. An empty result (query matched nothing) closes only.
						const chosen = selectedThemeItem(state.themePicker);
						state.themePicker = null;
						needsRedraw = true;
						if (chosen) applyThemeChoice(state, chosen.id, ctx.now?.() ?? Date.now());
						break;
					}
					if (state.sessionPicker) {
						const pickId = sessionPickerEnter(state.sessionPicker);
						state.sessionPicker = sessionPickerEsc(state.sessionPicker);
						needsRedraw = true;
						if (pickId) {
							void attachSession(ctx, pickId).then(() => {
								if (!exiting) redraw();
							});
						}
						break;
					}
					const pal = state.palette;
					if (pal && pal.items.length > 0) {
						if (isExactSelectedCommand(state.input, pal)) {
							const line = state.input;
							state.input = "";
							state.inputCursor = undefined;
							state.palette = null;
							needsRedraw = true;
							void submitInput(ctx, line).then(() => {
								if (!exiting) redraw();
							});
						} else {
							// Autocomplete the partial command; a second Enter runs it.
							state.input = completePaletteSelection(state.input, pal);
							state.inputCursor = undefined;
							state.pastedTexts = [];
							syncCommandPalette(state);
							needsRedraw = true;
						}
						break;
					}
					const line = state.input;
					state.input = "";
					state.inputCursor = undefined;
					state.palette = null;
					needsRedraw = true;
					void submitInput(ctx, line).then(() => {
						if (!exiting) redraw();
					});
					break;
				}
				case "esc": {
					// A listen window is cancelled before anything else: Esc closes
					// the microphone and leaves the composer exactly as it was.
					if (cancelDictation(dictState) || dictState.dictating) {
						dictState.dictating = false;
						state.banner = null;
						needsRedraw = true;
						break;
					}
					if (state.modelPicker) {
						// Esc closes the model picker before anything behind it reacts.
						state.modelPicker = null;
						needsRedraw = true;
						break;
					}
					if (state.themePicker) {
						// Esc closes the theme picker and changes nothing: the live theme
						// and the saved config are left exactly as they were.
						state.themePicker = null;
						needsRedraw = true;
						break;
					}
					if (state.sessionPicker) {
						// Esc closes the /sessions picker before it can interrupt TO.
						state.sessionPicker = sessionPickerEsc(state.sessionPicker);
						needsRedraw = true;
						break;
					}
					if (state.toolCursor && !state.palette) {
						state.toolCursor = undefined;
						needsRedraw = true;
						break;
					}
					if (state.input.length > 0 || state.palette || (state.pastedTexts?.length ?? 0) > 0) {
						state.input = "";
						state.inputCursor = undefined;
						state.palette = null;
						state.pastedTexts = [];
						escState = { lastEscAt: null };
						needsRedraw = true;
						break;
					}
					// Two Esc presses inside ESC_INTERRUPT_WINDOW_MS interrupt TO's run.
					const step = escInterruptStep(escState, Date.now());
					escState = { lastEscAt: step.lastEscAt };
					if (step.interrupted) {
						void interruptToRun(ctx).then(() => {
							if (!exiting) redraw();
						});
					}
					break;
				}
				case "tab": {
					// Tab never cycles agents (or completes the palette) while a dialog
					// owns the keyboard.
					if (state.modelPicker || state.themePicker) break;
					const pal = state.palette;
					if (pal) {
						if (pal.items.length > 0) {
							state.input = completePaletteSelection(state.input, pal);
							state.inputCursor = undefined;
							state.pastedTexts = [];
							syncCommandPalette(state);
							needsRedraw = true;
						}
						break;
					}
					if (state.sessionPicker) break;
					if (key.shift) cycleAgent(state, -1);
					else switchPane(state);
					needsRedraw = true;
					break;
				}
				case "up": {
					if (state.mapFullscreen && adjustMapViewport(state, 0, -3)) { needsRedraw = true; break; }
					if (state.modelPicker) {
						state.modelPicker = moveModelPicker(state.modelPicker, -1);
						needsRedraw = true;
						break;
					}
					if (state.themePicker) {
						state.themePicker = moveThemePicker(state.themePicker, -1);
						needsRedraw = true;
						break;
					}
					if (state.sessionPicker) {
						state.sessionPicker = moveSessionPicker(state.sessionPicker, -1);
						needsRedraw = true;
						break;
					}
					const pal = state.palette;
					if (pal) {
						if (pal.items.length > 0) {
							state.palette = movePaletteSelection(pal, -1);
							needsRedraw = true;
						}
						break;
					}
					// The arrow keys scroll the CONVERSATION, never the agent
					// selection: Tab / Shift-Tab own that (see cycleAgent above).
					// scrollTranscript's sign convention: positive = back in time
					// (pgup passes +pageLines(), pgdn -pageLines()).
					if (navigatePane(state, -1)) needsRedraw = true;
					break;
				}
				case "down": {
					if (state.mapFullscreen && adjustMapViewport(state, 0, 3)) { needsRedraw = true; break; }
					if (state.modelPicker) {
						state.modelPicker = moveModelPicker(state.modelPicker, 1);
						needsRedraw = true;
						break;
					}
					if (state.themePicker) {
						state.themePicker = moveThemePicker(state.themePicker, 1);
						needsRedraw = true;
						break;
					}
					if (state.sessionPicker) {
						state.sessionPicker = moveSessionPicker(state.sessionPicker, 1);
						needsRedraw = true;
						break;
					}
					const pal = state.palette;
					if (pal) {
						if (pal.items.length > 0) {
							state.palette = movePaletteSelection(pal, 1);
							needsRedraw = true;
						}
						break;
					}
					if (navigatePane(state, 1)) needsRedraw = true;
					break;
				}
				case "pgup": {
					if (scrollTranscript(state, pageLines())) needsRedraw = true;
					break;
				}
				case "pgdn": {
					if (scrollTranscript(state, -pageLines())) needsRedraw = true;
					break;
				}
				case "left": {
					if (state.mapFullscreen && adjustMapViewport(state, -5)) { needsRedraw = true; break; }
					// Left / Right move the CARET inside the prompt: they never touch
					// the transcript (Up / Down own the scroll, see WHEEL_STEP_LINES)
					// and never switch agents (Tab owns that). While the /sessions
					// picker is open the composer is unreachable, so they are inert.
					if (state.sessionPicker || state.modelPicker || state.themePicker) break;
					if (moveInputCaret(state, -1)) needsRedraw = true;
					break;
				}
				case "right": {
					if (state.mapFullscreen && adjustMapViewport(state, 5)) { needsRedraw = true; break; }
					if (state.sessionPicker || state.modelPicker || state.themePicker) break;
					if (moveInputCaret(state, 1)) needsRedraw = true;
					break;
				}
				case "home": {
					if (state.sessionPicker || state.modelPicker || state.themePicker) break;
					if (setInputCaret(state, 0)) needsRedraw = true;
					break;
				}
				case "end": {
					if (state.sessionPicker || state.modelPicker || state.themePicker) break;
					// Clamped to the length, which stores "back at the end".
					if (setInputCaret(state, Number.MAX_SAFE_INTEGER)) needsRedraw = true;
					break;
				}
				case "delete": {
					if (state.sessionPicker || state.modelPicker || state.themePicker) break;
					if (deleteInputAtCaret(state)) needsRedraw = true;
					break;
				}
				case "ctrl": {
					if ((key.key === "e" || key.key === "b") && (state.modelPicker || state.themePicker || state.sessionPicker || state.palette)) break;
					if (key.key === "c") {
						cleanup();
						return;
					}
					if (key.key === "u") {
						if (state.modelPicker) {
							// Inside the picker dialog Ctrl+U clears the search query.
							state.modelPicker = setModelPickerQuery(state.modelPicker, "");
							needsRedraw = true;
						} else if (state.themePicker) {
							// Same for the /theme picker: Ctrl+U clears its filter.
							state.themePicker = setThemePickerQuery(state.themePicker, "");
							needsRedraw = true;
						} else {
							// Ctrl+U clears the whole composer: the typed text, the slash palette
							// and any attached images (the attachments line says so).
							const hadImages = pendingAttachments(state).length > 0;
							if (clearComposer(state)) {
								if (hadImages) setBanner(state, "info", "cleared attachments", ctx.now?.() ?? Date.now());
								needsRedraw = true;
							}
						}
					} else if (key.key === "l") {
						redraw(true);
					} else if (key.key === "b") {
						toggleMapVisibility(state);
						needsRedraw = true;
					} else if (key.key === "e") {
						if (inspectTool(state, 0)) needsRedraw = true;
					} else if (key.key === "t") {
						toggleCollapsed(state);
						needsRedraw = true;
					} else if (key.key === "a") {
						// Ctrl+A toggles the full-screen agent map.
						toggleMapFullscreen(state);
						needsRedraw = true;
					} else if (key.key === "n") {
						// Ctrl+N cycles to the next session tab (re-attaching to it).
						const nextTab = nextSessionTab(state, 1);
						if (nextTab) {
							needsRedraw = true;
							void attachSession(ctx, nextTab).then(() => {
								if (!exiting) redraw();
							});
						}
					} else if (key.key === "g") {
						// Ctrl+G is dictation: one listen window, the transcript lands
						// at the caret. Fire-and-forget (the engines are slow) and a
						// no-op when dictation is off (the default): dictateIntoInput
						// returns before setting any state, banner or child process.
						if (
							launchDictation(ctx, {
								isExiting: () => exiting,
								onDone: () => {
									if (!exiting) redraw();
								},
							})
						) {
							needsRedraw = true;
						}
					} else if (key.key === "v") {
						// Ctrl+V is /paste from the keyboard: attach the clipboard image,
						// or type the clipboard text when there is no image. The probe
						// is slow, so it runs detached and never blocks the key loop;
						// ctrlVPaste sets the transient `reading the clipboard…` banner
						// first and redraws when the result lands.
						if (!pasting) {
							pasting = true;
							needsRedraw = true;
							void ctrlVPaste(state, {
								now: () => ctx.now?.() ?? Date.now(),
								isExiting: () => exiting,
								done: () => {
									pasting = false;
									if (!exiting) redraw();
								},
							});
						}
					}
					break;
				}
			}
		}
		if (needsRedraw && !exiting) redraw();
	};

	const onData = (chunk: Buffer | string) => {
		if (exiting) return;
		if (escTimer) {
			clearTimeout(escTimer);
			escTimer = null;
		}
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		if (!text) return;
		const keys = parser.feed(text);
		if (keys.length > 0) processKeys(keys);
		if (!exiting && parser.hasPendingEscape) {
			escTimer = setTimeout(() => {
				escTimer = null;
				if (exiting) return;
				const flushed = parser.flush();
				if (flushed.length > 0) processKeys(flushed);
			}, ESC_FLUSH_MS);
		}
	};

	const onResize = () => {
		if (!exiting) redraw(true);
	};

	const onEnd = () => {
		cleanup();
	};

	const onProcessExit = () => {
		if (!restored) {
			// Last-resort restore; avoid resolving async work during exit.
			try {
				if (screenActive) {
					stdout.write(
						TUI_RESTORE_KEYBOARD_SEQUENCE +
							ANSI.bracketedPasteOff +
							ANSI.showCursor +
							ANSI.altScreenOff +
							ANSI.reset,
					);
					screenActive = false;
				}
			} catch {
				// ignore
			}
			try {
				if (stdinAny.isTTY && typeof stdinAny.setRawMode === "function") {
					stdinAny.setRawMode(false);
				}
			} catch {
				// ignore
			}
			releaseKeepAwake();
			restored = true;
		}
	};

	const signals: string[] = ["SIGINT", "SIGTERM", "SIGHUP"];
	if (process.platform === "win32") signals.push("SIGBREAK");
	for (const sig of signals) {
		const handler = () => {
			cleanup();
			if (process.platform === "win32") {
				process.exit(0);
				return;
			}
			try {
				process.kill(process.pid, sig as any);
			} catch {
				process.exit(1);
			}
		};
		try {
			process.on(sig as any, handler as any);
			signalHandlers.push([sig, handler]);
		} catch {
			// Some signals do not exist on every platform (e.g. SIGHUP on Windows).
		}
	}

	try {
		// Capability probe, BEFORE the alt screen: the query bytes belong to the
		// primary screen and the reply is read here off stdin while the key loop
		// is not attached yet, so neither can ever leak into a frame. Bounded by
		// GRAPHICS_PROBE_TIMEOUT_MS — a silent terminal costs 120 ms and nothing
		// more; a non-TTY (or graphics off) skips the probe entirely and writes
		// no query bytes. The pixel renderer is installed as the overlay source.
		await probeGraphicsCapability();
		// Keep the machine awake while the interactive TUI is up (R8). Acquired
		// AFTER the 120 ms probe so the probe window never overlaps a held
		// request, and BEFORE raw mode / alt screen so the first frame is covered.
		acquireKeepAwake();
		// No pixel-overlay renderer is installed: the graphical map stack
		// (`src/mapgfx.ts`) was deliberately deleted — the AGENT MAP pane (and the
		// full-screen map) is now the plain-CLI family tree from ./mapview, drawn
		// with text cells only. `setMapOverlayRenderer` stays exported (tests use
		// it, and the plumbing is harmless); with no renderer installed the
		// overlay string is empty.

		if (stdinAny.isTTY && typeof stdinAny.setRawMode === "function") {
			stdinAny.setRawMode(true);
		}
		if (stdoutAny.isTTY) {
			// The keyboard protocols are enabled in the SAME write as the alt
			// screen so a Shift+Enter pressed on the first frame is already
			// reported, and so they can never be left on without the matching
			// restore in cleanup()/onProcessExit.
			stdout.write(
				TUI_INIT_SEQUENCE +
					ANSI.altScreenOn +
					ANSI.hideCursor +
					ANSI.bracketedPasteOn +
					ANSI.clear +
					ANSI.home,
			);
			screenActive = true;
		}
		stdin.on("data", onData);
		stdin.on("end", onEnd);
		stdout.on("resize", onResize);
		process.on("exit", onProcessExit);
		try {
			stdin.resume();
		} catch {
			// ignore
		}
		if (typeof (client as any)?.onEvent === "function") {
			unsubscribe = client.onEvent((ev) => {
				if (exiting) return;
				applyEvent(state, ev);
			});
		}

		redraw(true);
		// OpenCode-style prompt bar: fetch the active provider/model once so the
		// bottom border shows the model badge from the first moments of the session
		// (silent + non-blocking; the TUI stays fully usable if the RPC fails).
		void refreshModelInfo(ctx);

		// A daemon older than this CLI means an update could not restart it (it was
		// busy): RPCs added since its build (wire.clear, session.prompt images, …)
		// fail. Ping once, non-blocking, and warn in the footer — never fatal.
		try {
			const pingClient = client as any;
			if (typeof pingClient?.call === "function") {
				void Promise.resolve(pingClient.call("ping", {}, 800))
					.then((ping: any) => {
						if (exiting) return;
						const dv = String(ping?.version ?? "").trim().replace(/^v/i, "");
						if (!dv || !isOlderVersion(dv, VERSION)) return;
						state.daemonOutdated = true;
						state.daemonVersion = dv;
						setBanner(
							state,
							"info",
							`daemon v${dv} is older than this CLI v${VERSION} — restart inception to enable new commands`,
							Date.now(),
						);
					})
					.catch(() => {
						// ping unsupported or unreachable — never fatal
					});
			}
		} catch {
			// ignore
		}

		let lastSize = termSize();
		timer = setInterval(() => {
			if (exiting) return;
			const now = Date.now();
			// state.tick is the animation clock every renderer derives its colours
			// from (render.ts / mapview.ts read it unconditionally: the cat face,
			// the ◆ heads, the orbit dots, a link's travelling packet, the error
			// status breathe — all of them keep running with every agent idle), so
			// it advances on EVERY tick exactly as before.
			state.tick += 1;
			pruneLinks(state, now);
			if (state.banner && now - state.banner.ts > BANNER_TTL_MS) {
				state.banner = null;
			}
			const conn = (client as any)?.connected;
			if (typeof conn === "boolean") state.connected = conn;
			// Resize fallback: Windows may not deliver stdout "resize" reliably.
			const size = termSize();
			if (size.width !== lastSize.width || size.height !== lastSize.height) {
				lastSize = size;
				resetFrameDiff();
				redraw(true);
				return;
			}
			// renderFrame still runs: the animations above mean the frame is never
			// provably static, so skipping the render would freeze them. What the
			// redraw does instead is DIFF: a frame whose bytes match what is
			// already on screen writes nothing at all, and the ~15 KB image is
			// only re-encoded every OVERLAY_MIN_REFRESH_MS.
			redraw();
		}, TICK_MS);
	} catch (err) {
		cleanup();
		throw err;
	}

	await done;
}

export { SLASH_COMMANDS };
