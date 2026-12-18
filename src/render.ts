/**
 * Pure, deterministic ANSI frame renderer for the INCEPTION TUI.
 *
 * `renderFrame(state, width, height)` returns exactly `height` lines
 * (`\n`-separated, no trailing newline). Every line has display width exactly
 * `width` (ANSI-aware) and ends with an SGR reset.
 *
 * Layout (wide terminals):
 *   header  : INCEPTION · session <id> · <title> · slots r/m · queued q · agents n
 *   body    : [ conversation pane (44%) ] │ [ AGENT TREE / LIVE LINKS / ROUND TABLE ]
 *   rule    : ─────
 *   input   : > <input>█
 *   footer  : key help + "send → TO" (or banner / disconnected state)
 *
 * Narrow terminals (< 30 cols) stack the tree pane above the conversation.
 * The renderer never reads the clock: animation is driven purely by
 * `state.tick`, so the same state renders the same frame.
 */

import type {
	AgentStatus,
	ClientState,
	LinkState,
	LogEntry,
	PendingStream,
	WireMessage,
} from "./types";
import {
	ANSI,
	bg,
	charWidth,
	fg,
	formatShortClock,
	oneLine,
	plainWidth,
	stripAnsi,
	strWidth,
	truncateAnsi,
	truncatePlain,
	wrapText,
} from "./format";
import { renderTreeRows, statusGlyph, statusLabel, type TreeRow } from "./tree";

// ---------------------------------------------------------------------------
// Palette & small helpers
// ---------------------------------------------------------------------------

const RESET = ANSI.reset;

/** 256-color palette per agent layer: L0 magenta, L1 cyan, L2 green, L3 yellow, L4 purple, L5+ blue. */
const LAYER_COLORS: readonly number[] = [213, 51, 114, 220, 141, 75];

function layerColor(layer: number): number {
	if (!Number.isFinite(layer) || layer < 0) return 245;
	return LAYER_COLORS[Math.floor(layer)] ?? 75;
}

function statusColor(status: AgentStatus): number {
	switch (status) {
		case "running":
			return 114;
		case "queued":
			return 220;
		case "error":
			return 203;
		case "cancelled":
			return 244;
		case "idle":
		default:
			return 245;
	}
}

