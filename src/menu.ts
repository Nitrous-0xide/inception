/**
 * Shared dialog/menu renderer for the INCEPTION TUI.
 *
 * Every overlay menu (`/models`, `/sessions`, `/theme`, …) draws the same
 * rounded dialog the model picker uses:
 *
 *   ╭─ Select theme ────────────────── search: mid ─╮
 *   │ ▸ ● midnight  Dark blue terminal             │   <- selected, bg(236)
 *   │   ○ daybreak  Light background               │
 *   │ openai                                       │   <- dim group heading
 *   │   gpt-4o      live                           │
 *   ╰─ ↑↓ select · Enter choose · Esc close    2/5 ─╯
 *
 * The module is PURE and DETERMINISTIC: no clock, no randomness, no I/O, no
 * globals. It depends only on `spec`, `width`, `rows` and `src/format.ts`.
 *
 * The visual grammar mirrors `renderModelPicker()` / `renderCommandPalette()`
 * in `src/render.ts` (title in the top border with the search slot in the
 * right fill, full-width `bg(236)` highlight on the selected row, dim hint and
 * an `N/M` counter in the bottom border). The helpers those functions use
 * (`composeBorder`, `boxContentRow`, `Seg`, `fitLine`, `fullWidthLine`) are
 * module-private there, so the small amount needed is re-implemented here on
 * top of the `src/format.ts` exports only.
 *
 * COLOURS: every palette index the dialog uses is resolved through
 * `resolveRoles(spec.roles)` (see `MenuRoles`). With no `roles`, the resolved
 * values are the legacy literals above, byte-for-byte. A caller that has a
 * theme passes its role bag (e.g. `stateRoles(state)` from `src/render.ts`) and
 * the whole dialog follows the active theme. This module deliberately does NOT
 * import `src/theme.ts` — `MenuRoles` is structurally assignable from
 * `ThemeRoles`, so there is no dependency in either direction.
 */

import {
	ANSI,
	bg,
	charWidth,
	fg,
	oneLine,
	plainWidth,
	strWidth,
	stripAnsi,
	truncatePlain,
} from "./format";
// Type-only: erased at compile time, so this adds NO runtime dependency and
// cannot form a cycle with src/theme.ts (which itself imports nothing).
import type { ThemeRoles } from "./theme";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface MenuItem {
	/** Primary label (left column). May already contain `provider/model` style text. */
	label: string;
	/** Optional right-hand hint / secondary text. */
	hint?: string;
	/** Optional group heading the row sits under (e.g. the provider name). */
	group?: string;
	/** Marks the currently active choice with `●`. */
	active?: boolean;
	/**
	 * Optional two-part label styling. Must equal the text before the LAST `/`
	 * of `label` (e.g. label `openai/gpt-4o`, labelAccent `openai`): that head is
	 * then rendered in the accent colour and the `/` in the faint colour while
	 * the tail keeps the normal label styling. Plain text is unchanged, so it is
	 * purely cosmetic. Ignored when it does not match the head of `label`.
	 */
	labelAccent?: string;
	/** Any caller payload; never rendered. */
	id?: string;
}

/**
 * Optional palette-index overrides for the dialog chrome.
 *
 * It extends `Partial<ThemeRoles>` from `src/theme.ts` (type-only import, so
 * there is no runtime dependency and no import cycle: `theme.ts` imports
 * nothing). Consequences:
 *
 *   - a full `ThemeRoles` — e.g. `stateRoles(state)` from `src/render.ts` — is
 *     assignable as-is, so one call themes the whole dialog;
 *   - any real role name is accepted and type-checked, so a rename in
 *     `src/theme.ts` breaks the build here instead of silently doing nothing.
 *
 * Which role drives which element (see `resolveRoles` for the defaults):
 *
 *   rule         border glyphs `╭ ╮ ╰ ╯ │ ─`, fill, padding rails
 *   accent       dialog title + the `N/M` counter  (`brand` accepted as fallback)
 *   accentSoft   bottom-border hint text + group heading rows
 *   faint        ` search… ` placeholder, unselected gutter, inactive dot column
 *   textDim      unselected row label; filled `search: <q>`
 *   muted        empty-list placeholder, hint text on an unselected row
 *   selectionFg  selected row label + its hint text
 *   selectionBg  full-width background of the selected row
 *   ok           `●` marker on an active row
 *
 * Roles the dialog has no element for (`user`, `assistant`, `warn`, `error`,
 * `info`, `text`, `layer`, `messageIn`, `messageOut`) are accepted and ignored.
 *
 * The `…Fg` fields after the blank comment are dialog PINS: the theme has no
 * role for these greys, so without them a themed dialog cannot reproduce
 * `renderModelPicker` byte-for-byte. Omit them and each falls back to the role
 * above, then to the legacy literal.
 */
