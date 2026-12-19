import { describe, expect, test } from "bun:test";
import { markdownLines, markdownToPlain, type MdSeg } from "../src/markdown";
import { ANSI, fg, plainWidth, stripAnsi } from "../src/format";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Plain text of one rendered line. */
function lineText(line: MdSeg[]): string {
	return line.map((s) => s.text).join("");
}

/** All codes used on a line, flattened. */
function lineCodes(line: MdSeg[]): string[] {
	const out: string[] = [];
	for (const s of line) for (const c of s.codes) out.push(c);
	return out;
}

/** Plain text of the line containing `needle`, or undefined. */
function findLine(lines: MdSeg[][], needle: string): MdSeg[] | undefined {
	return lines.find((l) => lineText(l).includes(needle));
}

function textOf(runs: MdSeg[][]): string[] {
	return runs.map(lineText);
}

/** Assert the width invariant for every line, plus no ANSI inside seg text. */
function expectWidthInvariant(text: string, width: number): string[] {
	const lines = markdownLines(text, width);
	const limit = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
	expect(lines.length).toBeGreaterThanOrEqual(1);
	for (const line of lines) {
		const plain = lineText(line);
		expect(plainWidth(plain)).toBeLessThanOrEqual(limit);
		expect(stripAnsi(plain)).toBe(plain);
	}
	return textOf(lines);
}

const PARA_LOREM =
	"Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor " +
	"incididunt ut labore et dolore magna aliqua ut enim ad minim veniam quis nostrud.";

// ---------------------------------------------------------------------------
// Paragraph wrapping
// ---------------------------------------------------------------------------

describe("markdown paragraph wrapping", () => {
	test("plain paragraph wraps to the width and stays width-bounded", () => {
		for (const width of [1, 2, 3, 7, 10, 20, 40, 80, 200]) {
			expectWidthInvariant(PARA_LOREM, width);
		}
	});

	test("a wrapped paragraph loses no characters at any width", () => {
		for (const width of [1, 2, 3, 7, 10, 20, 40, 80, 200]) {
			const lines = markdownToPlain(PARA_LOREM, width);
			expect(lines.join("").replace(/\s+/g, "")).toBe(PARA_LOREM.replace(/\s+/g, ""));
		}
	});

	test("a paragraph wrapped at a comfortable width round-trips exactly", () => {
		for (const width of [12, 20, 40, 80, 200]) {
			const lines = markdownToPlain(PARA_LOREM, width);
			expect(lines.join(" ").replace(/\s+/g, " ")).toBe(PARA_LOREM);
		}
	});

	test("wraps greedily: fills lines up to the limit without exceeding it", () => {
		const width = 20;
		const lines = markdownToPlain("aaa bbb ccc ddd eee fff ggg hhh", width);
		expect(lines).toEqual(["aaa bbb ccc ddd eee", "fff ggg hhh"]);
		for (const l of lines) expect(plainWidth(l)).toBeLessThanOrEqual(width);
	});

	test("no paragraph styles are applied to plain text", () => {
		const lines = markdownLines("just plain words", 40);
		expect(lines.length).toBe(1);
		expect(lines[0].every((s) => s.codes.length === 0)).toBe(true);
		expect(lineText(lines[0])).toBe("just plain words");
	});

	test("source newlines inside a paragraph are joined, blank lines split blocks", () => {
		const lines = markdownToPlain("one\ntwo\n\nthree", 40);
		expect(lines).toEqual(["one two", "", "three"]);
	});
});

// ---------------------------------------------------------------------------
// Inline spans
// ---------------------------------------------------------------------------

