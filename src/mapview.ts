/**
 * Agent map view: the round-table communication map for the TUI right pane.
 *
 * This module is PURE layout: it never clocks, never reads the disk, never
 * touches ANSI styling. It turns the agent family (a tree) plus the active
 * links into a list of `MapRow`s made of role-tagged `MapSpan`s. The renderer
 * (src/render.ts) is responsible for colouring, background, selection marker
 * and padding each row to the pane width.
 *
 * TWO RENDERERS live here:
 *
 *  1. `renderRoundMap` — the round-table view, PRIMARY. A closed ring of arc
 *     glyphs with a robot face per agent inside it, TO outside it, and a dotted
 *     path (with an animated ●) for every active link. Returns a character
 *     canvas (`lines`) plus node coordinates. Falls back when the pane is too
 *     small (or there are too many agents) for a legible ring.
 *  2. `renderAgentMap` — the row view, the FALLBACK (and what the TUI showed
 *     before the round map): the agent family as indented rows, each active
 *     link drawn inline on its SENDER's row as a connector with an animated
 *     dot, the peer's name and a message preview. It replaces the old separate
 *     `◆ AGENT TREE` + `◆ LIVE LINKS` sections.
 *
 * Row shape (plain text):
 *
 *   "  │  ├─ [L1] Alice  ● running  ══●══⇄══ Bob[L2]  \"draft the plan\""
 *    ^pad ^prefix  ^layer ^name   ^status        ^wire+dot ^peer ^task
 *
 * Connector glyph convention:
 *   - `═` wire body            -> role "wire"
 *   - `●` animated dot         -> role "dot"
 *   - `⇄` direction marker     -> role "dot"  (same role as the dot: both are
 *                                 the highlighted, "live" glyphs of the wire)
 *
 * Dot animation (this file is the only implementation left — the old
 * `linkLine` in src/render.ts, from which the math is taken, is gone):
 *   wireLen  = 11 / 9 / 7 / 5 (seeded from the pane width, then degraded)
 *   mid      = floor(wireLen / 2)          <- the fixed `⇄` cell
 *   movable  = wireLen - 1                 <- even, so the dot skips `mid`
 *   offset   = fnv1a(link.key) % movable   <- per-link phase, no lockstep
 *   step     = mod(tick, movable)
 *   shifted  = (step + offset) % movable
 *   dirIdx   = lastFrom === "a" ? shifted : movable - 1 - shifted
 *   dotPos   = dirIdx < mid ? dirIdx : dirIdx + 1
 * so the dot walks the wire as `tick` increases, never lands on `⇄`, and the
 * two senders move in opposite directions (exact mirrors of each other).
 *
 * Budgeting follows `linkLine`'s conventions: the wire length is seeded from
 * the pane width (11 at >= 50 columns, 9 at >= 40, 7 at >= 32, else 5) and the
 * preview is dropped when the row runs out of columns. Because a node row
 * already spends columns on the tree prefix, name and status, the connector is
 * then degraded in a fixed order — preview, wire (down to 5), peer layer chip,
 * wire down to 3, peer label (to a 3-column floor) — and the tail is clipped
 * so that EVERY row fits `width` exactly. The connector is never moved off the
 * sender's node row: a narrow pane shows a shorter wire and a clipped peer
 * label there rather than losing the "who is talking to whom" hint.
 *
 * `width` is the width of the pane THIS map is drawn in (the same value used
 * to fit the rows), not the terminal width: the wire seed is derived from it
 * because a narrower pane must show a shorter wire. The renderer should pass
 * the right pane's content width. Passing something wider is safe (the fit
 * loop still degrades the connector to fit) but loses the early wire shrink.
 *
 * HIDDEN AGENTS — the map shows LIVE WORK only (both renderers, see
 * visibleAgents/visibleLinks). Visible: TO (the resolved root, always, whatever
 * its status), every agent that is running / queued / error, and the SELECTED
 * agent even while idle (the user is reading its transcript). Hidden: idle
 * agents (finished, nothing happening) and cancelled / dismissed agents — a
 * dismissed agent stays in the session snapshot, so it has to be filtered out
 * here or it would keep a ring slot. Cancelled wins over selected.
 *
 * A hidden agent takes its links with it: any link touching one is dropped, so
 * no dangling path, no orphan ● dot, no ═ wire. The freed ring slot is re-used,
 * so the remaining agents re-space evenly around the circle. TO is never
 * hidden, so the map never blanks because of a cancelled or idle root; if the
 * filter leaves only TO, the round map returns `fallback: true` and the row
 * view shows the single TO row. "Hidden" is not "unknown": a link whose
 * endpoint matches no agent at all is kept, and the row view draws it on a
 * ghost row as before.
 */

import type { AgentDef, AgentStatus } from "./types";
import { oneLine, plainWidth, stripAnsi, truncatePlain } from "./format";
import { renderTreeRows, statusGlyph, statusLabel, type TreeRow } from "./tree";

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
	| "sep";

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
	tick: number; // animation tick (dot position)
	selectedAgentId: string;
	rootAgentId: string;
	showTask?: boolean;
	links: MapLinkLike[];
	agents: AgentDef[];
}

// ---------------------------------------------------------------------------
// Glyphs & small helpers
// ---------------------------------------------------------------------------

const PAD = "  ";
const WIRE = "═";
const DOT = "●";
const ARROW = "⇄";

/**
 * Floor for the peer label. The label is the LAST part of the connector to
 * shrink (after the preview, the wire length, the layer chip, the wire's 5-cell
 * floor and the gap before the wire), so the map keeps naming who is talking
 * even on a narrow pane.
 */
const MIN_READABLE_PEER = 3;

/** Upper bound for the peer label on its row (long names are elided to this). */
const MAX_PEER = 16;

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

/**
 * Resolve which agent plays TO (the root of the session, drawn outside the ring).
 * Falls back to a layer-0 agent without a parent when `rootAgentId` is missing
 * or does not match anything, so the map still has a TO to draw.
 */
function resolveToAgent(agents: AgentDef[], rootAgentId: string): AgentDef | null {
	if (rootAgentId) {
		const exact = agents.find((a) => String(a.id ?? "") === rootAgentId);
		if (exact) return exact;
	}
	return agents.find((a) => layerOf(a.layer) === 0 && !a.parentId) ?? null;
}