export interface MenuRoles extends Partial<ThemeRoles> {
	/** Pin: bottom hint + group heading grey (default `accentSoft`, else 242). */
	hintFg?: number;
	/** Pin: hint text on the selected row (default `selectionFg`, else 252). */
	selectedHintFg?: number;
	/** Pin: the `▸ ` marker on the selected row (default `accent`, else 111). */
	gutterAccentFg?: number;
	/** Pin: `labelAccent` head on an unselected row (default `muted`, else 242). */
	labelAccentFg?: number;
	/** Pin: `labelAccent` head on the selected row (default `textDim`, else 245). */
	labelAccentSelectedFg?: number;
}

export interface MenuSpec {
	/** Title in the top border, e.g. "Sessions", "Select theme". */
	title: string;
	/** Rows, in display order. */
	items: MenuItem[];
	/** Index into `items` of the highlighted row (clamped by you). */
	selected: number;
	/** Search text shown in the top border; empty/undefined shows the dim ` search… ` placeholder. */
	query?: string;
	/** Bottom-border hint text; a sensible default when omitted. */
	hint?: string;
	/** Text shown when `items` is empty (default: a dim italic placeholder). */
	emptyText?: string;
	/**
	 * Whether the top border carries the search slot (default `true`). Set
	 * `false` for menus that cannot be filtered — the border is then exactly
	 * `╭─ <title> ──────╮`, like the command palette.
	 */
	searchable?: boolean;
	/** Optional palette-index overrides so the dialog follows the active theme. */
	roles?: MenuRoles;
}

/** The default bottom-border hint, exported so callers can extend it. */
export const DEFAULT_MENU_HINT = "↑↓ select · Enter choose · type to search · Esc close";

/**
 * Default hint for a dialog with NO search slot (`searchable: false`, no
 * `hint` given). `DEFAULT_MENU_HINT` promises "type to search", which would be a
 * lie when the caller has no query concept, so the slot-less variant drops it.
 */
export const DEFAULT_MENU_HINT_NOSEARCH = "↑↓ select · Enter choose · Esc close";

/** Compact hint used automatically on narrow dialogs (mirrors the model picker). */
const SHORT_MENU_HINT = "↑↓ · Enter · Esc";

/** Placeholder text for an empty list (styled dim + italic, like the model picker). */
const DEFAULT_EMPTY_TEXT = "nothing to show";

/** Below this dialog width the optional group headings are dropped first. */
const GROUP_MIN_WIDTH = 24;

/** At/above this dialog width the long default hint is used. */
const WIDE_HINT_WIDTH = 72;

// ---------------------------------------------------------------------------
// Role resolution
// ---------------------------------------------------------------------------

interface ResolvedRoles {
	rule: number;
	accent: number;
	faint: number;
	textDim: number;
	muted: number;
	selectionFg: number;
	selectionBg: number;
	ok: number;
	hintFg: number;
	selectedHintFg: number;
	gutterAccentFg: number;
	labelAccentFg: number;
	labelAccentSelectedFg: number;
}

function firstNumber(...values: Array<number | undefined>): number {
	for (const v of values) {
		if (typeof v === "number" && Number.isFinite(v)) return v;
	}
	return 0;
}

