/**
 * Agent family tree construction and rendering.
 */

import type { AgentDef, AgentStatus } from "./types";
import { oneLine, truncatePlain } from "./format";

export interface TreeNode {
	agent: AgentDef;
	children: TreeNode[];
}

export interface TreeRow {
	agentId: string;
	depth: number;
	layer: number;
	name: string;
	status: AgentStatus;
	/** Tree connector prefix, e.g. "│  ├─ " (empty for the root). */
	prefix: string;
	/** Node content after the prefix, e.g. "[L1] Alice  ● running". */
	content: string;
	/** prefix + content (plain text, no ANSI). */
	line: string;
	/** True when this agent is part of an active/recent conversation. */
	talking: boolean;
}

export interface TreeRenderOptions {
	/** Map of agentId -> peer names currently talking with that agent. */
	talkingPeers?: Record<string, string[]>;
	showTask?: boolean;
	showId?: boolean;
	maxTask?: number;
	/** When provided, running status uses an animated spinner frame. */
	tick?: number;
	showStatus?: boolean;
}

const SPINNER = ["◐", "◓", "◑", "◒"] as const;

const STATIC_GLYPHS: Record<AgentStatus, string> = {
	running: "◉",
	idle: "○",
	queued: "◌",
	error: "✕",
	cancelled: "⊘",
};

export function statusGlyph(status: AgentStatus, tick?: number): string {
	if (status === "running" && typeof tick === "number") {
		return SPINNER[((Math.floor(tick) % SPINNER.length) + SPINNER.length) % SPINNER.length];
	}
	return STATIC_GLYPHS[status] ?? "?";
}

export function statusLabel(status: AgentStatus): string {
	switch (status) {
		case "running":
			return "running";
		case "idle":
			return "idle";
		case "queued":
			return "queued";
		case "error":
			return "error";
		case "cancelled":
			return "cancelled";
		default:
			return String(status);
	}
}

/** Build the tree for one session rooted at rootAgentId. */
export function buildTree(agents: AgentDef[], rootAgentId: string): TreeNode | null {
	const byId = new Map<string, AgentDef>();
	for (const a of agents) byId.set(a.id, a);
	const root = byId.get(rootAgentId);
	if (!root) return null;

	const childrenOf = new Map<string, AgentDef[]>();
	for (const a of agents) {
		if (!a.parentId) continue;
		if (!byId.has(a.parentId)) continue;
		const list = childrenOf.get(a.parentId) ?? [];
		list.push(a);
		childrenOf.set(a.parentId, list);
	}
	for (const list of childrenOf.values()) {
		list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
	}

	const build = (agent: AgentDef, seen: Set<string>): TreeNode => {
		seen.add(agent.id);
		const kids = (childrenOf.get(agent.id) ?? []).filter((c) => !seen.has(c.id));
		return { agent, children: kids.map((c) => build(c, seen)) };
	};
	return build(root, new Set());
}

/** Return all ancestors of an agent, nearest parent first. Cycle-safe. */
export function getAncestors(agents: AgentDef[], agentId: string): AgentDef[] {
	const byId = new Map(agents.map((a) => [a.id, a]));
	const out: AgentDef[] = [];
	const seen = new Set<string>([agentId]);
	let cur = byId.get(agentId);
	while (cur?.parentId) {
		if (seen.has(cur.parentId)) break;
		seen.add(cur.parentId);
		const parent = byId.get(cur.parentId);
		if (!parent) break;
		out.push(parent);
		cur = parent;
	}
	return out;
}

/** Return all descendants of an agent (excluding itself), depth-first. */
export function getDescendants(agents: AgentDef[], agentId: string): AgentDef[] {
	const childrenOf = new Map<string, AgentDef[]>();
	for (const a of agents) {
		if (!a.parentId) continue;
		const list = childrenOf.get(a.parentId) ?? [];
		list.push(a);
		childrenOf.set(a.parentId, list);
	}
	const out: AgentDef[] = [];
	const seen = new Set<string>([agentId]);
	const stack = [...(childrenOf.get(agentId) ?? [])];
	while (stack.length) {
		const a = stack.pop()!;
		if (seen.has(a.id)) continue;
		seen.add(a.id);
		out.push(a);
		for (const c of childrenOf.get(a.id) ?? []) stack.push(c);
	}
	return out;
}

