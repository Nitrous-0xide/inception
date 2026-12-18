/**
 * Library: default agent prompt MD files, skills (`skills/<slug>/SKILL.md`)
 * and custom tools (`tools/<slug>.json` + executable script).
 *
 * All paths are rooted at the INCEPTION home directory:
 *   - constructor home argument wins, otherwise `getHome()` (honors INCEPTION_HOME).
 */

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getHome } from "./config";
import { atomicWriteFile, isWindowsUnsafeName } from "./fsutil";
import type { ChatToolDef, LibraryTool, LibraryToolMeta, SkillMeta } from "./types";
import { DEFAULT_PROMPTS, PROMPT_FILES, type AgentPromptFile } from "./prompts";

export { DEFAULT_PROMPTS, PROMPT_FILES, promptFileForLayer, composeSystemPrompt } from "./prompts";
export type { AgentPromptFile, ComposeSystemPromptArgs } from "./prompts";

export const TOOL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_-]{0,47}$/;

export type ToolInterpreter = "bash" | "python" | "node" | "powershell";

const INTERPRETER_EXT: Record<ToolInterpreter, string> = {
	bash: ".sh",
	python: ".py",
	node: ".js",
	powershell: ".ps1",
};

const INTERPRETER_SHEBANG: Record<ToolInterpreter, string> = {
	bash: "#!/usr/bin/env bash",
	python: "#!/usr/bin/env python3",
	node: "#!/usr/bin/env node",
	powershell: "# INCEPTION custom tool (PowerShell)\n[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n$OutputEncoding = [Console]::OutputEncoding",
};

/** Slug used for tool files: tool names already match a safe charset, so lowercase them. */
const TOOL_SLUG_RE = /^[a-z_][a-z0-9_-]{0,47}$/;
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** Lowercase, hyphen-separated, filesystem-safe slug. Returns "" when nothing usable remains. */
export function slugify(input: string): string {
	const raw = String(input ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "");
	if (raw.length <= 48) return raw;
	return raw.slice(0, 48).replace(/[-_]+$/g, "");
}

export function isValidToolName(name: unknown): name is string {
	return typeof name === "string" && TOOL_NAME_RE.test(name) && !isWindowsUnsafeName(name);
}

function isPromptFile(file: unknown): file is AgentPromptFile {
	return typeof file === "string" && (PROMPT_FILES as readonly string[]).includes(file);
}