/**
 * Resolve the palette indices for this dialog. With no `roles` every value is
 * the legacy literal, so unthemed output is byte-identical to the model picker.
 *
 *   element                        role            no-roles default
 *   border glyphs + fill + rails   rule            238
 *   title, `N/M` counter           accent          110
 *   bottom hint, group headings    accentSoft      242 (hintFg pin)
 *   ` search… `, gutter, dots      faint           240
 *   selected `▸ ` marker           accent          111 (gutterAccentFg pin)
 *   filled `search: <q>`           textDim         255
 *   selected label                 selectionFg     231
 *   unselected label               textDim         255
 *   selected row background        selectionBg     236
 *   selected row hint              selectionFg     252 (selectedHintFg pin)
 *   unselected row hint            muted           244
 *   `●` active marker              ok              108
 *   empty placeholder              muted           244
 *   `labelAccent` head             muted / textDim 242 / 245
 */
function resolveRoles(roles?: MenuRoles | null): ResolvedRoles {
	const r = (roles && typeof roles === "object" ? roles : {}) as MenuRoles;
	const has = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v as number);
	return {
		rule: firstNumber(r.rule, 238),
		// `brand` is the theme's wordmark/accent; accept it when a caller supplies
		// only that one, but `accent` wins because it is the role theme.ts documents
		// as "dialog titles, selected labels".
		accent: firstNumber(r.accent, r.brand, 110),
		faint: firstNumber(r.faint, 240),
		textDim: firstNumber(r.textDim, 255),
		muted: firstNumber(r.muted, 244),
		selectionFg: firstNumber(r.selectionFg, 231),
		selectionBg: firstNumber(r.selectionBg, 236),
		ok: firstNumber(r.ok, 108),
		hintFg: firstNumber(r.hintFg, has(r.accentSoft) ? r.accentSoft : 242),
		selectedHintFg: firstNumber(r.selectedHintFg, has(r.selectionFg) ? r.selectionFg : 252),
		gutterAccentFg: firstNumber(r.gutterAccentFg, has(r.accent) ? r.accent : 111),
		labelAccentFg: firstNumber(r.labelAccentFg, has(r.muted) ? r.muted : 242),
		labelAccentSelectedFg: firstNumber(r.labelAccentSelectedFg, has(r.textDim) ? r.textDim : 245),
	};
}

// ---------------------------------------------------------------------------
// ANSI line composition (local re-implementation of render.ts internals)
// ---------------------------------------------------------------------------

const RESET = ANSI.reset;

/** Matches an ANSI escape sequence, used by `truncateStyled` (mirrors format.ts). */
const ANSI_RE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

interface Seg {
	text: string;
	codes: string[];
}

