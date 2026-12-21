import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { SLASH_COMMANDS } from "../src/commands";
import {
	DICTATION_ENV,
	resetDictation,
	resolveDictation,
	setDictationRunner,
} from "../src/dictation";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	KeyParser,
	LINK_TTL_MS,
	MAX_ATTACHMENTS,
	applyEvent,
	applyModelInfo,
	checkImagePath,
	clearComposer,
	createClientState,
	cycleAgent,
	dispatchSlashCommand,
	findAgentByName,
	imageBaseName,
	insertPastedText,
	inputCaretIndex,
	parseKeys,
	pendingAttachments,
	pruneLinks,
	refreshModelInfo,
	sanitizePaste,
	selectModelFromPicker,
	READING_CLIPBOARD_BANNER,
	clipboardTempPath,
	clipboardTextCommands,
	ctrlVPaste,
	pasteClipboard,
	queueImageAttachment,
	scrollTranscript,
	setInputCaret,
	submitInput,
	syncCommandPalette,
	toggleCollapsed,
	toggleMapFullscreen,
	tryAttachPastedImage,
	type ClipboardImageResult,
	type CommandClient,
	type DispatchContext,
} from "../src/tui";
import type {
	AgentSnapshot,
	ClientState,
	LogEntry,
	SessionSnapshot,
	WireMessage,
} from "../src/types";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeAgent(
	id: string,
	name: string,
	layer: number,
	parentId: string | null,
	extra: Partial<AgentSnapshot> = {},
): AgentSnapshot {
	return {
		id,
		sessionId: "s1",
		name,
		layer,
		parentId,
		cwd: "/tmp",
		task: `task for ${name}`,
		context: null,
		status: "idle",
		createdAt: layer,
		updatedAt: layer,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		inboxCount: 0,
		...extra,
	};
}

function makeSnapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
	return {
		session: {
			id: "s1",
			title: "Main Session",
			cwd: "/tmp",
			createdAt: 1,
			updatedAt: 2,
			rootAgentId: "a-to",
		},
		agents: [
			makeAgent("a-to", "TO", 0, null),
			makeAgent("a-alice", "Alice", 1, "a-to"),
			makeAgent("a-bob", "Bob", 2, "a-alice"),
		],
		logs: {
			"a-to": [{ id: "L1", ts: 10, type: "user", text: "hello" }],
			"a-alice": [],
		},
		wire: [],
		maxAgents: 20,
		slots: { running: 1, max: 20, queued: 0, totalAgents: 3, sessions: 1 },
		...overrides,
	};
}

function msgEvent(msg: Partial<WireMessage> & { fromId: string; toId: string }, sessionId = "s1") {
	const full: WireMessage = {
		id: "w1",
		ts: 1000,
		fromName: msg.fromId,
		fromLayer: 1,
		toName: msg.toId,
		toLayer: 0,
		kind: "message",
		preview: "hello",
		sessionIds: ["s1"],
		...msg,
	};
	return { event: "message", sessionId, data: { message: full } };
}

class FakeClient implements CommandClient {
	calls: Array<{ method: string; params: any }> = [];
	connected = true;
	private handlers = new Map<string, (params: any) => any>();

	on(method: string, fn: (params: any) => any): void {
		this.handlers.set(method, fn);
	}

	async call<T = any>(method: string, params?: any): Promise<T> {
		this.calls.push({ method, params });
		const fn = this.handlers.get(method);
		if (fn) return (await fn(params)) as T;
		return {} as T;
	}

	onEvent(): () => void {
		return () => {};
	}
}

function makeCtx(overrides: Partial<DispatchContext> = {}) {
	const state = createClientState(makeSnapshot());
	const client = new FakeClient();
	let exits = 0;
	const ctx: DispatchContext = {
		state,
		client,
		sessionId: "s1",
		requestExit: () => {
			exits += 1;
		},
		now: () => 5000,
		...overrides,
	};
	return { state, client, ctx, exitCount: () => exits };
}

// ---------------------------------------------------------------------------
// createClientState
// ---------------------------------------------------------------------------

describe("createClientState", () => {
	test("initializes defaults, maps agents/logs and selects TO", () => {
		const snapshot = makeSnapshot();
		const state = createClientState(snapshot);

		expect(state.session).toEqual(snapshot.session);
		expect(state.session).not.toBe(snapshot.session);
		expect(Object.keys(state.agents).sort()).toEqual(["a-alice", "a-bob", "a-to"]);
		expect(state.agents["a-to"].name).toBe("TO");
		expect(state.logs["a-to"]).toHaveLength(1);
		expect(state.logs["a-to"]).not.toBe(snapshot.logs["a-to"]);
		expect(state.logs["a-bob"]).toBeUndefined();
		expect(state.wire).toEqual([]);
		expect(state.maxAgents).toBe(20);
		expect(state.slots).toEqual(snapshot.slots);
		expect(state.selectedAgentId).toBe("a-to");
		expect(state.input).toBe("");
		expect(state.links).toEqual({});
		expect(state.pending).toEqual({});
		expect(state.scrollOffset).toBe(0);
		expect(state.tick).toBe(0);
		expect(state.banner).toBeNull();
		expect(state.connected).toBe(true);
		expect(state.collapsed).toBe(false);
		expect(state.mapFullscreen).toBe(false);
	});

	test("does not mutate the input snapshot when state changes", () => {
		const snapshot = makeSnapshot();
		const state = createClientState(snapshot);
		state.logs["a-to"].push({ id: "L2", ts: 11, type: "info", text: "x" });
		state.agents["a-to"].status = "running";
		expect(snapshot.logs["a-to"]).toHaveLength(1);
		expect(snapshot.agents[0].status).toBe("idle");
	});

	test("reconstructs links from wire history with sorted pair keys", () => {
		const wire: WireMessage[] = [
			{
				id: "w1",
				ts: 1000,
				fromId: "a-alice",
				fromName: "Alice",
				fromLayer: 1,
				toId: "a-to",
				toName: "TO",
				toLayer: 0,
				kind: "message",
				preview: "first",
				sessionIds: ["s1"],
			},
			{
				id: "w2",
				ts: 2000,
				fromId: "a-to",
				fromName: "TO",
				fromLayer: 0,
				toId: "a-alice",
				toName: "Alice",
				toLayer: 1,
				kind: "message",
				preview: "reply",
				sessionIds: ["s1"],
			},
		];
		const state = createClientState(makeSnapshot({ wire }));
		const link = state.links["a-alice|a-to"];
		expect(link).toBeDefined();
		expect(link.aId).toBe("a-alice");
		expect(link.bId).toBe("a-to");
		expect(link.aName).toBe("Alice");
		expect(link.bName).toBe("TO");
		expect(link.aLayer).toBe(1);
		expect(link.bLayer).toBe(0);
		expect(link.count).toBe(2);
		expect(link.lastFrom).toBe("b");
		expect(link.lastTs).toBe(2000);
		expect(link.preview).toBe("reply");
		expect(Object.keys(state.links)).toHaveLength(1);
	});

	test("falls back gracefully for sparse snapshots", () => {
		const snap = {
			session: { id: "s9", title: "", cwd: "/", createdAt: 0, updatedAt: 0, rootAgentId: "missing" },
			agents: [],
			logs: {},
			wire: [],
			maxAgents: 5,
			slots: { running: 0, max: 5, queued: 0, totalAgents: 0, sessions: 1 },
		} as SessionSnapshot;
		const state = createClientState(snap);
		expect(state.selectedAgentId).toBe("missing");
		expect(state.logs).toEqual({});
		expect(state.maxAgents).toBe(5);
	});
});

// ---------------------------------------------------------------------------
// applyEvent
// ---------------------------------------------------------------------------