/** Strip user/runtime text of control codes and ANSI escapes so it cannot corrupt the frame. */
function clean(s: unknown): string {
	return stripAnsi(String(s ?? ""))
		.replace(/\r\n?/g, " ")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

function cleanInput(s: unknown): string {
	return clean(s);
}

function mod(n: number, m: number): number {
	if (!Number.isFinite(n) || m <= 0) return 0;
	return ((Math.floor(n) % m) + m) % m;
}

/** Stable 32-bit FNV-1a hash, used to phase-offset animations per link. */
function hashStr(s: string): number {
	let h = 2166136261 >>> 0;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h >>> 0;
}

/** Longest suffix of `text` that fits in `maxW` display columns. */
function tailByWidth(text: string, maxW: number): string {
	if (maxW <= 0) return "";
	if (plainWidth(text) <= maxW) return text;
	const chars = [...text];
	const kept: string[] = [];
	let used = 0;
	for (let i = chars.length - 1; i >= 0; i--) {
		const ch = chars[i]!;
		const cw = charWidth(ch.codePointAt(0)!);
		if (used + cw > maxW) break;
		kept.push(ch);
		used += cw;
	}
	return kept.reverse().join("");
}

function prune(text: unknown, maxW: number): string {
	return truncatePlain(clean(text), Math.max(1, maxW));
}

/** HH:MM clock that never emits "NaN:NaN" for invalid/out-of-range timestamps. */
function safeClock(ts: number): string {
	return formatShortClock(Number.isFinite(ts) && Math.abs(ts) < 8.64e15 ? ts : 0);
}

// ---------------------------------------------------------------------------
// ANSI line composition
// ---------------------------------------------------------------------------

interface Seg {
	text: string;
	codes: string[];
}

/**
 * Join styled segments. After every reset, `base` is re-applied so a
 * background colour survives inner colour changes and full-width padding.
 */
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

/**
 * Truncate/pad an ANSI string to exactly `width` display columns and end with
 * a reset. Truncation uses an ellipsis via `truncateAnsi`.
 */
function fitLine(s: string, width: number): string {
	if (width <= 0) return "";
	const w = strWidth(s);
	if (w > width) {
		// `truncateAnsi` is display-width aware, but may leave a spare column when a
		// wide character cannot fit beside the ellipsis; pad that column back.
		const t = truncateAnsi(s, width);
		const tw = strWidth(t);
		return t + (tw < width ? " ".repeat(width - tw) : "") + RESET;
	}
	if (w === width) return s + RESET;
	return s + " ".repeat(width - w) + RESET;
}

/**
 * Place `left` and `right` on one line of width `w`.
 * When both do not fit: keep the whole left (leftFirst) or truncate left to
 * make room for the right. `right` is dropped if even that cannot fit.
 */
function twoSides(left: string, right: string, w: number, leftFirst: boolean): string {
	const lw = strWidth(left);
	const rw = strWidth(right);
	if (rw === 0) return left;
	if (lw + rw + 2 <= w) {
		return left + " ".repeat(w - lw - rw) + right;
	}
	if (leftFirst) return left;
	const avail = w - rw - 2;
	if (avail >= 6) {
		const t = truncateAnsi(left, avail);
		const tw = strWidth(t);
		return t + " ".repeat(Math.max(0, avail - tw)) + "  " + right;
	}
	return left;
}

/** Title variant: try the full right label, then a short one, then drop it. */
function titleSides(left: string, rightFull: string, rightShort: string, w: number): string {
	const lw = strWidth(left);
	const fullW = strWidth(rightFull);
	if (lw + fullW + 1 <= w) return left + " ".repeat(w - lw - fullW) + rightFull;
	const shortW = strWidth(rightShort);
	if (lw + shortW + 1 <= w) return left + " ".repeat(w - lw - shortW) + rightShort;
	return left;
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function renderHeader(state: ClientState, W: number): string {
	const base = bg(236);
	const sid = prune(state.session?.id ?? "?", 14);
	const title = oneLine(clean(state.session?.title ?? ""), 28);
	const agentsMap = state.agents ?? {};
	const slots = state.slots ?? {
		running: 0,
		max: state.maxAgents ?? 0,
		queued: 0,
		totalAgents: Object.keys(agentsMap).length,
		sessions: 1,
	};
	const running = Number.isFinite(slots.running) ? slots.running : 0;
	const max = Number.isFinite(slots.max) ? slots.max : state.maxAgents ?? 0;
	const queued = Number.isFinite(slots.queued) ? slots.queued : 0;
	const total = Number.isFinite(slots.totalAgents) ? slots.totalAgents : Object.keys(agentsMap).length;
	const loadColor = max > 0 && running >= max ? 203 : max > 0 && running / max >= 0.75 ? 220 : 114;

	const segs: Seg[] = [
		{ text: " ◆ ", codes: [ANSI.bold, fg(213)] },
		{ text: "INCEPTION", codes: [ANSI.bold, fg(231)] },
		{ text: " · ", codes: [fg(240)] },
		{ text: "session ", codes: [fg(245)] },
		{ text: sid, codes: [ANSI.bold, fg(75)] },
	];
	const restSegs: Seg[] = [
		{ text: " · ", codes: [fg(240)] },
		{ text: "slots ", codes: [fg(245)] },
		{ text: `${running}/${max}`, codes: [ANSI.bold, fg(loadColor)] },
		{ text: " · ", codes: [fg(240)] },
		{ text: "queued ", codes: [fg(245)] },
		{ text: `${queued}`, codes: queued > 0 ? [ANSI.bold, fg(220)] : [fg(242)] },
		{ text: " · ", codes: [fg(240)] },
		{ text: "agents ", codes: [fg(245)] },
		{ text: `${total}`, codes: [ANSI.bold, fg(51)] },
		{ text: " ", codes: [] },
	];
	const titleSegs: Seg[] = title
		? [{ text: " · ", codes: [fg(240)] }, { text: title, codes: [ANSI.bold, fg(255)] }]
		: [];

	const conn = state.connected
		? { text: "● connected ", codes: [ANSI.bold, fg(114)] }
		: { text: "○ offline ", codes: [ANSI.bold, fg(203)] };
	const right = renderSegs([conn], base);
	const rw = strWidth(right);
	const leftWith = renderSegs([...segs, ...titleSegs, ...restSegs], base);
	const leftWithout = renderSegs([...segs, ...restSegs], base);
	const lwWith = strWidth(leftWith);
	const lwWithout = strWidth(leftWithout);

	// Keep the connection indicator and the slot counters when they fit; only show
	// the session title when there is room for it too.
	if (lwWith + rw + 2 <= W) {
		return fitLine(leftWith + " ".repeat(W - lwWith - rw) + right, W);
	}
	if (lwWithout + rw + 2 <= W) {
		return fitLine(leftWithout + " ".repeat(W - lwWithout - rw) + right, W);
	}
	if (W >= 76) return fitLine(twoSides(leftWithout, right, W, false), W);
	return fitLine(twoSides(leftWithout, right, W, true), W);
}

// ---------------------------------------------------------------------------
// Conversation pane (left)
// ---------------------------------------------------------------------------

const TS_WIDTH = 6; // "HH:MM "

interface BlockOpts {
	w: number;
	showTs: boolean;
	ts: number;
	firstPrefix: Seg[];
	contIndent: number;
	text: string;
	textCodes: string[];
	maxLines?: number;
	suffix?: Seg[];
}

/** Wrap a log body under a styled first-line prefix; continuation lines are indented. */
function blockLines(opts: BlockOpts): string[] {
	const { w, showTs, ts, firstPrefix, contIndent, text, textCodes, maxLines, suffix } = opts;
	const gutterW = showTs ? TS_WIDTH : 0;
	const prefixW = firstPrefix.reduce((a, s) => a + plainWidth(s.text), 0);
	const suffixW = suffix ? suffix.reduce((a, s) => a + plainWidth(s.text), 0) : 0;
	const wrapW = Math.max(1, w - gutterW - prefixW - suffixW);
	const body = clean(text);
	let wrapped = wrapText(body, wrapW);
	if (maxLines && maxLines > 0 && wrapped.length > maxLines) {
		const keep = Math.max(0, maxLines - 1);
		const hidden = wrapped.length - keep;
		wrapped = wrapped.slice(0, keep);
		wrapped.push(`… (+${hidden} more lines)`);
	}
	if (wrapped.length === 0) wrapped = [""];

	const out: string[] = [];
	for (let i = 0; i < wrapped.length; i++) {
		const segs: Seg[] = [];
		if (i === 0) {
			if (showTs) segs.push({ text: safeClock(ts) + " ", codes: [fg(240)] });
			segs.push(...firstPrefix);
		} else {
			segs.push({ text: " ".repeat(gutterW + contIndent), codes: [] });
		}
		segs.push({ text: wrapped[i]!, codes: textCodes });
		if (suffix && i === wrapped.length - 1) segs.push(...suffix);
		out.push(renderSegs(segs));
	}
	return out;
}

function nameBudget(w: number): number {
	return Math.max(2, Math.min(14, Math.floor(w / 3)));
}

/** Render one log entry to styled, unwrapped-width lines. */
function entryLines(entry: LogEntry, w: number, showTs: boolean): string[] {
	const ts = Number.isFinite(entry?.ts) ? entry.ts : 0;
	const text = typeof entry.text === "string" ? entry.text : "";
	switch (entry?.type) {
		case "user":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "❯ ", codes: [ANSI.bold, fg(213)] }],
				contIndent: 2,
				text,
				textCodes: [ANSI.bold, fg(255)],
			});
		case "assistant":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "● ", codes: [ANSI.bold, fg(51)] }],
				contIndent: 2,
				text,
				textCodes: [fg(252)],
			});
		case "tool_call": {
			const name = truncatePlain(clean(entry.name ?? "tool"), Math.max(4, Math.min(16, Math.floor(w / 3))));
			const args = typeof entry.args === "string" ? entry.args : "";
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [
					{ text: "⚙ ", codes: [ANSI.bold, fg(220)] },
					{ text: name, codes: [ANSI.bold, fg(220)] },
					{ text: args ? " " : "", codes: [] },
				],
				contIndent: 2,
				text: args,
				textCodes: [fg(244)],
				maxLines: 8,
			});
		}
		case "tool_result": {
			const ok = entry.ok !== false;
			const icon = ok ? "↳ " : "✗ ";
			const iconCodes = ok ? [fg(114)] : [ANSI.bold, fg(203)];
			const nameRaw = entry.name ? truncatePlain(clean(entry.name), nameBudget(w)) + " " : "";
			const prefix: Seg[] = [{ text: icon, codes: iconCodes }];
			if (nameRaw) prefix.push({ text: nameRaw, codes: [fg(240)] });
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: prefix,
				contIndent: 2,
				text: text || "(no output)",
				textCodes: [fg(244)],
				maxLines: 10,
			});
		}
		case "info":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "· ", codes: [fg(244)] }],
				contIndent: 2,
				text,
				textCodes: [fg(244)],
			});
		case "error":
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "✕ ", codes: [ANSI.bold, fg(203)] }],
				contIndent: 2,
				text,
				textCodes: [ANSI.bold, fg(203)],
			});
		case "message_in": {
			const nm = truncatePlain(clean(entry.from ?? entry.name ?? "?"), nameBudget(w));
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [
					{ text: "← ", codes: [ANSI.bold, fg(114)] },
					{ text: nm, codes: [ANSI.bold, fg(255)] },
					{ text: ": ", codes: [fg(240)] },
				],
				contIndent: 2,
				text,
				textCodes: [fg(252)],
			});
		}
		case "message_out": {
			const nm = truncatePlain(clean(entry.to ?? entry.name ?? "?"), nameBudget(w));
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [
					{ text: "→ ", codes: [ANSI.bold, fg(75)] },
					{ text: nm, codes: [ANSI.bold, fg(255)] },
					{ text: ": ", codes: [fg(240)] },
				],
				contIndent: 2,
				text,
				textCodes: [fg(252)],
			});
		}
		default:
			return blockLines({
				w,
				showTs,
				ts,
				firstPrefix: [{ text: "· ", codes: [fg(244)] }],
				contIndent: 2,
				text,
				textCodes: [fg(244)],
			});
	}
}

