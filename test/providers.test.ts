import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPaths, loadConfig } from "../src/config";
import {
	PROVIDER_PRESETS,
	candidateBaseUrls,
	detectModels,
	getCachedModels,
	getPreset,
	isLikelyChatModel,
	listProviders,
	normalizeBaseUrl,
	pickAutoModel,
	readModelCache,
	resolveNamedProvider,
	resolveProvider,
	resolveProviderAsync,
	resolveProviderDetailed,
	setCachedModels,
} from "../src/providers";
import type { InceptionConfig } from "../src/types";

const PROJECT_ROOT = join(import.meta.dir, "..");

const ENV_KEYS = [
	"INCEPTION_HOME",
	"INCEPTION_PROVIDER",
	"INCEPTION_BASE_URL",
	"INCEPTION_API_KEY",
	"INCEPTION_MODEL",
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
	// test-specific custom provider env keys
	"MYPROV_API_KEY",
	"INCEPTION_MYPROV_API_KEY",
	"CUSTOM_KEY",
	"TEST_DETECT_KEY",
];

let savedEnv: Record<string, string | undefined> = {};
let testHome = "";
let tempDirs: string[] = [];

function makeConfig(patch: Partial<InceptionConfig> = {}): InceptionConfig {
	return { maxAgents: 20, ...patch };
}

beforeEach(() => {
	savedEnv = {};
	for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
	for (const k of ENV_KEYS) delete process.env[k];
	testHome = mkdtempSync(join(tmpdir(), "inception-providers-test-"));
	tempDirs.push(testHome);
	process.env.INCEPTION_HOME = testHome;
});

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// ignore
		}
	}
	for (const k of ENV_KEYS) {
		const v = savedEnv[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
});

function mockServer(handler: (req: Request, url: URL) => Response | Promise<Response>) {
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			return handler(req, new URL(req.url));
		},
	});
	const base = `http://127.0.0.1:${server.port}`;
	return { server, base, port: server.port as number, stop: () => server.stop(true) };
}

async function expectRejects(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (err) {
		return err as Error;
	}
	throw new Error("Expected promise to reject");
}

describe("normalizeBaseUrl", () => {
	test("bare host gets https scheme", () => {
		expect(normalizeBaseUrl("api.example.com")).toBe("https://api.example.com");
		expect(normalizeBaseUrl("  api.example.com/  ")).toBe("https://api.example.com");
	});

	test("local hosts get http scheme", () => {
		expect(normalizeBaseUrl("localhost:11434")).toBe("http://localhost:11434");
		expect(normalizeBaseUrl("127.0.0.1:8000/v1")).toBe("http://127.0.0.1:8000/v1");
		expect(normalizeBaseUrl("0.0.0.0:8080")).toBe("http://0.0.0.0:8080");
		expect(normalizeBaseUrl("192.168.1.5:1234/v1/")).toBe("http://192.168.1.5:1234/v1");
		expect(normalizeBaseUrl("10.0.0.2:8000")).toBe("http://10.0.0.2:8000");
		expect(normalizeBaseUrl("[::1]:8080/v1")).toBe("http://[::1]:8080/v1");
	});

	test("trailing slash and /chat/completions are stripped", () => {
		expect(normalizeBaseUrl("https://api.openai.com/v1/")).toBe("https://api.openai.com/v1");
		expect(normalizeBaseUrl("https://openrouter.ai/api/v1/chat/completions")).toBe(
			"https://openrouter.ai/api/v1",
		);
		expect(normalizeBaseUrl("https://openrouter.ai/api/v1/chat/completions/")).toBe(
			"https://openrouter.ai/api/v1",
		);
		expect(normalizeBaseUrl("http://localhost:1234/v1/chat/completions")).toBe(
			"http://localhost:1234/v1",
		);
	});

	test("API version paths are preserved", () => {
		expect(normalizeBaseUrl("https://open.bigmodel.cn/api/paas/v4")).toBe(
			"https://open.bigmodel.cn/api/paas/v4",
		);
		expect(normalizeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/")).toBe(
			"https://generativelanguage.googleapis.com/v1beta/openai",
		);
		expect(normalizeBaseUrl("https://ark.cn-beijing.volces.com/api/v3")).toBe(
			"https://ark.cn-beijing.volces.com/api/v3",
		);
		expect(normalizeBaseUrl("https://api.novita.ai/v3/openai")).toBe("https://api.novita.ai/v3/openai");
		expect(normalizeBaseUrl("https://api.example.com/compatibility/v1")).toBe(
			"https://api.example.com/compatibility/v1",
		);
	});
});

