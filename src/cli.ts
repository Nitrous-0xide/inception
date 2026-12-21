#!/usr/bin/env bun
/**
 * INCEPTION CLI entry point.
 *
 * Modes:
 *   inception                       interactive TUI (new session)
 *   inception --resume <id>         interactive TUI (existing session)
 *   inception -p "message"          one-shot print mode (waits for completion)
 *   inception daemon [start|stop|status]
 *   inception maxagents [N]
 *   inception sessions
 */

import { closeSync, existsSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDirs, getPaths } from "./config";
import { readEndpointFile, toRpcEndpoint } from "./endpoint";
import { RpcClient } from "./protocol";
import { isProgressQuiet, maybeSelfUpdate } from "./update";
import { VERSION } from "./version";
import type { SessionSnapshot, SessionSummary, SlotsInfo } from "./types";


interface CliArgs {
	command: "tui" | "print" | "daemon" | "maxagents" | "sessions" | "help" | "version";
	text?: string;
	resume?: string;
	cwd?: string;
	title?: string;
	waitAgents: boolean;
	timeoutMs?: number;
	daemonAction?: string;
	maxAgentsArg?: string;
	json: boolean;
}

function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = { command: "tui", waitAgents: true, json: false };
	const rest: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "-h" || a === "--help") return { ...args, command: "help" };
		if (a === "-v" || a === "--version") return { ...args, command: "version" };
		if (a === "-p" || a === "--print" || a === "--prompt") {
			args.command = "print";
			args.text = argv[++i] ?? "";
			continue;
		}
		if (a === "--resume" || a === "--session" || a === "-s") {
			args.resume = argv[++i] ?? "";
			continue;
		}
		if (a === "--cwd" || a === "-C") {
			args.cwd = argv[++i] ?? "";
			continue;
		}
		if (a === "--title") {
			args.title = argv[++i] ?? "";
			continue;
		}
		if (a === "--wait-agents") {
			args.waitAgents = true;
			continue;
		}
		if (a === "--no-wait-agents") {
			args.waitAgents = false;
			continue;
		}
		if (a === "--timeout") {
			args.timeoutMs = Number.parseInt(argv[++i] ?? "", 10);
			continue;
		}
		if (a === "--json") {
			args.json = true;
			continue;
		}
		if (a === "daemon") {
			args.command = "daemon";
			args.daemonAction = argv[++i] ?? "run";
			continue;
		}
		if (a === "maxagents" || a === "/maxagents") {
			args.command = "maxagents";
			const next = argv[i + 1];
			if (next !== undefined && (!next.startsWith("-") || /^-\d+$/.test(next))) {
				args.maxAgentsArg = argv[++i];
			}
			continue;
		}
		if (a === "sessions") {
			args.command = "sessions";
			continue;
		}
		if (a === "print" || a === "ask") {
			args.command = "print";
			args.text = argv[++i] ?? "";
			continue;
		}
		if (a.startsWith("-")) {
			// Unknown flag: keep scanning; report later? Ignore gracefully.
			continue;
		}
		rest.push(a);
	}
	if (args.command === "tui" && rest.length && args.text === undefined) {
		// `inception "message"` shorthand for one-shot print.
		args.command = "print";
		args.text = rest.join(" ");
	}
	return args;
}

