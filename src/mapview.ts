/**
 * Agent map view: the BOXED GENEALOGY CHART for the TUI right pane (and full
 * screen).
 *
 * This module is PURE layout: it never clocks, never reads the disk, never
 * touches ANSI styling, and holds no module-level mutable state. It turns the
 * agent family (a tree) into a list of `MapRow`s made of role-tagged `MapSpan`s.
 * The renderer (src/render.ts) is responsible for colouring, background and
 * padding each row to the pane width.
 *
 * ONE RENDERER LIVES HERE — `renderFamilyTree`. It draws the family as a classic
 * genealogy chart: the root (TO, layer 0) on the TOP band, descendants hanging
 * BELOW, one horizontal band per generation, orthogonal connectors:
 *
 *     ┌──────────────┐
 *     │ [L0] TO ◉ running │
 *     └───────┬──────┘
 *             │
 *     ┌───────┴──────┐  ┌──────────────┐
 *     │ [L1] Alice ◉ │  │ [L1] Bob ○   │
 *     └──┬───────────┘  └──────────────┘
 *        │
 *     ┌──┴───────────┐
 *     │ [L2] Amy ○   │
 *     └──────────────┘
 *
 * GRAMMAR (the contract — do not improvise):
 *
 *   - A BOX is exactly 3 rows: a top border, a content row, a bottom border.
 *     Horizontal glyph `─`, vertical `│`, corners `┌ ┐ └ ┘`, tees `┬ ┴ ├ ┤ ┼`.
 *   - Every box has a CENTRE COLUMN, the middle of its interior
 *     (`left + 1 + floor((BOX_W - 2) / 2)`). A parent's vertical drop leaves its
 *     BOTTOM border at `┬` on that column and enters each child's TOP border at
 *     `┴` on the child's centre column. (A `┬`/`┴` is only ever drawn where a
 *     drop really leaves / enters: the root band has no `┴` on top, a leaf has
 *     no `┬` underneath.)
 *   - Between two generation bands there is EXACTLY ONE connector row. Its
 *     glyphs are chosen per column by a 4-bit connection mask — see the exported
 *     pure helper `boxGlyph(up, down, left, right)`. Every other column of a
 *     connector row is a space.
 *   - A parent with exactly ONE child draws a single `│` on the shared centre
 *     column (the tidy-tree rule below makes a single child's centre identical
 *     to its parent's, so this falls out of the mask arithmetic).
 *   - Vertical rhythm is therefore EXACTLY 4 rows per generation: 3 box rows +
 *     1 connector row. The LAST band has no connector row after it, so a chart
 *     with B bands is `4 * B - 1` rows tall.
 *   - All agents at the same TREE DEPTH share one horizontal band. Leaf slots
 *     are `BOX_W` wide with a 2-column gutter between siblings, laid out left to
 *     right; an internal node is centred over the span of its children (classic
 *     tidy-tree: leaf centres are sequential, a parent's centre is the midpoint
 *     of its first and last child's centre).
 *   - The root (layer 0, the TO) is the top band.
 *
 * BANDS ARE TREE DEPTH, NOT THE `layer` FIELD. In a well-formed family they
 * coincide. An agent whose parent was hidden / unknown is re-parented under the
 * root (see `planFamilyTree`), so it is drawn on band 1 — its own `[Ln]` chip
 * still shows its real layer, and the chip is the first thing dropped when a box
 * is narrow.
 *
 * BOX WIDTH adapts to the pane: the widest content that fits is chosen, clamped
 * to [BOX_MIN_W, BOX_MAX_W] = [8, 22], and shrunk toward the minimum before the
 * chart resorts to horizontal scrolling. Content priority, highest first:
 *
 *   a. the agent NAME          (never dropped; `…`-truncated only as a last resort)
 *   b. the status GLYPH        (from statusGlyph)
 *   c. the `⇄ <peer>` marker   (only when the agent has peers)
 *   d. the `[L1]` layer chip   (dropped once the box is too narrow)
 *   e. the status WORD         ("running"; dropped before the layer chip)
 *
 *   wide   -> `│ [L1] Alice ◉ running ⇄ Bob │`
 *   narrow -> `│ Alice ◉ │`
 *
 * THE TASK is never squeezed into a box (it would steal width from the name and
 * could push the `⇄` marker out, making `mapLinkCount` depend on the selection).
 * Instead, when `showTask` is true, the SELECTED agent has a task, and the chart
 * still leaves one spare row of height, ONE trailing detail row is appended
 * after the chart:
 *
 *     ▸ [L2] Amy ◉ running — read the layout engine and rewrite it…
 *
 * It is a normal `MapRow` (role `"task"` for the task text, `agentId` set to the
 * selected agent, `selected` NOT set — the chart's content row is the one and
 * only `selected` row). It is appended AFTER windowing, so it can never displace
 * a chart row, and it never touches the 4-rows-per-generation rhythm.
 *
 * OVERFLOW — WIDTH: the chart is never wrapped. When it is wider than `width` it
 * is HORIZONTALLY WINDOWED so the selected box is fully visible (shifted so the
 * box's centre column is inside the pane, preferring the whole box). No scroll
 * marker is drawn: every returned row is a clean `min(chartWidth, width)`-column
 * slice, so the geometry stays intact for the tests. (The AGENT MAP header in
 * src/render.ts already reports the total agent/link counts, so the user is not
 * misled about there being more family off-screen.)
 *
 * OVERFLOW — HEIGHT: when the chart is taller than `height` it is windowed
 * around the SELECTED agent's BAND — the selected box stays visible — and the
 * cut is reported with `… N more agents` rows above and/or below the window,
 * where N is the number of agents ACTUALLY cut on that side (an agent counts as
 * cut when its content row is outside the window). The row count never exceeds
 * `height`. `height <= 1` and `width <= 0` return something safe, never throw.
 *
 * HIDDEN AGENTS — by default the map shows LIVE WORK only: TO (the resolved
 * root, always, whatever its status), every agent that is running / queued /
 * error, and the SELECTED agent even while idle (the user is reading its
 * transcript). Hidden: idle agents (finished, nothing happening) and cancelled /
 * dismissed agents — a dismissed agent stays in the session snapshot, so it has
 * to be filtered out here or it would keep a box forever. Cancelled wins over
 * selected.
 *
 * `includeAll: true` (the FULL-SCREEN map) bypasses that filter completely:
 * every agent passed in gets a box — idle, cancelled and dismissed included — so
 * the whole hierarchy is visible and nothing has to be re-parented onto the
 * root. The default (false / undefined) is the compact live-only view the split
 * pane draws.
 *
 * LINKS — who is talking to whom stays visible: each visible link (both
 * endpoints on the map) puts a `⇄ <peer>` marker inside its SENDER's box. A link
 * touching a hidden agent is dropped, so there is no dangling arrow. At a very
 * narrow box the marker itself may be dropped (the name wins) — `mapLinkCount`
 * then reports the markers that were actually drawn.
 *
 * `planFamilyTree` (exported, imported by tests) returns the whole layout in
 * CHART COORDINATES:
 *
 *   interface TreePlan {
 *     root: TreePlanNode | null;   // null when there is nothing to draw
 *     nodes: TreePlanNode[];       // every node, sorted by (depth, x)
 *     boxWidth: number;            // BOX_W in columns (>= 2; 0 when empty)
 *     width: number;               // chart width in columns (0 when empty)
 *     height: number;              // number of generation bands
 *     rootId: string;              // id of the resolved root ("" when empty)
 *     leafCount: number;           // number of leaf slots used
 *   }
 *
 *   interface TreePlanNode {
 *     agent: AgentDef;
 *     id: string;
 *     name: string;        // safeName(agent.name)
 *     layer: number;       // the agent's OWN layer (the `[Ln]` chip)
 *     status: AgentStatus;
 *     depth: number;       // band index, 0 = the top band (the root)
 *     x: number;           // column of the box's LEFT border
 *     centre: number;      // column of the box's centre column
 *     children: TreePlanNode[];
 *     peers: string[];     // peer names this agent is talking to
 *   }
 *
 * The old indented `├─ / └─ ` branch list, its `│  `/`   ` continuation rails,
 * the `elidePrefix` helper and the per-row `▸ ` selection gutter are GONE.
 * `MapRole` still carries `"prefix"`, `"dot"` and `"wire"` so old rows cannot
 * type-break, but nothing here emits them any more.
 */