describe("markdown inline spans", () => {
	test("bold survives wrapping and markers are removed", () => {
		const text = `alpha **beta gamma delta epsilon zeta eta** theta`;
		const lines = expectWidthInvariant(text, 12);
		expect(lines.join(" ").replace(/\s+/g, " ")).toBe(
			"alpha beta gamma delta epsilon zeta eta theta",
		);
		expect(lines.join("")).not.toContain("*");
		const styled = lines.filter((l) => lineCodes(markdownLines(text, 12)[lines.indexOf(l)]).includes(ANSI.bold));
		expect(styled.length).toBeGreaterThanOrEqual(1);
	});

	test("bold code is applied to the bold words on the wrapped lines", () => {
		const lines = markdownLines("prefix **bold words here** suffix", 12);
		let sawBold = false;
		for (const line of lines) {
			for (const seg of line) {
				if (seg.codes.includes(ANSI.bold)) {
					sawBold = true;
					expect(lineText([seg]).trim().length).toBeGreaterThan(0);
				}
			}
		}
		expect(sawBold).toBe(true);
	});

	test("italic via * and _ both work", () => {
		const a = markdownToPlain("*italic text*", 40);
		expect(a).toEqual(["italic text"]);
		const b = markdownToPlain("_italic text_", 40);
		expect(b).toEqual(["italic text"]);
		const codesA = lineCodes(markdownLines("*italic text*", 40)[0]);
		expect(codesA).toContain(ANSI.italic);
		const codesB = lineCodes(markdownLines("_italic text_", 40)[0]);
		expect(codesB).toContain(ANSI.italic);
	});

	test("bold+italic nest", () => {
		const lines = markdownLines("**bold _and italic_ all**", 40);
		const codes = lineCodes(lines[0]);
		expect(codes).toContain(ANSI.bold);
		expect(codes).toContain(ANSI.italic);
		expect(lineText(lines[0])).toBe("bold and italic all");
	});

	test("inline code keeps its content verbatim and is colored", () => {
		const lines = markdownLines("run `foo(1, 2)` now", 40);
		expect(lineText(lines[0])).toBe("run foo(1, 2) now");
		const codeSeg = lines[0].find((s) => s.text.includes("foo(1, 2)"));
		expect(codeSeg).toBeDefined();
		expect(codeSeg!.codes).toContain(fg(109));
	});

	test("inline code is not inline-parsed inside", () => {
		const lines = markdownLines("see `a **b** _c_ [d](e)` end", 60);
		expect(lineText(lines[0])).toBe("see a **b** _c_ [d](e) end");
		const plainOnly = markdownLines("see `a **b** _c_` end", 60)[0];
		expect(lineCodes(plainOnly)).not.toContain(ANSI.bold);
	});

	test("inline code with spaces does not lose characters when wrapped", () => {
		const src = "x `a code span with spaces inside it` y";
		const lines = expectWidthInvariant(src, 12);
		expect(lines.join("")).toContain("a code span with spaces inside it");
	});

	test("strikethrough uses the ANSI strike code", () => {
		const lines = markdownLines("this is ~~gone~~ now", 40);
		expect(lineText(lines[0])).toBe("this is gone now");
		expect(lineCodes(lines[0])).toContain(ANSI.strikethrough);
	});

	test("underscores inside identifiers are not emphasis", () => {
		expect(markdownToPlain("call my_func_name() today", 60)).toEqual([
			"call my_func_name() today",
		]);
	});
});

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

describe("markdown links", () => {
	test("link renders label styled plus dim url in parens", () => {
		const lines = markdownLines("see [the docs](https://example.com/x) here", 80);
		expect(lineText(lines[0])).toBe("see the docs (https://example.com/x) here");
		const label = lines[0].find((s) => s.text.includes("the docs"));
		expect(label).toBeDefined();
		expect(label!.codes).toContain(ANSI.bold);
		const url = lines[0].find((s) => s.text.includes("https://example.com/x"));
		expect(url).toBeDefined();
		expect(url!.codes).toContain(ANSI.dim);
	});

	test("link with inline markup inside the label", () => {
		const lines = markdownLines("[**bold** label](http://a.test)", 80);
		expect(lineText(lines[0])).toBe("bold label (http://a.test)");
	});

	test("link wraps without exceeding the width", () => {
		const src = "prefix [a fairly long label here](https://example.com/a/very/long/path) suffix";
		for (const width of [8, 16, 30]) expectWidthInvariant(src, width);
	});

	test("unclosed link bracket stays literal", () => {
		expect(markdownToPlain("see [not a link here", 60)).toEqual(["see [not a link here"]);
		expect(markdownToPlain("[label](unterminated", 60)).toEqual(["[label](unterminated"]);
	});

	test("image alt text is shown and the url is dropped", () => {
		expect(markdownToPlain("pic ![alt text](http://img.test/x.png) end", 80)).toEqual([
			"pic alt text end",
		]);
	});
});

// ---------------------------------------------------------------------------
// Headings
// ---------------------------------------------------------------------------

