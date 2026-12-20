import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";
import type { DaemonHandle } from "../src/daemon";
import type { RpcClient as RpcClientType } from "../src/protocol";
import type { ChatFn, ChatOptions, ChatResult, SessionSnapshot } from "../src/types";

const PROJECT_ROOT = join(import.meta.dir, "..");

// Bun caches os.homedir() at process startup, so overriding HOME at runtime is not
// enough to isolate provider resolution from the real user's ~/.pi/agent/models.json
// and ~/.config/openkodo/config.json. Mock homedir() to the temp home for each test.
let fakeHome: string | null = null;
const realHomedir = realOs.homedir();
mock.module("node:os", () => ({
	...realOs,
	homedir: () => fakeHome ?? realHomedir,
}));

// Import source modules after installing the node:os mock so their homedir()
// bindings resolve to the per-test temp home.
const { getPaths } = await import("../src/config");
const { startDaemon } = await import("../src/daemon");
const { readEndpointFile, toRpcEndpoint } = await import("../src/endpoint");
const { RpcClient } = await import("../src/protocol");
const { InceptionRuntime } = await import("../src/runtime");
const { VERSION } = await import("../src/version");

const ENV_KEYS = [
	"INCEPTION_HOME",
	"INCEPTION_TRANSPORT",
	"INCEPTION_PROVIDER",
	"INCEPTION_BASE_URL",
	"INCEPTION_API_KEY",
	"INCEPTION_MODEL",
	"INCEPTION_MAX_AGENTS",
	"OPENAI_BASE_URL",
	"OPENAI_API_KEY",
	"OPENAI_MODEL",
	// preset env keys
	"OPENROUTER_API_KEY",
	"DEEPSEEK_API_KEY",
	"GROQ_API_KEY",
	"TOGETHER_API_KEY",
	"FIREWORKS_API_KEY",
	"DEEPINFRA_API_KEY",
	"MISTRAL_API_KEY",
	"XAI_API_KEY",
	"PERPLEXITY_API_KEY",
	"CEREBRAS_API_KEY",
	"SAMBANOVA_API_KEY",
	"NEBIUS_API_KEY",
	"HYPERBOLIC_API_KEY",
	"NOVITA_API_KEY",
	"SILICONFLOW_API_KEY",
	"MOONSHOT_API_KEY",
	"ZHIPU_API_KEY",
	"DASHSCOPE_API_KEY",
	"ARK_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"GITHUB_TOKEN",
	"HF_TOKEN",
	"HUGGINGFACE_TOKEN",
	"REQUESTY_API_KEY",
	"OPENCODE_API_KEY",
	"INCEPTION_OPENKODO_API_KEY",
	"OPENKODO_API_KEY",
	"OLLAMA_API_KEY",
	"LMSTUDIO_API_KEY",
	"VLLM_API_KEY",
	// custom provider slugs used by these tests
	"INCEPTION_MOCK_API_KEY",
	"MOCK_API_KEY",
	"INCEPTION_BYID_API_KEY",
	"BYID_API_KEY",
	"INCEPTION_RPC_MOCK_API_KEY",
	"RPC_MOCK_API_KEY",
	"INCEPTION_E2E_MOCK_API_KEY",
	"E2E_MOCK_API_KEY",
	"INCEPTION_CLI_MOCK_API_KEY",
	"CLI_MOCK_API_KEY",
];

const EXPECTED_MODELS = ["mock-chat", "mock-reasoner", "text-embedding-3-small"];

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 3000, label = "condition"): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
		await sleep(10);
	}
}

interface ModelRequest {
	method: string;
	path: string;
	auth: string | null;
}

interface ChatRequest {
	method: string;
	path: string;
	auth: string | null;
	session: string | null;
	userAgent: string | null;
	body: any;
}

interface MockOpenAi {
	server: ReturnType<typeof Bun.serve>;
	base: string;
	modelRequests: ModelRequest[];
	chatRequests: ChatRequest[];
}

function sseResponse(events: any[]): Response {
	const text = events
		.map((ev) => `data: ${typeof ev === "string" ? ev : JSON.stringify(ev)}\n\n`)
		.join("");
	return new Response(text, {
		headers: {
			"content-type": "text/event-stream",
			"cache-control": "no-cache",
		},
	});
}

let tempDirs: string[] = [];
let servers: Array<ReturnType<typeof Bun.serve>> = [];
let daemons: DaemonHandle[] = [];
let clients: RpcClientType[] = [];
let savedEnv: Record<string, string | undefined> = {};
let savedHome: string | undefined;
let tempHome = "";

