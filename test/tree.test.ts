import { describe, expect, test } from "bun:test";
import {
	buildTree,
	findLayer1Ancestor,
	getAncestors,
	getDescendants,
	isDescendant,
	renderTreeRows,
	statusGlyph,
	statusLabel,
	summarizeAgents,
	treeText,
	type TreeNode,
} from "../src/tree";
import type { AgentDef, AgentStatus } from "../src/types";

let nextCreated = 1000;

function makeAgent(overrides: Partial<AgentDef> & { id: string; name: string; layer: number }): AgentDef {
	nextCreated += 10;
	return {
		sessionId: "s1",
		parentId: null,
		cwd: "/tmp",
		task: "",
		context: null,
		status: "idle",
		createdAt: nextCreated,
		updatedAt: nextCreated,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		...overrides,
	};
}

function makeTreeAgents(): AgentDef[] {
	return [
		makeAgent({ id: "r", name: "TO", layer: 0, status: "running", createdAt: 1 }),
		makeAgent({
			id: "c1",
			name: "Alice",
			layer: 1,
			parentId: "r",
			status: "idle",
			createdAt: 10,
			task: "  investigate\n  the   gateway logs and report back with details",
		}),
		makeAgent({ id: "g1", name: "Gina", layer: 2, parentId: "c1", status: "queued", createdAt: 20 }),
		makeAgent({ id: "deep", name: "Deep", layer: 3, parentId: "g1", status: "cancelled", createdAt: 25 }),
		makeAgent({ id: "g2", name: "Hank", layer: 2, parentId: "c1", status: "error", createdAt: 30 }),
		makeAgent({
			id: "c2",
			name: "Bob",
			layer: 1,
			parentId: "r",
			status: "running",
			createdAt: 40,
			task: "short task",
		}),
		makeAgent({ id: "g3", name: "Zed", layer: 2, parentId: "c2", status: "idle", createdAt: 50 }),
	];
}

function collectIds(node: TreeNode): string[] {
	const ids = [node.agent.id];
	for (const child of node.children) ids.push(...collectIds(child));
	return ids;
}

describe("statusGlyph / statusLabel", () => {
	test("static glyphs for every status", () => {
		expect(statusGlyph("running")).toBe("◉");
		expect(statusGlyph("idle")).toBe("○");
		expect(statusGlyph("queued")).toBe("◌");
		expect(statusGlyph("error")).toBe("✕");
		expect(statusGlyph("cancelled")).toBe("⊘");
		expect(statusGlyph("weird" as AgentStatus)).toBe("?");
	});

	test("running animates with tick and wraps including negatives", () => {
		expect(statusGlyph("running", 0)).toBe("◐");
		expect(statusGlyph("running", 1)).toBe("◓");
		expect(statusGlyph("running", 2)).toBe("◑");
		expect(statusGlyph("running", 3)).toBe("◒");
		expect(statusGlyph("running", 4)).toBe("◐");
		expect(statusGlyph("running", 7)).toBe("◒");
		expect(statusGlyph("running", -1)).toBe("◒");
		expect(statusGlyph("running", 1.9)).toBe("◓");
	});

	test("non-running statuses ignore tick", () => {
		expect(statusGlyph("idle", 1)).toBe("○");
		expect(statusGlyph("queued", 2)).toBe("◌");
		expect(statusGlyph("error", 3)).toBe("✕");
		expect(statusGlyph("cancelled", 0)).toBe("⊘");
	});

	test("labels", () => {
		expect(statusLabel("running")).toBe("running");
		expect(statusLabel("idle")).toBe("idle");
		expect(statusLabel("queued")).toBe("queued");
		expect(statusLabel("error")).toBe("error");
		expect(statusLabel("cancelled")).toBe("cancelled");
		expect(statusLabel("unknown" as AgentStatus)).toBe("unknown");
	});
});