import type { AgentDef, AgentStatus } from "./types";
import { oneLine, plainWidth, stripAnsi, truncatePlain } from "./format";
import { statusGlyph, statusLabel } from "./tree";

// ---------------------------------------------------------------------------
// Public types (contract — other modules code against these)
// ---------------------------------------------------------------------------

export type MapRole =
	| "pad"
	/** Box frame glyphs: `┌ ┐ └ ┘ ─ │ ┬ ┴`. */
	| "box"
	/** Connector-row glyphs between two generation bands. */
	| "connector"
	| "layer"
	| "name"
	| "status"
	| "peer"
	| "task"
	| "sep"
	| "more"
	// ---- legacy roles: kept so an old MapRow cannot type-break, NEVER emitted.
	| "prefix"
	| "dot"
	| "wire";

export interface MapSpan {
	/** A shared band can contain many siblings. Only this box is selected. */
	selectedBox?: boolean;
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
	 * passed in gets a box — `idle`, `cancelled` and dismissed agents included —
	 * and no link is dropped for status reasons. Default (false / undefined) is
	 * the compact live-only view the split pane draws, byte-identical to before.
	 */
	includeAll?: boolean;
	links: MapLinkLike[];
	agents: AgentDef[];
	zoom?: number;
	panX?: number;
	panY?: number;
}

// ---------------------------------------------------------------------------
// Glyphs & small helpers
// ---------------------------------------------------------------------------

/** Horizontal rule. */
const H = "─";
/** Vertical rule. */
const V = "│";
/** Elision mark. */
const ELLIPSIS = "…";
/** Marker in front of the peer a link talks to. */
const ARROW = "⇄";
/** Prefix of the trailing task-detail row. */
const DETAIL_MARK = "▸";

/** Columns between two sibling leaf slots. */
const GUTTER = 2;
/** Box width bounds. */
const BOX_MIN_W = 8;
const BOX_MAX_W = 22;
/** Rows per generation band: top border, content, bottom border. */
const BAND_ROWS = 3;
/** Rows per generation in total: the band plus ONE connector row. */
const BAND_PITCH = BAND_ROWS + 1;

/**
 * The 4-bit connector glyph: which of up / down / left / right a line continues
 * into at one column of a connector row.
 *
 *   none -> " "      up -> "│"          down -> "│"        left -> "─"
 *   right -> "─"     up+down -> "│"     left+right -> "─"
 *   down+right -> "┌"   down+left -> "┐"   up+right -> "└"   up+left -> "┘"
 *   left+right+down -> "┬"   left+right+up -> "┴"
 *   up+down+right -> "├"     up+down+left -> "┤"
 *   up+down+left+right -> "┼"
 *
 * Pure, total, and the ONLY place connector glyphs are chosen — the chart's
 * connector rows are rendered by asking this function per column, so the
 * geometry tests and the renderer can never disagree.
 */