describe("applyEvent", () => {
	test("agent.update adds/updates agents", () => {
		const state = createClientState(makeSnapshot());
		const changed = applyEvent(state, {
			event: "agent.update",
			sessionId: "s1",
			data: { agent: makeAgent("a-carol", "Carol", 1, "a-to", { status: "running" }) },
		});
		expect(changed).toBe(true);
		expect(state.agents["a-carol"].name).toBe("Carol");
		expect(state.agents["a-carol"].status).toBe("running");

		const changed2 = applyEvent(state, {
			event: "agent.update",
			sessionId: "s1",
			data: { agent: makeAgent("a-carol", "Carol", 1, "a-to", { status: "idle" }) },
		});
		expect(changed2).toBe(true);
		expect(state.agents["a-carol"].status).toBe("idle");
	});

	test("ignores events scoped to other sessions", () => {
		const state = createClientState(makeSnapshot());
		const before = JSON.stringify(state.agents);
		expect(
			applyEvent(state, {
				event: "agent.update",
				sessionId: "s2",
				data: { agent: makeAgent("a-x", "X", 1, "a-to", { sessionId: "s2", status: "running" }) },
			}),
		).toBe(false);
		expect(JSON.stringify(state.agents)).toBe(before);
		expect(state.agents["a-x"]).toBeUndefined();

		expect(
			applyEvent(state, { event: "agent.log", sessionId: "s2", data: { agentId: "a-to", entry: { id: "L", ts: 1, type: "info", text: "nope" } } }),
		).toBe(false);
		expect(state.logs["a-to"]).toHaveLength(1);

		expect(
			applyEvent(state, { event: "notice", sessionId: "s2", data: { level: "error", text: "other" } }),
		).toBe(false);
		expect(state.banner).toBeNull();

		expect(
			applyEvent(state, { event: "session.update", sessionId: "s2", data: { session: { id: "s2", title: "Other" } } }),
		).toBe(false);
		expect(state.session.title).toBe("Main Session");
	});

	test("agent.log appends entries and assistant logs supersede pending", () => {
		const state = createClientState(makeSnapshot());
		applyEvent(state, {
			event: "agent.log",
			sessionId: "s1",
			data: { agentId: "a-to", entry: { id: "L2", ts: 20, type: "assistant", text: "hi" } },
		});
		expect(state.logs["a-to"]).toHaveLength(2);
		expect(state.logs["a-to"][1].text).toBe("hi");

		applyEvent(state, {
			event: "agent.delta",
			sessionId: "s1",
			data: { agentId: "a-to", kind: "content", text: "streaming" },
		});
		expect(state.pending["a-to"].content).toBe("streaming");

		applyEvent(state, {
			event: "agent.log",
			sessionId: "s1",
			data: { agentId: "a-to", entry: { id: "L3", ts: 21, type: "assistant", text: "final" } },
		});
		expect(state.pending["a-to"]).toBeUndefined();
	});

	test("agent.delta accumulates content and reasoning; delta_end clears", () => {
		const state = createClientState(makeSnapshot());
		expect(
			applyEvent(state, {
				event: "agent.delta",
				sessionId: "s1",
				data: { agentId: "a-to", kind: "content", text: "Hel" },
			}),
		).toBe(true);
		applyEvent(state, {
			event: "agent.delta",
			sessionId: "s1",
			data: { agentId: "a-to", kind: "content", text: "lo" },
		});
		applyEvent(state, {
			event: "agent.delta",
			sessionId: "s1",
			data: { agentId: "a-to", kind: "reasoning", text: "think" },
		});
		expect(state.pending["a-to"]).toEqual({ content: "Hello", reasoning: "think" });

		expect(
			applyEvent(state, { event: "agent.delta_end", sessionId: "s1", data: { agentId: "a-to" } }),
		).toBe(true);
		expect(state.pending["a-to"]).toBeUndefined();
		expect(
			applyEvent(state, { event: "agent.delta_end", sessionId: "s1", data: { agentId: "a-to" } }),
		).toBe(false);
	});

	test("empty delta text does not create pending state", () => {
		const state = createClientState(makeSnapshot());
		expect(
			applyEvent(state, {
				event: "agent.delta",
				sessionId: "s1",
				data: { agentId: "a-to", kind: "content", text: "" },
			}),
		).toBe(false);
		expect(state.pending["a-to"]).toBeUndefined();
	});

	test("agent.update to a non-running status clears pending streams", () => {
		const state = createClientState(makeSnapshot());
		applyEvent(state, {
			event: "agent.delta",
			sessionId: "s1",
			data: { agentId: "a-to", kind: "content", text: "x" },
		});
		expect(state.pending["a-to"]).toBeDefined();
		applyEvent(state, {
			event: "agent.update",
			sessionId: "s1",
			data: { agent: makeAgent("a-to", "TO", 0, null, { status: "idle" }) },
		});
		expect(state.pending["a-to"]).toBeUndefined();
	});

	test("message appends wire, counts both directions, and builds links", () => {
		const state = createClientState(makeSnapshot());
		expect(applyEvent(state, msgEvent({ fromId: "a-alice", toId: "a-to", preview: "ping" }, "s1"), 1000)).toBe(
			true,
		);
		expect(state.wire).toHaveLength(1);
		let link = state.links["a-alice|a-to"];
		expect(link.lastFrom).toBe("a");
		expect(link.count).toBe(1);
		expect(link.preview).toBe("ping");

		expect(applyEvent(state, msgEvent({ id: "w2", ts: 1500, fromId: "a-to", toId: "a-alice", preview: "pong" }, "s1"), 1500)).toBe(
			true,
		);
		link = state.links["a-alice|a-to"];
		expect(link.count).toBe(2);
		expect(link.lastFrom).toBe("b");
		expect(link.lastTs).toBe(1500);
		expect(link.preview).toBe("pong");
		expect(state.wire).toHaveLength(2);
	});

	test("message events for other sessions or sessions not listing ours are ignored", () => {
		const state = createClientState(makeSnapshot());
		expect(applyEvent(state, msgEvent({ fromId: "a-alice", toId: "a-to" }, "s2"), 1000)).toBe(false);
		expect(state.wire).toHaveLength(0);
		expect(state.links).toEqual({});

		const ev = msgEvent({ fromId: "a-alice", toId: "a-to" }, "s1");
		ev.data.message.sessionIds = ["s2"];
		expect(applyEvent(state, ev, 1000)).toBe(false);
		expect(state.wire).toHaveLength(0);
	});

	test("links are pruned after the 12s TTL", () => {
		const state = createClientState(makeSnapshot());
		applyEvent(state, msgEvent({ fromId: "a-alice", toId: "a-to", ts: 1000 }, "s1"), 1000);
		expect(Object.keys(state.links)).toHaveLength(1);
		expect(pruneLinks(state, 1000 + LINK_TTL_MS)).toBe(false);
		expect(Object.keys(state.links)).toHaveLength(1);
		expect(pruneLinks(state, 1000 + LINK_TTL_MS + 1)).toBe(true);
		expect(state.links).toEqual({});
		expect(pruneLinks(state, 1000 + LINK_TTL_MS + 2)).toBe(false);
	});

	test("applyEvent prunes stale links and reports the change", () => {
		const state = createClientState(makeSnapshot());
		applyEvent(state, msgEvent({ fromId: "a-alice", toId: "a-to", ts: 1000 }, "s1"), 1000);
		expect(
			applyEvent(
				state,
				{ event: "slots", data: { running: 0, max: 20, queued: 0, totalAgents: 3, sessions: 1 } },
				1000 + LINK_TTL_MS + 1,
			),
		).toBe(true);
		expect(state.links).toEqual({});
	});

	test("slots and maxagents update global state (even with another sessionId)", () => {
		const state = createClientState(makeSnapshot());
		expect(
			applyEvent(state, {
				event: "slots",
				sessionId: "s2",
				data: { running: 3, max: 12, queued: 2, totalAgents: 8, sessions: 4 },
			}),
		).toBe(true);
		expect(state.slots).toEqual({ running: 3, max: 12, queued: 2, totalAgents: 8, sessions: 4 });
		expect(state.maxAgents).toBe(12);

		expect(applyEvent(state, { event: "maxagents", data: { max: 7 } })).toBe(true);
		expect(state.maxAgents).toBe(7);
		expect(state.slots.max).toBe(7);
	});

	test("session.update applies only to our session", () => {
		const state = createClientState(makeSnapshot());
		expect(
			applyEvent(state, {
				event: "session.update",
				sessionId: "s1",
				data: { session: { ...state.session, title: "Renamed" } },
			}),
		).toBe(true);
		expect(state.session.title).toBe("Renamed");

		expect(
			applyEvent(state, {
				event: "session.update",
				sessionId: "s1",
				data: { session: { ...state.session, id: "s2", title: "Wrong" } },
			}),
		).toBe(false);
		expect(state.session.title).toBe("Renamed");
	});

	test("notice sets banner with level, text and timestamp", () => {
		const state = createClientState(makeSnapshot());
		expect(
			applyEvent(state, { event: "notice", sessionId: "s1", data: { level: "error", text: "boom" } }, 4242),
		).toBe(true);
		expect(state.banner).toEqual({ level: "error", text: "boom", ts: 4242 });
		expect(applyEvent(state, { event: "notice", data: { level: "info", text: "ok" } }, 4243)).toBe(true);
		expect(state.banner).toEqual({ level: "info", text: "ok", ts: 4243 });
		expect(applyEvent(state, { event: "notice", data: { level: "info", text: "" } }, 4244)).toBe(false);
	});

	test("unknown events are ignored", () => {
		const state = createClientState(makeSnapshot());
		expect(applyEvent(state, { event: "weird.event", data: { x: 1 } })).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Key parsing
// ---------------------------------------------------------------------------

describe("key parsing", () => {
	test("decodes printable ASCII and unicode code points", () => {
		expect(parseKeys("ab")).toEqual([
			{ type: "text", text: "a" },
			{ type: "text", text: "b" },
		]);
		expect(parseKeys("é中😀")).toEqual([
			{ type: "text", text: "é" },
			{ type: "text", text: "中" },
			{ type: "text", text: "😀" },
		]);
	});

	test("decodes control keys", () => {
		expect(parseKeys("\r")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\n")).toEqual([{ type: "enter" }]);
		expect(parseKeys("\x7f")).toEqual([{ type: "backspace" }]);
		expect(parseKeys("\x08")).toEqual([{ type: "backspace" }]);
		expect(parseKeys("\t")).toEqual([{ type: "tab", shift: false }]);
		expect(parseKeys("\x03")).toEqual([{ type: "ctrl", key: "c" }]);
		expect(parseKeys("\x15")).toEqual([{ type: "ctrl", key: "u" }]);
		expect(parseKeys("\x0c")).toEqual([{ type: "ctrl", key: "l" }]);
		expect(parseKeys("\x14")).toEqual([{ type: "ctrl", key: "t" }]);
		// Ctrl+A toggles the full-screen agent map.
		expect(parseKeys("\x01")).toEqual([{ type: "ctrl", key: "a" }]);
		// Ctrl+V pastes the clipboard as an image (or as text).
		expect(parseKeys("\x16")).toEqual([{ type: "ctrl", key: "v" }]);
		// The ctrl keys survive a mixed chunk in order.
		expect(parseKeys("\x03\x15\x0c\x14\x01\x16")).toEqual([
			{ type: "ctrl", key: "c" },
			{ type: "ctrl", key: "u" },
			{ type: "ctrl", key: "l" },
			{ type: "ctrl", key: "t" },
			{ type: "ctrl", key: "a" },
			{ type: "ctrl", key: "v" },
		]);
		expect(parseKeys("\x02\x05")).toEqual([{ type: "ctrl", key: "b" }, { type: "ctrl", key: "e" }]);
	});

	test("decodes escape sequences", () => {
		expect(parseKeys("\x1b[A")).toEqual([{ type: "up" }]);
		expect(parseKeys("\x1b[B")).toEqual([{ type: "down" }]);
		expect(parseKeys("\x1bOA")).toEqual([{ type: "up" }]);
		expect(parseKeys("\x1bOB")).toEqual([{ type: "down" }]);
		expect(parseKeys("\x1b[Z")).toEqual([{ type: "tab", shift: true }]);
		expect(parseKeys("\x1b[5~")).toEqual([{ type: "pgup" }]);
		expect(parseKeys("\x1b[6~")).toEqual([{ type: "pgdn" }]);
		// Caret keys (R5): Left/Right/Home/End/Delete, in both the CSI and
		// the SS3 / "~" spellings terminals actually emit. All five are pure
		// key tokens — the caret itself lives in state, not in the parser.
		expect(parseKeys("\x1b[D")).toEqual([{ type: "left" }]);
		expect(parseKeys("\x1bOD")).toEqual([{ type: "left" }]);
		expect(parseKeys("\x1b[C")).toEqual([{ type: "right" }]);
		expect(parseKeys("\x1bOC")).toEqual([{ type: "right" }]);
		expect(parseKeys("\x1b[H")).toEqual([{ type: "home" }]);
		expect(parseKeys("\x1bOH")).toEqual([{ type: "home" }]);
		expect(parseKeys("\x1b[1~")).toEqual([{ type: "home" }]);
		expect(parseKeys("\x1b[F")).toEqual([{ type: "end" }]);
		expect(parseKeys("\x1bOF")).toEqual([{ type: "end" }]);
		expect(parseKeys("\x1b[4~")).toEqual([{ type: "end" }]);
		expect(parseKeys("\x1b[3~")).toEqual([{ type: "delete" }]);
		// Up / Down keep their old meaning: the caret keys must not have
		// displaced the transcript scroll.
		expect(parseKeys("\x1b[A")).toEqual([{ type: "up" }]);
		expect(parseKeys("\x1b[B")).toEqual([{ type: "down" }]);
		// Unknown CSI and Alt+key are ignored.
		expect(parseKeys("\x1b[1;5C")).toEqual([]);
		expect(parseKeys("\x1ba")).toEqual([]);
		expect(parseKeys("\x1b[2~")).toEqual([]);
	});

	test("lone ESC flushes as Esc", () => {
		const p = new KeyParser();
		expect(p.feed("\x1b")).toEqual([]);
		expect(p.hasPendingEscape).toBe(true);
		expect(p.flush()).toEqual([{ type: "esc" }]);
		expect(p.hasPendingEscape).toBe(false);
		expect(p.pendingLength).toBe(0);
	});

	test("handles escape sequences split across chunks", () => {
		const p = new KeyParser();
		expect(p.feed("\x1b[")).toEqual([]);
		expect(p.hasPendingEscape).toBe(false);
		expect(p.feed("A")).toEqual([{ type: "up" }]);

		expect(p.feed("\x1b")).toEqual([]);
		expect(p.hasPendingEscape).toBe(true);
		expect(p.feed("[5~")).toEqual([{ type: "pgup" }]);

		expect(p.feed("\x1bO")).toEqual([]);
		expect(p.feed("B")).toEqual([{ type: "down" }]);

		expect(p.feed("\x1b[")).toEqual([]);
		expect(p.feed("1;5C")).toEqual([]);

		// Multi-byte UTF-8 chunks are decoded by the stream decoder, but the
		// parser itself also handles code points split at string boundaries.
		expect(p.feed("x\x1b[Z")).toEqual([
			{ type: "text", text: "x" },
			{ type: "tab", shift: true },
		]);
	});

	test("handles bracketed paste, including split markers", () => {
		const p = new KeyParser();
		expect(p.feed("\x1b[200~hello")).toEqual([]);
		expect(p.feed(" world\x1b[201~")).toEqual([{ type: "paste", text: "hello world" }]);
		expect(p.pendingLength).toBe(0);

		// End marker split across chunks.
		expect(p.feed("\x1b[200~data\x1b[20")).toEqual([]);
		expect(p.feed("1~")).toEqual([{ type: "paste", text: "data" }]);

		// Text after the paste end marker is parsed normally.
		expect(p.feed("\x1b[200~abc\x1b[201~x")).toEqual([
			{ type: "paste", text: "abc" },
			{ type: "text", text: "x" },
		]);

		// Paste containing control characters (e.g. newlines) stays raw in the
		// parser and is sanitized separately.
		expect(p.feed("\x1b[200~a\nb\x1b[201~")).toEqual([{ type: "paste", text: "a\nb" }]);
	});

	test("mixed text and sequences in one chunk preserve order", () => {
		expect(parseKeys("hi\x1b[Ab\x1b[5~")).toEqual([
			{ type: "text", text: "h" },
			{ type: "text", text: "i" },
			{ type: "up" },
			{ type: "text", text: "b" },
			{ type: "pgup" },
		]);
	});

	test("sanitizePaste flattens lines and strips control/ANSI sequences", () => {
		expect(sanitizePaste("a\nb\r\nc\td")).toBe("a b c d");
		expect(sanitizePaste("\x1b[31mred\x1b[0m")).toBe("red");
		expect(sanitizePaste("plain")).toBe("plain");
	});
});

// ---------------------------------------------------------------------------
// Navigation helpers
// ---------------------------------------------------------------------------

describe("cycleAgent / scrollTranscript / findAgentByName", () => {
	test("cycles selected agent in tree order and resets scroll", () => {
		const state = createClientState(makeSnapshot());
		expect(state.selectedAgentId).toBe("a-to");
		state.scrollOffset = 3;
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-alice");
		expect(state.scrollOffset).toBe(0);
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-bob");
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-to");
		expect(cycleAgent(state, -1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-bob");
	});

	test("handles an unknown selected agent and empty agent lists", () => {
		const state = createClientState(makeSnapshot());
		state.selectedAgentId = "ghost";
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-to");

		const empty = createClientState(makeSnapshot({ agents: [] }));
		expect(cycleAgent(empty, 1)).toBe(false);
	});

	test("scrollTranscript clamps at zero", () => {
		const state = createClientState(makeSnapshot());
		expect(scrollTranscript(state, 5)).toBe(true);
		expect(state.scrollOffset).toBe(5);
		expect(scrollTranscript(state, 5)).toBe(true);
		expect(state.scrollOffset).toBe(10);
		expect(scrollTranscript(state, -4)).toBe(true);
		expect(state.scrollOffset).toBe(6);
		expect(scrollTranscript(state, -100)).toBe(true);
		expect(state.scrollOffset).toBe(0);
		expect(scrollTranscript(state, -1)).toBe(false);
		expect(state.scrollOffset).toBe(0);
	});

	test("findAgentByName matches id/name case-insensitively", () => {
		const state = createClientState(makeSnapshot());
		expect(findAgentByName(state, "Alice")?.id).toBe("a-alice");
		expect(findAgentByName(state, "bob")?.id).toBe("a-bob");
		expect(findAgentByName(state, "a-to")?.id).toBe("a-to");
		expect(findAgentByName(state, "A-TO")?.id).toBe("a-to");
		expect(findAgentByName(state, "nobody")).toBeNull();
		expect(findAgentByName(state, "   ")).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Slash commands / submitInput
// ---------------------------------------------------------------------------

describe("slash command dispatch", () => {
	test("non-slash lines are not handled by dispatchSlashCommand", async () => {
		const { ctx, client } = makeCtx();
		expect(await dispatchSlashCommand(ctx, "hello")).toBe(false);
		expect(await dispatchSlashCommand(ctx, "")).toBe(false);
		expect(client.calls).toHaveLength(0);
	});

	test("/help sets a banner and makes no RPC calls", async () => {
		const { ctx, state, client } = makeCtx();
		const exit = await submitInput(ctx, "/help");
		expect(exit).toBe(false);
		expect(client.calls).toHaveLength(0);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("/maxagents");
		expect(state.banner?.text).toContain("/cancel");
		expect(state.banner?.ts).toBe(5000);
	});

	test("/maxagents with a number calls maxagents.set and updates state", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("maxagents.set", (p) => ({ running: 0, max: p.max, queued: 0, totalAgents: 3, sessions: 1 }));

		await submitInput(ctx, "/maxagents 5");
		expect(client.calls).toEqual([{ method: "maxagents.set", params: { max: 5 } }]);
		expect(state.maxAgents).toBe(5);
		expect(state.slots.max).toBe(5);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("5");
	});

	test("/maxagents without an argument queries maxagents.get", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("maxagents.get", () => ({ max: 12 }));

		await submitInput(ctx, "/maxagents");
		expect(client.calls).toEqual([{ method: "maxagents.get", params: undefined }]);
		expect(state.maxAgents).toBe(12);
		expect(state.slots.max).toBe(12);
		expect(state.banner?.text).toContain("12");
	});

	test("/maxagents rejects invalid arguments without an RPC call", async () => {
		const { ctx, state, client } = makeCtx();
		for (const bad of ["/maxagents abc", "/maxagents -1", "/maxagents 1.5"]) {
			await submitInput(ctx, bad);
			expect(state.banner?.level).toBe("error");
			expect(state.banner?.text.toLowerCase()).toContain("usage");
		}
		expect(client.calls).toHaveLength(0);
	});

	test("/maxagents 0 is accepted", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("maxagents.set", (p) => ({ running: 0, max: p.max, queued: 0, totalAgents: 3, sessions: 1 }));
		await submitInput(ctx, "/maxagents 0");
		expect(client.calls[0].params).toEqual({ max: 0 });
		expect(state.maxAgents).toBe(0);
	});

	test("/maxagents reports RPC errors in the banner", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("maxagents.set", () => {
			throw new Error("denied");
		});
		await submitInput(ctx, "/maxagents 4");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("denied");
		// State is not mutated on failure.
		expect(state.maxAgents).toBe(20);
	});

	test("/cancel resolves agent names and calls agent.cancel", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.cancel", () => ({ ok: true, cancelled: ["a-alice"] }));

		const exit = await submitInput(ctx, "/cancel alice");
		expect(exit).toBe(false);
		expect(client.calls).toEqual([
			{ method: "agent.cancel", params: { sessionId: "s1", target: "a-alice" } },
		]);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("a-alice");
	});

	test("/cancel passes through unknown names and reports failures", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.cancel", (p) => ({ ok: false, error: `no such agent ${p.target}` }));

		await submitInput(ctx, "/cancel Nobody");
		expect(client.calls[0].params).toEqual({ sessionId: "s1", target: "Nobody" });
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("no such agent Nobody");
	});

	test("/cancel without argument shows usage and makes no call", async () => {
		const { ctx, state, client } = makeCtx();
		await submitInput(ctx, "/cancel");
		expect(client.calls).toHaveLength(0);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("Usage");
	});

	test("/sessions lists sessions from session.list", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.list", () => [
			{ session: { id: "s1", title: "Main Session" }, agentCount: 3, running: 1, queued: 0 },
			{ session: { id: "s2", title: "Side Quest" }, agentCount: 2, running: 0, queued: 1 },
		]);
		await submitInput(ctx, "/sessions");
		expect(client.calls).toEqual([{ method: "session.list", params: undefined }]);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("*s1");
		expect(state.banner?.text).toContain("Main Session");
		expect(state.banner?.text).toContain("s2");
		expect(state.banner?.text).toContain("queued 1");
	});

	test("/sessions accepts a {sessions:[...]} response shape", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.list", () => ({ sessions: [{ id: "s9", title: "Wrapped" }] }));
		await submitInput(ctx, "/sessions");
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("s9");
		expect(state.banner?.text).toContain("Wrapped");
	});

	test("/sessions reports RPC errors", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.list", () => {
			throw new Error("daemon down");
		});
		await submitInput(ctx, "/sessions");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("daemon down");
	});

	test("/select switches the selected agent and resets scroll", async () => {
		const { ctx, state } = makeCtx();
		state.scrollOffset = 9;
		const exit = await submitInput(ctx, "/select bob");
		expect(exit).toBe(false);
		expect(state.selectedAgentId).toBe("a-bob");
		expect(state.scrollOffset).toBe(0);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("Bob");

		await submitInput(ctx, "/select ghost");
		expect(state.selectedAgentId).toBe("a-bob");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("ghost");
	});

	test("/select without argument shows usage", async () => {
		const { ctx, state } = makeCtx();
		await submitInput(ctx, "/select");
		expect(state.selectedAgentId).toBe("a-to");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("Usage");
	});

	test("/quit and /exit request exit and make no RPC calls", async () => {
		const { ctx, client, exitCount } = makeCtx();
		expect(await submitInput(ctx, "/quit")).toBe(true);
		expect(exitCount()).toBe(1);
		expect(await submitInput(ctx, "/exit")).toBe(true);
		expect(exitCount()).toBe(2);
		expect(client.calls).toHaveLength(0);
	});

	test("/cleanup calls wire.clear with the session id and resets the round table", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("wire.clear", () => ({ ok: true, cleared: 2 }));
		// seed a wire history and the derived talking-peer links
		expect(applyEvent(state, msgEvent({ fromId: "a-alice", toId: "a-to", preview: "first" }, "s1"), 1000)).toBe(true);
		expect(
			applyEvent(
				state,
				msgEvent({ id: "w2", ts: 1500, fromId: "a-to", toId: "a-alice", preview: "second" }, "s1"),
				1500,
			),
		).toBe(true);
		expect(state.wire.length).toBeGreaterThan(0);
		expect(Object.keys(state.links).length).toBeGreaterThan(0);
		const selectedBefore = state.selectedAgentId;

		// handled by the slash dispatcher; submitInput reports "no exit"
		expect(await dispatchSlashCommand(ctx, "/cleanup")).toBe(true);
		expect(await submitInput(ctx, "/cleanup")).toBe(false);
		// exactly one RPC per invocation, with the session id and nothing else
		expect(client.calls).toEqual([
			{ method: "wire.clear", params: { sessionId: "s1" } },
			{ method: "wire.clear", params: { sessionId: "s1" } },
		]);
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
		// the round table is empty again and the derived links are gone
		expect(state.wire).toEqual([]);
		expect(state.links).toEqual({});
		// info banner reports the cleared count
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("cleared the round table (2 messages)");
		expect(state.banner?.ts).toBe(5000);
		// nothing else was disturbed
		expect(state.selectedAgentId).toBe(selectedBefore);
		expect(state.scrollOffset).toBe(0);
	});

	test("/cleanup reports zero when the runtime sends no count", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("wire.clear", () => ({ ok: true }));
		expect(await submitInput(ctx, "/cleanup")).toBe(false);
		expect(client.calls).toEqual([{ method: "wire.clear", params: { sessionId: "s1" } }]);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("cleared the round table (0 messages)");
	});

	test("/cleanup failure surfaces as an error banner and leaves the round table intact", async () => {
		const { ctx, state, client } = makeCtx();
		expect(applyEvent(state, msgEvent({ fromId: "a-alice", toId: "a-to", preview: "keep me" }, "s1"), 1000)).toBe(true);
		const wireBefore = state.wire.length;
		const linksBefore = Object.keys(state.links).length;

		// an error reply
		client.on("wire.clear", () => ({ ok: false, error: "unknown session" }));
		expect(await dispatchSlashCommand(ctx, "/cleanup")).toBe(true);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("cleanup: unknown session");
		expect(state.wire).toHaveLength(wireBefore);
		expect(Object.keys(state.links)).toHaveLength(linksBefore);

		// a thrown exception
		client.on("wire.clear", () => {
			throw new Error("socket closed");
		});
		expect(await dispatchSlashCommand(ctx, "/cleanup")).toBe(true);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("cleanup: socket closed");
		expect(state.wire).toHaveLength(wireBefore);
		expect(Object.keys(state.links)).toHaveLength(linksBefore);
		// never sent as a prompt
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
	});

	test("/cleanup with arguments is still accepted and never sent as a prompt", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("wire.clear", () => ({ ok: true, cleared: 1 }));
		await submitInput(ctx, "/cleanup now");
		expect(client.calls).toEqual([{ method: "wire.clear", params: { sessionId: "s1" } }]);
		expect(state.banner?.level).toBe("info");
		// the TUI banner always says "messages" (no singular branch)
		expect(state.banner?.text).toBe("cleared the round table (1 messages)");
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
	});

	test("/cleanup is advertised in the completion palette and in HELP_TEXT", async () => {
		const { ctx, state } = makeCtx();
		await submitInput(ctx, "/help");
		expect(state.banner?.text).toContain("/cleanup");
		expect(state.banner?.text).toContain("/providers /cleanup /cancel");

		// typing "/cl" narrows the palette to /cleanup
		state.input = "/cl";
		syncCommandPalette(state);
		const items = state.palette?.items ?? [];
		// "/cl" narrows to cleanup alone (assert membership + no unrelated match rather
		// than a hard-coded list that breaks when a new slash command is registered)
		expect(items.map((i) => i.name)).toContain("cleanup");
		expect(items.map((i) => i.name)).not.toContain("cancel");
		expect(items.map((i) => i.name)).not.toContain("compact");
		expect(items[0]!.usage).toBe("/cleanup");
		expect(items[0]!.takesArgs).toBe(false);
		expect(items[0]!.description).toContain("round-table");
		// the full palette lists it too
		state.input = "/";
		syncCommandPalette(state);
		expect((state.palette?.items ?? []).map((i) => i.name)).toContain("cleanup");
		// "/c" now matches both cleanup and cancel, cleanup first
		state.input = "/c";
		syncCommandPalette(state);
		// /compact was inserted just before /cancel; derive the /c chain from the registry
		const cNames = (state.palette?.items ?? []).map((i) => i.name);
		expect(cNames).toEqual(SLASH_COMMANDS.filter((c) => c.name.startsWith("c")).map((c) => c.name));
		expect(cNames).toContain("cleanup");
		expect(cNames.indexOf("compact")).toBeLessThan(cNames.indexOf("cancel"));
	});

	test("unknown slash commands are never sent as prompts", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.prompt", () => ({ ok: true }));
		await submitInput(ctx, "/unknown arg");
		expect(client.calls).toEqual([]);
		expect(state.input).toBe("");
		expect(state.palette).toBeNull();
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("Unknown command /unknown");
		expect(state.banner?.text).toContain("not sent");

		// Plain slash-looking messages (paths, etc.) are also never sent.
		await submitInput(ctx, "/etc/hosts is a path");
		expect(client.calls).toEqual([]);
		expect(state.banner?.text).toContain("Unknown command /etc/hosts");
	});
});