/** Statuses that count as live work, i.e. worth a slot on the map. */
const LIVE_STATUSES: readonly AgentStatus[] = ["running", "queued", "error"];

/**
 * The agents that belong on the map. The map shows LIVE WORK only:
 *
 *  - TO (the resolved root) is ALWAYS visible, whatever its status — a cancelled
 *    or idle TO must never blank the map.
 *  - every other agent is visible while it is running, queued or error; `idle`
 *    (finished, nothing happening) and `cancelled` (dismissed by the runtime,
 *    still present in the session snapshot) are hidden, so the map is not
 *    flooded with agents that are not doing anything.
 *  - EXCEPT the currently selected agent, which stays visible even when idle —
 *    the user is reading its transcript, so it must not vanish from the map.
 *    Cancelled still wins: a selected but cancelled agent stays hidden.
 */
function visibleAgents(agents: AgentDef[], toId: string, selectedId: string): AgentDef[] {
	const selected = typeof selectedId === "string" ? selectedId : "";
	const out: AgentDef[] = [];
	for (const a of agents) {
		const id = String(a.id ?? "");
		const status = statusOf(a.status);
		// 1. TO is never hidden.
		if (id !== "" && toId !== "" && id === toId) {
			out.push(a);
			continue;
		}
		// 2. live work is always shown.
		if (LIVE_STATUSES.includes(status)) {
			out.push(a);
			continue;
		}
		// 3. the agent whose transcript the user is reading stays, unless dismissed.
		if (status !== "cancelled" && id !== "" && selected !== "" && id === selected) {
			out.push(a);
			continue;
		}
		// 4. idle / cancelled: hidden (and its links with it).
	}
	return out;
}

/**
 * Drop the links that touch an agent we deliberately hid (idle or cancelled), so
 * no link is drawn to a node that is not on the map and no dot is placed for it.
 *
 * A link whose endpoint is simply UNKNOWN (an id that matches no agent at all)
 * is kept: the row view draws it on a ghost row and the round map ignores it, as
 * before. "Hidden" and "unknown" are different things.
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

function mod(n: number, m: number): number {
	if (!Number.isFinite(n) || m <= 0) return 0;
	return ((Math.floor(n) % m) + m) % m;
}

/** Stable 32-bit FNV-1a hash, used to phase-offset the dot animation per link. */
function hashStr(s: string): number {
	let h = 2166136261 >>> 0;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619) >>> 0;
	}
	return h >>> 0;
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

// ---------------------------------------------------------------------------
// Link connector
// ---------------------------------------------------------------------------

/**
 * Build the inline link segment drawn on the sender's node row.
 *
 * `avail` is the number of columns left on that row; `paneWidth` seeds the
 * initial wire length from the pane width (the same thresholds the old
 * `linkLine` used).
 *
 * Span order: sep "  " · wire(═) with one dot(●) and one ⇄ · sep " " ·
 * peer name · [L<n>] chip · sep "  " · "preview".
 *
 * The connector ALWAYS stays on the row it is given — the contract for this
 * module is "the link is drawn inline on the sender's node row", so a short
 * row degrades the connector instead of moving it. Degrade order: preview
 * dropped, wire shortened 11 -> 9 -> 7 -> 5, peer layer chip dropped, wire down
 * to its 3-cell floor, the gap before the wire narrowed from 2 columns to 1,
 * peer label shortened (never below 3 columns); whatever is still too wide is
 * clipped by the caller. The peer name is deliberately the LAST thing to
 * shrink — this map exists to show who is talking to whom.
 *
 * FALLBACK: when a node row is too narrow to carry the connector intact (less
 * than a 3-cell wire plus a readable peer label), the link is NOT clipped into
 * nothing — it is emitted on a continuation row instead, where the prefix is
 * shorter and there is more room. That keeps the invariant "every link is drawn
 * somewhere, with its dot" at every pane width that can hold a wire at all.
 */
interface WireFit {
	spans: MapSpan[];
	/**
	 * True when the connector survives on this row: the wire keeps its 3-cell
	 * floor (dot + ⇄), the peer label keeps its readable floor, and nothing had
	 * to be clipped away. False means the row is too narrow to carry the link
	 * and the caller should fall back to a continuation row.
	 */
	readable: boolean;
}

