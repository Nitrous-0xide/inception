import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	baseToolDefs,
	execCustomTool,
	execRead,
	execShell,
	execWrite,
	OUTPUT_LIMIT,
	parseDuckDuckGoLite,
	resolveToolPath,
	truncateOutput,
	type CustomToolContext,
} from "../src/tools";
import type { ChatToolDef, LibraryTool } from "../src/types";

const tempDirs: string[] = [];

function tempDir(prefix = "inception-tools-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: 50,
			});
		} catch {
			// ignore cleanup errors
		}
	}
});

// Bash-specific fixtures are skipped on Windows only when no bash is available
// (Git Bash provides one). execShell tests force INCEPTION_SHELL=bash on win32
// so they exercise the same shell commands as on Linux.
const bashMissingOnWindows = process.platform === "win32" && !Bun.which("bash");
const bashTest = test.skipIf(bashMissingOnWindows);

/**
 * Path spellings a shell might print for `p`.
 *
 * On Windows the *same* directory can surface as a native path
 * (`C:\Users\...\Temp\x`), a forward-slash path, an MSYS path
 * (`/c/Users/.../Temp/x`), a Cygwin path (`/cygdrive/c/.../Temp/x`), or — when it
 * lives under the temp dir — the bare MSYS alias `/tmp/x` that Git Bash's `pwd`
 * prints. Conversely `os.tmpdir()` can itself come back as `/tmp`, so the real
 * temp directory from the environment is resolved as well.
 *
 * The helper is intentionally additive (strictly more permissive): every
 * spelling is kept, so the calling test still genuinely checks that the child
 * process ran in the expected directory rather than in some other one.
 */
