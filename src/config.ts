/**
 * Configuration, paths and provider resolution for INCEPTION.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWriteFile } from "./fsutil";
import type { InceptionConfig, ProviderConfig } from "./types";

export const DEFAULT_MAX_AGENTS = 20;

/**
 * Default ceiling on LLM steps per agent run. ZERO MEANS UNLIMITED.
 *
 * There is no default cap any more: an agent's run loop keeps going until the
 * model answers without a tool call (the natural end of a run), the run is
 * aborted, or the daemon shuts down. The old `= 80` truncated long but
 * perfectly healthy runs mid-task — the agent was told "Reached max steps (80)
 * for this run; ending turn." and simply stopped while it was still working.
 *
 * `maxSteps` in config.json still works as an explicit opt-in ceiling; `0`,
 * absent, negative or unparseable all mean unlimited.
 */
export const DEFAULT_MAX_STEPS = 0;

/**
 * `graphics` config key: terminal pixel graphics (sixel / kitty / iTerm2) for
 * the TUI agent map.
 *
 *   "off"   never emit graphics — plain text only
 *   "force" emit graphics regardless of what the terminal advertises
 *   "auto"  (the default when the key is absent) believe the capability probe
 *
 * Written either as one of those three words or, for convenience, as a JSON
 * boolean (`true` = "force", `false` = "off"). Anything else is treated as
 * absent, i.e. "auto".
 *
 * PRECEDENCE: env > config > auto. The `INCEPTION_GRAPHICS` environment
 * variable (see `graphicsEnabled` in ./graphics) wins over this key; the key
 * wins over the "auto" probe. So `graphics: false` does NOT beat an explicit
 * `INCEPTION_GRAPHICS=1` in the environment, and `INCEPTION_GRAPHICS=0` turns
 * graphics off even when the config file says `graphics: "force"`.
 */
export type GraphicsSetting = "off" | "force" | "auto";

/** Normalise the `graphics` config value; anything unrecognised → "auto". */
export function configGraphicsMode(value: unknown): GraphicsSetting {
	if (value === true) return "force";
	if (value === false) return "off";
	const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
	if (raw === "off" || raw === "no" || raw === "none" || raw === "false" || raw === "0") return "off";
	if (raw === "force" || raw === "on" || raw === "yes" || raw === "true" || raw === "1") return "force";
	return "auto";
}

/**
 * Read the raw `graphics` value out of config.json, or undefined when it is
 * absent or the config cannot be read.
 *
 * The key is intentionally NOT declared on `InceptionConfig` in ./types: it is
 * an optional, self-describing string/boolean consumed only here and by the
 * TUI's graphics probe, and `loadConfig()`'s `{ ...raw }` spread already
 * round-trips unknown keys through saveConfig untouched. Same approach as the
 * existing `contextLimit` key: one narrow cast, at the point of use, instead of
 * widening the shared config type.
 */
export function readGraphicsConfig(): unknown {
	try {
		return (loadConfig() as unknown as { graphics?: unknown }).graphics;
	} catch {
		return undefined;
	}
}

/**
 * Read the raw `keepAwake` value out of config.json, or undefined when it is
 * absent or the config cannot be read.
 *
 * Keep-awake (the TUI holding off Windows idle sleep / display blanking) is ON
 * by default; this key, and the `INCEPTION_KEEP_AWAKE` environment variable,
 * exist only to turn it off. PRECEDENCE: env > config > default ON — see
 * `resolveKeepAwake` in ./keepawake. The value may be a JSON boolean or one of
 * the same words the env var accepts ("off"/"no"/"none"/"false"/"0",
 * "on"/"yes"/"true"/"1"); anything unrecognised means "absent", i.e. default ON.
 *
 * Like `graphics` above, the key is intentionally NOT declared on
 * `InceptionConfig` in ./types: one narrow cast at the point of use, and
 * `loadConfig()`'s `{ ...raw }` spread round-trips it through saveConfig
 * untouched.
 */
export function readKeepAwakeConfig(): unknown {
	try {
		return (loadConfig() as unknown as { keepAwake?: unknown }).keepAwake;
	} catch {
		return undefined;
	}
}

