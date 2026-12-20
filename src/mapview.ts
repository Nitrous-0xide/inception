/**
 * Agent map view: the CLI FAMILY TREE for the TUI right pane (and full screen).
 *
 * This module is PURE layout: it never clocks, never reads the disk, never
 * touches ANSI styling. It turns the agent family (a tree) into a list of
 * `MapRow`s made of role-tagged `MapSpan`s. The renderer (src/render.ts) is
 * responsible for colouring, background, selection marker and padding each row
 * to the pane width.
 *
 * ONE RENDERER LIVES HERE — `renderFamilyTree`. It is a plain-text, top-down
 * family tree, the ONLY map the TUI draws (split pane AND full screen):
 *
 *     [L0] TO  ◉ running
 *     ├─ [L1] Alice  ◉ running
 *     │  └─ [L2] Amy  ○ idle
 *     └─ [L1] Bob  ◉ running
 *
 *   - the root (TO, resolved from `rootAgentId`) is the first row, unprefixed;
 *   - every other agent is a child of its `parentId`, in the order the agents
 *     are given, drawn depth-first;
 *   - the connector vocabulary is ONLY `├─ `, `└─ `, `│  `, `   ` (+ the
 *     leading two-column pad) — box drawing, never a ring, a robot or a dot;
 *   - a row that does not fit the pane width is clipped from the RIGHT, and a
 *     connector prefix that would eat the whole row is elided from the LEFT
 *     with a `…` so a deeply nested agent is still named;
 *   - when the tree is taller than `height`, the rows are WINDOWED around the
 *     selected agent so the row the user is reading is always on screen, and
 *     the cut is reported with `… N more agents` rows (above and/or below the
 *     window) — the row count NEVER exceeds `height`. With the selection inside
 *     the first window the layout is simply the first `height - 1` rows plus one
 *     trailing overflow row;
 *   - an agent whose parent is not on the map (hidden, unknown, or missing) is
 *     drawn as a child of the root, so nobody disappears; a cycle cannot spin
 *     (every agent is drawn at most once) and any agent left unreachable by the
 *     first walk is attached under the root in the same way.
 *
 * HIDDEN AGENTS — by default the map shows LIVE WORK only: TO (the resolved
 * root, always, whatever its status), every agent that is running / queued /
 * error, and the SELECTED agent even while idle (the user is reading its
 * transcript). Hidden: idle agents (finished, nothing happening) and cancelled /
 * dismissed agents — a dismissed agent stays in the session snapshot, so it has
 * to be filtered out here or it would keep a row forever. Cancelled wins over
 * selected.
 *
 * `includeAll: true` (the FULL-SCREEN map) bypasses that filter completely:
 * every agent passed in gets a row — idle, cancelled and dismissed included —
 * so the whole hierarchy is visible and nothing has to be re-parented onto the
 * root. The default (false / undefined) is the compact live-only view the split
 * pane draws.
 *
 * LINKS — who is talking to whom stays visible: each visible link (both
 * endpoints on the map) appends a `⇄ <peer>` marker to its SENDER's row. A link
 * touching a hidden agent is dropped, so there is no dangling arrow.
 *
 * The old graphical stack (`src/mapgfx.ts`, the radial `renderRoundMap` canvas
 * with robot faces, orbit dots and dotted link paths, and the row view with its
 * `══●══` wire connectors) was deleted on purpose — see `test/family-tree.test.ts`
 * for the guard that keeps it deleted.
 */

import type { AgentDef, AgentStatus } from "./types";
import { oneLine, plainWidth, stripAnsi, truncatePlain } from "./format";
import { statusGlyph, statusLabel } from "./tree";

// ---------------------------------------------------------------------------
// Public types (contract — other modules code against these)
// ---------------------------------------------------------------------------

export type MapRole =
	| "pad"
	| "prefix"
	| "layer"
	| "name"
	| "status"
	| "wire"
	| "dot"
	| "peer"
	| "task"
	| "sep"
	| "more";

export interface MapSpan {
	text: string;
	role: MapRole;
	/** For role === "name" | "layer" | "peer": the layer of the agent this span belongs to (for colouring). */
	layer?: number;
	/** For role === "status": the agent status (for glyph/label colouring). */
	status?: AgentStatus;
}