const HELP = `inception ${VERSION} — layered, autonomous, high-concurrency agent harness

USAGE
  inception [options]                 open the TUI with a new session
  inception --resume <sessionId>      open the TUI on an existing session
  inception -p "<message>" [options]  one-shot: talk to TO, wait for completion, print
  inception maxagents [N]             show or set the global concurrent agent cap
  inception sessions                  list sessions (use --json for machine output)
  inception daemon [run|start|stop|status]

PROVIDERS & MODELS
  inception providers [list]                     list built-in + custom providers
  inception providers add <name> --url <route>   add a custom OpenAI-compatible route;
        [--key KEY | --key-env VAR]              auto-detects models from <route>/models
        [--model MODEL_ID] [--no-detect]         or use --model to add by model id directly
        [--header "Name: Value"]... [--no-use]
  inception providers use <name> [--model ID|auto] [--key KEY] [--url ROUTE]
  inception providers detect --url <route> [--key KEY]   detect models without saving
  inception providers remove <name>              remove a custom provider / override
  inception models [provider] [--refresh] [--json]       list models for a provider
  inception model [model-id|auto]                show or set the active model id

OPTIONS
  -C, --cwd <dir>        working directory for the session (default: current dir)
      --title <text>     session title
      --timeout <ms>     print-mode timeout (default 600000)
      --no-wait-agents   print mode returns as soon as TO's turn ends
      --json             JSON output for sessions/maxagents
  -h, --help             show this help
  -v, --version          show version

TUI KEYS
  Enter                  send message to TO (or run a /command)
  /maxagents [N]         show or change the global concurrent agent limit
  /help                  list commands
  /select <name>         view an agent's conversation
  /cancel <name>         interrupt TO's current run or cancel an agent
  /sessions              list sessions
  /quit                  exit the UI (daemon and agents keep running)
  Tab / Shift-Tab        switch pane focus / previous agent
  Up / Down              scroll chat or select an agent on the map
  Ctrl+B                 show or hide the agent map
  Ctrl+E                 inspect tool groups (arrows select, Ctrl+E toggles, Esc exits)
  PgUp / PgDn            scroll the conversation (one page)
  Ctrl+A                 full-screen agent map
  Full-screen map         Arrows pan · + / - zoom · 0 reset viewport
  Ctrl+T                 collapse thinking/tool calls
  Ctrl+U                 clear input + images
  Ctrl+V                 paste an image from the clipboard
  Ctrl+L                 redraw the screen
  Ctrl+C                 detach/exit
`;

function writeOut(s: string): void {
	try {
		process.stdout.write(s);
	} catch {
		// EPIPE / closed pipe
	}
}

async function tryConnect(timeoutMs = 400): Promise<RpcClient | null> {
	const ep = readEndpointFile();
	let target: any = null;
	if (ep) {
		target = toRpcEndpoint(ep);
	} else if (process.platform !== "win32") {
		// Legacy fallback: a Unix socket without a discovery file.
		const paths = getPaths();
		if (existsSync(paths.socketFile)) target = paths.socketFile;
	}
	if (!target) return null;
	try {
		return await RpcClient.connect(target, timeoutMs);
	} catch {
		return null;
	}
}

async function ensureDaemon(): Promise<RpcClient> {
	const existing = await tryConnect();
	if (existing) return existing;
	const paths = ensureDirs();
	let logFd = -1;
	try {
		logFd = openSync(paths.logFile, "a");
	} catch {
		logFd = -1;
	}
	const daemonScript = join(import.meta.dir, "daemon.ts");
	// In a `bun build --compile` executable the TypeScript sources live in Bun's
	// embedded fs ($bunfs / ~BUN), so spawn this executable itself with --daemon.
	const isStandalone =
		!existsSync(daemonScript) ||
		import.meta.dir.includes("$bunfs") ||
		import.meta.dir.includes("~BUN");
	const bunBin = Bun.which("bun") || process.execPath;
	const spawnCmd = isStandalone ? [process.execPath, "--daemon"] : [bunBin, daemonScript, "--daemon"];
	const proc = Bun.spawn(spawnCmd, {
		stdin: "ignore",
		stdout: logFd >= 0 ? logFd : "ignore",
		stderr: logFd >= 0 ? logFd : "ignore",
		env: { ...process.env },
		detached: true,
		windowsHide: true,
	});
	try {
		proc.unref();
	} catch {
		// ignore
	}
	if (logFd >= 0) {
		try {
			closeSync(logFd);
		} catch {
			// ignore
		}
	}
	for (let i = 0; i < 100; i++) {
		await Bun.sleep(100);
		const client = await tryConnect(300);
		if (client) return client;
	}
	let logTail = "";
	try {
		logTail = readFileSync(paths.logFile, "utf8").slice(-1200);
	} catch {
		// ignore
	}
	throw new Error(
		`Could not start the INCEPTION daemon.\nSee ${paths.logFile}${logTail ? `\n--- daemon log tail ---\n${logTail}` : ""}`,
	);
}