function wireSpans(link: MapLinkLike, avail: number, tick: number, paneWidth: number): WireFit {
	const useA = link.lastFrom !== "b"; // the sender is the "a" side of the link
	const peerName = safeName(useA ? link.bName : link.aName);
	const peerLayer = layerOf(useA ? link.bLayer : link.aLayer);
	const peerChip = `[L${peerLayer}]`;
	const previewRaw = safeText(link.preview).replace(/\s+/g, " ").trim();
	const nameW = plainWidth(peerName);
	const chipW = plainWidth(peerChip);

	// Seed the wire from the pane width (linkLine's own thresholds), then degrade.
	let wireLen = paneWidth >= 50 ? 11 : paneWidth >= 40 ? 9 : paneWidth >= 32 ? 7 : 5;
	let chips = true;
	let preview = previewRaw.length > 0;
	// The peer name is the payload of this row: it keeps up to MAX_PEER columns
	// and only shrinks after the wire has given up everything it can spare.
	let peerMax = MAX_PEER;

	// The gap between the node head and the wire is 2 columns normally and 1
	// when the row is desperate — it is the cheapest column to give back.
	let sepW = 2;

	const labelW = () => Math.min(nameW, peerMax);
	const usedW = () => sepW + wireLen + 1 /* space */ + labelW() + (chips ? chipW : 0);
	const previewW = () => {
		if (!preview) return 0;
		const room = avail - usedW() - 4; // 2 spaces + 2 quotes
		return room >= 3 ? room : 0;
	};
	const totalW = () => usedW() + (previewW() > 0 ? 4 + previewW() : 0);

	// Degrade order (each step is taken only while the row is still too wide):
	//   1. drop the preview
	//   2. shorten the wire  11 -> 9 -> 7 -> 5
	//   3. drop the peer's layer chip
	//   4. shorten the wire to its 3-cell floor (dot + ⇄ only)
	//   5. narrow the gap before the wire from 2 columns to 1
	//   6. shorten the peer label, but never below MIN_READABLE_PEER columns
	let guard = 0;
	while (totalW() > avail && guard++ < 64) {
		if (preview) {
			preview = false;
			continue;
		}
		if (wireLen > 5) {
			wireLen = Math.max(5, wireLen - 2);
			continue;
		}
		if (chips) {
			chips = false;
			continue;
		}
		if (wireLen > 3) {
			wireLen = 3;
			continue;
		}
		if (sepW > 1) {
			sepW = 1;
			continue;
		}
		if (peerMax > MIN_READABLE_PEER) {
			peerMax = Math.max(MIN_READABLE_PEER, peerMax - 4);
			continue;
		}
		break;
	}

	const spans: MapSpan[] = [{ text: sepW === 2 ? "  " : " ", role: "sep" }];

	// Readable on this row? The wire keeps its 3-cell floor and the peer label
	// was not ground below its floor, and everything still fits unclipped.
	const labelFloor = Math.min(nameW, MIN_READABLE_PEER);
	const readable = wireLen >= 3 && labelW() >= labelFloor && totalW() <= avail;

	// --- the wire with its animated dot -------------------------------------
	const mid = Math.floor(wireLen / 2);
	const movable = Math.max(2, wireLen - 1); // even, so the dot skips `mid`
	const offset = hashStr(String(link.key ?? `${link.aId ?? ""}|${link.bId ?? ""}`)) % movable;
	const step = mod(tick, movable);
	const shifted = (step + offset) % movable;
	const dirIdx = useA ? shifted : movable - 1 - shifted;
	const dotPos = dirIdx < mid ? dirIdx : dirIdx + 1; // never lands on `mid`

	let run = "";
	const flush = () => {
		if (run) {
			spans.push({ text: run, role: "wire" });
			run = "";
		}
	};
	for (let i = 0; i < wireLen; i++) {
		if (i === dotPos) {
			flush();
			spans.push({ text: DOT, role: "dot" });
		} else if (i === mid) {
			flush();
			spans.push({ text: ARROW, role: "dot" });
		} else {
			run += WIRE;
		}
	}
	flush();

	// --- peer ---------------------------------------------------------------
	spans.push({ text: " ", role: "sep" });
	const label = truncatePlain(peerName, Math.max(1, labelW()));
	if (label) spans.push({ text: label, role: "peer", layer: peerLayer });
	if (chips) spans.push({ text: peerChip, role: "layer", layer: peerLayer });

	// --- preview ------------------------------------------------------------
	const pvW = previewW();
	if (pvW > 0) {
		const pv = oneLine(previewRaw, pvW);
		if (pv) {
			spans.push({ text: "  ", role: "sep" });
			spans.push({ text: `"${pv}"`, role: "task" });
		}
	}

	return { spans: clipSpans(spans, avail), readable };
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

interface MapNode {
	agentId: string;
	depth: number;
	layer: number;
	name: string;
	status: AgentStatus;
	prefix: string;
	task: string;
}

/** pad + tree prefix + layer chip + name + status glyph/label. */
function headSpans(node: MapNode, tick: number): MapSpan[] {
	const spans: MapSpan[] = [{ text: PAD, role: "pad" }];
	if (node.prefix) spans.push({ text: node.prefix, role: "prefix" });
	spans.push({ text: `[L${node.layer}]`, role: "layer", layer: node.layer });
	spans.push({ text: ` ${node.name}`, role: "name", layer: node.layer });
	spans.push({ text: "  ", role: "sep" });
	spans.push({ text: statusGlyph(node.status, tick), role: "status", status: node.status });
	spans.push({ text: ` ${statusLabel(node.status)}`, role: "status", status: node.status });
	return spans;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Render the round-table communication map.
 *
 * Returns at most `height` rows; every row's plain text width is <= `width`.
 * Never throws.
 */
export function renderAgentMap(opts: MapOptions): MapRow[] {
	try {
		return buildMap(opts);
	} catch {
		// Absolute last resort: a single placeholder row, never an exception.
		const width = Math.max(0, Math.trunc(safeNumber((opts as MapOptions | undefined)?.width, 0)));
		return [
			{
				spans: clipSpans(
					[
						{ text: PAD, role: "pad" },
						{ text: "(round table idle — no agents)", role: "task" },
					],
					width,
				),
			},
		];
	}
}

function buildMap(opts: MapOptions): MapRow[] {
	const options: MapOptions = (opts ?? ({} as MapOptions)) as MapOptions;
	const width = Math.max(0, Math.trunc(safeNumber(options.width, 0)));
	const height = Math.max(0, Math.trunc(safeNumber(options.height, 0)));
	if (height <= 0) return [];

	const tick = safeNumber(options.tick, 0);
	const selectedAgentId = typeof options.selectedAgentId === "string" ? options.selectedAgentId : "";
	const rootAgentId = typeof options.rootAgentId === "string" ? options.rootAgentId : "";
	const showTask = options.showTask !== false;

	const rawAgents = Array.isArray(options.agents) ? options.agents : [];
	const parsedAgents: AgentDef[] = rawAgents.filter((a) => a && typeof a === "object") as AgentDef[];
	const rawLinks = Array.isArray(options.links) ? options.links : [];
	const parsedLinks: MapLinkLike[] = rawLinks.filter((l) => l && typeof l === "object") as MapLinkLike[];

	// Idle and cancelled agents leave the map, together with their links. TO is
	// never hidden, and the SELECTED agent stays while it is only idle.
	// See visibleAgents() for the exact rule.
	const toAgentRow = resolveToAgent(parsedAgents, rootAgentId);
	const toIdRow = toAgentRow ? String(toAgentRow.id ?? "") : "";
	const agents: AgentDef[] = visibleAgents(parsedAgents, toIdRow, selectedAgentId);
	const links: MapLinkLike[] = visibleLinks(parsedLinks, hiddenIds(parsedAgents, agents));

	// --- no agents: idle round table placeholder -----------------------------
	if (agents.length === 0) {
		return [
			{
				spans: clipSpans(
					[
						{ text: PAD, role: "pad" },
						{ text: "(round table idle — no agents)", role: "task" },
					],
					width,
				),
			},
		];
	}

	const byId = new Map<string, AgentDef>();
	for (const agent of agents) {
		const id = typeof agent.id === "string" ? agent.id : String((agent as AgentDef).id ?? "");
		if (!id || byId.has(id)) continue;
		byId.set(id, agent);
	}

	// talkingPeers, exactly like renderRightPane collects it (both directions).
	const talkingPeers: Record<string, string[]> = {};
	for (const link of links) {
		const aId = String(link.aId ?? "");
		const bId = String(link.bId ?? "");
		if (aId) (talkingPeers[aId] ??= []).push(safeName(link.bName));
		if (bId) (talkingPeers[bId] ??= []).push(safeName(link.aName));
	}

	const maxTask = Math.max(6, Math.min(28, width - 32));

	let treeRows: TreeRow[] = [];
	try {
		treeRows = renderTreeRows(agents, rootAgentId, {
			talkingPeers,
			showTask,
			maxTask,
			tick,
		});
	} catch {
		treeRows = [];
	}

	// --- ordered node list: tree rows, then orphans, then link-only ghosts ---
	const nodes: MapNode[] = [];
	const nodeIndex = new Map<string, number>();
	const pushNode = (node: MapNode) => {
		if (nodeIndex.has(node.agentId)) return;
		nodeIndex.set(node.agentId, nodes.length);
		nodes.push(node);
	};

	for (const row of treeRows) {
		const agent = byId.get(row.agentId);
		pushNode({
			agentId: String(row.agentId ?? ""),
			depth: safeNumber(row.depth, 0),
			layer: layerOf(row.layer ?? agent?.layer),
			name: safeName(row.name ?? agent?.name),
			status: statusOf(row.status ?? agent?.status),
			prefix: typeof row.prefix === "string" ? row.prefix : "",
			task: safeText(agent?.task ?? ""),
		});
	}

	// Agents that the tree could not reach (missing root, orphaned parents…)
	// are appended flat so that their links are never lost.
	const orphans = agents
		.filter((a) => {
			const id = typeof a.id === "string" ? a.id : String(a.id ?? "");
			return !!id && !nodeIndex.has(id);
		})
		.sort(
			(x, y) =>
				safeNumber(x.createdAt, 0) - safeNumber(y.createdAt, 0) ||
				String(x.id ?? "").localeCompare(String(y.id ?? "")),
		);
	for (const agent of orphans) {
		pushNode({
			agentId: String(agent.id ?? ""),
			depth: 0,
			layer: layerOf(agent.layer),
			name: safeName(agent.name),
			status: statusOf(agent.status),
			prefix: "",
			task: safeText(agent.task),
		});
	}

	// Group links by the ROW of their SENDER (input order preserved).
	const linkGroups = new Map<string, MapLinkLike[]>();
	const senderOrder: string[] = [];
	const talkingIds = new Set<string>();
	for (const link of links) {
		const useA = link.lastFrom !== "b";
		const senderId = String((useA ? link.aId : link.bId) ?? "");
		const peerId = String((useA ? link.bId : link.aId) ?? "");
		talkingIds.add(senderId);
		talkingIds.add(peerId);
		let group = linkGroups.get(senderId);
		if (!group) {
			group = [];
			linkGroups.set(senderId, group);
			senderOrder.push(senderId);
		}
		group.push(link);
	}

	// Links whose sender is not a known agent still get a (ghost) node row.
	for (const senderId of senderOrder) {
		if (nodeIndex.has(senderId)) continue;
		const group = linkGroups.get(senderId) ?? [];
		const first = group[0];
		if (!first) continue;
		const useA = first.lastFrom !== "b";
		pushNode({
			agentId: senderId,
			depth: 0,
			layer: layerOf(useA ? first.aLayer : first.bLayer),
			name: safeName(useA ? first.aName : first.bName),
			status: "idle",
			prefix: "",
			task: "",
		});
	}

	// --- emit rows -----------------------------------------------------------
	const rows: MapRow[] = [];
	for (const node of nodes) {
		const selected = node.agentId !== "" && node.agentId === selectedAgentId;
		const group = linkGroups.get(node.agentId) ?? [];
		const talking = group.length > 0 || talkingIds.has(node.agentId);

		// node row: head · FIRST link inline · task snippet (if there is room).
		// Order matters: the connector is the point of this pane, so it is laid
		// out first and degrades its own parts; the task snippet then takes
		// whatever columns are left (it is dropped rather than the connector).
		// The first link is inline whenever the row can still show it intact
		// (3-cell wire + readable peer label); if the row is too narrow even for
		// that, the link FALLS BACK to a continuation row instead of being
		// clipped to nothing — a link is never lost.
		const spans = headSpans(node, tick);
		const deferred: MapLinkLike[] = [];
		if (group.length > 0) {
			const avail = Math.max(0, width - spansWidth(spans));
			const fit = wireSpans(group[0]!, avail, tick, width);
			if (fit.readable) {
				spans.push(...fit.spans);
			} else {
				deferred.push(group[0]!);
			}
		}
		if (showTask && node.task) {
			const remaining = width - spansWidth(spans);
			const budget = Math.min(maxTask, remaining - 4); // "  — " is 4 columns
			if (budget >= 4) {
				const snippet = oneLine(node.task, budget);
				if (snippet) {
					spans.push({ text: "  ", role: "sep" });
					spans.push({ text: `— ${snippet}`, role: "task" });
				}
			}
		}
		rows.push({
			spans: clipSpans(spans, width),
			agentId: node.agentId,
			selected,
			talking,
		});

		// remaining links of the same sender — plus the first one when the node
		// row was too narrow to carry it: continuation rows under the node
		const tail = deferred.length > 0 ? [...deferred, ...group.slice(1)] : group.slice(1);
		for (const link of tail) {
			const sub: MapSpan[] = [{ text: PAD, role: "pad" }];
			const contPrefix = node.prefix + "  ";
			if (contPrefix) sub.push({ text: contPrefix, role: "prefix" });
			const avail = Math.max(0, width - spansWidth(sub));
			const contFit = wireSpans(link, avail, tick, width);
			// The continuation row is the link's last chance: it has the shorter
			// prefix, so keep whatever the connector could fit there. On a pane so
			// narrow that not even the wire survives, the deepest-degraded form
			// (separator + 3-cell wire: dot and ⇄) is emitted anyway and clipped to
			// the row width — better a clipped arrow than a missing link.
			sub.push(...contFit.spans);
			rows.push({
				spans: clipSpans(sub, width),
				agentId: node.agentId,
				selected,
				talking: true,
			});
		}
	}

	// --- window ---------------------------------------------------------------
	if (rows.length > height) {
		let start = 0;
		const selIdx = rows.findIndex((r) => r.agentId !== undefined && r.agentId === selectedAgentId);
		if (selIdx >= 0) start = selIdx - Math.floor(height / 2);
		start = Math.max(0, Math.min(start, rows.length - height));
		return rows.slice(start, start + height);
	}
	return rows;
}

/** Plain text of a row (spans joined) — for tests and fallbacks. */
export function mapRowText(row: MapRow): string {
	if (!row || !Array.isArray(row.spans)) return "";
	let out = "";
	for (const span of row.spans) out += span?.text ?? "";
	return out;
}

/**
 * Total number of active links represented in the rows (one `●` per link).
 * Handy for callers/tests that want to verify no link was lost.
 */
export function mapLinkCount(rows: MapRow[]): number {
	let n = 0;
	for (const row of rows ?? []) {
		for (const span of row?.spans ?? []) if (span.role === "dot" && span.text === DOT) n++;
	}
	return n;
}

// ---------------------------------------------------------------------------
// Round map — the radial "round table" view (primary renderer)
// ---------------------------------------------------------------------------

/** A 3-row robot face: rounded box, two eyes, a mouth. */
const ROBOT_ART: readonly string[] = ["╭───╮", "│o_o│", "╰───╯"];
const ROBOT_W = 5; // columns
const ROBOT_H = 3; // rows
/**
 * Body glyph of a communication path. The ring is drawn solid (─ │ ╱ ╲) and the
 * paths dotted (·), so "who is talking to whom" never blurs into the circle.
 */
const PATH = "·";
/** Below this pane size the ring cannot be drawn legibly — caller falls back. */
const ROUND_MIN_W = 30;
const ROUND_MIN_H = 10;
/** Most agents that can share the ring without their icons colliding. */
const ROUND_MAX_SLOTS = 8;
/** Smallest a name label may be truncated to. */
const LABEL_MIN = 4;

export interface RoundMapNode {
	agentId: string;
	layer: number;
	status: AgentStatus;
	/** 0-based index around the ring (TO is not on the ring). */
	slot: number;
	x: number; // left column of the icon block in the returned canvas
	y: number; // top row of the icon block
	name: string;
	selected: boolean;
}

export interface RoundMapResult {
	/** Exactly `height` plain-text lines, each exactly `width` display columns (pad with spaces yourself). No ANSI — render.ts colours it. */
	lines: string[];
	/** Where things ended up (for the tests and for clicking/selecting later). */
	nodes: RoundMapNode[];
	/** True when the canvas was too small and the caller should fall back to renderAgentMap(). */
	fallback: boolean;
}

// --- canvas ---------------------------------------------------------------

interface Canvas {
	width: number;
	height: number;
	/** cells[y][x]; "" marks the trailing half of a double-width glyph. */
	cells: string[][];
	/** Semantic tag per cell: "" | "ring" | "path" | "dot" | "icon" | "label" | "to". */
	kind: string[][];
}

function blankCanvas(w: number, h: number): Canvas {
	const cells: string[][] = [];
	const kind: string[][] = [];
	for (let y = 0; y < h; y++) {
		cells.push(new Array<string>(w).fill(" "));
		kind.push(new Array<string>(w).fill(""));
	}
	return { width: w, height: h, cells, kind };
}

/** Flatten the canvas: every line exactly `width` display columns. */
function canvasLines(c: Canvas): string[] {
	const out: string[] = [];
	for (let y = 0; y < c.height; y++) {
		let line = "";
		for (let x = 0; x < c.width; x++) line += c.cells[y]![x] ?? " ";
		const w = plainWidth(line);
		if (w < c.width) line += " ".repeat(c.width - w);
		else if (w > c.width) line = truncatePlain(line, c.width);
		out.push(line);
	}
	return out;
}

function kindAt(c: Canvas, x: number, y: number): string {
	if (y < 0 || y >= c.height || x < 0 || x >= c.width) return "edge";
	return c.kind[y]![x] ?? "";
}

/**
 * Write one glyph. Refuses cells whose kind is not empty unless it is listed in
 * `overwrite` (so labels/icons can protect themselves from later passes).
 */
function put(
	c: Canvas,
	x: number,
	y: number,
	ch: string,
	kind: string,
	overwrite: readonly string[] = [],
): boolean {
	if (y < 0 || y >= c.height || x < 0 || x >= c.width) return false;
	if (plainWidth(ch) <= 0) return false;
	const cur = c.kind[y]![x] ?? "";
	if (cur !== "" && !overwrite.includes(cur)) return false;
	const cw = plainWidth(ch);
	if (cw === 2) {
		if (x + 1 >= c.width) return false;
		const next = c.kind[y]![x + 1] ?? "";
		if (next !== "" && !overwrite.includes(next)) return false;
		c.cells[y]![x] = ch;
		c.cells[y]![x + 1] = "";
		c.kind[y]![x] = kind;
		c.kind[y]![x + 1] = kind;
		return true;
	}
	c.cells[y]![x] = ch;
	c.kind[y]![x] = kind;
	return true;
}

/** Write a string left-to-right; stops at `maxW` columns or the first blocked cell. */
function putText(
	c: Canvas,
	x: number,
	y: number,
	text: string,
	kind: string,
	maxW: number,
	overwrite: readonly string[] = [],
): number {
	let used = 0;
	for (const ch of text) {
		const cw = plainWidth(ch);
		if (cw <= 0) continue;
		if (used + cw > maxW) break;
		if (!put(c, x + used, y, ch, kind, overwrite)) break;
		used += cw;
	}
	return used;
}

/** True when [x, x+w) on row `y` holds nothing but empty cells and `allowed` kinds. */
function freeRun(c: Canvas, x: number, y: number, w: number, allowed: readonly string[]): boolean {
	if (y < 0 || y >= c.height) return false;
	if (x < 0 || x + w > c.width) return false;
	for (let i = 0; i < w; i++) {
		const k = c.kind[y]![x + i] ?? "";
		if (k !== "" && !allowed.includes(k)) return false;
	}
	return true;
}

function clampInt(v: number, lo: number, hi: number): number {
	if (!Number.isFinite(v)) return lo;
	const n = Math.trunc(v);
	if (hi < lo) return lo;
	return Math.max(lo, Math.min(hi, n));
}

// --- ring geometry --------------------------------------------------------

/**
 * Rasterise a CLOSED ellipse onto the canvas.
 *
 * The outline is the union of two traces: for every row inside the ellipse the
 * leftmost and rightmost columns, and for every column the topmost and
 * bottommost rows. That always yields an 8-connected ring (no gaps, no double
 * thickness), and each cell's glyph is then chosen from its neighbours in the
 * mask — │ ─ for straight runs, ╲ ╱ at the corners.
 */
function drawRing(c: Canvas, cx: number, cy: number, rx: number, ry: number): void {
	const w = c.width;
	const h = c.height;
	const mask: boolean[][] = [];
	for (let y = 0; y < h; y++) mask.push(new Array<boolean>(w).fill(false));
	const mark = (x: number, y: number) => {
		if (y < 0 || y >= h || x < 0 || x >= w) return;
		mask[y]![x] = true;
	};

	// Row trace: for each row of the ellipse, its two boundary columns.
	for (let y = 0; y < h; y++) {
		const dy = (y - cy) / ry;
		if (Math.abs(dy) > 1) continue;
		const span = rx * Math.sqrt(Math.max(0, 1 - dy * dy));
		const left = Math.round(cx - span);
		const right = Math.round(cx + span);
		mark(left, y);
		mark(right, y);
	}
	// Column trace: for each column, its two boundary rows. This closes the ring
	// over the flat top/bottom where the row trace alone would be too sparse.
	for (let x = 0; x < w; x++) {
		const dx = (x - cx) / rx;
		if (Math.abs(dx) > 1) continue;
		const span = ry * Math.sqrt(Math.max(0, 1 - dx * dx));
		const top = Math.round(cy - span);
		const bottom = Math.round(cy + span);
		mark(x, top);
		mark(x, bottom);
	}

	const at = (x: number, y: number): boolean => (y < 0 || y >= h || x < 0 || x >= w ? false : !!mask[y]![x]);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			if (!at(x, y)) continue;
			const horiz = at(x - 1, y) || at(x + 1, y);
			const vert = at(x, y - 1) || at(x, y + 1);
			const diagDown = at(x - 1, y - 1) || at(x + 1, y + 1);
			const diagUp = at(x + 1, y - 1) || at(x - 1, y + 1);
			// which side of the centre the cell is on decides the corner glyph
			const lower = y > cy;
			const right = x > cx;
			let glyph: string;
			if (vert && !horiz) glyph = "│";
			else if (horiz && !vert) glyph = "─";
			else if (vert && horiz) glyph = lower === right ? "╲" : "╱";
			else if (diagDown || diagUp) glyph = lower === right ? "╲" : "╱";
			else glyph = "·";
			put(c, x, y, glyph, "ring");
		}
	}
}