export interface MapRow {
	spans: MapSpan[];
	/** Agent this row belongs to (absent on placeholder rows). */
	agentId?: string;
	selected?: boolean;
	/** True when this row's agent participates in at least one active link. */
	talking?: boolean;
}

export interface MapLinkLike {
	key?: string;
	aId: string;
	bId: string;
	aName: string;
	bName: string;
	aLayer: number;
	bLayer: number;
	lastFrom: "a" | "b";
	preview?: string;
}

export interface MapOptions {
	width: number; // pane width in columns
	height: number; // max rows to return
	tick: number; // animation tick (running spinner phase)
	selectedAgentId: string;
	rootAgentId: string;
	showTask?: boolean;
	/**
	 * Draw the WHOLE family, not just the live work (the full-screen map).
	 *
	 * When true the live-work status filter is bypassed entirely: every agent
	 * passed in gets a row — `idle`, `cancelled` and dismissed agents included —
	 * and no link is dropped for status reasons. Default (false / undefined) is
	 * the compact live-only view the split pane draws, byte-identical to before.
	 */
	includeAll?: boolean;
	links: MapLinkLike[];
	agents: AgentDef[];
}

// ---------------------------------------------------------------------------
// Glyphs & small helpers
// ---------------------------------------------------------------------------

/** Leading gutter of every row. The renderer swaps it for `▸ ` when selected. */
const PAD = "  ";
/** Branch connectors — the ONLY structural glyphs the tree draws. */
const BRANCH_MID = "├─ ";
const BRANCH_LAST = "└─ ";
/** Continuation under a mid sibling: keeps the vertical rail alive. */
const CONT_RAIL = "│  ";
/** Continuation under the last sibling: nothing more to the left. */
const CONT_BLANK = "   ";
/** Elision mark for a connector prefix too deep for the pane. */
const ELLIPSIS = "…";
/** Marker in front of the peer a link talks to. */
const ARROW = "⇄";

/** Columns kept free for the row body when a prefix has to be elided. */
const MIN_BODY_COLS = 14;

/** Collapse control characters / newlines / tabs into renderable single-line text. */
function safeText(value: unknown): string {
	if (value === null || value === undefined) return "";
	return stripAnsi(String(value))
		.replace(/\r\n?/g, " ")
		.replace(/\t/g, "  ")
		.replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, "");
}

/** Single-line, non-empty display name. */
function safeName(value: unknown, fallback = "?"): string {
	const text = safeText(value).replace(/\s+/g, " ").trim();
	return text || fallback;
}

function safeNumber(value: unknown, fallback = 0): number {
	const n = typeof value === "number" ? value : Number(value);
	return Number.isFinite(n) ? n : fallback;
}

/** Layer as a non-negative integer; NaN / garbage collapses to 0. */
function layerOf(value: unknown): number {
	const n = safeNumber(value, 0);
	return Math.max(0, Math.trunc(n));
}

function statusOf(value: unknown): AgentStatus {
	switch (value) {
		case "idle":
		case "running":
		case "queued":
		case "error":
		case "cancelled":
			return value;
		default:
			return "idle";
	}
}

/**
 * Resolve which agent is TO (the root of the tree). Falls back to a layer-0
 * agent without a parent when `rootAgentId` is missing or does not match
 * anything, so the map still has a root to draw.
 */
function resolveToAgent(agents: AgentDef[], rootAgentId: string): AgentDef | null {
	if (rootAgentId) {
		const exact = agents.find((a) => String(a.id ?? "") === rootAgentId);
		if (exact) return exact;
	}
	return agents.find((a) => layerOf(a.layer) === 0 && !a.parentId) ?? null;
}

/** Statuses that count as live work, i.e. worth a row on the map. */
const LIVE_STATUSES: readonly AgentStatus[] = ["running", "queued", "error"];

