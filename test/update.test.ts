import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compareSemver,
	createProgressReporter,
	expectedHashFromSums,
	formatMegabytes,
	formatProgressLine,
	installBinary,
	isNewerVersion,
	isProgressQuiet,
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

/* ------------------------------------------------------------------ *
 * Download progress reporting
 * ------------------------------------------------------------------ */

const MB = 1024 * 1024;

describe("progress line formatting", () => {
	test("renders percentage + bar + byte counters when the total is known", () => {
		// 0% — an empty bar of 16 cells.
		expect(formatProgressLine(0, 16 * MB, "0.1.6", 16)).toBe(
			"inception: downloading v0.1.6 — 0% [░░░░░░░░░░░░░░░░] 0.0/16.0 MB",
		);
		// 42% — pure function of the fraction, no rounding surprises.
		expect(formatProgressLine(42 * MB, 100 * MB, "0.1.6", 16)).toBe(
			"inception: downloading v0.1.6 — 42% [██████░░░░░░░░░░] 42.0/100.0 MB",
		);
		// 100% — the final line is always a full bar.
		expect(formatProgressLine(100 * MB, 100 * MB, "0.1.6", 16)).toBe(
			"inception: downloading v0.1.6 — 100% [████████████████] 100.0/100.0 MB",
		);
		// The exact shape from the spec: 42% with 48.1 of 115.8 MB downloaded.
		expect(formatProgressLine(Math.round(48.1 * MB), Math.round(115.8 * MB), "0.1.6", 16)).toBe(
			"inception: downloading v0.1.6 — 41% [██████░░░░░░░░░░] 48.1/115.8 MB",
		);
		// Percentages are floored, never rounded up: 41.99% is still 41%.
		expect(formatProgressLine(Math.round(0.4199 * 100 * MB), 100 * MB, "0.1.6", 16)).toContain("— 41% ");
	});

	test("falls back to a byte counter when the total is unknown", () => {
		expect(formatProgressLine(48.1 * MB, null, "0.1.6")).toBe("inception: downloading v0.1.6 — 48.1 MB");
		expect(formatProgressLine(0, null, "0.1.6")).toBe("inception: downloading v0.1.6 — 0.0 MB");
		// A zero/negative Content-Length is treated as "unknown" by the caller, and
		// the formatter also refuses to divide by it.
		expect(formatProgressLine(MB, 0, "0.1.6")).toBe("inception: downloading v0.1.6 — 1.0 MB");
	});

	test("clamps out-of-range input and defaults the version/bar width", () => {
		// Over-reported bytes never exceed 100% or overflow the bar.
		expect(formatProgressLine(200 * MB, 100 * MB, "0.1.6", 8)).toBe(
			"inception: downloading v0.1.6 — 100% [████████] 200.0/100.0 MB",
		);
		expect(formatProgressLine(-5, 100 * MB, "0.1.6", 8)).toBe(
			"inception: downloading v0.1.6 — 0% [░░░░░░░░] 0.0/100.0 MB",
		);
		// Default width (16) and a version-less head.
		expect(formatProgressLine(0, 0, "", 16)).toBe("inception: downloading — 0.0 MB");
		expect(formatProgressLine(MB, 2 * MB)).toBe("inception: downloading — 50% [████████░░░░░░░░] 1.0/2.0 MB");
	});

	test("formatMegabytes is MiB with one decimal", () => {
		expect(formatMegabytes(0)).toBe("0.0");
		expect(formatMegabytes(MB)).toBe("1.0");
		expect(formatMegabytes(115.8 * MB)).toBe("115.8");
		expect(formatMegabytes(-1)).toBe("0.0");
	});
});