/** Streaming (pending) reasoning + content with a live cursor block. */
function pendingLines(
	pending: PendingStream | undefined,
	w: number,
	showTs: boolean,
	running: boolean,
): string[] {
	if (!pending) return [];
	const reasoning = clean(pending.reasoning ?? "").replace(/\s+/g, " ").trim();
	const content = clean(pending.content ?? "");
	if (!reasoning && !content && !running) return [];

	const gutterW = showTs ? TS_WIDTH : 0;
	const gutter = " ".repeat(gutterW);
	const out: string[] = [];

	if (reasoning) {
		const avail = Math.max(1, w - gutterW - 2);
		const wrapped = wrapText(`… thinking: ${reasoning}`, avail);
		for (const ln of wrapped) {
			out.push(
				renderSegs([
					{ text: gutter + "  ", codes: [] },
					{ text: ln, codes: [fg(244), ANSI.italic] },
				]),
			);
		}
	}

	if (content) {
		const avail = Math.max(1, w - gutterW - 2 - 1); // room for the cursor block
		const wrapped = wrapText(content, avail);
		for (let i = 0; i < wrapped.length; i++) {
			const segs: Seg[] = [];
			if (i === 0) {
				segs.push({ text: gutter, codes: [] }, { text: "● ", codes: [ANSI.bold, fg(51)] });
			} else {
				segs.push({ text: gutter + "  ", codes: [] });
			}
			segs.push({ text: wrapped[i]!, codes: [fg(255)] });
			if (i === wrapped.length - 1) {
				segs.push({ text: "▍", codes: [ANSI.bold, fg(213)] });
			}
			out.push(renderSegs(segs));
		}
	} else {
		// Reasoning only, or waiting for the first token: show a cursor line.
		out.push(
			renderSegs([
				{ text: gutter + "  ", codes: [] },
				{ text: "▍", codes: [ANSI.bold, fg(213)] },
			]),
		);
	}
	return out;
}