function printSlots(slots: SlotsInfo, max: number): void {
	const free = Math.max(0, max - slots.running);
	writeOut(
		`max agents: ${max}\nrunning: ${slots.running}/${max}  queued: ${slots.queued}  free: ${free}  total agents: ${slots.totalAgents}  sessions: ${slots.sessions}\n`,
	);
}

async function cmdMaxAgents(client: RpcClient, arg: string | undefined, json: boolean): Promise<number> {
	if (arg === undefined) {
		const res = await client.call<{ max: number; slots: SlotsInfo }>("maxagents.get");
		if (json) writeOut(JSON.stringify(res, null, 2) + "\n");
		else printSlots(res.slots, res.max);
		return 0;
	}
	const n = Number.parseInt(arg, 10);
	if (!Number.isFinite(n) || n < 0 || String(n) !== arg.trim()) {
		writeOut(`Invalid value "${arg}". Usage: inception maxagents <non-negative integer>\n`);
		return 1;
	}
	const res = await client.call<{ max: number; slots: SlotsInfo }>("maxagents.set", { max: n });
	if (json) writeOut(JSON.stringify(res, null, 2) + "\n");
	else {
		writeOut(`max agents set to ${res.max}\n`);
		printSlots(res.slots, res.max);
	}
	return 0;
}

async function cmdSessions(client: RpcClient, json: boolean): Promise<number> {
	const res = await client.call<{ sessions: SessionSummary[]; maxAgents: number; slots: SlotsInfo }>("session.list");
	if (json) {
		writeOut(JSON.stringify(res, null, 2) + "\n");
		return 0;
	}
	if (!res.sessions.length) {
		writeOut("No sessions yet. Run `inception` to start one.\n");
		return 0;
	}
	writeOut(
		`Sessions (${res.sessions.length}) — slots ${res.slots.running}/${res.maxAgents} running, ${res.slots.queued} queued:\n`,
	);
	for (const s of res.sessions) {
		const age = Math.max(0, Math.round((Date.now() - s.session.updatedAt) / 1000));
		writeOut(
			`  ${s.session.id}  "${s.session.title}"  agents=${s.agentCount} running=${s.running} queued=${s.queued}  cwd=${s.session.cwd}  updated ${age}s ago\n`,
		);
	}
	return 0;
}

interface SubArgs {
	positionals: string[];
	flags: Record<string, any>;
	headers?: string[];
}

function parseSubArgs(tokens: string[]): SubArgs {
	const positionals: string[] = [];
	const flags: Record<string, any> = {};
	const headers: string[] = [];
	const valueFlags = new Set([
		"url",
		"base-url",
		"key",
		"api-key",
		"key-env",
		"api-key-env",
		"env",
		"model",
		"header",
		"name",
		"provider",
	]);
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t === "--help" || t === "-h") {
			flags.help = true;
			continue;
		}
		if (t === "--json") {
			flags.json = true;
			continue;
		}
		if (t === "--use") {
			flags.use = true;
			continue;
		}
		if (t === "--no-use") {
			flags.use = false;
			continue;
		}
		if (t === "--no-detect") {
			flags.detect = false;
			continue;
		}
		if (t === "--detect") {
			flags.detect = true;
			continue;
		}
		if (t === "--refresh") {
			flags.refresh = true;
			continue;
		}
		if (t.startsWith("--")) {
			const eq = t.indexOf("=");
			let name = eq >= 0 ? t.slice(2, eq) : t.slice(2);
			let val: string | undefined = eq >= 0 ? t.slice(eq + 1) : undefined;
			if (val === undefined) {
				if (valueFlags.has(name)) {
					val = tokens[++i];
					if (val === undefined) throw new Error(`Missing value for --${name}`);
				} else {
					flags[name] = true;
					continue;
				}
			}
			if (name === "header") {
				headers.push(String(val));
				continue;
			}
			// normalize aliases
			if (name === "base-url") name = "url";
			else if (name === "api-key") name = "key";
			else if (name === "api-key-env" || name === "env") name = "key-env";
			flags[name] = val;
			continue;
		}
		positionals.push(t);
	}
	return { positionals, flags, headers: headers.length ? headers : undefined };
}

