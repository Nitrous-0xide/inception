import { describe, expect, test } from "bun:test";
import {
	ANSI,
	bg,
	charWidth,
	fg,
	formatDuration,
	oneLine,
	padAnsi,
	plainWidth,
	sgr,
	strWidth,
	stripAnsi,
	truncateAnsi,
	truncatePlain,
	wrapText,
} from "../src/format";

describe("charWidth", () => {
	test("ASCII and controls", () => {
		expect(charWidth(0)).toBe(0);
		expect(charWidth(0x1b)).toBe(0); // ESC
		expect(charWidth(0x0a)).toBe(0);
		expect(charWidth(0x7f)).toBe(0);
		expect(charWidth(0x9f)).toBe(0);
		expect(charWidth(0x20)).toBe(1);
		expect(charWidth(0x7e)).toBe(1);
		expect(charWidth(0xa0)).toBe(1);
	});

	test("combining marks and zero-width code points", () => {
		expect(charWidth(0x0301)).toBe(0); // combining acute accent
		expect(charWidth(0x036f)).toBe(0);
		expect(charWidth(0x1ab0)).toBe(0);
		expect(charWidth(0xfe0f)).toBe(0); // variation selector
		expect(charWidth(0x200b)).toBe(0);
		expect(charWidth(0x200d)).toBe(0); // ZWJ
		expect(charWidth(0xfeff)).toBe(0);
	});

	test("CJK, Hangul, fullwidth, emoji are double width", () => {
		expect(charWidth(0x4f60)).toBe(2); // 你
		expect(charWidth(0x597d)).toBe(2); // 好
		expect(charWidth(0xac00)).toBe(2); // 가
		expect(charWidth(0x3000)).toBe(2); // ideographic space
		expect(charWidth(0xff01)).toBe(2); // fullwidth !
		expect(charWidth(0x1f600)).toBe(2); // 😀
		expect(charWidth(0x1f680)).toBe(2); // 🚀
		expect(charWidth(0x1f916)).toBe(2); // 🤖
		expect(charWidth(0x1f9ea)).toBe(2); // 🧪
		expect(charWidth(0x1fa84)).toBe(2); // 🪄
		expect(charWidth(0x303f)).toBe(1); // explicitly excluded from CJK range
	});
});

describe("plainWidth / strWidth", () => {
	test("plainWidth counts display columns", () => {
		expect(plainWidth("")).toBe(0);
		expect(plainWidth("hello")).toBe(5);
		expect(plainWidth("你好")).toBe(4);
		expect(plainWidth("a你😀")).toBe(5);
		expect(plainWidth("e\u0301")).toBe(1);
		expect(plainWidth("\u0301")).toBe(0);
	});

	test("strWidth ignores ANSI escape sequences", () => {
		expect(strWidth("\x1b[31mhi\x1b[0m")).toBe(2);
		expect(strWidth("\x1b[1;32m你好\x1b[0m")).toBe(4);
		expect(strWidth(`${fg(196)}${bg(17)}a${ANSI.reset}`)).toBe(1);
		expect(strWidth(`${ANSI.bold}x${ANSI.reset}${ANSI.dim}y${ANSI.reset}`)).toBe(2);
		expect(strWidth("\x1b[?25lhmm\x1b[?25h")).toBe(3);
		expect(strWidth("plain")).toBe(plainWidth("plain"));
	});

	test("stripAnsi removes SGR and control sequences", () => {
		expect(stripAnsi(`\x1b[31mred\x1b[0m`)).toBe("red");
		expect(stripAnsi(`${sgr(1, 31)}x${sgr(0)}`)).toBe("x");
		expect(stripAnsi("\x1b[2J\x1b[Hhome")).toBe("home");
	});
});

