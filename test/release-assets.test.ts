/**
 * Release-asset integrity guards.
 *
 * v0.1.17 shipped a CRLF `install.sh`. On Linux a CRLF shell script dies at the
 * first `case ... in`:
 *
 *     install.sh: 15: Syntax error: word unexpected (expecting "in")
 *     install.sh: line 15: syntax error near unexpected token `$'in\r''
 *
 * — i.e. `curl -fsSL .../install.sh | sh` failed before it downloaded anything,
 * for every Linux user. The cause was `core.autocrlf=true` on the Windows build
 * box rewriting the working-tree copy that `scripts/build-release.sh` then
 * copied verbatim into `dist/`.
 *
 * These tests pin the three things that prevent a repeat:
 *   1. the checked-out `install.sh` is LF-only
 *   2. `scripts/build-release.sh` normalises the line endings when it stages it
 *   3. `.gitattributes` keeps `*.sh` at `eol=lf` in the working tree
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

function readText(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

function readBytes(rel: string): Buffer {
	return readFileSync(join(ROOT, rel));
}

describe("release assets — install.sh must be LF-only", () => {
	test("install.sh contains no carriage returns", () => {
		const bytes = readBytes("install.sh");
		const cr = bytes.filter((b) => b === 0x0d).length;
		expect(cr).toBe(0);
	});

	test("install.sh has LF line endings and a sh shebang", () => {
		const text = readText("install.sh");
		expect(text.split("\n").length).toBeGreaterThan(50);
		expect(text.startsWith("#!/bin/sh\n")).toBe(true);
	});

	test("no line of install.sh ends with a stray CR", () => {
		const text = readText("install.sh");
		const bad = text.split("\n").filter((l) => l.endsWith("\r"));
		expect(bad).toEqual([]);
	});

	test("the case statement that CRLF broke is present and CR-free", () => {
		// This is the exact construct that failed: `case "$VERSION" in`.
		const text = readText("install.sh");
		const line = text.split("\n").find((l) => l.includes('case "$VERSION" in'));
		expect(line).toBeDefined();
		expect(line!.endsWith("\r")).toBe(false);
	});

	test("install.ps1 is the Windows installer and may keep its CRLF", () => {
		// Guard against someone 'fixing' the wrong file: install.ps1 is a
		// PowerShell script and is allowed (expected) to carry CRLF.
		const text = readText("install.ps1");
		expect(text.length).toBeGreaterThan(1000);
		expect(text.includes("Requires -Version")).toBe(true);
	});
});

describe("release assets — a staged dist/install.sh must be LF-only too", () => {
	// `dist/` is gitignored build output, so it need not exist in a fresh clone
	// or in CI. When it DOES exist (i.e. on a build box, or right after
	// scripts/build-release.sh ran), the staged copy is the file that gets
	// uploaded — a CRLF copy there is exactly what shipped v0.1.4 … v0.1.16.
	const distInstall = join(ROOT, "dist", "install.sh");

	test("staged dist/install.sh carries no carriage returns", () => {
		if (!existsSync(distInstall)) return; // no build output here — nothing to stage
		const bytes = readBytes("dist/install.sh");
		const cr = bytes.filter((b) => b === 0x0d).length;
		expect(cr).toBe(0);
	});

	test("staged dist/install.sh is byte-identical to the LF worktree copy", () => {
		if (!existsSync(distInstall)) return;
		expect(readBytes("dist/install.sh").equals(readBytes("install.sh"))).toBe(true);
	});
});

describe("release assets — the build script normalises line endings", () => {
	test("build-release.sh strips CR when staging install.sh", () => {
		const script = readText("scripts/build-release.sh");
		// The staging step must not be a bare `cp` of install.sh.
		const staging = script
			.split("\n")
			.filter((l) => l.includes("install.sh") && !l.trim().startsWith("#"));
		expect(staging.length).toBeGreaterThan(0);
		const joined = staging.join("\n");
		expect(joined).toMatch(/tr\s+-d\s+['"]?\\r['"]?/);
	});

	test("build-release.sh never copies install.sh verbatim", () => {
		const script = readText("scripts/build-release.sh");
		expect(script).not.toMatch(/^\s*cp\s+"\$ROOT\/install\.sh"\s+"\$OUT\/install\.sh"\s*$/m);
	});
});

describe("release assets — .gitattributes pins the shell line ending", () => {
	test(".gitattributes exists and pins *.sh to eol=lf", () => {
		const attrs = readText(".gitattributes");
		const shLine = attrs.split("\n").find((l) => /^\s*\*\.sh\b/.test(l));
		expect(shLine).toBeDefined();
		expect(shLine!).toContain("eol=lf");
	});

	test(".gitattributes keeps text=auto so the policy is not all-or-nothing", () => {
		const attrs = readText(".gitattributes");
		expect(attrs).toMatch(/^\*\s+text=auto\s*$/m);
	});
});