export function boxGlyph(up: boolean, down: boolean, left: boolean, right: boolean): string {
	const u = up === true;
	const d = down === true;
	const l = left === true;
	const r = right === true;
	if (u && d) {
		if (l && r) return "┼";
		if (l) return "┤";
		if (r) return "├";
		return V;
	}
	if (u) {
		if (l && r) return "┴";
		if (l) return "┘";
		if (r) return "└";
		return V;
	}
	if (d) {
		if (l && r) return "┬";
		if (l) return "┐";
		if (r) return "┌";
		return V;
	}
	if (l && r) return H;
	if (l) return H;
	if (r) return H;
	return " ";
}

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

/** Statuses that count as live work, i.e. worth a box on the map. */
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
 * Fit `spans` into EXACTLY `width` columns by appending a `pad` span. A span
 * that would overflow is clipped (and the rest dropped) — a safety net: the
 * callers here size their spans so this never triggers.
 */
function padSpans(spans: MapSpan[], width: number): MapSpan[] {
	const out: MapSpan[] = [];
	let used = 0;
	for (const span of spans) {
		const text = span.text ?? "";
		if (!text) continue;
		const w = plainWidth(text);
		if (used + w > width) {
			const room = width - used;
			if (room > 0) {
				const cut = /^\s*$/.test(text) ? " ".repeat(room) : truncatePlain(text, room);
				if (cut) {
					out.push({ ...span, text: cut });
					used += plainWidth(cut);
				}
			}
			break;
		}
		out.push(span);
		used += w;
	}
	if (used < width) out.push({ text: " ".repeat(width - used), role: "pad" });
	return out;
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
// The genealogy chart plan
// ---------------------------------------------------------------------------

/** One agent's BOX in chart coordinates. */
export interface TreePlanNode {
	agent: AgentDef;
	id: string;
	/** `safeName(agent.name)`. */
	name: string;
	/** The agent's OWN layer (what the `[Ln]` chip shows). */
	layer: number;
	status: AgentStatus;
	/** Band index: 0 is the top band (the root), descendants hang below. */
	depth: number;
	/** Column of the box's LEFT border (chart coordinates, 0-based). */
	x: number;
	/** Column of the box's CENTRE column (`x + 1 + floor((BOX_W - 2) / 2)`). */
	centre: number;
	children: TreePlanNode[];
	/** Peer names this agent is talking to (deduped, in link order). */
	peers: string[];
}

/**
 * The whole chart in chart coordinates. See the module header for the full
 * description — this replaced the old `{ agent, prefix, peers }[]` list plan
 * when the map became a boxed genealogy chart.
 */
export interface TreePlan {
	root: TreePlanNode | null;
	/** Every node, sorted by (depth, x): band 0 left-to-right, then band 1, … */
	nodes: TreePlanNode[];
	/** BOX_W in columns (>= 2; 0 when there is nothing to draw). */
	boxWidth: number;
	/** Total chart width in columns (0 when there is nothing to draw). */
	width: number;
	/** Number of generation bands (0 when there is nothing to draw). */
	height: number;
	/** Id of the resolved root ("" when there is nothing to draw). */
	rootId: string;
	/** Number of leaf slots the layout consumed. */
	leafCount: number;
}

/** The empty plan: no root, no boxes, nothing to draw. */
function emptyPlan(): TreePlan {
	return { root: null, nodes: [], boxWidth: 0, width: 0, height: 0, rootId: "", leafCount: 0 };
}

/** Width of `[Ln] ` — the layer chip. */
function chipText(layer: number): string {
	return `[L${layer}] `;
}

/**
 * How wide the content row would like to be for this node, with NOTHING dropped:
 * `[Ln] Name ◉ running ⇄ peer`. Used only to pick BOX_W — the actual content is
 * composed later against the real interior width.
 */
function idealInnerWidth(node: { name: string; layer: number; status: AgentStatus; peers: string[] }): number {
	let w = plainWidth(chipText(node.layer)) + plainWidth(node.name);
	w += 1 + 1; // " " + the status glyph (always one column)
	w += 1 + plainWidth(statusLabel(node.status)); // " running"
	if (node.peers.length > 0) w += 3 + plainWidth(node.peers.join(", ")); // " ⇄ " + names
	return w;
}

/**
 * The box CONTENT (the interior, `innerW` columns, no frame) for one node.
 *
 * Candidates are tried richest-first and the first one that fits wins, which is
 * exactly the contract's drop order: the status word goes first, then the layer
 * chip, then the `⇄` marker, then the status glyph, and the name is truncated
 * only when nothing else is left. The result is always exactly `innerW` wide.
 */
function boxContentSpans(
	node: TreePlanNode,
	innerW: number,
	tick: number,
): { spans: MapSpan[]; talking: boolean } {
	const chip = chipText(node.layer);
	const glyph = statusGlyph(node.status, tick);
	const word = statusLabel(node.status);
	const peerNames = node.peers.join(", ");
	const hasPeers = node.peers.length > 0;

	const chipW = plainWidth(chip);
	const nameW = plainWidth(node.name);
	const glyphW = plainWidth(glyph);
	const wordW = plainWidth(word);
	const peerW = hasPeers ? 3 + plainWidth(peerNames) : 0; // " ⇄ " + names

	type Cand = { chip: boolean; word: boolean; peers: boolean };
	const cands: Cand[] = [
		{ chip: true, word: true, peers: true },
		{ chip: true, word: false, peers: true },
		{ chip: false, word: false, peers: true },
		{ chip: true, word: true, peers: false },
		{ chip: true, word: false, peers: false },
		{ chip: false, word: false, peers: false },
	];

	// Fixed width of a candidate, ignoring the peer marker.
	const baseW = (c: Cand): number =>
		(c.chip ? chipW : 0) + nameW + 1 + glyphW + (c.word ? 1 + wordW : 0);

	let chosen: Cand | null = null;
	let peerText = "";
	for (const c of cands) {
		if (!c.peers || !hasPeers) {
			if (baseW(c) <= innerW) {
				chosen = c;
				break;
			}
			continue;
		}
		if (baseW(c) + peerW <= innerW) {
			chosen = c;
			peerText = ` ${ARROW} ${peerNames}`;
			break;
		}
		// The full peer list is too wide: truncate the names, but only if at
		// least one character of a name survives (" ⇄ " costs three columns).
		const budget = innerW - baseW(c) - 3;
		if (budget >= 1) {
			const cut = truncatePlain(peerNames, budget);
			if (cut) {
				chosen = c;
				peerText = ` ${ARROW} ${cut}`;
				break;
			}
		}
	}

	// Nothing but the name fits: keep the name (truncated as a LAST resort) and
	// drop the glyph too, so the name gets every column there is.
	if (!chosen) {
		return {
			spans: padSpans([{ text: truncatePlain(node.name, innerW), role: "name", layer: node.layer }], innerW),
			talking: hasPeers,
		};
	}

	const spans: MapSpan[] = [];
	if (chosen.chip) spans.push({ text: chip, role: "layer", layer: node.layer });
	spans.push({ text: node.name, role: "name", layer: node.layer });
	spans.push({ text: " ", role: "sep" });
	spans.push({ text: glyph, role: "status", status: node.status });
	if (chosen.word) spans.push({ text: ` ${word}`, role: "status", status: node.status });
	if (peerText) spans.push({ text: peerText, role: "peer", layer: node.layer });
	return { spans: padSpans(spans, innerW), talking: hasPeers };
}

/** One border line of a box: corners plus `─`, with `mid` at the centre column. */
function boxBorder(boxW: number, cornerL: string, cornerR: string, mid: string): string {
	const inner = Math.max(0, boxW - 2);
	const ci = Math.floor(inner / 2);
	let out = cornerL;
	for (let i = 0; i < inner; i++) out += i === ci ? mid : H;
	return out + cornerR;
}

/**
 * Lay the family out as a boxed genealogy chart.
 *
 * WHO IS ON THE MAP is unchanged (see `visibleAgents`): the live-work filter by
 * default, everybody with `includeAll`. WHO IS WHOSE CHILD is unchanged too —
 * anyone whose parent is not on the map (hidden, unknown, a self-parent, or a
 * cycle that never reaches the root) is attached under the root, real children
 * first, then the orphans in agent order; every agent is placed at most once, so
 * a cycle cannot spin or duplicate a box.
 *
 * WHAT IS NEW is the geometry: generation BANDS (one per tree depth, root on
 * top), a tidy-tree horizontal layout (leaf slots of BOX_W with a 2-column
 * gutter, internal nodes centred over their children) and a BOX_W that adapts to
 * `opts.width`.
 */
export function planFamilyTree(opts: MapOptions): TreePlan {
	const o = (opts ?? ({} as MapOptions)) as MapOptions;
	const rawAgents = Array.isArray(o.agents) ? o.agents : [];
	const parsed = rawAgents.filter((a) => a && typeof a === "object") as AgentDef[];
	if (parsed.length === 0) return emptyPlan();

	const rootId = typeof o.rootAgentId === "string" ? o.rootAgentId : "";
	const rootAgent = resolveToAgent(parsed, rootId);
	if (!rootAgent) return emptyPlan();
	const toId = String(rootAgent.id ?? "");

	const selectedId = typeof o.selectedAgentId === "string" ? o.selectedAgentId : "";
	const includeAll = o.includeAll === true;
	const agents = visibleAgents(parsed, toId, selectedId, includeAll);
	if (agents.length === 0) return emptyPlan();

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

	// ---- build the node tree (depth = band) --------------------------------
	const seen = new Set<string>([toId]);
	const build = (agent: AgentDef, depth: number): TreePlanNode => {
		const id = String(agent.id ?? "");
		const node: TreePlanNode = {
			agent,
			id,
			name: safeName(agent.name),
			layer: layerOf(agent.layer),
			status: statusOf(agent.status),
			depth,
			x: 0,
			centre: 0,
			children: [],
			peers: peers.get(id) ?? [],
		};
		const childAgents = depth === 0 ? rootChildren : (kids.get(id) ?? []);
		for (const c of childAgents) {
			const cid = String(c.id ?? "");
			if (!cid || seen.has(cid)) continue;
			seen.add(cid);
			node.children.push(build(c, depth + 1));
		}
		return node;
	};

	const root = build(rootAgent, 0);

	// A safety net: anything still unreached (only possible if the orphan pass
	// above could not place it) hangs off the root, so no agent is ever lost.
	const strays = agents.filter((a) => {
		const id = String(a.id ?? "");
		return id !== "" && !seen.has(id);
	});
	for (const stray of strays) {
		const sid = String(stray.id ?? "");
		if (!sid || seen.has(sid)) continue;
		seen.add(sid);
		root.children.push(build(stray, 1));
	}

	// ---- every node, and the widest content the family wants ---------------
	const nodes: TreePlanNode[] = [];
	const collect = (node: TreePlanNode): void => {
		nodes.push(node);
		for (const c of node.children) collect(c);
	};
	collect(root);

	let widest = 0;
	for (const n of nodes) {
		const w = idealInnerWidth(n);
		if (w > widest) widest = w;
	}

	// ---- BOX_W: the widest content that fits, clamped to [8, 22] -----------
	// A band with L leaves is `L * BOX_W + (L - 1) * GUTTER` columns wide, so the
	// leaf count (known before the x layout: it is the number of leaf slots the
	// tidy-tree walk will consume) tells us the largest BOX_W that still fits
	// `opts.width` without scrolling. We shrink toward BOX_MIN_W before we ever
	// resort to the horizontal window.
	let leafCount = 0;
	for (const n of nodes) if (n.children.length === 0) leafCount++;
	leafCount = Math.max(1, leafCount);

	// `widest` is an INNER width (idealInnerWidth counts no frame). The frame
	// costs FOUR columns, not two: the content row is `│ ` + CONTENT + ` │` and
	// has to be exactly `boxW` wide to line up with `boxBorder` above and below
	// it. So the box that can hold `widest` columns of content is `widest + 4`.
	const zoom = Math.max(0.5, Math.min(3, safeNumber(o.zoom, 1)));
	const want = Math.min(BOX_MAX_W * 2, Math.max(BOX_MIN_W, Math.round((widest + 4) * zoom)));
	const paneW = Math.max(0, Math.trunc(safeNumber(o.width, 0)));
	let boxW = want;
	if (paneW > 0) {
		const fit = Math.floor((paneW - GUTTER * (leafCount - 1)) / leafCount);
		if (fit < want) boxW = Math.max(BOX_MIN_W, fit);
	}
	boxW = Math.min(BOX_MAX_W, Math.max(BOX_MIN_W, boxW));

	// ---- tidy-tree x layout ------------------------------------------------
	// The centre column sits `offset` columns right of the box's left border.
	const offset = 1 + Math.floor((boxW - 2) / 2);
	let leafNext = 0;
	const place = (node: TreePlanNode): void => {
		if (node.children.length === 0) {
			node.x = leafNext * (boxW + GUTTER);
			leafNext++;
		} else {
			for (const c of node.children) place(c);
			const first = node.children[0]!;
			const last = node.children[node.children.length - 1]!;
			const mid = Math.floor((first.centre + last.centre) / 2);
			node.x = Math.max(0, mid - offset);
		}
		node.centre = node.x + offset;
	};
	place(root);

	let width = 0;
	for (const n of nodes) width = Math.max(width, n.x + boxW);

	let height = 0;
	for (const n of nodes) height = Math.max(height, n.depth + 1);

	nodes.sort((a, b) => a.depth - b.depth || a.x - b.x || a.id.localeCompare(b.id));

	return {
		root,
		nodes,
		boxWidth: boxW,
		width,
		height,
		rootId: toId,
		leafCount,
	};
}

// ---------------------------------------------------------------------------
// The chart rows
// ---------------------------------------------------------------------------

/**
 * The agent family as a BOXED GENEALOGY CHART: one `MapRow` per rendered text
 * line, top to bottom.
 *
 * Every row's plain text is <= `width` columns, the row count is <= `height`,
 * and the result is pure and deterministic: the same `MapOptions` always yields
 * byte-identical rows.
 *
 * Row roles: the box frame is `"box"`, the connector rows between generations are
 * a single `"connector"` span, the box interior is `"layer"` / `"name"` /
 * `"status"` / `"peer"`, the cut hints are `"more"`, the trailing task detail row
 * is `"task"`. `agentId` and `selected` are set on the CONTENT row of a box —
 * the row that carries the agent's name — and nowhere else; the frame rows of a
 * box are always the rows immediately above and below its content row (and carry
 * no `agentId`).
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
	if (!plan.root || plan.nodes.length === 0) return [];

	const boxW = plan.boxWidth;
	// The content row is `│ ` + CONTENT + ` │` = `innerW + 4` columns, and it
	// has to be EXACTLY `boxW` wide so it lines up with `boxBorder` above and
	// below it. `boxContentSpans` pads its spans to exactly the budget it is
	// given, so the budget is `boxW - 4`: two rails, two flanking spaces.
	const innerW = Math.max(0, boxW - 4);
	const chartW = plan.width;

	// Bands: one per tree depth, left to right. `plan.nodes` is already sorted by
	// (depth, x), so a single pass fills them.
	const bands: TreePlanNode[][] = [];
	for (const node of plan.nodes) {
		const band = bands[node.depth] ?? (bands[node.depth] = []);
		band.push(node);
	}

	/** One box's three rows, without the horizontal window applied yet. */
	const boxRows = (node: TreePlanNode): { top: MapRow; mid: MapRow; bot: MapRow } => {
		const hasParent = node.depth > 0;
		const hasKids = node.children.length > 0;
		const content = boxContentSpans(node, innerW, tick);
		const selected = node.id !== "" && node.id === selectedId;
		const midSpans: MapSpan[] = [
			{ text: V + " ", role: "box" },
			...content.spans,
			{ text: " " + V, role: "box" },
		];
		const frame = (cornerL: string, cornerR: string, mid: string): MapSpan[] => [
			{ text: boxBorder(boxW, cornerL, cornerR, mid), role: "box" },
		];
		return {
			top: { spans: frame("┌", "┐", hasParent ? "┴" : H), agentId: undefined },
			mid: {
				spans: midSpans,
				agentId: node.id || undefined,
				selected,
				talking: content.talking,
			},
			bot: { spans: frame("└", "┘", hasKids ? "┬" : H), agentId: undefined },
		};
	};

	/**
	 * One band's three rows: every box of the band side by side, the gaps between
	 * them plain padding, each row padded out to the full chart width so the
	 * columns of every band line up exactly.
	 *
	 * A band is ONE physical content row carrying SEVERAL boxes, so that row can
	 * only name ONE agent. Its metadata is therefore chosen, not accumulated:
	 *
	 *   - the row's `agentId` is the band's SELECTED agent when the band holds
	 *     it, and otherwise the band's FIRST box (the leftmost agent, in layout
	 *     order);
	 *   - `selected` / `talking` always describe that SAME agent, so the row's
	 *     flags never contradict its id, `selected` is true on exactly one row of
	 *     the whole chart, and the height window (which looks for `r.selected`)
	 *     finds the selected agent's own content row.
	 *
	 * The frame rows of a band carry no `agentId`: they belong to every box on
	 * the band at once.
	 */
	const bandRows = (band: TreePlanNode[]): MapRow[] => {
		const top: MapSpan[] = [];
		const mid: MapSpan[] = [];
		const bot: MapSpan[] = [];
		let col = 0;
		let owner: { agentId: string | undefined; selected: boolean } | null = null;
		// A band's content row is ONE physical row shared by every box on it, and
		// render.ts paints the WHOLE row (mapRowLine -> bg(talkingBg())), so
		// `talking` is OR'd across the band: the row talks when ANY box on it
		// carries a `⇄` marker. `selected` / `agentId` are NOT OR'd — those
		// describe one agent, so the first box claims them and the selected box
		// takes them over.
		let bandTalking = false;
		for (const node of band) {
			if (node.x > col) {
				const gap = " ".repeat(node.x - col);
				top.push({ text: gap, role: "pad" });
				mid.push({ text: gap, role: "pad" });
				bot.push({ text: gap, role: "pad" });
				col = node.x;
			}
			const rows = boxRows(node);
			top.push(...rows.top.spans);
			for (const span of rows.mid.spans) mid.push({ ...span, selectedBox: rows.mid.selected });
			bot.push(...rows.bot.spans);
			// First box claims the row; the SELECTED box takes it over wherever it
			// sits on the band.
			if (owner === null || rows.mid.selected === true) {
				owner = {
					agentId: rows.mid.agentId,
					selected: rows.mid.selected === true,
				};
			}
			if (rows.mid.talking === true) bandTalking = true;
			col = node.x + boxW;
		}
		// Pad every row out to the full chart width so the bands stay in column
		// lockstep even when a band ends left of the chart's right edge.
		const tail = Math.max(0, chartW - col);
		if (tail > 0) {
			top.push({ text: " ".repeat(tail), role: "pad" });
			mid.push({ text: " ".repeat(tail), role: "pad" });
			bot.push({ text: " ".repeat(tail), role: "pad" });
		}
		const midRow: MapRow = {
			spans: mid,
			agentId: owner?.agentId,
			selected: owner?.selected === true,
			talking: bandTalking,
		};
		return [{ spans: top }, midRow, { spans: bot }];
	};

	/**
	 * The ONE connector row between two generation bands.
	 *
	 * Every column is resolved by OR-ing the 4-bit masks its lines contribute:
	 *   - a parent with children drops DOWN from its centre column;
	 *   - every child is entered from ABOVE at its centre column;
	 *   - a parent with 2+ children draws a horizontal run between its first and
	 *     last child's centre column (left/right bits), and a parent with exactly
	 *     ONE child draws nothing horizontal — its centre IS the child's centre
	 *     (tidy-tree), so the two vertical bits collapse to a single `│`.
	 * The glyph then comes from `boxGlyph`, so the connector grammar has exactly
	 * one definition.
	 */
	const connectorRow = (upper: TreePlanNode[], lower: TreePlanNode[]): MapRow => {
		const up = new Set<number>();
		const down = new Set<number>();
		const left = new Set<number>();
		const right = new Set<number>();
		const add = (set: Set<number>, col: number): void => {
			if (col >= 0 && col < chartW) set.add(col);
		};
		for (const parent of upper) {
			const children = parent.children;
			if (children.length === 0) continue;
			// The bit means "the line continues in THIS direction FROM this cell",
			// so the drop to the children runs UP from the connector cell to the
			// parent's `┬`, and each child is entered by a line that runs DOWN
			// from the connector cell into the child's `┴`.
			add(up, parent.centre);
			for (const child of children) add(down, child.centre);
			if (children.length > 1) {
				const first = children[0]!.centre;
				const last = children[children.length - 1]!.centre;
				for (let c = first; c <= last; c++) {
					if (c > first) add(left, c);
					if (c < last) add(right, c);
				}
			}
		}
		// `lower` is not walked separately: every node below this connector is a
		// child of some node above it, so its `up` bit is already set.
		void lower;
		const chars: string[] = new Array(chartW).fill(" ");
		for (let c = 0; c < chartW; c++) {
			const g = boxGlyph(up.has(c), down.has(c), left.has(c), right.has(c));
			chars[c] = g;
		}
		return { spans: [{ text: chars.join(""), role: "connector" }] };
	};

	// ---- assemble: band, connector, band, connector, … ---------------------
	// `bandContentRow[b]` is the row index of band b's ONE content row (the row
	// that actually carries the boxes), and `bandAgents[b]` is how many REAL
	// agents that band holds. The height window needs both: an agent is shown
	// exactly when its band's content row survives the cut, so the `… N more
	// agents` hints have to be counted in AGENTS, never in rows.
	const rows: MapRow[] = [];
	const bandContentRow: number[] = [];
	const bandAgents: number[] = [];
	for (let b = 0; b < bands.length; b++) {
		const band = bands[b] ?? [];
		if (band.length === 0) {
			bandContentRow.push(-1);
			bandAgents.push(0);
			continue;
		}
		// `bandRows` returns [top, CONTENT, bottom], so the content row is the
		// second of the three.
		bandContentRow.push(rows.length + 1);
		bandAgents.push(band.filter((n) => n.id !== "").length);
		rows.push(...bandRows(band));
		const next = bands[b + 1] ?? [];
		// The LAST band has no connector row after it.
		if (next.length > 0) rows.push(connectorRow(band, next));
	}

	// ---- HORIZONTAL WINDOW -------------------------------------------------
	// The chart is never wrapped and never truncated: it is SHIFTED so the
	// selected box is fully visible (the box's centre column stays inside the
	// pane; the whole box is preferred). Every row is then sliced to
	// `min(chartW, width)` columns, so no row can ever exceed the pane.
	const viewW = Math.min(chartW, width);
	let viewLeft = Math.max(0, Math.trunc(safeNumber(o.panX, 0)));
	if (chartW > width) {
		if (o.panX !== undefined) {
			viewLeft = Math.min(chartW - width, viewLeft);
		} else {
		const sel = plan.nodes.find((n) => n.id !== "" && n.id === selectedId);
		const focus = sel ? sel.centre : Math.floor(chartW / 2);
		// Centre the pane on the focus column, then prefer the whole box when it
		// still fits.
		viewLeft = Math.round(focus - (width - 1) / 2);
		if (sel && boxW <= width) {
			// The WHOLE box fits in the pane, so pull the window back to contain it:
			// `sel.x + boxW - width <= viewLeft <= sel.x` is the interval of offsets
			// that show every column of the box. Centring on `focus` alone can land
			// outside it when `boxW` is even and the pane is about `boxW` wide, which
			// cut the box's LEFT border off. A box wider than the pane cannot fit, so
			// it keeps the centre-column fallback above.
			viewLeft = Math.max(sel.x + boxW - width, Math.min(viewLeft, sel.x));
		}
		viewLeft = Math.max(0, Math.min(viewLeft, chartW - width)); }
	}
	const windowed: MapRow[] = rows.map((row) => windowRow(row, viewLeft, viewW));

	// ---- HEIGHT WINDOW -----------------------------------------------------
	// The row index of band b's CONTENT row is exactly `4 * b + 1` (the rhythm is
	// 4 rows per generation), so the cut can be counted per agent.
	const selBand = (() => {
		const sel = plan.nodes.find((n) => n.id !== "" && n.id === selectedId);
		return sel ? sel.depth : 0;
	})();
	// A band's content row carries EVERY box of that band, so the row count and
	// the agent count are different numbers: `bandAgents[b]` is how many REAL
	// agents band b holds (the synthetic empty id is not one), and `totalAgents`
	// is their sum. Every hint below counts AGENTS, never rows.
	const totalAgents = bandAgents.reduce((a, b) => a + b, 0);
	const selectedContentRow = bandContentRow[selBand] ?? -1;

	const hintRow = (hidden: number): MapRow => ({
		spans: clipSpans(
			[
				{ text: "  ", role: "pad" },
				{ text: `${ELLIPSIS} ${hidden} more agent${hidden === 1 ? "" : "s"}`, role: "more" },
			],
			width,
		),
	});

	// The trailing TASK detail row for the selected agent (see the module header).
	const detail = (() => {
		if (!showTask) return null;
		const sel = plan.nodes.find((n) => n.id !== "" && n.id === selectedId);
		if (!sel) return null;
		const task = oneLine(safeText(sel.agent.task), 2000);
		if (!task) return null;
		const spans: MapSpan[] = [
			{ text: `${DETAIL_MARK} `, role: "sep" },
			{ text: chipText(sel.layer), role: "layer", layer: sel.layer },
			{ text: sel.name, role: "name", layer: sel.layer },
			{ text: " ", role: "sep" },
			{ text: statusGlyph(sel.status, tick), role: "status", status: sel.status },
			{ text: ` ${statusLabel(sel.status)}`, role: "status", status: sel.status },
			{ text: " — ", role: "sep" },
			{ text: task, role: "task" },
		];
		return { spans: clipSpans(spans, width), agentId: sel.id || undefined } as MapRow;
	})();

	// How many agents a window `[start, end)` leaves above and below it. An
	// agent is shown exactly when its band's CONTENT row is inside the window,
	// so the count is a sum over BANDS of the real agents each one holds — never
	// a count of rows, because one content row carries a whole band of boxes.
	const cutCounts = (start: number, end: number): { above: number; below: number } => {
		let above = 0;
		let below = 0;
		for (let b = 0; b < bandContentRow.length; b++) {
			const n = bandAgents[b] ?? 0;
			if (n === 0) continue;
			const cr = bandContentRow[b] ?? -1;
			if (cr < 0) continue;
			if (cr < start) above += n;
			else if (cr >= end) below += n;
		}
		return { above, below };
	};

	let out: MapRow[];
	if (windowed.length <= height) {
		out = windowed.slice();
	} else if (height <= 1) {
		out = [hintRow(totalAgents)];
	} else {
		// WINDOW around the SELECTED agent's band.
		//
		// A candidate is a run of chart rows `[start, end)` that fits in the pane
		// once the hint rows it needs are paid for. The hint rows are NOT
		// reserved up front: a candidate is scored first and its hints are
		// subtracted afterwards, so a short pane can still reach the selected
		// band. (Reserving both hints up front is what made a height-2 pane
		// collapse every band-anchored candidate to `end <= start` and render the
		// same top-of-chart frame for every selection.)
		const mustFirst = BAND_PITCH * selBand;
		const mustLast = mustFirst + BAND_ROWS - 1;
		const contentIdx = (i: number): boolean => i % BAND_PITCH === 1;
		let best: { start: number; end: number; score: number } | null = null;
		for (let start = 0; start < windowed.length; start++) {
			// Walk the LONGEST run down until the pane can pay for it. A run costs
			// its own rows PLUS one hint row for each side that actually cuts an
			// AGENT — a trailing frame row (the last band's bottom border) is not
			// an agent, so it needs no hint and the row is not wasted.
			for (let end = Math.min(windowed.length, start + height); end > start; end--) {
				const { above, below } = cutCounts(start, end);
				const cost = end - start + (above > 0 ? 1 : 0) + (below > 0 ? 1 : 0);
				if (cost > height) continue;
				const containsBand = start <= mustFirst && end - 1 >= mustLast;
				const containsContent = start <= mustFirst + 1 && end - 1 >= mustFirst + 1;
				// The score is LEXICOGRAPHIC, because the priorities are: (a) the
				// selected agent's own content row MUST be on screen; (b) then use
				// as many rows as the pane allows — a short pane must never throw
				// away rows it could have drawn; (c) then prefer the whole selected
				// band over just its content row; (d) then prefer a tidy start.
				// (b) outranks (c) on purpose: keeping the whole band is cosmetic,
				// while a discarded row is a box the user could have seen.
				let score = containsContent ? 100000 : 0;
				score += (end - start) * 1000;
				if (containsBand) score += 500;
				if (start === mustFirst - 1 || start === mustFirst) score += 60;
				else if (start % BAND_PITCH === 0 || contentIdx(start)) score += 20;
				score -= (above > 0 ? 5 : 0) + (below > 0 ? 5 : 0);
				if (!best || score > best.score) best = { start, end, score };
				break; // the longest run that fits is always the best for this start
			}
		}
		if (!best) {
			out = [hintRow(totalAgents)];
		} else {
			const shown = windowed.slice(best.start, best.end);
			const { above, below } = cutCounts(best.start, best.end);
			out = [];
			if (above > 0) out.push(hintRow(above));
			out.push(...shown);
			if (below > 0) out.push(hintRow(below));
		}
	}

	// The detail row only ever uses a SPARE row: it is appended after windowing,
	// so it can never displace a box or a connector.
	if (detail && out.length + 1 <= height) out.push(detail);
	return out.slice(0, height);
}