/** Bresenham line as a list of cells, endpoints included. */
function lineCells(x0: number, y0: number, x1: number, y1: number): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	let x = Math.trunc(x0);
	let y = Math.trunc(y0);
	const ex = Math.trunc(x1);
	const ey = Math.trunc(y1);
	const dx = Math.abs(ex - x);
	const dy = Math.abs(ey - y);
	const sx = x < ex ? 1 : -1;
	const sy = y < ey ? 1 : -1;
	let err = dx - dy;
	let guard = 0;
	while (guard++ < 4096) {
		out.push([x, y]);
		if (x === ex && y === ey) break;
		const e2 = err * 2;
		if (e2 > -dy) {
			err -= dy;
			x += sx;
		}
		if (e2 < dx) {
			err += dx;
			y += sy;
		}
	}
	return out;
}

// --- entry point ----------------------------------------------------------

/**
 * Render the radial round-table map: a closed ring, a robot face per agent
 * inside it, TO outside it, and a dotted path (with an animated ●) for every
 * active link.
 *
 * Returns `fallback: true` (with a blank canvas) when the pane is too small for
 * a legible ring, or with no agents at all — the caller should then use
 * `renderAgentMap`.
 */
export function renderRoundMap(opts: MapOptions): RoundMapResult {
	try {
		return buildRoundMap(opts);
	} catch {
		const o = (opts ?? {}) as MapOptions;
		const w = Math.max(0, Math.trunc(safeNumber(o.width, 0)));
		const h = Math.max(0, Math.trunc(safeNumber(o.height, 0)));
		return { lines: blankLines(w, h), nodes: [], fallback: true };
	}
}