function renderConversationPane(state: ClientState, w: number, h: number): string[] {
	if (h <= 0) return [];
	if (w <= 0) return Array.from({ length: h }, () => "");

	const agentId = state.selectedAgentId;
	const agent = agentId ? state.agents?.[agentId] : undefined;
	const showTs = w >= 34;
	const scrollRaw = Number.isFinite(state.scrollOffset) ? Math.floor(state.scrollOffset) : 0;
	const scrollOffset = Math.max(0, scrollRaw);

	const allLines: string[] = [];
	if (agent) {
		const entries = state.logs?.[agentId] ?? [];
		for (const entry of entries) {
			if (!entry) continue;
			allLines.push(...entryLines(entry, w, showTs));
		}
		allLines.push(...pendingLines(state.pending?.[agentId], w, showTs, agent.status === "running"));
	}

	const chrome = h >= 4 ? 2 : 1;
	const viewH = Math.max(0, h - chrome);
	const maxOffset = Math.max(0, allLines.length - viewH);
	const off = Math.min(scrollOffset, maxOffset);

	// ---- Title row
	let title: string;
	if (agent) {
		const lc = layerColor(agent.layer);
		const st = agent.status;
		const segs: Seg[] = [
			{ text: "▸ ", codes: [ANSI.bold, fg(lc)] },
			{ text: prune(agent.name, Math.max(3, Math.min(24, w - 8))), codes: [ANSI.bold, fg(lc)] },
			{ text: ` [L${agent.layer}]`, codes: [fg(244)] },
			{ text: "  ", codes: [] },
			{ text: statusGlyph(st, state.tick), codes: [ANSI.bold, fg(statusColor(st))] },
			{ text: ` ${statusLabel(st)}`, codes: [fg(statusColor(st))] },
		];
		if ((agent.inboxCount ?? 0) > 0) {
			segs.push({ text: `  ✉ ${agent.inboxCount}`, codes: [ANSI.bold, fg(220)] });
		}
		const left = renderSegs(segs);
		const rightFull = off > 0 ? paint(` ↑ ${off} more (PgDn) `, [ANSI.bold, fg(220)]) : paint(" (Tab: switch agent) ", [fg(240)]);
		const rightShort = off > 0 ? paint(` ↑ ${off} more `, [ANSI.bold, fg(220)]) : paint(" (Tab ⇄) ", [fg(240)]);
		title = titleSides(left, rightFull, rightShort, w);
	} else {
		const left = renderSegs([
			{ text: "▸ ", codes: [ANSI.bold, fg(245)] },
			{ text: "(no agent selected)", codes: [ANSI.bold, fg(245)] },
		]);
		const rightFull = paint(" (Tab: switch agent) ", [fg(240)]);
		title = titleSides(left, rightFull, paint(" (Tab ⇄) ", [fg(240)]), w);
	}

	const rows: string[] = [fitLine(title, w)];
	if (chrome === 2) rows.push(fitLine(paint("─".repeat(w), [fg(238)]), w));

	// ---- Transcript
	const view: string[] = [];
	if (!agent) {
		view.push(renderSegs([{ text: "  ", codes: [] }, { text: "No agent selected.", codes: [fg(245)] }]));
		for (const l of wrapText("Press Tab to pick an agent from the tree.", Math.max(1, w - 2))) {
			view.push(renderSegs([{ text: "  ", codes: [] }, { text: l, codes: [fg(240)] }]));
		}
	} else if (allLines.length === 0) {
		view.push(renderSegs([{ text: "  ", codes: [] }, { text: "No transcript yet.", codes: [fg(245)] }]));
		for (const l of wrapText(`Type below and press Enter to message ${clean(agent.name)}.`, Math.max(1, w - 2))) {
			view.push(renderSegs([{ text: "  ", codes: [] }, { text: l, codes: [fg(240)] }]));
		}
	} else {
		const end = allLines.length - off;
		const start = Math.max(0, end - viewH);
		const visible = allLines.slice(start, end);
		const padTop = Math.max(0, viewH - visible.length); // bottom-align chat
		for (let i = 0; i < padTop; i++) view.push("");
		for (const l of visible) view.push(l);
	}
	while (view.length < viewH) view.push("");
	for (let i = 0; i < viewH; i++) rows.push(fitLine(view[i] ?? "", w));

	return rows.slice(0, h);
}

// ---------------------------------------------------------------------------
// Right pane: AGENT TREE / LIVE LINKS / ROUND TABLE
// ---------------------------------------------------------------------------

function sectionHeader(title: string, right: string | null, w: number, color: number): string {
	const left = paint(`◆ ${title}`, [ANSI.bold, fg(color)]);
	const lw = strWidth(left);
	const rightStr = right ? paint(right, [fg(242)]) : "";
	const rw = rightStr ? strWidth(rightStr) : 0;
	if (lw >= w) return fitLine(left, w);
	const avail = w - lw;
	if (rightStr && rw + 2 <= avail) {
		const lineLen = avail - rw - 2;
		const mid = lineLen > 0 ? paint("─".repeat(lineLen), [fg(238)]) : "";
		return fitLine(left + " " + mid + " " + rightStr, w);
	}
	const lineLen = avail - 1;
	const mid = lineLen > 0 ? paint("─".repeat(lineLen), [fg(238)]) : "";
	return fitLine(left + (lineLen > 0 ? " " + mid : ""), w);
}

/** Style one AGENT TREE row (connectors, layer chip+name, status, peer ⇄, task). */
function styleTreeRow(
	state: ClientState,
	row: TreeRow,
	w: number,
	talkingPeers: Record<string, string[]>,
): string {
	const agent = state.agents?.[row.agentId];
	const selected = row.agentId === state.selectedAgentId;
	const talking = row.talking;
	const base = selected ? bg(236) : talking ? bg(235) : "";
	const lc = layerColor(row.layer);
	const st = agent?.status ?? row.status;

	const segs: Seg[] = [
		{ text: selected ? "▸ " : "  ", codes: selected ? [ANSI.bold, fg(213)] : [] },
	];
	if (row.prefix) segs.push({ text: row.prefix, codes: [fg(selected ? 250 : 240)] });
	segs.push({ text: `[L${row.layer}]`, codes: [fg(lc), ...(selected ? [ANSI.bold] : [])] });
	segs.push({ text: ` ${clean(row.name)}`, codes: [ANSI.bold, fg(selected ? 231 : lc)] });
	segs.push({ text: "  ", codes: [] });
	segs.push({ text: statusGlyph(st, state.tick), codes: [ANSI.bold, fg(statusColor(st))] });
	segs.push({ text: ` ${statusLabel(st)}`, codes: [fg(statusColor(st))] });

	const peers = talkingPeers[row.agentId] ?? [];
	if (peers.length) {
		segs.push({ text: `  ⇄ ${peers.join(", ")}`, codes: [ANSI.bold, fg(215)] });
	}

	const task = clean(agent?.task ?? "").replace(/\s+/g, " ").trim();
	if (task) {
		const maxTask = Math.max(6, Math.min(28, w - 32));
		const snippet = oneLine(task, maxTask);
		if (snippet) segs.push({ text: `  — ${snippet}`, codes: [fg(243), ANSI.italic] });
	}

	return fitLine(renderSegs(segs, base), w);
}