describe("progress reporter", () => {
	test("TTY mode redraws in place with \\r and always ends with a 100% line + newline", () => {
		const chunks: string[] = [];
		let clock = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			barWidth: 16,
			throttleMs: 100,
			now: () => clock,
			write: (c) => chunks.push(c),
		});
		// A fast local link: 1 MB chunks with only 1ms between them.
		for (let i = 1; i <= 10; i++) {
			clock += 1;
			rep.update((i * MB) / 10, MB, false);
		}
		// Final callback from downloadToFile.
		rep.update(MB, MB, true);
		const out = chunks.join("");
		// Every redraw starts with \r (in-place update), only the last one ends with \n.
		expect(out.startsWith("\r")).toBe(true);
		expect(out.endsWith("\n")).toBe(true);
		expect(out.split("\n").length).toBe(2);
		// Throttled: 11 update() calls at 1ms spacing must not produce 11 redraws.
		expect(chunks.length).toBeLessThanOrEqual(4);
		// The final line is the 100% line.
		const last = out.slice(0, out.length - 1).split("\r").pop()!;
		expect(last).toBe("inception: downloading v0.1.6 — 100% [████████████████] 1.0/1.0 MB");
	});

	test("TTY mode pads shorter lines so stale characters are overwritten", () => {
		const chunks: string[] = [];
		let clock = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			barWidth: 4,
			throttleMs: 0,
			now: () => clock,
			write: (c) => chunks.push(c),
		});
		// A long line first (a total is known), then a SHORTER byte-only line:
		// the second write must be padded out to the width of the first.
		rep.update(0, 10 * MB, false);
		clock += 1000;
		rep.update(MB, null, false);
		clock += 1000;
		rep.update(10 * MB, 10 * MB, true);
		const out = chunks.join("");
		const frames = out.split("\r").slice(1);
		// Frame 0: 0% of 10.0 MB, barWidth 4.
		const frame0 = "inception: downloading v0.1.6 — 0% [░░░░] 0.0/10.0 MB";
		// Frame 1: the short byte-only line, padded back to frame 0's width.
		const frame1 = "inception: downloading v0.1.6 — 1.0 MB";
		expect(frame0.length).toBeGreaterThan(frame1.length);
		expect(frames[0]).toBe(frame0);
		expect(frames[1]).toBe(frame1 + " ".repeat(frame0.length - frame1.length));
		// The final 100% frame ends the stream with a newline.
		expect(frames[frames.length - 1]).toBe(
			"inception: downloading v0.1.6 — 100% [████] 10.0/10.0 MB\n",
		);
		// Padding keeps every frame the same visible width (no stale glyphs).
		for (const f of frames.slice(0, -1)) expect(f.length).toBe(frame0.length);
	});

	test("non-TTY mode emits whole lines only: start, 10% steps and the final line", () => {
		const chunks: string[] = [];
		let clock = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: false,
			throttleMs: 0,
			now: () => clock,
			write: (c) => chunks.push(c),
		});
		// 100 chunks of 1% each, 1ms apart, with the default 100ms throttle:
		// the 10% gating must be exact regardless of the clock.
		for (let i = 0; i <= 100; i++) {
			clock += 1;
			rep.update((i * MB) / 100, MB, false);
		}
		rep.finish();
		const out = chunks.join("");
		// Redirected stderr: never a bare carriage return.
		expect(out).not.toContain("\r");
		const lines = out.split("\n").filter((l) => l.length > 0);
		// Exactly the 11 ten-percent steps, no gaps and no duplicates.
		const pcts = lines.map((l) => Number(/— (\d+)% \[/.exec(l)?.[1]));
		expect(pcts).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
		expect(lines.length).toBe(11);
		// The bar grows with the percentage and is always barWidth (16) cells wide.
		lines.forEach((line, idx) => {
			const bar = /\[([█░]+)\]/.exec(line)?.[1] ?? "";
			expect(bar.length).toBe(16);
			expect((bar.match(/█/g) ?? []).length).toBe(Math.floor((idx * 10 * 16) / 100));
		});
		expect(lines[0]).toBe("inception: downloading v0.1.6 — 0% [░░░░░░░░░░░░░░░░] 0.0/1.0 MB");
		expect(lines[lines.length - 1]).toBe("inception: downloading v0.1.6 — 100% [████████████████] 1.0/1.0 MB");
		for (const line of lines) expect(line.startsWith("inception: downloading v0.1.6 — ")).toBe(true);
	});

	test("non-TTY mode without a total emits the byte counter once per second at most", () => {
		const chunks: string[] = [];
		let clock = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: false,
			throttleMs: 100,
			now: () => clock,
			write: (c) => chunks.push(c),
		});
		rep.update(0, null, false); // no total: prints the byte counter start line
		for (let i = 1; i <= 20; i++) {
			clock += 10; // 20 chunks over 200ms total
			rep.update(i * MB, null, false);
		}
		clock += 2000;
		rep.update(21 * MB, null, false); // a full second later: one more line
		rep.update(20 * MB, null, true); // final line is always printed
		const out = chunks.join("");
		expect(out).not.toContain("\r");
		const lines = out.split("\n").filter((l) => l.length > 0);
		// Start line + one line per second (max) + the final line.
		expect(lines).toEqual([
			"inception: downloading v0.1.6 — 0.0 MB",
			"inception: downloading v0.1.6 — 21.0 MB",
			"inception: downloading v0.1.6 — 20.0 MB",
		]);
	});

	test("begin() only starts the line once a total is known", () => {
		const chunks: string[] = [];
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			barWidth: 4,
			throttleMs: 0,
			now: () => 0,
			write: (c) => chunks.push(c),
		});
		// No total: nothing is rendered, so no bar-less `0.0 MB` line appears.
		rep.begin();
		rep.begin(null);
		rep.begin(0);
		expect(chunks.join("")).toBe("");
		// With a total: the 0% line is rendered immediately.
		rep.begin(4 * MB);
		expect(chunks.join("")).toBe("\rinception: downloading v0.1.6 — 0% [░░░░] 0.0/4.0 MB");
		// Idempotent.
		rep.begin(4 * MB);
		expect(chunks.length).toBe(1);
	});

	test("quiet option suppresses every write", () => {
		const chunks: string[] = [];
		const rep = createProgressReporter({
			version: "0.1.6",
			quiet: true,
			tty: true,
			write: (c) => chunks.push(c),
		});
		rep.begin();
		rep.update(MB, 2 * MB, false);
		rep.update(2 * MB, 2 * MB, true);
		rep.finish();
		rep.note("verifying checksum…");
		// Progress and notes are silenced...
		expect(chunks.join("")).toBe("");
		// ...but a failure is never hidden from the user.
		rep.fail("boom");
		expect(chunks.join("")).toBe("inception: update failed (boom)\n");
	});

	test("note()/fail() terminate the live line and print status lines on fresh rows", () => {
		const chunks: string[] = [];
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			throttleMs: 0,
			now: () => 0,
			write: (c) => chunks.push(c),
		});
		rep.update(0, 4 * MB, false); // 0% start line, as downloadToFile reports it
		rep.update(MB, 4 * MB, false);
		rep.note("verifying checksum…");
		rep.finish(); // idempotent after note()
		expect(chunks.join("")).toBe(
			[
				"\rinception: downloading v0.1.6 — 0% [░░░░░░░░░░░░░░░░] 0.0/4.0 MB",
				"\rinception: downloading v0.1.6 — 25% [████░░░░░░░░░░░░] 1.0/4.0 MB",
				"\n", // the identical final line only terminates the live line
				"inception: verifying checksum…\n",
			].join(""),
		);

		const failChunks: string[] = [];
		const rep2 = createProgressReporter({
			version: "0.1.6",
			tty: false,
			throttleMs: 0,
			now: () => 0,
			write: (c) => failChunks.push(c),
		});
		rep2.update(0, 4 * MB, false);
		rep2.fail("download failed: HTTP 404");
		expect(failChunks.join("")).toBe(
			[
				"inception: downloading v0.1.6 — 0% [░░░░░░░░░░░░░░░░] 0.0/4.0 MB",
				"inception: update failed (download failed: HTTP 404)",
				"",
			].join("\n"),
		);
	});

	test("the redraw rate stays at or below ~10 per second from the very first frame", () => {
		const chunks: string[] = [];
		let clock = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			throttleMs: 100,
			now: () => clock,
			write: (c) => chunks.push(c),
		});
		// 1000 chunks, 1ms apart: a full second of a very fast local link.
		for (let i = 0; i <= 1000; i++) {
			clock = i;
			rep.update((i * MB) / 1000, MB, false);
		}
		// The first second must not render 11 times (the start frame counts).
		expect(chunks.length).toBeLessThanOrEqual(10);
		expect(chunks.length).toBeGreaterThanOrEqual(2);
	});

	test("a repeated done=true never appends extra lines", () => {
		const chunks: string[] = [];
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: false,
			throttleMs: 0,
			now: () => 0,
			write: (c) => chunks.push(c),
		});
		rep.update(0, MB, false);
		for (let i = 0; i < 20; i++) rep.update(MB, MB, true);
		const lines = chunks.join("").split("\n").filter((l) => l.length > 0);
		// start line + exactly one 100% line; the other 19 calls are no-ops.
		expect(lines.length).toBe(2);
		expect(lines[1]).toBe("inception: downloading v0.1.6 — 100% [████████████████] 1.0/1.0 MB");
	});

	test("NaN/invalid options fall back to the defaults instead of disabling the guards", () => {
		const chunks: string[] = [];
		let clock = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			throttleMs: Number.NaN,
			barWidth: Number.NaN,
			now: () => clock,
			write: (c) => chunks.push(c),
		});
		for (let i = 0; i <= 100; i++) {
			clock = i;
			rep.update((i * MB) / 100, MB, false);
		}
		const out = chunks.join("");
		// NaN throttleMs => the 100ms default still throttles (11 frames, not 101).
		expect(chunks.length).toBeLessThanOrEqual(11);
		// NaN barWidth => the 16-cell default bar, never an empty `[]`.
		expect(out).toMatch(/\[[█░]{16}\]/);
		expect(out).not.toContain("[]");
	});

	test("fail() closes the live line without inventing a 100% frame", () => {
		const chunks: string[] = [];
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			barWidth: 4,
			throttleMs: 0,
			now: () => 0,
			write: (c) => chunks.push(c),
		});
		rep.update(MB, 4 * MB, false); // 25% — the download died here
		rep.fail("download failed: HTTP 404");
		const out = chunks.join("");
		// No fabricated 100% line: the last progress frame keeps its real value.
		expect(out).not.toContain("100%");
		expect(out).toBe(
			[
				"\rinception: downloading v0.1.6 — 25% [█░░░] 1.0/4.0 MB",
				"\n",
				"inception: update failed (download failed: HTTP 404)\n",
			].join(""),
		);
	});

	test("a throwing sink never breaks the reporter or the download", () => {
		let calls = 0;
		const rep = createProgressReporter({
			version: "0.1.6",
			tty: true,
			throttleMs: 0,
			now: () => 0,
			write: () => {
				calls += 1;
				throw new Error("EPIPE");
			},
		});
		expect(() => {
			rep.begin(2 * MB);
			rep.update(MB, 2 * MB, false);
			rep.update(2 * MB, 2 * MB, true);
			rep.note("verifying checksum…");
			rep.fail("checksum mismatch");
		}).not.toThrow();
		expect(calls).toBeGreaterThan(0);
	});

	test("INCEPTION_UPDATE_QUIET accepts 1/true/yes and nothing else", () => {
		const prev = process.env.INCEPTION_UPDATE_QUIET;
		try {
			for (const truthy of ["1", "true", "TRUE", "yes", " Yes "]) {
				process.env.INCEPTION_UPDATE_QUIET = truthy;
				expect(isProgressQuiet()).toBe(true);
			}
			for (const falsy of ["", "0", "false", "no", "off"]) {
				process.env.INCEPTION_UPDATE_QUIET = falsy;
				expect(isProgressQuiet()).toBe(false);
			}
			delete process.env.INCEPTION_UPDATE_QUIET;
			expect(isProgressQuiet()).toBe(false);
		} finally {
			if (prev === undefined) delete process.env.INCEPTION_UPDATE_QUIET;
			else process.env.INCEPTION_UPDATE_QUIET = prev;
		}
	});
});

