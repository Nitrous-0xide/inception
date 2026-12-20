/**
 * Tool definitions and built-in tool execution for INCEPTION agents.
 *
 * Orchestration tools (spawn/list/send/escalate/wait/cancel + skill/tool/MD
 * management) are described here and executed by the runtime, which owns the
 * agent graph. Pure filesystem/network tools live here.
 */

import { mkdir, readFile, writeFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { ChatToolDef, LibraryTool } from "./types";
import { formatRecallResult, ragSearch } from "./rag";

export const OUTPUT_LIMIT = 30_000;
export const SHELL_OUTPUT_LIMIT = 24_000;

export function truncateOutput(text: string, max = OUTPUT_LIMIT): string {
	if (text.length <= max) return text;
	const omitted = text.length - max;
	return `${text.slice(0, max)}\n…[truncated ${omitted} chars]`;
}

export function resolveToolPath(cwd: string, p: string): string {
	let path = String(p ?? "").trim();
	if (!path) throw new Error("path is required");
	if (path === "~") path = homedir();
	else if (path.startsWith("~/") || path.startsWith("~\\")) path = resolve(homedir(), path.slice(2));
	if (!isAbsolute(path)) path = resolve(cwd, path);
	return path;
}

// ---------------------------------------------------------------------------
// Base tool schemas
// ---------------------------------------------------------------------------

const BASE_TOOLS: ChatToolDef[] = [
	{
		type: "function",
		function: {
			name: "read",
			description:
				"Read a text file from disk. Relative paths resolve against your working directory. Supports optional 1-based line offset and line limit.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "File path to read (absolute or relative to your cwd)." },
					offset: { type: "integer", description: "1-based line number to start reading from." },
					limit: { type: "integer", description: "Maximum number of lines to return." },
				},
				required: ["path"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "write",
			description:
				"Write full text content to a file, creating parent directories as needed. Overwrites existing files.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "File path to write." },
					content: { type: "string", description: "Complete file content." },
				},
				required: ["path", "content"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "shell",
			description:
				"Execute a bash command/script in your working directory. Returns exit code, stdout and stderr. Use for commands, tests, builds, running scripts. Commands time out after timeout_ms (default 120000, max 600000).",
			parameters: {
				type: "object",
				properties: {
					command: { type: "string", description: "Bash command or multi-line script." },
					timeout_ms: { type: "integer", description: "Timeout in milliseconds (max 600000)." },
				},
				required: ["command"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "web_search",
			description: "Search the web with DuckDuckGo and return numbered titles, URLs and snippets.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "Search query." },
					max_results: { type: "integer", description: "Number of results (1-10, default 5)." },
				},
				required: ["query"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "spawn_agent",
			description:
				"Create a new agent in the layer directly below you. You choose its name and task. It starts immediately if a slot is free, otherwise it queues and starts automatically. Returns its id, layer, status and current slots. Delegate aggressively whenever free slots exist.",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Unique display name for the new agent (e.g. 'Auth Scout')." },
					task: { type: "string", description: "Complete, self-contained task description for the new agent." },
					context: { type: "string", description: "Optional extra context, files, findings or constraints." },
				},
				required: ["name", "task"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "list_agents",
			description:
				"Show the agent family tree with ids, names, layers, statuses, tasks and current global slot usage. Use this to find agents to message or check on progress.",
			parameters: {
				type: "object",
				properties: {
					scope: {
						type: "string",
						enum: ["session", "all"],
						description: "'session' (default) shows your session tree; 'all' lists every agent across all sessions.",
					},
					show_tasks: { type: "boolean", description: "Include task snippets (default true)." },
				},
			},
		},
	},
	{
		type: "function",
		function: {
			name: "send_message",
			description:
				"Send an asynchronous message to another agent in the round table. Address by name or id. Replies arrive in your inbox as user messages. Layer 1 agents may message TO; lower layers cannot message TO directly (use escalate_to_to or message their layer 1 ancestor). TO may only message layer 1 agents directly.",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string", description: "Recipient agent name or id." },
					message: { type: "string", description: "Message content." },
				},
				required: ["to", "message"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "escalate_to_to",
			description:
				"Escalate a message toward TO through your layer 1 ancestor. If you are layer 1 this sends directly to TO; lower layers send to their layer 1 ancestor, who is responsible for relaying to TO.",
			parameters: {
				type: "object",
				properties: {
					message: { type: "string", description: "What TO needs to know or decide." },
				},
				required: ["message"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "wait_for_agents",
			description:
				"Wait until the given agents finish (status idle/error/cancelled) or until you receive a new message, whichever comes first. Defaults to your direct children when targets are omitted. Returns their statuses and results. Max timeout 300000ms.",
			parameters: {
				type: "object",
				properties: {
					targets: {
						type: "array",
						items: { type: "string" },
						description: "Agent names or ids to wait for. Omit to wait for your direct children.",
					},
					timeout_ms: { type: "integer", description: "Maximum wait in milliseconds (default 120000, max 300000)." },
				},
			},
		},
	},
	{
		type: "function",
		function: {
			name: "cancel_agent",
			description:
				"Cancel a running/queued descendant agent (and optionally its whole subtree). Cancelled agents can no longer run. Cancelling stops an agent but leaves it in the agent map as cancelled; pass dismiss: true (aliases: retire, done) to also remove a finished or no-longer-needed subagent from the live agent map once it is cancelled.",
			parameters: {
				type: "object",
				properties: {
					target: { type: "string", description: "Descendant agent name or id." },
					subtree: { type: "boolean", description: "Also cancel all descendants of the target." },
					dismiss: { type: "boolean", description: "Also remove the agent from the live agent map once it is cancelled (use when a subagent is finished or no longer needed)." },
				},
				required: ["target"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "recall",
			description:
				"Search the session's archived transcript (R6 lossless RAG): everything compaction dropped and every log entry that scrolled off the ring is stored verbatim and is retrievable here. Lexical BM25 search with a char-3-gram fallback, offline and deterministic. Returns the verbatim archived text with speaker, message index range and timestamps.",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string", description: "What to look for (terms, a phrase, a file name, an id)." },
					limit: { type: "integer", description: "Maximum hits to return (1-20, default 5)." },
					agent: { type: "string", description: "Restrict to one agent: its name or its id (case-insensitive). Omit for the whole session." },
					before: { type: "integer", description: "Only hits whose newest timestamp is at or before this unix-ms value." },
				},
				required: ["query"],
			},
		},
	},
];

const CREATOR_TOOLS: ChatToolDef[] = [
	{
		type: "function",
		function: {
			name: "create_skill",
			description:
				"Create a reusable skill as a SKILL.md file in the shared library. The skill is listed in every agent's system prompt and can be read by any agent. Only TO and layer 1 agents may create skills.",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "Short skill name." },
					description: { type: "string", description: "One-line description of when to use it." },
					instructions: { type: "string", description: "Full markdown instructions (SKILL.md content)." },
				},
				required: ["name", "description", "instructions"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "create_tool",
			description:
				"Create a custom executable tool in the shared library. The tool receives its arguments as JSON on stdin and in $INCEPTION_TOOL_ARGS and must print its result to stdout. It becomes callable by your agent on its next step and by all agents after creation. Only TO and layer 1 agents may create tools.",
			parameters: {
				type: "object",
				properties: {
					name: {
						type: "string",
						description: "Tool name: letters, digits, underscore, dash; must start with a letter or underscore (e.g. 'fetch_json').",
					},
					description: { type: "string", description: "What the tool does and when to use it." },
					parameters: {
						type: "object",
						description: "JSON Schema object describing the tool's arguments (type: 'object', properties, required).",
					},
					script: { type: "string", description: "Executable script source." },
					interpreter: {
						type: "string",
						enum: ["bash", "python", "node", "powershell"],
						description: "Interpreter to run the script (default 'bash'). On Windows, prefer 'powershell' or 'python'.",
					},
				},
				required: ["name", "description", "parameters", "script"],
			},
		},
	},
];

const TO_TOOLS: ChatToolDef[] = [
	{
		type: "function",
		function: {
			name: "read_agent_md",
			description:
				"Read one of the underlying agent prompt MD files (to.md for TO, layer1.md for layer 1 agents, layer.md for layer 2+ agents). TO only.",
			parameters: {
				type: "object",
				properties: {
					file: { type: "string", enum: ["to.md", "layer1.md", "layer.md"] },
				},
				required: ["file"],
			},
		},
	},
	{
		type: "function",
		function: {
			name: "update_agent_md",
			description:
				"Replace the content of an underlying agent prompt MD file (to.md, layer1.md, layer.md). Only TO may edit these files. Changes take effect on every agent's next turn.",
			parameters: {
				type: "object",
				properties: {
					file: { type: "string", enum: ["to.md", "layer1.md", "layer.md"] },
					content: { type: "string", description: "Complete new markdown content." },
				},
				required: ["file", "content"],
			},
		},
	},
];

export const ORCHESTRATION_TOOL_NAMES = new Set([
	"spawn_agent",
	"list_agents",
	"send_message",
	"escalate_to_to",
	"wait_for_agents",
	"cancel_agent",
	"create_skill",
	"create_tool",
	"read_agent_md",
	"update_agent_md",
]);

export const CREATOR_TOOL_NAMES = new Set(["create_skill", "create_tool"]);
export const TO_ONLY_TOOL_NAMES = new Set(["read_agent_md", "update_agent_md"]);

export function baseToolDefs(layer: number, customTools: ChatToolDef[] = []): ChatToolDef[] {
	const defs: ChatToolDef[] = [...BASE_TOOLS];
	if (layer === 0) {
		defs.push(...CREATOR_TOOLS, ...TO_TOOLS);
	} else if (layer === 1) {
		defs.push(...CREATOR_TOOLS);
	}
	defs.push(...customTools);
	return defs;
}

// ---------------------------------------------------------------------------
// Built-in tool execution
// ---------------------------------------------------------------------------

export interface ReadArgs {
	path: string;
	offset?: number;
	limit?: number;
}

export async function execRead(args: ReadArgs, cwd: string): Promise<string> {
	if (!args || typeof args.path !== "string" || !args.path.trim()) throw new Error("read: 'path' is required");
	const full = resolveToolPath(cwd, args.path);
	const info = await stat(full);
	if (info.isDirectory()) {
		throw new Error(`read: '${args.path}' is a directory; use shell (ls) or a file path`);
	}
	let text = await readFile(full, "utf8");
	let note = "";
	if (typeof args.offset === "number" || typeof args.limit === "number") {
		const lines = text.split(/\r?\n/);
		const total = lines.length;
		const start = Math.max(1, Math.floor(args.offset ?? 1));
		const limit = args.limit && args.limit > 0 ? Math.floor(args.limit) : total - start + 1;
		const slice = lines.slice(start - 1, start - 1 + limit);
		text = slice.join("\n");
		note = slice.length
			? `[lines ${start}-${start + slice.length - 1} of ${total}]`
			: `[no lines returned: offset ${start} is past end of file (${total} lines)]`;
	}
	if (text.length > OUTPUT_LIMIT) {
		const omitted = text.length - OUTPUT_LIMIT;
		text = `${text.slice(0, OUTPUT_LIMIT)}\n…[truncated ${omitted} chars; use offset/limit or shell tools to read more]`;
	}
	return note ? `${note}\n${text}` : text;
}

export interface WriteArgs {
	path: string;
	content: string;
}

export async function execWrite(args: WriteArgs, cwd: string): Promise<string> {
	if (!args || typeof args.path !== "string" || !args.path.trim()) throw new Error("write: 'path' is required");
	if (typeof args.content !== "string") throw new Error("write: 'content' must be a string");
	const full = resolveToolPath(cwd, args.path);
	await mkdir(dirname(full), { recursive: true });
	await writeFile(full, args.content, "utf8");
	return `Wrote ${Buffer.byteLength(args.content, "utf8")} bytes to ${full}`;
}

export interface ShellArgs {
	command: string;
	timeout_ms?: number;
}

export interface ShellResult {
	output: string;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
}

const POWERSHELL_ARGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden"];

/** Build PowerShell args using -EncodedCommand (UTF-16LE base64) to avoid quoting bugs. */
function powershellEncodedArgs(command: string): string[] {
	const prelude =
		"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [Console]::OutputEncoding; ";
	const encoded = Buffer.from(prelude + command, "utf16le").toString("base64");
	return [...POWERSHELL_ARGS, "-EncodedCommand", encoded];
}

function shellBasename(value: string): string {
	const base = basename(value.trim()).toLowerCase();
	return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** Build the argv used by the `shell` tool for the current platform. */
export function buildShellCommand(
	command: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const override = typeof env.INCEPTION_SHELL === "string" ? env.INCEPTION_SHELL.trim() : "";
	if (platform === "win32") {
		if (!override) {
			return ["powershell.exe", ...powershellEncodedArgs(command)];
		}
		switch (shellBasename(override)) {
			case "cmd":
				return ["cmd.exe", "/d", "/s", "/c", command];
			case "pwsh":
				return ["pwsh.exe", ...powershellEncodedArgs(command)];
			case "powershell":
				return ["powershell.exe", ...powershellEncodedArgs(command)];
			case "bash":
				return ["bash", "-lc", command];
			default:
				return [override, "-c", command];
		}
	}
	if (!override) return ["bash", "-lc", command];
	const base = shellBasename(override);
	if (base === "sh" || base === "bash" || base === "zsh") return [override, "-lc", command];
	return [override, "-c", command];
}

export interface InterpreterToolLike {
	meta: { interpreter: string; scriptPath: string };
}

function envPath(env: NodeJS.ProcessEnv): string | undefined {
	return env.PATH ?? env.Path ?? env.path;
}

function whichInEnv(name: string, env: NodeJS.ProcessEnv): string | null {
	const path = envPath(env);
	try {
		return path !== undefined ? Bun.which(name, { PATH: path }) : Bun.which(name);
	} catch {
		return null;
	}
}

export interface RecallArgs {
	query?: string;
	limit?: number;
	agent?: string;
	before?: number;
}

/**
 * Execute the `recall` tool against a session's archive. Pure wrapper around
 * `ragSearch` + `formatRecallResult`; never throws.
 */
export function execRecall(args: RecallArgs, sessionId: string): string {
	const query = String(args?.query ?? "");
	const out = ragSearch(sessionId, query, {
		limit: args?.limit,
		agent: args?.agent,
		before: args?.before,
	});
	return formatRecallResult(out);
}

/** Build the argv used to run a custom library tool with its declared interpreter. */
export function buildInterpreterCommand(
	tool: InterpreterToolLike,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const interpreter = String(tool.meta.interpreter ?? "bash").toLowerCase();
	const scriptPath = tool.meta.scriptPath;
	const envValue = (name: string): string => {
		const v = env[name];
		return typeof v === "string" ? v.trim() : "";
	};
	switch (interpreter) {
		case "powershell":
		case "pwsh": {
			const override = envValue("INCEPTION_POWERSHELL");
			if (override) return [override, ...POWERSHELL_ARGS, "-File", scriptPath];
			if (platform === "win32") {
				const exe = whichInEnv("pwsh", env) ? "pwsh.exe" : "powershell.exe";
				return [exe, ...POWERSHELL_ARGS, "-File", scriptPath];
			}
			if (whichInEnv("pwsh", env)) return ["pwsh", ...POWERSHELL_ARGS, "-File", scriptPath];
			throw new Error(
				"powershell interpreter requires PowerShell 7+ (pwsh) on this platform; install pwsh or use python, node, or bash",
			);
		}
		case "python": {
			const override = envValue("INCEPTION_PYTHON");
			if (override) return [override, scriptPath];
			return [platform === "win32" ? "python" : "python3", scriptPath];
		}
		case "node": {
			const override = envValue("INCEPTION_NODE");
			if (override) return [override, scriptPath];
			return ["node", scriptPath];
		}
		case "bash":
		default: {
			const override = envValue("INCEPTION_BASH");
			if (override) return [override, scriptPath];
			if (platform === "win32") {
				if (whichInEnv("bash", env)) return ["bash", scriptPath];
				throw new Error(
					"bash interpreter not available on Windows; use python, node, or powershell",
				);
			}
			return ["bash", scriptPath];
		}
	}
}

function killProcessTree(proc: ReturnType<typeof Bun.spawn>): void {
	try {
		const pid = (proc as any).pid;
		if (process.platform === "win32" && typeof pid === "number" && pid > 0) {
			try {
				// Synchronous: the caller is aborting/timing out a command and the
				// child tree must be gone before we return (a fire-and-forget taskkill
				// can be dropped or leave the shell running until the command ends).
				Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
					stdin: "ignore",
					stdout: "ignore",
					stderr: "ignore",
					windowsHide: true,
				});
				return;
			} catch {
				// fall through to direct kill
			}
		}
		proc.kill();
	} catch {
		// already exited / unavailable
	}
}

export async function execShell(args: ShellArgs, cwd: string, signal?: AbortSignal): Promise<ShellResult> {
	if (!args || typeof args.command !== "string" || !args.command.trim()) {
		throw new Error("shell: 'command' is required");
	}
	const timeoutMs = Math.min(600_000, Math.max(1000, Math.floor(args.timeout_ms ?? 120_000)));
	const cmd = buildShellCommand(args.command);
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(cmd, {
			cwd,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env },
			// Windows: never open a visible console window for background shell commands.
			windowsHide: true,
		});
	} catch (err: any) {
		throw new Error(`shell: failed to start ${cmd[0]}: ${err?.message ?? err}`);
	}

	let timedOut = false;
	let aborted = false;
	const kill = () => {
		killProcessTree(proc);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		kill();
	}, timeoutMs);
	const onAbort = () => {
		aborted = true;
		kill();
	};
	if (signal) {
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}

	let stdout = "";
	let stderr = "";
	let exitCode: number | null = null;
	const outPromise = new Response(proc.stdout as ReadableStream).text();
	const errPromise = new Response(proc.stderr as ReadableStream).text();
	// Avoid unhandled rejections if the streams are abandoned after a kill.
	outPromise.catch(() => {});
	errPromise.catch(() => {});
	try {
		exitCode = (await proc.exited) ?? null;
		const streams = Promise.all([outPromise, errPromise]);
		if (timedOut || aborted) {
			// The direct shell is dead; on Windows an orphaned grandchild (e.g. a
			// Git Bash `sleep`) can keep the inherited stdout/stderr pipes open until
			// it finishes. Drain for a short grace window, then return without waiting
			// for the orphan — an abort/timeout must return promptly.
			let grace: ReturnType<typeof setTimeout> | null = null;
			const drained = await Promise.race([
				streams,
				new Promise<[string, string]>((resolve) => {
					grace = setTimeout(() => resolve(["", ""]), 150);
				}),
			]);
			if (grace) clearTimeout(grace);
			stdout = drained[0];
			stderr = drained[1];
		} else {
			const [out, err] = await streams;
			stdout = out;
			stderr = err;
		}
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}

	if (stdout.length > SHELL_OUTPUT_LIMIT) {
		stdout = `${stdout.slice(0, SHELL_OUTPUT_LIMIT)}\n…[stdout truncated ${stdout.length - SHELL_OUTPUT_LIMIT} chars]`;
	}
	if (stderr.length > SHELL_OUTPUT_LIMIT) {
		stderr = `${stderr.slice(0, SHELL_OUTPUT_LIMIT)}\n…[stderr truncated ${stderr.length - SHELL_OUTPUT_LIMIT} chars]`;
	}
	if (aborted) stderr += "\n[cancelled]";
	else if (timedOut) stderr += `\n[timed out after ${timeoutMs}ms]`;

	const parts = [`exit_code: ${exitCode}`];
	if (stdout) parts.push(`stdout:\n${stdout}`);
	if (stderr) parts.push(`stderr:\n${stderr}`);
	return { output: parts.join("\n"), exitCode, timedOut, aborted };
}