/** One LIVE LINKS row: `NameA[L1] ━━●━⇄━ NameB[L2]  "preview"` with a moving dot. */
function linkLine(link: LinkState, w: number, tick: number): string {
	const nameA = clean(link.aName ?? "?");
	const nameB = clean(link.bName ?? "?");
	const la = Number.isFinite(link.aLayer) ? Math.floor(link.aLayer) : 0;
	const lb = Number.isFinite(link.bLayer) ? Math.floor(link.bLayer) : 0;

	let wireLen = w >= 50 ? 11 : w >= 40 ? 9 : w >= 32 ? 7 : 5;
	let showChips = true;
	const overhead = () => 2 + wireLen + (showChips ? 8 : 0);
	if (w - overhead() < 4) {
		wireLen = 5;
		if (w - overhead() < 4) showChips = false;
	}
	const budget = Math.max(2, w - overhead());
	const each = Math.max(2, Math.min(12, Math.floor(budget / 2)));
	const labelA = truncatePlain(nameA, Math.min(plainWidth(nameA), each));
	const labelB = truncatePlain(nameB, Math.min(plainWidth(nameB), each));
	const chipA = showChips ? `[L${la}]` : "";
	const chipB = showChips ? `[L${lb}]` : "";
	const baseW =
		plainWidth(labelA) + plainWidth(chipA) + plainWidth(labelB) + plainWidth(chipB) + 2 + wireLen;
	const previewW = w - baseW - 4; // 2 spaces + 2 quotes

	// Animated dot: moves from sender toward receiver as tick increases.
	const mid = Math.floor(wireLen / 2);
	const movable = wireLen - 1; // even (4, 6, 8, 10)
	const offset = hashStr(String(link.key ?? `${link.aId}|${link.bId}`)) % movable;
	const step = mod(tick, movable);
	const shifted = (step + offset) % movable;
	const dirIdx = link.lastFrom === "b" ? movable - 1 - shifted : shifted;
	const dotPos = dirIdx < mid ? dirIdx : dirIdx + 1;

	const segs: Seg[] = [];
	segs.push({ text: labelA, codes: [ANSI.bold, fg(layerColor(la))] });
	if (chipA) segs.push({ text: chipA, codes: [fg(242)] });
	segs.push({ text: " ", codes: [] });
	for (let i = 0; i < wireLen; i++) {
		if (i === dotPos) {
			segs.push({ text: "●", codes: [ANSI.bold, fg(213)] });
		} else if (i === mid) {
			segs.push({ text: "⇄", codes: [ANSI.bold, fg(215)] });
		} else {
			segs.push({ text: "━", codes: [fg(240)] });
		}
	}
	segs.push({ text: " ", codes: [] });
	segs.push({ text: labelB, codes: [ANSI.bold, fg(layerColor(lb))] });
	if (chipB) segs.push({ text: chipB, codes: [fg(242)] });

	if (previewW >= 3) {
		const pv = oneLine(clean(link.preview ?? ""), previewW);
		if (pv) segs.push({ text: `  "${pv}"`, codes: [fg(245), ANSI.italic] });
	}
	return fitLine(renderSegs(segs), w);
}

/** One ROUND TABLE row: `HH:MM A[L1] → B[L2]: preview`. */
function wireLine(msg: WireMessage, w: number): string {
	const showChips = w >= 38;
	const ts = safeClock(msg.ts) + " ";
	const fromName = clean(msg.fromName ?? "?");
	const toName = clean(msg.toName ?? "?");
	const fl = Number.isFinite(msg.fromLayer) ? Math.floor(msg.fromLayer) : 0;
	const tl = Number.isFinite(msg.toLayer) ? Math.floor(msg.toLayer) : 0;
	const chipW = showChips ? 8 : 0;
	const fixed = 6 + chipW + 3 + 2; // clock, chips, " → ", ": "
	const each = Math.max(2, Math.min(12, Math.floor(Math.max(4, w - fixed - 6) / 2)));
	const from = truncatePlain(fromName, Math.min(plainWidth(fromName), each));
	const to = truncatePlain(toName, Math.min(plainWidth(toName), each));
	const used = fixed + plainWidth(from) + plainWidth(to);
	const previewW = w - used;

	const segs: Seg[] = [
		{ text: ts, codes: [fg(240)] },
		{ text: from, codes: [ANSI.bold, fg(layerColor(fl))] },
	];
	if (showChips) segs.push({ text: `[L${fl}]`, codes: [fg(242)] });
	segs.push({ text: " → ", codes: [fg(244)] });
	segs.push({ text: to, codes: [ANSI.bold, fg(layerColor(tl))] });
	if (showChips) segs.push({ text: `[L${tl}]`, codes: [fg(242)] });
	if (previewW >= 2) {
		const pv = oneLine(clean(msg.preview ?? ""), previewW);
		if (pv) segs.push({ text: `: ${pv}`, codes: [fg(245)] });
	}
	return fitLine(renderSegs(segs), w);
}

interface RightAlloc {
	treeH: number;
	linksH: number;
	wireH: number;
}

