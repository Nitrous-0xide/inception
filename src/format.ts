/**
 * Terminal formatting helpers: ANSI codes, unicode display width, wrapping,
 * padding and truncation. No external dependencies.
 */

export const ANSI = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	italic: "\x1b[3m",
	underline: "\x1b[4m",
	blink: "\x1b[5m",
	inverse: "\x1b[7m",
	strikethrough: "\x1b[9m",
	altScreenOn: "\x1b[?1049h",
	altScreenOff: "\x1b[?1049l",
	hideCursor: "\x1b[?25l",
	showCursor: "\x1b[?25h",
	bracketedPasteOn: "\x1b[?2004h",
	bracketedPasteOff: "\x1b[?2004l",
	syncOn: "\x1b[?2026h",
	syncOff: "\x1b[?2026l",
	clear: "\x1b[2J",
	home: "\x1b[H",
} as const;

export function fg(color: number | string): string {
	if (typeof color === "string") return color;
	return `\x1b[38;5;${color}m`;
}

export function bg(color: number | string): string {
	if (typeof color === "string") return color;
	return `\x1b[48;5;${color}m`;
}

export function sgr(...codes: Array<number | string>): string {
	return `\x1b[${codes.join(";")}m`;
}

// ---------------------------------------------------------------------------
// Width
// ---------------------------------------------------------------------------

/** Number of terminal columns occupied by one unicode code point. */
export function charWidth(cp: number): number {
	if (cp === 0) return 0;
	if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0; // control chars
	// Combining marks, variation selectors, zero-width characters.
	if (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		cp === 0x200b ||
		cp === 0x200c ||
		cp === 0x200d ||
		cp === 0xfeff
	) {
		return 0;
	}
	// East Asian wide / fullwidth and common emoji blocks.
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1f64f) ||
		(cp >= 0x1f680 && cp <= 0x1f6ff) ||
		(cp >= 0x1f900 && cp <= 0x1f9ff) ||
		(cp >= 0x1fa70 && cp <= 0x1faff) ||
		(cp >= 0x1f780 && cp <= 0x1f7ff) ||
		(cp >= 0x1f800 && cp <= 0x1f8ff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

const ANSI_RE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function stripAnsi(s: string): string {
	return s.replace(ANSI_RE, "");
}

/** Display width of a string, ignoring ANSI escape sequences. */
export function strWidth(s: string): number {
	const plain = stripAnsi(s);
	let width = 0;
	for (const ch of plain) {
		const cp = ch.codePointAt(0)!;
		width += charWidth(cp);
	}
	return width;
}

/** Width of plain (already stripped) text. */
export function plainWidth(s: string): number {
	let width = 0;
	for (const ch of s) width += charWidth(ch.codePointAt(0)!);
	return width;
}

// ---------------------------------------------------------------------------
// Truncation / padding (ANSI-aware)
// ---------------------------------------------------------------------------

/** Truncate a plain string to a display width. */
export function truncatePlain(s: string, width: number, ellipsis = "…"): string {
	if (width <= 0) return "";
	if (plainWidth(s) <= width) return s;
	const ellW = plainWidth(ellipsis);
	if (width <= ellW) return ellipsis.slice(0, width);
	const limit = width - ellW;
	let out = "";
	let w = 0;
	for (const ch of s) {
		const cw = charWidth(ch.codePointAt(0)!);
		if (w + cw > limit) break;
		out += ch;
		w += cw;
	}
	return out + ellipsis;
}

/**
 * Truncate an ANSI-styled string to a display width while preserving the
 * escape sequences that appear before the cut. The caller is responsible for
 * appending a reset if needed.
 */
export function truncateAnsi(s: string, width: number, ellipsis = "…"): string {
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
			// find end of escape sequence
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
	// If the original string had SGR styling and the cut happened inside it,
	// leave styles to the caller; do not append reset automatically.
	return out + ellipsis;
}

/** Pad an ANSI string with spaces to exactly `width` display columns. */
export function padAnsi(s: string, width: number, align: "left" | "right" | "center" = "left"): string {
	const truncated = truncateAnsi(s, width);
	const gap = Math.max(0, width - strWidth(truncated));
	if (gap === 0) return truncated;
	if (align === "right") return " ".repeat(gap) + truncated;
	if (align === "center") {
		const left = Math.floor(gap / 2);
		return " ".repeat(left) + truncated + " ".repeat(gap - left);
	}
	return truncated + " ".repeat(gap);
}

// ---------------------------------------------------------------------------
// Wrapping
// ---------------------------------------------------------------------------

/**
 * Word-wrap plain text to a display width. Preserves explicit newlines and
 * blank lines. Long words are broken by display width. Returns at least one
 * line (empty input -> [""]).
 */
export function wrapText(text: string, width: number): string[] {
	const w = Math.max(1, width);
	const normalized = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "  ");
	const paragraphs = normalized.split("\n");
	const out: string[] = [];

	for (const para of paragraphs) {
		if (para.length === 0) {
			out.push("");
			continue;
		}
		// Tokenize into runs of spaces and words.
		const tokens = para.match(/\s+|\S+/g) ?? [];
		let line = "";
		let lineW = 0;

		const flush = () => {
			out.push(line.replace(/\s+$/, ""));
			line = "";
			lineW = 0;
		};

		for (const token of tokens) {
			if (/^\s+$/.test(token)) {
				if (lineW === 0) continue; // drop leading whitespace on wrapped lines
				const sw = plainWidth(token);
				if (lineW + sw <= w) {
					line += token;
					lineW += sw;
				} else {
					flush();
				}
				continue;
			}
			const tw = plainWidth(token);
			if (lineW > 0 && lineW + tw > w) flush();
			if (tw <= w) {
				line += token;
				lineW += tw;
			} else {
				// Break long word by display width.
				for (const ch of token) {
					const cw = charWidth(ch.codePointAt(0)!);
					if (lineW > 0 && lineW + cw > w) flush();
					line += ch;
					lineW += cw;
				}
			}
		}
		out.push(line.replace(/\s+$/, ""));
	}
	return out.length ? out : [""];
}

// ---------------------------------------------------------------------------
// Misc formatting
// ---------------------------------------------------------------------------

export function pad2(n: number): string {
	return n < 10 ? `0${n}` : `${n}`;
}

export function formatClock(ts: number): string {
	const d = new Date(ts);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatShortClock(ts: number): string {
	const d = new Date(ts);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0s";
	const s = Math.floor(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${s % 60}s`;
	const h = Math.floor(m / 60);
	return `${h}h${m % 60}m`;
}

/** Collapse whitespace/newlines into a single line, truncated to width. */
export function oneLine(text: string, width: number, ellipsis = "…"): string {
	const collapsed = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	return truncatePlain(collapsed, width, ellipsis);
}

export function indentLines(text: string, prefix: string): string {
	return text
		.split("\n")
		.map((l) => (l.length ? prefix + l : prefix.trimEnd()))
		.join("\n");
}