describe("candidateBaseUrls", () => {
	test("bare host adds /v1 variant after the normalized URL", () => {
		expect(candidateBaseUrls("https://api.example.com")).toEqual([
			"https://api.example.com",
			"https://api.example.com/v1",
		]);
		expect(candidateBaseUrls("localhost:11434")).toEqual([
			"http://localhost:11434",
			"http://localhost:11434/v1",
		]);
	});

	test("deduplicates when normalized already ends in /v1", () => {
		expect(candidateBaseUrls("https://api.example.com/v1")).toEqual(["https://api.example.com/v1"]);
		expect(candidateBaseUrls("https://api.example.com/v1/")).toEqual(["https://api.example.com/v1"]);
		expect(candidateBaseUrls("https://api.example.com/v1/chat/completions")).toEqual([
			"https://api.example.com/v1",
		]);
	});

	test("explicit version-like paths stay first", () => {
		expect(candidateBaseUrls("https://open.bigmodel.cn/api/paas/v4")).toEqual([
			"https://open.bigmodel.cn/api/paas/v4",
		]);
		expect(candidateBaseUrls("https://api.example.com/v3")).toEqual(["https://api.example.com/v3"]);
		const gemini = "https://generativelanguage.googleapis.com/v1beta/openai";
		expect(candidateBaseUrls(gemini)).toEqual([gemini, `${gemini}/v1`]);
	});

	test("non-version paths get a /v1 variant", () => {
		expect(candidateBaseUrls("https://api.example.com/api")).toEqual([
			"https://api.example.com/api",
			"https://api.example.com/api/v1",
		]);
	});
});

describe("model helpers", () => {
	test("isLikelyChatModel filters obvious non-chat models", () => {
		for (const id of [
			"text-embedding-3-small",
			"whisper-1",
			"tts-1",
			"dall-e-3",
			"omni-moderation-latest",
			"gpt-4o-realtime-preview",
			"gpt-4o-audio-preview",
			"gpt-4o-transcribe",
			"gpt-4o-mini-tts",
			"rerank-v3",
			"llama-guard-3",
			"gpt-image-1",
			"sora-2",
			"stable-diffusion-xl",
			"flux-pro",
		]) {
			expect(isLikelyChatModel(id)).toBe(false);
		}
		for (const id of ["gpt-4o", "gpt-4.1-mini", "deepseek-chat", "claude-3-5-sonnet", "gemini-2.5-flash", "llama-3.1-70b"]) {
			expect(isLikelyChatModel(id)).toBe(true);
		}
		expect(isLikelyChatModel("")).toBe(false);
	});

	test("pickAutoModel prefers preferred list then chat families", () => {
		expect(pickAutoModel([])).toBeUndefined();
		expect(pickAutoModel(["text-embedding-3-small", "gpt-4o-mini", "gpt-4o"])).toBe("gpt-4o");
		expect(pickAutoModel(["deepseek-reasoner", "deepseek-chat"])).toBe("deepseek-chat");
		expect(pickAutoModel(["deepseek-chat", "deepseek-reasoner"], ["deepseek-reasoner"])).toBe(
			"deepseek-reasoner",
		);
		expect(pickAutoModel(["gpt-4o", "claude-3-5-sonnet"], ["claude-3-5-sonnet"])).toBe(
			"claude-3-5-sonnet",
		);
		expect(pickAutoModel(["text-embedding-3-small", "llama-3.1-70b"])).toBe("llama-3.1-70b");
		// Falls back to first model when nothing looks like chat.
		expect(pickAutoModel(["embed-only"])).toBe("embed-only");
	});
});