function blankLines(width: number, height: number): string[] {
	const out: string[] = [];
	for (let y = 0; y < height; y++) out.push(" ".repeat(width));
	return out;
}

function buildRoundMap(opts: MapOptions): RoundMapResult {
	const options: MapOptions = (opts ?? ({} as MapOptions)) as MapOptions;
	const width = Math.max(0, Math.trunc(safeNumber(options.width, 0)));
	const height = Math.max(0, Math.trunc(safeNumber(options.height, 0)));
	const tick = safeNumber(options.tick, 0);
	const selectedAgentId = typeof options.selectedAgentId === "string" ? options.selectedAgentId : "";
	const rootAgentId = typeof options.rootAgentId === "string" ? options.rootAgentId : "";

	if (height <= 0) return { lines: [], nodes: [], fallback: true };
	if (width < ROUND_MIN_W || height < ROUND_MIN_H) {
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	const rawAgents = Array.isArray(options.agents) ? options.agents : [];
	const parsedAgents = rawAgents.filter(
		(a) => a && typeof a === "object" && typeof (a as AgentDef).id === "string" && (a as AgentDef).id !== "",
	) as AgentDef[];
	if (parsedAgents.length === 0) {
		// Nothing to draw a ring for: let the caller show its placeholder.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	const rawLinks = Array.isArray(options.links) ? options.links : [];
	const parsedLinks = rawLinks.filter((l) => l && typeof l === "object") as MapLinkLike[];

	// --- who is TO (outside the ring) and who sits on it -------------------
	// TO is resolved BEFORE filtering so that a cancelled/idle TO is still drawn
	// (and never blanks the map). A hidden agent keeps no ring slot, so the
	// remaining faces re-space evenly around the ring. The selected agent stays
	// visible while it is only idle (never while cancelled).
	const toAgent: AgentDef | null = resolveToAgent(parsedAgents, rootAgentId);
	const toId = toAgent ? String(toAgent.id ?? "") : "";
	const agents = visibleAgents(parsedAgents, toId, selectedAgentId);
	const links = visibleLinks(parsedLinks, hiddenIds(parsedAgents, agents));
	const ringAgents = agents
		.filter((a) => a !== toAgent)
		.sort(
			(x, y) =>
				safeNumber(x.createdAt, 0) - safeNumber(y.createdAt, 0) ||
				String(x.id ?? "").localeCompare(String(y.id ?? "")),
		);
	if (ringAgents.length === 0 || ringAgents.length > ROUND_MAX_SLOTS) {
		// Either nothing to place on the ring, or too many faces to stay legible.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	// --- vertical budget: TO outside on top, the ring below ----------------
	const toH = toAgent ? ROBOT_H : 0;
	const ringTop = toH >= 1 ? toH + 1 : 0;
	const ringBottom = height - 1;
	const ringH = ringBottom - ringTop + 1;
	if (ringH < 7) return { lines: blankLines(width, height), nodes: [], fallback: true };

	const cx = (width - 1) / 2;
	const cy = (ringTop + ringBottom) / 2;
	const rx = Math.min((width - 2) / 2, 40);
	// Fill the vertical band: the ring's top/bottom rows land on ringTop/ringBottom.
	// Terminal cells are ~2:1, so ry is about half of rx for a circular look.
	const ry = Math.min((ringH - 1) / 2, Math.max(3, Math.round(rx / 2)));
	if (rx < 8 || ry < 3) return { lines: blankLines(width, height), nodes: [], fallback: true };

	const c = blankCanvas(width, height);

	// --- the ring ----------------------------------------------------------
	drawRing(c, cx, cy, rx, ry);

	// --- node coordinates --------------------------------------------------
	const nodes: RoundMapNode[] = [];
	if (toAgent) {
		const name = safeName(toAgent.name);
		const tx = clampInt(Math.round(cx) - Math.floor(ROBOT_W / 2), 1, Math.max(1, width - ROBOT_W - 1));
		nodes.push({
			agentId: String(toAgent.id),
			layer: layerOf(toAgent.layer),
			status: statusOf(toAgent.status),
			slot: -1,
			x: tx,
			y: 0,
			name,
			selected: String(toAgent.id) === selectedAgentId,
		});
	}
	const ringNodes: RoundMapNode[] = [];
	// Slots start at EAST and go clockwise. The pane is much wider than it is
	// tall, so spreading the faces along the horizontal axis keeps them (and the
	// paths between them) apart, and leaves the top of the ring free for TO's
	// leader line.
	for (let i = 0; i < ringAgents.length; i++) {
		const a = ringAgents[i]!;
		const th = (2 * Math.PI * i) / ringAgents.length;
		const icx = cx + 0.62 * rx * Math.cos(th);
		const icy = cy + 0.62 * ry * Math.sin(th);
		const x = clampInt(Math.round(icx) - Math.floor(ROBOT_W / 2), 2, Math.max(2, width - ROBOT_W - 2));
		const y = clampInt(Math.round(icy) - Math.floor(ROBOT_H / 2), ringTop + 1, Math.max(ringTop + 1, ringBottom - ROBOT_H));
		ringNodes.push({
			agentId: String(a.id),
			layer: layerOf(a.layer),
			status: statusOf(a.status),
			slot: i,
			x,
			y,
			name: safeName(a.name),
			selected: String(a.id) === selectedAgentId,
		});
	}
	// Icons must not overlap each other or TO, or the map is a mess.
	const blocks = [...nodes, ...ringNodes];
	for (let i = 0; i < blocks.length; i++) {
		for (let j = i + 1; j < blocks.length; j++) {
			const a = blocks[i]!;
			const b = blocks[j]!;
			const overlapX = a.x < b.x + ROBOT_W && b.x < a.x + ROBOT_W;
			const overlapY = a.y < b.y + ROBOT_H && b.y < a.y + ROBOT_H;
			if (overlapX && overlapY) return { lines: blankLines(width, height), nodes: [], fallback: true };
		}
	}
	nodes.push(...ringNodes);

	const byId = new Map<string, RoundMapNode>();
	for (const n of nodes) byId.set(n.agentId, n);

	// --- communication paths ------------------------------------------------
	const centreOf = (n: RoundMapNode): [number, number] => [n.x + Math.floor(ROBOT_W / 2), n.y + Math.floor(ROBOT_H / 2)];
	// Cells a path may not run through: every robot face.
	const inIcon = (x: number, y: number): boolean => {
		for (const n of nodes) {
			if (x >= n.x && x < n.x + ROBOT_W && y >= n.y && y < n.y + ROBOT_H) return true;
		}
		return false;
	};
	/** How many cells of `cells` are free (not inside a robot face). */
	const freeCount = (cells: Array<[number, number]>): number =>
		cells.reduce((acc, [x, y]) => acc + (inIcon(x, y) ? 0 : 1), 0);
	/**
	 * Pick the route with the most free cells: the straight line first, then an
	 * elbow (horizontal, vertical, horizontal) bent above the lateral gap and one
	 * bent below it. An elbow escapes the faces when two neighbours sit shoulder
	 * to shoulder on a flat ring.
	 */
	const routeBetween = (fx: number, fy: number, tx: number, ty: number): Array<[number, number]> => {
		const straight = lineCells(fx, fy, tx, ty);
		let best = straight;
		let bestScore = freeCount(straight);
		if (bestScore < straight.length) {
			const gaps = [
				Math.min(fy, ty) - 1,
				Math.max(fy, ty) + 1,
				Math.min(fy, ty) - 2,
				Math.max(fy, ty) + 2,
			].filter((gy) => gy >= ringTop && gy <= ringBottom);
			for (const gy of gaps) {
				const cells: Array<[number, number]> = [
					...lineCells(fx, fy, fx, gy),
					...lineCells(fx, gy, tx, gy),
					...lineCells(tx, gy, tx, ty),
				];
				// de-duplicate the joints
				const seen = new Set<string>();
				const uniq: Array<[number, number]> = [];
				for (const [x, y] of cells) {
					const k = `${x},${y}`;
					if (seen.has(k)) continue;
					seen.add(k);
					uniq.push([x, y]);
				}
				const score = freeCount(uniq);
				if (score > bestScore) {
					bestScore = score;
					best = uniq;
				}
			}
		}
		return best;
	};

	const paths: Array<{ link: MapLinkLike; cells: Array<[number, number]> }> = [];
	for (const link of links) {
		const aId = String(link.aId ?? "");
		const bId = String(link.bId ?? "");
		const na = byId.get(aId);
		const nb = byId.get(bId);
		if (!na || !nb || na === nb) continue;
		// The path starts at the SENDER so the animated dot travels with `tick`
		// and the direction flips with `lastFrom`.
		const from = link.lastFrom === "b" ? nb : na;
		const to = link.lastFrom === "b" ? na : nb;
		const [fx, fy] = centreOf(from);
		const [tx, ty] = centreOf(to);
		const cells = routeBetween(fx, fy, tx, ty);
		paths.push({ link, cells });
		for (const [px, py] of cells) {
			// never draw over a robot icon or the TO block
			const kd = kindAt(c, px, py);
			if (kd === "icon" || kd === "to") continue;
			put(c, px, py, PATH, "path", ["ring", "path", "dot"]);
		}
	}

	// --- TO block (outside the ring) + a leader down to the circle ----------
	if (toAgent) {
		const n = byId.get(String(toAgent.id))!;
		for (let i = 0; i < ROBOT_H; i++) {
			const row = ROBOT_ART[i]!;
			let col = 0;
			for (const ch of row) {
				put(c, n.x + col, n.y + i, ch, "to", ["ring", "path"]);
				col += plainWidth(ch) || 1;
			}
		}
		// name + status label to the right of the TO icon
		const label = `${n.selected ? "▸" : " "}${n.name}`;
		const room = Math.max(0, width - (n.x + ROBOT_W) - 1);
		const lx = n.x + ROBOT_W + 1;
		if (room >= 4) {
			const used = putText(c, lx, n.y + 1, truncatePlain(label, Math.max(3, room - 2)), "label", room, ["path"]);
			const st = statusGlyph(n.status, tick);
			if (used > 0 && lx + used + 2 <= width) put(c, lx + used + 1, n.y + 1, st, "label", ["path"]);
		}
	}

	// --- ring icons ---------------------------------------------------------
	for (const n of ringNodes) {
		for (let i = 0; i < ROBOT_H; i++) {
			const row = ROBOT_ART[i]!;
			let col = 0;
			for (const ch of row) {
				put(c, n.x + col, n.y + i, ch, "icon", ["ring", "path", "dot"]);
				col += plainWidth(ch) || 1;
			}
		}
	}

	// --- labels -------------------------------------------------------------
	// Label budget: as wide as the ring allows without the labels turning into a
	// wall of text. The NAME is what matters — the status glyph is dropped when
	// the name alone would not fit beside it, and the name is only truncated
	// after that.
	const maxLabel = Math.max(LABEL_MIN + 2, Math.min(14, Math.floor(rx * 0.75)));
	for (const n of ringNodes) {
		const mark = n.selected ? "▸" : "";
		const glyph = statusGlyph(n.status, tick);
		const markW = plainWidth(mark);
		let text: string;
		if (plainWidth(mark + glyph + n.name) <= maxLabel) {
			text = mark + glyph + n.name;
		} else if (plainWidth(mark + n.name) <= maxLabel) {
			text = mark + n.name; // drop the glyph, keep the whole name
		} else {
			text = mark + truncatePlain(n.name, Math.max(LABEL_MIN - markW, maxLabel - markW));
		}
		text = truncatePlain(text, Math.max(LABEL_MIN, plainWidth(text)));
		const w = plainWidth(text);
		const want = n.x + Math.floor(ROBOT_W / 2) - Math.floor(w / 2);
		const lo = 2;
		const hi = Math.max(lo, width - 3 - w);
		const lx = clampInt(want, lo, hi);
		// prefer under the face, then above it, then the row after the face's top
		const candidates = [n.y + ROBOT_H, n.y - 1, n.y + ROBOT_H + 1];
		let placed = false;
		for (const ly of candidates) {
			if (ly < ringTop || ly > ringBottom) continue;
			if (!freeRun(c, lx, ly, w, ["path", "dot"])) continue;
			if (putText(c, lx, ly, text, "label", w, ["path", "dot"]) === w) {
				placed = true;
				break;
			}
		}
		if (!placed) putText(c, lx, n.y + ROBOT_H, text, "label", w, ["path", "dot", "ring"]);
	}

	// --- the moving dots (LAST: nothing may cover them) ---------------------
	// Each dot sits on its own link's path, offset by the link key so two links
	// do not pulse in lockstep, and it walks the path as `tick` grows. Because
	// the path was traced from the SENDER, the direction flips with `lastFrom`.
	const blockedForDot = ["icon", "label", "to"];
	let dotsPlaced = 0;
	for (const { link, cells } of paths) {
		const len = cells.length;
		if (len === 0) continue;
		const movable = Math.max(2, len - 1);
		const offset = hashStr(String(link.key ?? `${link.aId ?? ""}|${link.bId ?? ""}`)) % movable;
		const step = mod(tick, movable);
		const start = (step + offset) % movable;
		// A dot NEVER destroys a robot face, a label or the TO block — it only
		// lands on a path cell (preferred), then on the ring, then on empty space.
		// If the whole path is covered, the link simply shows no dot.
		const tries: Array<{ banned: string[]; overwrite: string[] }> = [
			{ banned: [...blockedForDot, "ring"], overwrite: ["path"] },
			{ banned: [...blockedForDot], overwrite: ["path", "ring"] },
			{ banned: [...blockedForDot], overwrite: ["path", "ring"] },
		];
		let placed = false;
		for (const t of tries) {
			for (let k = 0; k < len && !placed; k++) {
				const [px, py] = cells[(start + k) % len]!;
				if (t.banned.includes(kindAt(c, px, py))) continue;
				if (put(c, px, py, DOT, "dot", t.overwrite)) placed = true;
			}
			if (placed) break;
		}
		if (placed) dotsPlaced++;
	}

	// Every link must show its moving dot. When the pane is so tight that a path
	// is swallowed by the robot faces around it (small ring, many agents), the
	// canvas cannot express the traffic — hand back to the row view instead of
	// drawing a link with no dot.
	if (dotsPlaced < paths.length) {
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	return { lines: canvasLines(c), nodes, fallback: false };
}