// ---------------------------------------------------------------------------
// /model (bare) also lists the active provider's models
// ---------------------------------------------------------------------------

const SEVEN_MODELS = [
	"gpt-a1",
	"gpt-b2",
	"gpt-c3",
	"gpt-d4",
	"gpt-e5",
	"gpt-f6",
	"gpt-g7",
];

describe("/model lists provider models", () => {
	test("bare /model calls model.get then models.list and shows at most five ids", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.get", () => ({
			model: "gpt-a1",
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			source: "live",
		}));
		client.on("models.list", () => ({
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			models: SEVEN_MODELS,
			source: "live",
		}));

		const exit = await submitInput(ctx, "/model");
		expect(exit).toBe(false);

		// Both RPCs happen, model.get first, models.list without params.
		expect(client.calls.map((c) => c.method)).toEqual(["model.get", "models.list"]);
		expect(client.calls[0].params).toBeUndefined();
		expect(client.calls[1].params).toBeUndefined();

		expect(state.banner?.level).toBe("info");
		const text = state.banner?.text ?? "";
		expect(text).toContain("model: gpt-a1");
		expect(text).toContain("provider: openai");
		expect(text).toContain("7 models");
		expect(text).toContain("live");

		// First five ids, in provider order...
		const shown = SEVEN_MODELS.slice(0, 5);
		expect(text).toContain(shown.join(", "));
		const positions = shown.map((id) => text.indexOf(id));
		expect(positions.every((i) => i >= 0)).toBe(true);
		expect(positions).toEqual([...positions].sort((a, b) => a - b));

		// ...the overflow marker, and no sixth/seventh id leaked into the banner.
		expect(text).toContain("(+2 more)");
		expect(text).not.toContain("gpt-f6");
		expect(text).not.toContain("gpt-g7");
	});

	test("bare /model shows every id when five or fewer models exist and no overflow marker", async () => {
		const { ctx, state, client } = makeCtx();
		const five = ["claude-a", "claude-b", "claude-c", "claude-d", "claude-e"];
		client.on("model.get", () => ({ model: "claude-c", provider: "anthropic", source: "config" }));
		client.on("models.list", () => ({
			provider: "anthropic",
			models: five,
			source: "cache",
		}));

		await submitInput(ctx, "/model");
		expect(state.banner?.level).toBe("info");
		const text = state.banner?.text ?? "";
		expect(text).toContain("model: claude-c");
		expect(text).toContain("provider: anthropic");
		expect(text).toContain("5 models");
		expect(text).toContain("cache");
		expect(text).toContain(five.join(", "));
		expect(text).not.toContain("(+");
	});

	test("bare /model still shows the model line when models.list fails", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.get", () => ({ model: "gpt-a1", provider: "openai", source: "live" }));
		client.on("models.list", () => {
			throw new Error("provider unreachable");
		});

		await submitInput(ctx, "/model");
		expect(state.banner?.level).toBe("info");
		const text = state.banner?.text ?? "";
		expect(text).toContain("model: gpt-a1");
		expect(text).toContain("provider: openai");
		expect(text).toContain("models unavailable");
		expect(text).toContain("provider unreachable");
	});

	test("bare /model falls back to (none) and reports zero models", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.get", () => ({}));
		client.on("models.list", () => ({ models: [], source: "live" }));

		await submitInput(ctx, "/model");
		expect(state.banner?.level).toBe("info");
		const text = state.banner?.text ?? "";
		expect(text).toContain("model: (none)");
		expect(text).toContain("provider: (none)");
		expect(text).toContain("0 models (live)");
		expect(text).not.toContain("(+");
	});

	test("bare /model reports model.get failures as an error banner", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.get", () => {
			throw new Error("no active provider");
		});

		await submitInput(ctx, "/model");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("model:");
		expect(state.banner?.text).toContain("no active provider");
	});

	test("/model <id> makes exactly one model.set call and never lists models", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.set", (p) => ({ model: p.model, provider: "openai" }));

		await submitInput(ctx, "/model gpt-x");
		expect(client.calls).toEqual([{ method: "model.set", params: { model: "gpt-x" } }]);
		expect(client.calls.filter((c) => c.method === "models.list")).toHaveLength(0);
		expect(client.calls.filter((c) => c.method === "model.get")).toHaveLength(0);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("model set to gpt-x");
	});

	test("/model auto switches with {model:'auto'} and never lists models", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.set", () => ({ model: "gpt-a1", provider: "openai" }));

		await submitInput(ctx, "/model auto");
		expect(client.calls).toEqual([{ method: "model.set", params: { model: "auto" } }]);
		expect(client.calls.filter((c) => c.method === "models.list")).toHaveLength(0);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("model set to gpt-a1");
	});
});