describe("buildTree", () => {
	test("returns null when the root is unknown", () => {
		expect(buildTree([], "missing")).toBeNull();
		expect(buildTree([makeAgent({ id: "a", name: "A", layer: 0 })], "nope")).toBeNull();
	});

	test("sorts children by createdAt then id and excludes unknown parents", () => {
		const agents = [
			makeAgent({ id: "r", name: "TO", layer: 0, createdAt: 1 }),
			makeAgent({ id: "z", name: "Zed", layer: 1, parentId: "r", createdAt: 300 }),
			makeAgent({ id: "b", name: "Bee", layer: 1, parentId: "r", createdAt: 200 }),
			makeAgent({ id: "a", name: "Ay", layer: 1, parentId: "r", createdAt: 200 }),
			makeAgent({ id: "orphan", name: "Orphan", layer: 1, parentId: "ghost", createdAt: 50 }),
			makeAgent({ id: "ga", name: "Grand A", layer: 2, parentId: "a", createdAt: 400 }),
			makeAgent({ id: "ga2", name: "Grand A2", layer: 2, parentId: "a", createdAt: 350 }),
		];
		const tree = buildTree(agents, "r")!;
		expect(tree.agent.id).toBe("r");
		expect(tree.children.map((c) => c.agent.id)).toEqual(["a", "b", "z"]);
		expect(tree.children[0].children.map((c) => c.agent.id)).toEqual(["ga2", "ga"]);
		expect(collectIds(tree)).toEqual(["r", "a", "ga2", "ga", "b", "z"]);
		expect(collectIds(tree)).not.toContain("orphan");
	});

	test("is cycle-safe", () => {
		const agents = [
			makeAgent({ id: "a", name: "A", layer: 0, parentId: "b", createdAt: 1 }),
			makeAgent({ id: "b", name: "B", layer: 1, parentId: "a", createdAt: 2 }),
			makeAgent({ id: "self", name: "Self", layer: 1, parentId: "self", createdAt: 3 }),
		];
		const tree = buildTree(agents, "a")!;
		expect(collectIds(tree)).toEqual(["a", "b"]);
		const selfTree = buildTree(agents, "self")!;
		expect(collectIds(selfTree)).toEqual(["self"]);
	});
});