describe("markdown headings", () => {
	test("h1 is bold + distinct colour, text kept, markers removed", () => {
		const lines = markdownLines("# The Title", 40);
		expect(lineText(lines[0])).toBe("The Title");
		const codes = lineCodes(lines[0]);
		expect(codes).toContain(ANSI.bold);
		expect(codes).toContain(fg(111));
	});

	test("h2 and h3+ use different colours", () => {
		expect(lineCodes(markdownLines("## Two", 40)[0])).toContain(fg(110));
		expect(lineCodes(markdownLines("### Three", 40)[0])).toContain(fg(109));
		expect(lineCodes(markdownLines("###### Six", 40)[0])).toContain(fg(109));
	});

	test("heading text may contain inline markup", () => {
		const lines = markdownLines("# Title with `code` inside", 60);
		expect(lineText(lines[0])).toBe("Title with code inside");
	});

	test("heading keeps bold when it wraps and never exceeds width", () => {
		const src = "# a heading that is long enough to need wrapping across lines";
		const lines = expectWidthInvariant(src, 15);
		expect(lines.length).toBeGreaterThan(1);
		const runs = markdownLines(src, 15);
		for (const line of runs) expect(lineCodes(line)).toContain(ANSI.bold);
	});

	test("closing hashes are stripped", () => {
		expect(markdownToPlain("## Two ##", 40)).toEqual(["Two"]);
	});

	test("six hashes are a heading, seven are not", () => {
		expect(markdownLines("####### seven", 40)[0].some((s) => s.codes.includes(ANSI.bold))).toBe(
			false,
		);
	});
});

// ---------------------------------------------------------------------------
// Fenced code blocks
// ---------------------------------------------------------------------------

describe("markdown fenced code blocks", () => {
	test("code content is verbatim, got a gutter and no styling", () => {
		const src = ["```", "const x = 1;", "console.log(x);", "```"].join("\n");
		const lines = markdownLines(src, 40);
		expect(textOf(lines)).toEqual(["│ const x = 1;", "│ console.log(x);"]);
		for (const line of lines) {
			expect(lineCodes(line)).not.toContain(ANSI.bold);
			expect(lineCodes(line)).not.toContain(ANSI.italic);
		}
	});

	test("code content is not inline-parsed", () => {
		const src = ["```", "**not bold** `not code` [no](link)", "```"].join("\n");
		const lines = markdownLines(src, 60);
		expect(lineText(lines[0])).toBe("│ **not bold** `not code` [no](link)");
		expect(lineCodes(lines[0])).not.toContain(ANSI.bold);
	});

	test("tilde fences work, and an info string is dropped", () => {
		const src = ["~~~ts", "let a: number = 1;", "~~~"].join("\n");
		const lines = markdownLines(src, 40);
		expect(textOf(lines)).toEqual(["│ let a: number = 1;"]);
	});

	test("common indentation is stripped, relative indentation preserved", () => {
		const src = ["```", "    if (x) {", "      y();", "    }", "```"].join("\n");
		expect(textOf(markdownLines(src, 40))).toEqual([
			"│ if (x) {",
			"│   y();",
			"│ }",
		]);
	});

	test("blank lines inside a code block stay empty-ish lines", () => {
		const src = ["```", "a", "", "b", "```"].join("\n");
		const lines = textOf(markdownLines(src, 40));
		expect(lines.length).toBe(3);
		expect(lines[0]).toBe("│ a");
		expect(lines[1].trim()).toBe("│");
		expect(lines[2]).toBe("│ b");
	});

	test("long code lines are broken and never exceed the width", () => {
		const src = ["```", "const value = " + "x".repeat(200) + ";", "```"].join("\n");
		for (const width of [5, 12, 40]) expectWidthInvariant(src, width);
	});

	test("unterminated fence still renders the rest as code", () => {
		const src = ["```", "line one", "line two"].join("\n");
		expect(textOf(markdownLines(src, 40))).toEqual(["│ line one", "│ line two"]);
	});

	test("gutter is dropped when the width cannot hold it", () => {
		const src = ["```", "abc", "```"].join("\n");
		expect(textOf(markdownLines(src, 2))).toEqual(["ab", "c"]);
	});
});

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