export interface InceptionPaths {
	home: string;
	configFile: string;
	socketFile: string;
	/** Discovery file describing the daemon endpoint (unix socket or loopback TCP). */
	endpointFile: string;
	pidFile: string;
	logFile: string;
	modelsCacheFile: string;
	sessionsDir: string;
	skillsDir: string;
	toolsDir: string;
	promptsDir: string;
}

/** Expand a leading `~`, `~/...`, or `~\...` using the current user's home directory. */
export function expandHomePath(p: string): string {
	const raw = String(p ?? "").trim();
	if (!raw) return raw;
	if (raw === "~") return homedir();
	if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
	return raw;
}

export function getHome(): string {
	const override = process.env.INCEPTION_HOME;
	if (override && override.trim()) return expandHomePath(override.trim());
	return join(homedir(), ".inception");
}

export function getPaths(): InceptionPaths {
	const home = getHome();
	return {
		home,
		configFile: join(home, "config.json"),
		socketFile: join(home, "daemon.sock"),
		endpointFile: join(home, "daemon.json"),
		pidFile: join(home, "daemon.pid"),
		logFile: join(home, "daemon.log"),
		modelsCacheFile: join(home, "models-cache.json"),
		sessionsDir: join(home, "sessions"),
		skillsDir: join(home, "skills"),
		toolsDir: join(home, "tools"),
		promptsDir: join(home, "prompts"),
	};
}

export function ensureDirs(): InceptionPaths {
	const paths = getPaths();
	for (const dir of [paths.home, paths.sessionsDir, paths.skillsDir, paths.toolsDir, paths.promptsDir]) {
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	}
	return paths;
}

function envInt(name: string): number | undefined {
	const raw = process.env[name];
	if (raw === undefined || raw.trim() === "") return undefined;
	const n = Number.parseInt(raw, 10);
	if (!Number.isFinite(n)) return undefined;
	return n;
}

export function defaultMaxAgents(): number {
	const fromEnv = envInt("INCEPTION_MAX_AGENTS");
	if (fromEnv !== undefined && fromEnv >= 0) return fromEnv;
	return DEFAULT_MAX_AGENTS;
}

/**
 * Load config.json, filling in defaults for the keys we interpret (`maxAgents`).
 *
 * Every other key is passed through UNTOUCHED by the `{ ...raw, maxAgents }`
 * spread below, so scalar keys we do not interpret — including `theme` (the
 * active TUI colour theme id, declared on InceptionConfig in ./types as a plain
 * `string`) — round-trip loadConfig -> saveConfig (also a spread) with no code
 * here. `theme` is deliberately NOT imported/validated from ./theme: a bad id is
 * harmless because `getTheme(id)` already falls back to the default, and
 * importing ./theme here would risk a config <-> theme cycle for no gain.
 */
export function loadConfig(): InceptionConfig {
	const paths = getPaths();
	let raw: Partial<InceptionConfig> = {};
	try {
		if (existsSync(paths.configFile)) {
			const parsed = JSON.parse(readFileSync(paths.configFile, "utf8"));
			if (parsed && typeof parsed === "object") raw = parsed as Partial<InceptionConfig>;
		}
	} catch {
		// Corrupt config: fall back to defaults rather than crashing the daemon.
		raw = {};
	}

	const maxAgents =
		typeof raw.maxAgents === "number" && Number.isFinite(raw.maxAgents) && raw.maxAgents >= 0
			? Math.floor(raw.maxAgents)
			: defaultMaxAgents();

	const cfg: InceptionConfig = { ...raw, maxAgents };
	return cfg;
}

