import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildInterpreterCommand, buildShellCommand } from "../src/tools";
import { Library } from "../src/library";

const tempDirs: string[] = [];

function tempDir(prefix = "inception-win-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function fakeBin(dir: string, name: string): string {
	const p = join(dir, process.platform === "win32" ? `${name}.exe` : name);
	writeFileSync(p, "#!/bin/sh\nexit 0\n");
	try {
		chmodSync(p, 0o755);
	} catch {
		// ignore on filesystems without exec bits
	}
	return p;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore cleanup errors
		}
	}
});

describe("buildShellCommand", () => {
	test("POSIX defaults to bash -lc", () => {
		expect(buildShellCommand("echo hi", "linux", {})).toEqual(["bash", "-lc", "echo hi"]);
		expect(buildShellCommand("echo hi", "darwin", {})).toEqual(["bash", "-lc", "echo hi"]);
	});

	test("POSIX honors INCEPTION_SHELL for login shells and other shells", () => {
		expect(buildShellCommand("x", "linux", { INCEPTION_SHELL: "/bin/zsh" })).toEqual([
			"/bin/zsh",
			"-lc",
			"x",
		]);
		expect(buildShellCommand("x", "linux", { INCEPTION_SHELL: "sh" })).toEqual(["sh", "-lc", "x"]);
		expect(buildShellCommand("x", "linux", { INCEPTION_SHELL: "/usr/bin/fish" })).toEqual([
			"/usr/bin/fish",
			"-c",
			"x",
		]);
		expect(buildShellCommand("x", "linux", { INCEPTION_SHELL: "  " })).toEqual(["bash", "-lc", "x"]);
	});

	test("win32 defaults to Windows PowerShell with -EncodedCommand", () => {
		const argv = buildShellCommand("Get-ChildItem", "win32", {});
		expect(argv.slice(0, 7)).toEqual([
			"powershell.exe",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-EncodedCommand",
		]);
		const decoded = Buffer.from(argv[7], "base64").toString("utf16le");
		expect(decoded).toContain("Get-ChildItem");
		expect(decoded).toContain("[Console]::OutputEncoding");
	});

	test("win32 honors INCEPTION_SHELL=cmd|pwsh|powershell|bash", () => {
		expect(buildShellCommand("dir", "win32", { INCEPTION_SHELL: "cmd" })).toEqual([
			"cmd.exe",
			"/d",
			"/s",
			"/c",
			"dir",
		]);
		expect(buildShellCommand("dir", "win32", { INCEPTION_SHELL: "cmd.exe" })).toEqual([
			"cmd.exe",
			"/d",
			"/s",
			"/c",
			"dir",
		]);
		const pwsh = buildShellCommand("ls", "win32", { INCEPTION_SHELL: "pwsh" });
		expect(pwsh.slice(0, 7)).toEqual([
			"pwsh.exe",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-EncodedCommand",
		]);
		expect(Buffer.from(pwsh[7], "base64").toString("utf16le")).toContain("ls");
		const ps = buildShellCommand("ls", "win32", { INCEPTION_SHELL: "powershell.exe" });
		expect(ps.slice(0, 7)).toEqual([
			"powershell.exe",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-EncodedCommand",
		]);
		expect(Buffer.from(ps[7], "base64").toString("utf16le")).toContain("ls");
		expect(buildShellCommand("ls", "win32", { INCEPTION_SHELL: "bash" })).toEqual([
			"bash",
			"-lc",
			"ls",
		]);
		expect(buildShellCommand("ls", "win32", { INCEPTION_SHELL: "C:\\Tools\\nu.exe" })).toEqual([
			"C:\\Tools\\nu.exe",
			"-c",
			"ls",
		]);
	});
});

