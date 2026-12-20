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
 *  1. `renderRoundMap` — the round-table view, PRIMARY, drawn as a STAR /
 *     HUB-AND-SPOKE tree: TO is the HUB — a 5x3 robot face at the CENTRE of
 *     the canvas — and every other visible agent sits on a RING around it at a
 *     radius that grows with its depth (layer 1 = the inner ring of robot
 *     faces, layer 2 = the next ring, layer 3 = the next …), spread evenly in
 *     angle. A SPOKE (box-drawing ─ │ ╱ ╲, dim structure) runs from the hub to
 *     every layer-1 face and from each agent's supervisor (its nearest visible
 *     ancestor) to it, so the map reads as a tree radiating from TO. Layer >= 2
 *     agents are single-cell DOTS (kind "orbit" — the name is historical: the
 *     dot sits on its ring and does not move; only its glyph blinks). Every
 *     active link is a DOTTED path (·) with one animated ●, kept visually
 *     distinct from the solid spokes. Returns a character canvas (`lines`)
 *     plus node coordinates (`nodes`, each with kind "face" | "orbit" and its
 *     `ring`). Falls back when the pane is too small, or the faces cannot be
 *     placed at the minimum separation, for a legible map.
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
 * DROPPED ON PURPOSE, NOT CLIPPED: a link that comes in here and produces no ● is
 * this filter, not a layout squeeze. There are two call sites (buildMap for the
 * row view, buildRoundMap for the star); both hand us the ids that
 * visibleAgents() hid, so a link disappears whenever either endpoint was hidden
 * — that is by design and it is covered by tests.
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
	// a link touching a HIDDEN (idle/cancelled) agent is dropped here on purpose:
	// a link in with no ● out is this filter, not clipping (see visibleLinks).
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
 * Total number of VISIBLE links represented in the rows (one `●` per visible
 * link). Handy for callers/tests that want to verify no VISIBLE link was lost —
 * a link touching a hidden (idle/cancelled) agent is dropped before drawing, so
 * it counts here only when BOTH of its endpoints survived visibleAgents(); see
 * visibleLinks() for the filter.
 */