async function cmdProviders(tokens: string[]): Promise<number> {
	const parsed = parseSubArgs(tokens);
	const { positionals, flags, headers } = parsed;
	if (flags.help) {
		writeOut(
			[
				"USAGE",
				"  inception providers [list]",
				"  inception providers add <name> --url <api-route> [--key KEY | --key-env VAR] [--model MODEL_ID|auto] [--header 'Name: Value']... [--no-detect] [--no-use]",
				"  inception providers use <name> [--model MODEL_ID|auto] [--key KEY | --key-env VAR] [--url <api-route>]",
				"  inception providers detect --url <api-route> [--key KEY | --key-env VAR]",
				"  inception providers remove <name>",
				"",
				"Custom routes are OpenAI-compatible base URLs (e.g. https://host/v1). Models are auto-detected",
				"from <route>/models (probing /v1 when needed). Pass --model <id> to add a model id directly",
				"without detection. Use --key-env VAR to read the API key from an environment variable.",
				"",
			].join("\n"),
		);
		return 0;
	}
	const action = positionals[0] ? positionals.shift()! : "list";
	const client = await ensureDaemon();
	try {
		if (action === "list" || action === "ls") {
			const res = await client.call<any>("providers.list");
			if (flags.json) {
				writeOut(JSON.stringify(res, null, 2) + "\n");
				return 0;
			}
			const active = res.active;
			if (active) {
				writeOut(
					`Active: ${active.provider} · model ${active.model || "(none)"} · ${active.baseUrl} (${active.source}${active.keySource ? `, key: ${active.keySource}` : ""})\n`,
				);
			} else {
				writeOut("Active: (none configured yet)\n");
			}
			const providers: any[] = res.providers ?? [];
			writeOut(`Providers (${providers.length}):\n`);
			for (const p of providers) {
				const mark = p.active ? "*" : " ";
				const status = p.configured ? `configured (${p.keySource})` : `not configured${p.envKeys?.length ? ` (set ${p.envKeys.join(" or ")})` : ""}`;
				const modelPart = p.defaultModel ? ` · model ${p.defaultModel}` : "";
				const cached = p.cachedModels?.length ? ` · ${p.cachedModels.length} models cached` : "";
				writeOut(`  ${mark} ${p.name.padEnd(14)} ${p.kind.padEnd(7)} ${status}${modelPart}${cached} · ${p.baseUrl}\n`);
			}
			return 0;
		}
		if (action === "add") {
			const name = positionals[0] ?? flags.name;
			if (!name) {
				writeOut("Error: provider name is required. Usage: inception providers add <name> --url <api-route> [--model ID]\n");
				return 1;
			}
			const url = flags.url;
			if (!url) {
				writeOut("Error: --url <api-route> is required. Usage: inception providers add <name> --url <api-route> [--key KEY] [--model ID]\n");
				return 1;
			}
			const params: any = { name, url, headers };
			if (flags.key !== undefined) params.key = flags.key;
			if (flags["key-env"] !== undefined) params.keyEnv = flags["key-env"];
			if (flags.model !== undefined) params.model = flags.model;
			if (flags.detect === false) params.detect = false;
			if (flags.use === false) params.use = false;
			const res = await client.call<any>("providers.add", params);
			if (flags.json) {
				writeOut(JSON.stringify(res, null, 2) + "\n");
				return 0;
			}
			writeOut(
				`Provider "${res.provider}" ${res.active ? "added and activated" : "added"} · ${res.baseUrl}\n` +
					`Detected: ${res.detected} model(s)${res.detected ? " (live)" : ""} · selected model: ${res.model || "(none)"}\n`,
			);
			if (res.warning) writeOut(`Warning: ${res.warning}\n`);
			if (res.models?.length) {
				const shown = res.models.slice(0, 15);
				writeOut(`Models: ${shown.join(", ")}${res.models.length > shown.length ? ` … (+${res.models.length - shown.length} more; run 'inception models ${res.provider}')` : ""}\n`);
			}
			return 0;
		}
		if (action === "use") {
			const name = positionals[0] ?? flags.name;
			if (!name) {
				writeOut("Error: provider name is required. Usage: inception providers use <name> [--model ID|auto]\n");
				return 1;
			}
			const params: any = { name, headers };
			if (flags.model !== undefined) params.model = flags.model;
			if (flags.key !== undefined) params.key = flags.key;
			if (flags["key-env"] !== undefined) params.keyEnv = flags["key-env"];
			if (flags.url !== undefined) params.url = flags.url;
			const res = await client.call<any>("providers.use", params);
			if (flags.json) {
				writeOut(JSON.stringify(res, null, 2) + "\n");
				return 0;
			}
			writeOut(
				`Active provider: ${res.provider} · model ${res.model} · ${res.baseUrl} (${res.source}, key: ${res.keySource})\n`,
			);
			if (res.keyConfigured === false) {
				writeOut(`Note: no API key resolved yet for "${res.provider}". Set the provider's env var or pass --key/--key-env.\n`);
			}
			return 0;
		}
		if (action === "remove" || action === "rm") {
			const name = positionals[0] ?? flags.name;
			if (!name) {
				writeOut("Error: provider name is required. Usage: inception providers remove <name>\n");
				return 1;
			}
			const res = await client.call<any>("providers.remove", { name });
			if (flags.json) writeOut(JSON.stringify(res, null, 2) + "\n");
			else
				writeOut(
					`Removed provider override "${res.removed}".${res.presetRemains ? " The built-in preset is still available." : ""}\n`,
				);
			return 0;
		}
		if (action === "detect") {
			const url = flags.url;
			if (!url) {
				writeOut("Error: --url <api-route> is required. Usage: inception providers detect --url <api-route> [--key KEY]\n");
				return 1;
			}
			const params: any = { url, headers };
			if (flags.key !== undefined) params.key = flags.key;
			if (flags["key-env"] !== undefined) params.keyEnv = flags["key-env"];
			const res = await client.call<any>("providers.detect", params);
			if (flags.json) {
				writeOut(JSON.stringify(res, null, 2) + "\n");
				return 0;
			}
			writeOut(`Route: ${res.baseUrl}\n`);
			writeOut(`Detected ${res.models.length} model(s)${res.recommended ? ` · recommended: ${res.recommended}` : ""}\n`);
			for (const m of res.models) writeOut(`  - ${m}\n`);
			return 0;
		}
		writeOut(`Unknown providers action "${action}". Run 'inception providers --help'.\n`);
		return 1;
	} catch (err: any) {
		writeOut(`Error: ${err?.message ?? err}\n`);
		return 1;
	} finally {
		try {
			client.close();
		} catch {
			// ignore
		}
	}
}