describe("submitInput prompt path", () => {
	test("sends prompt text, clears input, selects TO and scrolls to bottom", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.prompt", () => ({ ok: true }));
		state.input = "hello";
		state.selectedAgentId = "a-bob";
		state.scrollOffset = 12;

		const exit = await submitInput(ctx, "  hello world  ");
		expect(exit).toBe(false);
		expect(client.calls).toEqual([
			{ method: "session.prompt", params: { sessionId: "s1", text: "hello world" } },
		]);
		expect(state.input).toBe("");
		expect(state.selectedAgentId).toBe("a-to");
		expect(state.scrollOffset).toBe(0);
		expect(state.banner).toBeNull();
	});

	test("empty input makes no RPC call", async () => {
		const { ctx, state, client } = makeCtx();
		state.input = "ignored";
		await submitInput(ctx, "   ");
		expect(state.input).toBe("");
		expect(client.calls).toHaveLength(0);
	});

	test("prompt failure responses and exceptions set an error banner", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.prompt", () => ({ ok: false, error: "busy" }));
		await submitInput(ctx, "first");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("busy");

		client.on("session.prompt", () => {
			throw new Error("socket closed");
		});
		await submitInput(ctx, "second");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("socket closed");
	});

	test("a slash command that errors locally is not sent as a prompt", async () => {
		const { ctx, client } = makeCtx();
		await submitInput(ctx, "/cancel");
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
	});
});


// ---------------------------------------------------------------------------
// R5 — the input caret must never outlive the text it indexes
// ---------------------------------------------------------------------------