/** Split the right-pane rows between the tree, links and round-table sections. */
function allocateRight(h: number, treeN: number, linkN: number, wireN: number): RightAlloc {
	if (h <= 0) return { treeH: 0, linksH: 0, wireH: 0 };
	const hasL = linkN > 0;
	const hasW = wireN > 0;
	const linksMin = hasL ? 2 : 0;
	const wireMin = hasW ? (wireN >= 2 ? 3 : 2) : 0;
	const treeMin = 2;

	let treeCap = Math.ceil(h * 0.58);
	if (hasL || hasW) treeCap = Math.min(treeCap, h - linksMin - wireMin);
	const treeH = Math.max(Math.min(h, 1), Math.min(1 + Math.max(treeN, 1), Math.max(Math.min(h, treeMin), treeCap)));
	let rem = h - treeH;

	let linksH = 0;
	if (hasL) {
		const reserve = Math.min(wireMin, Math.max(0, rem - 2));
		linksH = Math.min(1 + linkN, Math.min(rem, Math.max(2, rem - reserve)));
	} else if (rem >= 2 && h >= 12) {
		linksH = 2;
	}
	rem -= linksH;

	let wireH = 0;
	if (hasW) {
		wireH = Math.min(1 + wireN, Math.max(0, rem));
	} else if (rem >= 2 && h >= 12) {
		wireH = Math.min(2, rem);
	}
	rem -= wireH;

	const wantTree = 1 + Math.max(treeN, 1);
	const wantLinks = hasL ? 1 + linkN : h >= 12 ? 2 : 0;
	const wantWire = hasW ? 1 + wireN : h >= 12 ? 2 : 0;

	const leftoverOrder: Array<"tree" | "wire" | "links"> = ["tree", "wire", "links"];
	let tH = treeH;
	let wH = wireH;
	let lH = linksH;
	for (const key of leftoverOrder) {
		if (rem <= 0) break;
		if (key === "tree") {
			const add = Math.min(rem, Math.max(0, wantTree - tH));
			tH += add;
			rem -= add;
		} else if (key === "wire") {
			const add = Math.min(rem, Math.max(0, wantWire - wH));
			wH += add;
			rem -= add;
		} else {
			const add = Math.min(rem, Math.max(0, wantLinks - lH));
			lH += add;
			rem -= add;
		}
	}

	// A section header without any content row looks broken; drop it instead.
	if (lH === 1) lH = 0;
	if (wH === 1) wH = 0;
	return { treeH: tH, linksH: lH, wireH: wH };
}

function renderRightPane(state: ClientState, w: number, h: number): string[] {
	if (h <= 0) return [];
	if (w <= 0) return Array.from({ length: h }, () => "");

	const agents = Object.values(state.agents ?? {});
	const rootId = state.session?.rootAgentId ?? "";
	const linksAll = Object.values(state.links ?? {}).filter(Boolean);

	// talkingPeers: agentId -> names of peers it is talking with (both directions).
	const talkingPeers: Record<string, string[]> = {};
	for (const link of linksAll) {
		const aName = clean(link.bName ?? "?");
		const bName = clean(link.aName ?? "?");
		if (link.aId) (talkingPeers[link.aId] ??= []).push(aName);
		if (link.bId) (talkingPeers[link.bId] ??= []).push(bName);
	}

	const maxTask = Math.max(6, Math.min(28, w - 32));
	const treeRows = renderTreeRows(agents, rootId, {
		talkingPeers,
		showTask: true,
		maxTask,
		tick: state.tick,
	});

	const links = [...linksAll].sort(
		(a, b) => (b.lastTs ?? 0) - (a.lastTs ?? 0) || String(a.key ?? "").localeCompare(String(b.key ?? "")),
	);
	const wire = [...(state.wire ?? [])]
		.filter(Boolean)
		.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0) || String(a.id ?? "").localeCompare(String(b.id ?? "")));

	const { treeH, linksH, wireH } = allocateRight(h, treeRows.length, links.length, wire.length);
	const treeOut: string[] = [];
	const linksOut: string[] = [];
	const wireOut: string[] = [];

	// ---- AGENT TREE (top)
	if (treeH >= 1) {
		const contentH = Math.max(0, treeH - 1);
		let start = 0;
		let visible: TreeRow[] = [];
		if (treeRows.length > 0 && contentH > 0) {
			if (treeRows.length > contentH) {
				const selIdx = treeRows.findIndex((r) => r.agentId === state.selectedAgentId);
				if (selIdx >= 0) start = selIdx - Math.floor(contentH / 2);
				start = Math.max(0, Math.min(start, treeRows.length - contentH));
			}
			visible = treeRows.slice(start, start + contentH);
		}
		const windowed = treeRows.length > contentH && contentH > 0;
		const rightText = windowed
			? `${start + 1}-${start + visible.length}/${treeRows.length}`
			: `${treeRows.length} agent${treeRows.length === 1 ? "" : "s"}`;
		treeOut.push(sectionHeader("AGENT TREE", rightText, w, 51));
		if (contentH > 0) {
			if (visible.length === 0) {
				treeOut.push(fitLine(paint("  (no agents)", [fg(240), ANSI.italic]), w));
			} else {
				for (const row of visible) treeOut.push(styleTreeRow(state, row, w, talkingPeers));
			}
		}
	}

	// ---- LIVE LINKS (just above the round table)
	if (linksH >= 1) {
		const active = links.length > 0 ? `${links.length} active` : "idle";
		linksOut.push(sectionHeader("LIVE LINKS", active, w, 215));
		const rows = Math.max(0, linksH - 1);
		if (rows > 0) {
			if (links.length === 0) {
				linksOut.push(fitLine(paint("  (no active links)", [fg(240), ANSI.italic]), w));
				for (let i = 1; i < rows; i++) linksOut.push(fitLine("", w));
			} else {
				const shown = links.slice(0, rows);
				for (const link of shown) linksOut.push(linkLine(link, w, state.tick));
				for (let i = shown.length; i < rows; i++) linksOut.push(fitLine("", w));
			}
		}
	}

	// ---- ROUND TABLE (anchored to the bottom of the pane)
	if (wireH >= 1) {
		const count = wire.length > 0 ? `${wire.length} msg${wire.length === 1 ? "" : "s"}` : "empty";
		wireOut.push(sectionHeader("ROUND TABLE", count, w, 114));
		const rows = Math.max(0, wireH - 1);
		if (rows > 0) {
			if (wire.length === 0) {
				wireOut.push(fitLine(paint("  (no messages yet)", [fg(240), ANSI.italic]), w));
				for (let i = 1; i < rows; i++) wireOut.push(fitLine("", w));
			} else {
				const shown = wire.slice(Math.max(0, wire.length - rows)); // newest at bottom
				for (let i = 0; i < rows - shown.length; i++) wireOut.push(fitLine("", w));
				for (const msg of shown) wireOut.push(wireLine(msg, w));
			}
		}
	}

	// Any spare vertical room becomes a gap between the tree and the activity sections,
	// so LIVE LINKS + ROUND TABLE hug the bottom of the pane.
	const used = treeOut.length + linksOut.length + wireOut.length;
	const gap = Math.max(0, h - used);
	const out: string[] = [...treeOut];
	for (let i = 0; i < gap; i++) out.push(fitLine("", w));
	for (const l of linksOut) out.push(l);
	for (const l of wireOut) out.push(l);
	while (out.length < h) out.push(fitLine("", w));
	return out.slice(0, h);
}