describe("detectModels", () => {
	test("accepts data:[{id}], arrays, models:[{name}] and data strings; sorts + dedupes", async () => {
		let payload: any = null;
		const mock = mockServer(() => Response.json(payload));
		try {
			const base = `${mock.base}/v1`;

			payload = { data: [{ id: "gpt-4o" }, { id: "text-embedding-3-small" }, { id: "gpt-4o" }] };
			let res = await detectModels({ baseUrl: base });
			expect(res.baseUrl).toBe(base);
			expect(res.models).toEqual(["gpt-4o", "text-embedding-3-small"]);
			expect(res.tried).toHaveLength(1);
			expect(res.tried[0].ok).toBe(true);

			payload = ["b-model", "a-model", "", "A-MODEL"];
			res = await detectModels({ baseUrl: base });
			expect(res.models).toEqual(["A-MODEL", "a-model", "b-model"]);

			payload = { models: [{ name: "z-model" }, { id: "a-model" }, { name: "" }] };
			res = await detectModels({ baseUrl: base });
			expect(res.models).toEqual(["a-model", "z-model"]);

			payload = { data: ["x-model", "x-model", ""] };
			res = await detectModels({ baseUrl: base });
			expect(res.models).toEqual(["x-model"]);
		} finally {
			mock.stop();
		}
	});

	test("sends Authorization only when a key is resolved and passes custom headers", async () => {
		let lastAuth: string | null = null;
		let lastCustom: string | null = null;
		const mock = mockServer((req) => {
			lastAuth = req.headers.get("authorization");
			lastCustom = req.headers.get("x-custom");
			return Response.json({ data: [{ id: "m" }] });
		});
		try {
			const base = `${mock.base}/v1`;
			await detectModels({ baseUrl: base, apiKey: "sk-test", headers: { "X-Custom": "yes" } });
			expect(lastAuth as string | null).toBe("Bearer sk-test");
			expect(lastCustom as string | null).toBe("yes");

			await detectModels({ baseUrl: base });
			expect(lastAuth as string | null).toBeNull();
			expect(lastCustom as string | null).toBeNull();

			process.env.TEST_DETECT_KEY = "sk-env";
			await detectModels({ baseUrl: base, apiKeyEnv: "TEST_DETECT_KEY" });
			expect(lastAuth as string | null).toBe("Bearer sk-env");

			// Explicit apiKey wins over the env var.
			await detectModels({ baseUrl: base, apiKey: "sk-direct", apiKeyEnv: "TEST_DETECT_KEY" });
			expect(lastAuth as string | null).toBe("Bearer sk-direct");
		} finally {
			mock.stop();
		}
	});

	test("falls back from bare host /models to /v1/models", async () => {
		const mock = mockServer((_req, url) => {
			if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "detected-model" }] });
			return new Response("not found", { status: 404 });
		});
		try {
			const res = await detectModels({ baseUrl: mock.base });
			expect(res.baseUrl).toBe(`${mock.base}/v1`);
			expect(res.models).toEqual(["detected-model"]);
			expect(res.tried).toHaveLength(2);
			expect(res.tried[0]).toEqual({ url: `${mock.base}/models`, ok: false, status: 404 });
			expect(res.tried[1].url).toBe(`${mock.base}/v1/models`);
			expect(res.tried[1].ok).toBe(true);
		} finally {
			mock.stop();
		}
	});

	test("throws a summary when every candidate fails", async () => {
		const mock = mockServer(() => new Response("nope", { status: 404 }));
		try {
			const err = await expectRejects(detectModels({ baseUrl: `${mock.base}/v1` }));
			expect(err.message).toContain("Could not detect models");
			expect(err.message).toContain(`${mock.base}/v1/models`);
			expect(err.message).toContain("HTTP 404");
		} finally {
			mock.stop();
		}
	});

	test("throws when a response has no models", async () => {
		const mock = mockServer(() => Response.json({ data: [] }));
		try {
			const err = await expectRejects(detectModels({ baseUrl: `${mock.base}/v1` }));
			expect(err.message).toContain("no models returned");
		} finally {
			mock.stop();
		}
	});

	test("honors timeoutMs", async () => {
		const mock = mockServer(async () => {
			await Bun.sleep(250);
			return Response.json({ data: [{ id: "late" }] });
		});
		try {
			const err = await expectRejects(
				detectModels({ baseUrl: `${mock.base}/v1`, timeoutMs: 40 }),
			);
			expect(err.message).toContain("Could not detect models");
			expect(err.message).toMatch(/timed out|abort/i);
		} finally {
			mock.stop();
		}
	}, 5000);
});

describe("model cache", () => {
	test("roundtrips entries and matches by key or base URL", () => {
		setCachedModels("openrouter", "https://openrouter.ai/api/v1/", ["z-model", "a-model"]);
		const entry = getCachedModels("openrouter");
		expect(entry).not.toBeNull();
		expect(entry!.models).toEqual(["z-model", "a-model"]);
		expect(typeof entry!.fetchedAt).toBe("number");

		// Base URL fallback lookup.
		const byUrl = getCachedModels("some-other-key", "https://openrouter.ai/api/v1");
		expect(byUrl?.models).toEqual(["z-model", "a-model"]);

		const cache = readModelCache();
		expect(cache.openrouter.baseUrl).toBe("https://openrouter.ai/api/v1");
	});

	test("ignores corrupt cache files and invalid entries", () => {
		const cacheFile = getPaths().modelsCacheFile;
		mkdirSync(testHome, { recursive: true });
		writeFileSync(cacheFile, "{ definitely not json");
		expect(readModelCache()).toEqual({});
		expect(getCachedModels("openrouter")).toBeNull();
		expect(getCachedModels("url:x", "https://openrouter.ai/api/v1")).toBeNull();

		// Recovers on the next write.
		setCachedModels("openai", "https://api.openai.com/v1", ["gpt-4o"]);
		expect(getCachedModels("openai")?.models).toEqual(["gpt-4o"]);

		// Invalid entries are skipped, valid ones kept.
		writeFileSync(
			cacheFile,
			JSON.stringify({
				bad1: { baseUrl: 123 },
				bad2: { baseUrl: "https://x/v1", models: "nope" },
				bad3: { baseUrl: "https://x/v1", models: [] },
				ok: { baseUrl: "https://ok.example/v1", models: ["m1"], fetchedAt: 42 },
			}),
		);
		const parsed = readModelCache();
		expect(Object.keys(parsed)).toEqual(["ok"]);
		expect(parsed.ok.fetchedAt).toBe(42);
	});
});