describe("inputCursor resets wherever state.input is cleared", () => {
	/** Move the caret into the middle of a non-empty prompt. */
	function withCaret(state: ClientState, input: string) {
		state.input = input;
		setInputCaret(state, 1);
		expect(state.inputCursor).toBe(1);
		expect(inputCaretIndex(state)).toBe(1);
	}

	test("submitInput clears it on a successful prompt", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.prompt", () => ({ ok: true }));
		withCaret(state, "hello");
		await submitInput(ctx, " hello ");
		expect(state.input).toBe("");
		expect(state.inputCursor).toBeUndefined();
		expect(inputCaretIndex(state)).toBe(0);
	});

	test("submitInput clears it even when the prompt is rejected locally", async () => {
		const { ctx, state } = makeCtx();
		withCaret(state, "/nope");
		await submitInput(ctx, "/nope");
		expect(state.input).toBe("");
		expect(state.inputCursor).toBeUndefined();
	});

	test("submitInput clears it on an empty (no-op) submit too", async () => {
		const { ctx, state } = makeCtx();
		withCaret(state, "ab");
		await submitInput(ctx, "   ");
		expect(state.input).toBe("");
		expect(state.inputCursor).toBeUndefined();
	});

	test("submitInput clears it when the RPC throws", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.prompt", () => {
			throw new Error("socket closed");
		});
		withCaret(state, "abc");
		await submitInput(ctx, "abc");
		expect(state.input).toBe("");
		expect(state.inputCursor).toBeUndefined();
	});

	test("clearComposer (Ctrl+U / Esc clear) drops it", () => {
		const { state } = makeCtx();
		withCaret(state, "abc");
		expect(clearComposer(state)).toBe(true);
		expect(state.input).toBe("");
		expect(state.inputCursor).toBeUndefined();
		expect(inputCaretIndex(state)).toBe(0);
	});

	test("a fresh prompt typed after a reset appends at the end", () => {
		const { state } = makeCtx();
		withCaret(state, "abc");
		clearComposer(state);
		state.input = "xy";
		// undefined means "at the end" — the old append-only behaviour
		expect(inputCaretIndex(state)).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// Collapsed details (Ctrl+T)
// ---------------------------------------------------------------------------

describe("toggleCollapsed", () => {
	test("flips the flag and returns the new value", () => {
		const state = createClientState(makeSnapshot());
		expect(state.collapsed).toBe(false);
		expect(toggleCollapsed(state)).toBe(true);
		expect(state.collapsed).toBe(true);
		expect(toggleCollapsed(state)).toBe(false);
		expect(state.collapsed).toBe(false);
		expect(toggleCollapsed(state)).toBe(true);
		expect(state.collapsed).toBe(true);
	});

	test("does not disturb the selection or scroll position", () => {
		const state = createClientState(makeSnapshot());
		state.selectedAgentId = "a-bob";
		state.scrollOffset = 7;
		toggleCollapsed(state);
		expect(state.selectedAgentId).toBe("a-bob");
		expect(state.scrollOffset).toBe(7);
		expect(toggleCollapsed(state)).toBe(false);
		expect(state.selectedAgentId).toBe("a-bob");
		expect(state.scrollOffset).toBe(7);
	});
});

// ---------------------------------------------------------------------------
// Full-screen agent map (Ctrl+A)
// ---------------------------------------------------------------------------

describe("toggleMapFullscreen", () => {
	test("flips the flag and returns the new value", () => {
		const state = createClientState(makeSnapshot());
		expect(state.mapFullscreen).toBe(false);
		expect(toggleMapFullscreen(state)).toBe(true);
		expect(state.mapFullscreen).toBe(true);
		expect(toggleMapFullscreen(state)).toBe(false);
		expect(state.mapFullscreen).toBe(false);
	});

	test("treats an undefined flag as off and leaves the rest of the state alone", () => {
		const state = createClientState(makeSnapshot());
		state.selectedAgentId = "a-bob";
		state.scrollOffset = 7;
		state.collapsed = true;
		state.input = "draft";
		toggleMapFullscreen(state);
		expect(state.selectedAgentId).toBe("a-bob");
		expect(state.scrollOffset).toBe(7);
		expect(state.collapsed).toBe(true);
		expect(state.input).toBe("draft");

		// a bare state whose mapFullscreen was never initialised still yields a real boolean
		const bare: any = { collapsed: false };
		expect(toggleMapFullscreen(bare)).toBe(true);
		expect(bare.mapFullscreen).toBe(true);
		expect(toggleMapFullscreen(bare)).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// /paste — clipboard images
// ---------------------------------------------------------------------------

describe("/paste", () => {
	test("is registered, has no aliases and narrows the palette", async () => {
		const { state, ctx } = makeCtx();
		state.input = "/pa";
		syncCommandPalette(state);
		expect((state.palette?.items ?? []).map((i) => i.name)).toContain("paste");
		const item = state.palette!.items[0]!;
		expect(item.usage).toBe("/paste");
		expect(item.description).toBe("Attach an image from the clipboard to the next prompt");
		expect(item.takesArgs).toBe(false);
		// "/p" matches providers (registered first) then paste
		state.input = "/p";
		syncCommandPalette(state);
		const pItems = (state.palette?.items ?? []).map((i) => i.name);
		expect(pItems).toContain("paste");
		expect(pItems).toContain("providers");
		// providers is registered first, so it comes before paste
		expect(pItems.indexOf("providers")).toBeLessThan(pItems.indexOf("paste"));
		// /help documents both new keys and the /paste command
		await dispatchSlashCommand(ctx, "/help");
		expect(state.banner?.text).toContain("/help /quit /paste");
		expect(state.banner?.text).toContain("Ctrl+A: full-screen map");
		expect(state.banner?.text).toContain("Ctrl+U: clear input + images");
		expect(state.banner?.text).toContain("Ctrl+V: paste image");
	});

	// /paste shells out to the platform clipboard helper (powershell.exe +
	// System.Drawing + Windows.Forms on win32): ~1-2.5s warm, longer on a cold
	// first load, so the bun default 5s budget is not enough.
	const PASTE_TIMEOUT_MS = 30_000;
	test("is always handled and never sent as a prompt, whatever the clipboard holds", async () => {
		const { state, client, ctx } = makeCtx();
		expect(await dispatchSlashCommand(ctx, "/paste")).toBe(true);
		expect(client.calls).toHaveLength(0);
		// it always lands on an error or info banner (a headless box has no image on the clipboard)
		expect(state.banner).not.toBeNull();
		expect(state.banner!.level === "error" || state.banner!.level === "info").toBe(true);
		expect(state.banner!.text.startsWith("paste:") || state.banner!.text.startsWith("attached ")).toBe(true);
		// arguments are ignored, and it never reaches session.prompt
		expect(await dispatchSlashCommand(ctx, "/paste now please")).toBe(true);
		expect(client.calls).toHaveLength(0);
	}, PASTE_TIMEOUT_MS);

	test("queueImageAttachment shares /image's banner literals and the 4-slot cap", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		expect(queueImageAttachment(state, img.png, 5000)).toBe(true);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("attached one.png (1/4) — it will be sent with your next message");
		expect(state.banner?.ts).toBe(5000);
		expect(state.attachments).toEqual([img.png]);

		// duplicate path -> "already attached"
		expect(queueImageAttachment(state, img.png, 5000)).toBe(true);
		expect(state.banner?.text).toBe("already attached one.png (1/4)");
		expect(state.attachments).toEqual([img.png]);

		// fill up to the cap, then overflow
		state.attachments = [img.jpg, img.gif, img.webp];
		expect(queueImageAttachment(state, img.fifth, 5000)).toBe(true);
		expect(state.attachments).toHaveLength(4);
		expect(state.banner?.text).toBe("attached five.png (4/4) — it will be sent with your next message");
		const extra = join(img.dir, "six.png");
		writeFileSync(extra, "x".repeat(64));
		queueImageAttachment(state, extra, 5000);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("image: max 4 attachments per message");
		expect(state.attachments).toHaveLength(4);
	});

	test("tryAttachPastedImage consumes a single pasted image path and nothing else", () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		// a single image path -> attached (consumed)
		expect(tryAttachPastedImage(state, img.png, 5000)).toBe(true);
		expect(state.banner?.text).toBe("attached one.png (1/4) — it will be sent with your next message");
		expect(state.attachments).toEqual([img.png]);
		// Explorer's "Copy as path" quotes are stripped
		expect(tryAttachPastedImage(state, `"${img.jpg}"`, 5000)).toBe(true);
		expect(state.attachments).toEqual([img.png, img.jpg]);

		// everything else is NOT consumed (the caller appends it to the input)
		expect(tryAttachPastedImage(state, "hello world", 5000)).toBe(false);
		expect(tryAttachPastedImage(state, img.txt, 5000)).toBe(false);
		expect(tryAttachPastedImage(state, `${img.png} ${img.jpg}`, 5000)).toBe(false);
		expect(tryAttachPastedImage(state, join(img.dir, "nope.png"), 5000)).toBe(false);
		expect(tryAttachPastedImage(state, img.folderPng, 5000)).toBe(false);
		expect(state.attachments).toEqual([img.png, img.jpg]);
	});

	test("clipboardTempPath returns a timestamped png under the temp dir", () => {
		const p = clipboardTempPath(1234);
		expect(p.endsWith("inception-paste-1234.png")).toBe(true);
		expect(p).toContain("1234");
	});
});

// ---------------------------------------------------------------------------
// Image attachments (/image)
// ---------------------------------------------------------------------------

/**
 * Every temp dir makeImageDir() creates in this process. The fixture writes a
 * 6 MB big.png plus six small files per call and there are ~25 call sites, so
 * without this the suite leaks >150 MB into %TEMP% per run (676 orphaned
 * inception-tui-img-* dirs had accumulated before this was added). Cleaned in
 * the afterAll below — by explicit path, never by glob, because a glob would
 * also delete dirs belonging to a concurrently running test process.
 */
const imageDirs: string[] = [];

// Idempotent: force + recursive tolerates a dir that is already gone.
afterAll(() => {
	for (const d of imageDirs) {
		try {
			rmSync(d, { recursive: true, force: true });
		} catch {
			// best effort — a locked file on Windows must not fail the suite
		}
	}
	imageDirs.length = 0;
});

/** Real temp image files: the /image path check stat()s them. */
function makeImageDir(): {
	dir: string;
	png: string;
	jpg: string;
	gif: string;
	webp: string;
	fifth: string;
	txt: string;
	big: string;
	folderPng: string;
} {
	const dir = mkdtempSync(join(tmpdir(), "inception-tui-img-"));
	imageDirs.push(dir);
	const png = join(dir, "one.png");
	writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
	const jpg = join(dir, "two.jpg");
	writeFileSync(jpg, "x".repeat(64));
	const gif = join(dir, "three.gif");
	writeFileSync(gif, "x".repeat(64));
	const webp = join(dir, "four.webp");
	writeFileSync(webp, "x".repeat(64));
	const fifth = join(dir, "five.png");
	writeFileSync(fifth, "x".repeat(64));
	const txt = join(dir, "notes.txt");
	writeFileSync(txt, "hello");
	const big = join(dir, "big.png");
	writeFileSync(big, Buffer.alloc(6 * 1024 * 1024));
	const folderPng = join(dir, "folder.png");
	mkdirSync(folderPng);
	return { dir, png, jpg, gif, webp, fifth, txt, big, folderPng };
}

/** ctx whose session cwd is a temp dir, so relative image paths resolve. */
function makeImageCtx(dir: string) {
	const state = createClientState(makeSnapshot({ session: { ...makeSnapshot().session, cwd: dir } }));
	const client = new FakeClient();
	const ctx: DispatchContext = {
		state,
		client,
		sessionId: "s1",
		requestExit: () => {},
		now: () => 5000,
	};
	return { state, client, ctx };
}

describe("image attachments", () => {
	test("helpers: MAX_ATTACHMENTS, imageBaseName, checkImagePath", () => {
		const img = makeImageDir();
		expect(MAX_ATTACHMENTS).toBe(4);
		expect(imageBaseName("/a/b/shot.png")).toBe("shot.png");
		expect(imageBaseName("C:\\tmp\\shot.jpg")).toBe("shot.jpg");

		expect(checkImagePath(img.png, img.dir)).toEqual({ ok: true, path: img.png });
		expect(checkImagePath("one.png", img.dir).ok).toBe(true);
		const txt = checkImagePath(img.txt, img.dir);
		expect(txt.ok).toBe(false);
		if (!txt.ok) expect(txt.reason).toContain("unsupported file type");
		const missing = checkImagePath(join(img.dir, "nope.png"), img.dir);
		expect(missing.ok).toBe(false);
		if (!missing.ok) expect(missing.reason).toContain("no such file");
		const dirPng = checkImagePath(img.folderPng, img.dir);
		expect(dirPng.ok).toBe(false);
		if (!dirPng.ok) expect(dirPng.reason).toContain("not a regular file");
		const big = checkImagePath(img.big, img.dir);
		expect(big.ok).toBe(false);
		if (!big.ok) expect(big.reason).toContain("too large");
	});

	test("/image with no attachments shows the usage hint and makes no RPC", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);
		expect(await dispatchSlashCommand(ctx, "/image")).toBe(true);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("attachments (none) — usage: /image <path>");
		expect(client.calls).toHaveLength(0);
	});

	test("/image <path> queues the attachment and reports the slot count", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);
		expect(await dispatchSlashCommand(ctx, `/image ${img.png}`)).toBe(true);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("attached one.png (1/4) — it will be sent with your next message");
		expect(state.attachments).toEqual([img.png]);
		expect(client.calls).toHaveLength(0);

		// second, different image -> slot 2
		await dispatchSlashCommand(ctx, `/image ${img.jpg}`);
		expect(state.banner?.text).toBe("attached two.jpg (2/4) — it will be sent with your next message");
		expect(state.attachments).toEqual([img.png, img.jpg]);

		// the same path again -> duplicate skipped, queue unchanged
		await dispatchSlashCommand(ctx, `/image ${img.png}`);
		expect(state.banner?.text).toBe("already attached one.png (2/4)");
		expect(state.attachments).toEqual([img.png, img.jpg]);

		// /image with a queue lists the basenames
		await dispatchSlashCommand(ctx, "/image");
		expect(state.banner?.text).toBe("attachments (2): one.png, two.jpg");
		expect(client.calls).toHaveLength(0);
	});

	test("/image rejects bad paths, bad types and overflow with error banners", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);

		await dispatchSlashCommand(ctx, `/image ${img.txt}`);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("image: unsupported file type");
		expect(state.banner?.text).toContain(img.txt);
		expect(state.attachments ?? []).toEqual([]);

		await dispatchSlashCommand(ctx, `/image ${join(img.dir, "nope.png")}`);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("image: no such file");

		await dispatchSlashCommand(ctx, `/image ${img.folderPng}`);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("image: not a regular file");

		await dispatchSlashCommand(ctx, `/image ${img.big}`);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("image: too large (max 5 MB)");

		// fill the queue, then overflow
		state.attachments = [img.png, img.jpg, img.gif, img.webp];
		await dispatchSlashCommand(ctx, `/image ${img.fifth}`);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("image: max 4 attachments per message");
		expect(state.attachments).toHaveLength(4);
		expect(client.calls).toHaveLength(0);
	});

	test("/image clear, /image - | remove | detach and /image rm", async () => {
		const img = makeImageDir();
		for (const word of ["clear", "-", "remove", "detach"]) {
			const { state, ctx } = makeImageCtx(img.dir);
			state.attachments = [img.png, img.jpg];
			expect(await dispatchSlashCommand(ctx, `/image ${word}`)).toBe(true);
			expect(state.banner?.level).toBe("info");
			expect(state.banner?.text).toBe("cleared attachments");
			expect(state.attachments).toEqual([]);
		}

		const { state, ctx } = makeImageCtx(img.dir);
		state.attachments = [img.png, img.jpg];
		await dispatchSlashCommand(ctx, "/image rm one.png");
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("removed one.png (1/4)");
		expect(state.attachments).toEqual([img.jpg]);

		await dispatchSlashCommand(ctx, "/image rm nothing.png");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("image: not attached: nothing.png");
		expect(state.attachments).toEqual([img.jpg]);

		await dispatchSlashCommand(ctx, "/image rm");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("image: usage: /image rm <path>");
	});

	test("the img alias works and the command never reaches a prompt", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);
		expect(await submitInput(ctx, `/img ${img.png}`)).toBe(false);
		expect(state.banner?.text).toBe("attached one.png (1/4) — it will be sent with your next message");
		expect(state.attachments).toEqual([img.png]);
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
		// an unknown /image-ish argument is still handled, not sent as a prompt
		await submitInput(ctx, "/image not-a-file");
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
	});

	test("the palette offers /image for /i and the alias resolves", async () => {
		const img = makeImageDir();
		const { state, ctx } = makeImageCtx(img.dir);
		state.input = "/i";
		syncCommandPalette(state);
		expect((state.palette?.items ?? []).map((i) => i.name)).toEqual(["image"]);
		const item = state.palette!.items[0]!;
		expect(item.usage).toBe("/image <path|clear>");
		expect(item.takesArgs).toBe(true);
		expect(item.description).toBe("Attach an image to the next prompt (or clear attachments)");
		// "/m" is unchanged by the new command
		state.input = "/m";
		syncCommandPalette(state);
		const mItems = (state.palette?.items ?? []).map((i) => i.name);
		// "/m" matches every command whose name starts with m, in registry order
		const expectedM = SLASH_COMMANDS.filter((c) => c.name.startsWith("m")).map((c) => c.name);
		expect(mItems).toEqual(expectedM);
		expect(mItems).toContain("maxagents");
		expect(mItems).toContain("model");
		expect(mItems).toContain("models");
		// HELP_TEXT mentions /image and the new Ctrl+U wording
		await dispatchSlashCommand(ctx, "/help");
		expect(state.banner?.text).toContain("/image /maxagents");
		expect(state.banner?.text).toContain("Ctrl+U: clear input + images");
	});

	test("pendingAttachments reports the queue and ignores junk", () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		expect(pendingAttachments(state)).toEqual([]);
		state.attachments = [img.png, img.jpg];
		expect(pendingAttachments(state)).toEqual([img.png, img.jpg]);
	});

	test("clearComposer empties input, palette and attachments and reports the change", () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		state.input = "/im";
		state.palette = { items: [], selected: 0 };
		state.attachments = [img.png];
		expect(clearComposer(state)).toBe(true);
		expect(state.input).toBe("");
		expect(state.palette).toBeNull();
		expect(state.attachments ?? []).toEqual([]);
		// nothing left to clear
		expect(clearComposer(state)).toBe(false);

		// text only
		state.input = "hello";
		expect(clearComposer(state)).toBe(true);
		expect(state.input).toBe("");
		// images only
		state.attachments = [img.png];
		expect(clearComposer(state)).toBe(true);
		expect(state.attachments ?? []).toEqual([]);
		// empty composer
		expect(clearComposer(state)).toBe(false);
	});
});