describe("buildInterpreterCommand", () => {
	const tool = (interpreter: string, scriptPath = "/tmp/tool/script") => ({
		meta: { interpreter, scriptPath },
	});

	test("python and node defaults per platform with env overrides", () => {
		expect(buildInterpreterCommand(tool("python", "/a/b.py"), "linux", {})).toEqual([
			"python3",
			"/a/b.py",
		]);
		expect(buildInterpreterCommand(tool("python", "C:\\a\\b.py"), "win32", {})).toEqual([
			"python",
			"C:\\a\\b.py",
		]);
		expect(
			buildInterpreterCommand(tool("python", "/a/b.py"), "linux", { INCEPTION_PYTHON: "/opt/py" }),
		).toEqual(["/opt/py", "/a/b.py"]);
		expect(buildInterpreterCommand(tool("node", "/a/b.js"), "win32", {})).toEqual([
			"node",
			"/a/b.js",
		]);
		expect(
			buildInterpreterCommand(tool("node", "/a/b.js"), "linux", { INCEPTION_NODE: "/opt/node" }),
		).toEqual(["/opt/node", "/a/b.js"]);
	});

	test("powershell prefers pwsh.exe on win32 when present and falls back to powershell.exe", () => {
		const noPath = { PATH: join(tempDir(), "missing") };
		expect(buildInterpreterCommand(tool("powershell", "C:\\t\\a.ps1"), "win32", noPath)).toEqual([
			"powershell.exe",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-File",
			"C:\\t\\a.ps1",
		]);
		const binDir = tempDir();
		fakeBin(binDir, "pwsh");
		expect(
			buildInterpreterCommand(tool("powershell", "C:\\t\\a.ps1"), "win32", { PATH: binDir }),
		).toEqual([
			"pwsh.exe",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-File",
			"C:\\t\\a.ps1",
		]);
		expect(buildInterpreterCommand(tool("pwsh", "C:\\t\\a.ps1"), "win32", noPath)).toEqual([
			"powershell.exe",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-File",
			"C:\\t\\a.ps1",
		]);
	});

	test("powershell on POSIX requires pwsh and errors clearly otherwise", () => {
		const noPath = { PATH: join(tempDir(), "missing") };
		expect(() =>
			buildInterpreterCommand(tool("powershell", "/a/b.ps1"), "linux", noPath),
		).toThrow(/pwsh/i);
		const binDir = tempDir();
		fakeBin(binDir, "pwsh");
		expect(
			buildInterpreterCommand(tool("powershell", "/a/b.ps1"), "linux", { PATH: binDir }),
		).toEqual([
			"pwsh",
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-File",
			"/a/b.ps1",
		]);
	});

	test("bash on win32 errors when no bash is available, accepts when present or overridden", () => {
		const noPath = { PATH: join(tempDir(), "missing") };
		expect(() =>
			buildInterpreterCommand(tool("bash", "C:\\t\\a.sh"), "win32", noPath),
		).toThrow("bash interpreter not available on Windows; use python, node, or powershell");
		const binDir = tempDir();
		fakeBin(binDir, "bash");
		expect(buildInterpreterCommand(tool("bash", "C:\\t\\a.sh"), "win32", { PATH: binDir })).toEqual([
			"bash",
			"C:\\t\\a.sh",
		]);
		expect(
			buildInterpreterCommand(tool("bash", "/a/b.sh"), "linux", { INCEPTION_BASH: "/bin/ash" }),
		).toEqual(["/bin/ash", "/a/b.sh"]);
		expect(buildInterpreterCommand(tool("bash", "/a/b.sh"), "linux", {})).toEqual([
			"bash",
			"/a/b.sh",
		]);
	});
});

describe("library powershell tools", () => {
	test("createTool with powershell interpreter writes .ps1 + metadata and appears in toolDefs", () => {
		const home = tempDir();
		const lib = new Library(home);
		const created = lib.createTool({
			name: "list_files",
			description: "List files with PowerShell",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			script: "Get-ChildItem -Path $env:INCEPTION_TOOL_ARGS\n",
			interpreter: "powershell",
		});
		expect(created.meta.interpreter).toBe("powershell");
		expect(created.meta.scriptPath).toBe(join(home, "tools", "list_files.ps1"));
		expect(existsSync(join(home, "tools", "list_files.ps1"))).toBe(true);
		expect(existsSync(join(home, "tools", "list_files.json"))).toBe(true);
		expect(created.code.startsWith("# INCEPTION custom tool (PowerShell)\n")).toBe(true);
		expect(created.code).toContain("Get-ChildItem");

		const diskMeta = JSON.parse(readFileSync(join(home, "tools", "list_files.json"), "utf8"));
		expect(diskMeta.interpreter).toBe("powershell");
		expect(diskMeta.scriptPath).toBe(join(home, "tools", "list_files.ps1"));

		const listed = lib.listTools();
		expect(listed.length).toBe(1);
		expect(listed[0].meta.interpreter).toBe("powershell");
		expect(listed[0].code).toBe(created.code);

		const defs = lib.toolDefs();
		expect(defs.map((d) => d.function.name)).toEqual(["list_files"]);
		expect(defs[0].function.parameters.required).toEqual(["path"]);
	});

	test("normalizes pwsh alias and does not duplicate an existing comment header", () => {
		const home = tempDir();
		const lib = new Library(home);
		const created = lib.createTool({
			name: "echo_args",
			description: "Echo args",
			parameters: { type: "object", properties: {} },
			script: "#Requires -Version 7\nWrite-Output $env:INCEPTION_TOOL_ARGS\n",
			interpreter: "pwsh" as any,
		});
		expect(created.meta.interpreter).toBe("powershell");
		expect(created.code.startsWith("#Requires -Version 7")).toBe(true);
		expect(created.code.match(/INCEPTION custom tool/g)).toBeNull();

		const raw = JSON.parse(readFileSync(join(home, "tools", "echo_args.json"), "utf8"));
		raw.interpreter = "pwsh";
		writeFileSync(join(home, "tools", "echo_args.json"), JSON.stringify(raw));
		const got = lib.getTool("echo_args");
		expect(got?.meta.interpreter).toBe("powershell");
	});
});