/**
 * The agents that belong on the map. The map shows LIVE WORK only:
 *
 *  - TO (the resolved root) is ALWAYS visible, whatever its status — a cancelled
 *    or idle TO must never blank the map.
 *  - every other agent is visible while it is running, queued or error; `idle`
 *    (finished, nothing happening) and `cancelled` (dismissed by the runtime,
 *    still present in the session snapshot) are hidden.
 *  - EXCEPT the currently selected agent, which stays visible even when idle —
 *    the user is reading its transcript, so it must not vanish from the map.
 *    Cancelled still wins: a selected but cancelled agent stays hidden.
 *
 * `includeAll` (the FULL-SCREEN map) bypasses the filter COMPLETELY: every agent
 * passed in is returned, in the order it was given, whatever its status. The
 * whole hierarchy is on screen, so nothing is hidden and nothing is re-parented.
 */
function visibleAgents(agents: AgentDef[], toId: string, selectedId: string, includeAll = false): AgentDef[] {
	if (includeAll) return agents.slice();
	const selected = typeof selectedId === "string" ? selectedId : "";
	const out: AgentDef[] = [];
	for (const a of agents) {
		const id = String(a.id ?? "");
		const status = statusOf(a.status);
		if (id !== "" && toId !== "" && id === toId) {
			out.push(a);
			continue;
		}
		if (LIVE_STATUSES.includes(status)) {
			out.push(a);
			continue;
		}
		if (status !== "cancelled" && id !== "" && selected !== "" && id === selected) {
			out.push(a);
			continue;
		}
		// idle / cancelled: hidden (and its links with it).
	}
	return out;
}

/**
 * Drop the links that touch an agent we deliberately hid (idle or cancelled), so
 * no `⇄` arrow points at a node that is not on the map.
 */
function visibleLinks(links: MapLinkLike[], hidden: Set<string>): MapLinkLike[] {
	if (hidden.size === 0) return links;
	return links.filter((l) => {
		const aId = String(l.aId ?? "");
		const bId = String(l.bId ?? "");
		return !hidden.has(aId) && !hidden.has(bId);
	});
}

/** The ids that were dropped from the map (idle / cancelled, and not TO). */
function hiddenIds(parsed: AgentDef[], visible: AgentDef[]): Set<string> {
	const shown = new Set<string>();
	for (const a of visible) {
		const id = String(a.id ?? "");
		if (id) shown.add(id);
	}
	const hidden = new Set<string>();
	for (const a of parsed) {
		const id = String(a.id ?? "");
		if (id && !shown.has(id)) hidden.add(id);
	}
	return hidden;
}

function spansWidth(spans: MapSpan[]): number {
	let w = 0;
	for (const s of spans) w += plainWidth(s.text);
	return w;
}

/** Drop empty spans and cut the tail so the row's plain text is <= maxW columns. */
function clipSpans(spans: MapSpan[], maxW: number): MapSpan[] {
	if (maxW <= 0) return [];
	const out: MapSpan[] = [];
	let used = 0;
	for (const span of spans) {
		const text = span.text ?? "";
		if (!text) continue;
		const w = plainWidth(text);
		if (used + w <= maxW) {
			out.push(span);
			used += w;
			continue;
		}
		const room = maxW - used;
		if (room <= 0) break;
		// Whitespace never gets an ellipsis: just take as many columns as fit.
		const cut = /^\s*$/.test(text) ? " ".repeat(Math.min(room, w)) : truncatePlain(text, room);
		if (cut) {
			out.push({ ...span, text: cut });
			used += plainWidth(cut);
		}
		break;
	}
	return out;
}

/**
 * Fit a connector prefix into `budget` columns, eliding from the LEFT.
 *
 * A deep tree on a narrow pane would otherwise spend every column on `│  `
 * rails and show no name at all. Connector glyphs are all single-width, so the
 * tail is a plain slice with an `…` in front of it — the levels nearest the
 * agent (the ones that say "child of the previous row") are the ones kept.
 */
function elidePrefix(prefix: string, budget: number): string {
	if (!prefix) return "";
	if (plainWidth(prefix) <= budget) return prefix;
	if (budget <= 0) return "";
	if (budget === 1) return ELLIPSIS;
	const keep = budget - 1;
	const chars = [...prefix];
	return ELLIPSIS + chars.slice(Math.max(0, chars.length - keep)).join("");
}

