import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compareSemver,
	expectedHashFromSums,
	installBinary,
	isNewerVersion,
	isStandaloneBinary,
	maybeSelfUpdate,
	normalizeVersionTag,
	parseSemver,
	selectAssetName,
	sha256File,
} from "../src/update";

describe("semver helpers", () => {
	test("parseSemver handles tags, whitespace and invalid input", () => {
		expect(parseSemver("v0.1.2")).toEqual([0, 1, 2]);
		expect(parseSemver("1.10.3")).toEqual([1, 10, 3]);
		expect(parseSemver("  v2.0.0-rc.1 ")).toEqual([2, 0, 0]);
		expect(parseSemver("latest")).toBeNull();
		expect(parseSemver("")).toBeNull();
		expect(parseSemver("v1.2")).toBeNull();
	});

	test("compareSemver orders major/minor/patch", () => {
		expect(compareSemver([0, 1, 2], [0, 1, 2])).toBe(0);
		expect(compareSemver([0, 2, 0], [0, 1, 9])).toBe(1);
		expect(compareSemver([0, 1, 9], [0, 2, 0])).toBe(-1);
		expect(compareSemver([1, 0, 0], [0, 99, 99])).toBe(1);
	});

	test("isNewerVersion only updates when latest is strictly newer", () => {
		expect(isNewerVersion("v0.1.2", "0.1.1")).toBe(true);
		expect(isNewerVersion("v0.1.2", "v0.1.2")).toBe(false);
		expect(isNewerVersion("v0.1.1", "0.1.2")).toBe(false);
		expect(isNewerVersion("v0.10.0", "0.9.9")).toBe(true);
		expect(isNewerVersion("garbage", "0.1.2")).toBe(false);
		expect(isNewerVersion("v0.1.2", "garbage")).toBe(false);
	});

	test("normalizeVersionTag strips v prefix and normalizes", () => {
		expect(normalizeVersionTag("v0.1.2")).toBe("0.1.2");
		expect(normalizeVersionTag("0.1.2")).toBe("0.1.2");
		expect(normalizeVersionTag("v1.2.3-beta")).toBe("1.2.3");
	});
});

describe("asset selection", () => {
	test("selects the right binary for linux/windows and x64/arm64", () => {
		expect(selectAssetName("linux", "x64")).toBe("inception-linux-x64");
		expect(selectAssetName("linux", "arm64")).toBe("inception-linux-arm64");
		expect(selectAssetName("win32", "x64")).toBe("inception-windows-x64.exe");
		expect(selectAssetName("win32", "arm64")).toBe("inception-windows-arm64.exe");
		expect(selectAssetName("darwin", "arm64")).toBeNull();
		expect(selectAssetName("linux", "ia32")).toBeNull();
	});
});

describe("SHA256SUMS parsing", () => {
	const hashA = "a".repeat(64);
	const hashB = "b".repeat(64);

	test("matches plain and binary-mode entries, ignores other assets", () => {
		const sums = [
			`${hashA}  inception-linux-x64`,
			`${hashB} *inception-windows-x64.exe`,
			`${hashA}  install.sh`,
		].join("\r\n");
		expect(expectedHashFromSums(sums, "inception-linux-x64")).toBe(hashA);
		expect(expectedHashFromSums(sums, "inception-windows-x64.exe")).toBe(hashB);
		expect(expectedHashFromSums(sums, "inception-linux-arm64")).toBeNull();
		expect(expectedHashFromSums("", "inception-linux-x64")).toBeNull();
		expect(expectedHashFromSums("not-a-hash  inception-linux-x64", "inception-linux-x64")).toBeNull();
	});
});

describe("installBinary", () => {
	test("atomically replaces an existing binary and marks it executable", async () => {
		const dir = mkdtempSync(join(tmpdir(), "inc-update-test-"));
		try {
			const target = join(dir, "inception");
			const tmp = join(dir, "downloaded");
			writeFileSync(target, "old-binary");
			writeFileSync(tmp, "new-binary-content");
			installBinary(tmp, target);
			expect(readFileSync(target, "utf8")).toBe("new-binary-content");
			if (process.platform !== "win32") {
				expect(statSync(target).mode & 0o111).not.toBe(0);
			}
			// No staging/temp leftovers remain.
			const leftovers = require("node:fs")
				.readdirSync(dir)
				.filter((f: string) => f !== "inception" && f !== "downloaded");
			expect(leftovers).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	test("sha256File matches node crypto", async () => {
		const dir = mkdtempSync(join(tmpdir(), "inc-update-sha-"));
		try {
			const file = join(dir, "blob");
			const data = Buffer.from("hello inception update\n".repeat(1000));
			writeFileSync(file, data);
			const expected = createHash("sha256").update(data).digest("hex");
			expect(await sha256File(file)).toBe(expected);
		} finally {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});
});

describe("dev-mode safety", () => {
	test("running under bun (source mode) is not treated as a standalone binary", () => {
		expect(isStandaloneBinary()).toBe(false);
	});

	test("maybeSelfUpdate is a fast no-op in source mode (no network, no files changed)", async () => {
		const started = Date.now();
		const res = await maybeSelfUpdate();
		expect(res.updated).toBe(false);
		expect(Date.now() - started).toBeLessThan(500);
	});
});