/** True when `candidate` is a strict descendant of `ancestorId`. */
export function isDescendant(agents: AgentDef[], candidateId: string, ancestorId: string): boolean {
	if (candidateId === ancestorId) return false;
	const byId = new Map(agents.map((a) => [a.id, a]));
	const seen = new Set<string>();
	let cur = byId.get(candidateId);
	while (cur?.parentId) {
		if (cur.parentId === ancestorId) return true;
		if (seen.has(cur.parentId)) return false;
		seen.add(cur.parentId);
		cur = byId.get(cur.parentId);
	}
	return false;
}

/** Find the layer-1 ancestor of an agent (or the agent itself if it is layer 1). */
export function findLayer1Ancestor(agents: AgentDef[], agentId: string): AgentDef | null {
	const byId = new Map(agents.map((a) => [a.id, a]));
	let cur = byId.get(agentId);
	const seen = new Set<string>();
	while (cur) {
		if (cur.layer === 1) return cur;
		if (!cur.parentId || seen.has(cur.id)) return null;
		seen.add(cur.id);
		cur = byId.get(cur.parentId);
	}
	return null;
}

export function renderTreeRows(
	agents: AgentDef[],
	rootAgentId: string,
	opts: TreeRenderOptions = {},
): TreeRow[] {
	const root = buildTree(agents, rootAgentId);
	if (!root) return [];
	const rows: TreeRow[] = [];
	const showTask = opts.showTask ?? false;
	const showId = opts.showId ?? false;
	const showStatus = opts.showStatus ?? true;
	const maxTask = opts.maxTask ?? 32;
	const peersMap = opts.talkingPeers ?? {};

	const walk = (node: TreeNode, prefix: string, branch: string, depth: number) => {
		const a = node.agent;
		const peers = peersMap[a.id] ?? [];
		const talking = peers.length > 0;
		let content = `[L${a.layer}] ${a.name}`;
		if (showId) content += ` (${a.id})`;
		if (showStatus) content += `  ${statusGlyph(a.status, opts.tick)} ${statusLabel(a.status)}`;
		if (peers.length) content += `  ⇄ ${peers.join(", ")}`;
		if (showTask && a.task) {
			const snippet = oneLine(a.task, maxTask);
			if (snippet) content += `  — ${snippet}`;
		}
		const rowPrefix = prefix + branch;
		rows.push({
			agentId: a.id,
			depth,
			layer: a.layer,
			name: a.name,
			status: a.status,
			prefix: rowPrefix,
			content,
			line: rowPrefix + content,
			talking,
		});
		const childPrefix = prefix + (depth === 0 ? "" : branch === "└─ " ? "   " : "│  ");
		node.children.forEach((child, idx) => {
			const isLast = idx === node.children.length - 1;
			walk(child, childPrefix, isLast ? "└─ " : "├─ ", depth + 1);
		});
	};

	walk(root, "", "", 0);
	return rows;
}

export function treeText(agents: AgentDef[], rootAgentId: string, opts: TreeRenderOptions = {}): string {
	const rows = renderTreeRows(agents, rootAgentId, opts);
	return rows.map((r) => r.line).join("\n");
}

/** A compact summary of agents in a layer/status, for prompts. */
export function summarizeAgents(agents: AgentDef[], rootAgentId: string): string {
	const root = buildTree(agents, rootAgentId);
	if (!root) return "(no agents)";
	const counts = new Map<AgentStatus, number>();
	for (const a of agents) counts.set(a.status, (counts.get(a.status) ?? 0) + 1);
	const parts = [...counts.entries()].map(([s, n]) => `${n} ${s}`);
	return `${agents.length} agents (${parts.join(", ")})`;
}

export { truncatePlain };