export interface WebSearchArgs {
	query: string;
	max_results?: number;
}

function decodeHtml(s: string): string {
	return s
		.replace(/<[^>]+>/g, "")
		.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
			try {
				return String.fromCodePoint(parseInt(h, 16));
			} catch {
				return "";
			}
		})
		.replace(/&#(\d+);/g, (_, d) => {
			try {
				return String.fromCodePoint(parseInt(d, 10));
			} catch {
				return "";
			}
		})
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#x27;|&#39;|&apos;/g, "'")
		.replace(/\s+/g, " ")
		.trim();
}

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

export function parseDuckDuckGoLite(html: string, maxResults: number): SearchResult[] {
	const links: Array<{ url: string; title: string }> = [];
	const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
	let m: RegExpExecArray | null;
	while ((m = anchorRe.exec(html))) {
		const attrs = m[1];
		const classMatch = /\bclass\s*=\s*['"]([^'"]*)['"]/i.exec(attrs);
		if (!classMatch || !classMatch[1].split(/\s+/).includes("result-link")) continue;
		const hrefMatch = /\bhref\s*=\s*['"]([^'"]+)['"]/i.exec(attrs);
		if (!hrefMatch) continue;
		let url = hrefMatch[1];
		try {
			if (url.startsWith("//")) url = "https:" + url;
		} catch {
			// ignore
		}
		const title = decodeHtml(m[2]);
		if (title || url) links.push({ url, title });
	}
	const snippets: string[] = [];
	const snipRe = /<td\b[^>]*class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi;
	while ((m = snipRe.exec(html))) snippets.push(decodeHtml(m[1]));

	const out: SearchResult[] = [];
	for (let i = 0; i < links.length && out.length < maxResults; i++) {
		out.push({ title: links[i].title, url: links[i].url, snippet: snippets[i] ?? "" });
	}
	return out;
}