function pathVariants(p: string): string[] {
	const variants = new Set<string>();

	// Spellings of one literal path (no cross-mapping between roots).
	const addShapes = (raw: string): void => {
		if (!raw) return;
		variants.add(raw);
		const fwd = raw.replace(/\\/g, "/");
		variants.add(fwd);
		const addWindows = (letter: string, rest: string): void => {
			const lower = letter.toLowerCase();
			variants.add(`/${lower}/${rest}`);
			variants.add(`/cygdrive/${lower}/${rest}`);
			const win = `${letter.toUpperCase()}:/${rest}`;
			variants.add(win);
			variants.add(win.replace(/\//g, "\\"));
		};
		const drive = /^([A-Za-z]):\/(.*)$/.exec(fwd);
		if (drive) addWindows(drive[1], drive[2]);
		const msys = /^\/([A-Za-z])\/(.*)$/.exec(fwd);
		if (msys) addWindows(msys[1], msys[2]);
		const cyg = /^\/cygdrive\/([A-Za-z])\/(.*)$/.exec(fwd);
		if (cyg) addWindows(cyg[1], cyg[2]);
	};

	// Every directory a shell may spell as `/tmp`.
	const tempRoots = [tmpdir(), process.env.TEMP, process.env.TMP, process.env.TMPDIR]
		.filter((d): d is string => typeof d === "string" && d.trim().length > 0)
		.map((d) => d.replace(/\\/g, "/").replace(/\/+$/, ""));

	const addAll = (raw: string): void => {
		addShapes(raw);
		const fwd = raw.replace(/\\/g, "/");
		for (const root of tempRoots) {
			// <tempRoot>/... -> /tmp/...  (what Git Bash's `pwd` prints for the temp dir)
			if (fwd === root || fwd.startsWith(`${root}/`)) addShapes(`/tmp${fwd.slice(root.length)}`);
		}
		// /tmp/... -> <tempRoot>/...  (os.tmpdir() already reported in MSYS form)
		if (fwd === "/tmp" || fwd.startsWith("/tmp/")) {
			for (const root of tempRoots) addShapes(`${root}${fwd.slice("/tmp".length)}`);
		}
	};

	if (process.platform === "win32") addAll(p);
	else variants.add(p);

	return [...variants];
}

describe("pathVariants", () => {
	// Git Bash's `pwd` prints the temp dir as /tmp/... while os.tmpdir() may report
	// either "C:\\Users\\...\\Temp" or "/tmp" depending on the runtime. The helper
	// must cover both directions or the execCustomTool / execShell cwd assertions
	// can never match on Windows (see the comment on pathVariants above).
	const winOnly = process.platform === "win32" ? test : test.skip;

	test("keeps the literal spelling and does not invent unrelated paths", () => {
		const p = process.platform === "win32" ? "C:\\data\\proj" : "/data/proj";
		expect(pathVariants(p)).toContain(p);
		expect(pathVariants(p)).not.toContain("/tmp/some-other-place");
	});

	winOnly("covers the MSYS and Cygwin spellings of a drive path", () => {
		const variants = pathVariants("C:\\data\\proj");
		expect(variants).toContain("C:/data/proj");
		expect(variants).toContain("/c/data/proj");
		expect(variants).toContain("/cygdrive/c/data/proj");
		expect(variants).not.toContain("/c/data/other");
	});

	winOnly("aliases the temp dir to /tmp in both directions", () => {
		const realTemp = (process.env.TEMP || process.env.TMP || "C:\\Temp")
			.replace(/\\/g, "/")
			.replace(/\/+$/, "");
		const fromWindows = pathVariants(`${realTemp}/inception-probe/work`);
		expect(fromWindows).toContain("/tmp/inception-probe/work");
		expect(fromWindows).not.toContain("/tmp/inception-other/work");
		const fromMsys = pathVariants("/tmp/inception-probe/work");
		expect(fromMsys).toContain(`${realTemp}/inception-probe/work`);
		expect(fromMsys).toContain("/c" + realTemp.replace(/^[A-Za-z]:/, "") + "/inception-probe/work");
	});
});

describe("resolveToolPath", () => {
	test("resolves relative, absolute and tilde paths", () => {
		const cwd = tempDir();
		expect(resolveToolPath(cwd, "sub/file.txt")).toBe(join(cwd, "sub/file.txt"));
		expect(resolveToolPath(cwd, "  spaced.txt  ")).toBe(join(cwd, "spaced.txt"));
		const abs = join(cwd, "absolute.txt");
		expect(resolveToolPath("/some/other", abs)).toBe(abs);
		expect(resolveToolPath(cwd, "~/notes.txt")).toBe(resolve(homedir(), "notes.txt"));
		expect(resolveToolPath(cwd, "~")).toBe(homedir());
	});

	test("rejects missing/blank paths", () => {
		const cwd = tempDir();
		expect(() => resolveToolPath(cwd, "")).toThrow("path is required");
		expect(() => resolveToolPath(cwd, "   ")).toThrow("path is required");
		expect(() => resolveToolPath(cwd, undefined as any)).toThrow("path is required");
	});
});

describe("truncateOutput", () => {
	test("keeps short text and truncates long text with marker", () => {
		expect(truncateOutput("abc", 5)).toBe("abc");
		expect(truncateOutput("abcde", 5)).toBe("abcde");
		expect(truncateOutput("abcdef", 5)).toBe("abcde\n…[truncated 1 chars]");
		const big = "x".repeat(OUTPUT_LIMIT + 5);
		expect(truncateOutput(big)).toBe(`${"x".repeat(OUTPUT_LIMIT)}\n…[truncated 5 chars]`);
	});
});

describe("baseToolDefs", () => {
	const baseNames = [
		"read",
		"write",
		"shell",
		"web_search",
		"spawn_agent",
		"list_agents",
		"send_message",
		"escalate_to_to",
		"wait_for_agents",
		"cancel_agent",
		"recall",
	];
	const names = (layer: number, custom: ChatToolDef[] = []) =>
		baseToolDefs(layer, custom).map((d) => d.function.name);

	test("layer 0 (TO) gets base + creators + agent-md tools", () => {
		expect(names(0)).toEqual([
			...baseNames,
			"create_skill",
			"create_tool",
			"read_agent_md",
			"update_agent_md",
		]);
	});

	test("layer 1 gets base + creators only", () => {
		expect(names(1)).toEqual([...baseNames, "create_skill", "create_tool"]);
	});

	test("layer 2+ gets only base tools", () => {
		expect(names(2)).toEqual(baseNames);
		expect(names(5)).toEqual(baseNames);
	});

	test("custom defs are appended and do not leak between calls", () => {
		const custom: ChatToolDef = {
			type: "function",
			function: {
				name: "custom_probe",
				description: "probe",
				parameters: { type: "object", properties: {} },
			},
		};
		const defs = baseToolDefs(2, [custom]);
		expect(defs.map((d) => d.function.name)).toEqual([...baseNames, "custom_probe"]);
		expect(defs[defs.length - 1]).toBe(custom);
		expect(baseToolDefs(2).map((d) => d.function.name)).toEqual(baseNames);

		const toDefs = baseToolDefs(0, [custom]);
		expect(toDefs.map((d) => d.function.name).at(-1)).toBe("custom_probe");
		expect(toDefs.map((d) => d.function.name)).toContain("read_agent_md");
	});

	test("cancel_agent advertises the dismiss flag (optional, not required)", () => {
		const cancel = baseToolDefs(2).find((d) => d.function.name === "cancel_agent");
		expect(cancel).toBeDefined();
		const params = cancel!.function.parameters;
		expect(Object.keys(params.properties)).toEqual(["target", "subtree", "dismiss"]);
		expect(params.properties.dismiss.type).toBe("boolean");
		expect(typeof params.properties.dismiss.description).toBe("string");
		expect(params.properties.dismiss.description.length).toBeGreaterThan(0);
		expect(params.required).toEqual(["target"]);
		expect(params.required).not.toContain("dismiss");
		expect(cancel!.function.description).toContain("dismiss");
	});
});

describe("execRead", () => {
	test("reads full text and supports offset/limit", async () => {
		const dir = tempDir();
		writeFileSync(join(dir, "sample.txt"), "line1\nline2\nline3\nline4\nline5", "utf8");
		expect(await execRead({ path: "sample.txt" }, dir)).toBe("line1\nline2\nline3\nline4\nline5");
		expect(await execRead({ path: join(dir, "sample.txt") }, dir)).toBe(
			"line1\nline2\nline3\nline4\nline5",
		);
		expect(await execRead({ path: "sample.txt", offset: 2, limit: 2 }, dir)).toBe(
			"[lines 2-3 of 5]\nline2\nline3",
		);
		expect(await execRead({ path: "sample.txt", offset: 4 }, dir)).toBe(
			"[lines 4-5 of 5]\nline4\nline5",
		);
		expect(await execRead({ path: "sample.txt", limit: 3 }, dir)).toBe(
			"[lines 1-3 of 5]\nline1\nline2\nline3",
		);
		expect(await execRead({ path: "sample.txt", offset: 0, limit: 2 }, dir)).toBe(
			"[lines 1-2 of 5]\nline1\nline2",
		);
		expect(await execRead({ path: "sample.txt", offset: 4, limit: 99 }, dir)).toBe(
			"[lines 4-5 of 5]\nline4\nline5",
		);
	});

	test("truncates files longer than OUTPUT_LIMIT with a hint", async () => {
		const dir = tempDir();
		const big = "x".repeat(OUTPUT_LIMIT + 50);
		writeFileSync(join(dir, "big.txt"), big, "utf8");
		const out = await execRead({ path: "big.txt" }, dir);
		expect(out.startsWith("x".repeat(OUTPUT_LIMIT))).toBe(true);
		expect(out).toContain("…[truncated 50 chars; use offset/limit or shell tools to read more]");
		const marker = "\n…[truncated 50 chars; use offset/limit or shell tools to read more]";
		expect(out.length).toBe(OUTPUT_LIMIT + marker.length);
	});

	test("errors for directories, missing files and missing path arg", async () => {
		const dir = tempDir();
		mkdirSync(join(dir, "subdir"));
		await expect(execRead({ path: "." }, dir)).rejects.toThrow(/is a directory/);
		await expect(execRead({ path: "subdir" }, dir)).rejects.toThrow(/is a directory/);
		await expect(execRead({ path: "missing.txt" }, dir)).rejects.toThrow(/no such file|ENOENT/i);
		await expect(execRead({ path: "  " }, dir)).rejects.toThrow("read: 'path' is required");
		await expect(execRead({} as any, dir)).rejects.toThrow("read: 'path' is required");
	});
});

describe("execWrite", () => {
	test("creates parent directories and overwrites files with byte count", async () => {
		const dir = tempDir();
		const target = join(dir, "nested", "deep", "file.txt");
		const result = await execWrite({ path: "nested/deep/file.txt", content: "héllo" }, dir);
		expect(result).toBe(`Wrote 6 bytes to ${target}`);
		expect(readFileSync(target, "utf8")).toBe("héllo");

		const overwrite = await execWrite({ path: "nested/deep/file.txt", content: "new" }, dir);
		expect(overwrite).toBe(`Wrote 3 bytes to ${target}`);
		expect(readFileSync(target, "utf8")).toBe("new");

		const empty = await execWrite({ path: "empty.txt", content: "" }, dir);
		expect(empty).toBe(`Wrote 0 bytes to ${join(dir, "empty.txt")}`);
		expect(existsSync(join(dir, "empty.txt"))).toBe(true);
	});

	test("validates path and content", async () => {
		const dir = tempDir();
		await expect(execWrite({ path: " ", content: "x" }, dir)).rejects.toThrow(
			"write: 'path' is required",
		);
		await expect(execWrite({ path: "x.txt", content: 123 as any }, dir)).rejects.toThrow(
			"write: 'content' must be a string",
		);
	});
});

describe("execShell", () => {
	let previousShell: string | undefined;

	beforeEach(() => {
		previousShell = process.env.INCEPTION_SHELL;
		if (process.platform === "win32") process.env.INCEPTION_SHELL = "bash";
	});

	afterEach(() => {
		if (previousShell === undefined) delete process.env.INCEPTION_SHELL;
		else process.env.INCEPTION_SHELL = previousShell;
	});

	bashTest("returns stdout and exit code 0", async () => {
		const dir = tempDir();
		const res = await execShell({ command: "echo hello" }, dir);
		expect(res.exitCode).toBe(0);
		expect(res.timedOut).toBe(false);
		expect(res.aborted).toBe(false);
		expect(res.output).toContain("exit_code: 0");
		expect(res.output).toContain("stdout:\nhello");
		expect(res.output).not.toContain("stderr:");
	});

	bashTest("returns nonzero exit code and stderr", async () => {
		const dir = tempDir();
		const res = await execShell({ command: "echo oops >&2; exit 3" }, dir);
		expect(res.exitCode).toBe(3);
		expect(res.timedOut).toBe(false);
		expect(res.output).toContain("exit_code: 3");
		expect(res.output).toContain("stderr:\noops");
		expect(res.output).not.toContain("stdout:");
	});

	bashTest("includes both stdout and stderr sections", async () => {
		const dir = tempDir();
		const res = await execShell({ command: "echo out; echo err >&2; exit 2" }, dir);
		expect(res.exitCode).toBe(2);
		expect(res.output).toContain("exit_code: 2");
		expect(res.output).toContain("stdout:");
		expect(res.output).toContain("stderr:");
		expect(res.output.indexOf("stdout:")).toBeLessThan(res.output.indexOf("stderr:"));
		expect(res.output).toContain("out");
		expect(res.output).toContain("err");
	});

	bashTest("runs in the provided cwd", async () => {
		const dir = tempDir();
		const res = await execShell({ command: "pwd; echo data > created.txt" }, dir);
		expect(res.exitCode).toBe(0);
		expect(pathVariants(dir).some((v) => res.output.includes(v))).toBe(true);
		expect(readFileSync(join(dir, "created.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("data\n");
	});

	bashTest("times out long-running commands", async () => {
		const dir = tempDir();
		const start = Date.now();
		const res = await execShell({ command: "sleep 5", timeout_ms: 1000 }, dir);
		expect(res.timedOut).toBe(true);
		expect(res.aborted).toBe(false);
		expect(res.output).toContain("[timed out after 1000ms]");
		expect(res.exitCode).not.toBe(0);
		expect(Date.now() - start).toBeLessThan(4000);
	});

	bashTest("aborts on AbortSignal", async () => {
		const dir = tempDir();
		const controller = new AbortController();
		const start = Date.now();
		const pending = execShell({ command: "sleep 5" }, dir, controller.signal);
		setTimeout(() => controller.abort(), 150);
		const res = await pending;
		expect(res.aborted).toBe(true);
		expect(res.timedOut).toBe(false);
		expect(res.output).toContain("[cancelled]");
		expect(Date.now() - start).toBeLessThan(4000);
	});

	bashTest("handles an already-aborted signal", async () => {
		const dir = tempDir();
		const controller = new AbortController();
		controller.abort();
		const res = await execShell({ command: "sleep 5" }, dir, controller.signal);
		expect(res.aborted).toBe(true);
		expect(res.output).toContain("[cancelled]");
	});

	test("validates command", async () => {
		const dir = tempDir();
		await expect(execShell({ command: "" }, dir)).rejects.toThrow("shell: 'command' is required");
		await expect(execShell({ command: "   " }, dir)).rejects.toThrow("shell: 'command' is required");
	});
});

const DUCKDUCKGO_LITE_FIXTURE = `<!DOCTYPE html>
<html><head><title>DuckDuckGo Lite</title></head>
<body>
<table border="0" cellpadding="0" cellspacing="0">
<tr>
<td valign="top">
<a rel="nofollow" href="https://example.com/a" class='result-link'>Tom &amp; Jerry&#x27;s <b>Guide</b></a>
</td>
</tr>
<tr>
<td class='result-snippet'>A <b>bold</b>   snippet &lt;tag&gt; &amp; more&nbsp;text</td>
</tr>
<tr>
<td valign="top">
<a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh" class="result-link">Bun &quot;Runtime&quot;</a>
</td>
</tr>
<tr>
<td class="result-snippet">Fast  JavaScript &#39;now&#39; &amp; &#x2F;</td>
</tr>
<tr>
<td valign="top">
<a class="result-link extra" href="https://third.example/path">Third &lt;Result&gt;</a>
</td>
</tr>
<tr>
<td class='result-snippet'>Third snippet with &#x27;quotes&#x27; &amp; &quot;stuff&quot;</td>
</tr>
</table>
</body></html>`;

describe("parseDuckDuckGoLite", () => {
	test("extracts links, snippets, protocol-relative URLs and decodes entities", () => {
		expect(parseDuckDuckGoLite(DUCKDUCKGO_LITE_FIXTURE, 5)).toEqual([
			{
				title: "Tom & Jerry's Guide",
				url: "https://example.com/a",
				snippet: "A bold snippet <tag> & more text",
			},
			{
				title: 'Bun "Runtime"',
				url: "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fbun.sh",
				snippet: "Fast JavaScript 'now' & /",
			},
			{
				title: "Third <Result>",
				url: "https://third.example/path",
				snippet: "Third snippet with 'quotes' & \"stuff\"",
			},
		]);
	});

	test("respects maxResults and returns empty on no matches", () => {
		const all = parseDuckDuckGoLite(DUCKDUCKGO_LITE_FIXTURE, 10);
		expect(all.length).toBe(3);
		expect(parseDuckDuckGoLite(DUCKDUCKGO_LITE_FIXTURE, 2)).toEqual(all.slice(0, 2));
		expect(parseDuckDuckGoLite(DUCKDUCKGO_LITE_FIXTURE, 1)).toEqual(all.slice(0, 1));
		expect(parseDuckDuckGoLite(DUCKDUCKGO_LITE_FIXTURE, 0)).toEqual([]);
		expect(parseDuckDuckGoLite("<html><body><p>No results</p></body></html>", 5)).toEqual([]);
		expect(parseDuckDuckGoLite("", 5)).toEqual([]);
	});

	test("decodes numeric entities in titles and snippets", () => {
		const html =
			"<a href='https://x.test' class='result-link'>Caf&#233; &#x2603;</a>" +
			"<td class='result-snippet'>1 &lt; 2 &amp;&amp; 3 &gt; 2</td>";
		expect(parseDuckDuckGoLite(html, 5)).toEqual([
			{ title: "Café ☃", url: "https://x.test", snippet: "1 < 2 && 3 > 2" },
		]);
	});
});

function makeLibraryTool(
	dir: string,
	script: string,
	interpreter: "bash" | "python" | "node" = "bash",
	name = "probe_tool",
): LibraryTool {
	const ext = interpreter === "bash" ? "sh" : interpreter === "python" ? "py" : "js";
	const scriptPath = join(dir, `${name}.${ext}`);
	writeFileSync(scriptPath, script, { mode: 0o755 });
	return {
		meta: {
			name,
			description: "test tool",
			parameters: { type: "object", properties: {} },
			interpreter,
			scriptPath,
			createdAt: Date.now(),
			createdBy: "tester",
		},
		code: script,
	};
}

function makeCtx(cwd: string): CustomToolContext {
	return {
		cwd,
		agentId: "a_42",
		agentName: "Alice",
		layer: 2,
		sessionId: "s_99",
	};
}

describe("execCustomTool", () => {
	bashTest("runs a bash tool with stdin JSON and INCEPTION_* env vars", async () => {
		const dir = tempDir();
		const workDir = join(dir, "work");
		mkdirSync(workDir);
		const script = [
			"#!/usr/bin/env bash",
			'payload="$(cat)"',
			"printf 'stdin=%s\\n' \"$payload\"",
			"printf 'args=%s\\n' \"$INCEPTION_TOOL_ARGS\"",
			"printf 'id=%s\\n' \"$INCEPTION_AGENT_ID\"",
			"printf 'name=%s\\n' \"$INCEPTION_AGENT_NAME\"",
			"printf 'layer=%s\\n' \"$INCEPTION_LAYER\"",
			"printf 'session=%s\\n' \"$INCEPTION_SESSION_ID\"",
			"printf 'cwd=%s\\n' \"$INCEPTION_CWD\"",
			"pwd",
		].join("\n");
		const tool = makeLibraryTool(dir, script);
		const result = await execCustomTool(tool, { b: 2, a: "hello" }, makeCtx(workDir));
		expect(result.exitCode).toBe(0);
		const argJson = JSON.stringify({ b: 2, a: "hello" });
		expect(result.output).toContain(`stdin=${argJson}`);
		expect(result.output).toContain(`args=${argJson}`);
		expect(result.output).toContain("id=a_42");
		expect(result.output).toContain("name=Alice");
		expect(result.output).toContain("layer=2");
		expect(result.output).toContain("session=s_99");
		expect(result.output).toContain(`cwd=${workDir}`);
		const lastLine = result.output.trim().split("\n").at(-1) ?? "";
		expect(pathVariants(workDir)).toContain(lastLine);
	});

	bashTest("formats nonzero exits with stdout and stderr", async () => {
		const dir = tempDir();
		const tool = makeLibraryTool(dir, 'echo "some out"; echo "some err" >&2; exit 7');
		const result = await execCustomTool(tool, {}, makeCtx(dir));
		expect(result.exitCode).toBe(7);
		expect(result.output.startsWith("[exit_code: 7]\n")).toBe(true);
		expect(result.output).toContain("some out");
		expect(result.output).toContain("stderr:\nsome err");
		expect(result.output.indexOf("some out")).toBeLessThan(result.output.indexOf("stderr:"));
	});

	bashTest("returns a placeholder when a successful tool prints nothing", async () => {
		const dir = tempDir();
		const tool = makeLibraryTool(dir, "exit 0");
		const result = await execCustomTool(tool, {}, makeCtx(dir));
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("(no output)");
	});

	bashTest("reports a missing script file as a failed tool run", async () => {
		const dir = tempDir();
		const tool = makeLibraryTool(dir, "echo hi");
		tool.meta.scriptPath = join(dir, "does-not-exist.sh");
		const result = await execCustomTool(tool, {}, makeCtx(dir));
		expect(result.exitCode).toBe(127);
		expect(result.output.startsWith("[exit_code: 127]\n")).toBe(true);
		expect(result.output).toContain("stderr:");
		expect(result.output).toContain("does-not-exist.sh");
	});

	bashTest("handles tools that exit without reading stdin", async () => {
		const dir = tempDir();
		const tool = makeLibraryTool(dir, "echo done; exit 2");
		const result = await execCustomTool(tool, { big: "x".repeat(1000) }, makeCtx(dir));
		expect(result.exitCode).toBe(2);
		expect(result.output).toContain("[exit_code: 2]");
		expect(result.output).toContain("done");
	});
});