/**
 * The peer names each agent is talking to, keyed by the SENDER's agent id.
 * Order follows the link list, names are de-duplicated, and a link whose sender
 * is unknown still gets a row entry (the arrow simply dangles from nobody).
 */
function peersBySender(links: MapLinkLike[]): Map<string, string[]> {
	const out = new Map<string, string[]>();
	for (const link of links) {
		if (!link || typeof link !== "object") continue;
		const fromA = link.lastFrom !== "b";
		const senderId = String((fromA ? link.aId : link.bId) ?? "");
		const peerName = safeName(fromA ? link.bName : link.aName);
		if (!senderId || !peerName) continue;
		const list = out.get(senderId) ?? [];
		if (!list.includes(peerName)) list.push(peerName);
		out.set(senderId, list);
	}
	return out;
}

// ---------------------------------------------------------------------------
// The family tree
// ---------------------------------------------------------------------------

/** One planned row: the agent plus the connector prefix that leads to it. */
export interface TreePlan {
	agent: AgentDef;
	prefix: string;
	peers: string[];
}

/**
 * Lay out the family tree as rows.
 *
 * Order: the root first, then each agent's children depth-first in the order the
 * agents were given. Anyone whose parent is not on the map — hidden, unknown, a
 * self-parent, or a cycle that never reaches the root — is attached under the
 * root (real children first, then the orphans, in agent order). Every agent is
 * visited at most once, so a cycle cannot spin or duplicate a row.
 *
 * With `opts.includeAll === true` (the FULL-SCREEN map) the live-work status
 * filter is skipped — every agent gets a row — so the orphan path is only left
 * for genuinely parentless / cyclic / unknown-parent agents. The rules above
 * (orphan attaches to root, no cycles, each agent drawn at most once) are
 * unchanged.
 */