export function saveConfig(patch: Partial<InceptionConfig>): InceptionConfig {
	const paths = ensureDirs();
	const current = loadConfig();
	const next: InceptionConfig = { ...current, ...patch };
	if (typeof next.maxAgents !== "number" || !Number.isFinite(next.maxAgents) || next.maxAgents < 0) {
		next.maxAgents = current.maxAgents;
	} else {
		next.maxAgents = Math.floor(next.maxAgents);
	}
	atomicWriteFile(paths.configFile, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
	return next;
}

function readJson(path: string): any | null {
	try {
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

function normalizeBaseUrl(url: string): string {
	let clean = url.trim().replace(/\/+$/, "");
	if (!/\/v\d+$/.test(clean) && !clean.includes("/chat/completions")) {
		// Leave as-is; most OpenAI-compatible URLs already include /v1.
	}
	return clean;
}

/**
 * Resolve the LLM provider.
 *
 * Priority:
 *  1. INCEPTION_BASE_URL / INCEPTION_API_KEY / INCEPTION_MODEL env vars
 *  2. INCEPTION_HOME/config.json fields
 *  3. OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL env vars
 *  4. ~/.pi/agent/models.json (first provider with an apiKey)
 *  5. ~/.config/openkodo/config.json
 */
export function resolveProvider(config?: InceptionConfig): ProviderConfig {
	const cfg = config ?? loadConfig();
	const env = process.env;

	const envBase = env.INCEPTION_BASE_URL || env.OPENAI_BASE_URL;
	const envKey = env.INCEPTION_API_KEY || env.OPENAI_API_KEY;
	const envModel = env.INCEPTION_MODEL || env.OPENAI_MODEL;

	// 1 + 2 + 3 merged: env wins over config file, config file wins over OPENAI_* env.
	let baseUrl = envBase || cfg.baseUrl || "";
	let apiKey = envKey || cfg.apiKey || "";
	let model = envModel || cfg.model || "";
	let maxTokens = cfg.maxTokens;
	let source = baseUrl || apiKey || model ? (envBase || envKey || envModel ? "environment" : "config") : "";

	// Some setups only set the key in env and expect the provider from config, or vice versa.
	if ((!baseUrl || !apiKey) && cfg.baseUrl && cfg.apiKey) {
		baseUrl = baseUrl || cfg.baseUrl;
		apiKey = apiKey || cfg.apiKey;
		source = source || "config";
	}

	if (!baseUrl || !apiKey) {
		// 4. Pi models.json
		const piModels = readJson(join(homedir(), ".pi", "agent", "models.json"));
		const providers = piModels?.providers;
		if (providers && typeof providers === "object") {
			for (const [name, prov] of Object.entries<any>(providers)) {
				if (!prov || typeof prov !== "object") continue;
				const pBase = typeof prov.baseUrl === "string" ? prov.baseUrl : "";
				const pKey = typeof prov.apiKey === "string" ? prov.apiKey : "";
				if (!pBase || !pKey) continue;
				const models = Array.isArray(prov.models) ? prov.models : [];
				const firstModel = models[0]?.id ?? "";
				baseUrl = baseUrl || pBase;
				apiKey = apiKey || pKey;
				model = model || firstModel;
				if (!maxTokens && typeof models[0]?.maxTokens === "number") maxTokens = models[0].maxTokens;
				source = source || `pi:${name}`;
				break;
			}
		}
	}

	if (!baseUrl || !apiKey) {
		// 5. OpenKodo config
		const kodo = readJson(join(homedir(), ".config", "openkodo", "config.json"));
		if (kodo && typeof kodo.base_url === "string" && typeof kodo.api_key === "string") {
			baseUrl = baseUrl || `${kodo.base_url.replace(/\/+$/, "")}/v1`;
			apiKey = apiKey || kodo.api_key;
			source = source || "openkodo";
		}
	}

	if (!baseUrl || !apiKey) {
		throw new Error(
			"No LLM provider configured. Set INCEPTION_BASE_URL and INCEPTION_API_KEY (and optionally INCEPTION_MODEL), " +
				`or write them to ${getPaths().configFile}, or configure ~/.pi/agent/models.json.`,
		);
	}

	if (!model) {
		throw new Error(
			"No model configured. Set INCEPTION_MODEL or add a model to the provider in ~/.pi/agent/models.json.",
		);
	}

	return {
		baseUrl: normalizeBaseUrl(baseUrl),
		apiKey,
		model,
		maxTokens,
		source: source || "unknown",
	};
}

/** True when a provider can be resolved (used for friendly startup errors). */
export function hasProvider(): boolean {
	try {
		resolveProvider();
		return true;
	} catch {
		return false;
	}
}

export function resolveChatEndpoint(baseUrl: string): string {
	const clean = baseUrl.replace(/\/+$/, "");
	if (clean.endsWith("/chat/completions")) return clean;
	return `${clean}/chat/completions`;
}