describe("submitInput with attachments", () => {
	test("an empty composer with no attachments still makes no RPC call", async () => {
		const { ctx, state, client } = makeCtx();
		await submitInput(ctx, "   ");
		expect(state.input).toBe("");
		expect(client.calls).toHaveLength(0);
	});

	test("queued attachments ride along as params.images and are cleared on success", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);
		client.on("session.prompt", () => ({ ok: true }));
		state.attachments = [img.png, img.jpg];
		state.input = "hello";

		expect(await submitInput(ctx, "  hello world  ")).toBe(false);
		expect(client.calls).toEqual([
			{
				method: "session.prompt",
				params: { sessionId: "s1", text: "hello world", images: [img.png, img.jpg] },
			},
		]);
		expect(state.input).toBe("");
		expect(state.attachments ?? []).toEqual([]);
	});

	test("params carry no images key when the queue is empty", async () => {
		const { ctx, client } = makeCtx();
		client.on("session.prompt", () => ({ ok: true }));
		await submitInput(ctx, "hello");
		const params = client.calls[0]!.params as any;
		expect(params).toEqual({ sessionId: "s1", text: "hello" });
		expect(Object.keys(params)).toEqual(["sessionId", "text"]);
	});

	test("an image-only prompt is allowed", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);
		client.on("session.prompt", () => ({ ok: true }));
		state.attachments = [img.png];
		expect(await submitInput(ctx, "   ")).toBe(false);
		expect(client.calls).toEqual([
			{ method: "session.prompt", params: { sessionId: "s1", text: "", images: [img.png] } },
		]);
		expect(state.attachments ?? []).toEqual([]);
	});

	test("a failed or throwing prompt keeps the attachments queued", async () => {
		const img = makeImageDir();
		const { state, client, ctx } = makeImageCtx(img.dir);
		client.on("session.prompt", () => ({ ok: false, error: "busy" }));
		state.attachments = [img.png];
		await submitInput(ctx, "go");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("prompt failed: busy");
		expect(state.attachments).toEqual([img.png]);

		client.on("session.prompt", () => {
			throw new Error("boom");
		});
		await submitInput(ctx, "go");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("prompt failed: boom");
		expect(state.attachments).toEqual([img.png]);
	});
});

// ---------------------------------------------------------------------------
// Ctrl+V — paste the clipboard (image first, then text)
// ---------------------------------------------------------------------------

describe("ctrlV paste", () => {
	test("exports the transient banner literal and the platform TEXT probe commands", () => {
		expect(READING_CLIPBOARD_BANNER).toBe("reading the clipboard…");
		const cmds = clipboardTextCommands();
		expect(cmds.length).toBeGreaterThan(0);
		for (const argv of cmds) {
			expect(Array.isArray(argv)).toBe(true);
			expect(argv.length).toBeGreaterThan(0);
			expect(argv[0]).not.toContain(" ");
		}
		if (process.platform === "win32") {
			expect(cmds[0]![0]).toContain("powershell");
			expect(cmds[0]!.join(" ")).toContain("Get-Clipboard -Raw");
		}
	});

	test("an image on the clipboard attaches it with /image's banner", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		const ok = await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: true as const, path: img.png }),
			readText: async () => null,
		});
		expect(ok).toBe(true);
		expect(state.attachments).toEqual([img.png]);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("attached one.png (1/4) — it will be sent with your next message");
		expect(state.banner?.ts).toBe(5000);
		// Pasted images are represented inline in the prompt as [Pasted image].
		expect(state.input).toBe("[Pasted image]");
	});

	test("the transient 'reading the clipboard…' banner shows while the probe runs", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		let duringProbe: unknown = null;
		const ok = await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => {
				duringProbe = state.banner;
				return { ok: false as const, error: "no image" };
			},
			readText: async () => null,
		});
		expect(ok).toBe(true);
		expect(duringProbe).toEqual({ level: "info", text: "reading the clipboard…", ts: 5000 });
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("paste: no image on the clipboard");
	});

	test("text on the clipboard pastes into the composer with no banner", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		state.banner = { level: "info", text: "stale banner", ts: 1 };
		const ok = await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "no image" }),
			readText: async () => "hello clipboard",
		});
		expect(ok).toBe(true);
		expect(state.input).toBe("hello clipboard");
		expect(state.banner).toBeNull();
		expect(state.attachments ?? []).toEqual([]);
	});

	test("the text fallback is sanitized (newlines and tabs flattened)", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "no image" }),
			readText: async () => "line1\nline2\tx",
		});
		expect(state.input).toBe("line1 line2 x");
	});

	test("nothing on the clipboard reports the paste error", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		const ok = await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "clipboard has text, not an image" }),
			readText: async () => null,
		});
		expect(ok).toBe(true);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("paste: no image on the clipboard");
		expect(state.input).toBe("");
		expect(state.attachments ?? []).toEqual([]);
	});

	test("a throwing image probe falls through to the text probe", async () => {
		const img = makeImageDir();
		const a = makeImageCtx(img.dir).state;
		await ctrlVPaste(a, {
			now: () => 5000,
			readImage: async () => {
				throw new Error("powershell exploded");
			},
			readText: async () => "recovered text",
		});
		expect(a.input).toBe("recovered text");
		expect(a.banner).toBeNull();

		const b = makeImageCtx(img.dir).state;
		await ctrlVPaste(b, {
			now: () => 5000,
			readImage: async () => {
				throw new Error("powershell exploded");
			},
			readText: async () => null,
		});
		expect(b.banner?.level).toBe("error");
		expect(b.banner?.text).toBe("paste: no image on the clipboard");
	});

	test("the done callback fires exactly once on every path", async () => {
		const img = makeImageDir();
		const cases: Array<[() => Promise<ClipboardImageResult>, () => Promise<string | null>]> = [
			[async () => ({ ok: true, path: img.png }), async () => null],
			[async () => ({ ok: false, error: "no image" }), async () => "text"],
			[async () => ({ ok: false, error: "no image" }), async () => null],
		];
		for (const [readImage, readText] of cases) {
			let done = 0;
			const { state } = makeImageCtx(img.dir);
			await ctrlVPaste(state, { now: () => 5000, readImage, readText, done: () => done++ });
			expect(done).toBe(1);
		}
	});

	test("isExiting makes ctrlVPaste report 'not changed'", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		let done = 0;
		const ret = await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "no image" }),
			readText: async () => "late text",
			isExiting: () => true,
			done: () => done++,
		});
		expect(ret).toBe(false);
		expect(done).toBe(1);
	});

	test("two concurrent Ctrl+V presses with the same image dedupe", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		await Promise.all([
			ctrlVPaste(state, {
				now: () => 5000,
				readImage: async () => ({ ok: true as const, path: img.png }),
				readText: async () => null,
			}),
			ctrlVPaste(state, {
				now: () => 5000,
				readImage: async () => ({ ok: true as const, path: img.png }),
				readText: async () => null,
			}),
		]);
		expect(state.attachments).toEqual([img.png]);
		expect(state.banner?.text).toBe("already attached one.png (1/4)");
	});

	test("pasteClipboard is the same body without the transient banner", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		state.banner = { level: "info", text: "stale", ts: 1 };
		const ok = await pasteClipboard(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "no image" }),
			readText: async () => "abc",
		});
		expect(ok).toBe(true);
		expect(state.input).toBe("abc");
		expect(state.banner).toBeNull();
	});

	test("the image wins when the clipboard holds both an image and text", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: true as const, path: img.png }),
			readText: async () => img.png,
		});
		expect(state.attachments).toEqual([img.png]);
		expect(state.input).toBe("[Pasted image]");
	});

	test("the composer keeps existing text when the clipboard has text", async () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		state.input = "draft: ";
		await ctrlVPaste(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "no image" }),
			readText: async () => "more",
		});
		expect(state.input).toBe("draft: more");
	});
});

// ---------------------------------------------------------------------------
// Arrow keys scroll the transcript (they never switch agents)
// ---------------------------------------------------------------------------