describe("markdown lists", () => {
	test("bullet lists get a bullet marker", () => {
		const lines = textOf(markdownLines("- one\n- two\n- three", 40));
		expect(lines).toEqual(["• one", "• two", "• three"]);
	});

	test("all bullet characters are accepted", () => {
		expect(textOf(markdownLines("* a\n+ b\n- c", 40))).toEqual(["• a", "• b", "• c"]);
	});

	test("wrapped bullet items use a hanging indent", () => {
		const src = "- a bullet item with enough words that it must wrap";
		const lines = expectWidthInvariant(src, 16);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines[0].startsWith("• ")).toBe(true);
		for (const l of lines.slice(1)) expect(l.startsWith("  ")).toBe(true);
		expect(lines.join(" ").replace(/\s+/g, " ")).toBe(
			"• a bullet item with enough words that it must wrap",
		);
	});

	test("ordered lists keep their numbers with a hanging indent", () => {
		const lines = textOf(markdownLines("1. first\n2. second\n10. tenth", 40));
		expect(lines).toEqual(["1. first", "2. second", "10. tenth"]);
		const wrapped = textOf(
			markdownLines("1. an ordered item with enough words that it has to wrap", 16),
		);
		expect(wrapped[0].startsWith("1. ")).toBe(true);
		for (const l of wrapped.slice(1)) expect(l.startsWith("   ")).toBe(true);
	});

	test("nested bullets are indented further", () => {
		const lines = textOf(markdownLines("- outer\n  - inner\n- outer2", 40));
		expect(lines).toEqual(["• outer", "  • inner", "• outer2"]);
	});

	test("continuation lines that are indented to the item content column", () => {
		const lines = textOf(markdownLines("- first line\n  second line", 40));
		expect(lines).toEqual(["• first line second line"]);
	});

	test("inline markup works inside list items", () => {
		const lines = markdownLines("- item with **bold** text", 40);
		expect(lineText(lines[0])).toBe("• item with bold text");
		expect(lineCodes(lines[0])).toContain(ANSI.bold);
	});

	test("empty bullet item renders a bare marker", () => {
		expect(textOf(markdownLines("- ", 40))).toEqual(["•"]);
	});

	test("list-only line of text starting with a dash is a rule, not a list", () => {
		expect(textOf(markdownLines("---", 10))).toEqual(["─".repeat(10)]);
	});
});

// ---------------------------------------------------------------------------
// Blockquotes
// ---------------------------------------------------------------------------

describe("markdown blockquotes", () => {
	test("blockquote gets the bar marker in dim italic", () => {
		const lines = markdownLines("> quoted text", 40);
		expect(lineText(lines[0])).toBe("▏ quoted text");
		const codes = lineCodes(lines[0]);
		expect(codes).toContain(ANSI.dim);
		expect(codes).toContain(ANSI.italic);
	});

	test("multi-line quotes join and wrap with the bar on every line", () => {
		const src = "> a quote that keeps going and going until it has to wrap somewhere";
		const lines = expectWidthInvariant(src, 20);
		expect(lines.length).toBeGreaterThan(1);
		for (const l of lines) expect(l.startsWith("▏ ")).toBe(true);
	});

	test("quotes may contain inline markup and nested blocks", () => {
		const lines = markdownLines("> quote with **bold** and `code`", 60);
		expect(lineText(lines[0])).toBe("▏ quote with bold and code");
		expect(lineCodes(lines[0])).toContain(ANSI.bold);
	});

	test("nested quotes stack the bar", () => {
		const lines = textOf(markdownLines("> outer\n> > inner", 40));
		expect(lines[0]).toBe("▏ outer");
		expect(lines[1]).toBe("▏ ▏ inner");
	});
});

// ---------------------------------------------------------------------------
// Horizontal rules and blank lines
// ---------------------------------------------------------------------------

describe("markdown rules and blank lines", () => {
	test("each rule spelling renders a box-drawing rule of the width", () => {
		for (const src of ["---", "***", "___", "- - -", "**********"]) {
			expect(textOf(markdownLines(src, 12))).toEqual(["─".repeat(12)]);
		}
	});

	test("the rule line is dim and has exactly the requested width", () => {
		const lines = markdownLines("---", 7);
		expect(plainWidth(lineText(lines[0]))).toBe(7);
		expect(lineCodes(lines[0])).toContain(fg(240));
	});

	test("it is a rule only when it is alone on the line", () => {
		expect(textOf(markdownLines("--- not a rule", 40))).toEqual(["--- not a rule"]);
		expect(textOf(markdownLines("text ---", 40))).toEqual(["text ---"]);
	});

	test("blank lines are preserved", () => {
		const lines = textOf(markdownLines("first\n\nsecond", 40));
		expect(lines).toEqual(["first", "", "second"]);
	});

	test("several consecutive blank lines are preserved", () => {
		const lines = textOf(markdownLines("a\n\n\n\nb", 40));
		expect(lines).toEqual(["a", "", "", "", "b"]);
	});

	test("a blank line between paragraphs keeps them separate", () => {
		expect(textOf(markdownLines("para one\n\npara two", 40))).toEqual([
			"para one",
			"",
			"para two",
		]);
	});

	test("a rule between blocks renders inline", () => {
		const lines = textOf(markdownLines("above\n\n---\n\nbelow", 6));
		expect(lines).toEqual(["above", "", "──────", "", "below"]);
	});
});