/** Strip control codes/ANSI so caller text cannot corrupt the dialog. */
function clean(s: unknown): string {
	return stripAnsi(String(s ?? ""))
		.replace(/\r\n?/g, " ")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

/** Join styled segments; `base` is re-applied after every reset so a background survives. */
function renderSegs(segs: Seg[], base = ""): string {
	let out = base;
	for (const s of segs) {
		if (!s.text) continue;
		out += s.codes.join("") + s.text + RESET + base;
	}
	return out;
}

function paint(text: string, codes: string[], base = ""): string {
	return codes.join("") + text + RESET + base;
}

/** ANSI-aware truncation to a display width (same shape as format.truncateAnsi). */
function truncateStyled(s: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (strWidth(s) <= width) return s;
	const ellW = plainWidth(ellipsis);
	if (width <= ellW) return ellipsis.slice(0, width);
	const limit = width - ellW;
	let out = "";
	let w = 0;
	let i = 0;
	while (i < s.length) {
		if (s[i] === "\x1b") {
			ANSI_RE.lastIndex = i;
			const m = ANSI_RE.exec(s);
			if (m && m.index === i) {
				out += m[0];
				i += m[0].length;
				continue;
			}
		}
		const cp = s.codePointAt(i)!;
		const cw = charWidth(cp);
		if (w + cw > limit) break;
		const ch = String.fromCodePoint(cp);
		out += ch;
		w += cw;
		i += ch.length;
	}
	return out + ellipsis;
}

/** Truncate/pad an ANSI string to exactly `width` columns and end with a reset. */
function fitLine(s: string, width: number): string {
	if (width <= 0) return "";
	const w = strWidth(s);
	if (w > width) {
		const t = truncateStyled(s, width);
		const tw = strWidth(t);
		return t + (tw < width ? " ".repeat(width - tw) : "") + RESET;
	}
	if (w === width) return s + RESET;
	return s + " ".repeat(width - w) + RESET;
}

/**
 * Compose one bordered line: leftCap + left + fill `─` + right + rightCap,
 * exactly W columns. The right side (title search slot / position counter) is
 * kept when content overflows; the left side is truncated instead.
 */
function composeBorder(
	leftSegs: Seg[],
	rightSegs: Seg[],
	W: number,
	leftCap: string,
	rightCap: string,
	rule: number,
): string {
	const inner = Math.max(0, W - 2);
	let left = renderSegs(leftSegs);
	let right = renderSegs(rightSegs);
	let lw = strWidth(left);
	let rw = strWidth(right);
	if (lw + rw + 1 > inner) {
		if (rw + 1 <= inner) {
			const keep = inner - rw - 1;
			left = keep > 0 ? truncateStyled(left, keep) : "";
			lw = strWidth(left);
		} else {
			left = "";
			lw = 0;
			right = inner > 1 ? truncateStyled(right, inner - 1) : "";
			rw = strWidth(right);
		}
	}
	const fillW = Math.max(0, inner - lw - rw);
	const fill = fillW > 0 ? paint("─".repeat(fillW), [fg(rule)]) : "";
	return fitLine(paint(leftCap, [fg(rule)]) + left + fill + right + paint(rightCap, [fg(rule)]), W);
}

/** Render segments and pad them out to the full W columns with the base colour. */
function fullWidthLine(segs: Seg[], base: string, W: number): string {
	if (W <= 0) return "";
	const rendered = renderSegs(segs, base);
	const w = strWidth(rendered);
	const padded = w < W ? rendered + " ".repeat(W - w) + RESET : rendered;
	return fitLine(padded, W);
}

/** One row inside the dialog's side borders (`│ ` … ` │`), padded to exact width W. */
function boxContentRow(segs: Seg[], base: string, W: number, rule: number): string {
	const innerW = Math.max(0, W - 4);
	let used = 0;
	const fitted: Seg[] = [];
	for (const s of segs) {
		const text = String(s?.text ?? "");
		if (!text) continue;
		const sw = plainWidth(text);
		if (used + sw <= innerW) {
			fitted.push({ text, codes: Array.isArray(s.codes) ? s.codes : [] });
			used += sw;
			continue;
		}
		const room = innerW - used;
		if (room > 0) {
			const t = truncatePlain(text, room);
			fitted.push({ text: t, codes: Array.isArray(s.codes) ? s.codes : [] });
			used += plainWidth(t);
		}
		break;
	}
	const pad = " ".repeat(Math.max(0, innerW - used));
	return fullWidthLine(
		[
			{ text: "│ ", codes: [fg(rule)] },
			...fitted,
			{ text: pad + " ", codes: [] },
			{ text: "│", codes: [fg(rule)] },
		],
		base,
		W,
	);
}

// ---------------------------------------------------------------------------
// Selection window (pure, exported for unit tests)
// ---------------------------------------------------------------------------

/** Pure: clamp a selection index into range for `itemCount` (0 when empty). */
export function clampMenuSelection(selected: number, itemCount: number): number {
	const n = Math.max(0, Math.floor(Number.isFinite(itemCount) ? itemCount : 0));
	if (n === 0) return 0;
	const cur = Math.trunc(Number.isFinite(selected) ? selected : 0);
	return Math.max(0, Math.min(n - 1, cur));
}

/**
 * Pure: which item indices are visible for this selection, and where the window
 * starts. The selection is centred (`selected - floor(itemRows / 2)`) and the
 * window is clamped to `[0, itemCount - itemRows]`, exactly like the model picker.
 */
export function menuWindow(
	itemCount: number,
	selected: number,
	itemRows: number,
): { start: number; end: number } {
	const n = Math.max(0, Math.floor(Number.isFinite(itemCount) ? itemCount : 0));
	const rows = Math.max(1, Math.floor(Number.isFinite(itemRows) ? itemRows : 1));
	if (n === 0) return { start: 0, end: 0 };
	const sel = clampMenuSelection(selected, n);
	const start = n <= rows ? 0 : Math.max(0, Math.min(n - rows, sel - Math.floor(rows / 2)));
	const end = Math.min(n, Math.min(rows, n) + start);
	return { start, end };
}

// ---------------------------------------------------------------------------
// Row planning (items + group headings share the itemRows budget)
// ---------------------------------------------------------------------------

type PlannedRow = { kind: "group"; text: string } | { kind: "item" };

/**
 * Lay out `itemRows` display rows starting at item `start`: an item row per
 * item, plus one dim heading row above the first item of each new group run.
 * The heading is skipped when it would displace the item itself.
 */
function planRows(
	items: MenuItem[],
	start: number,
	itemRows: number,
	showGroups: boolean,
): PlannedRow[] {
	const rows: PlannedRow[] = [];
	for (let i = start; i < items.length && rows.length < itemRows; i++) {
		const it = (items[i] ?? {}) as MenuItem;
		const group = showGroups ? clean(it.group ?? "").trim() : "";
		const prevGroup = showGroups && i > 0 ? clean(items[i - 1]?.group ?? "").trim() : "";
		if (group && group !== prevGroup && rows.length + 1 < itemRows) {
			rows.push({ kind: "group", text: group });
		}
		if (rows.length < itemRows) rows.push({ kind: "item" });
	}
	return rows;
}

/** Index of the item a planned row list points at (-1 for headings). */
function plannedItemIndexes(rows: PlannedRow[], start: number): number[] {
	const out: number[] = [];
	let next = start;
	for (const r of rows) {
		if (r.kind === "group") out.push(-1);
		else out.push(next++);
	}
	return out;
}

function showsSelection(rows: PlannedRow[], start: number, selected: number): boolean {
	return plannedItemIndexes(rows, start).includes(selected);
}

// ---------------------------------------------------------------------------
// Row builders
// ---------------------------------------------------------------------------

/**
 * The head of `label` that `labelAccent` asks to style, or "" when the request
 * does not apply (no accent, no `/`, or a mismatch with `label`'s own head).
 */
function labelAccentHead(label: string, labelAccent: unknown): string {
	const accent = typeof labelAccent === "string" ? clean(labelAccent) : "";
	if (!accent) return "";
	const cut = label.lastIndexOf("/");
	if (cut <= 0) return "";
	const head = label.slice(0, cut);
	return head === accent ? head : "";
}

/**
 * One item row: `▸ ● label  hint` / `  ● label  hint`.
 * The label always wins over the hint, and the hint is dropped (not truncated
 * to nothing) once the dialog gets too narrow to keep 8 label columns.
 */
function itemSegs(
	item: MenuItem,
	isSel: boolean,
	innerW: number,
	reserveDot: boolean,
	rr: ResolvedRoles,
): Seg[] {
	const segs: Seg[] = [];
	let used = 0;
	const push = (text: string, codes: string[]): void => {
		if (!text) return;
		segs.push({ text, codes });
		used += plainWidth(text);
	};

	// Selection gutter (2 cols) — dropped only when it would leave no room for a label.
	if (innerW >= 4) {
		push(isSel ? "▸ " : "  ", [
			ANSI.bold,
			fg(isSel ? rr.gutterAccentFg : rr.faint),
		]);
	}
	// Active dot column — reserved on every row when any visible row is active so
	// the labels stay aligned (same idea as the model picker's provider column).
	if (reserveDot && innerW - used >= 3) {
		push(item.active ? "● " : "  ", [ANSI.bold, fg(item.active ? rr.ok : rr.faint)]);
	}

	const label = clean(item.label ?? "");
	const hint = clean(item.hint ?? "");
	const remaining = Math.max(0, innerW - used);
	const labelW = plainWidth(label);
	const hintW = plainWidth(hint);
	let hintText = "";
	let labelBudget = remaining;
	if (hintW > 0) {
		const sep = 2;
		const room = remaining - sep - Math.min(labelW, 8);
		if (room >= 1) {
			hintText = truncatePlain(hint, Math.min(hintW, room));
			labelBudget = Math.max(0, remaining - sep - plainWidth(hintText));
		}
	}

	const labelShown = truncatePlain(label, labelBudget);
	const labelFg = isSel ? rr.selectionFg : rr.textDim;
	const head = labelAccentHead(label, item.labelAccent);
	// Cosmetic two-part styling: `provider` head dim, `/` faint, `model` bright.
	// It only re-styles text that truncation already kept, so the plain output
	// (and therefore the row width) is unchanged.
	if (head && labelShown.startsWith(`${head}/`) && labelShown.length > head.length + 1) {
		push(head, [fg(isSel ? rr.labelAccentSelectedFg : rr.labelAccentFg)]);
		push("/", [fg(rr.faint)]);
		push(labelShown.slice(head.length + 1), [ANSI.bold, fg(labelFg)]);
	} else {
		push(labelShown, [ANSI.bold, fg(labelFg)]);
	}
	if (hintText) {
		push("  ", []);
		push(hintText, [fg(isSel ? rr.selectedHintFg : rr.muted)]);
	}
	return segs;
}

/** One group heading row: a dim gutter label above the first row of a run. */
function groupSegs(group: string, innerW: number, rr: ResolvedRoles): Seg[] {
	const text = truncatePlain(group, Math.max(0, innerW - 2));
	if (!text) return [];
	return [
		{ text: "  ", codes: [] },
		{ text, codes: [fg(rr.hintFg)] },
	];
}

/** Task-list / model-picker-like "nothing here" placeholder row. */
function emptySegs(text: string, rr: ResolvedRoles): Seg[] {
	return [{ text: `  ${clean(text)}`, codes: [fg(rr.muted), ANSI.italic] }];
}

// ---------------------------------------------------------------------------
// renderMenu
// ---------------------------------------------------------------------------

/** Render one full menu dialog: exactly `rows` lines, each of display width `width`. */
export function renderMenu(spec: MenuSpec, width: number, rows: number): string[] {
	const W = Math.floor(Number.isFinite(width) ? width : 0);
	const R = Math.floor(Number.isFinite(rows) ? rows : 0);
	if (R <= 0) return [];
	if (W <= 0) return new Array(R).fill("");

	const items = Array.isArray(spec?.items) ? spec.items : [];
	const rr = resolveRoles(spec?.roles);

	// ---- top border: `╭─ <title> ────── search: <q> ─╮` ---------------------
	const titleText = clean(spec?.title ?? "");
	const titleSegs: Seg[] = [{ text: "─ ", codes: [fg(rr.rule)] }];
	if (titleText) {
		titleSegs.push({ text: titleText, codes: [ANSI.bold, fg(rr.accent)] });
		titleSegs.push({ text: " ", codes: [] });
	}
	const searchable = spec?.searchable !== false;
	const query = oneLine(clean(spec?.query ?? ""), 40).trim();
	const searchSegs: Seg[] = searchable
		? [
				{
					text: query ? ` search: ${query} ` : " search… ",
					codes: [fg(query ? rr.textDim : rr.faint)],
				},
				{ text: "─", codes: [fg(rr.rule)] },
			]
		: [];
	const titleW = titleSegs.reduce((a, s) => a + plainWidth(s.text), 0);
	const searchW = searchSegs.reduce((a, s) => a + plainWidth(s.text), 0);
	// On narrow panes keep the whole title and drop the search slot instead.
	const top = composeBorder(
		titleSegs,
		searchSegs.length > 0 && titleW + searchW + 1 <= W - 2 ? searchSegs : [],
		W,
		"╭",
		"╮",
		rr.rule,
	);

	// ---- body: exactly `itemRows` rows --------------------------------------
	const itemRows = Math.max(1, R - 2);
	const body: string[] = [];
	let selected = 0;

	if (items.length === 0) {
		const raw = clean(spec?.emptyText ?? "");
		const text = raw.trim() ? raw : DEFAULT_EMPTY_TEXT;
		body.push(boxContentRow(emptySegs(text, rr), "", W, rr.rule));
	} else {
		selected = clampMenuSelection(spec?.selected ?? 0, items.length);
		const innerW = Math.max(0, W - 4);
		const showGroups = W >= GROUP_MIN_WIDTH;
		let start = menuWindow(items.length, selected, itemRows).start;
		let plan = planRows(items, start, itemRows, showGroups);
		// Group headings cost rows: nudge the window forward until the selection is
		// on screen (the window stays contiguous, no row is skipped), and only when
		// that cannot work give up the headings themselves.
		while (!showsSelection(plan, start, selected) && start < selected) {
			start += 1;
			plan = planRows(items, start, itemRows, showGroups);
		}
		if (!showsSelection(plan, start, selected)) {
			start = selected;
			plan = planRows(items, start, itemRows, false);
		}

		const indexes = plannedItemIndexes(plan, start);
		const reserveDot = indexes.some(
			(i) => i >= 0 && (items[i] as MenuItem | undefined)?.active === true,
		);
		for (let k = 0; k < plan.length; k++) {
			const row = plan[k]!;
			const idx = indexes[k]!;
			if (row.kind === "group") {
				body.push(boxContentRow(groupSegs(row.text, innerW, rr), "", W, rr.rule));
				continue;
			}
			const it = (items[idx] ?? {}) as MenuItem;
			const isSel = idx === selected;
			body.push(
				boxContentRow(
					itemSegs(it, isSel, innerW, reserveDot, rr),
					isSel ? bg(rr.selectionBg) : "",
					W,
					rr.rule,
				),
			);
		}
	}
	while (body.length < itemRows) body.push(boxContentRow([], "", W, rr.rule));
	body.length = itemRows;

	// ---- bottom border: `╰─ <hint> ─────────── N/M ─╯` ----------------------
	const total = items.length;
	const pos = total ? `${selected + 1}/${total}` : "0/0";
	const customHint = clean(spec?.hint ?? "").trim();
	const defaultHint = searchable
		? W >= WIDE_HINT_WIDTH
			? DEFAULT_MENU_HINT
			: SHORT_MENU_HINT
		: W >= WIDE_HINT_WIDTH
			? DEFAULT_MENU_HINT_NOSEARCH
			: SHORT_MENU_HINT;
	const hintText = customHint || defaultHint;
	const hintSegs: Seg[] = [
		{ text: "─ ", codes: [fg(rr.rule)] },
		{ text: `${hintText} `, codes: [fg(rr.hintFg)] },
	];
	const countSegs: Seg[] = [
		{ text: ` ${pos} `, codes: [ANSI.bold, fg(rr.accent)] },
		{ text: "─", codes: [fg(rr.rule)] },
	];
	const bottom = composeBorder(hintSegs, countSegs, W, "╰", "╯", rr.rule);

	// ---- assemble: degenerate heights keep both borders ---------------------
	const lines = [top, ...body, bottom];
	if (lines.length > R) {
		if (R === 1) return [lines[0]!];
		if (R === 2) return [lines[0]!, lines[lines.length - 1]!];
		return lines.slice(0, R);
	}
	return lines;
}