describe("truncatePlain", () => {
	test("returns short strings unchanged and handles non-positive widths", () => {
		expect(truncatePlain("hello", 10)).toBe("hello");
		expect(truncatePlain("hello", 5)).toBe("hello");
		expect(truncatePlain("hello", 4)).toBe("hel…");
		expect(truncatePlain("hello", 0)).toBe("");
		expect(truncatePlain("hello", -5)).toBe("");
	});

	test("handles wide characters and custom ellipsis", () => {
		expect(truncatePlain("你好世界", 5)).toBe("你好…");
		expect(truncatePlain("😀😀😀", 5)).toBe("😀😀…");
		expect(truncatePlain("abcdefgh", 7, "...")).toBe("abcd...");
		expect(truncatePlain("abcdef", 2, "..")).toBe("..");
		expect(truncatePlain("hello", 1)).toBe("…");
	});

	test("never exceeds the requested display width", () => {
		const samples = ["hello world", "你好世界你好", "😀😀😀", "a你😀b", "e\u0301e\u0301"];
		for (const s of samples) {
			for (let w = 1; w <= 10; w++) {
				const out = truncatePlain(s, w);
				expect(plainWidth(out)).toBeLessThanOrEqual(w);
			}
		}
	});
});

describe("truncateAnsi", () => {
	test("returns strings that already fit unchanged", () => {
		const styled = "\x1b[31mhi\x1b[0m";
		expect(truncateAnsi(styled, 10)).toBe(styled);
		expect(truncateAnsi("abc", 3)).toBe("abc");
		expect(truncateAnsi("abc", 0)).toBe("");
	});

	test("appends ellipsis and preserves ANSI prefixes before the cut", () => {
		expect(truncateAnsi("abcdef", 4)).toBe("abc…");
		expect(truncateAnsi("\x1b[31mabcdef\x1b[0m", 4)).toBe("\x1b[31mabc…");
		expect(stripAnsi(truncateAnsi("\x1b[31mabcdef\x1b[0m", 4))).toBe("abc…");
		expect(strWidth(truncateAnsi("\x1b[31mabcdef\x1b[0m", 4))).toBe(4);

		const split = truncateAnsi("\x1b[31mab\x1b[0mcdef", 4);
		expect(stripAnsi(split)).toBe("abc…");
		expect(split).toContain("\x1b[31m");
		expect(split).toContain("\x1b[0m");
		expect(strWidth(split)).toBe(4);

		expect(stripAnsi(truncateAnsi("\x1b[32m你好世界\x1b[0m", 5))).toBe("你好…");
		expect(strWidth(truncateAnsi("\x1b[32m你好世界\x1b[0m", 5))).toBe(5);
	});

	test("never exceeds the requested display width", () => {
		const samples = [
			"\x1b[31mhello world\x1b[0m",
			"\x1b[1;34m你好世界\x1b[0m",
			"\x1b[33m😀😀😀\x1b[0m",
		];
		for (const s of samples) {
			for (let w = 1; w <= 10; w++) {
				const out = truncateAnsi(s, w);
				expect(strWidth(out)).toBeLessThanOrEqual(w);
				expect(plainWidth(stripAnsi(out))).toBeLessThanOrEqual(w);
			}
		}
	});
});

describe("padAnsi", () => {
	test("pads to exact display widths with all alignments", () => {
		expect(padAnsi("hi", 5)).toBe("hi   ");
		expect(padAnsi("hi", 5, "left")).toBe("hi   ");
		expect(padAnsi("hi", 5, "right")).toBe("   hi");
		expect(padAnsi("hi", 5, "center")).toBe(" hi  ");
		expect(padAnsi("hi", 6, "center")).toBe("  hi  ");
		expect(padAnsi("abc", 3)).toBe("abc");
	});

	test("truncates when input is wider than the target", () => {
		expect(padAnsi("abcdef", 4)).toBe("abc…");
		expect(strWidth(padAnsi("abcdef", 4))).toBe(4);
		const styled = padAnsi("\x1b[31mhi\x1b[0m", 5, "right");
		expect(styled).toBe("   \x1b[31mhi\x1b[0m");
		expect(strWidth(styled)).toBe(5);
	});

	test("always produces the exact requested width", () => {
		const inputs = ["", "hi", "\x1b[31mhello\x1b[0m", "你好世界", "abcdefghij"];
		for (const s of inputs) {
			for (const align of ["left", "right", "center"] as const) {
				for (let w = 1; w <= 8; w++) {
					expect(strWidth(padAnsi(s, w, align))).toBe(w);
				}
			}
		}
	});
});