describe("renderTreeRows", () => {
	test("renders root and nested connectors, layers, names and statuses", () => {
		const agents = makeTreeAgents();
		const rows = renderTreeRows(agents, "r");
		expect(rows.map((r) => r.agentId)).toEqual(["r", "c1", "g1", "deep", "g2", "c2", "g3"]);
		expect(rows.map((r) => r.depth)).toEqual([0, 1, 2, 3, 2, 1, 2]);
		expect(rows.map((r) => r.layer)).toEqual([0, 1, 2, 3, 2, 1, 2]);
		expect(rows.map((r) => r.name)).toEqual(["TO", "Alice", "Gina", "Deep", "Hank", "Bob", "Zed"]);
		expect(rows.map((r) => r.status)).toEqual([
			"running",
			"idle",
			"queued",
			"cancelled",
			"error",
			"running",
			"idle",
		]);
		expect(rows.map((r) => r.prefix)).toEqual([
			"",
			"├─ ",
			"│  ├─ ",
			"│  │  └─ ",
			"│  └─ ",
			"└─ ",
			"   └─ ",
		]);
		expect(rows[0].content).toBe("[L0] TO  ◉ running");
		expect(rows[1].content).toBe("[L1] Alice  ○ idle");
		expect(rows[2].content).toBe("[L2] Gina  ◌ queued");
		expect(rows[3].content).toBe("[L3] Deep  ⊘ cancelled");
		expect(rows[4].content).toBe("[L2] Hank  ✕ error");
		expect(rows[5].content).toBe("[L1] Bob  ◉ running");
		expect(rows[6].content).toBe("[L2] Zed  ○ idle");
		for (const row of rows) expect(row.line).toBe(row.prefix + row.content);
		expect(rows[0].line).toBe("[L0] TO  ◉ running");
		expect(rows[2].line).toBe("│  ├─ [L2] Gina  ◌ queued");
		expect(rows[6].line).toBe("   └─ [L2] Zed  ○ idle");
		expect(rows.every((r) => !r.talking)).toBe(true);
	});

	test("animates running glyph with tick", () => {
		const agents = makeTreeAgents();
		const glyphs = [0, 1, 2, 3, 4].map((tick) => renderTreeRows(agents, "r", { tick })[0].content.split("  ")[1][0]);
		expect(glyphs).toEqual(["◐", "◓", "◑", "◒", "◐"]);
	});

	test("supports showStatus=false, showId, showTask and talking peers", () => {
		const agents = makeTreeAgents();
		const rows = renderTreeRows(agents, "r", {
			showStatus: false,
			showId: true,
			showTask: true,
			maxTask: 12,
			talkingPeers: { c1: ["Bob", "TO"], c2: [] },
		});
		const byId = new Map(rows.map((r) => [r.agentId, r]));

		expect(byId.get("r")!.content).toBe("[L0] TO (r)");
		expect(byId.get("r")!.talking).toBe(false);

		const c1 = byId.get("c1")!;
		expect(c1.content).toContain("[L1] Alice (c1)");
		expect(c1.content).toContain("  ⇄ Bob, TO");
		expect(c1.content).toContain("  — investigate…");
		expect(c1.talking).toBe(true);
		expect(c1.line).toBe(`├─ ${c1.content}`);

		const c2 = byId.get("c2")!;
		expect(c2.content).toContain("[L1] Bob (c2)");
		expect(c2.content).toContain("  — short task");
		expect(c2.content).not.toContain("⇄");
		expect(c2.talking).toBe(false);

		const g2 = byId.get("g2")!;
		expect(g2.content).toBe("[L2] Hank (g2)");
	});

	test("defaults hide task and id, and missing root returns empty rows", () => {
		const rows = renderTreeRows(makeTreeAgents(), "r");
		expect(rows[1].content).not.toContain("(");
		expect(rows[1].content).not.toContain("—");
		expect(renderTreeRows(makeTreeAgents(), "missing")).toEqual([]);
	});

	test("renders cyclic agent graphs without hanging or duplicating rows", () => {
		const agents = [
			makeAgent({ id: "a", name: "A", layer: 0, parentId: "b", createdAt: 1 }),
			makeAgent({ id: "b", name: "B", layer: 1, parentId: "a", createdAt: 2 }),
		];
		const rows = renderTreeRows(agents, "a");
		expect(rows.map((r) => r.agentId)).toEqual(["a", "b"]);
		expect(rows[1].prefix).toBe("└─ ");
	});
});

describe("treeText", () => {
	test("joins rendered rows with newlines", () => {
		const agents = makeTreeAgents();
		const rows = renderTreeRows(agents, "r");
		expect(treeText(agents, "r")).toBe(rows.map((r) => r.line).join("\n"));
		expect(treeText(agents, "r")).toContain("├─ [L1] Alice  ○ idle");
		expect(treeText(agents, "r")).toContain("│  │  └─ [L3] Deep  ⊘ cancelled");
		expect(treeText(agents, "r")).toContain("└─ [L1] Bob  ◉ running");
		expect(treeText(agents, "r", { tick: 1 })).toContain("[L0] TO  ◓ running");
	});

	test("returns empty string for missing root", () => {
		expect(treeText(makeTreeAgents(), "missing")).toBe("");
	});
});