// ---------------------------------------------------------------------------
// Degenerate input
// ---------------------------------------------------------------------------

describe("markdown degenerate input", () => {
	test("empty string returns at least one line", () => {
		const lines = markdownLines("", 40);
		expect(lines.length).toBe(1);
		expect(lineText(lines[0])).toBe("");
		expect(markdownToPlain("", 40)).toEqual([""]);
	});

	test("whitespace-only input does not throw and stays width-bounded", () => {
		for (const src of ["   ", "\n", "\n\n", "\t", " \n \n "]) {
			expectWidthInvariant(src, 10);
		}
	});

	test("undefined-ish input is tolerated", () => {
		expect(markdownToPlain(undefined as unknown as string, 20)).toEqual([""]);
		expect(markdownToPlain(null as unknown as string, 20)).toEqual([""]);
	});

	test("width 1 never exceeds one column", () => {
		const src = "# Heading\n\n- bullet with words\n\n> quote\n\n`code span`\n\n---";
		expectWidthInvariant(src, 1);
		expectWidthInvariant(src, 0);
		expectWidthInvariant(src, -5);
	});

	test("width 0 behaves like width 1", () => {
		expect(textOf(markdownLines("ab", 0))).toEqual(["a", "b"]);
	});

	test("non-finite widths degrade to width 1 instead of hanging", () => {
		expectWidthInvariant("hello world", Number.NaN);
		expectWidthInvariant("hello world", Number.POSITIVE_INFINITY);
	});

	test("very long unbroken word is broken by display width", () => {
		const word = "x".repeat(100);
		const lines = expectWidthInvariant(word, 12);
		expect(lines.join("")).toBe(word);
		expect(lines.length).toBe(Math.ceil(100 / 12));
	});

	test("very long unbroken word keeps its styling across the break", () => {
		const word = "y".repeat(30);
		const runs = markdownLines(`**${word}**`, 10);
		expect(runs.length).toBe(3);
		for (const line of runs) {
			expect(lineCodes(line)).toContain(ANSI.bold);
			expect(lineText(line)).toBe("y".repeat(10));
		}
	});

	test("very long unbroken inline code line stays width-bounded", () => {
		const src = "`" + "z".repeat(120) + "`";
		const lines = expectWidthInvariant(src, 9);
		expect(lines.join("")).toBe("z".repeat(120));
	});

	test("wide (CJK) characters count as two columns", () => {
		const src = "日本語のテキストです";
		const lines = expectWidthInvariant(src, 6);
		expect(lines.join("")).toBe(src);
	});

	test("CRLF input matches LF input", () => {
		const lf = "first line\n\n- item one\n- item two\n\n```\ncode\n```";
		const crlf = lf.replace(/\n/g, "\r\n");
		expect(textOf(markdownLines(crlf, 20))).toEqual(textOf(markdownLines(lf, 20)));
		expect(textOf(markdownLines(crlf, 20))).toEqual([
			"first line",
			"",
			"• item one",
			"• item two",
			"",
			"│ code",
		]);
	});

	test("tabs are expanded, not emitted raw", () => {
		const lines = textOf(markdownLines("a\tb", 40));
		expect(lines).toEqual(["a  b"]);
		expect(lines.join("")).not.toContain("\t");
	});

	test("tabs inside code blocks are expanded and indentation kept", () => {
		const lines = textOf(markdownLines("```\n\tindented\n\t\tmore\n```", 40));
		expect(lines).toEqual(["│ indented", "│   more"]);
	});

	test("CR alone is treated as a newline", () => {
		expect(textOf(markdownLines("a\rb", 40))).toEqual(["a b"]);
	});
});

