/**
 * Markdown → styled terminal lines.
 *
 * Pure module: no I/O, no clock, no randomness and no import of `./render`
 * (the TUI composes these segments with its own renderer, so `MdSeg` is kept
 * structurally assignable to render.ts's private `Seg`).
 *
 * Supported:
 *   block:   ATX headings `#`..`######`, fenced code blocks (``` / ~~~),
 *            bullet lists (`-`, `*`, `+`), ordered lists (`1.` / `1)`),
 *            blockquotes, horizontal rules, blank lines
 *   inline:  **bold** / __bold__, *italic* / _italic_, `inline code`,
 *            [label](url), ~~strike~~, backslash escapes
 *
 * Everything else (tables, HTML, images, setext headings, reference links)
 * degrades to plain text. Unmatched inline markers stay literal.
 */

import { ANSI, charWidth, fg, plainWidth } from "./format";

export interface MdSeg {
	text: string;
	codes: string[];
}

/**
 * Internal run: `MdSeg` plus a `soft` flag marking inline-code text, whose
 * internal spaces are not break opportunities (breaking there would drop the
 * space and silently change the code text).
 */
interface Run {
	text: string;
	codes: string[];
	soft?: boolean;
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

const BOLD = ANSI.bold;
const ITALIC = ANSI.italic;
const DIM = ANSI.dim;
const STRIKE = ANSI.strikethrough;

const C_H1 = fg(111);
const C_H2 = fg(110);
const C_H3 = fg(109);
const C_CODE = fg(109);
const C_LINK = fg(110);
const C_URL = fg(245);
const C_MARKER = fg(109);
const C_ORDER = fg(245);
const C_QUOTE = fg(245);
const C_RULE = fg(240);
const C_GUTTER = fg(240);

const BULLET = "•";
const GUTTER = "│";
const QUOTE_BAR = "▏";
const RULE_CHAR = "─";

// ---------------------------------------------------------------------------
// Small segment helpers
// ---------------------------------------------------------------------------

function sameCodes(a: string[], b: string[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

/** Append `text` to `out`, merging into the previous run when the style matches. */
function appendRun(out: Run[], text: string, codes: string[], soft = false): void {
	if (!text) return;
	const last = out[out.length - 1];
	if (last && sameCodes(last.codes, codes) && !!last.soft === soft) {
		last.text += text;
		return;
	}
	out.push(soft ? { text, codes, soft: true } : { text, codes });
}

function appendRuns(out: Run[], runs: Run[]): void {
	for (const r of runs) appendRun(out, r.text, r.codes, !!r.soft);
}

function runsWidth(runs: Run[]): number {
	let w = 0;
	for (const r of runs) w += plainWidth(r.text);
	return w;
}

/**
 * Drop trailing spaces from the end of a run list. Spaces belonging to an
 * inline-code run are kept: they are content, not a wrap opportunity.
 */
function trimRuns(runs: Run[]): Run[] {
	const out = runs.slice();
	while (out.length) {
		const last = out[out.length - 1];
		if (last.soft) break;
		const trimmed = last.text.replace(/ +$/, "");
		if (trimmed === last.text) break;
		if (trimmed) {
			out[out.length - 1] = { ...last, text: trimmed };
			break;
		}
		out.pop();
	}
	return out;
}

/** Hard-cut styled runs to at most `cols` display columns. */
function truncateRuns(runs: Run[], cols: number): Run[] {
	if (cols <= 0) return [];
	const out: Run[] = [];
	let w = 0;
	for (const r of runs) {
		let text = "";
		let stopped = false;
		for (const ch of r.text) {
			const cw = charWidth(ch.codePointAt(0)!);
			if (w + cw > cols) {
				stopped = true;
				break;
			}
			text += ch;
			w += cw;
		}
		appendRun(out, text, r.codes, !!r.soft);
		if (stopped) break;
	}
	return out;
}

/** Concatenate two run lists, merging styles, and clamp to `width` columns. */
function combineRuns(a: Run[], b: Run[], width: number): Run[] {
	const out: Run[] = [];
	appendRuns(out, a);
	appendRuns(out, b);
	return truncateRuns(out, width);
}

/**
 * Decide how first/continuation prefixes interact with the total width.
 * When a prefix cannot fit alongside at least one content column it is
 * dropped, so content is never lost to a decorative marker.
 */
function fitPrefixes(
	first: Run[],
	cont: Run[],
	width: number,
): { first: Run[]; cont: Run[]; innerWidth: number } {
	const need = Math.max(runsWidth(first), runsWidth(cont));
	if (need < width) return { first, cont, innerWidth: Math.max(1, width - need) };
	return { first: [], cont: [], innerWidth: Math.max(1, width) };
}

// ---------------------------------------------------------------------------
// Inline parsing
// ---------------------------------------------------------------------------

interface EmphCandidate {
	marker: string;
	codes: string[];
}

const EMPH: Record<string, EmphCandidate[]> = {
	"*": [
		{ marker: "***", codes: [BOLD, ITALIC] },
		{ marker: "**", codes: [BOLD] },
		{ marker: "*", codes: [ITALIC] },
	],
	_: [
		{ marker: "___", codes: [BOLD, ITALIC] },
		{ marker: "__", codes: [BOLD] },
		{ marker: "_", codes: [ITALIC] },
	],
	"~": [{ marker: "~~", codes: [STRIKE] }],
};

const ESCAPABLE = "\\`*_{}[]()#+-.!~|>";

function isWordChar(ch: string | undefined): boolean {
	return !!ch && /[A-Za-z0-9]/.test(ch);
}

/** Length of the run of `ch` starting at `i`. */
function runLen(s: string, i: number, ch: string): number {
	let n = 0;
	while (i + n < s.length && s[i + n] === ch) n++;
	return n;
}

/** Index of the closing backtick run (exactly `ticks` long), or -1. */
function findCodeClose(s: string, from: number, ticks: number): number {
	let k = from;
	while (k < s.length) {
		if (s[k] !== "`") {
			k++;
			continue;
		}
		const run = runLen(s, k, "`");
		if (run === ticks) return k;
		k += run;
	}
	return -1;
}

/** Index of the closing emphasis marker, or -1. Skips escapes and code spans. */
function findEmphClose(s: string, from: number, marker: string, ch: string): number {
	const m = marker.length;
	let k = from;
	while (k < s.length) {
		const c = s[k];
		if (c === "\\" && k + 1 < s.length) {
			k += 2;
			continue;
		}
		if (c === "`") {
			const ticks = runLen(s, k, "`");
			const close = findCodeClose(s, k + ticks, ticks);
			k = close > k + ticks ? close + ticks : k + ticks;
			continue;
		}
		if (c === ch) {
			const run = runLen(s, k, ch);
			const closes =
				run === m &&
				k > from &&
				s[k - 1] !== " " &&
				!(ch === "_" && isWordChar(s[k + m]));
			if (closes) return k;
			k += run;
			continue;
		}
		k++;
	}
	return -1;
}

interface LinkMatch {
	label: string;
	url: string;
	end: number;
}

/** Match `[label](url)` starting at the `[` at index `i`. */
function matchLink(s: string, i: number): LinkMatch | null {
	let j = i + 1;
	let depth = 0;
	while (j < s.length) {
		const c = s[j];
		if (c === "\\") {
			j += 2;
			continue;
		}
		if (c === "`") {
			const ticks = runLen(s, j, "`");
			const close = findCodeClose(s, j + ticks, ticks);
			j = close > j + ticks ? close + ticks : j + ticks;
			continue;
		}
		if (c === "[") depth++;
		if (c === "]") {
			if (depth === 0) break;
			depth--;
		}
		j++;
	}
	if (j >= s.length) return null;
	if (s[j + 1] !== "(") return null;

	const label = s.slice(i + 1, j);
	let k = j + 2;
	let parens = 1;
	while (k < s.length) {
		const c = s[k];
		if (c === "\\") {
			k += 2;
			continue;
		}
		if (c === "(") parens++;
		else if (c === ")") {
			parens--;
			if (parens === 0) break;
		}
		k++;
	}
	if (parens !== 0 || k >= s.length) return null;

	const raw = s.slice(j + 2, k).trim();
	const url = raw.split(/\s+/)[0] ?? "";
	return { label, url, end: k + 1 };
}

/** Parse inline markdown into styled runs, layering `base` codes under everything. */
function parseInline(input: string, base: string[]): Run[] {
	const out: Run[] = [];
	const s = String(input ?? "");
	let buf = "";
	let i = 0;

	const flush = () => {
		if (buf) {
			appendRun(out, buf, base);
			buf = "";
		}
	};

	while (i < s.length) {
		const ch = s[i];

		// Backslash escape → literal next character.
		if (ch === "\\" && i + 1 < s.length && ESCAPABLE.includes(s[i + 1])) {
			buf += s[i + 1];
			i += 2;
			continue;
		}

		// Images: show the alt text only, plain. Never crashes on the url.
		if (ch === "!" && s[i + 1] === "[") {
			const link = matchLink(s, i + 1);
			if (link) {
				flush();
				appendRun(out, link.label, base);
				i = link.end;
				continue;
			}
			buf += ch;
			i++;
			continue;
		}

		// Inline code — nothing inside it is parsed.
		if (ch === "`") {
			const ticks = runLen(s, i, "`");
			const close = findCodeClose(s, i + ticks, ticks);
			if (close > i + ticks) {
				flush();
				appendRun(out, s.slice(i + ticks, close), [...base, C_CODE], true);
				i = close + ticks;
				continue;
			}
			buf += s.slice(i, i + ticks);
			i += ticks;
			continue;
		}

		// Links.
		if (ch === "[") {
			const link = matchLink(s, i);
			if (link) {
				flush();
				appendRuns(out, parseInline(link.label, [...base, BOLD, C_LINK]));
				if (link.url) appendRun(out, ` (${link.url})`, [...base, DIM, C_URL]);
				i = link.end;
				continue;
			}
			buf += ch;
			i++;
			continue;
		}

		// Emphasis / strikethrough.
		const cands = EMPH[ch];
		if (cands) {
			if (ch === "_" && isWordChar(s[i - 1])) {
				buf += ch;
				i++;
				continue;
			}
			let matched = false;
			for (const cand of cands) {
				if (!s.startsWith(cand.marker, i)) continue;
				const start = i + cand.marker.length;
				const next = s[start];
				if (next === undefined || next === " ") continue;
				const close = findEmphClose(s, start, cand.marker, ch);
				if (close < 0) continue;
				flush();
				appendRuns(out, parseInline(s.slice(start, close), [...base, ...cand.codes]));
				i = close + cand.marker.length;
				matched = true;
				break;
			}
			if (matched) continue;
			// Unmatched: keep the raw marker run as literal text.
			const run = runLen(s, i, ch);
			buf += s.slice(i, i + run);
			i += run;
			continue;
		}

		buf += ch;
		i++;
	}

	flush();
	return out;
}

// ---------------------------------------------------------------------------
// Wrapping styled runs
// ---------------------------------------------------------------------------

interface StyledTok {
	space: boolean;
	runs: Run[];
}

/** Split styled runs into alternating whitespace / word tokens. */
function tokenizeRuns(runs: Run[]): StyledTok[] {
	const out: StyledTok[] = [];
	let cur: Run[] = [];
	let curSpace: boolean | null = null;

	const push = () => {
		if (curSpace !== null && cur.length) out.push({ space: curSpace, runs: cur });
		cur = [];
	};

	for (const r of runs) {
		if (r.soft) {
			// Inline code: keep the whole run (spaces included) as one word.
			push();
			curSpace = false;
			appendRun(cur, r.text, r.codes, true);
			push();
			curSpace = null;
			continue;
		}
		for (const ch of r.text) {
			const isSpace = ch === " " || ch === "\t";
			if (curSpace !== null && isSpace !== curSpace) push();
			curSpace = isSpace;
			appendRun(cur, ch, r.codes);
		}
	}
	push();
	return out;
}

/**
 * Greedy word wrap over styled runs. Never emits a line wider than `width`,
 * keeps per-run styling, drops whitespace at wrap points and hard-breaks
 * over-long words by display width. Always returns at least one line.
 */
function wrapRuns(runs: Run[], width: number): Run[][] {
	const w = Math.max(1, width);
	const toks = tokenizeRuns(runs);
	const lines: Run[][] = [];
	let cur: Run[] = [];
	let curW = 0;

	const flush = () => {
		lines.push(trimRuns(cur));
		cur = [];
		curW = 0;
	};

	for (const t of toks) {
		const tw = runsWidth(t.runs);
		if (t.space) {
			if (curW === 0) continue; // drop leading whitespace on wrapped lines
			if (curW + tw <= w) {
				appendRuns(cur, t.runs);
				curW += tw;
			} else {
				flush();
			}
			continue;
		}
		if (curW > 0 && curW + tw > w) flush();
		if (tw <= w) {
			appendRuns(cur, t.runs);
			curW += tw;
			continue;
		}
		// Over-long word: break it by display width, keeping its styling.
		for (const r of t.runs) {
			for (const ch of r.text) {
				const cw = charWidth(ch.codePointAt(0)!);
				if (curW > 0 && curW + cw > w) flush();
				appendRun(cur, ch, r.codes, !!r.soft);
				curW += cw;
			}
		}
	}

	if (cur.length > 0 || lines.length === 0) lines.push(trimRuns(cur));
	return lines;
}

/** Hard-break a plain line into pieces of at most `width` display columns. */
function breakPlain(line: string, width: number): string[] {
	const w = Math.max(1, width);
	if (line === "") return [""];
	const out: string[] = [];
	let cur = "";
	let curW = 0;
	for (const ch of line) {
		const cw = charWidth(ch.codePointAt(0)!);
		if (curW > 0 && curW + cw > w) {
			out.push(cur);
			cur = "";
			curW = 0;
		}
		cur += ch;
		curW += cw;
	}
	out.push(cur);
	return out;
}

// ---------------------------------------------------------------------------
// Block parsing
// ---------------------------------------------------------------------------

interface Fence {
	ch: string;
	len: number;
}

type Block =
	| { kind: "blank" }
	| { kind: "rule" }
	| { kind: "paragraph"; lines: string[] }
	| { kind: "heading"; level: number; text: string }
	| { kind: "code"; lines: string[] }
	| { kind: "quote"; lines: string[] }
	| { kind: "item"; marker: string; ordered: boolean; lines: string[] };

/** Normalize line endings and expand tabs (2 columns, like format.wrapText). */
function normalize(text: string): string {
	return String(text ?? "")
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ");
}

function leadingSpaces(line: string): number {
	let n = 0;
	while (n < line.length && line[n] === " ") n++;
	return n;
}

function isBlank(line: string): boolean {
	return line.trim() === "";
}

function matchFenceOpen(line: string): Fence | null {
	const m = /^ {0,3}(`{3,}|~{3,})/.exec(line);
	if (!m) return null;
	// CommonMark: a backtick fence's info string may not contain a backtick.
	if (m[1][0] === "`" && line.slice(m[0].length).includes("`")) return null;
	return { ch: m[1][0], len: m[1].length };
}

function matchFenceClose(line: string, fence: Fence): boolean {
	const m = /^ {0,3}(`{3,}|~{3,})[ ]*$/.exec(line);
	if (!m) return false;
	return m[1][0] === fence.ch && m[1].length >= fence.len;
}

function matchHeading(line: string): { level: number; text: string } | null {
	const m = /^ {0,3}(#{1,6})(?:[ ]+(.*))?$/.exec(line);
	if (!m) return null;
	const text = (m[2] ?? "")
		.replace(/[ ]+#+[ ]*$/, "")
		.replace(/[ ]+$/, "");
	return { level: m[1].length, text };
}

function isRule(line: string): boolean {
	const t = line.replace(/[ ]/g, "");
	if (t.length < 3) return false;
	return /^-+$/.test(t) || /^\*+$/.test(t) || /^_+$/.test(t);
}

function isQuote(line: string): boolean {
	return /^ {0,3}>/.test(line);
}

function stripQuoteMarker(line: string): string {
	return line.replace(/^ {0,3}> ?/, "");
}

interface ItemMatch {
	marker: string;
	ordered: boolean;
	content: string;
	contentIndent: number;
	indent: number;
}

function matchListItem(line: string): ItemMatch | null {
	const bullet = /^( *)([-*+])([ ]+)(.*)$/.exec(line);
	if (bullet) {
		const indent = bullet[1].length;
		return {
			marker: `${BULLET} `,
			ordered: false,
			content: bullet[4],
			contentIndent: indent + 1 + bullet[3].length,
			indent,
		};
	}
	const ord = /^( *)(\d{1,9})([.)])([ ]+)(.*)$/.exec(line);
	if (ord) {
		const indent = ord[1].length;
		return {
			marker: `${ord[2]}${ord[3]} `,
			ordered: true,
			content: ord[5],
			contentIndent: indent + ord[2].length + 1 + ord[4].length,
			indent,
		};
	}
	return null;
}

function isBlockStart(line: string): boolean {
	return (
		!!matchFenceOpen(line) ||
		!!matchHeading(line) ||
		isRule(line) ||
		isQuote(line) ||
		line.trimStart().startsWith("|")
	);
}

/** Strip the common leading indentation of a code block. */
function dedentCode(lines: string[]): string[] {
	let min = Infinity;
	for (const l of lines) {
		if (l.trim() === "") continue;
		const n = leadingSpaces(l);
		if (n < min) min = n;
	}
	if (!Number.isFinite(min) || min === 0) return lines.slice();
	return lines.map((l) => l.slice(Math.min(min, leadingSpaces(l))));
}

function parseBlocks(lines: string[]): Block[] {
	const blocks: Block[] = [];
	const para: string[] = [];
	let i = 0;

	const flushPara = () => {
		if (!para.length) return;
		blocks.push({ kind: "paragraph", lines: para.slice() });
		para.length = 0;
	};

	while (i < lines.length) {
		const line = lines[i];

		if (isBlank(line)) {
			flushPara();
			blocks.push({ kind: "blank" });
			i++;
			continue;
		}

		const fence = matchFenceOpen(line);
		if (fence) {
			flushPara();
			const body: string[] = [];
			i++;
			while (i < lines.length && !matchFenceClose(lines[i], fence)) {
				body.push(lines[i]);
				i++;
			}
			if (i < lines.length) i++; // consume the closing fence
			blocks.push({ kind: "code", lines: dedentCode(body) });
			continue;
		}

		const heading = matchHeading(line);
		if (heading) {
			flushPara();
			blocks.push({ kind: "heading", level: heading.level, text: heading.text });
			i++;
			continue;
		}

		if (isRule(line)) {
			flushPara();
			blocks.push({ kind: "rule" });
			i++;
			continue;
		}

		if (isQuote(line)) {
			flushPara();
			const body: string[] = [];
			while (i < lines.length && isQuote(lines[i])) {
				body.push(stripQuoteMarker(lines[i]));
				i++;
			}
			blocks.push({ kind: "quote", lines: body });
			continue;
		}

		const item = matchListItem(line);
		if (item) {
			flushPara();
			const body: string[] = [item.content];
			const ci = item.contentIndent;
			i++;
			while (i < lines.length) {
				const l = lines[i];
				if (isBlank(l)) break;
				const ind = leadingSpaces(l);
				const nested = matchListItem(l);
				if (nested && ind < ci) break; // sibling / outer item ends this one
				if (ind >= ci) {
					body.push(l.slice(ci));
					i++;
					continue;
				}
				if (isBlockStart(l)) break;
				body.push(l.replace(/^ +/, "")); // lazy continuation
				i++;
			}
			blocks.push({ kind: "item", marker: item.marker, ordered: item.ordered, lines: body });
			continue;
		}

		// Table rows and similar pipe-delimited text: keep one source line per
		// paragraph so the shape survives.
		if (line.trimStart().startsWith("|")) {
			flushPara();
			blocks.push({ kind: "paragraph", lines: [line.trim()] });
			i++;
			continue;
		}

		para.push(line.replace(/^ +/, "").replace(/ +$/, ""));
		i++;
	}

	flushPara();
	return blocks;
}

// ---------------------------------------------------------------------------
// Block rendering
// ---------------------------------------------------------------------------

function headingColor(level: number): string {
	if (level <= 1) return C_H1;
	if (level === 2) return C_H2;
	return C_H3;
}

function renderBlocks(blocks: Block[], width: number): Run[][] {
	const W = Math.max(1, width);
	const out: Run[][] = [];

	for (const b of blocks) {
		switch (b.kind) {
			case "blank": {
				out.push([]);
				break;
			}

			case "rule": {
				out.push([{ text: RULE_CHAR.repeat(W), codes: [C_RULE] }]);
				break;
			}

			case "paragraph": {
				const src = b.lines.join(" ").trim();
				if (!src) {
					out.push([]);
					break;
				}
				for (const l of wrapRuns(parseInline(src, []), W)) out.push(combineRuns([], l, W));
				break;
			}

			case "heading": {
				const style = [BOLD, headingColor(b.level)];
				const src = b.text.trim();
				if (!src) {
					out.push([]);
					break;
				}
				for (const l of wrapRuns(parseInline(src, style), W)) out.push(combineRuns([], l, W));
				break;
			}

			case "code": {
				const gutter: Run[] = [{ text: `${GUTTER} `, codes: [C_GUTTER] }];
				const fit = fitPrefixes(gutter, gutter, W);
				const bare: Run[] = fit.first.length ? [{ text: GUTTER, codes: [C_GUTTER] }] : [];
				for (const line of b.lines) {
					for (const piece of breakPlain(line, fit.innerWidth)) {
						out.push(
							piece === ""
								? combineRuns(bare, [], W)
								: combineRuns(fit.first, [{ text: piece, codes: [] }], W),
						);
					}
				}
				break;
			}

			case "quote": {
				const prefix: Run[] = [{ text: `${QUOTE_BAR} `, codes: [ITALIC, DIM, C_QUOTE] }];
				const fit = fitPrefixes(prefix, prefix, W);
				const inner = renderBlocks(parseBlocks(b.lines), fit.innerWidth);
				if (!inner.length) inner.push([]);
				for (const line of inner) out.push(combineRuns(fit.first, line, W));
				break;
			}

			case "item": {
				const markerRuns: Run[] = [
					{ text: b.marker, codes: b.ordered ? [C_ORDER] : [C_MARKER] },
				];
				const contRuns: Run[] = [{ text: " ".repeat(plainWidth(b.marker)), codes: [] }];
				const fit = fitPrefixes(markerRuns, contRuns, W);
				const inner = renderBlocks(parseBlocks(b.lines), fit.innerWidth);
				if (!inner.length) inner.push([]);
				for (let k = 0; k < inner.length; k++) {
					out.push(combineRuns(k === 0 ? fit.first : fit.cont, inner[k], W));
				}
				break;
			}
		}
	}

	return out;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Render markdown to wrapped, styled lines. Every returned line's plain
 * display width is <= max(1, width). Always returns at least one line.
 * Segment `text` is always plain (no escape sequences) — styling lives in
 * `codes`, exactly like render.ts's internal `Seg`.
 */
export function markdownLines(text: string, width: number): MdSeg[][] {
	const W = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
	const src = normalize(text);
	const raw = src.split("\n");

	let runs: Run[][];
	try {
		runs = renderBlocks(parseBlocks(raw), W);
	} catch {
		// A renderer must never throw: fall back to the raw text, wrapped.
		runs = wrapRuns(parseInline(src.replace(/\n+/g, " ").trim(), []), W);
	}
	if (!runs.length) runs = [[]];

	const out: MdSeg[][] = [];
	for (const line of runs) {
		// Hard invariant: no line is ever wider than the requested width.
		out.push(truncateRuns(trimRuns(line), W).map((r) => ({ text: r.text, codes: r.codes.slice() })));
	}
	return out;
}

/** Plain-text (no ANSI) version of the same layout. */
export function markdownToPlain(text: string, width: number): string[] {
	return markdownLines(text, width).map((line) => line.map((s) => s.text).join(""));
}