describe("ancestors / descendants / relations", () => {
	function chain(): AgentDef[] {
		return [
			makeAgent({ id: "r", name: "TO", layer: 0, createdAt: 1 }),
			makeAgent({ id: "l1", name: "L1", layer: 1, parentId: "r", createdAt: 2 }),
			makeAgent({ id: "l2", name: "L2", layer: 2, parentId: "l1", createdAt: 3 }),
			makeAgent({ id: "l3", name: "L3", layer: 3, parentId: "l2", createdAt: 4 }),
			makeAgent({ id: "s1", name: "Sib1", layer: 2, parentId: "l1", createdAt: 5 }),
		];
	}

	test("getAncestors returns nearest parent first", () => {
		const agents = chain();
		expect(getAncestors(agents, "l3").map((a) => a.id)).toEqual(["l2", "l1", "r"]);
		expect(getAncestors(agents, "l1").map((a) => a.id)).toEqual(["r"]);
		expect(getAncestors(agents, "r")).toEqual([]);
		expect(getAncestors(agents, "unknown")).toEqual([]);
	});

	test("getAncestors is cycle-safe and deduplicates", () => {
		const cyc = [
			makeAgent({ id: "a", name: "A", layer: 2, parentId: "b" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a" }),
			makeAgent({ id: "self", name: "Self", layer: 2, parentId: "self" }),
		];
		expect(getAncestors(cyc, "a").map((a) => a.id)).toEqual(["b"]);
		expect(getAncestors(cyc, "self")).toEqual([]);
	});

	test("getDescendants returns all descendants excluding self", () => {
		const agents = chain();
		expect(getDescendants(agents, "r").map((a) => a.id).sort()).toEqual(["l1", "l2", "l3", "s1"]);
		expect(getDescendants(agents, "l1").map((a) => a.id).sort()).toEqual(["l2", "l3", "s1"]);
		expect(getDescendants(agents, "l3")).toEqual([]);
		expect(getDescendants(agents, "unknown")).toEqual([]);
	});

	test("getDescendants is cycle-safe", () => {
		const cyc = [
			makeAgent({ id: "a", name: "A", layer: 2, parentId: "b" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a" }),
			makeAgent({ id: "self", name: "Self", layer: 2, parentId: "self" }),
		];
		expect(getDescendants(cyc, "a").map((a) => a.id)).toEqual(["b"]);
		expect(getDescendants(cyc, "self")).toEqual([]);
	});

	test("isDescendant reports strict descendants", () => {
		const agents = chain();
		expect(isDescendant(agents, "l1", "r")).toBe(true);
		expect(isDescendant(agents, "l3", "r")).toBe(true);
		expect(isDescendant(agents, "l3", "l1")).toBe(true);
		expect(isDescendant(agents, "l3", "l2")).toBe(true);
		expect(isDescendant(agents, "s1", "l2")).toBe(false);
		expect(isDescendant(agents, "r", "l1")).toBe(false);
		expect(isDescendant(agents, "l1", "l1")).toBe(false);
		expect(isDescendant(agents, "unknown", "r")).toBe(false);
	});

	test("isDescendant is cycle-safe and never treats an agent as its own descendant", () => {
		const cyc = [
			makeAgent({ id: "a", name: "A", layer: 2, parentId: "b" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a" }),
			makeAgent({ id: "self", name: "Self", layer: 2, parentId: "self" }),
		];
		expect(isDescendant(cyc, "a", "a")).toBe(false);
		expect(isDescendant(cyc, "self", "self")).toBe(false);
		expect(isDescendant(cyc, "b", "a")).toBe(true);
		expect(isDescendant(cyc, "a", "b")).toBe(true);
	});

	test("findLayer1Ancestor finds the layer-1 ancestor or self", () => {
		const agents = chain();
		expect(findLayer1Ancestor(agents, "l1")?.id).toBe("l1");
		expect(findLayer1Ancestor(agents, "l2")?.id).toBe("l1");
		expect(findLayer1Ancestor(agents, "l3")?.id).toBe("l1");
		expect(findLayer1Ancestor(agents, "r")).toBeNull();
		expect(findLayer1Ancestor(agents, "unknown")).toBeNull();
	});

	test("findLayer1Ancestor is cycle-safe", () => {
		const cyc = [
			makeAgent({ id: "a", name: "A", layer: 2, parentId: "b" }),
			makeAgent({ id: "b", name: "B", layer: 2, parentId: "a" }),
			makeAgent({ id: "self", name: "Self", layer: 2, parentId: "self" }),
		];
		expect(findLayer1Ancestor(cyc, "a")).toBeNull();
		expect(findLayer1Ancestor(cyc, "self")).toBeNull();
	});
});

describe("summarizeAgents", () => {
	test("counts agents and statuses", () => {
		const agents = makeTreeAgents();
		const summary = summarizeAgents(agents, "r");
		expect(summary).toBe("7 agents (2 running, 2 idle, 1 queued, 1 cancelled, 1 error)");
	});
});
