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
 *  1. `renderRoundMap` — the round-table view, PRIMARY. The agents are spread
 *     evenly around an INVISIBLE ellipse (no circle is drawn: no ─ │ ╱ ╲ ╭ ╮ ╰ ╯
 *     outside the 5x3 robot faces). Visible LAYER-1 agents are robot faces, TO
 *     sits outside them alone on the top row, visible LAYER >= 2 agents are
 *     single-cell dots ORBITING their supervisor's face (animated by `tick`),
 *     and every active link is a dotted path with one animated ●. Returns a
 *     character canvas (`lines`) plus node coordinates (`nodes`, each tagged
 *     kind "face" | "orbit"). Falls back when the pane is too small, or the
 *     faces cannot be placed at the minimum separation, for a legible map.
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
 * here or it would keep a ring slot. Cancelled wins over selected. A hidden
 * face agent hands its slot back, so the survivors re-space evenly; a hidden
 * orbiter simply loses its dot.
 *
 * A hidden agent takes its links with it: any link touching one is dropped, so
 * no dangling path, no orphan ● dot, no ═ wire. The freed ring slot is re-used,
 * so the remaining agents re-space evenly around the circle. TO is never
 * hidden, so the map never blanks because of a cancelled or idle root; if the
 * filter leaves only TO, the round map returns `fallback: true` and the row
 * view shows the single TO row. "Hidden" is not "unknown": a link whose
 * endpoint matches no agent at all is kept, and the row view draws it on a
 * ghost row as before.
 *
 * ORBITING DOTS (layer >= 2 agents). Each one circles its supervisor's face on
 * a small invisible ellipse (ORBIT_RX x ORBIT_RY) and there are two clocks:
 *
 *  - POSITION, `ORBIT_PERIOD` = 60 ticks per full lap. The TUI redraws every
 *    ~100 ms, so a lap takes about SIX SECONDS — slow enough to follow by eye,
 *    and ~2 ticks per ellipse cell, so the dot still steps a few times a second
 *    (a dot may sit on the same cell for two ticks; that is expected).
 *  - BLINK on the glyph: `BLINK_PERIOD` = 6 ticks, `BLINK_ON_TICKS` = 3 of them
 *    bright and 3 dim (3.3 Hz at ~100 ms — flashes without strobing). The
 *    bright half uses the angle-selected glyph (o / ∘ / •), the dim half drops
 *    to `∘` (ORBIT_DIM_GLYPH), which is still an orbit glyph — so "one orbit
 *    cell per orbit node" holds at every tick and the dot never disappears. It
 *    is never a space, and never `·` (which is uniquely the PATH body).
 *    Phase: `hashStr(agentId)` so two dots never blink in lockstep; the value
 *    is `orbitBlinkOn(agentId, tick)` = `(tick + hash) mod 6 < 3`, which is the
 *    SAME arithmetic render.ts uses for its colour blink (`orbitBlinkOn` /
 *    `ORBIT_BLINK_PERIOD` / `ORBIT_BLINK_ON` there), so the bright glyph and
 *    the bright colour happen on the same tick. Everything is a pure function
 *    of `tick`: no clock, no randomness.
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
//
// GEOMETRY (rewritten — there is NO DRAWN CIRCLE any more).
//
// The agents are still arranged AROUND a circle, but the circle itself is
// invisible: no ring/arc glyphs are ever drawn (no ─ │ ╱ ╲ ╭ ╮ ╰ ╯ outside the
// 5x3 robot faces). What is left on the canvas is the arrangement:
//
//   - TO sits OUTSIDE the arrangement, alone on the top rows (y === 0), label
//     to the right of its face. Always. (Unchanged requirement.)
//   - every OTHER visible agent at LAYER 1 is a 5x3 robot face, placed on an
//     INVISIBLE ELLIPSE that spans the whole canvas:
//         cx = (width - 1) / 2,  cy = (bandTop + bandBottom) / 2
//         rx = (width - ROBOT_W - 2) / 2
//         ry = (bandH - ROBOT_H - LABEL_H - 1) / 2
//     and placed EVENLY BY ANGLE:  th = π + 2π·i/n, x = cx + rx·cos th,
//     y = cy + ry·sin th  (top-left of the face box, then clamped so the box
//     always stays inside the canvas).
//   - MINIMUM SEPARATION is the real gate (the old fixed 8-slot cap is gone —
//     see roundSlotCap()). Two faces must be at least GAP_COLS columns apart OR
//     GAP_ROWS rows apart (i.e. 2 clear columns / 2 clear rows around the
//     5x3 box). If the evenly-spread positions collide, the conflicting angles
//     are nudged apart along the ellipse a few times; if that does not resolve
//     them the whole map falls back to the row view (`fallback: true`).
//   - every visible agent at LAYER >= 2 is NOT a face: it is a single-cell DOT
//     (· ∘ • o, chosen from where it sits on its little ellipse) ORBITING its
//     nearest visible ancestor — its supervisor — on a small ellipse around
//     that supervisor's face box, at an angle that advances with `tick`.
//     Layer-1 agents stay full faces because they report to TO. An orbiter
//     whose supervisor is not on the canvas orbits TO.
//   - communication paths stay: a dotted `·` body (Bresenham line / elbow) with
//     one animated `●` per link, connecting the faces / orbit dots of the two
//     agents that are talking.
//
// `nodes[]` reports where everything ended up: a `RoundMapNode` per visible
// agent, with `kind: "face" | "orbit"` (additive field). For a face, (x, y) is
// the top-left of the 5x3 robot box and `slot` is its 0-based index around the
// ring; for an orbit dot, (x, y) is the single dot cell itself and `slot` is
// -1 (so `slot` alone no longer identifies TO — use `kind`).