// ---------------------------------------------------------------------------
// Non-markdown block constructs
// ---------------------------------------------------------------------------

describe("markdown passthrough blocks", () => {
	test("tables render as plain text on separate lines", () => {
		const src = ["| a | b |", "| --- | --- |", "| 1 | 2 |"].join("\n");
		const lines = textOf(markdownLines(src, 60));
		expect(lines).toEqual(["| a | b |", "| --- | --- |", "| 1 | 2 |"]);
	});

	test("html renders as plain text", () => {
		const lines = textOf(markdownLines("<div class=\"x\">hi</div>", 60));
		expect(lines).toEqual(["<div class=\"x\">hi</div>"]);
	});

	test("table rows are wrapped when the width is too small", () => {
		const src = "| aaaa | bbbb | cccc |";
		for (const width of [4, 9, 20]) expectWidthInvariant(src, width);
	});

	test("setext heading text is kept but not styled as a heading", () => {
		const lines = markdownLines("Title\n=====", 40);
		const codes = lineCodes(lines[0]);
		expect(lineText(lines[0])).toBe("Title =====");
		expect(codes).not.toContain(fg(111));
	});
});

// ---------------------------------------------------------------------------
// Unmatched markers
// ---------------------------------------------------------------------------

describe("markdown unmatched markers degrade to literal text", () => {
	test("unmatched bold marker is kept", () => {
		expect(markdownToPlain("a ** b", 40)).toEqual(["a ** b"]);
		expect(markdownToPlain("a **b", 40)).toEqual(["a **b"]);
		expect(markdownToPlain("a *b", 40)).toEqual(["a *b"]);
		expect(markdownToPlain("a _b", 40)).toEqual(["a _b"]);
		expect(markdownToPlain("a ~~b", 40)).toEqual(["a ~~b"]);
	});

	test("unmatched marker loses none of its characters", () => {
		for (const src of ["a *b", "a **b", "a `b", "a [b", "a ~~b", "a _b c"]) {
			expect(markdownToPlain(src, 60).join(" ")).toBe(src);
		}
	});

	test("unmatched backtick is literal", () => {
		const lines = markdownLines("a stray ` tick", 40);
		expect(lineText(lines[0])).toBe("a stray ` tick");
		expect(lineCodes(lines[0])).not.toContain(fg(109));
	});

	test("math-like stars stay literal", () => {
		expect(markdownToPlain("2 * 3 * 4 = 24", 40)).toEqual(["2 * 3 * 4 = 24"]);
	});

	test("backslash escapes yield literal characters", () => {
		expect(markdownToPlain("\\*not italic\\* and \\`not code\\`", 60)).toEqual([
			"*not italic* and `not code`",
		]);
	});

	test("escaped asterisks are not styled", () => {
		const lines = markdownLines("\\*\\*literal\\*\\*", 40);
		expect(lineText(lines[0])).toBe("**literal**");
		expect(lineCodes(lines[0])).toEqual([]);
	});
});

// ---------------------------------------------------------------------------
// markdownToPlain
// ---------------------------------------------------------------------------