export function mapLinkCount(rows: MapRow[]): number {
	let n = 0;
	for (const row of rows ?? []) {
		for (const span of row?.spans ?? []) if (span.role === "dot" && span.text === DOT) n++;
	}
	return n;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Round map — the radial "round table" view (primary renderer)
// ---------------------------------------------------------------------------
//
// GEOMETRY: a STAR / HUB-AND-SPOKE tree. TO is the HUB at the centre of the
// canvas and every other visible agent sits on a RING around it, at a radius
// that grows with its depth:
//
//   - TO (the resolved root) is a 5x3 robot face at the CENTRE of the canvas,
//     with its name label above or below it. It is the hub of every spoke.
//   - every OTHER visible agent sits on the STAR:
//       layer 1 -> the INNER ring   (r1)
//       layer 2 -> the next ring    (r2)
//       layer 3 -> the next ring    (r3)   … r1 < r2 < r3 < …
//     and is spread EVENLY IN ANGLE on its ring. A layer-1 agent is a 5x3 robot
//     FACE, a layer >= 2 agent is a single-cell DOT (kind "orbit", the name is
//     historical — the dot sits on its ring, it no longer circles its parent).
//     Wrapped in one ellipse because terminal cells are ~2:1 tall: the ring
//     radius is (radX, radY) with radY ~ radX/2, so the ring reads circular.
//   - SPOKES: a line from the hub (TO's box) to every layer-1 face, and from
//     each deeper agent's supervisor (its nearest visible ancestor) to it. The
//     hub fans out to its layer-1 agents and each of those fans out to its own
//     children — a star / tree radiating from TO. Spokes are drawn with the
//     box-drawing glyphs (─ │ ╱ ╲, kind "spoke": dim STRUCTURE), chosen CELL BY
//     CELL from the line's local direction (so a diagonal is a run of ╱ ╲ and a
//     straight stretch a run of ─ │), so they are
//     visually distinct from communication traffic, which stays the dotted `·`
//     with the animated `●` (kind "path" / "dot").
//   - a spoke NEVER overwrites a face, a label, an orbit dot or a link path.
//   - MINIMUM SEPARATION is the real gate: two FACES must be at least GAP_COLS
//     columns apart OR GAP_ROWS rows apart, and two dots, or a dot and a face,
//     must not land on the same column/row unless they are GAP_ROWS apart. If
//     the evenly-spread positions collide, the ring radius/angles are nudged a
//     few times; if that does not resolve them the map falls back to the row
//     view (`fallback: true`).
//   - communication paths stay: a dotted `·` body (Bresenham line / elbow) with
//     one animated `●` per link, connecting the boxes / dots of the two agents
//     that are talking.
//   - the orbit DOTS keep the BLINK (BLINK_PERIOD / BLINK_ON_TICKS, phase =
//     hashStr(agentId)); their POSITION is FIXED on the ring (the star must not
//     wobble), so `tick` drives the blink, the link dots and the status
//     spinners — never the dot's cell.
//
// `nodes[]` reports where everything ended up: a `RoundMapNode` per visible
// agent, with `kind: "face" | "orbit"` (additive field). For a face, (x, y) is
// the top-left of the 5x3 robot box and `slot` is its 0-based index on its
// ring; for an orbit dot, (x, y) is the single dot cell itself and `slot` is
// -1 (so `slot` alone no longer identifies TO — use `kind`). `ring` is the
// depth ring (0 = the hub TO, 1 = the inner ring, 2 = the next one, …) and
// `supervisorId` names the agent the spoke to this node comes from.

/** A 3-row robot face: rounded box, two eyes, a mouth. */
const ROBOT_ART: readonly string[] = ["╭───╮", "│o_o│", "╰───╯"];
const ROBOT_W = 5; // columns
const ROBOT_H = 3; // rows
/**
 * Body glyph of a communication path (dotted traffic). Spokes use the
 * box-drawing set below, so "who is talking" never blurs into "who reports to
 * whom".
 */
const PATH = "·";
/**
 * Spoke glyphs: the structure of the star (hub -> layer-1 -> layer-2 …). They
 * are the classic box-drawing strokes, picked PER CELL from the local direction
 * of the line (see spokeArmDirection / spokeGlyphs) so a spoke is a straight
 * stroke at ANY angle: ─ and │ on the axis-aligned stretches, ╱ and ╲ on the
 * diagonals. No junction glyph is ever used — the vocabulary is these four.
 */
const SPOKE_H = "─";
const SPOKE_V = "│";
const SPOKE_DOWN = "╲"; // y grows downward
const SPOKE_UP = "╱";
/**
 * Orbit dot glyphs, picked from where the dot sits on its ring so the dot reads
 * as part of a ring even in a still frame.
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
/** Rows a face's label may occupy under it (reserved when fitting the rings). */
const LABEL_H = 1;
/**
 * Name label of an orbit dot: the preferred longest form. The label ladder
 * tries this first and steps down (12 -> 10 -> 8 -> 6 -> 5 -> 4 -> 3) when the
 * ring is tight, so roomy canvases show the full agent name while cramped ones
 * still keep at least three characters of it.
 */
const DOT_LABEL_MAX = 12;
/**
 * MINIMUM SEPARATION between two face boxes: 5x3 faces must be at least
 * GAP_COLS columns apart (2 clear columns between the boxes) OR at least
 * GAP_ROWS rows apart (2 clear rows).
 */
const GAP_COLS = ROBOT_W + 2;
const GAP_ROWS = ROBOT_H + 2;
/** Smallest clear gap between a dot and anything else on its ring. */
const DOT_GAP = 2;

/**
 * Blink pattern for the orbit dots: BLINK_PERIOD ticks, ON_TICKS of them bright
 * and the rest dim. 3 on / 3 off at ~100 ms is 3.3 Hz — visibly flashing
 * without strobing. Every dot has its own phase (hash of its agentId) so they
 * do not blink in lockstep. PHASE-LOCKED with render.ts (ORBIT_BLINK_PERIOD /
 * ORBIT_BLINK_ON, same FNV-1a): do not change one without the other.
 */
const BLINK_PERIOD = 6;
const BLINK_ON_TICKS = 3;
/** The dim half of the blink. It is still one of the three orbit glyphs, so it
 *  counts as the dot: the dot never disappears, it only dims. */
const ORBIT_DIM_GLYPH = "∘";
/**
 * Cell kinds a FACE label may be drawn over: a dotted path (and a link's ●) or
 * a spoke, never a face, never another label, never an orbit dot.
 */
const STRUCTURE: readonly string[] = ["path", "dot", "spoke"];

export interface RoundMapNode {
	agentId: string;
	layer: number;
	status: AgentStatus;
	/** 0-based index on its RING; -1 for TO (the hub) and for the layer >= 2 dots. */
	slot: number;
	/**
	 * "face" — a 5x3 robot face whose top-left is (x, y). TO is a face too.
	 * "orbit" — a single-cell dot at (x, y) sitting on its depth ring.
	 */
	kind?: "face" | "orbit";
	/**
	 * Depth ring: 0 for the hub (TO), 1 for the inner ring, 2 for the next one …
	 * A ring index is also the agent's depth from the hub.
	 */
	ring?: number;
	/**
	 * The agentId of this node's SUPERVISOR — the agent its spoke runs to: the
	 * nearest visible FACE ancestor, or the hub (TO) when there is none. Empty
	 * / absent on the hub itself.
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
 * How many agents may share the star on this canvas. The count is over the
 * faces (TO included), and the ring area is smaller than it used to be because
 * the hub now takes the middle of the canvas.
 *
 *   roundSlotCap(w, h) = clamp(floor((w · (h - 4)) / 220), 8, 20)
 *
 * 220 is the area one 5x3 face needs to breathe, derived from the minimum
 * separation. The SEPARATION check in placeOnRings() stays the real gate — this
 * is only a sanity ceiling.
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

// --- star placement -------------------------------------------------------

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
 * The local ARM DIRECTION of one spoke cell as (dx, dy): which way its stroke
 * has to point (canvas y grows downward; 0 = no arm on that axis).
 *
 * The glyph of a spoke cell comes from the LOCAL direction of the line, not
 * from the direction of the whole spoke, so a diagonal is a smooth run of ╱
 * and ╲ in the right cells and a straight stretch is a run of ─ or │. A cell
 * has at most two neighbours on the line, so at most two steps arrive at it:
 *   - the cell keeps the arm glyph when both steps agree (a straight stretch);
 *   - on a bend of the Bresenham staircase the two steps disagree and only one
 *     of them can be drawn, so the DOMINANT step wins:
 *       · a diagonal step beats a straight one: on the ~2:1 cell grid a
 *         1-column 1-row step is already ~45°, so ╱ ╲ is the arm that actually
 *         points at the neighbour while ─ or │ would point off the line;
 *       · a horizontal step beats a vertical one, because ─ is drawn ~2:1 wide
 *         and so reads as a shallower slope than a column of │ — the flatter
 *         arm is the closer match for the local slope.
 * No box-drawing junction glyph is ever emitted: the spoke vocabulary stays
 * exactly {─ │ ╱ ╲}, so a spoke can never be mistaken for a face edge and the
 * renderer/tests keep one structure set. A zero step (a 1-cell line, which has
 * no neighbours at all) never reaches here from drawSpoke, but is mapped to │
 * so the function is total.
 */
function spokeArmDirection(dx: number, dy: number): [number, number] {
	if (dx !== 0 && dy !== 0) return [dx > 0 ? 1 : -1, dy > 0 ? 1 : -1];
	if (dx !== 0) return [dx > 0 ? 1 : -1, 0];
	return [0, dy === 0 ? 0 : dy > 0 ? 1 : -1];
}

/** The glyph for one arm direction: ─ horizontal, │ vertical, ╲ / ╱ diagonal. */
function spokeArmGlyph(dx: number, dy: number): string {
	if (dy === 0) return dx === 0 ? SPOKE_V : SPOKE_H;
	if (dx === 0) return SPOKE_V;
	return dx > 0 === dy > 0 ? SPOKE_DOWN : SPOKE_UP;
}

/**
 * The glyph of every cell of a spoke, in the same order as `cells` (which must
 * come from `lineCells`, endpoints included). One entry per cell.
 *
 * A cell's arm direction is the signed step into it plus the step out of it:
 * the ENDPOINT therefore takes the direction of its only step (an arm that
 * points along the line, never one that implies a continuation into the face
 * box it stops at), a straight stretch adds up to the straight direction, and a
 * bend is reduced to its dominant step by spokeArmDirection().
 */
function spokeGlyphs(cells: Array<[number, number]>): string[] {
	const out: string[] = [];
	const n = cells.length;
	for (let i = 0; i < n; i++) {
		const cur = cells[i]!;
		const prev = i > 0 ? cells[i - 1]! : null;
		const next = i + 1 < n ? cells[i + 1]! : null;
		const dx = (next ? next[0] - cur[0] : 0) + (prev ? cur[0] - prev[0] : 0);
		const dy = (next ? next[1] - cur[1] : 0) + (prev ? cur[1] - prev[1] : 0);
		const [ax, ay] = spokeArmDirection(dx, dy);
		out.push(spokeArmGlyph(ax, ay));
	}
	return out;
}

/**
 * A spoke drawn as cells + per-cell glyphs, endpoints included: the `lineCells`
 * geometry (unchanged Bresenham, 8-connected, no gaps) with the direction-aware
 * glyphs of `spokeGlyphs`. Pure: no state, no clock, no disk. Exported so the
 * angles of a spoke can be swept directly (structure check without rendering).
 */
export function lineGlyphs(
	x0: number,
	y0: number,
	x1: number,
	y1: number,
): Array<{ x: number; y: number; glyph: string }> {
	const cells = lineCells(x0, y0, x1, y1);
	const glyphs = spokeGlyphs(cells);
	const out: Array<{ x: number; y: number; glyph: string }> = [];
	for (let i = 0; i < cells.length; i++) out.push({ x: cells[i]![0], y: cells[i]![1], glyph: glyphs[i]! });
	return out;
}

/**
 * Ring geometry for the star: one ellipse radius per depth ring.
 *
 * The hub (TO) is a 5x3 box at the centre, so ring 1 must clear half a box in
 * each direction plus a gutter before it starts, and each further ring steps
 * out. Every ring is squashed to the 2:1 shape of terminal cells (y radius ~
 * half the x radius) so a ring reads circular.
 *
 * Returns [(radX, radY)] — index 0 is ring 1 — or null when even ring 1 does
 * not fit on the canvas.
 */
function starRings(maxRing: number, width: number, height: number): Array<[number, number]> | null {
	if (maxRing < 1) return [];
	const halfW = (width - 1) / 2;
	const halfH = (height - 1) / 2;
	// Clearance from the centre: the hub's half-size plus a gutter.
	const baseX = Math.ceil(ROBOT_W / 2) + 3;
	const baseY = Math.ceil(ROBOT_H / 2) + 1;
	// Room left for the outer ring after the box that sits on it.
	const deepestX = halfW - ROBOT_W / 2 - 1;
	const deepestY = halfH - ROBOT_H / 2 - 1;
	if (deepestX < baseX || deepestY < baseY) return null;

	const rings: Array<[number, number]> = [];
	for (let r = 1; r <= maxRing; r++) {
		const t = maxRing === 1 ? 1 : r / maxRing;
		let rx = baseX + (deepestX - baseX) * t;
		let ry = baseY + (deepestY - baseY) * t;
		if (rings.length > 0) {
			const prev = rings[rings.length - 1]!;
			rx = Math.max(rx, prev[0] + 2); // strictly wider than the ring inside it
			ry = Math.max(ry, prev[1] + 1);
		}
		if (rx > deepestX + 0.001 || ry > deepestY + 0.001) return null;
		rings.push([rx, ry]);
	}
	return rings;
}

/** One node waiting to be placed: a face (needs a box) or a dot (one cell). */
interface StarItem {
	ring: number; // 1-based
	face: boolean;
	// working state
	th: number;
	x: number;
	y: number;
}

/**
 * Place every node on its depth ring, EVENLY BY ANGLE, and push colliding
 * neighbours apart along their ring until the minimum separation holds.
 *
 * The hub (TO) is fixed at the centre and acts as an obstacle. Returns false
 * when the canvas cannot hold the arrangement (the caller then falls back to
 * the row view): a face box would leave the canvas, or a pair is still too
 * close after the push-apart passes.
 */
function placeOnRings(
	items: StarItem[],
	ringRadii: Array<[number, number]>,
	hub: FaceSpot,
	cx: number,
	cy: number,
	width: number,
	height: number,
): boolean {
	const ringCount = ringRadii.length;
	// --- initial even spread by angle: WEST first, clockwise ---------------
	const perRing = new Array<number>(ringCount).fill(0);
	for (const it of items) perRing[it.ring - 1] = (perRing[it.ring - 1] ?? 0) + 1;
	const seenOnRing = new Array<number>(ringCount).fill(0);
	for (const it of items) {
		const r = it.ring - 1;
		const total = Math.max(1, perRing[r] ?? 1);
		const idx = seenOnRing[r] ?? 0;
		seenOnRing[r] = idx + 1;
		it.th = Math.PI + (2 * Math.PI * idx) / total;
	}

	const xLo = 1;
	const xHi = Math.max(1, width - ROBOT_W - 1);
	const yLo = 1;
	const yHi = Math.max(1, height - ROBOT_H - 1);

	const project = (it: StarItem): void => {
		const [rx, ry] = ringRadii[it.ring - 1] ?? [0, 0];
		const px = cx + rx * Math.cos(it.th);
		const py = cy + ry * Math.sin(it.th);
		if (it.face) {
			// (x, y) of a face is its BOX TOP-LEFT
			it.x = clampInt(Math.round(px) - Math.floor(ROBOT_W / 2), xLo, xHi);
			it.y = clampInt(Math.round(py) - Math.floor(ROBOT_H / 2), yLo, yHi);
		} else {
			it.x = clampInt(Math.round(px), 0, Math.max(0, width - 1));
			it.y = clampInt(Math.round(py), 0, Math.max(0, height - 1));
		}
	};
	for (const it of items) project(it);

	/** How badly two placed nodes collide (0 = fine). */
	const clash = (a: StarItem, b: StarItem): number => {
		if (a.face && b.face) {
			if (facesApart(a, b)) return 0;
			const dx = GAP_COLS - Math.abs(a.x - b.x);
			const dy = GAP_ROWS - Math.abs(a.y - b.y);
			return Math.max(1, Math.max(dx, 0) + Math.max(dy, 0));
		}
		if (a.face !== b.face) {
			const f = a.face ? a : b;
			const d = a.face ? b : a;
			// the dot must not sit inside (or right beside) the face box
			const insideX = d.x >= f.x - 1 && d.x <= f.x + ROBOT_W;
			const insideY = d.y >= f.y - 1 && d.y <= f.y + ROBOT_H;
			if (!insideX || !insideY) return 0;
			return 2;
		}
		// dot vs dot: need DOT_GAP columns or 2 rows of air
		const dx = Math.abs(a.x - b.x);
		const dy = Math.abs(a.y - b.y);
		if (dx >= DOT_GAP || dy >= 2) return 0;
		return 1;
	};
	/** A face must not sit on the hub box either. */
	const clashesWithHub = (it: StarItem): boolean => {
		if (!it.face) {
			const insideX = it.x >= hub.x - 1 && it.x <= hub.x + ROBOT_W;
			const insideY = it.y >= hub.y - 1 && it.y <= hub.y + ROBOT_H;
			return insideX && insideY;
		}
		return !facesApart(it, hub);
	};

	// --- push colliding pairs apart along their own ring --------------------
	for (let pass = 0; pass <= 40; pass++) {
		let worst = 0;
		let wi = -1;
		let wj = -1;
		let hubBad = -1;
		for (let i = 0; i < items.length; i++) {
			const a = items[i]!;
			if (clashesWithHub(a)) {
				const score = 99;
				if (score > worst) {
					worst = score;
					hubBad = i;
					wi = -1;
					wj = -1;
				}
			}
			for (let j = i + 1; j < items.length; j++) {
				const s = clash(a, items[j]!);
				if (s > worst) {
					worst = s;
					wi = i;
					wj = j;
					hubBad = -1;
				}
			}
		}
		if (wi < 0 && hubBad < 0) return true; // everything is clear
		if (hubBad >= 0) {
			// push it out along its own ring a little (away from the hub centre)
			items[hubBad]!.th += 0.25;
			project(items[hubBad]!);
			continue;
		}
		const a = items[wi]!;
		const b = items[wj]!;
		const step = 0.08;
		a.th -= step;
		b.th += step;
		project(a);
		project(b);
	}
	// out of passes: accept only if nothing actually collides
	for (let i = 0; i < items.length; i++) {
		if (clashesWithHub(items[i]!)) return false;
		for (let j = i + 1; j < items.length; j++) {
			if (clash(items[i]!, items[j]!) > 0) return false;
		}
	}
	return true;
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

/**
 * R3 — the bright-phase glyph of an orbit dot. Diagonal dots keep their
 * quadrant glyph and cardinal dots gently pulse between `o` and `•` during the
 * bright half of the blink (phase-offset per agent, period 4, inside the
 * allowed `{ o, ∘, • }` orbit alphabet). The dim phase is still `ORBIT_DIM_GLYPH`
 * so the shared blink arithmetic and per-agent phase stay exactly the same.
 */
function orbitBrightGlyph(agentId: string, th: number, tick: number): string {
	const g = orbitGlyph(th);
	if (g !== "o") return g;
	const phase = hashStr(String(agentId ?? "")) % BLINK_PERIOD;
	return mod(tick + phase, 4) === 0 ? "•" : "o";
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
		// Nothing to draw a star for: let the caller show its placeholder.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	const rawLinks = Array.isArray(options.links) ? options.links : [];
	const parsedLinks = rawLinks.filter((l) => l && typeof l === "object") as MapLinkLike[];

	// --- who is TO (the hub) and who is on the star ------------------------
	// TO is resolved BEFORE filtering so that a cancelled/idle TO is still drawn
	// (and never blanks the map). A hidden agent keeps no ring slot, so the
	// remaining nodes re-space evenly around their ring. The selected agent stays
	// visible while it is only idle (never while cancelled).
	const toAgent: AgentDef | null = resolveToAgent(parsedAgents, rootAgentId);
	const toId = toAgent ? String(toAgent.id ?? "") : "";
	const agents = visibleAgents(parsedAgents, toId, selectedAgentId);
	// a link touching a HIDDEN (idle/cancelled) agent is dropped here on purpose:
	// a link in with no ● out is this filter, not clipping (see visibleLinks).
	const links = visibleLinks(parsedLinks, hiddenIds(parsedAgents, agents));

	const order = (x: AgentDef, y: AgentDef): number =>
		safeNumber(x.createdAt, 0) - safeNumber(y.createdAt, 0) ||
		String(x.id ?? "").localeCompare(String(y.id ?? ""));

	// Faces = visible LAYER-1 agents (they report straight to the hub TO).
	// Everything at layer >= 2 is a single-cell DOT on a deeper ring.
	const faceAgents = agents.filter((a) => a !== toAgent && layerOf(a.layer) <= 1).sort(order);
	const dotAgents = agents.filter((a) => a !== toAgent && layerOf(a.layer) >= 2).sort(order);
	if (faceAgents.length === 0) {
		// Only TO is left (or only deep agents, with no ring-1 agent to hang
		// from): the star has nothing to radiate to. Fall back to the row view.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}
	if (faceAgents.length + 1 > roundSlotCap(width, height)) {
		// Too many faces (TO included) to stay legible on this canvas.
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	// --- the hub: TO's 5x3 face at the CENTRE of the canvas ----------------
	const cx = (width - 1) / 2;
	const cy = (height - 1) / 2;
	const hub: FaceSpot = {
		x: clampInt(Math.round(cx) - Math.floor(ROBOT_W / 2), 1, Math.max(1, width - ROBOT_W - 1)),
		y: clampInt(Math.round(cy) - Math.floor(ROBOT_H / 2), 1, Math.max(1, height - ROBOT_H - 1)),
	};

	// --- ring radii: one per depth -----------------------------------------
	const ringOf = (a: AgentDef): number => Math.min(6, Math.max(2, layerOf(a.layer)));
	const maxRing = dotAgents.reduce((acc, a) => Math.max(acc, ringOf(a)), 1);
	const ringRadii = starRings(Math.max(1, maxRing), width, height);
	if (!ringRadii) return { lines: blankLines(width, height), nodes: [], fallback: true };

	// --- place every node on its ring --------------------------------------
	const items: StarItem[] = [];
	for (const _a of faceAgents) items.push({ ring: 1, face: true, th: 0, x: 0, y: 0 });
	for (const a of dotAgents) items.push({ ring: Math.min(ringRadii.length, ringOf(a)), face: false, th: 0, x: 0, y: 0 });
	if (!placeOnRings(items, ringRadii, hub, cx, cy, width, height)) {
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}
	// faces first, then the dots — in the same order the items were built
	const faceItems = items.slice(0, faceAgents.length);
	const dotItems = items.slice(faceAgents.length);

	const c = blankCanvas(width, height);

	// --- nodes: the hub, the ring-1 faces, then the deeper dots ------------
	const nodes: RoundMapNode[] = [];
	if (toAgent) {
		nodes.push({
			agentId: String(toAgent.id),
			layer: layerOf(toAgent.layer),
			status: statusOf(toAgent.status),
			slot: -1,
			kind: "face",
			ring: 0,
			x: hub.x,
			y: hub.y,
			name: safeName(toAgent.name),
			selected: String(toAgent.id) === selectedAgentId,
		});
	}
	const faceNodes: RoundMapNode[] = [];
	for (let i = 0; i < faceAgents.length; i++) {
		const a = faceAgents[i]!;
		const it = faceItems[i]!;
		faceNodes.push({
			agentId: String(a.id),
			layer: layerOf(a.layer),
			status: statusOf(a.status),
			slot: i,
			kind: "face",
			ring: 1,
			x: it.x,
			y: it.y,
			name: safeName(a.name),
			selected: String(a.id) === selectedAgentId,
		});
	}
	// Belt and braces: the separation must hold on the FINAL box coordinates.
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

	// --- the ring-2+ dots ---------------------------------------------------
	// Each dot takes the cell its ring gave it; its glyph comes from the ANGLE
	// it sits at (so a ring reads as a ring even in a still frame) with the
	// blink on top. The cell is claimed with the "orbit" kind immediately, so no
	// later pass — spoke, path, label, link dot — may cover it.
	const dotNodes: RoundMapNode[] = [];
	const dotGlyphAt: Array<{ x: number; y: number; glyph: string; name: string }> = [];
	for (let i = 0; i < dotAgents.length; i++) {
		const a = dotAgents[i]!;
		const it = dotItems[i]!;
		const th = Math.atan2(it.y - cy, (it.x - cx) * 2); // undo the 2:1 cell aspect
		const glyph = orbitBlinkOn(String(a.id), tick)
			? orbitBrightGlyph(String(a.id), th, tick)
			: ORBIT_DIM_GLYPH;
		if (!put(c, it.x, it.y, glyph, "orbit", [])) continue;
		dotGlyphAt.push({ x: it.x, y: it.y, glyph, name: safeName(a.name) });
		dotNodes.push({
			agentId: String(a.id),
			layer: layerOf(a.layer),
			status: statusOf(a.status),
			slot: -1,
			kind: "orbit",
			ring: it.ring,
			x: it.x,
			y: it.y,
			name: safeName(a.name),
			selected: String(a.id) === selectedAgentId,
		});
	}
	nodes.push(...dotNodes);

	// --- supervisors: nearest visible FACE ancestor, else TO (the hub) ------
	const parentOf = new Map<string, string>();
	for (const a of parsedAgents) {
		const id = String(a.id ?? "");
		if (!id) continue;
		const p = a.parentId === null || a.parentId === undefined ? "" : String(a.parentId);
		if (p) parentOf.set(id, p);
	}
	const faceById = new Map<string, RoundMapNode>();
	for (const n of allFaces) faceById.set(n.agentId, n);
	const toNode = toAgent ? faceById.get(String(toAgent.id)) ?? null : null;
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
	const hubId = toAgent ? String(toAgent.id) : "";
	for (const n of [...faceNodes, ...dotNodes]) {
		n.supervisorId = hubId && n.agentId !== hubId ? hubId : "";
	}
	for (const n of [...faceNodes, ...dotNodes]) {
		const sup = supervisorOf(n.agentId);
		if (sup && sup.agentId !== n.agentId) n.supervisorId = sup.agentId;
	}
	const byId = new Map<string, RoundMapNode>();
	for (const n of nodes) byId.set(n.agentId, n);

	/** Where a spoke / path attaches: the box centre for a face, the cell for a dot. */
	const centreOf = (n: RoundMapNode): [number, number] =>
		n.kind === "orbit"
			? [n.x, n.y]
			: [n.x + Math.floor(ROBOT_W / 2), n.y + Math.floor(ROBOT_H / 2)];
	/** Cells a line may not run through: every robot face box. */
	const inFace = (x: number, y: number): boolean => {
		for (const n of allFaces) {
			if (x >= n.x && x < n.x + ROBOT_W && y >= n.y && y < n.y + ROBOT_H) return true;
		}
		return false;
	};

	// --- SPOKES: hub -> every ring-1 face, supervisor -> every deeper dot ---
	// The faces are stamped FIRST so the spoke pass can see them (and skip
	// them); then the spokes are drawn, then the faces are re-stamped on top so a
	// spoke that grazed a box can never win.
	drawFace(c, hub.x, hub.y, "to");
	for (const n of faceNodes) drawFace(c, n.x, n.y, "face");
	const drawSpoke = (from: RoundMapNode, to: RoundMapNode): void => {
		const [fx, fy] = centreOf(from);
		const [tx, ty] = centreOf(to);
		// One glyph PER CELL, from the line's local direction, so the spoke reads as
		// a straight stroke at any angle (a diagonal is a run of ╱ and ╲, a
		// straight stretch a run of ─ or │). The CELLS are the same Bresenham
		// line as before — only the glyph written in each cell changed.
		const path = lineGlyphs(fx, fy, tx, ty);
		if (path.length < 2) return;
		for (const { x: qx, y: qy, glyph } of path) {
			if (inFace(qx, qy)) continue; // never over a robot face
			if (kindAt(c, qx, qy) !== "") continue; // never over a dot or a spoke
			put(c, qx, qy, glyph, "spoke", []);
		}
	};
	const hubNode = toAgent ? byId.get(hubId) ?? null : null;
	if (hubNode) {
		for (const n of faceNodes) drawSpoke(hubNode, n);
	}
	for (const n of dotNodes) {
		const supId = n.supervisorId ?? "";
		const sup = supId ? byId.get(supId) ?? null : hubNode;
		if (sup && sup.agentId !== n.agentId) drawSpoke(sup, n);
	}
	// re-stamp the faces over any spoke that grazed their box
	drawFace(c, hub.x, hub.y, "to");
	for (const n of faceNodes) drawFace(c, n.x, n.y, "face");

	// --- TO's name: below the hub box (or above it when the bottom is tight) --
	// The label is `▸<glyph><Name>`: the selection marker, the status glyph (so a
	// cancelled hub shows ⊘) and the name, with the glyph dropped before the name
	// is ever cut.
	if (toAgent) {
		const n = byId.get(hubId)!;
		const mark = n.selected ? "▸" : "";
		const glyph = statusGlyph(n.status, tick);
		const budget = Math.max(LABEL_MIN, Math.min(14, width - 4));
		let label: string;
		if (plainWidth(mark + glyph + n.name) <= budget) label = mark + glyph + n.name;
		else if (plainWidth(mark + n.name) <= budget) label = mark + n.name;
		else label = mark + truncatePlain(n.name, Math.max(LABEL_MIN - plainWidth(mark), budget - plainWidth(mark)));
		const text = truncatePlain(label, Math.max(LABEL_MIN, plainWidth(label)));
		const w = plainWidth(text);
		const lx = clampInt(n.x + Math.floor(ROBOT_W / 2) - Math.floor(w / 2), 1, Math.max(1, width - 1 - w));
		const lanes = [n.y + ROBOT_H, n.y - 1];
		let placedLabel = false;
		for (const ly of lanes) {
			if (ly < 0 || ly >= height) continue;
			if (!freeRun(c, lx, ly, w, STRUCTURE)) continue;
			if (putText(c, lx, ly, text, "label", w, STRUCTURE) === w) {
				placedLabel = true;
				break;
			}
		}
		if (!placedLabel) putText(c, lx, n.y + ROBOT_H, text, "label", w, [...STRUCTURE, "spoke"]);
	}

	// --- ring-1 face labels: never on a face, never on another label --------
	// R3: the name budget scales up on wider panes (up to 14 columns), and when
	// the full label cannot be placed anywhere the label steps down a ladder of
	// shorter forms (12/10/8/6/5/4) instead of being dropped — so agent names
	// read as fully as the canvas allows and at least a >=3-char stem survives.
	const maxLabel = Math.max(LABEL_MIN + 2, Math.min(14, Math.floor(width * 0.3)));
	for (const n of faceNodes) {
		const mark = n.selected ? "▸" : "";
		const glyph = statusGlyph(n.status, tick);
		const markW = plainWidth(mark);
		// A selected label carries `▸`; keep room for >=3 name chars + `…`.
		const minCap = markW > 0 ? LABEL_MIN + 2 : LABEL_MIN;
		const faceCaps = [maxLabel, 12, 10, 8, 6, 5, 4].filter(
			(c, idx, arr) => c >= minCap && c <= maxLabel && arr.indexOf(c) === idx,
		);
		let placedLabel = false;
		for (const cap of faceCaps) {
			if (placedLabel) break;
			let text: string;
			if (plainWidth(mark + glyph + n.name) <= cap) {
				text = mark + glyph + n.name;
			} else if (plainWidth(mark + n.name) <= cap) {
				text = mark + n.name; // drop the glyph, keep the whole name
			} else {
				text = mark + truncatePlain(n.name, Math.max(LABEL_MIN - markW, cap - markW));
			}
			text = truncatePlain(text, Math.max(LABEL_MIN, plainWidth(text)));
			const w = plainWidth(text);
			const want = n.x + Math.floor(ROBOT_W / 2) - Math.floor(w / 2);
			const lx = clampInt(want, 1, Math.max(1, width - 2 - w));
			const candidates: number[] = [n.y + ROBOT_H, n.y - 1, n.y + ROBOT_H + 1, n.y - 2, n.y + ROBOT_H + 2];
			for (const ly of candidates) {
				if (ly < 0 || ly > height - 1) continue;
				if (!freeNameRun(c, lx, ly, w, STRUCTURE)) continue;
				if (putText(c, lx, ly, text, "label", w, STRUCTURE) === w) {
					placedLabel = true;
					break;
				}
			}
			if (!placedLabel) {
				for (const ly of candidates) {
					if (ly < 0 || ly > height - 1) continue;
					if (!freeRun(c, lx, ly, w, STRUCTURE)) continue;
					if (putText(c, lx, ly, text, "label", w, STRUCTURE) === w) {
						placedLabel = true;
						break;
					}
				}
			}
			if (!placedLabel) {
				const sideLanes: Array<[number, number]> = [
					[n.x + ROBOT_W + 1, Math.max(0, width - (n.x + ROBOT_W + 1))],
					[Math.max(0, n.x - w - 1), Math.max(0, n.x - 1)],
				];
				for (const [sx, room] of sideLanes) {
					if (placedLabel) break;
					if (room < Math.min(w, LABEL_MIN)) continue;
					for (let ly = n.y; ly < n.y + ROBOT_H && !placedLabel; ly++) {
						if (ly < 0 || ly > height - 1) continue;
						if (!freeRun(c, sx, ly, w, STRUCTURE)) continue;
						if (putText(c, sx, ly, text, "label", w, STRUCTURE) === w) placedLabel = true;
					}
				}
			}
		}
	}

	// --- the dot names, when there is room ----------------------------------
	// A dot's name may be written over a path or a spoke — never over a face, a
	// label or another dot. The lanes are tried in order of preference (right,
	// left, below, above — then the diagonals and the rows two away, because a
	// dot on the inner edge of its ring can be boxed in by its supervisor's face
	// on three sides), and the name is shortened step by step if nothing fits.
	const NAME_CELLS: readonly string[] = ["path", "spoke"];
	for (const o of dotGlyphAt) {
		const full = o.name;
		if (!full || full === "?") continue;
		let placed = false;
		// try the full name (capped), then shorter forms down to the 3-column floor
		for (const cap of [DOT_LABEL_MAX, 10, 8, 6, 5, 4, 3]) {
			if (placed) break;
			const text = truncatePlain(full, cap);
			const w = plainWidth(text);
			if (w < 3) continue;
			const lanes: Array<[number, number]> = [
				[o.x + 2, o.y],
				[o.x - w - 1, o.y],
				[o.x, o.y + 1],
				[o.x, o.y - 1],
				[o.x + 2, o.y + 1],
				[o.x + 2, o.y - 1],
				[o.x - w - 1, o.y + 1],
				[o.x - w - 1, o.y - 1],
				[o.x, o.y + 2],
				[o.x, o.y - 2],
				[o.x + 1, o.y],
				[o.x - w, o.y],
			];
			for (const [lx, ly] of lanes) {
				if (ly < 0 || ly > height - 1) continue;
				if (lx < 0 || lx + w > width) continue;
				if (!freeNameRun(c, lx, ly, w, NAME_CELLS)) continue;
				if (putText(c, lx, ly, text, "label", w, NAME_CELLS) === w) {
					placed = true;
					break;
				}
			}
		}
	}

	// --- communication paths (dotted, one animated ● per link) -------------
	const freeCount = (cells: Array<[number, number]>): number =>
		cells.reduce((acc, [x, y]) => acc + (inFace(x, y) ? 0 : 1), 0);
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
			].filter((gy) => gy >= 0 && gy <= height - 1);
			for (const gy of gaps) {
				const cells: Array<[number, number]> = [
					...lineCells(fx, fy, fx, gy),
					...lineCells(fx, gy, tx, gy),
					...lineCells(tx, gy, tx, ty),
				];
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
		const from = link.lastFrom === "b" ? nb : na;
		const to = link.lastFrom === "b" ? na : nb;
		const [fx, fy] = centreOf(from);
		const [tx, ty] = centreOf(to);
		const cells = routeBetween(fx, fy, tx, ty);
		paths.push({ link, cells });
		for (const [qx, qy] of cells) {
			if (inFace(qx, qy)) continue; // never draw over a robot icon
			if (kindAt(c, qx, qy) === "orbit") continue; // never a path over a dot
			put(c, qx, qy, PATH, "path", ["path", "dot", "spoke"]);
		}
	}

	// --- the moving dots (LAST: nothing may cover them) ---------------------
	const blockedForDot = ["face", "label", "to", "orbit"];
	let dotsPlaced = 0;
	for (const { link, cells } of paths) {
		const len = cells.length;
		if (len === 0) continue;
		const movable = Math.max(2, len - 1);
		const offset = hashStr(String(link.key ?? `${link.aId ?? ""}|${link.bId ?? ""}`)) % movable;
		const step = mod(tick, movable);
		const start = (step + offset) % movable;
		let placedDot = false;
		for (let k = 0; k < len && !placedDot; k++) {
			const [qx, qy] = cells[(start + k) % len]!;
			if (blockedForDot.includes(kindAt(c, qx, qy))) continue;
			if (put(c, qx, qy, DOT, "dot", ["path", "spoke"])) placedDot = true;
		}
		if (placedDot) dotsPlaced++;
	}

	// Every link must show its moving dot. When the pane is so tight that a path
	// is swallowed by the robot faces around it, the canvas cannot express the
	// traffic — hand back to the row view instead of drawing a link with no dot.
	if (dotsPlaced < paths.length) {
		return { lines: blankLines(width, height), nodes: [], fallback: true };
	}

	return { lines: canvasLines(c), nodes, fallback: false };
}
