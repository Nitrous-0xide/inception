/**
 * Agent map view: the round-table communication map for the TUI right pane.
 *
 * This module is PURE layout: it never clocks, never reads the disk, never
 * touches ANSI styling. It turns the agent family (a tree) plus the active
 * links into a list of `MapRow`s made of role-tagged `MapSpan`s. The renderer
 * (src/render.ts) is responsible for colouring, background, selection marker
 * and padding each row to the pane width.
 *
 * The single `◆ AGENT MAP` section replaces the old `◆ AGENT TREE` +
 * `◆ LIVE LINKS` pair: the nodes keep their hierarchy / indent (map of the
 * family) and each ACTIVE link is drawn inline on its SENDER's node row as a
 * connector with an animated dot, the peer's name and a message preview.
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
	const agents: AgentDef[] = rawAgents.filter((a) => a && typeof a === "object") as AgentDef[];
	const rawLinks = Array.isArray(options.links) ? options.links : [];
	const links: MapLinkLike[] = rawLinks.filter((l) => l && typeof l === "object") as MapLinkLike[];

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