/**
 * Slice one chart row to the horizontal window: columns `[left, left + w)`.
 * The row's spans are walked so the role of every surviving column is kept; a
 * span that starts left of the window is trimmed from the front. Returns a row
 * whose plain text is EXACTLY `w` columns (never wider than `opts.width`).
 */
/**
 * Drop the first `cols` display COLUMNS from `text`.
 *
 * `windowRow` used to do this with `[...text].slice(n)` — a CODE POINT slice — but
 * `n` is a column offset, so a span carrying 2-column (CJK/emoji) characters came
 * back up to 2 columns wider than the window it was supposed to fit. Walking by
 * display width makes the slice exact for every character class. A wide character
 * straddling the cut cannot be half-drawn, so it is dropped whole and the columns
 * it filled INSIDE the window are padded with spaces — otherwise the rest of the
 * row would shift one column left and a box's `│` would sit out of line with its
 * own `┌ ┐` corners.
 */
function dropCols(text: string, cols: number): string {
	if (cols <= 0) return text;
	let used = 0;
	let i = 0;
	const chars = [...text];
	while (i < chars.length) {
		if (used >= cols) break; // landed exactly on the cut — nothing straddles it
		const cw = plainWidth(chars[i]!);
		if (used + cw > cols) {
			// A wide char straddles the cut: keep its in-window columns as blanks.
			return " ".repeat(cols - used) + chars.slice(i + 1).join("");
		}
		used += cw;
		i++;
	}
	return chars.slice(i).join("");
}