function startMock(): MockOpenAi {
	const modelRequests: ModelRequest[] = [];
	const chatRequests: ChatRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req: Request): Promise<Response> {
			const url = new URL(req.url);
			const auth = req.headers.get("authorization");
			if (req.method === "GET" && url.pathname === "/v1/models") {
				modelRequests.push({ method: "GET", path: url.pathname, auth });
				return Response.json({
					data: [{ id: "mock-chat" }, { id: "mock-reasoner" }, { id: "text-embedding-3-small" }],
				});
			}
			if (req.method === "GET" && url.pathname === "/models") {
				modelRequests.push({ method: "GET", path: url.pathname, auth });
				return new Response("not found", { status: 404 });
			}
			if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
				let body: any = null;
				try {
					body = JSON.parse(await req.text());
				} catch {
					body = null;
				}
				chatRequests.push({
					method: "POST",
					path: url.pathname,
					auth,
					session: req.headers.get("x-opencode-session"),
					userAgent: req.headers.get("user-agent"),
					body,
				});
				const texts: string[] = Array.isArray(body?.messages)
					? body.messages
							.filter((m: any) => m?.role === "user")
							.map((m: any) => (typeof m.content === "string" ? m.content : ""))
					: [];
				const reply = texts.some((t) => t.includes("ping e2e")) ? "Mock reply e2e" : "Mock reply";
				return sseResponse([
					{ choices: [{ index: 0, delta: { content: reply.slice(0, 6) } }] },
					{ choices: [{ index: 0, delta: { content: reply.slice(6) } }] },
					{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
					"[DONE]",
				]);
			}
			return new Response("not found", { status: 404 });
		},
	});
	servers.push(server);
	return {
		server,
		base: `http://127.0.0.1:${server.port}`,
		modelRequests,
		chatRequests,
	};
}

const fakeChatFn: ChatFn = async (opts: ChatOptions): Promise<ChatResult> => {
	opts.onContent?.("fake reply");
	return { content: "fake reply", reasoning: "", toolCalls: [], finishReason: "stop" };
};

function readConfigJson(): any {
	return JSON.parse(readFileSync(getPaths().configFile, "utf8"));
}

function cleanCliEnv(extra: Record<string, string> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (typeof v !== "string") continue;
		if (ENV_KEYS.includes(k)) continue;
		env[k] = v;
	}
	env.INCEPTION_HOME = tempHome;
	env.INCEPTION_TRANSPORT = "tcp";
	env.INCEPTION_BASE_URL = "";
	return { ...env, ...extra };
}

interface CliResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