/* ------------------------------------------------------------------ *
 * End-to-end progress against a local mock release server (no network)
 * ------------------------------------------------------------------ */

interface MockRelease {
	base: string;
	assetName: string;
	assetBytes: number;
	stop: () => void;
}

/**
 * Local mock of the GitHub release endpoints. The asset is served from a real
 * file (Bun.serve sets Content-Length for Bun.file responses); with
 * `withLength: false` it is served as a chunked stream instead, so the
 * no-percentage fallback can be exercised. Fully hermetic: 127.0.0.1 only.
 */
function startMockReleaseServer(opts: { payload: Uint8Array; wrongHash?: boolean; withLength?: boolean }): MockRelease {
	const payload = opts.payload;
	const assetName = selectAssetName()!;
	const digest = createHash("sha256").update(payload).digest("hex");
	const sumsBody = `${opts.wrongHash ? "0".repeat(64) : digest}  ${assetName}\n`;
	const dir = mkdtempSync(join(tmpdir(), "inc-update-mock-asset-"));
	const assetFile = join(dir, assetName);
	writeFileSync(assetFile, payload);
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			if (url.pathname === "/releases/latest") {
				return new Response(null, {
					status: 302,
					headers: { location: "http://127.0.0.1/releases/tag/v99.0.0" },
				});
			}
			if (url.pathname.endsWith("/SHA256SUMS")) {
				return new Response(sumsBody, { headers: { "content-type": "text/plain" } });
			}
			if (url.pathname.endsWith(assetName)) {
				if (opts.withLength === false) {
					// Chunked: no Content-Length header at all.
					const stream = new ReadableStream({
						start(controller) {
							const step = Math.max(1, Math.ceil(payload.length / 8));
							for (let i = 0; i < payload.length; i += step) {
								controller.enqueue(payload.subarray(i, Math.min(payload.length, i + step)));
							}
							controller.close();
						},
					});
					return new Response(stream, { headers: { "content-type": "application/octet-stream" } });
				}
				return new Response(Bun.file(assetFile), {
					headers: { "content-type": "application/octet-stream" },
				});
			}
			return new Response("not found", { status: 404 });
		},
	});
	return {
		base: `http://127.0.0.1:${server.port}`,
		assetName,
		assetBytes: payload.length,
		stop: () => {
			server.stop(true);
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		},
	};
}