async function cmdModels(tokens: string[]): Promise<number> {
	const { positionals, flags, headers } = parseSubArgs(tokens);
	if (flags.help) {
		writeOut("Usage: inception models [provider] [--refresh] [--url <api-route>] [--key KEY] [--json]\n");
		return 0;
	}
	const client = await ensureDaemon();
	try {
		const params: any = { headers };
		if (positionals[0]) params.provider = positionals[0];
		if (flags.refresh) params.refresh = true;
		if (flags.url !== undefined) params.url = flags.url;
		if (flags.key !== undefined) params.key = flags.key;
		if (flags["key-env"] !== undefined) params.keyEnv = flags["key-env"];
		const res = await client.call<any>("models.list", params);
		if (flags.json) {
			writeOut(JSON.stringify(res, null, 2) + "\n");
			return 0;
		}
		writeOut(`Provider: ${res.provider} · ${res.baseUrl} · source: ${res.source}\n`);
		if (res.warning) writeOut(`Warning: ${res.warning}\n`);
		if (res.recommended) writeOut(`Recommended: ${res.recommended}\n`);
		const models: string[] = res.models ?? [];
		writeOut(`Models (${models.length}):\n`);
		models.forEach((m, i) => writeOut(`  ${String(i + 1).padStart(3)}. ${m}${m === res.recommended ? "  *" : ""}\n`));
		return 0;
	} catch (err: any) {
		writeOut(`Error: ${err?.message ?? err}\n`);
		return 1;
	} finally {
		try {
			client.close();
		} catch {
			// ignore
		}
	}
}

