/**
 * Provider presets, custom OpenAI-compatible routes, model auto-detection
 * and model caching for INCEPTION.
 *
 * No external dependencies; all network calls use the global fetch API.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getPaths, loadConfig, saveConfig } from "./config";
import { VERSION } from "./version";
import type {
	ActiveProviderInfo,
	CustomProviderConfig,
	InceptionConfig,
	ProviderConfig,
	ProviderInfo,
} from "./types";

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

export interface ProviderPreset {
	id: string;
	label: string;
	baseUrl: string;
	envKeys: string[];
	apiKeyOptional?: boolean;
	defaultModel?: string;
	models?: string[];
	headers?: Record<string, string>;
	/** Required per-conversation request header (e.g. OpenCode Go's x-opencode-session). */
	sessionHeader?: string;
	docs?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
	{
		id: "openai",
		label: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		envKeys: ["OPENAI_API_KEY"],
		defaultModel: "gpt-4.1",
		models: ["gpt-4.1", "gpt-4.1-mini", "gpt-4o", "gpt-4o-mini", "o3", "o4-mini"],
		docs: "https://platform.openai.com/docs",
	},
	{
		id: "openrouter",
		label: "OpenRouter",
		baseUrl: "https://openrouter.ai/api/v1",
		envKeys: ["OPENROUTER_API_KEY"],
		docs: "https://openrouter.ai/docs",
	},
	{
		id: "deepseek",
		label: "DeepSeek",
		baseUrl: "https://api.deepseek.com/v1",
		envKeys: ["DEEPSEEK_API_KEY"],
		defaultModel: "deepseek-chat",
		models: ["deepseek-chat", "deepseek-reasoner"],
		docs: "https://api-docs.deepseek.com",
	},
	{
		id: "groq",
		label: "Groq",
		baseUrl: "https://api.groq.com/openai/v1",
		envKeys: ["GROQ_API_KEY"],
		docs: "https://console.groq.com/docs",
	},
	{
		id: "together",
		label: "Together AI",
		baseUrl: "https://api.together.xyz/v1",
		envKeys: ["TOGETHER_API_KEY"],
		docs: "https://docs.together.ai",
	},
	{
		id: "fireworks",
		label: "Fireworks AI",
		baseUrl: "https://api.fireworks.ai/inference/v1",
		envKeys: ["FIREWORKS_API_KEY"],
		docs: "https://docs.fireworks.ai",
	},
	{
		id: "deepinfra",
		label: "DeepInfra",
		baseUrl: "https://api.deepinfra.com/v1/openai",
		envKeys: ["DEEPINFRA_API_KEY"],
		docs: "https://deepinfra.com/docs",
	},
	{
		id: "mistral",
		label: "Mistral",
		baseUrl: "https://api.mistral.ai/v1",
		envKeys: ["MISTRAL_API_KEY"],
		docs: "https://docs.mistral.ai",
	},
	{
		id: "xai",
		label: "xAI",
		baseUrl: "https://api.x.ai/v1",
		envKeys: ["XAI_API_KEY"],
		docs: "https://docs.x.ai",
	},
	{
		id: "perplexity",
		label: "Perplexity",
		baseUrl: "https://api.perplexity.ai",
		envKeys: ["PERPLEXITY_API_KEY"],
		defaultModel: "sonar",
		models: ["sonar", "sonar-pro", "sonar-reasoning"],
		docs: "https://docs.perplexity.ai",
	},
	{
		id: "cerebras",
		label: "Cerebras",
		baseUrl: "https://api.cerebras.ai/v1",
		envKeys: ["CEREBRAS_API_KEY"],
		docs: "https://inference-docs.cerebras.ai",
	},
	{
		id: "sambanova",
		label: "SambaNova",
		baseUrl: "https://api.sambanova.ai/v1",
		envKeys: ["SAMBANOVA_API_KEY"],
		docs: "https://docs.sambanova.ai",
	},
	{
		id: "nebius",
		label: "Nebius",
		baseUrl: "https://api.studio.nebius.ai/v1",
		envKeys: ["NEBIUS_API_KEY"],
		docs: "https://docs.nebius.com",
	},
	{
		id: "hyperbolic",
		label: "Hyperbolic",
		baseUrl: "https://api.hyperbolic.xyz/v1",
		envKeys: ["HYPERBOLIC_API_KEY"],
		docs: "https://docs.hyperbolic.xyz",
	},
	{
		id: "novita",
		label: "Novita AI",
		baseUrl: "https://api.novita.ai/v3/openai",
		envKeys: ["NOVITA_API_KEY"],
		docs: "https://novita.ai/docs",
	},
	{
		id: "siliconflow",
		label: "SiliconFlow",
		baseUrl: "https://api.siliconflow.cn/v1",
		envKeys: ["SILICONFLOW_API_KEY"],
		docs: "https://docs.siliconflow.cn",
	},
	{
		id: "moonshot",
		label: "Moonshot",
		baseUrl: "https://api.moonshot.cn/v1",
		envKeys: ["MOONSHOT_API_KEY"],
		docs: "https://platform.moonshot.cn/docs",
	},
	{
		id: "zhipu",
		label: "Zhipu (BigModel)",
		baseUrl: "https://open.bigmodel.cn/api/paas/v4",
		envKeys: ["ZHIPU_API_KEY"],
		docs: "https://open.bigmodel.cn/dev/api",
	},
	{
		id: "dashscope",
		label: "DashScope (Alibaba)",
		baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
		envKeys: ["DASHSCOPE_API_KEY"],
		docs: "https://dashscope.aliyuncs.com",
	},
	{
		id: "ark",
		label: "Volcengine Ark",
		baseUrl: "https://ark.cn-beijing.volces.com/api/v3",
		envKeys: ["ARK_API_KEY"],
		docs: "https://www.volcengine.com/docs/82379",
	},
	{
		id: "gemini",
		label: "Google Gemini",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
		envKeys: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
		docs: "https://ai.google.dev/gemini-api/docs/openai",
	},
	{
		id: "github",
		label: "GitHub Models",
		baseUrl: "https://models.inference.ai.azure.com",
		envKeys: ["GITHUB_TOKEN"],
		docs: "https://docs.github.com/en/github-models",
	},
	{
		id: "huggingface",
		label: "Hugging Face",
		baseUrl: "https://router.huggingface.co/v1",
		envKeys: ["HF_TOKEN", "HUGGINGFACE_TOKEN"],
		docs: "https://huggingface.co/docs/api-inference",
	},
	{
		id: "requesty",
		label: "Requesty",
		baseUrl: "https://router.requesty.ai/v1",
		envKeys: ["REQUESTY_API_KEY"],
		docs: "https://docs.requesty.ai",
	},
	{
		id: "opencode-go",
		label: "OpenCode Go",
		baseUrl: "https://opencode.ai/inference/go/openai/v1",
		envKeys: ["OPENCODE_API_KEY"],
		defaultModel: "deepseek-v4.1-flash",
		models: [
			"deepseek-v4.1-flash",
			"deepseek-v4-pro",
			"glm-5.3",
			"glm-5.3-flash",
			"grok-4.7",
			"gpt-5.6-luna",
			"gpt-6-luna",
			"claude-haiku-5-5",
			"kimi-k3",
			"kimi-k3.1-pro",
			"mimo-v2.6-flash",
			"mimo-v2.6-pro",
			"minimax-m3",
			"minimax-m3.1-flash",
			"minimax-m4",
			"qwen3.8-max",
			"qwen3.8-flash",
			"qwen3.7-plus",
			"qwen4-max",
			"gemini-4-argon",
			"glm-5.4",
			"longcat-2.5",
			"hy4",
			"hy4-flash",
			"step-5",
			"muse-ember-1.1",
			"deepseek-v4.1-flash-fast",
			"glm-5.3-fast",
			"kimi-k3.1-pro-fast",
			"iceman-contributor-free",
			"beam-contributor",
			"subq-savant-1.4-free",
		],
		sessionHeader: "x-opencode-session",
		docs: "https://opencode.ai/docs/console/go/",
	},
	{
		id: "openkodo",
		label: "OpenKodo",
		baseUrl: "https://api.openkodo.ai/v1",
		envKeys: ["INCEPTION_OPENKODO_API_KEY", "OPENKODO_API_KEY"],
		docs: "https://openkodo.ai",
	},
	// Local providers: never auto-selected from environment variables unless
	// explicitly chosen (config.provider / INCEPTION_PROVIDER / custom entry).
	{
		id: "ollama",
		label: "Ollama",
		baseUrl: "http://localhost:11434/v1",
		envKeys: ["OLLAMA_API_KEY"],
		apiKeyOptional: true,
		docs: "https://ollama.com",
	},
	{
		id: "lmstudio",
		label: "LM Studio",
		baseUrl: "http://localhost:1234/v1",
		envKeys: ["LMSTUDIO_API_KEY"],
		apiKeyOptional: true,
		docs: "https://lmstudio.ai",
	},
	{
		id: "llamacpp",
		label: "llama.cpp",
		baseUrl: "http://localhost:8080/v1",
		envKeys: [],
		apiKeyOptional: true,
		docs: "https://github.com/ggml-org/llama.cpp",
	},
	{
		id: "vllm",
		label: "vLLM",
		baseUrl: "http://localhost:8000/v1",
		envKeys: ["VLLM_API_KEY"],
		apiKeyOptional: true,
		docs: "https://docs.vllm.ai",
	},
];