describe("markdownToPlain", () => {
	const doc = [
		"# Title",
		"",
		"A paragraph with **bold**, *italic*, `code` and a [link](http://x.test).",
		"",
		"- bullet one",
		"- bullet two",
		"",
		"1. ordered",
		"",
		"> quote",
		"",
		"---",
		"",
		"```",
		"code()",
		"```",
	].join("\n");

	test("strips every ANSI code", () => {
		const plain = markdownToPlain(doc, 40);
		for (const line of plain) {
			expect(stripAnsi(line)).toBe(line);
			expect(line).not.toContain("\x1b");
		}
	});

	test("matches the widths of the styled rendering", () => {
		for (const width of [1, 10, 25, 40, 80]) {
			const styled = markdownLines(doc, width);
			const plain = markdownToPlain(doc, width);
			expect(plain.length).toBe(styled.length);
			for (let i = 0; i < styled.length; i++) {
				expect(lineText(styled[i])).toBe(plain[i]);
				expect(plainWidth(plain[i])).toBeLessThanOrEqual(Math.max(1, width));
			}
		}
	});

	test("never emits escape sequences in segment text", () => {
		for (const line of markdownLines(doc, 30)) {
			for (const seg of line) expect(seg.text).not.toContain("\x1b");
		}
	});

	test("segment codes are all real SGR sequences or colour codes", () => {
		for (const line of markdownLines(doc, 30)) {
			for (const seg of line) {
				for (const code of seg.codes) {
					expect(code.startsWith("\x1b[")).toBe(true);
					expect(code.endsWith("m")).toBe(true);
				}
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Determinism, invariants and API shape
// ---------------------------------------------------------------------------

describe("markdown determinism and invariants", () => {
	const doc = [
		"# Heading one",
		"",
		"Intro paragraph that is long enough to wrap at most widths, with **bold**,",
		"_italic_, `code`, ~~strike~~ and [a link](https://example.com/page).",
		"",
		"## Section",
		"",
		"- bullet with `code` inside",
		"- bullet with enough words that it definitely has to wrap somewhere",
		"  - nested bullet",
		"",
		"3. ordered item",
		"4. another ordered item",
		"",
		"> a quoted line",
		"> > a nested quote",
		"",
		"---",
		"",
		"```ts",
		"export const x = { a: 1 };",
		"",
		"    indented();",
		"```",
		"",
		"| table | cell |",
		"| --- | --- |",
		"",
		"<span>html</span>",
		"",
		"trailing paragraph with a very long word: " + "w".repeat(80),
		"",
	].join("\n");

	test("the same input renders identically every time", () => {
		for (const width of [1, 3, 13, 40, 100]) {
			const a = markdownLines(doc, width);
			const b = markdownLines(doc, width);
			expect(JSON.stringify(a)).toBe(JSON.stringify(b));
			expect(markdownToPlain(doc, width)).toEqual(markdownToPlain(doc, width));
		}
	});

	test("no line ever exceeds the width across all widths", () => {
		for (let width = 1; width <= 90; width++) {
			for (const line of markdownToPlain(doc, width)) {
				expect(plainWidth(line)).toBeLessThanOrEqual(Math.max(1, width));
			}
		}
	});

	test("no line has trailing whitespace outside code", () => {
		const prose = doc.replace(/```[\s\S]*?```/g, "");
		for (let width = 1; width <= 90; width += 3) {
			for (const line of markdownToPlain(prose, width)) {
				expect(line).toBe(line.replace(/ +$/, ""));
			}
		}
	});

	test("rendering never throws for hostile input", () => {
		const hostile = [
			"",
			"#",
			"######",
			"```",
			"~~~~",
			"|",
			">",
			"-",
			"1.",
			"[](",
			"](",
			"![](x)",
			"***",
			"*".repeat(50),
			"`".repeat(50),
			"[".repeat(50),
			"> ".repeat(50),
			"- ".repeat(50),
			"\u0000\u0001",
			"🎉".repeat(20),
			"a".repeat(500),
		];
		for (const src of hostile) {
			for (const width of [1, 5, 40]) {
				expect(() => markdownLines(src, width)).not.toThrow();
				expectWidthInvariant(src, width);
			}
		}
	});

	test("blocks are separated exactly as the source separates them", () => {
		const lines = markdownToPlain("# H\n\npara\n\n- item\n\n> q\n\n---", 20);
		expect(lines).toEqual(["H", "", "para", "", "• item", "", "▏ q", "", "─".repeat(20)]);
	});

	test("the API shape is a plain { text, codes } segment list", () => {
		const lines = markdownLines("# **x**", 10);
		expect(Array.isArray(lines)).toBe(true);
		expect(Array.isArray(lines[0])).toBe(true);
		for (const seg of lines[0]) {
			expect(typeof seg.text).toBe("string");
			expect(Array.isArray(seg.codes)).toBe(true);
			for (const code of seg.codes) expect(typeof code).toBe("string");
		}
	});

	test("no empty segments are emitted", () => {
		for (const width of [1, 7, 40]) {
			for (const line of markdownLines(doc, width)) {
				for (const seg of line) expect(seg.text.length).toBeGreaterThan(0);
			}
		}
	});

	test("findLine helper sanity: the doc renders the expected markers", () => {
		const lines = markdownLines(doc, 40);
		expect(findLine(lines, "Heading one")).toBeDefined();
		expect(findLine(lines, "• bullet with code inside")).toBeDefined();
		expect(findLine(lines, "▏ a quoted line")).toBeDefined();
		expect(findLine(lines, "│ export const x = { a: 1 };")).toBeDefined();
	});
});
