import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Library,
	DEFAULT_PROMPTS,
	PROMPT_FILES,
	promptFileForLayer,
	composeSystemPrompt,
} from "../src/library";
import type { AgentDef, SessionDef, SkillMeta, SlotsInfo } from "../src/types";

const createdHomes: string[] = [];
let previousHome: string | undefined;
let home: string;

function freshHome(prefix = "inception-lib-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	createdHomes.push(dir);
	return dir;
}

beforeAll(() => {
	previousHome = process.env.INCEPTION_HOME;
});

afterAll(() => {
	if (previousHome === undefined) delete process.env.INCEPTION_HOME;
	else process.env.INCEPTION_HOME = previousHome;
	for (const dir of createdHomes) {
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

beforeEach(() => {
	home = freshHome();
	process.env.INCEPTION_HOME = home;
});

describe("default prompt files", () => {
	test("ensureDefaultPrompts creates to.md, layer1.md and layer.md with strong rules", () => {
		const lib = new Library();
		expect(lib.promptFiles()).toEqual([]);
		lib.ensureDefaultPrompts();

		expect(lib.promptFiles()).toEqual([...PROMPT_FILES]);
		for (const file of PROMPT_FILES) {
			const p = join(home, "prompts", file);
			expect(existsSync(p)).toBe(true);
			expect(readFileSync(p, "utf8")).toBe(DEFAULT_PROMPTS[file]);
			expect(DEFAULT_PROMPTS[file].trim().length).toBeGreaterThan(200);
		}

		// Default texts encode the key behavior rules.
		expect(DEFAULT_PROMPTS["to.md"]).toContain("layer 1");
		expect(DEFAULT_PROMPTS["to.md"]).toContain("read_agent_md");
		expect(DEFAULT_PROMPTS["to.md"]).toContain("update_agent_md");
		expect(DEFAULT_PROMPTS["to.md"]).toContain("spawn_agent");
		expect(DEFAULT_PROMPTS["to.md"]).toContain("create_skill");
		expect(DEFAULT_PROMPTS["to.md"]).toContain("create_tool");
		expect(DEFAULT_PROMPTS["layer1.md"]).toContain("escalate_to_to");
		expect(DEFAULT_PROMPTS["layer1.md"]).toContain("TO");
		expect(DEFAULT_PROMPTS["layer1.md"]).toContain("create_skill");
		expect(DEFAULT_PROMPTS["layer.md"]).toContain("escalate_to_to");
		expect(DEFAULT_PROMPTS["layer.md"]).toMatch(/may NOT message TO/i);
		expect(DEFAULT_PROMPTS["layer.md"]).toMatch(/spawn/i);
		expect(DEFAULT_PROMPTS["layer.md"]).toMatch(/free slots/i);
	});

	test("ensureDefaultPrompts does not overwrite edited prompt files", () => {
		const lib = new Library();
		lib.ensureDefaultPrompts();
		lib.writePrompt("to.md", "# custom TO prompt\n");
		lib.ensureDefaultPrompts();
		expect(lib.readPrompt("to.md")).toBe("# custom TO prompt\n");
	});

	test("prompt read/write round-trips and rejects invalid files and empty content", () => {
		const lib = new Library();
		// readPrompt lazily creates missing defaults
		expect(lib.readPrompt("layer1.md")).toBe(DEFAULT_PROMPTS["layer1.md"]);

		const custom = "# Layer 1 custom\n\nBe excellent.\n";
		lib.writePrompt("layer1.md", custom);
		expect(lib.readPrompt("layer1.md")).toBe(custom);
		expect(readFileSync(join(home, "prompts", "layer1.md"), "utf8")).toBe(custom);

		expect(() => lib.readPrompt("evil.md" as any)).toThrow(/Invalid prompt file/i);
		expect(() => lib.readPrompt("../to.md" as any)).toThrow(/Invalid prompt file/i);
		expect(() => lib.writePrompt("other.md" as any, "x")).toThrow(/Invalid prompt file/i);
		expect(() => lib.writePrompt("to.md", "")).toThrow(/empty/i);
		expect(() => lib.writePrompt("to.md", "   \n\t")).toThrow(/empty/i);
		expect(() => lib.writePrompt("to.md", 123 as any)).toThrow(/string/i);
	});

	test("promptFileForLayer maps layers correctly", () => {
		expect(promptFileForLayer(0)).toBe("to.md");
		expect(promptFileForLayer(1)).toBe("layer1.md");
		expect(promptFileForLayer(2)).toBe("layer.md");
		expect(promptFileForLayer(5)).toBe("layer.md");
		expect(promptFileForLayer(99)).toBe("layer.md");
	});

	test("constructor home argument overrides INCEPTION_HOME", () => {
		const other = freshHome("inception-lib-other-");
		const lib = new Library(other);
		lib.ensureDefaultPrompts();
		expect(existsSync(join(other, "prompts", "to.md"))).toBe(true);
		expect(existsSync(join(home, "prompts", "to.md"))).toBe(false);
	});
});

describe("skills", () => {
	test("createSkill writes skills/<slug>/SKILL.md and listSkills/readSkill read it back", () => {
		const lib = new Library();
		const meta = lib.createSkill(
			{
				name: "Deploy Service",
				description: "How to deploy a service safely",
				instructions: "# Deploy\n\n1. Build\n2. Test\n3. Ship\n",
			},
			"TO",
		);
		expect(meta.slug).toBe("deploy-service");
		expect(meta.name).toBe("Deploy Service");
		expect(meta.dir).toBe(join(home, "skills", "deploy-service"));
		expect(meta.file).toBe(join(home, "skills", "deploy-service", "SKILL.md"));
		expect(existsSync(meta.file)).toBe(true);

		const raw = readFileSync(meta.file, "utf8");
		expect(raw).toContain("name: Deploy Service");
		expect(raw).toContain("description: How to deploy a service safely");
		expect(raw).toContain("1. Build");

		const listed = lib.listSkills();
		expect(listed.length).toBe(1);
		expect(listed[0].slug).toBe("deploy-service");
		expect(listed[0].name).toBe("Deploy Service");
		expect(listed[0].description).toBe("How to deploy a service safely");
		expect(listed[0].file).toBe(meta.file);
		expect(listed[0].createdAt).toBeGreaterThan(0);

		// readSkill accepts slug, exact name, case-insensitive name and slugified input
		for (const query of ["deploy-service", "Deploy Service", "deploy service", "DEPLOY SERVICE"]) {
			const res = lib.readSkill(query);
			expect(res).not.toBeNull();
			expect(res!.meta.slug).toBe("deploy-service");
			expect(res!.content).toContain("2. Test");
		}
		expect(lib.readSkill("missing")).toBeNull();
		expect(lib.readSkill("")).toBeNull();
		expect(lib.readSkill("../deploy-service")).toBeNull();
		expect(lib.readSkill("deploy-service/SKILL.md")).toBeNull();
	});

	test("createSkill rejects duplicates and invalid input", () => {
		const lib = new Library();
		lib.createSkill({ name: "My Skill", description: "d", instructions: "i" });

		expect(() => lib.createSkill({ name: "My Skill", description: "d", instructions: "i" })).toThrow(
			/already exists/i,
		);
		// collides after slugification
		expect(() => lib.createSkill({ name: "my-skill", description: "d", instructions: "i" })).toThrow(
			/already exists/i,
		);
		expect(() => lib.createSkill({ name: "MY SKILL", description: "d", instructions: "i" })).toThrow(
			/already exists/i,
		);

		for (const bad of ["", "   ", "!!!", "..", "---"]) {
			expect(() => lib.createSkill({ name: bad, description: "d", instructions: "i" })).toThrow();
		}
		expect(() => lib.createSkill({ name: "x".repeat(81), description: "d", instructions: "i" })).toThrow();
		expect(() => lib.createSkill({ name: "ok", description: "  ", instructions: "i" })).toThrow(/description/i);
		expect(() => lib.createSkill({ name: "ok", description: "d", instructions: "  " })).toThrow(
			/instructions/i,
		);
		expect(lib.listSkills().length).toBe(1);
	});

	test("listSkills ignores directories without SKILL.md and unsafe directory names", () => {
		const lib = new Library();
		mkdirSync(join(home, "skills", "empty-dir"), { recursive: true });
		mkdirSync(join(home, "skills", "..evil"), { recursive: true });
		writeFileSync(join(home, "skills", "..evil", "SKILL.md"), "bad");
		expect(lib.listSkills()).toEqual([]);
	});
});

describe("custom tools", () => {
	test("createTool writes metadata + executable bash script and reads back from disk", () => {
		const lib = new Library();
		const tool = lib.createTool(
			{
				name: "http_get",
				description: "Fetch a URL",
				parameters: {
					type: "object",
					properties: { url: { type: "string" } },
					required: ["url"],
				},
				script: 'curl -s "$1"\n',
			},
			"layer-1-agent",
		);

		expect(tool.meta.name).toBe("http_get");
		expect(tool.meta.interpreter).toBe("bash");
		expect(tool.meta.createdBy).toBe("layer-1-agent");
		expect(tool.meta.scriptPath).toBe(join(home, "tools", "http_get.sh"));
		expect(tool.meta.parameters.type).toBe("object");
		expect(tool.code.startsWith("#!/usr/bin/env bash")).toBe(true);
		expect(existsSync(join(home, "tools", "http_get.json"))).toBe(true);
		expect(existsSync(join(home, "tools", "http_get.sh"))).toBe(true);
		if (process.platform !== "win32") {
			// chmod is a no-op on Windows, so the executable bit is POSIX-only.
			const mode = statSync(join(home, "tools", "http_get.sh")).mode;
			expect(mode & 0o111).not.toBe(0);
		}

		const diskMeta = JSON.parse(readFileSync(join(home, "tools", "http_get.json"), "utf8"));
		expect(diskMeta.name).toBe("http_get");
		expect(diskMeta.description).toBe("Fetch a URL");
		expect(diskMeta.interpreter).toBe("bash");
		expect(diskMeta.parameters.required).toEqual(["url"]);
		expect(diskMeta.scriptPath).toBe(join(home, "tools", "http_get.sh"));

		const list = lib.listTools();
		expect(list.length).toBe(1);
		expect(list[0].meta.name).toBe("http_get");
		expect(list[0].code).toBe(tool.code);

		const got = lib.getTool("http_get");
		expect(got).not.toBeNull();
		expect(got!.meta.description).toBe("Fetch a URL");
		expect(got!.code).toContain("curl");
		expect(lib.getTool("HTTP_GET")?.meta.name).toBe("http_get");
		expect(lib.getTool("missing_tool")).toBeNull();
		expect(lib.getTool("../http_get")).toBeNull();
	});

	test("listTools reads metadata from disk (no stale cache) and skips invalid entries", () => {
		const lib = new Library();
		lib.createTool({
			name: "disk_tool",
			description: "original",
			parameters: { type: "object", properties: {} },
			script: "echo original",
		});

		// Mutate metadata on disk directly.
		const metaPath = join(home, "tools", "disk_tool.json");
		const meta = JSON.parse(readFileSync(metaPath, "utf8"));
		meta.description = "updated on disk";
		writeFileSync(metaPath, JSON.stringify(meta, null, 2));

		expect(lib.listTools()[0].meta.description).toBe("updated on disk");

		// Bad/corrupt entries are skipped.
		writeFileSync(join(home, "tools", "broken.json"), "{not json");
		writeFileSync(
			join(home, "tools", "badname.json"),
			JSON.stringify({
				name: "bad name",
				description: "x",
				parameters: { type: "object" },
				interpreter: "bash",
				scriptPath: join(home, "tools", "badname.sh"),
			}),
		);
		writeFileSync(join(home, "tools", "badname.sh"), "echo hi");
		writeFileSync(
			join(home, "tools", "noparams.json"),
			JSON.stringify({ name: "noparams", description: "x", interpreter: "bash" }),
		);
		writeFileSync(join(home, "tools", "noparams.sh"), "echo hi");

		const list = lib.listTools();
		expect(list.map((t) => t.meta.name)).toEqual(["disk_tool"]);
		expect(lib.getTool("bad name")).toBeNull();
		expect(lib.getTool("noparams")).toBeNull();
	});

	test("createTool supports python and node interpreters and normalizes parameters", () => {
		const lib = new Library();

		const py = lib.createTool({
			name: "py_tool",
			description: "Python tool",
			parameters: { properties: { n: { type: "number" } } },
			script: "print(1)",
			interpreter: "python",
		});
		expect(py.meta.interpreter).toBe("python");
		expect(py.meta.scriptPath).toBe(join(home, "tools", "py_tool.py"));
		expect(py.code.startsWith("#!/usr/bin/env python3")).toBe(true);
		expect(py.meta.parameters).toEqual({ properties: { n: { type: "number" } }, type: "object" });

		const js = lib.createTool({
			name: "js_tool",
			description: "Node tool",
			parameters: { type: "object", properties: {} },
			script: "#!/usr/bin/env node\nconsole.log(1)",
			interpreter: "node",
		});
		expect(js.meta.scriptPath).toBe(join(home, "tools", "js_tool.js"));
		expect(js.code.startsWith("#!/usr/bin/env node")).toBe(true);
		// existing shebang is not duplicated
		expect(js.code.match(/^#!/gm)?.length).toBe(1);

		expect(lib.listTools().length).toBe(2);
	});

	test("createTool rejects duplicate names (case-insensitive), invalid names and bad input", () => {
		const lib = new Library();
		lib.createTool({
			name: "my_tool",
			description: "d",
			parameters: { type: "object", properties: {} },
			script: "echo hi",
		});

		expect(() =>
			lib.createTool({
				name: "my_tool",
				description: "d",
				parameters: { type: "object", properties: {} },
				script: "echo hi",
			}),
		).toThrow(/already exists/i);
		expect(() =>
			lib.createTool({
				name: "MY_TOOL",
				description: "d",
				parameters: { type: "object", properties: {} },
				script: "echo hi",
			}),
		).toThrow(/already exists/i);

		const base = {
			description: "d",
			parameters: { type: "object", properties: {} },
			script: "echo hi",
		};
		for (const bad of ["", "   ", "1tool", "bad name", "bad/name", "bad.name", "a".repeat(49), "tool!"]) {
			expect(() => lib.createTool({ ...base, name: bad })).toThrow();
		}

		expect(() =>
			lib.createTool({ name: "empty_desc", description: "  ", parameters: { type: "object" }, script: "x" }),
		).toThrow(/description/i);
		expect(() =>
			lib.createTool({ name: "empty_script", description: "d", parameters: { type: "object" }, script: "  " }),
		).toThrow(/script/i);

		for (const badParams of [
			null,
			undefined,
			[],
			"string",
			{ type: "array" },
			{ type: "object", properties: [] },
			{ type: "object", required: "url" },
			{ type: "object", required: [1, 2] },
		]) {
			expect(() =>
				lib.createTool({
					name: "bad_params",
					description: "d",
					parameters: badParams as any,
					script: "echo hi",
				}),
			).toThrow();
		}

		expect(() =>
			lib.createTool({ ...base, name: "bad_interp", interpreter: "ruby" as any }),
		).toThrow(/interpreter/i);

		expect(lib.listTools().length).toBe(1);
	});

	test("toolDefs returns ChatToolDef[] for valid tools on disk", () => {
		const lib = new Library();
		expect(lib.toolDefs()).toEqual([]);

		lib.createTool({
			name: "search_docs",
			description: "Search local docs",
			parameters: {
				type: "object",
				properties: { query: { type: "string" }, limit: { type: "number" } },
				required: ["query"],
			},
			script: "grep -r \"$1\" .",
		});

		const defs = lib.toolDefs();
		expect(defs).toEqual([
			{
				type: "function",
				function: {
					name: "search_docs",
					description: "Search local docs",
					parameters: {
						type: "object",
						properties: { query: { type: "string" }, limit: { type: "number" } },
						required: ["query"],
					},
				},
			},
		]);
	});
});

describe("composeSystemPrompt", () => {
	function agent(partial: Partial<AgentDef> & Pick<AgentDef, "id" | "name" | "layer">): AgentDef {
		return {
			sessionId: "sess-1",
			parentId: null,
			cwd: "/tmp/work",
			task: "",
			context: null,
			status: "idle",
			createdAt: 1,
			updatedAt: 1,
			completedAt: null,
			result: null,
			error: null,
			runs: 0,
			turns: 0,
			...partial,
		};
	}

	const session: SessionDef = {
		id: "sess-1",
		title: "Library review",
		cwd: "/tmp/work",
		createdAt: 1,
		updatedAt: 1,
		rootAgentId: "a-to",
	};

	const to = agent({
		id: "a-to",
		name: "TO",
		layer: 0,
		cwd: "/tmp/work",
	});
	const l1 = agent({
		id: "a-l1",
		name: "lead",
		layer: 1,
		parentId: "a-to",
		task: "Coordinate the work",
		cwd: "/tmp/work",
	});
	const l2 = agent({
		id: "a-l2",
		name: "worker",
		layer: 2,
		parentId: "a-l1",
		task: "Implement the widget",
		cwd: "/tmp/work",
	});
	const allAgents = [to, l1, l2];

	test("includes identity, MD prompt text, rules, slots, tree, skills and spawning encouragement", () => {
		const lib = new Library();
		const skill = lib.createSkill({
			name: "Release Checklist",
			description: "Steps before shipping",
			instructions: "Check everything.",
		});
		const slots: SlotsInfo = { running: 3, max: 20, queued: 1, totalAgents: 3, sessions: 1 };
		const promptText = lib.readPrompt("to.md");

		const out = composeSystemPrompt({
			agent: to,
			parent: null,
			children: [l1],
			allAgents,
			session,
			slots,
			maxAgents: 20,
			skills: [skill],
			promptText,
		});

		// identity / session preamble
		expect(out).toContain("TO (a-to)");
		expect(out).toContain("sess-1");
		expect(out).toContain("Library review");
		expect(out).toContain("/tmp/work");
		expect(out).toContain("lead [L1] (a-l1)");

		// MD prompt text
		expect(out).toContain(promptText.trim());
		expect(out).toContain("to.md");

		// runtime-enforced communication rules
		expect(out).toMatch(/ONLY layer 1/i);
		expect(out).toMatch(/escalate_to_to/);
		expect(out).toMatch(/layer 1 ancestor/i);
		expect(out).toMatch(/round table/i);
		expect(out).toMatch(/may message each other/i);

		// exact tool names
		for (const toolName of [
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
			"create_skill",
			"create_tool",
			"read_agent_md",
			"update_agent_md",
		]) {
			expect(out).toContain("`" + toolName + "`");
		}

		// live slots
		expect(out).toContain("running 3/20");
		expect(out).toContain("queued 1");
		expect(out).toContain("free 17");
		// strong spawn encouragement while free slots exist
		expect(out).toMatch(/SPAWN NOW/);
		expect(out).toMatch(/17 free slot/);
		expect(out).toMatch(/spawn_agent/);
		expect(out).toMatch(/layer 1 agents/);

		// agent tree
		expect(out).toContain("[L1] lead");
		expect(out).toContain("[L2] worker");
		expect(out).toContain("Implement the widget");

		// skills list with SKILL.md path and instruction to read it
		expect(out).toContain("Release Checklist");
		expect(out).toContain("Steps before shipping");
		expect(out).toContain(skill.file);
		expect(out).toMatch(/read.*SKILL\.md/is);
	});

	test("layer >= 2 briefing enforces escalation and forbids direct TO messages", () => {
		const lib = new Library();
		const slots: SlotsInfo = { running: 20, max: 20, queued: 4, totalAgents: 3, sessions: 1 };
		const promptText = lib.readPrompt("layer.md");

		const out = composeSystemPrompt({
			agent: l2,
			parent: l1,
			children: [],
			allAgents,
			session,
			slots,
			maxAgents: 20,
			skills: [],
			promptText,
		});

		expect(out).toContain("worker (a-l2)");
		expect(out).toContain("layer 2");
		expect(out).toContain(promptText.trim());
		expect(out).toContain("layer.md");
		expect(out).toMatch(/may NOT message TO/i);
		expect(out).toContain("escalate_to_to");
		expect(out).toMatch(/layer 1 ancestor/i);
		expect(out).toContain("lead [L1] (a-l1)");
		expect(out).toContain("Parent: lead [L1] (a-l1)");

		// full slots: still encourage spawning, mention FIFO queue
		expect(out).toContain("running 20/20");
		expect(out).toContain("queued 4");
		expect(out).toContain("free 0");
		expect(out).toMatch(/No free slots/i);
		expect(out).toMatch(/FIFO/);
		expect(out).toMatch(/spawn_agent/);
		expect(out).toMatch(/layer 3/);

		expect(out).toContain("No skills installed yet");
	});

	test("layer 1 briefing describes direct TO contact and escalation handling", () => {
		const lib = new Library();
		const slots: SlotsInfo = { running: 1, max: 20, queued: 0, totalAgents: 3, sessions: 1 };
		const out = composeSystemPrompt({
			agent: l1,
			parent: to,
			children: [l2],
			allAgents,
			session,
			slots,
			maxAgents: 20,
			skills: [],
			promptText: lib.readPrompt("layer1.md"),
		});

		expect(out).toContain("lead (a-l1)");
		expect(out).toContain("layer1.md");
		expect(out).toMatch(/may send_message to TO \(layer 0\) directly/i);
		expect(out).toMatch(/escalate_to_to calls arrive at you/i);
		expect(out).toContain("worker [L2] (a-l2)");
		expect(out).toContain("free 19");
		expect(out).toMatch(/SPAWN NOW/);
		expect(out).toMatch(/layer 2/);
	});

	test("composeSystemPrompt tolerates missing skills/empty prompt and custom prompt text", () => {
		const lib = new Library();
		const slots: SlotsInfo = { running: 0, max: 20, queued: 0, totalAgents: 3, sessions: 1 };
		const out = composeSystemPrompt({
			agent: to,
			parent: null,
			children: [],
			allAgents,
			session,
			slots,
			maxAgents: 20,
			skills: [] as SkillMeta[],
			promptText: "CUSTOM PROMPT TEXT 123",
		});
		expect(out).toContain("CUSTOM PROMPT TEXT 123");
		expect(out).toContain("No skills installed yet");
		expect(out).toContain("none yet");
		expect(out).toContain("free 20");
		// deterministic output for the same inputs
		const out2 = composeSystemPrompt({
			agent: to,
			parent: null,
			children: [],
			allAgents,
			session,
			slots,
			maxAgents: 20,
			skills: [],
			promptText: "CUSTOM PROMPT TEXT 123",
		});
		expect(out2).toBe(out);
	});
});