export function getPreset(id: string): ProviderPreset | undefined {
	const clean = String(id ?? "").trim();
	if (!clean) return undefined;
	const exact = PROVIDER_PRESETS.find((p) => p.id === clean);
	if (exact) return exact;
	const lower = clean.toLowerCase();
	return PROVIDER_PRESETS.find((p) => p.id === lower);
}

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

function hostOf(url: string): string {
	let rest = String(url ?? "").trim();
	const schemeIdx = rest.indexOf("://");
	if (schemeIdx >= 0) rest = rest.slice(schemeIdx + 3);
	const end = rest.search(/[/?#]/);
	let authority = end >= 0 ? rest.slice(0, end) : rest;
	if (authority.startsWith("[")) {
		const close = authority.indexOf("]");
		if (close >= 0) authority = authority.slice(0, close + 1);
	} else {
		const firstColon = authority.indexOf(":");
		if (firstColon >= 0 && firstColon === authority.lastIndexOf(":")) authority = authority.slice(0, firstColon);
	}
	return authority.toLowerCase();
}

function isLocalHost(host: string): boolean {
	const h = host.toLowerCase();
	if (h === "localhost" || h.endsWith(".localhost")) return true;
	if (h === "0.0.0.0") return true;
	if (h === "[::1]" || h === "::1") return true;
	if (h.startsWith("127.")) return true;
	if (h.startsWith("10.")) return true;
	if (h.startsWith("192.168.")) return true;
	const m = /^172\.(\d+)\./.exec(h);
	if (m) {
		const second = Number.parseInt(m[1], 10);
		if (second >= 16 && second <= 31) return true;
	}
	return false;
}

export function normalizeBaseUrl(raw: string): string {
	let s = String(raw ?? "").trim();
	if (!s) return "";
	s = s.replace(/\/+$/, "");
	s = s.replace(/\/chat\/completions$/i, "");
	s = s.replace(/\/+$/, "");
	if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) {
		const host = hostOf(s);
		const local = isLocalHost(host);
		s = `${local ? "http" : "https"}://${s}`;
	}
	s = s.replace(/\/+$/, "");
	return s;
}

function isVersionSegment(seg: string): boolean {
	return /^v\d+[a-z0-9.]*$/i.test(seg);
}

function urlPath(normalized: string): string {
	const schemeIdx = normalized.indexOf("://");
	const rest = schemeIdx >= 0 ? normalized.slice(schemeIdx + 3) : normalized;
	const slash = rest.indexOf("/");
	return slash >= 0 ? rest.slice(slash) : "";
}

export function candidateBaseUrls(raw: string): string[] {
	const norm = normalizeBaseUrl(raw);
	if (!norm) return [];
	const path = urlPath(norm);
	const segments = path.split("/").filter(Boolean);
	const endsVersion = segments.length > 0 && isVersionSegment(segments[segments.length - 1]);
	const hasVersion = segments.some(isVersionSegment);
	const out: string[] = [];
	const push = (u: string) => {
		if (u && !out.includes(u)) out.push(u);
	};
	if (/\/(v\d+)$/i.test(path)) {
		// Already rooted at a version path (most commonly /v1): nothing to probe.
		push(norm);
		return out;
	}
	if (endsVersion) {
		// Explicit version-like path, keep it first.
		push(norm);
		return out;
	}
	if (hasVersion) {
		// e.g. /v1beta/openai or /v3/openai: try the given path, then a /v1 variant.
		push(norm);
		push(`${norm}/v1`);
		return out;
	}
	// Bare host or non-version path: normalized first, then OpenAI-style /v1.
	push(norm);
	push(`${norm}/v1`);
	return out;
}

function isLocalBaseUrl(url: string): boolean {
	return isLocalHost(hostOf(url));
}

// ---------------------------------------------------------------------------
// Model helpers
// ---------------------------------------------------------------------------

const NON_CHAT_TOKENS = [
	"embed",
	"whisper",
	"tts",
	"dall-e",
	"moderation",
	"realtime",
	"audio",
	"transcribe",
	"speech",
	"rerank",
	"guard",
	"image",
	"sora",
	"stable-diffusion",
	"flux",
];

export function isLikelyChatModel(id: string): boolean {
	const s = String(id ?? "").trim().toLowerCase();
	if (!s) return false;
	for (const tok of NON_CHAT_TOKENS) {
		if (s.includes(tok)) return false;
	}
	return true;
}

const AUTO_MODEL_PATTERNS: RegExp[] = [
	/gpt-4o(?!-mini)/i,
	/gpt-4\.1(?!-mini)/i,
	/deepseek-chat/i,
	/claude/i,
	/gemini.*flash/i,
	/chat/i,
	/gpt-4/i,
	/gpt-3\.5/i,
	/gemini/i,
	/qwen/i,
	/llama/i,
	/mistral|mixtral/i,
	/sonar/i,
	/o[34](?:-mini)?/i,
];

export function pickAutoModel(models: string[], preferred?: string[]): string | undefined {
	const list = (Array.isArray(models) ? models : [])
		.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
		.map((m) => m.trim());
	if (!list.length) return undefined;

	if (Array.isArray(preferred)) {
		for (const p of preferred) {
			if (typeof p !== "string" || !p.trim()) continue;
			const wanted = p.trim();
			const exact = list.find((m) => m === wanted);
			if (exact) return exact;
			const ci = list.find((m) => m.toLowerCase() === wanted.toLowerCase());
			if (ci) return ci;
		}
	}

	const chat = list.filter(isLikelyChatModel);
	const pool = chat.length ? chat : list;
	for (const re of AUTO_MODEL_PATTERNS) {
		const hit = pool.find((m) => re.test(m));
		if (hit) return hit;
	}
	return pool[0];
}

// ---------------------------------------------------------------------------
// Model cache
// ---------------------------------------------------------------------------

export interface ModelCacheEntry {
	baseUrl: string;
	models: string[];
	fetchedAt: number;
}

function cacheFilePath(): string {
	return getPaths().modelsCacheFile;
}

function sanitizeCacheEntry(raw: any): ModelCacheEntry | null {
	if (!raw || typeof raw !== "object") return null;
	if (typeof raw.baseUrl !== "string" || !raw.baseUrl.trim()) return null;
	if (!Array.isArray(raw.models)) return null;
	const models = raw.models
		.filter((m: any): m is string => typeof m === "string" && m.trim().length > 0)
		.map((m: string) => m.trim());
	if (!models.length) return null;
	const fetchedAt =
		typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : Date.now();
	return { baseUrl: raw.baseUrl, models, fetchedAt };
}

export function readModelCache(): Record<string, ModelCacheEntry> {
	const file = cacheFilePath();
	try {
		if (!existsSync(file)) return {};
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const out: Record<string, ModelCacheEntry> = {};
		for (const [key, value] of Object.entries<any>(parsed)) {
			const entry = sanitizeCacheEntry(value);
			if (entry) out[key] = entry;
		}
		return out;
	} catch {
		return {};
	}
}

function baseUrlsMatch(a: string, b: string): boolean {
	if (!a || !b) return false;
	if (a === b) return true;
	const na = normalizeBaseUrl(a);
	const nb = normalizeBaseUrl(b);
	if (!na || !nb) return false;
	if (na === nb) return true;
	const ca = candidateBaseUrls(a);
	const cb = candidateBaseUrls(b);
	return ca.some((u) => cb.includes(u));
}

function findCacheByBase(
	cache: Record<string, ModelCacheEntry>,
	baseUrl: string,
): { key: string; entry: ModelCacheEntry } | null {
	for (const [key, entry] of Object.entries(cache)) {
		if (baseUrlsMatch(entry.baseUrl, baseUrl)) return { key, entry };
	}
	return null;
}

export function getCachedModels(
	key: string,
	baseUrl?: string,
): { models: string[]; fetchedAt: number } | null {
	const cache = readModelCache();
	let entry: ModelCacheEntry | undefined = cache[key];
	if (!entry && baseUrl) {
		const match = findCacheByBase(cache, baseUrl);
		if (match) entry = match.entry;
	}
	if (!entry && baseUrl) {
		// Some callers use a synthetic key ("url:<base>"); try matching the key suffix too.
		const legacyKey = `url:${normalizeBaseUrl(baseUrl)}`;
		if (cache[legacyKey]) entry = cache[legacyKey];
	}
	if (!entry) return null;
	const models = entry.models.filter((m) => typeof m === "string" && m.trim().length > 0);
	if (!models.length) return null;
	return { models: [...models], fetchedAt: entry.fetchedAt };
}

export function setCachedModels(key: string, baseUrl: string, models: string[]): void {
	try {
		const cleanModels = Array.from(
			new Set(
				(Array.isArray(models) ? models : [])
					.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
					.map((m) => m.trim()),
			),
		);
		if (!key || !cleanModels.length) return;
		const file = cacheFilePath();
		const dir = dirname(file);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
		const cache = readModelCache();
		cache[key] = { baseUrl: normalizeBaseUrl(baseUrl), models: cleanModels, fetchedAt: Date.now() };
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
		renameSync(tmp, file);
	} catch {
		// Model cache is best-effort; never break provider resolution over it.
	}
}

// ---------------------------------------------------------------------------
// Auto-detection of models on a user-provided route
// ---------------------------------------------------------------------------

export interface DetectModelsResult {
	baseUrl: string;
	models: string[];
	tried: Array<{ url: string; ok: boolean; status?: number; error?: string }>;
}

function extractModelIds(payload: any): string[] {
	const out: string[] = [];
	const add = (v: any) => {
		if (typeof v === "string" && v.trim()) out.push(v.trim());
	};
	const addObjects = (arr: any[]) => {
		for (const item of arr) {
			if (typeof item === "string") add(item);
			else if (item && typeof item === "object") {
				if (typeof item.id === "string") add(item.id);
				else if (typeof item.name === "string") add(item.name);
			}
		}
	};
	if (Array.isArray(payload)) {
		addObjects(payload);
	} else if (payload && typeof payload === "object") {
		if (Array.isArray(payload.data)) addObjects(payload.data);
		if (Array.isArray(payload.models)) addObjects(payload.models);
	}
	const unique = Array.from(new Set(out));
	unique.sort((a, b) => {
		const la = a.toLowerCase();
		const lb = b.toLowerCase();
		if (la < lb) return -1;
		if (la > lb) return 1;
		return a < b ? -1 : a > b ? 1 : 0;
	});
	return unique;
}

export async function detectModels(opts: {
	baseUrl: string;
	apiKey?: string;
	apiKeyEnv?: string;
	headers?: Record<string, string>;
	timeoutMs?: number;
	signal?: AbortSignal;
}): Promise<DetectModelsResult> {
	const rawBase = String(opts?.baseUrl ?? "").trim();
	if (!rawBase) throw new Error("Base URL is required to detect models.");
	const candidates = candidateBaseUrls(rawBase);
	if (!candidates.length) throw new Error("Base URL is required to detect models.");

	const directKey = typeof opts.apiKey === "string" && opts.apiKey.trim() ? opts.apiKey.trim() : "";
	const envKey =
		opts.apiKeyEnv && typeof process.env[opts.apiKeyEnv] === "string"
			? String(process.env[opts.apiKeyEnv]).trim()
			: "";
	const apiKey = directKey || envKey;
	const timeoutMs =
		typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
			? opts.timeoutMs
			: 12000;

	const tried: DetectModelsResult["tried"] = [];

	for (const candidate of candidates) {
		const url = `${candidate}/models`;
		const headers: Record<string, string> = {
			Accept: "application/json",
			"User-Agent": `inception/${VERSION}`,
		};
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		if (opts.headers && typeof opts.headers === "object") {
			for (const [k, v] of Object.entries(opts.headers)) {
				if (k && typeof v === "string") headers[k] = v;
			}
		}

		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combined = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
		try {
			const res = await fetch(url, { method: "GET", headers, signal: combined });
			if (!res.ok) {
				tried.push({ url, ok: false, status: res.status });
				continue;
			}
			let payload: any;
			try {
				payload = await res.json();
			} catch {
				tried.push({ url, ok: false, status: res.status, error: "invalid JSON response" });
				continue;
			}
			const models = extractModelIds(payload);
			if (!models.length) {
				tried.push({ url, ok: false, status: res.status, error: "no models returned" });
				continue;
			}
			tried.push({ url, ok: true, status: res.status });
			return { baseUrl: candidate, models, tried };
		} catch (err: any) {
			const name = err?.name;
			let message: string;
			if (name === "TimeoutError" || name === "AbortError" || combined.aborted) {
				message = opts.signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`;
				if (err?.message && !/abort|timeout/i.test(err.message)) message = `${message}: ${err.message}`;
			} else {
				message = err?.message ? String(err.message) : String(err);
			}
			tried.push({ url, ok: false, error: message });
		}
	}

	const summary = tried
		.map((t) => {
			if (t.ok) return `${t.url} (ok)`;
			if (t.status !== undefined) return `${t.url} (HTTP ${t.status}${t.error ? `: ${t.error}` : ""})`;
			return `${t.url} (${t.error ?? "failed"})`;
		})
		.join("; ");
	throw new Error(`Could not detect models: ${summary}`);
}

// ---------------------------------------------------------------------------
// Named provider resolution
// ---------------------------------------------------------------------------

function firstNonEmpty(...values: unknown[]): string {
	for (const v of values) {
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return "";
}

function slugEnvKeys(name: string): string[] {
	const slug = String(name ?? "")
		.replace(/[^A-Za-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
	if (!slug) return [];
	return [`INCEPTION_${slug}_API_KEY`, `${slug}_API_KEY`];
}

function mergeHeaders(
	a?: Record<string, string>,
	b?: Record<string, string>,
): Record<string, string> | undefined {
	const out: Record<string, string> = {};
	for (const src of [a, b]) {
		if (!src || typeof src !== "object") continue;
		for (const [k, v] of Object.entries(src)) {
			if (k && typeof v === "string") out[k] = v;
		}
	}
	return Object.keys(out).length ? out : undefined;
}

function resolveKeyFor(
	name: string,
	preset: ProviderPreset | undefined,
	entry: CustomProviderConfig | undefined,
): { apiKey: string; keySource: string } {
	const env = process.env;

	// 1. Inline apiKey from config.
	const inline = firstNonEmpty(entry?.apiKey);
	if (inline) return { apiKey: inline, keySource: "config" };

	// 2. Explicit apiKeyEnv.
	const envVar = firstNonEmpty(entry?.apiKeyEnv);
	if (envVar) {
		const v = firstNonEmpty(env[envVar]);
		if (v) return { apiKey: v, keySource: `env:${envVar}` };
	}

	// 3. Derived env vars from the provider name.
	for (const key of slugEnvKeys(name)) {
		const v = firstNonEmpty(env[key]);
		if (v) return { apiKey: v, keySource: `env:${key}` };
	}

	// 4. Preset declared env vars (also for overrides named after a preset).
	if (preset) {
		for (const key of preset.envKeys) {
			const v = firstNonEmpty(env[key]);
			if (v) return { apiKey: v, keySource: `env:${key}` };
		}
	}

	if (preset?.apiKeyOptional) return { apiKey: "", keySource: "optional" };
	return { apiKey: "", keySource: "none" };
}

interface ResolvedNamed {
	name: string;
	kind: "builtin" | "custom";
	baseUrl: string;
	apiKey: string;
	keySource: string;
	headers?: Record<string, string>;
	model: string;
	models: string[];
	preset?: ProviderPreset;
	entry?: CustomProviderConfig;
}

function resolveNamedRaw(name: string, cfg: InceptionConfig): ResolvedNamed {
	const clean = String(name ?? "").trim();
	const preset = getPreset(clean);
	const entry = cfg.providers?.[clean];
	if (!preset && !entry) {
		throw new Error(
			`Unknown provider "${clean}". Add it with "inception providers add ${clean} --url <api-route>", or pick a built-in with "inception providers use <name>" (see "inception providers list").`,
		);
	}
	const canonical = preset ? preset.id : clean;
	const baseRaw = firstNonEmpty(entry?.baseUrl) || preset?.baseUrl || "";
	if (!baseRaw) {
		throw new Error(
			`Provider "${clean}" has no base URL. Set one with "inception providers add ${clean} --url <api-route>".`,
		);
	}
	const baseUrl = normalizeBaseUrl(baseRaw);
	const key = resolveKeyFor(clean, preset, entry);
	const headers = mergeHeaders(preset?.headers, entry?.headers);
	const cached = getCachedModels(canonical, baseUrl);
	const entryModels = Array.isArray(entry?.models)
		? entry!.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
		: [];
	const models = entryModels.length
		? Array.from(new Set(entryModels))
		: cached?.models.length
			? [...cached.models]
			: preset?.models
				? [...preset.models]
				: [];
	const model =
		firstNonEmpty(entry?.model) ||
		preset?.defaultModel ||
		entryModels[0] ||
		preset?.models?.[0] ||
		cached?.models[0] ||
		"";
	return {
		name: canonical,
		kind: preset ? "builtin" : "custom",
		baseUrl,
		apiKey: key.apiKey,
		keySource: key.keySource,
		headers,
		model,
		models,
		preset,
		entry,
	};
}

function assertKey(res: { name: string; apiKey: string; preset?: ProviderPreset }): void {
	const preset = res.preset;
	if (res.apiKey || !preset || preset.apiKeyOptional) return;
	const envList = preset.envKeys.length ? preset.envKeys.join(" or ") : "the provider's API key environment variable";
	throw new Error(
		`No API key found for provider "${res.name}". Set ${envList}, or run "inception providers use ${res.name} --key <key>".`,
	);
}

export function resolveNamedProvider(
	name: string,
	config?: InceptionConfig,
): {
	name: string;
	kind: "builtin" | "custom";
	baseUrl: string;
	apiKey: string;
	keySource: string;
	headers?: Record<string, string>;
	model: string;
	models: string[];
	preset?: ProviderPreset;
	entry?: CustomProviderConfig;
} {
	const cfg = config ?? loadConfig();
	const r = resolveNamedRaw(name, cfg);
	assertKey(r);
	return {
		name: r.name,
		kind: r.kind,
		baseUrl: r.baseUrl,
		apiKey: r.apiKey,
		keySource: r.keySource,
		headers: r.headers,
		model: r.model,
		models: r.models,
		preset: r.preset,
		entry: r.entry,
	};
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

export interface ProviderResolution {
	name: string;
	kind: "builtin" | "custom" | "legacy" | "pi" | "openkodo";
	baseUrl: string;
	apiKey: string;
	model: string;
	headers?: Record<string, string>;
	source: string;
	keySource: string;
	models: string[];
	maxTokens?: number;
}

function readJson(path: string): any | null {
	try {
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

export function resolveProviderDetailed(
	config?: InceptionConfig,
	opts?: { requireModel?: boolean },
): ProviderResolution {
	const cfg = config ?? loadConfig();
	const env = process.env;
	const requireModel = opts?.requireModel !== false;

	const envModel = firstNonEmpty(env.INCEPTION_MODEL, env.OPENAI_MODEL);
	const envBaseOverride = firstNonEmpty(env.INCEPTION_BASE_URL);
	const envKeyOverride = firstNonEmpty(env.INCEPTION_API_KEY);
	const cfgModel = firstNonEmpty(cfg.model);

	const finalize = (res: ProviderResolution): ProviderResolution => {
		if (!res.model && requireModel) {
			throw new Error(
				`No model configured for provider "${res.name}". Set INCEPTION_MODEL, run "inception model <id>", or run "inception models" to list available models.`,
			);
		}
		return res;
	};

	const namedWithEnvOverrides = (r: ResolvedNamed, source: string): ProviderResolution => {
		const baseUrl = envBaseOverride ? normalizeBaseUrl(envBaseOverride) : r.baseUrl;
		let apiKey = r.apiKey;
		let keySource = r.keySource;
		if (envKeyOverride) {
			apiKey = envKeyOverride;
			keySource = "env:INCEPTION_API_KEY";
		}
		assertKey({ name: r.name, apiKey, preset: r.preset });
		const model = envModel || cfgModel || r.model;
		return {
			name: r.name,
			kind: r.kind,
			baseUrl,
			apiKey,
			model,
			headers: r.headers,
			source,
			keySource,
			models: r.models,
			maxTokens: cfg.maxTokens,
		};
	};

	// 1. INCEPTION_PROVIDER env -> named provider (env fields override).
	const envProvider = firstNonEmpty(env.INCEPTION_PROVIDER);
	if (envProvider) {
		const r = resolveNamedRaw(envProvider, cfg);
		return finalize(namedWithEnvOverrides(r, "environment"));
	}

	// 2. config.provider -> named provider (env overrides still apply).
	const cfgProvider = firstNonEmpty(cfg.provider);
	if (cfgProvider) {
		const r = resolveNamedRaw(cfgProvider, cfg);
		return finalize(namedWithEnvOverrides(r, "config"));
	}

	// 3. Legacy direct route.
	const envBase = firstNonEmpty(env.INCEPTION_BASE_URL, env.OPENAI_BASE_URL);
	const cfgBase = firstNonEmpty(cfg.baseUrl);
	if (envBase || cfgBase) {
		const baseRaw = envBase || cfgBase;
		const baseUrl = normalizeBaseUrl(baseRaw);
		const keyInception = firstNonEmpty(env.INCEPTION_API_KEY);
		const keyOpenai = firstNonEmpty(env.OPENAI_API_KEY);
		const cfgKey = firstNonEmpty(cfg.apiKey);
		let apiKey = "";
		let keySource = "none";
		if (keyInception) {
			apiKey = keyInception;
			keySource = "env:INCEPTION_API_KEY";
		} else if (keyOpenai) {
			apiKey = keyOpenai;
			keySource = "env:OPENAI_API_KEY";
		} else if (cfgKey) {
			apiKey = cfgKey;
			keySource = "config";
		}
		const local = isLocalBaseUrl(baseUrl);
		if (!apiKey && !(envBase && local)) {
			throw new Error(
				`No API key found for the configured base URL ${baseUrl}. Set INCEPTION_API_KEY or OPENAI_API_KEY, or add an apiKey in ${getPaths().configFile}.`,
			);
		}
		const model = envModel || cfgModel;
		const source = envBase ? "environment" : "config";
		return finalize({
			name: "legacy",
			kind: "legacy",
			baseUrl,
			apiKey,
			model,
			source,
			keySource,
			models: model ? [model] : [],
			maxTokens: cfg.maxTokens,
		});
	}

	// 4. Auto-select first hosted preset with an env key present.
	for (const preset of PROVIDER_PRESETS) {
		if (isLocalBaseUrl(preset.baseUrl)) continue;
		if (!preset.envKeys.some((k) => firstNonEmpty(env[k]))) continue;
		const r = resolveNamedRaw(preset.id, cfg);
		return finalize(namedWithEnvOverrides(r, "environment"));
	}

	// 5. Auto-select first configured custom provider / preset override.
	const providerEntries = Object.entries(cfg.providers ?? {});
	for (const [name, entry] of providerEntries) {
		if (!entry || typeof entry !== "object") continue;
		const preset = getPreset(name);
		const hasBase = Boolean(firstNonEmpty(entry.baseUrl) || preset?.baseUrl);
		if (!hasBase) continue;
		let r: ResolvedNamed;
		try {
			r = resolveNamedRaw(name, cfg);
		} catch {
			continue;
		}
		// A builtin override without a key (and not optional) is not usable yet.
		if (!r.apiKey && preset && !preset.apiKeyOptional) continue;
		const cached = getCachedModels(r.name, r.baseUrl);
		const entryModels = Array.isArray(entry.models)
			? entry.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
			: [];
		const model =
			envModel ||
			firstNonEmpty(entry.model) ||
			cfgModel ||
			entryModels[0] ||
			cached?.models[0] ||
			r.model ||
			"";
		return finalize({
			name: r.name,
			kind: r.kind,
			baseUrl: r.baseUrl,
			apiKey: r.apiKey,
			model,
			headers: r.headers,
			source: "config",
			keySource: r.keySource,
			models: r.models,
			maxTokens: cfg.maxTokens,
		});
	}

	// 6. ~/.pi/agent/models.json fallback.
	const pi = readJson(join(homedir(), ".pi", "agent", "models.json"));
	if (pi?.providers && typeof pi.providers === "object") {
		for (const [pname, prov] of Object.entries<any>(pi.providers)) {
			if (!prov || typeof prov !== "object") continue;
			const pBase = firstNonEmpty(prov.baseUrl);
			const pKey = firstNonEmpty(prov.apiKey);
			if (!pBase || !pKey) continue;
			const modelsArr = Array.isArray(prov.models) ? prov.models : [];
			const ids: string[] = [];
			for (const m of modelsArr) {
				if (typeof m === "string" && m.trim()) ids.push(m.trim());
				else if (m && typeof m === "object") {
					const mid = firstNonEmpty(m.id, m.name);
					if (mid) ids.push(mid);
				}
			}
			const firstEntry = modelsArr[0];
			const firstModel =
				typeof firstEntry === "string"
					? firstEntry.trim()
					: firstEntry && typeof firstEntry === "object"
						? firstNonEmpty(firstEntry.id, firstEntry.name)
						: "";
			const model = firstNonEmpty(env.INCEPTION_MODEL, cfg.model) || firstModel || ids[0] || "";
			const maxTokens =
				cfg.maxTokens ??
				(typeof firstEntry?.maxTokens === "number" && Number.isFinite(firstEntry.maxTokens)
					? firstEntry.maxTokens
					: undefined);
			return finalize({
				name: pname,
				kind: "pi",
				baseUrl: normalizeBaseUrl(pBase),
				apiKey: pKey,
				model,
				source: `pi:${pname}`,
				keySource: "config",
				models: Array.from(new Set(ids)),
				maxTokens,
			});
		}
	}

	// 7. ~/.config/openkodo/config.json fallback.
	const kodo = readJson(join(homedir(), ".config", "openkodo", "config.json"));
	if (kodo && typeof kodo === "object") {
		const kBase = firstNonEmpty(kodo.base_url);
		const kKey = firstNonEmpty(kodo.api_key);
		if (kBase && kKey) {
			const baseUrl = normalizeBaseUrl(/\/v1$/i.test(kBase) ? kBase : `${kBase.replace(/\/+$/, "")}/v1`);
			const defaultKodoModel = "deepseek-v4.1-flash-1214";
			const model = firstNonEmpty(env.INCEPTION_MODEL, cfg.model) || defaultKodoModel;
			return finalize({
				name: "openkodo",
				kind: "openkodo",
				baseUrl,
				apiKey: kKey,
				model,
				source: "openkodo",
				keySource: "config",
				models: [defaultKodoModel],
				maxTokens: cfg.maxTokens,
			});
		}
	}

	// 8. Nothing configured.
	throw new Error(
		"No LLM provider configured. Add one with \"inception providers add <name> --url <api-route>\", " +
			"select a built-in with \"inception providers use <name>\" (see \"inception providers list\"), " +
			`or set INCEPTION_BASE_URL/INCEPTION_API_KEY/INCEPTION_MODEL (or write them to ${getPaths().configFile}).`,
	);
}

export function resolveProvider(config?: InceptionConfig): ProviderConfig {
	const r = resolveProviderDetailed(config);
	return {
		baseUrl: r.baseUrl,
		apiKey: r.apiKey,
		model: r.model,
		maxTokens: r.maxTokens,
		source: r.source,
		provider: r.name,
		headers: r.headers,
	};
}

export async function resolveProviderAsync(config?: InceptionConfig): Promise<ProviderResolution> {
	const cfg = config ?? loadConfig();
	const selection = resolveProviderDetailed(cfg, { requireModel: false });

	if (selection.model) {
		if (selection.kind === "builtin" || selection.kind === "custom") {
			try {
				saveConfig({ provider: selection.name, model: selection.model });
			} catch {
				// Best-effort persistence; resolution still works for this call.
			}
		}
		return selection;
	}

	let det: DetectModelsResult;
	try {
		det = await detectModels({
			baseUrl: selection.baseUrl,
			apiKey: selection.apiKey,
			headers: selection.headers,
		});
	} catch (err: any) {
		throw new Error(
			`Could not auto-detect a model for provider "${selection.name}" at ${selection.baseUrl}: ${err?.message ?? err}. ` +
				`Pass an explicit model with "inception model <id>" or "inception providers use ${selection.name} --model <id>".`,
		);
	}

	const picked = pickAutoModel(det.models) ?? det.models[0] ?? "";
	if (!picked) {
		throw new Error(
			`Could not auto-detect a model for provider "${selection.name}" at ${selection.baseUrl}. ` +
				`Pass an explicit model with "inception model <id>" or "inception providers use ${selection.name} --model <id>".`,
		);
	}

	const updated: ProviderResolution = {
		...selection,
		baseUrl: det.baseUrl,
		model: picked,
		models: det.models,
	};
	setCachedModels(selection.name, det.baseUrl, det.models);

	if (selection.kind === "builtin" || selection.kind === "custom") {
		const patch: Partial<InceptionConfig> = { provider: selection.name, model: picked };
		if (selection.kind === "custom" && det.baseUrl !== selection.baseUrl) {
			try {
				const current = loadConfig();
				const entry = current.providers?.[selection.name];
				if (entry) {
					patch.providers = {
						...(current.providers ?? {}),
						[selection.name]: { ...entry, baseUrl: det.baseUrl },
					};
				}
			} catch {
				// ignore
			}
		}
		try {
			saveConfig(patch);
		} catch {
			// Best-effort persistence.
		}
	}

	return updated;
}

// ---------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------

export function listProviders(config?: InceptionConfig): {
	active: ActiveProviderInfo | null;
	providers: ProviderInfo[];
} {
	const cfg = config ?? loadConfig();

	let activeInfo: ActiveProviderInfo | null = null;
	let activeName = "";
	try {
		const r = resolveProviderDetailed(cfg, { requireModel: false });
		activeInfo = {
			provider: r.name,
			model: r.model,
			baseUrl: r.baseUrl,
			source: r.source,
			keySource: r.keySource,
		};
		activeName = r.name.toLowerCase();
	} catch {
		activeInfo = null;
	}

	const cache = readModelCache();
	const providers: ProviderInfo[] = [];

	for (const preset of PROVIDER_PRESETS) {
		const entry = cfg.providers?.[preset.id];
		const baseUrl = normalizeBaseUrl(firstNonEmpty(entry?.baseUrl) || preset.baseUrl);
		const key = resolveKeyFor(preset.id, preset, entry);
		const cached = cache[preset.id] ?? findCacheByBase(cache, baseUrl)?.entry;
		const entryModels = Array.isArray(entry?.models)
			? entry!.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
			: [];
		const models = entryModels.length
			? Array.from(new Set(entryModels))
			: cached?.models.length
				? [...cached.models]
				: preset.models
					? [...preset.models]
					: [];
		const configured = Boolean((baseUrl && (key.apiKey || preset.apiKeyOptional)) || entry);
		const defaultModel = firstNonEmpty(entry?.model) || preset.defaultModel || undefined;
		const info: ProviderInfo = {
			name: preset.id,
			kind: "builtin",
			baseUrl,
			configured,
			keySource: key.keySource,
			envKeys: [...preset.envKeys],
			defaultModel,
			models,
			active: activeName === preset.id.toLowerCase(),
			docs: preset.docs,
			label: firstNonEmpty(entry?.label) || preset.label,
		};
		if (cached) {
			info.cachedModels = [...cached.models];
			info.fetchedAt = cached.fetchedAt;
		}
		providers.push(info);
	}

	for (const [name, entry] of Object.entries(cfg.providers ?? {})) {
		if (!entry || typeof entry !== "object") continue;
		if (getPreset(name)) continue; // already merged into the builtin entry
		const baseUrl = normalizeBaseUrl(firstNonEmpty(entry.baseUrl));
		const key = resolveKeyFor(name, undefined, entry);
		const cached = cache[name] ?? (baseUrl ? findCacheByBase(cache, baseUrl)?.entry : undefined);
		const entryModels = Array.isArray(entry.models)
			? entry.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0).map((m) => m.trim())
			: [];
		const models = entryModels.length
			? Array.from(new Set(entryModels))
			: cached?.models.length
				? [...cached.models]
				: [];
		const configured = Boolean((baseUrl && key.apiKey) || entry);
		const envKeys = Array.from(
			new Set([...(firstNonEmpty(entry.apiKeyEnv) ? [firstNonEmpty(entry.apiKeyEnv)] : []), ...slugEnvKeys(name)]),
		);
		const info: ProviderInfo = {
			name,
			kind: "custom",
			baseUrl,
			configured,
			keySource: key.keySource,
			envKeys,
			defaultModel: firstNonEmpty(entry.model) || undefined,
			models,
			active: activeName === name.toLowerCase(),
			label: entry.label,
		};
		if (cached) {
			info.cachedModels = [...cached.models];
			info.fetchedAt = cached.fetchedAt;
		}
		providers.push(info);
	}

	return { active: activeInfo, providers };
}