describe("arrow keys scroll instead of switching agents", () => {
	test("scrollTranscript never touches the selection", () => {
		const state = createClientState(makeSnapshot());
		expect(state.scrollOffset).toBe(0);
		expect(state.selectedAgentId).toBe("a-to");

		// Up = back in time, in WHEEL_STEP_LINES (3) increments
		expect(scrollTranscript(state, 3)).toBe(true);
		expect(state.scrollOffset).toBe(3);
		expect(state.selectedAgentId).toBe("a-to");
		expect(scrollTranscript(state, 3)).toBe(true);
		expect(state.scrollOffset).toBe(6);
		expect(state.selectedAgentId).toBe("a-to");

		// Down walks back toward the bottom and then stops
		expect(scrollTranscript(state, -3)).toBe(true);
		expect(state.scrollOffset).toBe(3);
		expect(scrollTranscript(state, -3)).toBe(true);
		expect(state.scrollOffset).toBe(0);
		expect(scrollTranscript(state, -3)).toBe(false);
		expect(state.scrollOffset).toBe(0);
		expect(state.selectedAgentId).toBe("a-to");
	});

	test("cycleAgent is still the only way to switch agents (Tab / Shift-Tab)", () => {
		const state = createClientState(makeSnapshot());
		// the fixture has three agents: a-to -> a-alice -> a-bob -> a-to
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-alice");
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-bob");
		expect(cycleAgent(state, 1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-to");
		expect(cycleAgent(state, -1)).toBe(true);
		expect(state.selectedAgentId).toBe("a-bob");
		// switching resets the scroll, as before
		state.scrollOffset = 9;
		cycleAgent(state, 1);
		expect(state.scrollOffset).toBe(0);
	});

	test("scrolling and switching are independent state", () => {
		const state = createClientState(makeSnapshot());
		scrollTranscript(state, 3);
		expect(state.scrollOffset).toBe(3);
		expect(state.selectedAgentId).toBe("a-to");
		cycleAgent(state, 1);
		expect(state.selectedAgentId).toBe("a-alice");
		expect(state.scrollOffset).toBe(0);
	});

	test("with the palette open the arrows belong to the palette, not the transcript", () => {
		const state = createClientState(makeSnapshot());
		state.input = "/p";
		syncCommandPalette(state);
		expect(state.palette).not.toBeNull();
		expect((state.palette?.items ?? []).length).toBeGreaterThan(0);
		expect(state.scrollOffset).toBe(0);
		expect(state.selectedAgentId).toBe("a-to");
	});

	test("HELP_TEXT documents the new arrow binding", async () => {
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/help");
		expect(state.banner?.text).toContain("↑/↓: select agent on map or scroll chat");
		expect(state.banner?.text).toContain("Tab: focus pane");
		expect(state.banner?.text).toContain("Ctrl+V: paste image");
	});
});

// ---------------------------------------------------------------------------
// /compact — summarise the conversation to free context
// ---------------------------------------------------------------------------

describe("/compact", () => {
	test("is registered just before /cancel and narrows the palette", async () => {
		const { state, ctx } = makeCtx();
		// the command list carries it, with takesArgs
		state.input = "/co";
		syncCommandPalette(state);
		expect((state.palette?.items ?? []).map((i) => i.name)).toEqual(["compact"]);
		const item = state.palette!.items[0]!;
		expect(item.usage).toBe("/compact [name]");
		expect(item.description).toBe("Summarise the conversation history to free context");
		expect(item.takesArgs).toBe(true);
		// "/c" matches every command whose name starts with c, in registry order
		state.input = "/c";
		syncCommandPalette(state);
		const cItems = (state.palette?.items ?? []).map((i) => i.name);
		expect(cItems).toEqual(SLASH_COMMANDS.filter((c) => c.name.startsWith("c")).map((c) => c.name));
		expect(cItems).toContain("cleanup");
		expect(cItems).toContain("compact");
		expect(cItems).toContain("cancel");
		// compact sits between cleanup and cancel
		expect(cItems.indexOf("cleanup")).toBeLessThan(cItems.indexOf("compact"));
		expect(cItems.indexOf("compact")).toBeLessThan(cItems.indexOf("cancel"));
		// HELP_TEXT keeps the old pinned chains and appends /compact at the tail
		await dispatchSlashCommand(ctx, "/help");
		expect(state.banner?.text).toContain("/providers /cleanup /cancel");
		expect(state.banner?.text).toContain("/help /quit /paste");
		expect(state.banner?.text).toContain("/help /quit /paste /compact");
	});

	test("calls agent.compact without an argument and reports the savings", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.compact", () => ({
			ok: true,
			agent: "TO",
			messagesBefore: 24,
			messagesAfter: 9,
			before: 8400,
			after: 2100,
		}));
		expect(await dispatchSlashCommand(ctx, "/compact")).toBe(true);
		expect(client.calls).toEqual([{ method: "agent.compact", params: { sessionId: "s1" } }]);
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("compacted TO: 24 → 9 messages, 8400 → 2100 tokens (saved 75%)");
		expect(state.banner?.ts).toBe(5000);
	});

	test("passes a named agent through as the optional param", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.compact", () => ({
			ok: true,
			agent: "Alice",
			messagesBefore: 10,
			messagesAfter: 4,
			before: 1000,
			after: 250,
		}));
		expect(await dispatchSlashCommand(ctx, "/compact Alice")).toBe(true);
		expect(client.calls).toEqual([
			{ method: "agent.compact", params: { sessionId: "s1", agent: "Alice" } },
		]);
		expect(state.banner?.text).toBe("compacted Alice: 10 → 4 messages, 1000 → 250 tokens (saved 75%)");
	});

	test("missing response fields render as 0 and never NaN", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.compact", () => ({ ok: true }));
		await dispatchSlashCommand(ctx, "/compact");
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toBe("compacted TO: 0 → 0 messages, 0 → 0 tokens (saved 0%)");
		expect(state.banner?.text).not.toContain("NaN");
		// before == after -> 0% saved, no division blow-up
		client.on("agent.compact", () => ({
			ok: true,
			agent: "TO",
			messagesBefore: 5,
			messagesAfter: 5,
			before: 5000,
			after: 5000,
		}));
		await dispatchSlashCommand(ctx, "/compact");
		expect(state.banner?.text).toBe("compacted TO: 5 → 5 messages, 5000 → 5000 tokens (saved 0%)");
	});

	test("an error reply and a thrown error both surface as error banners", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.compact", () => ({ ok: false, error: "Agent not found: Nope" }));
		expect(await dispatchSlashCommand(ctx, "/compact Nope")).toBe(true);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("compact: Agent not found: Nope");

		// ok:false without an error message falls back to "failed"
		client.on("agent.compact", () => ({ ok: false }));
		await dispatchSlashCommand(ctx, "/compact");
		expect(state.banner?.text).toBe("compact: failed");

		// a thrown error is reported verbatim
		client.on("agent.compact", () => {
			throw new Error("boom");
		});
		await dispatchSlashCommand(ctx, "/compact");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toBe("compact: boom");
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
	});

	test("a stale daemon pointing at agent.compact gets the restart hint", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("agent.compact", () => {
			throw new Error("Unknown RPC method: agent.compact");
		});
		await dispatchSlashCommand(ctx, "/compact");
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("compact: the running daemon is older than this CLI");
		expect(state.banner?.text).toContain("agent.compact");
		expect(state.banner?.text).toContain("restart inception");
	});

	test("success updates the agent's cached context use but leaves the transcript alone", async () => {
		const { ctx, state, client } = makeCtx();
		// give TO a context limit so the percentage can be recomputed
		state.agents["a-to"] = { ...state.agents["a-to"]!, contextTokens: 8400, contextLimit: 10000 } as any;
		const logsBefore = JSON.stringify(state.logs);
		// the runtime names the compacted agent by id; that id is what the cache update keys on
		client.on("agent.compact", () => ({
			ok: true,
			agentId: "a-to",
			agent: "TO",
			messagesBefore: 24,
			messagesAfter: 9,
			before: 8400,
			after: 2100,
		}));
		await dispatchSlashCommand(ctx, "/compact");
		expect((state.agents["a-to"] as any).contextTokens).toBe(2100);
		expect((state.agents["a-to"] as any).contextPercent).toBe(21);
		// the transcript is untouched
		expect(JSON.stringify(state.logs)).toBe(logsBefore);
	});

	test("the cache update also resolves the agent from the /compact argument", async () => {
		const { ctx, state, client } = makeCtx();
		state.agents["a-alice"] = { ...state.agents["a-alice"]!, contextTokens: 1000, contextLimit: 10000 } as any;
		client.on("agent.compact", () => ({
			ok: true,
			agent: "Alice",
			messagesBefore: 2,
			messagesAfter: 1,
			before: 1000,
			after: 500,
		}));
		await dispatchSlashCommand(ctx, "/compact Alice");
		expect((state.agents["a-alice"] as any).contextTokens).toBe(500);
		expect((state.agents["a-alice"] as any).contextPercent).toBe(5);
	});

	test("a response with no agentId falls back to the reported agent name", async () => {
		const { ctx, state, client } = makeCtx();
		state.agents["a-to"] = { ...state.agents["a-to"]!, contextTokens: 8400, contextLimit: 10000 } as any;
		client.on("agent.compact", () => ({
			ok: true,
			agent: "TO",
			messagesBefore: 24,
			messagesAfter: 9,
			before: 8400,
			after: 2100,
		}));
		await dispatchSlashCommand(ctx, "/compact");
		// the banner reports the savings …
		expect(state.banner?.text).toBe("compacted TO: 24 → 9 messages, 8400 → 2100 tokens (saved 75%)");
		// … and the name fallback resolves the target, so the gauge cannot go stale
		expect((state.agents["a-to"] as any).contextTokens).toBe(2100);
		expect((state.agents["a-to"] as any).contextPercent).toBe(21);
	});

	test("an unresolvable name (and no agentId and no argument) leaves the cache alone", async () => {
		const { ctx, state, client } = makeCtx();
		state.agents["a-to"] = { ...state.agents["a-to"]!, contextTokens: 8400, contextLimit: 10000 } as any;
		client.on("agent.compact", () => ({
			ok: true,
			agent: "Nobody",
			messagesBefore: 24,
			messagesAfter: 9,
			before: 8400,
			after: 2100,
		}));
		await dispatchSlashCommand(ctx, "/compact");
		expect(state.banner?.text).toBe("compacted Nobody: 24 → 9 messages, 8400 → 2100 tokens (saved 75%)");
		expect((state.agents["a-to"] as any).contextTokens).toBe(8400);
		expect((state.agents["a-to"] as any).contextPercent).toBeUndefined();
	});

	test("agentId wins over the /compact argument when both are present", async () => {
		const { ctx, state, client } = makeCtx();
		state.agents["a-to"] = { ...state.agents["a-to"]!, contextTokens: 8400, contextLimit: 10000 } as any;
		state.agents["a-alice"] = { ...state.agents["a-alice"]!, contextTokens: 1000, contextLimit: 10000 } as any;
		client.on("agent.compact", () => ({
			ok: true,
			agentId: "a-to",
			agent: "TO",
			messagesBefore: 24,
			messagesAfter: 9,
			before: 8400,
			after: 2100,
		}));
		await dispatchSlashCommand(ctx, "/compact Alice");
		// the id in the reply beats the argument for the cache update
		expect((state.agents["a-to"] as any).contextTokens).toBe(2100);
		expect((state.agents["a-alice"] as any).contextTokens).toBe(1000);
	});

	test("a failure leaves the cached context use untouched", async () => {
		const { ctx, state, client } = makeCtx();
		state.agents["a-to"] = { ...state.agents["a-to"]!, contextTokens: 8400, contextLimit: 10000 } as any;
		client.on("agent.compact", () => ({ ok: false, error: "nope" }));
		await dispatchSlashCommand(ctx, "/compact");
		expect((state.agents["a-to"] as any).contextTokens).toBe(8400);
		expect((state.agents["a-to"] as any).contextPercent).toBeUndefined();
	});
});

// ---------------------------------------------------------------------------
// R6 /recall — the slash command reaches the daemon's rag.search RPC
// ---------------------------------------------------------------------------

describe("/recall (R6 lossless RAG)", () => {
	test("is registered, sends rag.search and surfaces the formatted result in the banner", async () => {
		expect(SLASH_COMMANDS.some((c) => c.name === "recall")).toBe(true);
		const { ctx, state, client } = makeCtx();
		client.on("rag.search", () => ({
			ok: true,
			enabled: true,
			query: "needle",
			total: 3,
			hits: [{ id: "h1" }],
			text: 'recall: 1 of 3 archived chunks for "needle"\n\n1. [score 1.000 · bm25 · compacted] agent TO\n   >> #2 user: the NEEDLE TEXT verbatim',
		}));
		expect(await dispatchSlashCommand(ctx, "/recall needle")).toBe(true);
		expect(client.calls).toEqual([{ method: "rag.search", params: { sessionId: "s1", query: "needle" } }]);
		expect(state.banner?.level).toBe("info");
		expect(state.banner?.text).toContain("recall: 1 of 3 archived chunks");
		expect(state.banner?.text).toContain("NEEDLE TEXT verbatim");
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
	});

	test("without a query it shows usage and makes no RPC", async () => {
		const { ctx, state, client } = makeCtx();
		expect(await dispatchSlashCommand(ctx, "/recall")).toBe(true);
		expect(client.calls).toHaveLength(0);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("Usage: /recall <query>");
	});

	test("a daemon error surfaces as an error banner", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("rag.search", () => ({ ok: false, error: "index locked" }));
		expect(await dispatchSlashCommand(ctx, "/recall needle")).toBe(true);
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("index locked");
	});
});

// ---------------------------------------------------------------------------
// R7 /dictate — the slash-command twin of Ctrl+G
// ---------------------------------------------------------------------------

describe("/dictate (R7 built-in dictation)", () => {
	test("is registered in SLASH_COMMANDS and advertised in HELP_TEXT", async () => {
		expect(SLASH_COMMANDS.some((c) => c.name === "dictate")).toBe(true);
		const { ctx, state } = makeCtx();
		await dispatchSlashCommand(ctx, "/help");
		expect(state.banner?.text).toContain("/recall /dictate");
		expect(state.banner?.text).toContain("Ctrl+G: dictate");
	});

	test("disabled via INCEPTION_DICTATION=off: /dictate is consumed and is a complete no-op", async () => {
		const saved = process.env[DICTATION_ENV];
		process.env[DICTATION_ENV] = "off";
		try {
			const { ctx, state, client } = makeCtx();
			expect(await dispatchSlashCommand(ctx, "/dictate")).toBe(true);
			expect(state.input).toBe("");
			expect(state.banner ?? null).toBeNull();
			expect(client.calls).toHaveLength(0);
		} finally {
			if (saved === undefined) delete process.env[DICTATION_ENV];
			else process.env[DICTATION_ENV] = saved;
		}
	});

	// Dictation is Windows-only: `resolveDictation` returns
	// `{ enabled: false, reason: "unsupported-platform" }` off win32, so the
	// "enabled by default" path is unreachable on Linux/macOS. Both halves are
	// asserted rather than skipping the whole test, because the off-Windows
	// behaviour (consume the command, touch nothing) is a real contract.
	test("enabled by default: with a fake runner the transcript lands at the caret", async () => {
		const saved = process.env[DICTATION_ENV];
		delete process.env[DICTATION_ENV];
		setDictationRunner(async () => ({ code: 0, stdout: "hello from voice", stderr: "" }));
		try {
			const { ctx, state } = makeCtx();
			state.input = "say  please";
			state.inputCursor = 4;
			expect(await dispatchSlashCommand(ctx, "/dictate")).toBe(true);
			// the runner resolves on a microtask; let the fire-and-forget flow finish
			await new Promise((resolve) => setTimeout(resolve, 0));
			if (process.platform === "win32") {
				expect(state.input).toBe("say hello from voice please");
				expect(state.inputCursor).toBe(20);
				expect(state.banner ?? null).toBeNull();
				const host = state as ClientState & { dictating?: boolean };
				expect(host.dictating).toBe(false);
			} else {
				// No engine on this platform: the command is still consumed, but
				// the input, the caret and the banner are all left untouched.
				expect(state.input).toBe("say  please");
				expect(state.inputCursor).toBe(4);
				expect(state.banner ?? null).toBeNull();
			}
		} finally {
			resetDictation();
			setDictationRunner(null);
			if (saved === undefined) delete process.env[DICTATION_ENV];
			else process.env[DICTATION_ENV] = saved;
		}
	});

	test("off Windows, /dictate reports unsupported-platform instead of running a runner", () => {
		// The gate lives in resolveDictation, not in the slash command; this pins
		// the exact reason string the TUI's no-op depends on.
		if (process.platform === "win32") {
			expect(resolveDictation({}, "win32")).toEqual({ enabled: true, reason: "on" });
		} else {
			expect(resolveDictation({}, "linux")).toEqual({
				enabled: false,
				reason: "unsupported-platform",
			});
			expect(resolveDictation({}, "darwin")).toEqual({
				enabled: false,
				reason: "unsupported-platform",
			});
		}
	});
});

// ---------------------------------------------------------------------------
// OpenCode-style model system: /models picker dialog, model info, selection
// ---------------------------------------------------------------------------

