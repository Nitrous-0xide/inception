import { describe, expect, test } from "bun:test";
import {
	PASTED_IMAGE_TOKEN,
	PASTED_TEXT_MIN_CHARS,
	PASTED_TEXT_MIN_LINES,
	countPastedImageTokens,
	expandPastedTexts,
	formatPastedTextToken,
	pastedTextLineCount,
	removeNthPastedImageToken,
	sanitizePastedBlock,
	shouldCompressPastedText,
	stripPastedImageTokens,
} from "../src/paste";

describe("paste: long-text compression decisions", () => {
	test("thresholds and line counts", () => {
		expect(PASTED_TEXT_MIN_LINES).toBe(4);
		expect(PASTED_TEXT_MIN_CHARS).toBe(280);
		expect(shouldCompressPastedText("")).toBe(false);
		expect(shouldCompressPastedText("short single line")).toBe(false);
		expect(shouldCompressPastedText("two\nlines")).toBe(false);
		expect(shouldCompressPastedText("one\ntwo\nthree\nfour")).toBe(true);
		expect(shouldCompressPastedText("x".repeat(PASTED_TEXT_MIN_CHARS))).toBe(true);
		expect(shouldCompressPastedText("x".repeat(PASTED_TEXT_MIN_CHARS - 1))).toBe(false);
		expect(shouldCompressPastedText("a\r\nb\r\nc\r\nd")).toBe(true);

		expect(pastedTextLineCount("one\ntwo\nthree\nfour")).toBe(4);
		expect(pastedTextLineCount("a\r\nb\r\nc")).toBe(3);
		// long single line estimates wrapped rows at ~80 columns
		expect(pastedTextLineCount("x".repeat(300))).toBe(4);
		expect(pastedTextLineCount("short")).toBe(1);
	});

	test("token format and sanitized block preserves line structure", () => {
		expect(formatPastedTextToken(4)).toBe("[Pasted text ~4 lines]");
		expect(formatPastedTextToken(12)).toBe("[Pasted text ~12 lines]");
		expect(formatPastedTextToken(Number.NaN)).toBe("[Pasted text ~1 lines]");
		expect(sanitizePastedBlock("\x1b[31mred\x1b[0m\r\nnext\tcol\x00")).toBe("red\nnext  col");
	});

	test("expandPastedTexts replaces tokens in order and leaves unknown tokens alone", () => {
		expect(expandPastedTexts("plain", [])).toBe("plain");
		const token = formatPastedTextToken(4);
		const entries = [{ token, text: "a\nb\nc\nd", lines: 4 }];
		expect(expandPastedTexts(`look: ${token} ok`, entries)).toBe("look: a\nb\nc\nd ok");
		expect(expandPastedTexts("no token here", entries)).toBe("no token here");
		// multiple same-shape tokens pop their queued texts in order
		const two = [
			{ token, text: "FIRST", lines: 4 },
			{ token, text: "SECOND", lines: 4 },
		];
		expect(expandPastedTexts(`${token} and ${token}`, two)).toBe("FIRST and SECOND");
		// a token with no stored entry (e.g. hand-typed) is left as literal text
		expect(expandPastedTexts("[Pasted text ~9 lines]", two)).toBe("[Pasted text ~9 lines]");
	});
});

describe("paste: [Pasted image] tokens", () => {
	test("count / strip / remove nth", () => {
		expect(PASTED_IMAGE_TOKEN).toBe("[Pasted image]");
		expect(countPastedImageTokens("")).toBe(0);
		expect(countPastedImageTokens("describe [Pasted image] please")).toBe(1);
		expect(countPastedImageTokens("[Pasted image][Pasted image]")).toBe(2);

		expect(stripPastedImageTokens("describe [Pasted image] please")).toBe("describe please");
		expect(stripPastedImageTokens("[Pasted image] [Pasted image]")).toBe("");
		expect(stripPastedImageTokens("plain text")).toBe("plain text");
		expect(stripPastedImageTokens("a\n[Pasted image]\nb")).toBe("a\nb");

		expect(removeNthPastedImageToken("[Pasted image] [Pasted image]", 0)).toBe("[Pasted image]");
		expect(removeNthPastedImageToken("[Pasted image] [Pasted image]", 1)).toBe("[Pasted image]");
		expect(removeNthPastedImageToken("x [Pasted image] y [Pasted image] z", 1)).toBe("x [Pasted image] y z");
		// out-of-range / missing tokens are no-ops
		expect(removeNthPastedImageToken("x [Pasted image]", 5)).toBe("x [Pasted image]");
		expect(removeNthPastedImageToken("no tokens", 0)).toBe("no tokens");
	});
});