describe("provider resolution precedence", () => {
	test("INCEPTION_PROVIDER selects a named custom provider", () => {
		process.env.INCEPTION_PROVIDER = "myprov";
		const cfg = makeConfig({
			providers: {
				myprov: { baseUrl: "https://my.example/v1/", apiKey: "sk-custom", model: "m-custom" },
			},
		});
		const r = resolveProviderDetailed(cfg);
		expect(r.name).toBe("myprov");
		expect(r.kind).toBe("custom");
		expect(r.baseUrl).toBe("https://my.example/v1");
		expect(r.apiKey).toBe("sk-custom");
		expect(r.keySource).toBe("config");
		expect(r.model).toBe("m-custom");
		expect(r.source).toBe("environment");
	});

	test("INCEPTION_PROVIDER named provider: env base/key/model override fields", () => {
		process.env.INCEPTION_PROVIDER = "myprov";
		process.env.INCEPTION_BASE_URL = "https://override.example/api/";
		process.env.INCEPTION_API_KEY = "sk-env";
		process.env.INCEPTION_MODEL = "override-model";
		const cfg = makeConfig({
			providers: {
				myprov: { baseUrl: "https://my.example/v1", apiKey: "sk-config", model: "m-config" },
			},
		});
		const r = resolveProviderDetailed(cfg);
		expect(r.name).toBe("myprov");
		expect(r.baseUrl).toBe("https://override.example/api");
		expect(r.apiKey).toBe("sk-env");
		expect(r.keySource).toBe("env:INCEPTION_API_KEY");
		expect(r.model).toBe("override-model");
	});

	test("config.provider selects a builtin preset and uses its env key", () => {
		process.env.OPENAI_API_KEY = "sk-openai";
		const cfg = makeConfig({ provider: "openai", model: "gpt-4o-mini" });
		const r = resolveProviderDetailed(cfg);
		expect(r.name).toBe("openai");
		expect(r.kind).toBe("builtin");
		expect(r.baseUrl).toBe("https://api.openai.com/v1");
		expect(r.apiKey).toBe("sk-openai");
		expect(r.keySource).toBe("env:OPENAI_API_KEY");
		expect(r.model).toBe("gpt-4o-mini");
		expect(r.source).toBe("config");
	});

	test("config.provider builtin without a key throws a helpful error", () => {
		const cfg = makeConfig({ provider: "openai" });
		let err: Error | null = null;
		try {
			resolveProviderDetailed(cfg);
		} catch (e) {
			err = e as Error;
		}
		expect(err).not.toBeNull();
		expect(err!.message).toContain("OPENAI_API_KEY");
		expect(err!.message).toContain("inception providers use openai --key");
	});

	test("legacy env route (INCEPTION_BASE_URL/API_KEY/MODEL)", () => {
		process.env.INCEPTION_BASE_URL = "https://legacy.example/v1/";
		process.env.INCEPTION_API_KEY = "sk-legacy";
		process.env.INCEPTION_MODEL = "legacy-model";
		const r = resolveProviderDetailed(makeConfig());
		expect(r.name).toBe("legacy");
		expect(r.kind).toBe("legacy");
		expect(r.baseUrl).toBe("https://legacy.example/v1");
		expect(r.apiKey).toBe("sk-legacy");
		expect(r.keySource).toBe("env:INCEPTION_API_KEY");
		expect(r.model).toBe("legacy-model");
		expect(r.source).toBe("environment");
	});

	test("legacy config route with config key/model", () => {
		const cfg = makeConfig({
			baseUrl: "https://cfg.example/v1/chat/completions",
			apiKey: "sk-cfg",
			model: "cfg-model",
		});
		const r = resolveProviderDetailed(cfg);
		expect(r.name).toBe("legacy");
		expect(r.baseUrl).toBe("https://cfg.example/v1");
		expect(r.apiKey).toBe("sk-cfg");
		expect(r.keySource).toBe("config");
		expect(r.model).toBe("cfg-model");
		expect(r.source).toBe("config");
	});

	test("legacy local env route allows an empty key; remote env route requires one", () => {
		process.env.INCEPTION_BASE_URL = "http://127.0.0.1:9999/v1/";
		process.env.INCEPTION_MODEL = "local-model";
		const r = resolveProviderDetailed(makeConfig());
		expect(r.baseUrl).toBe("http://127.0.0.1:9999/v1");
		expect(r.apiKey).toBe("");
		expect(r.keySource).toBe("none");
		expect(r.model).toBe("local-model");

		process.env.INCEPTION_BASE_URL = "https://remote.example/v1";
		let err: Error | null = null;
		try {
			resolveProviderDetailed(makeConfig());
		} catch (e) {
			err = e as Error;
		}
		expect(err).not.toBeNull();
		expect(err!.message).toContain("INCEPTION_API_KEY");
	});

	test("auto-selects first preset from env keys, preferring preset order", () => {
		process.env.DEEPSEEK_API_KEY = "sk-ds";
		process.env.GROQ_API_KEY = "sk-groq";
		const r = resolveProviderDetailed(makeConfig());
		expect(r.name).toBe("deepseek");
		expect(r.kind).toBe("builtin");
		expect(r.baseUrl).toBe("https://api.deepseek.com/v1");
		expect(r.apiKey).toBe("sk-ds");
		expect(r.keySource).toBe("env:DEEPSEEK_API_KEY");
		expect(r.model).toBe("deepseek-chat");
		expect(r.source).toBe("environment");
	});

	test("auto-selects the opencode-go preset from OPENCODE_API_KEY", () => {
		process.env.OPENCODE_API_KEY = "oc_sk_go";
		const r = resolveProviderDetailed(makeConfig());
		expect(r.name).toBe("opencode-go");
		expect(r.kind).toBe("builtin");
		expect(r.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
		expect(r.apiKey).toBe("oc_sk_go");
		expect(r.keySource).toBe("env:OPENCODE_API_KEY");
		expect(r.model).toBe("deepseek-v4.1-flash");
		expect(r.models).toContain("deepseek-v4.1-flash");
		expect(r.models).toContain("glm-5.3");
		expect(r.source).toBe("environment");
	});

	test("auto-selected preset model precedence: config.model > preset.defaultModel", () => {
		process.env.DEEPSEEK_API_KEY = "sk-ds";
		const cfg = makeConfig({ model: "deepseek-reasoner" });
		const r = resolveProviderDetailed(cfg);
		expect(r.name).toBe("deepseek");
		expect(r.model).toBe("deepseek-reasoner");
	});

	test("auto-selects first configured custom provider without a key", () => {
		const cfg = makeConfig({
			providers: {
				myprov: { baseUrl: "http://localhost:9999/v1/" },
			},
		});
		const r = resolveProviderDetailed(cfg, { requireModel: false });
		expect(r.name).toBe("myprov");
		expect(r.kind).toBe("custom");
		expect(r.baseUrl).toBe("http://localhost:9999/v1");
		expect(r.apiKey).toBe("");
		expect(r.keySource).toBe("none");
		expect(r.model).toBe("");
		expect(r.source).toBe("config");
	});

	test("auto-selected custom provider model: entry.model > config.model > entry.models[0]", () => {
		const cfgWithEntryModel = makeConfig({
			model: "global-model",
			providers: {
				myprov: { baseUrl: "http://localhost:9999/v1", model: "entry-model", models: ["list-model"] },
			},
		});
		expect(resolveProviderDetailed(cfgWithEntryModel, { requireModel: false }).model).toBe(
			"entry-model",
		);

		const cfgWithGlobalModel = makeConfig({
			model: "global-model",
			providers: {
				myprov: { baseUrl: "http://localhost:9999/v1", models: ["list-model"] },
			},
		});
		expect(resolveProviderDetailed(cfgWithGlobalModel, { requireModel: false }).model).toBe(
			"global-model",
		);

		const cfgWithListModel = makeConfig({
			providers: {
				myprov: { baseUrl: "http://localhost:9999/v1", models: ["list-model", "second-model"] },
			},
		});
		expect(resolveProviderDetailed(cfgWithListModel, { requireModel: false }).model).toBe(
			"list-model",
		);
	});

	test("requires a model unless requireModel is false", () => {
		process.env.OPENROUTER_API_KEY = "sk-or";
		const cfg = makeConfig({ provider: "openrouter" });
		const noModel = resolveProviderDetailed(cfg, { requireModel: false });
		expect(noModel.model).toBe("");
		let err: Error | null = null;
		try {
			resolveProviderDetailed(cfg);
		} catch (e) {
			err = e as Error;
		}
		expect(err).not.toBeNull();
		expect(err!.message).toContain("inception model <id>");
		expect(err!.message).toContain("inception models");
	});
});

describe("resolveNamedProvider", () => {
	test("merges preset override entry (baseUrl/model/headers/key)", () => {
		const cfg = makeConfig({
			providers: {
				openai: {
					baseUrl: "https://proxy.example/v1/",
					apiKey: "sk-proxy",
					model: "proxy-model",
					headers: { "X-Test": "1" },
				},
			},
		});
		const r = resolveNamedProvider("openai", cfg);
		expect(r.name).toBe("openai");
		expect(r.kind).toBe("builtin");
		expect(r.baseUrl).toBe("https://proxy.example/v1");
		expect(r.apiKey).toBe("sk-proxy");
		expect(r.keySource).toBe("config");
		expect(r.model).toBe("proxy-model");
		expect(r.headers).toEqual({ "X-Test": "1" });
		expect(r.preset?.id).toBe("openai");
		expect(r.entry?.model).toBe("proxy-model");
	});

	test("key resolution order: inline > apiKeyEnv > INCEPTION_<SLUG> > <SLUG> > preset env", () => {
		const cfgBase = { providers: { myprov: { baseUrl: "https://my.example/v1" } } };
		const cfg = makeConfig(cfgBase);

		process.env.MYPROV_API_KEY = "sk-slug";
		let r = resolveNamedProvider("myprov", cfg);
		expect(r.apiKey).toBe("sk-slug");
		expect(r.keySource).toBe("env:MYPROV_API_KEY");

		process.env.INCEPTION_MYPROV_API_KEY = "sk-inc-slug";
		r = resolveNamedProvider("myprov", cfg);
		expect(r.apiKey).toBe("sk-inc-slug");
		expect(r.keySource).toBe("env:INCEPTION_MYPROV_API_KEY");

		const cfgWithKeyEnv = makeConfig({
			providers: { myprov: { baseUrl: "https://my.example/v1", apiKeyEnv: "CUSTOM_KEY" } },
		});
		process.env.CUSTOM_KEY = "sk-custom-env";
		r = resolveNamedProvider("myprov", cfgWithKeyEnv);
		expect(r.apiKey).toBe("sk-custom-env");
		expect(r.keySource).toBe("env:CUSTOM_KEY");

		const cfgWithInline = makeConfig({
			providers: {
				myprov: { baseUrl: "https://my.example/v1", apiKey: "sk-inline", apiKeyEnv: "CUSTOM_KEY" },
			},
		});
		r = resolveNamedProvider("myprov", cfgWithInline);
		expect(r.apiKey).toBe("sk-inline");
		expect(r.keySource).toBe("config");

		// Preset env keys apply to preset names (and overrides named after a preset).
		process.env.GOOGLE_API_KEY = "sk-google";
		const gemini = resolveNamedProvider("gemini", makeConfig());
		expect(gemini.apiKey).toBe("sk-google");
		expect(gemini.keySource).toBe("env:GOOGLE_API_KEY");
	});

	test("local optional preset resolves with empty key and keySource optional", () => {
		const r = resolveNamedProvider("ollama", makeConfig());
		expect(r.kind).toBe("builtin");
		expect(r.baseUrl).toBe("http://localhost:11434/v1");
		expect(r.apiKey).toBe("");
		expect(r.keySource).toBe("optional");
	});

	test("unknown custom provider throws helpful error", () => {
		let err: Error | null = null;
		try {
			resolveNamedProvider("does-not-exist", makeConfig());
		} catch (e) {
			err = e as Error;
		}
		expect(err).not.toBeNull();
		expect(err!.message).toContain("inception providers add");
	});
});

describe("resolveProvider wrapper", () => {
	test("returns ProviderConfig fields", () => {
		process.env.OPENAI_API_KEY = "sk-openai";
		const cfg = makeConfig({ provider: "openai", model: "gpt-4o", maxTokens: 1234 });
		const p = resolveProvider(cfg);
		expect(p.baseUrl).toBe("https://api.openai.com/v1");
		expect(p.apiKey).toBe("sk-openai");
		expect(p.model).toBe("gpt-4o");
		expect(p.maxTokens).toBe(1234);
		expect(p.source).toBe("config");
		expect(p.provider).toBe("openai");
		expect(p.headers).toBeUndefined();
	});

	test("passes custom provider headers", () => {
		process.env.INCEPTION_PROVIDER = "myprov";
		const cfg = makeConfig({
			providers: {
				myprov: {
					baseUrl: "https://my.example/v1",
					apiKey: "sk",
					model: "m",
					headers: { "HTTP-Referer": "https://example.com", "X-Title": "inception" },
				},
			},
		});
		const p = resolveProvider(cfg);
		expect(p.provider).toBe("myprov");
		expect(p.headers).toEqual({ "HTTP-Referer": "https://example.com", "X-Title": "inception" });
	});
});

describe("resolveProviderAsync", () => {
	test("auto-detects a model from a custom route and persists provider+model + cache", async () => {
		let seenAuth: string | null = null;
		let seenPath = "";
		const mock = mockServer((req, url) => {
			seenAuth = req.headers.get("authorization");
			seenPath = url.pathname;
			return Response.json({
				data: [{ id: "text-embedding-3-small" }, { id: "gpt-4o-mini" }, { id: "gpt-4o" }],
			});
		});
		try {
			const base = `${mock.base}/v1`;
			const cfg = makeConfig({
				provider: "mock",
				providers: { mock: { baseUrl: base, apiKey: "sk-detect" } },
			});
			const r = await resolveProviderAsync(cfg);
			expect(r.name).toBe("mock");
			expect(r.kind).toBe("custom");
			expect(r.model).toBe("gpt-4o");
			expect(r.baseUrl).toBe(base);
			expect(r.apiKey).toBe("sk-detect");
			expect(seenAuth as string | null).toBe("Bearer sk-detect");
			expect(seenPath).toBe("/v1/models");

			const saved = loadConfig();
			expect(saved.provider).toBe("mock");
			expect(saved.model).toBe("gpt-4o");

			const cached = getCachedModels("mock");
			expect(cached?.models).toEqual(["gpt-4o", "gpt-4o-mini", "text-embedding-3-small"]);
		} finally {
			mock.stop();
		}
	});

	test("auto-detects for a named builtin with env base override and persists", async () => {
		const mock = mockServer((_req, url) => {
			if (url.pathname === "/v1/models") {
				return Response.json({ data: [{ id: "vendor-chat-large" }, { id: "vendor-chat-mini" }] });
			}
			return new Response("not found", { status: 404 });
		});
		try {
			process.env.OPENROUTER_API_KEY = "sk-or";
			process.env.INCEPTION_BASE_URL = `${mock.base}/v1`;
			const cfg = makeConfig({ provider: "openrouter" });
			const r = await resolveProviderAsync(cfg);
			expect(r.name).toBe("openrouter");
			expect(r.kind).toBe("builtin");
			expect(r.model).toBeDefined();
			expect(r.model.length).toBeGreaterThan(0);
			expect(r.models).toEqual(["vendor-chat-large", "vendor-chat-mini"]);
			expect(r.baseUrl).toBe(`${mock.base}/v1`);

			const saved = loadConfig();
			expect(saved.provider).toBe("openrouter");
			expect(saved.model).toBe(r.model);
			expect(getCachedModels("openrouter")?.models).toEqual(["vendor-chat-large", "vendor-chat-mini"]);
		} finally {
			mock.stop();
		}
	});

	test("custom provider with an explicit model works without calling the network", async () => {
		let hits = 0;
		const mock = mockServer(() => {
			hits += 1;
			return Response.json({ data: [{ id: "should-not-be-used" }] });
		});
		try {
			const base = `${mock.base}/v1`;
			const cfg = makeConfig({
				provider: "mock",
				providers: { mock: { baseUrl: base, model: "explicit-model" } },
			});
			const r = await resolveProviderAsync(cfg);
			expect(r.model).toBe("explicit-model");
			expect(r.baseUrl).toBe(base);
			expect(hits).toBe(0);
		} finally {
			mock.stop();
		}
	});

	test("throws with context when detection fails for a modelless provider", async () => {
		const mock = mockServer(() => new Response("not found", { status: 404 }));
		try {
			const base = `${mock.base}/v1`;
			const cfg = makeConfig({
				provider: "mock",
				providers: { mock: { baseUrl: base } },
			});
			const err = await expectRejects(resolveProviderAsync(cfg));
			expect(err.message).toContain("Could not auto-detect a model");
			expect(err.message).toContain("HTTP 404");
			expect(err.message).toContain("inception model <id>");
		} finally {
			mock.stop();
		}
	});
});

describe("listProviders", () => {
	test("includes all presets plus custom providers with active markers and overrides", () => {
		process.env.OPENAI_API_KEY = "sk-openai";
		const cfg = makeConfig({
			provider: "myprov",
			model: "m",
			providers: {
				myprov: { baseUrl: "https://my.example/v1/", apiKey: "sk-my", model: "m" },
				openai: { baseUrl: "https://proxy.example/v1/", model: "proxy-model" },
			},
		});
		const res = listProviders(cfg);
		expect(res.active).not.toBeNull();
		expect(res.active!.provider).toBe("myprov");
		expect(res.active!.model).toBe("m");
		expect(res.active!.baseUrl).toBe("https://my.example/v1");
		expect(res.active!.source).toBe("config");
		expect(res.active!.keySource).toBe("config");

		expect(res.providers.length).toBe(PROVIDER_PRESETS.length + 1);
		for (const preset of PROVIDER_PRESETS) {
			expect(res.providers.some((p) => p.name === preset.id)).toBe(true);
		}
		expect(res.providers.some((p) => p.name === "ollama")).toBe(true);

		const my = res.providers.find((p) => p.name === "myprov")!;
		expect(my.kind).toBe("custom");
		expect(my.configured).toBe(true);
		expect(my.keySource).toBe("config");
		expect(my.defaultModel).toBe("m");
		expect(my.active).toBe(true);
		expect(my.baseUrl).toBe("https://my.example/v1");

		const openai = res.providers.find((p) => p.name === "openai")!;
		expect(openai.kind).toBe("builtin");
		expect(openai.baseUrl).toBe("https://proxy.example/v1");
		expect(openai.configured).toBe(true);
		expect(openai.keySource).toBe("env:OPENAI_API_KEY");
		expect(openai.defaultModel).toBe("proxy-model");
		expect(openai.active).toBe(false);
		expect(openai.envKeys).toEqual(["OPENAI_API_KEY"]);
	});

	test("marks active builtin preset and exposes cached models", () => {
		process.env.OPENROUTER_API_KEY = "sk-or";
		setCachedModels("openrouter", "https://openrouter.ai/api/v1", ["m2", "m1"]);
		const cfg = makeConfig({ provider: "openrouter", model: "m1" });
		const res = listProviders(cfg);
		expect(res.active!.provider).toBe("openrouter");
		expect(res.active!.model).toBe("m1");

		const or = res.providers.find((p) => p.name === "openrouter")!;
		expect(or.active).toBe(true);
		expect(or.configured).toBe(true);
		expect(or.keySource).toBe("env:OPENROUTER_API_KEY");
		expect(or.models).toEqual(["m2", "m1"]);
		expect(or.cachedModels).toEqual(["m2", "m1"]);
		expect(typeof or.fetchedAt).toBe("number");
	});

	test("optional local presets report configured with optional key source", () => {
		const res = listProviders(makeConfig({ provider: "ollama" }));
		const ollama = res.providers.find((p) => p.name === "ollama")!;
		expect(ollama.kind).toBe("builtin");
		expect(ollama.configured).toBe(true);
		expect(ollama.keySource).toBe("optional");
		expect(ollama.active).toBe(true);

		const openai = res.providers.find((p) => p.name === "openai")!;
		expect(openai.configured).toBe(false);
		expect(openai.keySource).toBe("none");
		expect(openai.models).toEqual([
			"gpt-4.1",
			"gpt-4.1-mini",
			"gpt-4o",
			"gpt-4o-mini",
			"o3",
			"o4-mini",
		]);
	});
});

describe("getPreset / presets", () => {
	test("exposes the built-in presets and lookups", () => {
		expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(29);
		expect(getPreset("openai")?.baseUrl).toBe("https://api.openai.com/v1");
		expect(getPreset("deepseek")?.envKeys).toEqual(["DEEPSEEK_API_KEY"]);
		expect(getPreset("openkodo")?.envKeys).toEqual(["INCEPTION_OPENKODO_API_KEY", "OPENKODO_API_KEY"]);
		const ocGo = getPreset("opencode-go");
		expect(ocGo?.label).toBe("OpenCode Go");
		expect(ocGo?.baseUrl).toBe("https://opencode.ai/inference/go/openai/v1");
		expect(ocGo?.envKeys).toEqual(["OPENCODE_API_KEY"]);
		expect(ocGo?.defaultModel).toBe("deepseek-v4.1-flash");
		expect(ocGo?.sessionHeader).toBe("x-opencode-session");
		expect(ocGo?.models).toContain("deepseek-v4.1-flash");
		expect(ocGo?.models).toContain("glm-5.3");
		expect(ocGo?.models).toContain("grok-4.7");
		expect(ocGo?.models).not.toContain("text-embedding-3-small");
		expect(getPreset("ollama")?.apiKeyOptional).toBe(true);
		expect(getPreset("nope")).toBeUndefined();

		// Ordering invariants: openkodo after hosted providers, local providers last.
		const idx = (id: string) => PROVIDER_PRESETS.findIndex((p) => p.id === id);
		expect(idx("openai")).toBe(0);
		expect(idx("openkodo")).toBeGreaterThan(idx("requesty"));
		expect(idx("opencode-go")).toBeLessThan(idx("openkodo"));
		for (const local of ["ollama", "lmstudio", "llamacpp", "vllm"]) {
			expect(idx(local)).toBeGreaterThan(idx("openkodo"));
		}
	});
});

describe("no provider configured", () => {
	test("throws a helpful error (isolated HOME so real ~/.pi / openkodo files are not read)", async () => {
		const home = join(testHome, "empty-home");
		mkdirSync(home, { recursive: true });
		const providersPath = join(PROJECT_ROOT, "src", "providers.ts");
		const script = `import { resolveProviderDetailed } from ${JSON.stringify(providersPath)}; try { resolveProviderDetailed(); console.log("RESOLVED"); } catch (e) { console.log("ERR:" + e.message); }`;
		const proc = Bun.spawn([process.execPath, "-e", script], {
			cwd: PROJECT_ROOT,
			env: {
				PATH: process.env.PATH ?? "",
				HOME: home,
				INCEPTION_HOME: home,
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		const out = await new Response(proc.stdout).text();
		const code = await proc.exited;
		expect(code).toBe(0);
		expect(out).not.toContain("RESOLVED");
		expect(out).toContain("ERR:");
		expect(out).toContain("inception providers add");
		expect(out).toContain("inception providers use");
		expect(out).toContain("INCEPTION_BASE_URL/INCEPTION_API_KEY/INCEPTION_MODEL");
	});
});