export async function execWebSearch(args: WebSearchArgs, signal?: AbortSignal): Promise<string> {
	if (!args || typeof args.query !== "string" || !args.query.trim()) throw new Error("web_search: 'query' is required");
	const maxResults = Math.min(10, Math.max(1, Math.floor(args.max_results ?? 5)));
	const endpoint = process.env.INCEPTION_SEARCH_ENDPOINT || "https://lite.duckduckgo.com/lite/";
	const timeout = AbortSignal.timeout(20_000);
	const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
	let res: Response;
	try {
		res = await fetch(endpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				"User-Agent":
					"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
				Accept: "text/html,application/xhtml+xml",
			},
			body: new URLSearchParams({ q: args.query }).toString(),
			signal: combined,
		});
	} catch (err: any) {
		if (err?.name === "AbortError" || signal?.aborted) throw new Error("web_search: aborted");
		throw new Error(`web_search: request failed: ${err?.message ?? err}`);
	}
	if (!res.ok) {
		const body = await res.text().catch(() => "");
		throw new Error(`web_search: HTTP ${res.status} ${res.statusText} ${body.slice(0, 200)}`);
	}
	const html = await res.text();
	const results = parseDuckDuckGoLite(html, maxResults);
	if (!results.length) return `No results found for: ${args.query}`;
	return results
		.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`)
		.join("\n\n");
}

// ---------------------------------------------------------------------------
// Custom library tool execution
// ---------------------------------------------------------------------------

export interface CustomToolContext {
	cwd: string;
	agentId: string;
	agentName: string;
	layer: number;
	sessionId: string;
}

export interface CustomToolResult {
	output: string;
	exitCode: number | null;
}

export async function execCustomTool(
	tool: LibraryTool,
	args: Record<string, any>,
	ctx: CustomToolContext,
	signal?: AbortSignal,
): Promise<CustomToolResult> {
	const meta = tool.meta;
	const cmd = buildInterpreterCommand(tool);
	const argJson = JSON.stringify(args ?? {});
	let proc: ReturnType<typeof Bun.spawn>;
	try {
		proc = Bun.spawn(cmd, {
			cwd: ctx.cwd,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
			env: {
				...process.env,
				INCEPTION_TOOL_ARGS: argJson,
				INCEPTION_AGENT_NAME: ctx.agentName,
				INCEPTION_AGENT_ID: ctx.agentId,
				INCEPTION_LAYER: String(ctx.layer),
				INCEPTION_SESSION_ID: ctx.sessionId,
				INCEPTION_CWD: ctx.cwd,
				PYTHONUTF8: "1",
				PYTHONIOENCODING: "utf-8",
			},
		});
	} catch (err: any) {
		throw new Error(`custom tool '${meta.name}' failed to start: ${err?.message ?? err}`);
	}
	try {
		const sink = proc.stdin as any;
		if (sink) {
			sink.write(argJson);
			await sink.end();
		}
	} catch {
		// Tool may not read stdin and exit early; ignore broken pipe.
	}

	let timedOut = false;
	const kill = () => {
		killProcessTree(proc);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		kill();
	}, 60_000);
	const onAbort = () => kill();
	if (signal) {
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	}
	try {
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout as ReadableStream).text(),
			new Response(proc.stderr as ReadableStream).text(),
			proc.exited,
		]);
		const parts: string[] = [];
		if (code !== 0) parts.push(`[exit_code: ${code}${timedOut ? ", timed out" : ""}]`);
		if (stdout) parts.push(stdout);
		if (stderr) parts.push(`stderr:\n${stderr}`);
		let output = parts.join("\n") || "(no output)";
		output = truncateOutput(output, OUTPUT_LIMIT);
		return { output, exitCode: code ?? null };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}