// ---------------------------------------------------------------------------
// Rule, input, footer
// ---------------------------------------------------------------------------

function renderRule(W: number): string {
	return fitLine(paint("─".repeat(W), [fg(238)]), W);
}

function renderInput(state: ClientState, W: number): string {
	if (W <= 0) return "";
	const prompt = paint("> ", [ANSI.bold, fg(213)]);
	const cursor = paint("█", [ANSI.bold, state.connected ? fg(213) : fg(203)]);
	if (W === 1) return fitLine(paint(">", [ANSI.bold, fg(213)]), W);
	if (W === 2) return fitLine(prompt + cursor, W);
	const inputW = W - 3;
	const raw = cleanInput(state.input ?? "");
	const shown = tailByWidth(raw, inputW);
	const line = prompt + (shown ? paint(shown, [fg(255)]) : "") + cursor;
	return fitLine(line, W);
}

function renderFooter(state: ClientState, W: number): string {
	// Banner takes over the footer line when present (colored by level).
	if (state.banner) {
		const isErr = state.banner.level === "error";
		const base = isErr ? bg(88) : bg(24);
		const icon = isErr ? "✕" : "●";
		const text = oneLine(clean(state.banner.text ?? ""), Math.max(1, W - 4));
		const segs: Seg[] = [
			{ text: " ", codes: [] },
			{ text: icon, codes: [ANSI.bold, fg(231)] },
			{ text: " ", codes: [] },
			{ text: text, codes: [ANSI.bold, fg(231)] },
		];
		return fitLine(renderSegs(segs, base), W);
	}

	if (!state.connected) {
		const base = bg(52);
		const segs: Seg[] = [
			{ text: " ", codes: [] },
			{ text: "○", codes: [ANSI.bold, fg(231)] },
			{ text: " DISCONNECTED ", codes: [ANSI.bold, fg(231)] },
			{ text: "· daemon unreachable — waiting for reconnect ", codes: [fg(224)] },
		];
		return fitLine(renderSegs(segs, base), W);
	}

	const left = renderSegs([
		{ text: " ", codes: [] },
		{ text: "Tab", codes: [ANSI.bold, fg(250)] },
		{ text: " switch · ", codes: [fg(242)] },
		{ text: "PgUp/PgDn", codes: [ANSI.bold, fg(250)] },
		{ text: " · ", codes: [fg(242)] },
		{ text: "/help", codes: [ANSI.bold, fg(250)] },
		{ text: " · ", codes: [fg(242)] },
		{ text: "^C", codes: [ANSI.bold, fg(250)] },
		{ text: " quit ", codes: [fg(242)] },
	]);
	const right = paint(" send → TO ", [ANSI.bold, fg(114)]);
	return fitLine(twoSides(left, right, W, false), W);
}

// ---------------------------------------------------------------------------
// Slash-command palette (autocomplete while typing `/…`)
// ---------------------------------------------------------------------------

function fullWidthLine(segs: Seg[], base: string, W: number): string {
	if (W <= 0) return "";
	const rendered = renderSegs(segs, base);
	const w = strWidth(rendered);
	const padded = w < W ? rendered + " ".repeat(W - w) + RESET : rendered;
	return fitLine(padded, W);
}