function isPlainObject(v: unknown): v is Record<string, any> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isInsideDir(dir: string, candidate: string): boolean {
	const base = resolve(dir);
	const target = resolve(candidate);
	const rel = relative(base, target);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function atomicWrite(target: string, content: string, mode?: number): void {
	const dir = dirname(target);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	atomicWriteFile(target, content, mode !== undefined ? { mode } : {});
	if (mode !== undefined) {
		try {
			chmodSync(target, mode);
		} catch {
			// best-effort chmod (e.g. filesystems without exec bits)
		}
	}
}

function oneLineText(value: string): string {
	return String(value ?? "")
		.replace(/\s+/g, " ")
		.trim();
}

function parseFrontmatter(raw: string): { name: string; description: string; createdBy: string; body: string } {
	const text = raw.replace(/^\uFEFF/, "");
	const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
	if (!m) return { name: "", description: "", createdBy: "", body: text.trim() };
	const fields: Record<string, string> = {};
	for (const line of m[1].split(/\r?\n/)) {
		const idx = line.indexOf(":");
		if (idx <= 0) continue;
		const key = line.slice(0, idx).trim().toLowerCase();
		let value = line.slice(idx + 1).trim();
		if (
			value.length >= 2 &&
			((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
		) {
			value = value.slice(1, -1);
		}
		fields[key] = value;
	}
	return {
		name: fields.name ?? "",
		description: fields.description ?? "",
		createdBy: fields.created_by ?? fields.createdBy ?? "",
		body: text.slice(m[0].length).trim(),
	};
}

function firstLine(text: string): string {
	for (const line of String(text ?? "").split(/\r?\n/)) {
		const t = line.replace(/^#+\s*/, "").trim();
		if (t) return t;
	}
	return "";
}

function normalizeInterpreter(value: unknown): ToolInterpreter {
	if (value === undefined || value === null || value === "") return "bash";
	if (value === "bash" || value === "sh" || value === "shell") return "bash";
	if (value === "python" || value === "python3" || value === "py") return "python";
	if (value === "node" || value === "js" || value === "javascript") return "node";
	if (value === "powershell" || value === "pwsh" || value === "ps1" || value === "ps") return "powershell";
	throw new Error(
		`Invalid interpreter ${JSON.stringify(value)}: expected "bash", "python", "node", or "powershell"`,
	);
}

function normalizeParameters(parameters: unknown): Record<string, any> {
	if (!isPlainObject(parameters)) {
		throw new Error(
			'Tool parameters must be a JSON-schema object, e.g. { "type": "object", "properties": { ... } }',
		);
	}
	const p = parameters;
	if ("type" in p && p.type !== "object") {
		throw new Error('Tool parameters JSON schema must have type "object"');
	}
	if ("properties" in p && p.properties !== undefined && !isPlainObject(p.properties)) {
		throw new Error("Tool parameters.properties must be an object");
	}
	if ("required" in p && p.required !== undefined) {
		if (!Array.isArray(p.required) || p.required.some((r: unknown) => typeof r !== "string")) {
			throw new Error("Tool parameters.required must be an array of strings");
		}
	}
	const out: Record<string, any> = { ...p };
	if (!("type" in out)) out.type = "object";
	try {
		const serialized = JSON.stringify(out);
		if (serialized === undefined) throw new Error("not serializable");
		return JSON.parse(serialized);
	} catch {
		throw new Error("Tool parameters must be JSON-serializable");
	}
}

function parseToolMeta(raw: unknown, slug: string, toolsDir: string): LibraryToolMeta | null {
	if (!isPlainObject(raw)) return null;
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	if (!TOOL_NAME_RE.test(name)) return null;
	if (name.toLowerCase() !== slug) return null;
	const description = typeof raw.description === "string" ? raw.description.trim() : "";
	if (!description) return null;

	let interpreter: ToolInterpreter;
	try {
		interpreter = normalizeInterpreter(raw.interpreter);
	} catch {
		return null;
	}

	let parameters: Record<string, any>;
	try {
		parameters = normalizeParameters(raw.parameters);
	} catch {
		return null;
	}

	// Resolve the script: prefer the canonical `<slug><ext>` path, then a metadata
	// scriptPath only when it stays inside the tools directory.
	let scriptPath = join(toolsDir, slug + INTERPRETER_EXT[interpreter]);
	let found = existsSync(scriptPath);
	if (!found && typeof raw.scriptPath === "string" && isInsideDir(toolsDir, raw.scriptPath) && existsSync(raw.scriptPath)) {
		scriptPath = resolve(raw.scriptPath);
		found = true;
	}
	if (!found) return null;

	let createdAt = Date.now();
	if (typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)) {
		createdAt = raw.createdAt;
	} else {
		try {
			createdAt = Math.floor(statSync(scriptPath).mtimeMs);
		} catch {
			// keep Date.now()
		}
	}
	const createdBy = typeof raw.createdBy === "string" && raw.createdBy.trim() ? raw.createdBy.trim() : "unknown";

	return {
		name,
		description,
		parameters,
		interpreter,
		scriptPath,
		createdAt,
		createdBy,
	};
}

export interface CreateSkillInput {
	name: string;
	description: string;
	instructions: string;
}

export interface CreateToolInput {
	name: string;
	description: string;
	parameters: Record<string, any>;
	script: string;
	interpreter?: ToolInterpreter;
}

export class Library {
	readonly home: string;
	readonly promptsDir: string;
	readonly skillsDir: string;
	readonly toolsDir: string;

	constructor(home?: string) {
		const chosen = typeof home === "string" && home.trim() ? home.trim() : getHome();
		this.home = resolve(chosen);
		this.promptsDir = join(this.home, "prompts");
		this.skillsDir = join(this.home, "skills");
		this.toolsDir = join(this.home, "tools");
	}

	// -----------------------------------------------------------------------
	// Prompt MD files
	// -----------------------------------------------------------------------

	/** Create any missing default prompt files. Existing files are never overwritten. */
	ensureDefaultPrompts(): void {
		if (!existsSync(this.promptsDir)) mkdirSync(this.promptsDir, { recursive: true });
		for (const file of PROMPT_FILES) {
			const target = join(this.promptsDir, file);
			if (!existsSync(target)) atomicWrite(target, DEFAULT_PROMPTS[file], 0o644);
		}
	}

	/** Prompt files currently present on disk, in canonical order. */
	promptFiles(): AgentPromptFile[] {
		return PROMPT_FILES.filter((f) => existsSync(join(this.promptsDir, f)));
	}

	private promptPath(file: string): string {
		if (!isPromptFile(file)) {
			throw new Error(
				`Invalid prompt file ${JSON.stringify(file)}: expected one of ${PROMPT_FILES.join(", ")}`,
			);
		}
		return join(this.promptsDir, file);
	}

	readPrompt(file: AgentPromptFile): string {
		const target = this.promptPath(file);
		this.ensureDefaultPrompts();
		return readFileSync(target, "utf8");
	}

	writePrompt(file: AgentPromptFile, content: string): void {
		const target = this.promptPath(file);
		if (typeof content !== "string") throw new Error("Prompt content must be a string");
		if (!content.trim()) throw new Error("Prompt content must not be empty");
		atomicWrite(target, content, 0o644);
	}

	// -----------------------------------------------------------------------
	// Skills
	// -----------------------------------------------------------------------

	/** Read skill metadata from disk (`skills/<slug>/SKILL.md` with YAML-ish frontmatter). */
	listSkills(): SkillMeta[] {
		if (!existsSync(this.skillsDir)) return [];
		const out: SkillMeta[] = [];
		let entries;
		try {
			entries = readdirSync(this.skillsDir, { withFileTypes: true });
		} catch {
			return [];
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const slug = entry.name;
			if (!SKILL_SLUG_RE.test(slug)) continue;
			const dir = join(this.skillsDir, slug);
			const file = join(dir, "SKILL.md");
			let raw: string;
			let mtimeMs: number;
			try {
				raw = readFileSync(file, "utf8");
				mtimeMs = statSync(file).mtimeMs;
			} catch {
				continue;
			}
			const fm = parseFrontmatter(raw);
			const name = oneLineText(fm.name) || slug;
			const description = oneLineText(fm.description) || firstLine(fm.body);
			out.push({
				name,
				slug,
				description,
				dir,
				file,
				createdAt: Math.floor(mtimeMs),
			});
		}
		out.sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
		return out;
	}

	readSkill(slugOrName: string): { meta: SkillMeta; content: string } | null {
		if (typeof slugOrName !== "string") return null;
		const q = slugOrName.trim();
		if (!q || q.includes("/") || q.includes("\\") || q.includes("..") || q.includes("\0")) return null;
		const skills = this.listSkills();
		const lower = q.toLowerCase();
		const slug = slugify(q);
		const meta =
			skills.find((s) => s.slug === q) ??
			skills.find((s) => s.name === q) ??
			skills.find((s) => s.name.toLowerCase() === lower) ??
			(slug ? skills.find((s) => s.slug === slug) : undefined) ??
			null;
		if (!meta) return null;
		try {
			return { meta, content: readFileSync(meta.file, "utf8") };
		} catch {
			return null;
		}
	}

	createSkill(input: CreateSkillInput, createdBy = "unknown"): SkillMeta {
		const rawName = typeof input?.name === "string" ? input.name.trim() : "";
		if (!rawName) throw new Error("Skill name is required");
		if (rawName.length > 80) throw new Error("Skill name is too long (max 80 characters)");
		if (/[\u0000-\u001f\u007f]/.test(rawName)) throw new Error("Skill name contains control characters");

		const description = oneLineText(typeof input?.description === "string" ? input.description : "");
		if (!description) throw new Error("Skill description is required");

		const instructions = typeof input?.instructions === "string" ? input.instructions.trim() : "";
		if (!instructions) throw new Error("Skill instructions are required");

		const slug = slugify(rawName);
		if (!slug || !SKILL_SLUG_RE.test(slug)) {
			throw new Error(`Invalid skill name ${JSON.stringify(rawName)}: ${JSON.stringify(slug)} is not a usable slug`);
		}
		if (isWindowsUnsafeName(slug)) {
			throw new Error(`Skill name ${JSON.stringify(rawName)} maps to "${slug}", which is reserved on Windows; choose another name`);
		}

		const existing = this.listSkills();
		if (
			existing.some(
				(s) => s.slug.toLowerCase() === slug || s.name.toLowerCase() === rawName.toLowerCase(),
			)
		) {
			throw new Error(`Skill already exists: ${rawName} (slug ${slug})`);
		}

		const dir = join(this.skillsDir, slug);
		const file = join(dir, "SKILL.md");
		if (existsSync(file)) throw new Error(`Skill already exists: ${slug}`);

		const fmLines = ["---", `name: ${rawName}`, `description: ${description}`];
		const by = typeof createdBy === "string" ? oneLineText(createdBy) : "";
		if (by && by !== "unknown") fmLines.push(`created_by: ${by}`);
		fmLines.push("---", "", instructions, "");
		atomicWrite(file, fmLines.join("\n"), 0o644);

		let createdAt = Date.now();
		try {
			createdAt = Math.floor(statSync(file).mtimeMs);
		} catch {
			// keep Date.now()
		}

		return {
			name: rawName,
			slug,
			description,
			dir,
			file,
			createdAt,
		};
	}

	// -----------------------------------------------------------------------
	// Custom tools
	// -----------------------------------------------------------------------

	/** Read tool metadata + scripts from disk. Invalid/incomplete entries are skipped. */
	listTools(): LibraryTool[] {
		if (!existsSync(this.toolsDir)) return [];
		const out: LibraryTool[] = [];
		let entries;
		try {
			entries = readdirSync(this.toolsDir, { withFileTypes: true });
		} catch {
			return [];
		}
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
			const slug = entry.name.slice(0, -".json".length);
			if (!TOOL_SLUG_RE.test(slug)) continue;
			const metaFile = join(this.toolsDir, entry.name);
			let raw: unknown;
			try {
				raw = JSON.parse(readFileSync(metaFile, "utf8"));
			} catch {
				continue;
			}
			const meta = parseToolMeta(raw, slug, this.toolsDir);
			if (!meta) continue;
			let code: string;
			try {
				code = readFileSync(meta.scriptPath, "utf8");
			} catch {
				continue;
			}
			out.push({ meta, code });
		}
		out.sort((a, b) => a.meta.name.localeCompare(b.meta.name) || a.meta.createdAt - b.meta.createdAt);
		return out;
	}

	getTool(name: string): LibraryTool | null {
		if (typeof name !== "string") return null;
		const q = name.trim();
		if (!q || q.includes("/") || q.includes("\\") || q.includes("..")) return null;
		const tools = this.listTools();
		const exact = tools.find((t) => t.meta.name === q);
		if (exact) return exact;
		const lower = q.toLowerCase();
		const byName = tools.find((t) => t.meta.name.toLowerCase() === lower);
		if (byName) return byName;
		if (TOOL_SLUG_RE.test(lower)) {
			const bySlug = tools.find((t) => t.meta.name.toLowerCase() === lower);
			if (bySlug) return bySlug;
		}
		return null;
	}

	createTool(input: CreateToolInput, createdBy = "unknown"): LibraryTool {
		const name = typeof input?.name === "string" ? input.name.trim() : "";
		if (!name) throw new Error("Tool name is required");
		if (!TOOL_NAME_RE.test(name) || isWindowsUnsafeName(name)) {
			throw new Error(
				`Invalid tool name ${JSON.stringify(name)}: must match ${TOOL_NAME_RE.source} (letter or underscore first, up to 48 chars; letters, digits, _ and - allowed) and not be a reserved Windows device name`,
			);
		}

		const description = typeof input?.description === "string" ? input.description.trim() : "";
		if (!description) throw new Error("Tool description is required");

		const parameters = normalizeParameters(input?.parameters);

		const rawScript = typeof input?.script === "string" ? input.script : "";
		if (!rawScript.trim()) throw new Error("Tool script must not be empty");
		const interpreter = normalizeInterpreter(input?.interpreter);

		const slug = name.toLowerCase();
		if (!TOOL_SLUG_RE.test(slug)) throw new Error(`Invalid tool name ${JSON.stringify(name)}`);

		const metaFile = join(this.toolsDir, slug + ".json");
		if (existsSync(metaFile)) throw new Error(`Tool already exists: ${name}`);
		const existing = this.listTools();
		if (existing.some((t) => t.meta.name.toLowerCase() === slug)) {
			throw new Error(`Tool already exists: ${name}`);
		}
		for (const ext of Object.values(INTERPRETER_EXT)) {
			if (existsSync(join(this.toolsDir, slug + ext))) {
				throw new Error(`Tool script already exists: ${slug}${ext}`);
			}
		}

		const ext = INTERPRETER_EXT[interpreter];
		const scriptPath = join(this.toolsDir, slug + ext);
		const hasHeader = interpreter === "powershell" ? rawScript.startsWith("#") : rawScript.startsWith("#!");
		const withShebang = hasHeader ? rawScript : `${INTERPRETER_SHEBANG[interpreter]}\n${rawScript}`;
		const code = withShebang.endsWith("\n") ? withShebang : withShebang + "\n";

		// Script first, then metadata: metadata on disk implies a runnable script.
		atomicWrite(scriptPath, code, 0o755);
		const createdAt = Date.now();
		const meta: LibraryToolMeta = {
			name,
			description,
			parameters,
			interpreter,
			scriptPath,
			createdAt,
			createdBy: typeof createdBy === "string" && createdBy.trim() ? createdBy.trim() : "unknown",
		};
		try {
			atomicWrite(metaFile, JSON.stringify(meta, null, 2) + "\n", 0o644);
		} catch (err) {
			try {
				unlinkSync(scriptPath);
			} catch {
				// ignore cleanup failure
			}
			throw err;
		}
		return { meta, code };
	}

	/** ChatToolDef[] for every valid custom tool on disk (for the LLM tool list). */
	toolDefs(): ChatToolDef[] {
		const defs: ChatToolDef[] = [];
		for (const tool of this.listTools()) {
			if (!TOOL_NAME_RE.test(tool.meta.name)) continue;
			defs.push({
				type: "function",
				function: {
					name: tool.meta.name,
					description: tool.meta.description,
					parameters: tool.meta.parameters,
				},
			});
		}
		return defs;
	}
}