async function cmdModel(tokens: string[]): Promise<number> {
	const { positionals, flags } = parseSubArgs(tokens);
	if (flags.help) {
		writeOut("Usage: inception model [model-id|auto] [--json]\n");
		return 0;
	}
	const client = await ensureDaemon();
	try {
		const id = positionals[0];
		if (!id) {
			const res = await client.call<any>("model.get");
			if (flags.json) {
				writeOut(JSON.stringify(res, null, 2) + "\n");
				return 0;
			}
			writeOut(
				`provider: ${res.provider || "(none)"}\nmodel: ${res.model || "(none)"}\nbaseUrl: ${res.baseUrl || "(none)"}\nsource: ${res.source || "unknown"}\nkey: ${res.keySource || "unknown"}\n`,
			);
			return 0;
		}
		const res = await client.call<any>("model.set", { model: id });
		if (flags.json) {
			writeOut(JSON.stringify(res, null, 2) + "\n");
			return 0;
		}
		writeOut(`Active model set to ${res.model}${res.provider ? ` (provider ${res.provider})` : ""}${res.detected ? ` · auto-detected from ${res.detected} models` : ""}\n`);
		return 0;
	} catch (err: any) {
		writeOut(`Error: ${err?.message ?? err}\n`);
		return 1;
	} finally {
		try {
			client.close();
		} catch {
			// ignore
		}
	}
}

function describeEndpoint(): string {
	const ep = readEndpointFile();
	if (!ep) return getPaths().socketFile;
	return ep.transport === "tcp" ? `tcp ${ep.host ?? "127.0.0.1"}:${ep.port}` : `unix ${ep.socketPath ?? getPaths().socketFile}`;
}

async function cmdDaemon(args: CliArgs): Promise<number> {
	const action = args.daemonAction ?? "run";
	const paths = ensureDirs();
	if (action === "run" || action === "foreground") {
		// Run the daemon in the foreground of this process. startDaemon() owns signal
		// handling and resolves `stopped` after a clean shutdown/flush.
		const mod = await import("./daemon");
		const started = await mod.startDaemon();
		writeOut(`INCEPTION daemon running (pid ${process.pid}) on ${describeEndpoint()}\n`);
		await started.stopped;
		return 0;
	}
	if (action === "start") {
		const client = await ensureDaemon();
		client.close();
		writeOut(`INCEPTION daemon is running on ${describeEndpoint()}\n`);
		return 0;
	}
	if (action === "status") {
		const client = await tryConnect();
		if (!client) {
			writeOut("INCEPTION daemon is not running.\n");
			return 1;
		}
		const res = await client.call("ping");
		client.close();
		if (args.json) writeOut(JSON.stringify(res, null, 2) + "\n");
		else writeOut(`INCEPTION daemon is running: ${JSON.stringify(res)}\n`);
		return 0;
	}
	if (action === "stop") {
		const client = await tryConnect();
		if (!client) {
			writeOut("INCEPTION daemon is not running.\n");
			return 0;
		}
		try {
			await client.call("daemon.stop", {}, 3000);
		} catch {
			// The daemon may close the connection before the reply arrives.
		}
		client.close();
		for (let i = 0; i < 60; i++) {
			await Bun.sleep(100);
			const again = await tryConnect(150);
			if (!again) {
				writeOut("INCEPTION daemon stopped.\n");
				return 0;
			}
			again.close();
		}
		writeOut(`Daemon did not stop in time; check ${paths.logFile} or kill the pid in ${paths.pidFile}.\n`);
		return 1;
	}
	writeOut(`Unknown daemon action "${action}". Use run|start|stop|status.\n`);
	return 1;
}