/** A 3-row robot face: rounded box, two eyes, a mouth. */
const ROBOT_ART: readonly string[] = ["╭───╮", "│o_o│", "╰───╯"];
const ROBOT_W = 5; // columns
const ROBOT_H = 3; // rows
/**
 * Body glyph of a communication path. The circle is no longer drawn at all, so
 * the only structure on the canvas is the dotted path (·) and the animated ●.
 */
const PATH = "·";
/**
 * Orbit dot glyphs, picked from where the dot sits on its little ellipse so the
 * orbit reads as a ring of dots even in a still frame.
 */
const ORBIT_GLYPHS: readonly string[] = ["•", "∘", "•", "o"]; // SE, SW, NW, NE quadrants
/** Below this pane size the arrangement cannot be laid out legibly — fallback. */
const ROUND_MIN_W = 30;
const ROUND_MIN_H = 10;
/** Floor of the canvas-derived slot cap (roundSlotCap): a narrow pane keeps 8. */
const ROUND_MAX_SLOTS = 8;
/** Hard ceiling the width-derived slot cap may not exceed. */
const ROUND_SLOT_CAP_MAX = 20;
/** Smallest a name label may be truncated to. */
const LABEL_MIN = 4;
/** Rows a face's label may occupy under it (reserved when fitting the ellipse). */
const LABEL_H = 1;
/**
 * MINIMUM SEPARATION between two face boxes: 5x3 faces must be at least
 * GAP_COLS columns apart (i.e. 2 clear columns between the boxes) OR at least
 * GAP_ROWS rows apart (2 clear rows).
 */
const GAP_COLS = ROBOT_W + 2;
const GAP_ROWS = ROBOT_H + 2;
/** Orbit ellipse around a supervisor's face: columns and rows. */
const ORBIT_RX = 6;
const ORBIT_RY = 3;

/**
 * Ticks per full lap of an orbit dot. The TUI redraws every ~100 ms, so 60
 * ticks is about a 6-second lap — slow enough to follow with the eye. With the
 * ORBIT_RX/ORBIT_RY ellipse that is ~2 ticks per cell, so the dot still steps
 * a few times per second.
 */
const ORBIT_PERIOD = 60;

/**
 * Blink pattern for the orbit dots: BLINK_PERIOD ticks, ON_TICKS of them bright
 * and the rest dim. 3 on / 3 off at ~100 ms is 3.3 Hz — visibly flashing
 * without strobing. Every dot has its own phase (hash of its agentId) so they
 * do not blink in lockstep.
 */
const BLINK_PERIOD = 6;
const BLINK_ON_TICKS = 3;
/** The dim half of the blink. It is still one of the three orbit glyphs, so it
 *  counts as the dot: the dot never disappears, it only dims. */
const ORBIT_DIM_GLYPH = "∘";
/**
 * Cell kinds a FACE label may be drawn over: a dotted path (and a link's ●),
 * never a face, never another label, never an orbit dot.
 */
const STRUCTURE: readonly string[] = ["path", "dot"];