export function planFamilyTree(opts: MapOptions): TreePlan[] {
	const o = (opts ?? ({} as MapOptions)) as MapOptions;
	const rawAgents = Array.isArray(o.agents) ? o.agents : [];
	const parsed = rawAgents.filter((a) => a && typeof a === "object") as AgentDef[];
	if (parsed.length === 0) return [];

	const rootId = typeof o.rootAgentId === "string" ? o.rootAgentId : "";
	const root = resolveToAgent(parsed, rootId);
	if (!root) return [];
	const toId = String(root.id ?? "");

	const selectedId = typeof o.selectedAgentId === "string" ? o.selectedAgentId : "";
	// `includeAll` (the full-screen map) skips the live-work filter: every agent
	// gets a row, so the whole hierarchy is drawn.
	const includeAll = o.includeAll === true;
	const agents = visibleAgents(parsed, toId, selectedId, includeAll);
	if (agents.length === 0) return [];

	const shown = new Set(agents.map((a) => String(a.id ?? "")).filter((id) => id !== ""));
	const kids = new Map<string, AgentDef[]>();
	for (const a of agents) {
		const id = String(a.id ?? "");
		const parentId = a.parentId === null || a.parentId === undefined ? "" : String(a.parentId);
		if (!id || id === toId) continue;
		if (!parentId || parentId === id || !shown.has(parentId)) continue; // orphan: handled below
		const list = kids.get(parentId) ?? [];
		list.push(a);
		kids.set(parentId, list);
	}

	const rawLinks = Array.isArray(o.links) ? o.links : [];
	const parsedLinks = rawLinks.filter((l) => l && typeof l === "object") as MapLinkLike[];
	const links = visibleLinks(parsedLinks, hiddenIds(parsed, agents));
	const peers = peersBySender(links);

	// The root's children: its real children first, in agent order, then every
	// ORPHAN — an agent whose parent is missing, hidden, unknown, itself, or part
	// of a cycle that never touches the root — so nobody is dropped from the map.
	// An orphan that is a descendant of an already-attached orphan is NOT added:
	// it will be drawn under that one (otherwise it would double as a sibling and
	// leave a `├─ ` with no `└─ ` behind it).
	const rootChildren = [...(kids.get(toId) ?? [])];
	const reach = new Set<string>();
	const markReach = (agent: AgentDef): void => {
		const id = String(agent.id ?? "");
		if (!id || reach.has(id)) return;
		reach.add(id);
		for (const child of kids.get(id) ?? []) markReach(child);
	};
	reach.add(toId);
	for (const child of rootChildren) markReach(child);

	const orphanDescendants = new Set<string>();
	const markOrphanTree = (agent: AgentDef, guard: Set<string>): void => {
		const id = String(agent.id ?? "");
		if (!id || guard.has(id)) return;
		guard.add(id);
		orphanDescendants.add(id);
		for (const child of kids.get(id) ?? []) markOrphanTree(child, guard);
	};
	for (const a of agents) {
		const id = String(a.id ?? "");
		if (!id || id === toId || reach.has(id)) continue;
		if (orphanDescendants.has(id)) continue; // already drawn under an orphan above
		rootChildren.push(a);
		markOrphanTree(a, new Set<string>());
	}

	const plan: TreePlan[] = [];
	const seen = new Set<string>();

	/**
	 * `rail` is the continuation drawn to the LEFT of a child's own branch: the
	 * parent's `rail` plus `│  ` while the parent still has a sibling below it, or
	 * `   ` when the parent was the last child. It must be built from the PARENT'S
	 * last-ness, never from the child's own branch, or a grandchild would read
	 * `├─    └─ ` instead of `│  └─ `.
	 */
	const walk = (agent: AgentDef, prefix: string, rail: string, isRoot: boolean): void => {
		const id = String(agent.id ?? "");
		if (id && seen.has(id)) return;
		if (id) seen.add(id);
		plan.push({ agent, prefix, peers: peers.get(id) ?? [] });
		const children = isRoot ? rootChildren : id ? kids.get(id) ?? [] : [];
		let last = -1;
		for (let i = children.length - 1; i >= 0; i--) {
			const cid = String(children[i]!.id ?? "");
			if (cid && seen.has(cid)) continue;
			last = i;
			break;
		}
		children.forEach((child, idx) => {
			const isLast = idx === last;
			const branch = isLast ? BRANCH_LAST : BRANCH_MID;
			walk(child, rail + branch, rail + (isLast ? CONT_BLANK : CONT_RAIL), false);
		});
	};

	walk(root, "", "", true);

	// A safety net: anything still unreached (only possible if the orphan pass
	// above could not place it) hangs off the root, so no agent is ever lost.
	const strays = agents.filter((a) => {
		const id = String(a.id ?? "");
		return id !== "" && !seen.has(id);
	});
	strays.forEach((stray, idx) => {
		const isLast = idx === strays.length - 1;
		walk(stray, isLast ? BRANCH_LAST : BRANCH_MID, isLast ? CONT_BLANK : CONT_RAIL, false);
	});

	return plan;
}

/**
 * The agent family as a plain-text tree, one `MapRow` per agent plus at most one
 * `… N more agents` row when the tree is taller than `height`.
 *
 * Every row's plain text is <= `width` columns and the row count is <= `height`.
 * Pure and deterministic: the same `MapOptions` always yields the same rows.
 *
 * `opts.includeAll` is threaded straight into `planFamilyTree` (and so into the
 * `visibleAgents` filter): true draws the whole family — idle, cancelled and
 * dismissed agents included — and false / undefined keeps the compact live-only
 * view. The `… N more agents` overflow row reports the real number of agents
 * that did not fit, whichever mode is in use.
 */