describe("wrapText", () => {
	test("wraps words at spaces", () => {
		expect(wrapText("hello world this is a test", 10)).toEqual(["hello", "world this", "is a test"]);
		expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
		expect(wrapText("short", 10)).toEqual(["short"]);
	});

	test("breaks long words by display width", () => {
		expect(wrapText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
		expect(wrapText("hi abcdefghij", 4)).toEqual(["hi", "abcd", "efgh", "ij"]);
		expect(wrapText("你好世界你好", 5)).toEqual(["你好", "世界", "你好"]);
		expect(wrapText("😀😀😀", 4)).toEqual(["😀😀", "😀"]);
	});

	test("preserves explicit newlines and blank lines", () => {
		expect(wrapText("alpha\n\nbeta\ngamma", 20)).toEqual(["alpha", "", "beta", "gamma"]);
		expect(wrapText("a\r\nb", 5)).toEqual(["a", "b"]);
		expect(wrapText("a\n", 5)).toEqual(["a", ""]);
		expect(wrapText("", 10)).toEqual([""]);
		expect(wrapText("\n", 5)).toEqual(["", ""]);
	});

	test("normalizes tabs and drops leading whitespace on wrapped lines", () => {
		expect(wrapText("a\tb", 10)).toEqual(["a  b"]);
		expect(wrapText("   leading spaces", 10)).toEqual(["leading", "spaces"]);
		expect(wrapText("a     b", 4)).toEqual(["a", "b"]);
	});

	test("clamps tiny widths to one column", () => {
		expect(wrapText("ab", 0)).toEqual(["a", "b"]);
		expect(wrapText("ab", -3)).toEqual(["a", "b"]);
	});

	test("no wrapped line exceeds the requested width", () => {
		const samples = [
			"hello world this is a test",
			"supercalifragilisticexpialidocious",
			"你好世界你好世界",
			"😀😀😀😀😀",
			"one\n\ntwo three four",
			"a你😀b cdefghij",
		];
		for (const s of samples) {
			for (let w = 2; w <= 12; w++) {
				for (const line of wrapText(s, w)) {
					expect(plainWidth(line)).toBeLessThanOrEqual(w);
				}
			}
		}
	});
});

describe("oneLine", () => {
	test("collapses whitespace and truncates to width", () => {
		expect(oneLine("  hello\n\tworld  ", 100)).toBe("hello world");
		expect(oneLine("hello world", 8)).toBe("hello w…");
		expect(oneLine("你好世界", 5)).toBe("你好…");
		expect(oneLine("abc", 0)).toBe("");
		expect(oneLine("", 5)).toBe("");
	});

	test("never exceeds width", () => {
		for (let w = 1; w <= 8; w++) {
			expect(plainWidth(oneLine("hello\nworld 你好", w))).toBeLessThanOrEqual(w);
		}
	});
});

describe("formatDuration", () => {
	test("formats seconds, minutes and hours", () => {
		expect(formatDuration(0)).toBe("0s");
		expect(formatDuration(999)).toBe("0s");
		expect(formatDuration(1000)).toBe("1s");
		expect(formatDuration(59_000)).toBe("59s");
		expect(formatDuration(59_999)).toBe("59s");
		expect(formatDuration(60_000)).toBe("1m0s");
		expect(formatDuration(61_000)).toBe("1m1s");
		expect(formatDuration(3_599_000)).toBe("59m59s");
		expect(formatDuration(3_600_000)).toBe("1h0m");
		expect(formatDuration(3_661_000)).toBe("1h1m");
	});

	test("handles negative and non-finite values", () => {
		expect(formatDuration(-1)).toBe("0s");
		expect(formatDuration(-60_000)).toBe("0s");
		expect(formatDuration(Number.NaN)).toBe("0s");
		expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("0s");
	});
});