async function runCli(args: string[], timeoutMs = 20000): Promise<CliResult> {
	const proc = Bun.spawn([process.execPath, "src/cli.ts", ...args], {
		cwd: PROJECT_ROOT,
		env: cleanCliEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill();
		} catch {
			// ignore
		}
	}, timeoutMs);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (timedOut) throw new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(" ")}`);
		return { stdout, stderr, exitCode };
	} finally {
		clearTimeout(timer);
	}
}

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) {
		savedEnv[k] = process.env[k];
		delete process.env[k];
	}
	savedHome = process.env.HOME;
	tempHome = mkdtempSync(join(realOs.tmpdir(), "inception-providers-runtime-"));
	tempDirs.push(tempHome);
	process.env.INCEPTION_HOME = tempHome;
	fakeHome = tempHome;
	// Isolate from the real user's ~/.pi/agent/models.json and ~/.config/openkodo
	// credentials so tests never pick up real keys or make real network calls.
	process.env.HOME = tempHome;
});

afterEach(async () => {
	for (const c of clients.splice(0)) {
		try {
			c.close();
		} catch {
			// ignore
		}
	}
	for (const d of daemons.splice(0)) {
		try {
			await d.stop();
		} catch {
			// ignore
		}
	}
	for (const s of servers.splice(0)) {
		try {
			await s.stop(true);
		} catch {
			// ignore
		}
	}
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		} catch {
			// ignore
		}
	}
	for (const k of ENV_KEYS) {
		const v = savedEnv[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	if (savedHome === undefined) delete process.env.HOME;
	else process.env.HOME = savedHome;
	fakeHome = null;
});

// ---------------------------------------------------------------------------
// Runtime-level provider management
// ---------------------------------------------------------------------------

describe("runtime provider management", () => {
	test("detectProviderModels probes bare URL, canonicalizes to /v1, sorts models, recommends chat, sends key", async () => {
		const mock = startMock();
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });

		const res = await runtime.detectProviderModels({ url: mock.base, key: "detect-secret" });

		expect(res.baseUrl).toBe(`${mock.base}/v1`);
		expect(res.models).toEqual(EXPECTED_MODELS);
		expect(res.recommended).toBe("mock-chat");
		// Bare /models 404s first, then /v1/models succeeds.
		expect(res.tried[0]).toEqual({ url: `${mock.base}/models`, ok: false, status: 404 });
		expect(res.tried[1]).toMatchObject({ url: `${mock.base}/v1/models`, ok: true, status: 200 });

		expect(mock.modelRequests.some((r) => r.path === "/models")).toBe(true);
		expect(mock.modelRequests.some((r) => r.path === "/v1/models")).toBe(true);
		for (const r of mock.modelRequests) expect(r.auth).toBe("Bearer detect-secret");
	});

	test("addProvider activates provider, persists config.json, and list/get model info agree", async () => {
		const mock = startMock();
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });

		const res = await runtime.addProvider({ name: "mock", url: mock.base, key: "test" });
		expect(res.provider).toBe("mock");
		expect(res.active).toBe(true);
		expect(res.baseUrl).toBe(`${mock.base}/v1`);
		expect(res.detected).toBe(3);
		expect(res.model).toBe("mock-chat");
		expect(res.models).toEqual(EXPECTED_MODELS);
		expect(res.warning).toBeUndefined();

		// Key was sent during detection against the live mock server.
		expect(mock.modelRequests.length).toBeGreaterThan(0);
		expect(mock.modelRequests.some((r) => r.path === "/v1/models" && r.auth === "Bearer test")).toBe(true);
		expect(mock.chatRequests.length).toBe(0);

		// Persisted config.json
		const raw = readConfigJson();
		expect(raw.provider).toBe("mock");
		expect(raw.model).toBe("mock-chat");
		expect(raw.providers?.mock?.baseUrl).toBe(`${mock.base}/v1`);
		expect(raw.providers?.mock?.apiKey).toBe("test");
		expect(raw.providers?.mock?.models).toEqual(EXPECTED_MODELS);

		const info = runtime.listProvidersInfo();
		expect(info.active?.provider).toBe("mock");
		expect(info.active?.model).toBe("mock-chat");
		expect(info.active?.baseUrl).toBe(`${mock.base}/v1`);
		const mockInfo = info.providers.find((p) => p.name === "mock");
		expect(mockInfo).toBeDefined();
		expect(mockInfo!.kind).toBe("custom");
		expect(mockInfo!.active).toBe(true);
		expect(mockInfo!.configured).toBe(true);
		expect(mockInfo!.baseUrl).toBe(`${mock.base}/v1`);
		expect(mockInfo!.models).toEqual(EXPECTED_MODELS);
		expect(info.active?.provider).toBe("mock");

		const modelInfo = runtime.getModelInfo();
		expect(modelInfo.provider).toBe("mock");
		expect(modelInfo.model).toBe("mock-chat");
		expect(modelInfo.baseUrl).toBe(`${mock.base}/v1`);
		expect(modelInfo.configured).toBe(true);
		expect(modelInfo.source).toBe("config");
		expect(modelInfo.keySource).toBe("config");
	});

	test("by-id custom provider, use/setModel/auto/listModels fallback/remove/unknown errors", async () => {
		const mock = startMock();
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });

		const added = await runtime.addProvider({ name: "mock", url: mock.base, key: "test" });
		expect(added.active).toBe(true);
		expect(readConfigJson().provider).toBe("mock");

		// Add a second provider by explicit model id without detection and without switching.
		const byid = await runtime.addProvider({
			name: "byid",
			url: `${mock.base}/v1`,
			model: "custom-model-123",
			detect: false,
			use: false,
		});
		expect(byid.active).toBe(false);
		expect(byid.provider).toBe("byid");
		expect(byid.models).toContain("custom-model-123");
		const afterById = readConfigJson();
		expect(afterById.provider).toBe("mock");
		expect(afterById.model).toBe("mock-chat");
		expect(afterById.providers.byid.baseUrl).toBe(`${mock.base}/v1`);
		expect(afterById.providers.byid.model).toBe("custom-model-123");
		expect(afterById.providers.byid.models).toContain("custom-model-123");

		// Activate it explicitly.
		const used = await runtime.useProvider({ name: "byid", model: "custom-model-123" });
		expect(used.provider).toBe("byid");
		expect(used.model).toBe("custom-model-123");
		expect(used.baseUrl).toBe(`${mock.base}/v1`);
		expect(readConfigJson().provider).toBe("byid");

		const setCustom = await runtime.setModel("custom-model-123");
		expect(setCustom.provider).toBe("byid");
		expect(setCustom.model).toBe("custom-model-123");
		expect(setCustom.baseUrl).toBe(`${mock.base}/v1`);
		expect(readConfigJson().model).toBe("custom-model-123");

		// auto detects models for the active provider and picks the recommended one.
		const auto = await runtime.setModel("auto");
		expect(auto.provider).toBe("byid");
		expect(auto.model).toBe("mock-chat");
		expect(auto.detected).toBe(3);
		expect(readConfigJson().model).toBe("mock-chat");

		// Live listing for the first provider (Bearer key from config).
		mock.modelRequests.length = 0;
		const live = await runtime.listModels({ provider: "mock" });
		expect(live.provider).toBe("mock");
		expect(live.source).toBe("live");
		expect(live.models).toEqual(EXPECTED_MODELS);
		expect(live.recommended).toBe("mock-chat");
		expect(live.baseUrl).toBe(`${mock.base}/v1`);
		expect(live.warning).toBeUndefined();
		expect(mock.modelRequests.some((r) => r.path === "/v1/models" && r.auth === "Bearer test")).toBe(true);

		// Server dies: listModels must degrade gracefully (cache/static result with warning, or throw).
		await mock.server.stop(true);
		servers = servers.filter((s) => s !== mock.server);
		let fallback: any = null;
		let fallbackErr: any = null;
		try {
			fallback = await runtime.listModels({ provider: "mock" });
		} catch (err) {
			fallbackErr = err;
		}
		if (fallbackErr) {
			expect(String(fallbackErr?.message ?? fallbackErr)).toMatch(/Could not (fetch|detect) models/);
		} else {
			expect(fallback).toBeTruthy();
			expect(fallback.provider).toBe("mock");
			expect(Array.isArray(fallback.models)).toBe(true);
			expect(fallback.models.length).toBeGreaterThan(0);
			expect(fallback.models).toContain("mock-chat");
			expect(["cache", "static"]).toContain(fallback.source);
			expect(typeof fallback.warning).toBe("string");
			expect(fallback.warning.length).toBeGreaterThan(0);
		}

		// Removing the active custom provider clears the explicit active selection.
		const removed = await runtime.removeProvider("byid");
		expect(removed.ok).toBe(true);
		expect(removed.removed).toBe("byid");
		expect(removed.presetRemains).toBe(false);
		const cfgAfterRemove = readConfigJson();
		expect(cfgAfterRemove.providers?.byid).toBeUndefined();
		expect(cfgAfterRemove.provider).toBeUndefined();
		expect(runtime.getModelInfo().provider).not.toBe("byid");

		// Once no custom providers remain, nothing is active.
		const removedMock = await runtime.removeProvider("mock");
		expect(removedMock.ok).toBe(true);
		const infoNone = runtime.listProvidersInfo();
		expect(infoNone.active).toBeNull();
		expect(infoNone.providers.find((p) => p.name === "mock")).toBeUndefined();
		expect(runtime.getModelInfo().configured).toBe(false);

		// Unknown provider errors are helpful.
		await expect(runtime.useProvider({ name: "ghost-provider" })).rejects.toThrow(
			/Unknown provider "ghost-provider"/,
		);
		await expect(runtime.useProvider({ name: "ghost-provider" })).rejects.toThrow(/providers add/);
		await expect(runtime.removeProvider("ghost-provider")).rejects.toThrow(
			/Unknown provider "ghost-provider"/,
		);
	});
});

// ---------------------------------------------------------------------------
// OpenCode Go request headers
// ---------------------------------------------------------------------------

describe("OpenCode Go chat requests", () => {
	test("providers.use activates the builtin with its default model and OPENCODE_API_KEY", async () => {
		process.env.OPENCODE_API_KEY = "oc_sk_use";
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });
		const used = await runtime.useProvider({ name: "opencode-go" });
		expect(used.provider).toBe("opencode-go");
		expect(used.model).toBe("deepseek-v4.1-flash");
		expect(used.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
		expect(used.keyConfigured).toBe(true);
		expect(used.keySource).toBe("env:OPENCODE_API_KEY");
		const cfg = readConfigJson();
		expect(cfg.provider).toBe("opencode-go");
		expect(cfg.model).toBe("deepseek-v4.1-flash");
		const info = runtime.getModelInfo();
		expect(info.provider).toBe("opencode-go");
		expect(info.model).toBe("deepseek-v4.1-flash");
		expect(info.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
	});

	test("send a stable x-opencode-session, User-Agent, auth and default model via real streamChat", async () => {
		const mock = startMock();
		const workDir = join(tempHome, "work-ocgo");
		mkdirSync(workDir, { recursive: true });
		process.env.OPENCODE_API_KEY = "oc_sk_go_test";
		process.env.INCEPTION_PROVIDER = "opencode-go";
		// Keep the resolved provider name (so the preset's session header applies)
		// but point its OpenAI-compatible route at the local mock.
		process.env.INCEPTION_BASE_URL = `${mock.base}/v1`;

		const runtime = new InceptionRuntime({ home: tempHome, persist: false });
		try {
			const snap = await runtime.createSession({ cwd: workDir, title: "OpenCode Go headers" });
			const sid = snap.session.id;
			const rootId = snap.session.rootAgentId;
			const root = () => runtime.attachSnapshot(sid)?.agents.find((a) => a.id === rootId);

			const p1 = await runtime.prompt(sid, "first opencode go turn");
			expect(p1).toEqual({ ok: true });
			await waitFor(
				() => {
					const r = root();
					return Boolean(r && r.status === "idle" && r.turns === 1);
				},
				8000,
				"opencode-go first turn idle",
			);
			const first = mock.chatRequests[mock.chatRequests.length - 1];
			expect(first).toBeDefined();
			expect(first.auth).toBe("Bearer oc_sk_go_test");
			expect(first.path).toBe("/v1/chat/completions");
			expect(first.session).toBe(sid);
			expect(first.userAgent).toBe(`inception/${VERSION}`);
			expect(first.body?.model).toBe("deepseek-v4.1-flash");

			const p2 = await runtime.prompt(sid, "second opencode go turn");
			expect(p2).toEqual({ ok: true });
			await waitFor(
				() => {
					const r = root();
					return Boolean(r && r.status === "idle" && r.turns === 2);
				},
				8000,
				"opencode-go second turn idle",
			);
			const second = mock.chatRequests[mock.chatRequests.length - 1];
			expect(second).toBeDefined();
			expect(second.session).toBe(sid);
			expect(second.userAgent).toBe(`inception/${VERSION}`);
		} finally {
			await runtime.shutdown();
		}
	});
});

// ---------------------------------------------------------------------------
// Daemon RPC over TCP
// ---------------------------------------------------------------------------

describe("daemon RPC provider management over TCP", () => {
	test("providers.* / models.list / model.get / model.set round-trip and daemon.stop cleans up", async () => {
		const mock = startMock();
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });
		const handle = await startDaemon({ runtime, tcp: { port: 0 } });
		daemons.push(handle);
		const paths = getPaths();

		expect(existsSync(paths.endpointFile)).toBe(true);
		expect(existsSync(paths.pidFile)).toBe(true);

		const ep = readEndpointFile();
		expect(ep).not.toBeNull();
		expect(ep!.transport).toBe("tcp");
		expect(ep!.port).toBeGreaterThan(0);
		expect(typeof ep!.token).toBe("string");
		expect(ep!.token!.length).toBeGreaterThan(0);

		const addr: any = handle.server.address();
		expect(addr.transport).toBe("tcp");
		expect(addr.port).toBe(ep!.port);

		const client = await RpcClient.connect(toRpcEndpoint(ep!), 2000);
		clients.push(client);

		const list0 = await client.call<any>("providers.list", undefined, 2000);
		expect(list0.active).toBeNull();
		expect(Array.isArray(list0.providers)).toBe(true);
		expect(list0.providers.length).toBeGreaterThan(20);
		expect(list0.providers.some((p: any) => p.name === "rpc-mock")).toBe(false);

		const detect = await client.call<any>(
			"providers.detect",
			{ url: mock.base, key: "test" },
			2000,
		);
		expect(detect.baseUrl).toBe(`${mock.base}/v1`);
		expect(detect.models).toEqual(EXPECTED_MODELS);
		expect(detect.recommended).toBe("mock-chat");

		const add = await client.call<any>(
			"providers.add",
			{ name: "rpc-mock", url: mock.base, key: "test" },
			2000,
		);
		expect(add.provider).toBe("rpc-mock");
		expect(add.active).toBe(true);
		expect(add.baseUrl).toBe(`${mock.base}/v1`);
		expect(add.model).toBe("mock-chat");
		expect(add.detected).toBe(3);
		expect(add.models).toEqual(EXPECTED_MODELS);

		const models = await client.call<any>("models.list", { provider: "rpc-mock" }, 2000);
		expect(models.provider).toBe("rpc-mock");
		expect(models.source).toBe("live");
		expect(models.models).toEqual(EXPECTED_MODELS);
		expect(models.recommended).toBe("mock-chat");
		expect(models.baseUrl).toBe(`${mock.base}/v1`);

		const modelGet = await client.call<any>("model.get", undefined, 2000);
		expect(modelGet.provider).toBe("rpc-mock");
		expect(modelGet.model).toBe("mock-chat");
		expect(modelGet.baseUrl).toBe(`${mock.base}/v1`);
		expect(modelGet.configured).toBe(true);
		expect(modelGet.source).toBe("config");
		expect(modelGet.keySource).toBe("config");

		const modelSet = await client.call<any>("model.set", { model: "mock-reasoner" }, 2000);
		expect(modelSet.provider).toBe("rpc-mock");
		expect(modelSet.model).toBe("mock-reasoner");
		expect(modelSet.baseUrl).toBe(`${mock.base}/v1`);
		expect(readConfigJson().model).toBe("mock-reasoner");

		// OpenCode-style picker selection: model.set accepts an optional provider and
		// persists the provider+model pair atomically.
		const modelSetPair = await client.call<any>(
			"model.set",
			{ model: "mock-chat", provider: "rpc-mock" },
			2000,
		);
		expect(modelSetPair.provider).toBe("rpc-mock");
		expect(modelSetPair.model).toBe("mock-chat");
		expect(readConfigJson().provider).toBe("rpc-mock");
		expect(readConfigJson().model).toBe("mock-chat");

		const use = await client.call<any>(
			"providers.use",
			{ name: "rpc-mock", model: "mock-chat" },
			2000,
		);
		expect(use.provider).toBe("rpc-mock");
		expect(use.model).toBe("mock-chat");
		expect(use.baseUrl).toBe(`${mock.base}/v1`);
		expect(use.keyConfigured).toBe(true);

		const listAfterAdd = await client.call<any>("providers.list", undefined, 2000);
		expect(listAfterAdd.active?.provider).toBe("rpc-mock");
		const rpcInfo = listAfterAdd.providers.find((p: any) => p.name === "rpc-mock");
		expect(rpcInfo).toBeDefined();
		expect(rpcInfo.kind).toBe("custom");
		expect(rpcInfo.active).toBe(true);
		expect(rpcInfo.models).toEqual(EXPECTED_MODELS);

		const remove = await client.call<any>("providers.remove", { name: "rpc-mock" }, 2000);
		expect(remove).toEqual({
			ok: true,
			removed: "rpc-mock",
			wasOverride: true,
			presetRemains: false,
		});
		const modelAfter = await client.call<any>("model.get", undefined, 2000);
		expect(modelAfter.configured).toBe(false);

		client.close();
		await handle.stop();
		daemons = daemons.filter((d) => d !== handle);
		expect(existsSync(paths.endpointFile)).toBe(false);
		expect(existsSync(paths.pidFile)).toBe(false);
	});

	test("real session.prompt after providers.add reaches the mock server via real streamChat", async () => {
		const mock = startMock();
		const workDir = join(tempHome, "work");
		mkdirSync(workDir, { recursive: true });

		// Default chatFn => real streamChat against the local mock OpenAI server.
		const runtime = new InceptionRuntime({ home: tempHome, persist: false });
		const handle = await startDaemon({ runtime, tcp: { port: 0 } });
		daemons.push(handle);
		const paths = getPaths();

		const ep = readEndpointFile();
		expect(ep).not.toBeNull();
		const client = await RpcClient.connect(toRpcEndpoint(ep!), 2000);
		clients.push(client);

		const add = await client.call<any>(
			"providers.add",
			{ name: "e2e-mock", url: mock.base, key: "test" },
			3000,
		);
		expect(add.provider).toBe("e2e-mock");
		expect(add.active).toBe(true);
		expect(add.model).toBe("mock-chat");
		expect(add.baseUrl).toBe(`${mock.base}/v1`);

		const snap = await client.call<SessionSnapshot>(
			"session.create",
			{ cwd: workDir, title: "Provider switch e2e" },
			2000,
		);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		const events: any[] = [];
		const unsub = client.onEvent((ev) => {
			events.push({ event: ev.event, sessionId: ev.sessionId, data: ev.data });
		});

		mock.chatRequests.length = 0;
		const promptRes = await client.call<any>(
			"session.prompt",
			{ sessionId: sid, text: "ping e2e" },
			2000,
		);
		expect(promptRes).toEqual({ ok: true });

		const assistantLogs = () =>
			events.filter(
				(e) =>
					e.event === "agent.log" &&
					e.sessionId === sid &&
					e.data?.agentId === rootId &&
					e.data?.entry?.type === "assistant",
			);
		const idleUpdates = () =>
			events.filter(
				(e) =>
					e.event === "agent.update" &&
					e.sessionId === sid &&
					e.data?.agent?.id === rootId &&
					e.data?.agent?.status === "idle",
			);

		await waitFor(
			() => assistantLogs().length > 0 && idleUpdates().length > 0,
			8000,
			"real SSE assistant response and TO idle",
		);

		// The mock server actually received the chat completion with the configured key/model.
		expect(mock.chatRequests.length).toBeGreaterThan(0);
		const chat = mock.chatRequests[mock.chatRequests.length - 1];
		expect(chat.method).toBe("POST");
		expect(chat.path).toBe("/v1/chat/completions");
		expect(chat.auth).toBe("Bearer test");
		expect(chat.body?.model).toBe("mock-chat");
		expect(chat.body?.stream).toBe(true);
		expect(
			Array.isArray(chat.body?.messages) &&
				chat.body.messages.some(
					(m: any) =>
						m?.role === "user" &&
						typeof m.content === "string" &&
						m.content.includes("ping e2e"),
				),
		).toBe(true);

		const deltas = events
			.filter(
				(e) =>
					e.event === "agent.delta" &&
					e.sessionId === sid &&
					e.data?.agentId === rootId &&
					e.data?.kind === "content",
			)
			.map((e) => e.data.text)
			.join("");
		expect(deltas).toBe("Mock reply e2e");
		expect((assistantLogs()[0] as any).data.entry.text).toBe("Mock reply e2e");

		const attached = await client.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		const root = attached.agents.find((a) => a.id === rootId)!;
		expect(root.status).toBe("idle");
		expect(root.result).toBe("Mock reply e2e");
		expect(root.turns).toBe(1);

		unsub();
		client.close();
		await handle.stop();
		daemons = daemons.filter((d) => d !== handle);
		expect(existsSync(paths.endpointFile)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// CLI provider commands (spawned processes, TCP daemon transport)
// ---------------------------------------------------------------------------

describe("CLI providers/models/model commands", () => {
	test("providers add/list via model/models/remove works end-to-end and stops its daemon", async () => {
		const mock = startMock();

		try {
			const add = await runCli([
				"providers",
				"add",
				"cli-mock",
				"--url",
				mock.base,
				"--key",
				"test",
				"--json",
			]);
			expect(add.exitCode).toBe(0);
			let addJson: any;
			try {
				addJson = JSON.parse(add.stdout);
			} catch {
				throw new Error(`providers add --json did not emit JSON: ${add.stdout}\nstderr: ${add.stderr}`);
			}
			expect(addJson.provider).toBe("cli-mock");
			expect(addJson.active).toBe(true);
			expect(addJson.baseUrl).toBe(`${mock.base}/v1`);
			expect(addJson.detected).toBe(3);
			expect(addJson.model).toBe("mock-chat");
			expect(addJson.models).toEqual(EXPECTED_MODELS);

			// Config persisted to the temp INCEPTION_HOME.
			const cfg = readConfigJson();
			expect(cfg.provider).toBe("cli-mock");
			expect(cfg.model).toBe("mock-chat");
			expect(cfg.providers?.["cli-mock"]?.baseUrl).toBe(`${mock.base}/v1`);
			expect(cfg.providers?.["cli-mock"]?.apiKey).toBe("test");
			expect(cfg.providers?.["cli-mock"]?.models).toEqual(EXPECTED_MODELS);

			// Detection used the provided key.
			expect(mock.modelRequests.some((r) => r.path === "/v1/models" && r.auth === "Bearer test")).toBe(true);
			// No chat completion should be issued by provider management commands.
			expect(mock.chatRequests.length).toBe(0);

			const model = await runCli(["model"]);
			expect(model.exitCode).toBe(0);
			expect(model.stdout).toContain("cli-mock");
			expect(model.stdout).toContain("mock-chat");

			const models = await runCli(["models"]);
			expect(models.exitCode).toBe(0);
			expect(models.stdout).toContain("cli-mock");
			expect(models.stdout).toContain("mock-chat");
			expect(models.stdout).toContain("mock-reasoner");
			expect(models.stdout).toContain("text-embedding-3-small");
			expect(models.stdout).toContain("Recommended: mock-chat");

			const remove = await runCli(["providers", "remove", "cli-mock", "--json"]);
			expect(remove.exitCode).toBe(0);
			let removeJson: any;
			try {
				removeJson = JSON.parse(remove.stdout);
			} catch {
				throw new Error(`providers remove --json did not emit JSON: ${remove.stdout}\nstderr: ${remove.stderr}`);
			}
			expect(removeJson.ok).toBe(true);
			expect(removeJson.removed).toBe("cli-mock");
			expect(removeJson.presetRemains).toBe(false);
			const cfgAfter = readConfigJson();
			expect(cfgAfter.providers?.["cli-mock"]).toBeUndefined();
		} finally {
			// Always stop any daemon that the CLI may have auto-started.
			await runCli(["daemon", "stop"]);
		}

		const paths = getPaths();
		await waitFor(
			() => !existsSync(paths.endpointFile) && !existsSync(paths.pidFile),
			3000,
			"CLI-started daemon endpoint/pid cleanup",
		);
	});
});

// ---------------------------------------------------------------------------
// Regression: bare models.list (the TUI /model path) must follow the RESOLVED
// route. Legacy (INCEPTION_BASE_URL / config baseUrl), pi and openkodo routes
// are not registered provider names, so re-resolving them by name threw
// 'Provider "legacy" has no base URL ...' and the TUI rendered
// 'models unavailable: ...' instead of a model list.
// ---------------------------------------------------------------------------

/** Write a minimal ~/.pi/agent/models.json under the temp home. */
function writePiProvider(name: string, baseUrl: string, apiKey: string, models: string[]): void {
	const dir = join(tempHome, ".pi", "agent");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({ providers: { [name]: { baseUrl, apiKey, models } } }, null, 2),
		"utf8",
	);
}

/** Write a minimal ~/.config/openkodo/config.json under the temp home. */
function writeOpenkodoConfig(baseUrl: string, apiKey: string): void {
	const dir = join(tempHome, ".config", "openkodo");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify({ base_url: baseUrl, api_key: apiKey }), "utf8");
}

function assertNoBaseUrlBlame(res: any): void {
	const warning = typeof res?.warning === "string" ? res.warning : "";
	expect(warning).not.toContain("has no base URL");
	expect(warning).not.toContain("Unknown provider");
}

describe("bare models.list uses the resolved route (legacy/pi/openkodo)", () => {
	test("legacy env route: models.list({}) lists live models, no 'has no base URL'", async () => {
		const mock = startMock();
		// Legacy route: INCEPTION_BASE_URL + INCEPTION_API_KEY, NO INCEPTION_PROVIDER and
		// no provider in config.json (beforeEach already isolated ~/.pi and ~/.config).
		process.env.INCEPTION_BASE_URL = mock.base;
		process.env.INCEPTION_API_KEY = "legacy-secret";
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });

		// This is what the TUI's bare /model command issues: models.list with no provider.
		const res = await runtime.listModels({});
		expect(res.provider).toBe("legacy");
		expect(res.source).toBe("live");
		expect(res.models).toEqual(EXPECTED_MODELS);
		expect(res.recommended).toBe("mock-chat");
		expect(res.baseUrl).toBe(`${mock.base}/v1`);
		expect(res.warning).toBeUndefined();
		assertNoBaseUrlBlame(res);

		// The live fetch actually hit the mock with the route's own key.
		expect(mock.modelRequests.some((r) => r.path === "/v1/models" && r.auth === "Bearer legacy-secret")).toBe(
			true,
		);
	});

	test("legacy route over RPC: bare models.list (no params) returns the mock models", async () => {
		const mock = startMock();
		process.env.INCEPTION_BASE_URL = `${mock.base}/v1`;
		process.env.INCEPTION_API_KEY = "legacy-rpc";
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });
		const handle = await startDaemon({ runtime, tcp: { port: 0 } });
		daemons.push(handle);
		const ep = readEndpointFile();
		expect(ep).not.toBeNull();
		const client = await RpcClient.connect(toRpcEndpoint(ep!), 2000);
		clients.push(client);

		const res = await client.call<any>("models.list", undefined, 3000);
		expect(res.provider).toBe("legacy");
		expect(res.source).toBe("live");
		expect(res.models).toEqual(EXPECTED_MODELS);
		expect(res.recommended).toBe("mock-chat");
		assertNoBaseUrlBlame(res);

		client.close();
		await handle.stop();
		daemons = daemons.filter((d) => d !== handle);
	});

	test("legacy route degrades to cache, then to the resolution's static models, never blaming the name", async () => {
		const mock = startMock();
		process.env.INCEPTION_BASE_URL = `${mock.base}/v1`;
		process.env.INCEPTION_API_KEY = "legacy-key";
		process.env.INCEPTION_MODEL = "mock-chat";
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });

		// 1. live: populates the "route:<baseUrl>" cache entry.
		const live = await runtime.listModels({});
		expect(live.source).toBe("live");
		expect(live.models).toEqual(EXPECTED_MODELS);

		// 2. server down: cached models come back with a warning, no name re-resolution.
		await mock.server.stop(true);
		servers = servers.filter((s) => s !== mock.server);
		const cached = await runtime.listModels({});
		expect(cached.provider).toBe("legacy");
		expect(cached.source).toBe("cache");
		expect(cached.models).toEqual(EXPECTED_MODELS);
		expect(cached.recommended).toBe("mock-chat");
		expect(typeof cached.warning).toBe("string");
		expect(cached.warning.length).toBeGreaterThan(0);
		expect(typeof cached.fetchedAt).toBe("number");
		assertNoBaseUrlBlame(cached);

		// 3. cache gone: the resolution's own model list is the static fallback.
		try {
			rmSync(getPaths().modelsCacheFile, { force: true });
		} catch {
			// ignore
		}
		const stat = await runtime.listModels({});
		expect(stat.provider).toBe("legacy");
		expect(stat.source).toBe("static");
		expect(stat.models).toEqual(["mock-chat"]);
		expect(typeof stat.warning).toBe("string");
		assertNoBaseUrlBlame(stat);
	});

	test("pi route (~/.pi/agent/models.json) and openkodo route both list live models", async () => {
		const mock = startMock();

		// pi route: resolution.source is "pi:<name>", name is the pi provider key.
		writePiProvider("pi-mock", `${mock.base}/v1`, "pi-key", ["pi-model"]);
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });
		const piRes = await runtime.listModels({});
		expect(piRes.provider).toBe("pi-mock");
		expect(piRes.source).toBe("live");
		expect(piRes.models).toEqual(EXPECTED_MODELS);
		expect(piRes.baseUrl).toBe(`${mock.base}/v1`);
		assertNoBaseUrlBlame(piRes);
		expect(mock.modelRequests.some((r) => r.auth === "Bearer pi-key")).toBe(true);

		// openkodo route: only reachable once the pi route is gone.
		try {
			rmSync(join(tempHome, ".pi"), { recursive: true, force: true });
		} catch {
			// ignore
		}
		writeOpenkodoConfig(mock.base, "kodo-key");
		mock.modelRequests.length = 0;
		const kodoRes = await runtime.listModels({});
		expect(kodoRes.provider).toBe("openkodo");
		expect(kodoRes.source).toBe("live");
		expect(kodoRes.models).toEqual(EXPECTED_MODELS);
		expect(kodoRes.recommended).toBe("mock-chat");
		expect(kodoRes.baseUrl).toBe(`${mock.base}/v1`);
		assertNoBaseUrlBlame(kodoRes);
		expect(mock.modelRequests.some((r) => r.auth === "Bearer kodo-key")).toBe(true);
	});

	test("named providers are unchanged: bare listModels follows them, explicit provider still wins", async () => {
		const mock = startMock();
		const runtime = new InceptionRuntime({ chatFn: fakeChatFn, home: tempHome, persist: false });
		const added = await runtime.addProvider({ name: "named-mock", url: mock.base, key: "named-test" });
		expect(added.provider).toBe("named-mock");

		// No provider param: resolved kind is "custom" -> existing named-provider path.
		const auto = await runtime.listModels({});
		expect(auto.provider).toBe("named-mock");
		expect(auto.source).toBe("live");
		expect(auto.models).toEqual(EXPECTED_MODELS);
		expect(auto.recommended).toBe("mock-chat");
		expect(auto.baseUrl).toBe(`${mock.base}/v1`);
		expect(auto.warning).toBeUndefined();

		// Explicit provider param: unchanged behaviour (key from config, cache under the name).
		mock.modelRequests.length = 0;
		const explicit = await runtime.listModels({ provider: "named-mock" });
		expect(explicit.provider).toBe("named-mock");
		expect(explicit.source).toBe("live");
		expect(explicit.models).toEqual(EXPECTED_MODELS);
		expect(mock.modelRequests.some((r) => r.path === "/v1/models" && r.auth === "Bearer named-test")).toBe(true);

		// The named path still persists detected models into config.json.
		const cfg = readConfigJson();
		expect(cfg.providers?.["named-mock"]?.models).toEqual(EXPECTED_MODELS);
		expect(cfg.providers?.["named-mock"]?.baseUrl).toBe(`${mock.base}/v1`);
	});
});