function renderCommandPalette(state: ClientState, W: number, rows: number): string[] {
	if (W <= 0 || rows <= 0) return [];
	const pal = state.palette;
	const items = Array.isArray(pal?.items) ? pal!.items : [];
	const selected = items.length ? Math.max(0, Math.min(items.length - 1, Math.floor(pal?.selected ?? 0))) : 0;
	const out: string[] = [];

	// Header bar
	const countText = items.length ? `${selected + 1}/${items.length}` : "0";
	const headerLeft: Seg[] = [
		{ text: " ", codes: [] },
		{ text: "◆", codes: [ANSI.bold, fg(213)] },
		{ text: " COMMANDS ", codes: [ANSI.bold, fg(231)] },
		{ text: "↑/↓ select", codes: [ANSI.bold, fg(250)] },
		{ text: " · ", codes: [fg(240)] },
		{ text: "Tab", codes: [ANSI.bold, fg(250)] },
		{ text: " complete", codes: [fg(245)] },
		{ text: " · ", codes: [fg(240)] },
		{ text: "Enter", codes: [ANSI.bold, fg(250)] },
		{ text: " run", codes: [fg(245)] },
		{ text: " · ", codes: [fg(240)] },
		{ text: "Esc", codes: [ANSI.bold, fg(250)] },
		{ text: " close ", codes: [fg(245)] },
	];
	let headerPlainW = 0;
	for (const sg of headerLeft) headerPlainW += plainWidth(sg.text);
	const right = ` ${countText} `;
	const rightW = plainWidth(right);
	let header = "";
	if (headerPlainW + rightW <= W) {
		const pad = W - headerPlainW - rightW;
		header = fullWidthLine(
			[...headerLeft, { text: " ".repeat(pad), codes: [] }, { text: right, codes: [ANSI.bold, fg(51)] }],
			bg(236),
			W,
		);
	} else {
		header = fullWidthLine(
			[
				{ text: " ", codes: [] },
				{ text: "◆", codes: [ANSI.bold, fg(213)] },
				{ text: " COMMANDS ", codes: [ANSI.bold, fg(231)] },
				{ text: `${countText}`, codes: [ANSI.bold, fg(51)] },
			],
			bg(236),
			W,
		);
	}
	out.push(header);

	const avail = rows - 1;
	if (avail <= 0) return out.slice(0, rows);

	if (items.length === 0) {
		out.push(fullWidthLine([{ text: "  No matching commands — press Esc to clear", codes: [fg(244), ANSI.italic] }], "", W));
		while (out.length < rows) out.push(fitLine("", W));
		return out.slice(0, rows);
	}

	const start =
		items.length <= avail
			? 0
			: Math.max(0, Math.min(items.length - avail, selected - Math.floor(avail / 2)));
	const end = Math.min(items.length, start + avail);
	for (let i = start; i < end; i++) {
		const item = items[i]!;
		const isSel = i === selected;
		const base = isSel ? bg(236) : "";
		const usageW = Math.min(28, Math.max(12, Math.floor(W * 0.27)));
		const descW = W - 4 - usageW;
		const usageText = truncatePlain(clean(item.usage ?? `/${item.name}`), usageW);
		const usagePadded = usageText + " ".repeat(Math.max(0, usageW - plainWidth(usageText)));
		const segs: Seg[] = [
			{ text: isSel ? "▸ " : "  ", codes: [ANSI.bold, fg(isSel ? 213 : 240)] },
			{ text: usagePadded, codes: [ANSI.bold, fg(isSel ? 231 : 51)] },
		];
		if (descW >= 8) {
			const descText = truncatePlain(clean(item.description ?? ""), descW);
			const descPadded = descText + " ".repeat(Math.max(0, descW - plainWidth(descText)));
			segs.push({ text: "  ", codes: [] });
			segs.push({ text: descPadded, codes: [isSel ? fg(255) : fg(245)] });
		}
		out.push(fullWidthLine(segs, base, W));
	}
	while (out.length < rows) out.push(fitLine("", W));
	return out.slice(0, rows);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Render a full TUI frame. Pure and deterministic: depends only on `state`,
 * `width` and `height` (animation comes from `state.tick`).
 *
 * Returns exactly `height` lines joined by "\n" (no trailing newline); each
 * line has display width exactly `width` and ends with an SGR reset.
 */
export function renderFrame(state: ClientState, width: number, height: number): string {
	const W = Math.max(1, Math.floor(Number.isFinite(width) ? width : 80));
	const H = Math.max(0, Math.floor(Number.isFinite(height) ? height : 24));
	if (H <= 0) return "";

	const lines: string[] = [renderHeader(state, W)];
	if (H === 1) return lines.join("\n");
	if (H === 2) {
		lines.push(renderInput(state, W));
		return lines.join("\n");
	}
	if (H === 3) {
		lines.push(renderInput(state, W));
		lines.push(renderFooter(state, W));
		return lines.join("\n");
	}
	if (H === 4) {
		lines.push(renderRule(W));
		lines.push(renderInput(state, W));
		lines.push(renderFooter(state, W));
		return lines.join("\n");
	}

	// Slash-command palette sits directly above the input line, reducing body height.
	let paletteH = 0;
	if (state.palette && H >= 10) {
		const itemCount = Array.isArray(state.palette.items) ? state.palette.items.length : 0;
		const wanted = 1 + Math.max(1, itemCount);
		// Show the whole command list when there is room (up to 11 rows); otherwise scroll.
		const maxPal = Math.max(2, Math.min(12, H - 8));
		paletteH = Math.min(wanted, maxPal);
	}
	const bodyH = H - 4 - paletteH;
	if (W < 30) {
		// Very narrow terminal: stack the tree/links/table above the conversation.
		const rightH = bodyH >= 2 ? Math.max(1, Math.floor(bodyH * 0.55)) : 0;
		const leftH = bodyH - rightH;
		for (const l of renderRightPane(state, W, rightH)) lines.push(l);
		for (const l of renderConversationPane(state, W, leftH)) lines.push(l);
	} else {
		const leftW = Math.floor(W * 0.44);
		const rightW = W - 1 - leftW;
		const left = renderConversationPane(state, leftW, bodyH);
		const right = renderRightPane(state, rightW, bodyH);
		const divider = paint("│", [fg(238)]);
		for (let i = 0; i < bodyH; i++) {
			const l = left[i] ?? fitLine("", leftW);
			const r = right[i] ?? fitLine("", rightW);
			lines.push(l + divider + r);
		}
	}

	if (paletteH > 0) {
		for (const l of renderCommandPalette(state, W, paletteH)) lines.push(l);
	}
	lines.push(renderRule(W));
	lines.push(renderInput(state, W));
	lines.push(renderFooter(state, W));
	return lines.join("\n");
}