describe("model picker dialog (/models)", () => {
	const PROVIDERS_RES = {
		active: { provider: "openai", model: "gpt-4o", baseUrl: "https://api.openai.com/v1", source: "config" },
		providers: [
			{
				name: "openai",
				label: "OpenAI",
				configured: true,
				active: true,
				kind: "builtin",
				models: ["gpt-4.1", "gpt-4o"],
			},
			{
				name: "anthropic",
				label: "Anthropic",
				configured: true,
				active: false,
				kind: "builtin",
				models: ["claude-sonnet-4", "claude-opus-4"],
			},
		],
	};
	const LIVE_RES = {
		provider: "openai",
		models: ["gpt-4o", "gpt-4o-mini", "o3"],
		source: "live",
		recommended: "gpt-4o",
	};

	test("/models opens the picker over the merged catalog and clears the composer", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("providers.list", () => PROVIDERS_RES);
		client.on("models.list", () => LIVE_RES);
		state.input = "/models";
		state.palette = { items: [], selected: 0 };
		expect(await submitInput(ctx, "/models")).toBe(false);
		expect(client.calls.map((c) => c.method).sort()).toEqual(["models.list", "providers.list"]);
		expect(client.calls.filter((c) => c.method === "session.prompt")).toHaveLength(0);
		expect(state.modelPicker).not.toBeNull();
		const picker = state.modelPicker!;
		expect(picker.query).toBe("");
		expect(picker.selected).toBe(0);
		expect(picker.items[0]).toMatchObject({ provider: "openai", model: "gpt-4o", active: true });
		expect(picker.items.some((i) => i.provider === "anthropic" && i.model === "claude-opus-4")).toBe(true);
		expect(selectedModelItemForTest(picker)).toMatchObject({ provider: "openai", model: "gpt-4o" });
		expect(state.input).toBe("");
		expect(state.palette).toBeNull();
		expect(state.banner).toBeNull();
		expect(state.modelInfo).toMatchObject({ provider: "openai", model: "gpt-4o" });
	});

	test("/models <provider> passes the provider filter and lists only that provider's models", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("providers.list", () => PROVIDERS_RES);
		client.on("models.list", (p) => {
			expect(p).toEqual({ provider: "anthropic" });
			return { provider: "anthropic", models: ["claude-sonnet-4", "claude-haiku-4"], source: "live" };
		});
		await submitInput(ctx, "/models anthropic");
		expect(state.modelPicker).not.toBeNull();
		expect(state.modelPicker!.items.every((i) => i.provider === "anthropic")).toBe(true);
		expect(state.modelPicker!.items.map((i) => i.model)).toEqual([
			"claude-sonnet-4",
			"claude-haiku-4",
			"claude-opus-4",
		]);
	});

	test("a models.list failure sets an error banner and does not open the picker", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("providers.list", () => PROVIDERS_RES);
		client.on("models.list", () => {
			throw new Error("route unreachable");
		});
		await submitInput(ctx, "/models");
		expect(state.modelPicker ?? null).toBeNull();
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("route unreachable");
	});

	test("/model and /model <id> keep the prompt-bar model badge in sync", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("model.get", () => ({
			provider: "openai",
			model: "gpt-4o",
			baseUrl: "https://api.openai.com/v1",
			source: "config",
		}));
		client.on("models.list", () => ({ models: ["gpt-4o"], source: "live" }));
		await submitInput(ctx, "/model");
		expect(state.modelInfo).toMatchObject({ provider: "openai", model: "gpt-4o" });

		client.on("model.set", () => ({ provider: "anthropic", model: "claude-x", baseUrl: "https://api.anthropic.com" }));
		await submitInput(ctx, "/model claude-x");
		expect(state.modelInfo).toMatchObject({ provider: "anthropic", model: "claude-x" });
	});

	test("selectModelFromPicker sends {model} on the active provider and {model,provider} across providers", async () => {
		const { ctx, state, client } = makeCtx();
		applyModelInfo(state, { provider: "openai", model: "gpt-4o" });
		client.on("model.set", (p) => ({ provider: p.provider ?? "openai", model: p.model }));
		expect(await selectModelFromPicker(ctx, { provider: "openai", model: "gpt-4o-mini" })).toBe(true);
		expect(client.calls[0]).toEqual({ method: "model.set", params: { model: "gpt-4o-mini" } });
		expect(state.modelInfo).toMatchObject({ provider: "openai", model: "gpt-4o-mini" });
		expect(state.banner?.text).toContain("model set to gpt-4o-mini");

		expect(await selectModelFromPicker(ctx, { provider: "anthropic", model: "claude-opus-4" })).toBe(true);
		expect(client.calls[1]).toEqual({
			method: "model.set",
			params: { model: "claude-opus-4", provider: "anthropic" },
		});
		expect(state.modelInfo).toMatchObject({ provider: "anthropic", model: "claude-opus-4" });
		expect(state.banner?.text).toContain("model set to claude-opus-4 · anthropic");
	});

	test("selectModelFromPicker surfaces RPC errors and keeps the previous badge", async () => {
		const { ctx, state, client } = makeCtx();
		applyModelInfo(state, { provider: "openai", model: "gpt-4o" });
		client.on("model.set", () => {
			throw new Error("provider offline");
		});
		expect(await selectModelFromPicker(ctx, { provider: "anthropic", model: "claude-x" })).toBe(false);
		expect(state.modelInfo).toMatchObject({ provider: "openai", model: "gpt-4o" });
		expect(state.banner?.level).toBe("error");
		expect(state.banner?.text).toContain("provider offline");
	});

	test("refreshModelInfo fetches model.get, updates the badge and requests one redraw", async () => {
		const { ctx, state, client } = makeCtx();
		let redraws = 0;
		ctx.requestRedraw = () => {
			redraws++;
		};
		client.on("model.get", () => ({ provider: "openai", model: "gpt-4o", source: "config" }));
		expect(await refreshModelInfo(ctx)).toBe(true);
		expect(state.modelInfo).toMatchObject({ provider: "openai", model: "gpt-4o", source: "config" });
		expect(redraws).toBe(1);
		// unchanged answer is a no-op
		expect(await refreshModelInfo(ctx)).toBe(false);
		expect(redraws).toBe(1);
	});
});

/** Local alias to avoid adding another top-level import in the giant tui test. */
function selectedModelItemForTest(picker: any) {
	const q = String(picker?.query ?? "").toLowerCase();
	const terms = q.split(/\s+/).filter(Boolean);
	const visible = (picker?.items ?? []).filter((it: any) =>
		terms.every((t: string) => `${it.provider} ${it.label ?? ""} ${it.model}`.toLowerCase().includes(t)),
	);
	const idx = Math.max(0, Math.min(visible.length - 1, Math.trunc(Number(picker?.selected) || 0)));
	return visible[idx] ?? null;
}

// ---------------------------------------------------------------------------
// Paste compression + [Pasted image] tokens in the prompt composer
// ---------------------------------------------------------------------------

describe("composer paste compression and image tokens", () => {
	test("a long pasted text block collapses to [Pasted text ~N lines] and expands on submit", async () => {
		const { ctx, state, client } = makeCtx();
		client.on("session.prompt", () => ({ ok: true }));
		const raw = "line one\nline two\nline three\nline four";
		expect(insertPastedText(state, raw)).toBe(true);
		expect(state.input).toBe("[Pasted text ~4 lines]");
		expect(state.pastedTexts).toEqual([
			{ token: "[Pasted text ~4 lines]", text: raw, lines: 4 },
		]);
		// Add typed text around the token; the visible composer stays a single line.
		state.input = `summarize ${state.input} please`;
		expect(state.input).not.toContain("line four");
		await submitInput(ctx, state.input);
		expect(client.calls).toEqual([
			{
				method: "session.prompt",
				params: {
					sessionId: "s1",
					text: `summarize ${raw} please`,
					displayText: "summarize [Pasted text ~4 lines] please",
				},
			},
		]);
		expect(state.pastedTexts).toEqual([]);
		expect(state.input).toBe("");
	});

	test("short pastes keep the flattened plain-text behaviour and create no token", () => {
		const { state } = makeCtx();
		expect(insertPastedText(state, "hello\nworld")).toBe(true);
		expect(state.input).toBe("hello world");
		expect(state.pastedTexts ?? []).toEqual([]);
		// long single-line paste estimates wrapped lines
		expect(insertPastedText(state, "x".repeat(320))).toBe(true);
		expect(state.input).toContain("[Pasted text ~");
	});

	test("Ctrl+V long clipboard text produces a token and submits expanded", async () => {
		const img = makeImageDir();
		const { state, ctx, client } = makeImageCtx(img.dir);
		const long = Array.from({ length: 5 }, (_, i) => `row ${i + 1}`).join("\n");
		const ok = await pasteClipboard(state, {
			now: () => 5000,
			readImage: async () => ({ ok: false as const, error: "no image" }),
			readText: async () => long,
		});
		expect(ok).toBe(true);
		expect(state.input).toBe("[Pasted text ~5 lines]");
		expect(state.pastedTexts?.[0]?.text).toBe(long);
		expect(state.banner ?? null).toBeNull();
		client.on("session.prompt", () => ({ ok: true }));
		await submitInput(ctx, state.input);
		expect(client.calls.at(-1)?.params).toEqual({
			sessionId: "s1",
			text: long,
			displayText: "[Pasted text ~5 lines]",
		});
	});

	test("pasted images become inline [Pasted image] tokens and ride as params.images", async () => {
		const img = makeImageDir();
		const { state, ctx, client } = makeImageCtx(img.dir);
		client.on("session.prompt", () => ({ ok: true }));
		state.input = "look at ";
		expect(queueImageAttachment(state, img.png, 5000)).toBe(true);
		expect(state.input).toBe("look at [Pasted image]");
		expect(state.attachments).toEqual([img.png]);
		// duplicate path adds no second token
		expect(queueImageAttachment(state, img.png, 5000)).toBe(true);
		expect(state.input).toBe("look at [Pasted image]");
		expect(queueImageAttachment(state, img.jpg, 5000)).toBe(true);
		expect(state.input).toBe("look at [Pasted image] [Pasted image]");
		await submitInput(ctx, state.input);
		expect(client.calls).toEqual([
			{
				method: "session.prompt",
				params: { sessionId: "s1", text: "look at", images: [img.png, img.jpg] },
			},
		]);
		expect(state.input).toBe("");
		expect(state.attachments ?? []).toEqual([]);
	});

	test("an inline [Pasted image] token follows the caret insertion rules", () => {
		const img = makeImageDir();
		const { state } = makeImageCtx(img.dir);
		state.input = "describe this";
		state.inputCursor = 8; // after "describe"
		queueImageAttachment(state, img.png, 5000);
		expect(state.input).toBe("describe [Pasted image] this");
		expect(state.attachments).toEqual([img.png]);
		expect(inputCaretIndex(state)).toBe(8 + "[Pasted image]".length + 1);
	});

	test("an image-only token prompt sends empty text plus images", async () => {
		const img = makeImageDir();
		const { state, ctx, client } = makeImageCtx(img.dir);
		client.on("session.prompt", () => ({ ok: true }));
		queueImageAttachment(state, img.png, 5000);
		expect(state.input).toBe("[Pasted image]");
		await submitInput(ctx, state.input);
		expect(client.calls).toEqual([
			{ method: "session.prompt", params: { sessionId: "s1", text: "", images: [img.png] } },
		]);
	});

	test("/image queues inline tokens; /image clear and rm keep the composer in sync", async () => {
		const img = makeImageDir();
		const { state, ctx } = makeImageCtx(img.dir);
		await dispatchSlashCommand(ctx, `/image ${img.png}`);
		expect(state.input).toBe("[Pasted image]");
		await dispatchSlashCommand(ctx, `/image ${img.jpg}`);
		expect(state.input).toBe("[Pasted image] [Pasted image]");
		await dispatchSlashCommand(ctx, "/image rm one.png");
		expect(state.attachments).toEqual([img.jpg]);
		expect(state.input).toBe("[Pasted image]");
		await dispatchSlashCommand(ctx, "/image clear");
		expect(state.attachments ?? []).toEqual([]);
		expect(state.input).toBe("");
	});

	test("clearComposer also drops compressed paste entries", () => {
		const { state } = makeCtx();
		insertPastedText(state, "a\nb\nc\nd");
		expect(state.pastedTexts?.length).toBe(1);
		expect(clearComposer(state)).toBe(true);
		expect(state.input).toBe("");
		expect(state.pastedTexts ?? []).toEqual([]);
	});
});

// Silence unused import lint in editors (LogEntry used in type annotations above).
const _typeCheck: LogEntry | null = null;
void _typeCheck;