async function stopIdleOutdatedDaemon(newVersion?: string): Promise<void> {
	const ep = readEndpointFile();
	if (!ep) return;
	let client: RpcClient | null = null;
	try {
		client = await RpcClient.connect(toRpcEndpoint(ep), 400);
		const ping: any = await client.call("ping", {}, 700);
		const daemonVer = String(ping?.version ?? "");
		const norm = (v: string) => v.trim().replace(/^v/i, "");
		if (newVersion && daemonVer && norm(daemonVer) !== norm(newVersion)) {
			const slots = ping?.slots ?? {};
			if ((Number(slots.running) || 0) === 0 && (Number(slots.queued) || 0) === 0) {
				try {
					await client.call("daemon.stop", {}, 800);
				} catch {
					// daemon may close the connection before replying
				}
				client.close();
				client = null;
				for (let i = 0; i < 25; i++) {
					await Bun.sleep(80);
					const again = await tryConnect(120);
					if (!again) break;
					again.close();
				}
			} else if (!isProgressQuiet()) {
				// The old daemon is mid-flight (agents running/queued), so it survives
				// the update while the fresh binary re-execs. Say so: the new CLI/TUI
				// attaches to that older daemon, and RPCs added since its build
				// (e.g. wire.clear) fail until it is restarted.
				// Part of the update conversation, so INCEPTION_UPDATE_QUIET silences it.
				try {
					process.stderr.write(
						`inception: daemon v${norm(daemonVer)} is still running (busy) — new features need it restarted; it will exit when idle\n`,
					);
				} catch {
					// ignore
				}
			}
		}
	} catch {
		// no daemon / stale endpoint
	} finally {
		try {
			client?.close();
		} catch {
			// ignore
		}
	}
}

/**
 * Auto-update for standalone binaries: check GitHub on every start, replace the
 * binary (or a per-user cache copy) if a newer release exists, optionally stop
 * an idle outdated daemon, then re-exec the new binary with the same arguments.
 * Returns the child's exit code when a re-exec happened, or null to continue.
 */
async function runSelfUpdate(rawArgs: string[]): Promise<number | null> {
	let res;
	try {
		res = await maybeSelfUpdate();
	} catch {
		return null;
	}
	if (!res.updated || !res.exePath) return null;
	// The download progress bar, the "verifying checksum…" line, the failure
	// reason and the cached-update line are all emitted by src/update.ts on
	// stderr. This "restarting" line is the only update message owned by the
	// CLI, so nothing is printed twice.
	// INCEPTION_UPDATE_QUIET silences the update conversation — the progress
	// output (src/update.ts), this line and the busy-daemon notice in
	// stopIdleOutdatedDaemon. Failures are still reported ("update failed",
	// "could not restart"): quiet never hides a broken update.
	if (!res.alreadyCached && !isProgressQuiet()) {
		try {
			process.stderr.write(`inception: updated to v${res.version ?? "latest"} — restarting\n`);
		} catch {
			// ignore
		}
	}
	await stopIdleOutdatedDaemon(res.version);
	// While the child owns the terminal, the parent must not die on Ctrl+C first.
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
		try {
			process.on(sig, () => {});
		} catch {
			// signal not available on this platform
		}
	}
	try {
		const child = Bun.spawn([res.exePath, ...rawArgs], {
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			env: { ...process.env, INCEPTION_JUST_UPDATED: res.version ?? "1" },
			windowsHide: false,
		});
		const code = await child.exited;
		return typeof code === "number" ? code : 1;
	} catch (err: any) {
		try {
			process.stderr.write(`inception: could not restart after update: ${err?.message ?? err}\n`);
		} catch {
			// ignore
		}
		return null;
	}
}