export function renderFamilyTree(opts: MapOptions): MapRow[] {
	const o = (opts ?? ({} as MapOptions)) as MapOptions;
	const width = Math.max(0, Math.trunc(safeNumber(o.width, 0)));
	const height = Math.max(0, Math.trunc(safeNumber(o.height, 0)));
	if (width <= 0 || height <= 0) return [];

	const tick = safeNumber(o.tick, 0);
	const showTask = o.showTask === true;
	const selectedId = typeof o.selectedAgentId === "string" ? o.selectedAgentId : "";
	const plan = planFamilyTree(o);

	// Columns the connector prefix may use: whatever is left after the gutter and
	// a body floor, so a deep node is still named on a narrow pane.
	const prefixBudget = Math.max(0, width - plainWidth(PAD) - MIN_BODY_COLS);

	const rows: MapRow[] = [];
	for (const { agent, prefix, peers } of plan) {
		const id = String(agent.id ?? "");
		const layer = layerOf(agent.layer);
		const status = statusOf(agent.status);
		const spans: MapSpan[] = [{ text: PAD, role: "pad" }];
		const lead = elidePrefix(prefix, prefixBudget);
		if (lead) spans.push({ text: lead, role: "prefix" });
		spans.push({ text: `[L${layer}] `, role: "layer", layer });
		spans.push({ text: safeName(agent.name), role: "name", layer });
		spans.push({ text: "  ", role: "sep" });
		spans.push({ text: statusGlyph(status, tick), role: "status", status });
		spans.push({ text: ` ${statusLabel(status)}`, role: "status", status });
		if (peers.length > 0) {
			spans.push({ text: `  ${ARROW} ${peers.join(", ")}`, role: "peer", layer });
		}
		const task = showTask ? oneLine(safeText(agent.task), 200) : "";
		if (task) {
			const used = spansWidth(spans);
			const budget = width - used - 4; // "  — " is 4 columns
			if (budget >= 4) {
				const snippet = oneLine(task, budget);
				if (snippet) {
					spans.push({ text: "  ", role: "sep" });
					spans.push({ text: `— ${snippet}`, role: "task" });
				}
			}
		}
		rows.push({
			spans: clipSpans(spans, width),
			agentId: id || undefined,
			selected: id !== "" && id === selectedId,
			talking: peers.length > 0,
		});
	}

	if (rows.length <= height) return rows;

	// Too tall: some rows have to go. The overflow is reported with a `… N more
	// agents` row that carries no agent id (it is a hint, not an agent).
	const moreRow = (hidden: number): MapRow => ({
		spans: clipSpans(
			[
				{ text: PAD, role: "pad" },
				{ text: `${ELLIPSIS} ${hidden} more agent${hidden === 1 ? "" : "s"}`, role: "more" },
			],
			width,
		),
	});

	// A one-row pane can only say how much was cut.
	if (height <= 1) return [moreRow(rows.length)];

	// WINDOW around the SELECTED agent: the row the user is reading must never be
	// scrolled out of the pane. While the selection sits inside the top window the
	// layout is exactly "the first height-1 rows + one trailing overflow row";
	// once it falls below the fold the window slides down and the cut is reported
	// on BOTH sides of it (`… N more agents` above and below).
	const selIdx = rows.findIndex((r) => r.selected === true);
	const topKeep = height - 1;
	if (selIdx < 0 || selIdx < topKeep) return [...rows.slice(0, topKeep), moreRow(rows.length - topKeep)];

	// Two overflow rows cost two slots; a pane too short for that keeps just the
	// selected row and reports the whole cut above it.
	const keep = height - 2;
	if (keep < 1) return [moreRow(rows.length - 1), rows[selIdx]!];

	const start = Math.max(0, Math.min(selIdx - keep + 1, rows.length - keep));
	const above = start;
	const below = rows.length - (start + keep);
	const out: MapRow[] = [];
	if (above > 0) out.push(moreRow(above));
	out.push(...rows.slice(start, start + keep));
	if (below > 0) out.push(moreRow(below));
	return out;
}

/** Plain text of a row (spans joined) — for tests and fallbacks. */
export function mapRowText(row: MapRow): string {
	if (!row || !Array.isArray(row.spans)) return "";
	let out = "";
	for (const span of row.spans) out += span?.text ?? "";
	return out;
}

/**
 * Total number of VISIBLE links represented in the rows.
 *
 * The tree draws one `⇄` marker per visible link, on its sender's row, so this
 * counts those markers: a link touching a hidden (idle/cancelled) agent is
 * dropped before drawing (see visibleLinks) and is not counted. Handy for
 * callers/tests that want to verify no visible link was lost.
 */
export function mapLinkCount(rows: MapRow[]): number {
	let n = 0;
	for (const row of rows ?? []) {
		for (const span of row?.spans ?? []) {
			if (span?.text && [...span.text].includes(ARROW)) n++;
		}
	}
	return n;
}