export interface RoundMapNode {
	agentId: string;
	layer: number;
	status: AgentStatus;
	/** 0-based index around the (invisible) ring; -1 for TO and for orbit dots. */
	slot: number;
	/**
	 * "face" — a 5x3 robot face whose top-left is (x, y).
	 * "orbit" — a single-cell dot at (x, y) orbiting its supervisor's face.
	 */
	kind?: "face" | "orbit";
	/**
	 * For kind "orbit" only: the agentId of the FACE this dot orbits (its
	 * nearest visible ancestor drawn as a face — an orbit chain flattens onto a
	 * face, so a layer-3 dot orbits the same face as its layer-2 parent).
	 */
	supervisorId?: string;
	/** Top-left of the face box (kind "face") or the dot cell (kind "orbit"). */
	x: number;
	y: number;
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

/**
 * How many agents may share the ring on this canvas. The old fixed 8-slot cap
 * is gone: a full-screen map gets more seats, a narrow pane keeps the old 8.
 *
 *   roundSlotCap(w, h) = clamp(floor((w · (h - 4)) / 220), 8, 20)
 *
 * The numerator is the free area of the ring band (the 4 top rows are TO's);
 * 220 is the area one 5x3 face needs to breathe, derived from the minimum
 * separation (a 7x5 exclusion box = 35 cells, ~6.3 configurations per box ->
 * ~220). Measured capacities (TO + N layer-1 faces): 40x22 -> 8, 60x22 -> 8,
 * 80x30 -> 9, 120x34 -> 16, 160x40 -> 20. The SEPARATION check in placeFaces()
 * stays the real gate — this is only a sanity ceiling.
 */
function roundSlotCap(width: number, height: number): number {
	const w = Number.isFinite(width) ? Math.max(0, Math.trunc(width)) : 0;
	const h = Number.isFinite(height) ? Math.max(0, Math.trunc(height)) : 0;
	const area = (w * Math.max(0, h - 4)) / 220;
	const n = Math.floor(area);
	return Math.min(ROUND_SLOT_CAP_MAX, Math.max(ROUND_MAX_SLOTS, n));
}

// --- canvas ---------------------------------------------------------------

interface Canvas {
	width: number;
	height: number;
	/** cells[y][x]; "" marks the trailing half of a double-width glyph. */
	cells: string[][];
	/** Semantic tag per cell: "" | "path" | "dot" | "face" | "to" | "label" | "orbit". */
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

/**
 * Can a NAME run of `w` columns start at (x, y)? Every cell it needs must be
 * free (or of an allowed kind), AND the cells immediately before and after it
 * must not be text either — otherwise two labels glue together into one word
 * ("Face0Orb0") and neither is readable. Off-canvas on either side counts as
 * padding (the canvas edge already separates the label).
 */
function freeNameRun(c: Canvas, x: number, y: number, w: number, allowed: readonly string[]): boolean {
	if (!freeRun(c, x, y, w, allowed)) return false;
	const before = x - 1 >= 0 ? (c.kind[y]![x - 1] ?? "") : "edge";
	const after = x + w < c.width ? (c.kind[y]![x + w] ?? "") : "edge";
	return (before === "" || before === "edge" || allowed.includes(before)) &&
		(after === "" || after === "edge" || allowed.includes(after));
}

function clampInt(v: number, lo: number, hi: number): number {
	if (!Number.isFinite(v)) return lo;
	const n = Math.trunc(v);
	if (hi < lo) return lo;
	return Math.max(lo, Math.min(hi, n));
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

// --- face placement -------------------------------------------------------

interface FaceSpot {
	x: number;
	y: number;
}

/** Are two 5x3 face boxes at least GAP_COLS apart OR GAP_ROWS apart? */
function facesApart(a: FaceSpot, b: FaceSpot): boolean {
	const dx = Math.abs(a.x - b.x);
	const dy = Math.abs(a.y - b.y);
	return dx >= GAP_COLS || dy >= GAP_ROWS;
}

/**
 * Place `n` face boxes on the INVISIBLE ellipse, EVENLY BY ANGLE.
 *
 * Returns null when the canvas cannot hold them: either a pair is still closer
 * than the minimum separation after the push-apart passes, or the band is too
 * short for even one face. The caller then falls back to the row view.
 *
 * `bandTop..bandBottom` is the vertical band the faces must stay inside (below
 * TO's block).
 */
function placeFaces(
	n: number,
	width: number,
	bandTop: number,
	bandBottom: number,
): FaceSpot[] | null {
	if (n <= 0) return [];
	const bandH = bandBottom - bandTop + 1;
	if (bandH < ROBOT_H) return null;

	const cx = (width - 1) / 2;
	const cy = (bandTop + bandBottom) / 2;
	// The ellipse spans (almost) the whole canvas: the full width minus the icon
	// and a 2-column gutter, and the full band minus the icon, one label row and
	// one row of air.
	const rx = Math.max(1, (width - ROBOT_W - 2) / 2);
	const ry = Math.max(0.5, (bandH - ROBOT_H - LABEL_H - 1) / 2);

	// Canvas bounds for the face box, with a 2-column gutter so TO's row and the
	// left/right edges never clip a face.
	const xLo = 2;
	const xHi = Math.max(0, width - ROBOT_W - 2);
	const yLo = bandTop;
	const yHi = Math.max(bandTop, bandBottom - ROBOT_H);

	// Even spread by angle: 2π·i/n, starting at WEST (π) and going clockwise, so
	// the first agents fan out left-to-right across the ring.
	const angles: number[] = [];
	for (let i = 0; i < n; i++) angles.push(Math.PI + (2 * Math.PI * i) / n);

	const project = (th: number): FaceSpot => ({
		x: clampInt(Math.round(cx + rx * Math.cos(th) - ROBOT_W / 2), xLo, xHi),
		y: clampInt(Math.round(cy + ry * Math.sin(th) - ROBOT_H / 2), yLo, yHi),
	});

	// --- minimum separation -------------------------------------------------
	// The pixel grid is coarse (a 3-row face box on a 20-row canvas), so a
	// perfectly even angular spread can still land two neighbours on top of each
	// other. Push the colliding PAIR apart along the ellipse: the lower-indexed
	// node retreats (angle -), the higher-indexed one advances (angle +). A
	// couple of dozen passes is plenty; the gap check below is what decides.
	const step = Math.max(0.06, (2 * Math.PI) / (n * 6));
	let spots = angles.map(project);
	let ok = false;
	for (let pass = 0; pass <= 24; pass++) {
		let worstScore = 0;
		let wi = -1;
		let wj = -1;
		for (let i = 0; i < n; i++) {
			for (let j = i + 1; j < n; j++) {
				const a = spots[i]!;
				const b = spots[j]!;
				if (facesApart(a, b)) continue;
				const dx = GAP_COLS - Math.abs(a.x - b.x);
				const dy = Math.abs(a.y - b.y) >= GAP_ROWS ? 0 : GAP_ROWS - Math.abs(a.y - b.y);
				const score = dx + dy;
				if (score > worstScore) {
					worstScore = score;
					wi = i;
					wj = j;
				}
			}
		}
		if (wi < 0) {
			ok = true;
			break;
		}
		// nudge the offending pair apart along the ellipse and re-project
		angles[wi] = angles[wi]! - step;
		angles[wj] = angles[wj]! + step;
		spots = angles.map(project);
	}
	if (!ok) return null;
	return spots;
}

/**
 * True when an orbiting dot is in the BRIGHT half of its blink at this tick.
 * The phase is derived from the agent id, so two dots blink out of step, and it
 * is a pure function of the tick: no clock, no randomness.
 */
function orbitBlinkOn(agentId: string, tick: number): boolean {
	const phase = hashStr(String(agentId ?? "")) % BLINK_PERIOD;
	return mod(tick + phase, BLINK_PERIOD) < BLINK_ON_TICKS;
}

/** The glyph an orbiting dot takes at angle `th` (deterministic, no randomness). */
function orbitGlyph(th: number): string {
	// cos > 0 -> east half, sin > 0 -> south half (canvas y grows downward).
	// On the unit circle |cos| and |sin| can never BOTH be small (0.45² + 0.45²
	// = 0.405 < 1), so there is no "near the centre" case: a dot is always either
	// on a cardinal point (one component near ±1) or on a diagonal. That is why
	// the dot glyphs are exactly { o, ∘, • } and '·' stays uniquely the PATH body.
	const c = Math.cos(th);
	const s = Math.sin(th);
	const east = c >= 0;
	const south = s >= 0;
	const diagonal = Math.abs(c) > 0.45 && Math.abs(s) > 0.45;
	if (!diagonal) return "o"; // a cardinal point of the orbit
	return ORBIT_GLYPHS[(east ? 0 : 1) + (south ? 0 : 2)] ?? "•";
}

/** Draw the 3-row robot face at (x, y) with the given cell kind. */
function drawFace(c: Canvas, x: number, y: number, kind: string): void {
	for (let i = 0; i < ROBOT_H; i++) {
		const row = ROBOT_ART[i]!;
		let col = 0;
		for (const ch of row) {
			put(c, x + col, y + i, ch, kind, ["path", "dot", "orbit"]);
			col += plainWidth(ch) || 1;
		}
	}
}

// --- entry point ----------------------------------------------------------

/**
 * Render the radial round-table map: robot faces spread evenly around an
 * INVISIBLE ellipse, TO outside it (alone on the top row), orbiting dots for
 * layer >= 2 agents around their supervisor, and a dotted path (with an
 * animated ●) for every active link.
 *
 * Returns `fallback: true` (with a blank canvas) when the pane is too small to
 * place the faces without a collision, or when there are no agents at all — the
 * caller should then use `renderAgentMap`.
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

	// --- who is TO (outside the ring) and who is on it ----------------------
	// TO is resolved BEFORE filtering so that a cancelled/idle TO is still drawn
	// (and never blanks the map). A hidden agent keeps no ring slot, so the
	// remaining faces re-space evenly around the ring. The selected agent stays
	// visible while it is only idle (never while cancelled).
	const toAgent: AgentDef | null = resolveToAgent(parsedAgents, rootAgentId);
	const toId = toAgent ? String(toAgent.id ?? "") : "";
	const agents = visibleAgents(parsedAgents, toId, selectedAgentId);
	const links = visibleLinks(parsedLinks, hiddenIds(parsedAgents, agents));

	const order = (x: AgentDef, y: AgentDef): number =>
		safeNumber(x.createdAt, 0) - safeNumber(y.createdAt, 0) ||
		String(x.id ?? "").localeCompare(String(y.id ?? ""));

	// Faces = visible LAYER-1 agents (they report to TO). Everything at layer >= 2
	// is an orbiting dot around its supervisor instead.
	const faceAgents = agents.filter((a) => a !== toAgent && layerOf(a.layer) === 1).sort(order);
	const orbitAgents = agents.filter((a) => a !== toAgent && layerOf(a.layer) >= 2).sort(order);
	if (faceAgents.length === 0) {
		// Nothing to arrange around: only TO is left, or there are only deep
		// agents with no visible supervisor to orbit. Fall back to the row view.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}
	if (faceAgents.length > roundSlotCap(width, height)) {
		// Too many faces to stay legible on this canvas.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	// --- vertical budget: TO alone on the top rows, the ring below ----------
	const toH = toAgent ? ROBOT_H : 0;
	const bandTop = toH >= 1 ? toH + 1 : 0;
	const bandBottom = height - 1;
	const spots = placeFaces(faceAgents.length, width, bandTop, bandBottom);
	if (!spots) return { lines: blankLines(width, height), nodes: [], fallback: true };

	const c = blankCanvas(width, height);

	// --- face nodes: TO (outside, y === 0) + the ring ----------------------
	const nodes: RoundMapNode[] = [];
	const cx = (width - 1) / 2;
	if (toAgent) {
		const tx = clampInt(Math.round(cx) - Math.floor(ROBOT_W / 2), 1, Math.max(1, width - ROBOT_W - 1));
		nodes.push({
			agentId: String(toAgent.id),
			layer: layerOf(toAgent.layer),
			status: statusOf(toAgent.status),
			slot: -1,
			kind: "face",
			x: tx,
			y: 0,
			name: safeName(toAgent.name),
			selected: String(toAgent.id) === selectedAgentId,
		});
	}
	const faceNodes: RoundMapNode[] = [];
	for (let i = 0; i < faceAgents.length; i++) {
		const a = faceAgents[i]!;
		const spot = spots[i]!;
		faceNodes.push({
			agentId: String(a.id),
			layer: layerOf(a.layer),
			status: statusOf(a.status),
			slot: i,
			kind: "face",
			x: spot.x,
			y: spot.y,
			name: safeName(a.name),
			selected: String(a.id) === selectedAgentId,
		});
	}
	// Belt and braces: the push-apart pass already guarantees this, but re-check
	// the separation on the FINAL coordinates before drawing anything.
	const allFaces = [...nodes, ...faceNodes];
	for (let i = 0; i < allFaces.length; i++) {
		const a = allFaces[i]!;
		if (a.x < 0 || a.y < 0 || a.x + ROBOT_W > width || a.y + ROBOT_H > height) {
			return { lines: blankLines(width, height), nodes: [], fallback: true };
		}
		for (let j = i + 1; j < allFaces.length; j++) {
			if (!facesApart(a, allFaces[j]!)) {
				return { lines: blankLines(width, height), nodes: [], fallback: true };
			}
		}
	}
	nodes.push(...faceNodes);

	// --- orbit dots: layer >= 2, orbiting their visible supervisor ----------
	// Supervisor = nearest visible ancestor (walk parentId up, skipping hidden
	// agents); if none resolves, the dot orbits TO. The angle advances with
	// `tick`, so the dots visibly orbit.
	const faceById = new Map<string, RoundMapNode>();
	for (const n of allFaces) faceById.set(n.agentId, n);
	const toNode = toAgent ? faceById.get(String(toAgent.id)) ?? null : null;
	const parentOf = new Map<string, string>();
	for (const a of parsedAgents) {
		const id = String(a.id ?? "");
		if (!id) continue;
		const p = a.parentId === null || a.parentId === undefined ? "" : String(a.parentId);
		if (p) parentOf.set(id, p);
	}
	const supervisorOf = (agentId: string): RoundMapNode | null => {
		let cur = parentOf.get(agentId) ?? "";
		let guard = 0;
		while (cur && guard++ < 64) {
			const hit = faceById.get(cur);
			if (hit) return hit;
			cur = parentOf.get(cur) ?? "";
		}
		return toNode;
	};
	/** Is this cell still free (no face, label, path, link dot or orbit dot)? */
	const cellFree = (x: number, y: number): boolean =>
		y >= 0 && y < height && x >= 0 && x < width && kindAt(c, x, y) === "";

	/**
	 * Reserve the orbit-dot CELLS before anything is drawn over them.
	 *
	 * The dots are placed FIRST (on an empty canvas, so only the face boxes are
	 * obstacles), and every cell a dot takes is marked with the "orbit" kind
	 * straight away. The path pass, the label pass and the link-dot pass all
	 * refuse an "orbit" cell, so a dot can never be overwritten — and because a
	 * cell is marked the moment it is claimed, two dots can never land on the
	 * same cell either (which would leave one of them with no glyph at all).
	 *
	 * Orbiters are grouped by supervisor and spread EVENLY around that
	 * supervisor's box, so four sub-agents of one supervisor do not pile up on
	 * the same side of the little ellipse.
	 */
	const orbitNodes: RoundMapNode[] = [];
	const orbitGlyphAt: Array<{ x: number; y: number; glyph: string }> = [];
	const bySupervisor = new Map<string, AgentDef[]>();
	for (const a of orbitAgents) {
		const sup = supervisorOf(String(a.id));
		if (!sup) continue; // no supervisor to orbit -> omit the dot
		const bucket = bySupervisor.get(sup.agentId);
		if (bucket) bucket.push(a);
		else bySupervisor.set(sup.agentId, [a]);
	}
	// the tick drives the orbit (never random): one full lap every ORBIT_PERIOD
	// ticks (~6 s at the TUI's 100 ms redraw). The dot may sit on the same cell
	// for two ticks in a row, which is fine — the blink keeps it alive.
	const spin = (mod(tick, ORBIT_PERIOD) / ORBIT_PERIOD) * 2 * Math.PI;
	for (const [supId, bucket] of bySupervisor) {
		const sup = faceById.get(supId);
		if (!sup) continue;
		const scx = sup.x + (ROBOT_W - 1) / 2; // supervisor box centre column
		const scy = sup.y + (ROBOT_H - 1) / 2; // supervisor box centre row
		for (let i = 0; i < bucket.length; i++) {
			const a = bucket[i]!;
			// even share of the little ellipse per supervisor, plus a stable
			// per-agent phase so two supervisors' dots do not lockstep
			const base = (2 * Math.PI * i) / bucket.length + hashPhase(String(a.id));
			// Candidates: the nominal radius, then a tighter one, then a wider one,
			// at the 9 nearest angles — so a dot lands next to its supervisor rather
			// than being dropped over one blocked cell. NO clamping: a cell off the
			// canvas is simply not a candidate, so the dot tries the next angle
			// instead of being squashed onto the edge (which would make it look
			// like part of the supervisor's box).
			//
			// Every free candidate is SCORED rather than taking the first one: a
			// cell that touches an already-placed orbit dot costs a lot (two dots
			// side by side read as the word "oo"), a cell next to a face or a label
			// costs a little, and the angle closest to the ideal position wins ties.
			const radii: Array<[number, number]> = [
				[ORBIT_RX, ORBIT_RY],
				[ORBIT_RX - 2, ORBIT_RY - 1],
				[ORBIT_RX + 2, ORBIT_RY + 1],
			];
			let placed = false;
			let px = 0;
			let py = 0;
			let pth = 0;
			let bestScore = Number.POSITIVE_INFINITY;
			for (let r = 0; r < radii.length; r++) {
				const [rx, ry] = radii[r]!;
				if (rx < 3 || ry < 1) continue;
				const th0 = base + spin;
				for (let k = 0; k < 9; k++) {
					const th = th0 + (k * Math.PI) / 4;
					const tx = Math.round(scx + rx * Math.cos(th));
					const ty = Math.round(scy + ry * Math.sin(th));
					if (!cellFree(tx, ty)) continue;
					// The ANGLE dominates: the dot must actually travel around its
					// ellipse as the tick advances, so the candidate at the ideal
					// angle (k = 0) beats one that is merely tidier. The adjacency
					// penalties stay big enough to dodge a neighbour dot (a face-on
					// neighbour costs 40 = four 45-degree steps) without pinning the
					// dot to one cell.
					let score = k * 10 + r * 4;
					for (const [ox, oy] of [
						[1, 0],
						[-1, 0],
						[0, 1],
						[0, -1],
					] as const) {
						if (kindAt(c, tx + ox, ty + oy) === "orbit") score += 40;
					}
					for (const [ox, oy] of [
						[1, 1],
						[-1, 1],
						[1, -1],
						[-1, -1],
					] as const) {
						const kk = kindAt(c, tx + ox, ty + oy);
						if (kk === "orbit") score += 12;
						else if (kk === "label" || kk === "face" || kk === "to") score += 3;
					}
					if (score < bestScore) {
						bestScore = score;
						px = tx;
						py = ty;
						pth = th;
						placed = true;
					}
				}
			}
			if (!placed) continue; // too tight: omit the dot rather than clobber
			// Blink on the GLYPH: the bright half keeps the angle-selected glyph
			// (o / ∘ / •), the dim half drops to ORBIT_DIM_GLYPH. Both are orbit
			// glyphs, so the cell is still "the dot" at every tick.
			const glyph = orbitBlinkOn(String(a.id), tick) ? orbitGlyph(pth) : ORBIT_DIM_GLYPH;
			// claim the cell NOW: every later pass refuses an "orbit" cell
			if (!put(c, px, py, glyph, "orbit", [])) continue;
			orbitGlyphAt.push({ x: px, y: py, glyph });
			orbitNodes.push({
				agentId: String(a.id),
				layer: layerOf(a.layer),
				status: statusOf(a.status),
				slot: -1,
				kind: "orbit",
				supervisorId: sup.agentId,
				x: px,
				y: py,
				name: safeName(a.name),
				selected: String(a.id) === selectedAgentId,
			});
		}
	}
	nodes.push(...orbitNodes);

	const byId = new Map<string, RoundMapNode>();
	for (const n of nodes) byId.set(n.agentId, n);

	// --- communication paths ------------------------------------------------
	/** Where a path attaches: the face's box centre, or the orbit dot itself. */
	const centreOf = (n: RoundMapNode): [number, number] =>
		n.kind === "orbit"
			? [n.x, n.y]
			: [n.x + Math.floor(ROBOT_W / 2), n.y + Math.floor(ROBOT_H / 2)];
	// Cells a path may not run through: every robot face box.
	const inFace = (x: number, y: number): boolean => {
		for (const n of allFaces) {
			if (x >= n.x && x < n.x + ROBOT_W && y >= n.y && y < n.y + ROBOT_H) return true;
		}
		return false;
	};
	/** How many cells of `cells` are free (not inside a robot face). */
	const freeCount = (cells: Array<[number, number]>): number =>
		cells.reduce((acc, [x, y]) => acc + (inFace(x, y) ? 0 : 1), 0);
	/**
	 * Pick the route with the most free cells: the straight line first, then an
	 * elbow (vertical, horizontal, vertical) bent above the lateral gap and one
	 * bent below it. An elbow escapes the faces when two neighbours sit shoulder
	 * to shoulder on the ring.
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
				Math.max(fy, ty) + 3,
			].filter((gy) => gy >= bandTop && gy <= bandBottom);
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
		for (const [qx, qy] of cells) {
			if (inFace(qx, qy)) continue; // never draw over a robot icon
			if (kindAt(c, qx, qy) === "orbit") continue; // never a path over a dot
			put(c, qx, qy, PATH, "path", ["path", "dot"]);
		}
	}

	// --- faces: the TO block (outside the ring) and the ring faces ---------
	if (toAgent) {
		const n = byId.get(String(toAgent.id))!;
		drawFace(c, n.x, n.y, "to");
	}
	for (const n of faceNodes) drawFace(c, n.x, n.y, "face");

	// --- TO's name, to the right of its face --------------------------------
	if (toAgent) {
		const n = byId.get(String(toAgent.id))!;
		const label = `${n.selected ? "▸" : " "}${n.name}`;
		const room = Math.max(0, width - (n.x + ROBOT_W) - 1);
		const lx = n.x + ROBOT_W + 1;
		if (room >= 4) {
			const used = putText(c, lx, n.y + 1, truncatePlain(label, Math.max(3, room - 2)), "label", room, ["path"]);
			const st = statusGlyph(n.status, tick);
			if (used > 0 && lx + used + 2 <= width) put(c, lx + used + 1, n.y + 1, st, "label", ["path"]);
		}
	}

	// --- ring labels: never on a face, never on another label ---------------
	// Label budget: as wide as the ring allows without the labels turning into a
	// wall of text. The NAME is what matters — the status glyph is dropped when
	// the name alone would not fit beside it, and the name is only truncated
	// after that.
	const rxLabel = Math.max(1, (width - ROBOT_W - 2) / 2);
	const maxLabel = Math.max(LABEL_MIN + 2, Math.min(14, Math.floor(rxLabel * 0.75)));
	for (const n of faceNodes) {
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
		// prefer under the face, then above it, then the row after that, then two
		// rows further out — every candidate is checked against faces and labels.
		const candidates: number[] = [n.y + ROBOT_H, n.y - 1, n.y + ROBOT_H + 1, n.y - 2, n.y + ROBOT_H + 2];
		let placed = false;
		// Pass 1: a candidate that is also separated from other text by a column.
		for (const ly of candidates) {
			if (ly < 0 || ly > height - 1) continue;
			if (!freeNameRun(c, lx, ly, w, STRUCTURE)) continue;
			if (putText(c, lx, ly, text, "label", w, STRUCTURE) === w) {
				placed = true;
				break;
			}
		}
		// Pass 2: same candidates, spacing relaxed (but still never on a face,
		// a label or an orbit dot).
		if (!placed) {
			for (const ly of candidates) {
				if (ly < 0 || ly > height - 1) continue;
				if (!freeRun(c, lx, ly, w, STRUCTURE)) continue;
				if (putText(c, lx, ly, text, "label", w, STRUCTURE) === w) {
					placed = true;
					break;
				}
			}
		}
		if (!placed) {
			// Beside the face: to its right, then to its left, on the face's rows.
			const sideLanes: Array<[number, number]> = [
				[n.x + ROBOT_W + 1, Math.max(0, width - (n.x + ROBOT_W + 1))],
				[Math.max(0, n.x - w - 1), Math.max(0, n.x - 1)],
			];
			for (const [sx, room] of sideLanes) {
				if (placed) break;
				if (room < Math.min(w, LABEL_MIN)) continue;
				for (let ly = n.y; ly < n.y + ROBOT_H && !placed; ly++) {
					if (ly < 0 || ly > height - 1) continue;
					if (!freeRun(c, sx, ly, w, STRUCTURE)) continue;
					if (putText(c, sx, ly, text, "label", w, STRUCTURE) === w) placed = true;
				}
			}
		}
		// Last resort (a face boxed in on every side): leave the label off rather
		// than draw it over a face or another label. `nodes[]` still names it.
	}

	// --- the orbiters' names, when there is room -----------------------------
	// The dots themselves were RESERVED at the very start of the drawing (their
	// cells were claimed before the path pass), so they are already on the
	// canvas and neither a path nor a label can cover them.
	// The dot is the marker; the name is a luxury. Only >= 3 free columns on the
	// row under (then above, then right of) the dot earn one, and a name is only
	// written where every cell it needs is free, so it can never collide with a
	// face, another label or another dot. `nodes[]` names the agent either way.
	const orbitNames = new Map<string, string>();
	for (const o of orbitNodes) {
		const key = `${o.x},${o.y}`;
		const full = o.name;
		if (full && full !== "?") orbitNames.set(key, full);
	}
	/**
	 * A dot's NAME may only be written over a communication path — never over
	 * another orbit dot, a face or another label. (The dots are already on the
	 * canvas here, so "orbit" must NOT be in the allowed set: an orbit name that
	 * clobbered a neighbouring dot would leave that node's (x, y) pointing at a
	 * letter instead of at the dot.)
	 */
	const NAME_CELLS: readonly string[] = ["path"];
	for (const o of orbitGlyphAt) {
		const full = orbitNames.get(`${o.x},${o.y}`);
		if (!full) continue;
		const text = truncatePlain(full, 8);
		const w = plainWidth(text);
		if (w < 3) continue;
		const lanes: Array<[number, number]> = [
			[o.x, o.y + 1],
			[o.x, o.y - 1],
			[o.x + 2, o.y],
			[o.x - w - 1, o.y],
		];
		for (const [lx, ly] of lanes) {
			if (ly < 0 || ly > height - 1) continue;
			if (lx < 0 || lx + w > width) continue;
			if (!freeNameRun(c, lx, ly, w, NAME_CELLS)) continue;
			if (putText(c, lx, ly, text, "label", w, NAME_CELLS) === w) break;
		}
	}

	// --- the moving dots (LAST: nothing may cover them) ---------------------
	// Each dot sits on its own link's path, offset by the link key so two links
	// do not pulse in lockstep, and it walks the path as `tick` grows. Because
	// the path was traced from the SENDER, the direction flips with `lastFrom`.
	const blockedForDot = ["face", "label", "to", "orbit"];
	let dotsPlaced = 0;
	for (const { link, cells } of paths) {
		const len = cells.length;
		if (len === 0) continue;
		const movable = Math.max(2, len - 1);
		const offset = hashStr(String(link.key ?? `${link.aId ?? ""}|${link.bId ?? ""}`)) % movable;
		const step = mod(tick, movable);
		const start = (step + offset) % movable;
		// A dot NEVER destroys a robot face, a label or the TO block — it only
		// lands on a path cell (preferred), then on empty space. If the whole path
		// is covered, the link simply shows no dot.
		let placed = false;
		for (let k = 0; k < len && !placed; k++) {
			const [qx, qy] = cells[(start + k) % len]!;
			if (blockedForDot.includes(kindAt(c, qx, qy))) continue;
			if (put(c, qx, qy, DOT, "dot", ["path"])) placed = true;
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

/** Stable phase offset in [0, 2π) for one agent's orbit (no randomness). */
function hashPhase(key: string): number {
	return ((hashStr(key) % 360) / 360) * 2 * Math.PI;
}