/** Keep at most the first `cols` display COLUMNS of `text` (see `dropCols`). */
function takeCols(text: string, cols: number): string {
	if (cols <= 0) return "";
	let used = 0;
	let i = 0;
	const chars = [...text];
	while (i < chars.length) {
		const cw = plainWidth(chars[i]!);
		if (used + cw > cols) break;
		used += cw;
		i++;
	}
	return chars.slice(0, i).join("");
}

function windowRow(row: MapRow, left: number, w: number): MapRow {
	if (w <= 0) return { spans: [] };
	const spans: MapSpan[] = [];
	let col = 0;
	let used = 0;
	for (const span of row.spans ?? []) {
		const text = span?.text ?? "";
		if (!text) continue;
		const sw = plainWidth(text);
		const spanStart = col;
		col += sw;
		if (col <= left) continue; // entirely left of the window
		if (used >= w) break;
		let piece = text;
		if (spanStart < left) {
			// Trim the part of this span that is left of the window. Measured in
			// COLUMNS, not code points: a wide (2-column) name would otherwise
			// leave the window up to 2 columns too wide.
			piece = dropCols(text, left - spanStart);
		}
		const room = w - used;
		piece = takeCols(piece, room);
		if (piece) {
			spans.push({ ...span, text: piece });
			used += plainWidth(piece);
		}
	}
	if (used < w) spans.push({ text: " ".repeat(w - used), role: "pad" });
	return {
		spans,
		agentId: row.agentId,
		selected: row.selected,
		talking: row.talking,
	};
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
 * The chart draws one `⇄` marker per visible link, inside its sender's box, so
 * this counts those markers: a link touching a hidden (idle/cancelled) agent is
 * dropped before drawing (see visibleLinks) and is not counted. At a box too
 * narrow for the marker the name wins and the marker is dropped — this then
 * reports the markers that were actually drawn. Handy for callers/tests that
 * want to verify no visible link was lost.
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