async function main(): Promise<number> {
	const rawArgs = process.argv.slice(2);
	const first = rawArgs[0];
	// Auto-update standalone binaries on every start (skip the internal --daemon child).
	if (first !== "--daemon" && first !== "__daemon") {
		const code = await runSelfUpdate(rawArgs);
		if (code !== null) return code;
	}
	// Internal: launched by ensureDaemon() (works in both script and compiled-binary modes).
	if (first === "--daemon" || first === "__daemon") {
		const { startDaemon } = await import("./daemon");
		const started = await startDaemon();
		await started.stopped;
		return 0;
	}
	if (first === "providers" || first === "provider") return cmdProviders(rawArgs.slice(1));
	if (first === "models") return cmdModels(rawArgs.slice(1));
	if (first === "model") return cmdModel(rawArgs.slice(1));
	const args = parseArgs(rawArgs);
	if (args.command === "help") {
		writeOut(HELP);
		return 0;
	}
	if (args.command === "version") {
		writeOut(`inception ${VERSION}\n`);
		return 0;
	}
	if (args.command === "daemon") {
		return cmdDaemon(args);
	}

	let client: RpcClient;
	try {
		client = await ensureDaemon();
	} catch (err: any) {
		writeOut(`${err?.message ?? err}\n`);
		return 1;
	}

	try {
		if (args.command === "maxagents") {
			return await cmdMaxAgents(client, args.maxAgentsArg, args.json);
		}
		if (args.command === "sessions") {
			return await cmdSessions(client, args.json);
		}

		if (args.command === "print") {
			if (!args.text || !args.text.trim()) {
				writeOut("Error: print mode needs a message, e.g. inception -p \"What should I build?\"\n");
				return 1;
			}
			let snapshot: SessionSnapshot;
			if (args.resume) {
				snapshot = await client.call<SessionSnapshot>("session.attach", { sessionId: args.resume });
			} else {
				snapshot = await client.call<SessionSnapshot>("session.create", {
					cwd: args.cwd,
					title: args.title,
				});
			}
			const { runPrint } = await import("./print");
			const code = await runPrint(client, {
				sessionId: snapshot.session.id,
				rootAgentId: snapshot.session.rootAgentId,
				text: args.text,
				waitAgents: args.waitAgents,
				timeoutMs: args.timeoutMs,
			});
			client.close();
			return code;
		}

		// Default: interactive TUI.
		let snapshot: SessionSnapshot;
		if (args.resume) {
			try {
				snapshot = await client.call<SessionSnapshot>("session.attach", { sessionId: args.resume });
			} catch (err: any) {
				writeOut(`Error: ${err?.message ?? err}\n`);
				client.close();
				return 1;
			}
		} else {
			snapshot = await client.call<SessionSnapshot>("session.create", {
				cwd: args.cwd,
				title: args.title,
			});
		}
		const { runTui } = await import("./tui");
		await runTui({ sessionId: snapshot.session.id, client, initial: snapshot });
		client.close();
		return 0;
	} catch (err: any) {
		writeOut(`Error: ${err?.message ?? err}\n`);
		try {
			client.close();
		} catch {
			// ignore
		}
		return 1;
	}
}

main()
	.then((code) => {
		process.exit(code);
	})
	.catch((err) => {
		writeOut(`Fatal: ${err?.stack ?? err}\n`);
		process.exit(1);
	});