/** Env isolation for maybeSelfUpdate: no real network, no real update, temp homes. */
async function withUpdateEnv<T>(fn: (home: string) => Promise<T>): Promise<T> {
	const keys = [
		"INCEPTION_UPDATE_BASE",
		"INCEPTION_RELEASE_URL",
		"INCEPTION_NO_UPDATE",
		"INCEPTION_UPDATE_DEBUG",
		"INCEPTION_UPDATE_QUIET",
		"INCEPTION_VERSION_OVERRIDE",
		"INCEPTION_JUST_UPDATED",
		"INCEPTION_HOME",
	] as const;
	const saved: Record<string, string | undefined> = {};
	for (const k of keys) saved[k] = process.env[k];
	const home = mkdtempSync(join(tmpdir(), "inc-update-progress-home-"));
	process.env.INCEPTION_HOME = home;
	delete process.env.INCEPTION_NO_UPDATE;
	delete process.env.INCEPTION_UPDATE_DEBUG;
	delete process.env.INCEPTION_UPDATE_QUIET;
	delete process.env.INCEPTION_JUST_UPDATED;
	delete process.env.INCEPTION_VERSION_OVERRIDE;
	try {
		return await fn(home);
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
		rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}

describe("maybeSelfUpdate download progress", () => {
	const payload = new Uint8Array(3 * MB).fill(7);

	test("a real download reports a percentage and always finishes on 100%", async () => {
		const server = startMockReleaseServer({ payload });
		try {
			await withUpdateEnv(async (home) => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: {
							tty: false,
							throttleMs: 0,
							now: () => 0,
							write: (c) => chunks.push(c),
						},
					});
					const out = chunks.join("");
					// The reported percentage appears...
					expect(out).toMatch(/inception: downloading v99\.0\.0 — 0% \[/);
					expect(out).toContain("100%");
					// ...the final progress line is a full 100% bar carrying the real size...
					const lines = out.split("\n").filter((l) => l.length > 0);
					const lastProgress = lines.filter((l) => l.startsWith("inception: downloading")).pop()!;
					expect(lastProgress).toBe(
						`inception: downloading v99.0.0 — 100% [████████████████] 3.0/3.0 MB`,
					);
					// ...the checksum step is announced after the bar is terminated...
					expect(out).toContain("inception: verifying checksum…\n");
					// ...redirected output never contains a bare carriage return...
					expect(out).not.toContain("\r");
					// ...and no failure line was printed on the success path.
					expect(out).not.toContain("update failed");
					// The update itself really happened.
					expect(res.updated).toBe(true);
					expect(res.version).toBe("99.0.0");
					expect(readFileSync(exePath).length).toBe(payload.length);
					expect(existsSync(join(home, "bin"))).toBe(false);
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("TTY mode writes the SAME progress to stderr and stdout stays untouched", async () => {
		const server = startMockReleaseServer({ payload });
		const stdoutBefore: string[] = [];
		const origOut = process.stdout.write.bind(process.stdout);
		const origErr = process.stderr.write.bind(process.stderr);
		const errChunks: string[] = [];
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target2-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				try {
					// Spy on the real streams: progress must go to stderr, never stdout.
					(process.stderr as any).write = (chunk: any) => {
						errChunks.push(String(chunk));
						return true;
					};
					(process.stdout as any).write = (chunk: any) => {
						stdoutBefore.push(String(chunk));
						return true;
					};
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: true, throttleMs: 0, now: () => 0 },
					});
					expect(res.updated).toBe(true);
					const err = errChunks.join("");
					expect(err).toContain("inception: downloading v99.0.0 — ");
					expect(err).toContain("100%");
					expect(err).toContain("\r");
					expect(err).toContain("inception: verifying checksum…");
					expect(stdoutBefore.join("")).toBe("");
				} finally {
					(process.stdout as any).write = origOut;
					(process.stderr as any).write = origErr;
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("a missing Content-Length falls back to the plain byte counter", async () => {
		const server = startMockReleaseServer({ payload, withLength: false });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target3-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: false, throttleMs: 0, now: () => 0, write: (c) => chunks.push(c) },
					});
					const out = chunks.join("");
					expect(res.updated).toBe(true);
					expect(out).not.toContain("%");
					expect(out).not.toContain("[");
					expect(out).toMatch(/inception: downloading v99\.0\.0 — \d+\.\d MB/);
					// Final line reports the full received size, no total.
					const lines = out.split("\n").filter((l) => l.startsWith("inception: downloading"));
					expect(lines[lines.length - 1]).toBe("inception: downloading v99.0.0 — 3.0 MB");
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("INCEPTION_UPDATE_QUIET=1 silences the whole update (still updates)", async () => {
		const server = startMockReleaseServer({ payload });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				process.env.INCEPTION_UPDATE_QUIET = "1";
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target4-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: true, write: (c) => chunks.push(c) },
					});
					expect(res.updated).toBe(true);
					expect(chunks.join("")).toBe("");
					expect(readFileSync(exePath).length).toBe(payload.length);
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("a checksum mismatch ends the bar and prints the failure line", async () => {
		const server = startMockReleaseServer({ payload, wrongHash: true });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target5-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: true, throttleMs: 0, now: () => 0, write: (c) => chunks.push(c) },
					});
					const out = chunks.join("");
					expect(res.updated).toBe(false);
					expect(res.error).toBe("checksum mismatch");
					// The live line was terminated before the failure message.
					expect(out).toContain("inception: verifying checksum…\n");
					expect(out).toContain("inception: update failed (checksum mismatch)\n");
					// The binary was NOT replaced.
					expect(readFileSync(exePath, "utf8")).toBe("old-binary");
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("up to date / disabled runs stay completely silent", async () => {
		const server = startMockReleaseServer({ payload });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target6-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					// Current version is newer than the mock tag (v99.0.0) => no download.
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "100.0.0",
						progress: { tty: true, write: (c) => chunks.push(c) },
					});
					expect(res.updated).toBe(false);
					expect(chunks.join("")).toBe("");

					// INCEPTION_NO_UPDATE short-circuits before any network/progress.
					process.env.INCEPTION_NO_UPDATE = "1";
					const res2 = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: true, write: (c) => chunks.push(c) },
					});
					expect(res2.updated).toBe(false);
					expect(chunks.join("")).toBe("");
					delete process.env.INCEPTION_NO_UPDATE;

					// Not a standalone binary => no progress either.
					const res3 = await maybeSelfUpdate({
						standalone: false,
						exePath,
						version: "0.1.0",
						progress: { tty: true, write: (c) => chunks.push(c) },
					});
					expect(res3.updated).toBe(false);
					expect(chunks.join("")).toBe("");
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("a network failure prints one short failure line and never throws", async () => {
		// Nothing is listening on this port: the asset download fails.
		await withUpdateEnv(async () => {
			const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target7-"));
			const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
			writeFileSync(exePath, "old-binary");
			// Serve the tag + SHA256SUMS but 404 the asset itself.
			const payload = new Uint8Array(1024).fill(1);
			const assetName = selectAssetName()!;
			const digest = createHash("sha256").update(payload).digest("hex");
			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch(req) {
					const url = new URL(req.url);
					if (url.pathname === "/releases/latest") {
						return new Response(null, { status: 302, headers: { location: "/releases/tag/v99.0.0" } });
					}
					if (url.pathname.endsWith("/SHA256SUMS")) {
						return new Response(`${digest}  ${assetName}\n`);
					}
					return new Response("nope", { status: 404 });
				},
			});
			const chunks: string[] = [];
			try {
				process.env.INCEPTION_UPDATE_BASE = `http://127.0.0.1:${server.port}`;
				const res = await maybeSelfUpdate({
					standalone: true,
					exePath,
					version: "0.1.0",
					progress: { tty: true, throttleMs: 0, now: () => 0, write: (c) => chunks.push(c) },
				});
				const out = chunks.join("");
				expect(res.updated).toBe(false);
				expect(out).toContain("inception: update failed (");
				expect(out).toContain("HTTP 404");
				// The failure line itself must be a single line (no embedded newline spam).
				expect(out.trimEnd().split("\n").length).toBe(1);
				expect(readFileSync(exePath, "utf8")).toBe("old-binary");
			} finally {
				server.stop(true);
				rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			}
		});
	}, 30_000);

	test("INCEPTION_UPDATE_DEBUG=1 diagnostics still work alongside the bar", async () => {
		const server = startMockReleaseServer({ payload });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				process.env.INCEPTION_UPDATE_DEBUG = "1";
				process.env.INCEPTION_UPDATE_QUIET = "1"; // progress off, debug on
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target8-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const errChunks: string[] = [];
				const chunks: string[] = [];
				const origErr = process.stderr.write.bind(process.stderr);
				try {
					(process.stderr as any).write = (chunk: any) => {
						errChunks.push(String(chunk));
						return true;
					};
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: true, write: (c) => chunks.push(c) },
					});
					expect(res.updated).toBe(true);
					// The progress reporter itself stayed silent (quiet=1)...
					expect(chunks.join("")).toBe("");
					// ...but the INCEPTION_UPDATE_DEBUG diagnostics still went to stderr.
					const err = errChunks.join("");
					expect(err).toContain("[inception update] downloading ");
					expect(err).toContain("[inception update] updated to 99.0.0 at ");
				} finally {
					(process.stderr as any).write = origErr;
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("INCEPTION_UPDATE_QUIET=1 still reports a FAILED update", async () => {
		const server = startMockReleaseServer({ payload, wrongHash: true });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				process.env.INCEPTION_UPDATE_QUIET = "1";
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target10-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: true, write: (c) => chunks.push(c) },
					});
					expect(res.updated).toBe(false);
					// No bar, no status notes — but the failure is reported.
					expect(chunks.join("")).toBe("inception: update failed (checksum mismatch)\n");
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("a narrow terminal shrinks the bar instead of wrapping the line", () => {
		const stderrAny = process.stderr as any;
		const prevColumns = stderrAny.columns;
		const chunks: string[] = [];
		try {
			stderrAny.columns = 60; // autoBarWidth => 60 - 54 = 6 cells
			const rep = createProgressReporter({
				version: "0.1.6",
				tty: true,
				throttleMs: 0,
				now: () => 0,
				write: (c) => chunks.push(c),
			});
			rep.update(0, 100 * MB, false);
			rep.update(100 * MB, 100 * MB, true);
			const frames = chunks.join("").split("\r").slice(1);
			expect(frames[0]).toBe("inception: downloading v0.1.6 — 0% [░░░░░░] 0.0/100.0 MB");
			expect(frames[frames.length - 1]).toBe(
				"inception: downloading v0.1.6 — 100% [██████] 100.0/100.0 MB\n",
			);
			// 60 columns: the rendered line (minus the trailing newline) must fit.
			expect(frames[frames.length - 1].trimEnd().length).toBeLessThanOrEqual(60);
		} finally {
			if (prevColumns === undefined) delete stderrAny.columns;
			else stderrAny.columns = prevColumns;
		}
	});

	test("an empty (0-byte) asset still prints a final progress line", async () => {
		const empty = new Uint8Array(0);
		const server = startMockReleaseServer({ payload: empty });
		try {
			await withUpdateEnv(async () => {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target9-"));
				const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
				writeFileSync(exePath, "old-binary");
				const chunks: string[] = [];
				try {
					const res = await maybeSelfUpdate({
						standalone: true,
						exePath,
						version: "0.1.0",
						progress: { tty: false, throttleMs: 0, now: () => 0, write: (c) => chunks.push(c) },
					});
					const out = chunks.join("");
					// A 0-byte body means Content-Length 0 => treated as unknown, and the
					// byte-counter line is still emitted once for the final callback.
					expect(res.updated).toBe(true);
					expect(out).toContain("inception: downloading v99.0.0 — 0.0 MB");
					expect(out).toContain("inception: verifying checksum…");
				} finally {
					rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
				}
			});
		} finally {
			server.stop();
		}
	}, 30_000);

	test("the already-cached path prints one short line and never downloads", async () => {
		await withUpdateEnv(async (home) => {
			// Simulate the per-user cache already holding the target version.
			const cacheDir = join(home, "bin");
			const baseName = process.platform === "win32" ? "inception.exe" : "inception";
			require("node:fs").mkdirSync(cacheDir, { recursive: true });
			writeFileSync(join(cacheDir, baseName), "cached-binary");
			writeFileSync(join(cacheDir, `${baseName}.version`), "99.0.0\n");
			// No file at exePath and no writable install dir there, so
			// maybeSelfUpdate falls back to the user cache and finds the matching
			// .version sidecar -> it re-uses the cached binary, no download.
			const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target11-"));
			const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
			const server = startMockReleaseServer({ payload });
			const chunks: string[] = [];
			try {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				const res = await maybeSelfUpdate({
					standalone: true,
					exePath,
					version: "0.1.0",
					progress: { tty: true, write: (c) => chunks.push(c) },
				});
				const out = chunks.join("");
				expect(res.updated).toBe(true);
				expect(res.alreadyCached).toBe(true);
				// Exactly one short line, no progress bar, no verifying line.
				expect(out).toBe("inception: using cached update v99.0.0\n");
				expect(out).not.toContain("%");
				expect(out).not.toContain("[");
			} finally {
				server.stop();
				rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			}
		});
	}, 30_000);

	test("the cached-update line is silenced by INCEPTION_UPDATE_QUIET", async () => {
		await withUpdateEnv(async (home) => {
			const cacheDir = join(home, "bin");
			const baseName = process.platform === "win32" ? "inception.exe" : "inception";
			require("node:fs").mkdirSync(cacheDir, { recursive: true });
			writeFileSync(join(cacheDir, baseName), "cached-binary");
			writeFileSync(join(cacheDir, `${baseName}.version`), "99.0.0\n");
			const dir = mkdtempSync(join(tmpdir(), "inc-update-progress-target12-"));
			const exePath = join(dir, process.platform === "win32" ? "inception.exe" : "inception");
			const server = startMockReleaseServer({ payload });
			const chunks: string[] = [];
			try {
				process.env.INCEPTION_UPDATE_BASE = server.base;
				process.env.INCEPTION_UPDATE_QUIET = "1";
				const res = await maybeSelfUpdate({
					standalone: true,
					exePath,
					version: "0.1.0",
					progress: { tty: true, write: (c) => chunks.push(c) },
				});
				expect(res.alreadyCached).toBe(true);
				expect(chunks.join("")).toBe("");
			} finally {
				server.stop();
				rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
			}
		});
	}, 30_000);

	test("INCEPTION_JUST_UPDATED short-circuits with no output at all", async () => {
		await withUpdateEnv(async () => {
			process.env.INCEPTION_JUST_UPDATED = "99.0.0";
			const chunks: string[] = [];
			const res = await maybeSelfUpdate({
				standalone: true,
				version: "0.1.0",
				progress: { tty: true, write: (c) => chunks.push(c) },
			});
			expect(res.updated).toBe(false);
			expect(chunks.join("")).toBe("");
			// The one-shot guard is consumed so it is not inherited by the daemon.
			expect(process.env.INCEPTION_JUST_UPDATED).toBeUndefined();
		});
	});
});
