import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { VERSION } from "../src/version";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPaths } from "../src/config";
import { startDaemon, type DaemonHandle, type DaemonOptions } from "../src/daemon";
import { readEndpointFile, useTcpTransport } from "../src/endpoint";
import { RpcClient } from "../src/protocol";
import { InceptionRuntime } from "../src/runtime";
import type {
	ChatFn,
	ChatOptions,
	ChatResult,
	RuntimeEvent,
	SessionSnapshot,
	SessionSummary,
	SlotsInfo,
} from "../src/types";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 2000, label = "condition"): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for ${label}`);
		}
		await sleep(5);
	}
}

const ENV_KEYS = [
	"INCEPTION_HOME",
	"INCEPTION_BASE_URL",
	"INCEPTION_API_KEY",
	"INCEPTION_MODEL",
	"INCEPTION_MAX_AGENTS",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

let tempHome = "";
let runtime: InceptionRuntime;
let handle: DaemonHandle | null = null;
let client: RpcClient | null = null;
let socketPath = "";
let pidFile = "";
let endpointFile = "";
let chatState: { slow: boolean };

async function startTestDaemon(extra: Partial<DaemonOptions> = {}): Promise<DaemonHandle> {
	const transport = useTcpTransport() ? { tcp: { port: 0 } } : { socketPath };
	handle = await startDaemon({ runtime, ...transport, ...extra });
	return handle;
}

async function connectClient(): Promise<RpcClient> {
	if (useTcpTransport()) {
		client = await RpcClient.connect(handle!.server.address(), 2000);
	} else {
		client = await RpcClient.connect(socketPath, 2000);
	}
	return client;
}

/** Transport-agnostic assertions that the daemon's runtime files are present. */
function expectRunningFiles(): void {
	expect(existsSync(pidFile)).toBe(true);
	expect(existsSync(endpointFile)).toBe(true);
	if (!useTcpTransport()) {
		expect(existsSync(socketPath)).toBe(true);
	}
}

/** Transport-agnostic assertions that the daemon removed its runtime files. */
function isCleanedUp(): boolean {
	return (
		!existsSync(pidFile) &&
		!existsSync(endpointFile) &&
		(useTcpTransport() || !existsSync(socketPath))
	);
}

beforeEach(() => {
	tempHome = mkdtempSync(join(tmpdir(), "inc-daemon-"));
	process.env.INCEPTION_HOME = tempHome;
	process.env.INCEPTION_BASE_URL = "http://127.0.0.1:9/v1";
	process.env.INCEPTION_API_KEY = "test-key";
	process.env.INCEPTION_MODEL = "test-model";
	delete process.env.INCEPTION_MAX_AGENTS;

	chatState = { slow: false };
	const chatFn: ChatFn = async (opts: ChatOptions): Promise<ChatResult> => {
		if (chatState.slow) {
			await new Promise<void>((_resolve, reject) => {
				const onAbort = () => {
					const err = new Error("aborted");
					err.name = "AbortError";
					reject(err);
				};
				if (opts.signal?.aborted) {
					onAbort();
					return;
				}
				opts.signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		const text = "Hello from fake";
		opts.onContent?.(text);
		return { content: text, reasoning: "", toolCalls: [], finishReason: "stop" };
	};

	runtime = new InceptionRuntime({ chatFn, home: tempHome, persist: false });
	socketPath = join(tempHome, "daemon.sock");
	pidFile = getPaths().pidFile;
	endpointFile = getPaths().endpointFile;
});

afterEach(async () => {
	try {
		client?.close();
	} catch {
		// ignore
	}
	client = null;
	if (handle) {
		try {
			await handle.stop();
		} catch {
			// ignore cleanup errors
		}
		handle = null;
	}
	try {
		rmSync(tempHome, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 50,
		});
	} catch {
		// ignore
	}
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("daemon RPC", () => {
	test("ping returns ok, version, pid, maxAgents and slots; pid file is written", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const res = await c.call<any>("ping", undefined, 2000);
		expect(res).toEqual({
			ok: true,
			version: VERSION,
			pid: process.pid,
			maxAgents: 20,
			slots: { running: 0, max: 20, queued: 0, totalAgents: 0, sessions: 0 },
		});

		expectRunningFiles();
		const ep = readEndpointFile();
		expect(ep).not.toBeNull();
		expect(ep?.transport).toBe(useTcpTransport() ? "tcp" : "unix");
		expect(ep?.pid).toBe(process.pid);
		if (useTcpTransport()) {
			expect(ep?.port).toBeGreaterThan(0);
			expect(typeof ep?.token).toBe("string");
		}
		expect(readFileSync(pidFile, "utf8").trim()).toBe(String(process.pid));
	});

	test("returns readable RPC errors for bad methods and parameters", async () => {
		await startTestDaemon();
		const c = await connectClient();

		await expect(c.call("no.such.method", undefined, 2000)).rejects.toThrow(
			"Unknown RPC method: no.such.method",
		);
		await expect(c.call("session.attach", {}, 2000)).rejects.toThrow(
			"session.attach requires a 'sessionId' parameter",
		);
		await expect(c.call("session.attach", { sessionId: "missing" }, 2000)).rejects.toThrow(
			"Session not found: missing",
		);
		await expect(c.call("session.prompt", { sessionId: "s1" }, 2000)).rejects.toThrow(
			"session.prompt requires a string 'text' parameter",
		);
		// agent.cancel with NO target now defaults to "me" (the running TO).
		// An explicit empty target is what still trips the parameter guard.
		await expect(c.call("agent.cancel", { sessionId: "s1", target: "" }, 2000)).rejects.toThrow(
			"agent.cancel requires a 'target' parameter",
		);
		await expect(c.call("maxagents.set", {}, 2000)).rejects.toThrow(
			"maxagents.set requires a non-negative integer 'max' parameter",
		);
		await expect(c.call("maxagents.set", { max: -1 }, 2000)).rejects.toThrow(
			"maxagents.set requires a non-negative integer 'max' parameter",
		);
		await expect(c.call("maxagents.set", { max: 1.5 }, 2000)).rejects.toThrow(
			"maxagents.set requires a non-negative integer 'max' parameter",
		);
		await expect(c.call("maxagents.set", { max: "abc" }, 2000)).rejects.toThrow(
			"maxagents.set requires a non-negative integer 'max' parameter",
		);
		await expect(c.call("maxagents.set", { max: "" }, 2000)).rejects.toThrow(
			"maxagents.set requires a non-negative integer 'max' parameter",
		);

		// Runtime-level failures are returned as result objects (callers check `.ok`).
		const missingPrompt = await c.call<any>(
			"session.prompt",
			{ sessionId: "missing", text: "hi" },
			2000,
		);
		expect(missingPrompt).toEqual({ ok: false, error: "Session not found" });

		const missingCancel = await c.call<any>(
			"agent.cancel",
			{ sessionId: "missing", target: "TO" },
			2000,
		);
		expect(missingCancel).toEqual({ ok: false, error: "Session not found" });
	});

	test("session.create, attach, list, maxagents.get/set and session.delete", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>(
			"session.create",
			{ cwd: tempHome, title: "QA session" },
			2000,
		);
		expect(snap.session.title).toBe("QA session");
		expect(snap.session.cwd).toBe(tempHome);
		expect(snap.agents.length).toBe(1);
		expect(snap.agents[0].name).toBe("TO");
		expect(snap.agents[0].layer).toBe(0);
		const sid = snap.session.id;

		const attached = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		expect(attached.session.id).toBe(sid);
		expect(attached.agents.map((a) => a.id)).toEqual([snap.session.rootAgentId]);
		expect(attached.maxAgents).toBe(20);

		// cli.ts / tui.ts expect { sessions, maxAgents, slots } from session.list.
		const listRes = await c.call<{
			sessions: SessionSummary[];
			maxAgents: number;
			slots: SlotsInfo;
		}>("session.list", undefined, 2000);
		expect(Array.isArray(listRes.sessions)).toBe(true);
		expect(listRes.sessions.length).toBe(1);
		expect(listRes.sessions[0].session.id).toBe(sid);
		expect(listRes.sessions[0].agentCount).toBe(1);
		expect(listRes.maxAgents).toBe(20);
		expect(listRes.slots).toEqual({
			running: 0,
			max: 20,
			queued: 0,
			totalAgents: 1,
			sessions: 1,
		});

		const got = await c.call<{ max: number; slots: SlotsInfo }>("maxagents.get", undefined, 2000);
		expect(got.max).toBe(20);
		expect(got.slots.max).toBe(20);
		expect(got.slots.sessions).toBe(1);

		const set = await c.call<{ max: number; slots: SlotsInfo }>(
			"maxagents.set",
			{ max: 3 },
			2000,
		);
		expect(set.max).toBe(3);
		expect(set.slots.max).toBe(3);
		expect(runtime.getMaxAgents()).toBe(3);
		const gotAfter = await c.call<{ max: number; slots: SlotsInfo }>(
			"maxagents.get",
			undefined,
			2000,
		);
		expect(gotAfter.max).toBe(3);
		expect(gotAfter.slots.max).toBe(3);

		const del = await c.call("session.delete", { sessionId: sid }, 2000);
		expect(del).toEqual({ ok: true });
		await expect(c.call("session.attach", { sessionId: sid }, 2000)).rejects.toThrow(
			`Session not found: ${sid}`,
		);
		const delAgain = await c.call<any>("session.delete", { sessionId: sid }, 2000);
		expect(delAgain).toEqual({ ok: false, error: "Session not found" });

		const listAfter = await c.call<{
			sessions: SessionSummary[];
			maxAgents: number;
			slots: SlotsInfo;
		}>("session.list", undefined, 2000);
		expect(listAfter.sessions.length).toBe(0);
		expect(listAfter.slots.totalAgents).toBe(0);
		expect(listAfter.slots.sessions).toBe(0);
		expect(listAfter.maxAgents).toBe(3);
	});

	test("session.prompt runs the fake chat and broadcasts deltas/assistant/idle events", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>("session.create", { cwd: tempHome }, 2000);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		const events: RuntimeEvent[] = [];
		const unsub = c.onEvent((ev) => {
			events.push({ event: ev.event, sessionId: ev.sessionId, data: ev.data } as RuntimeEvent);
		});

		const res = await c.call<any>("session.prompt", { sessionId: sid, text: "say hello" }, 2000);
		expect(res).toEqual({ ok: true });

		const assistantLogs = () =>
			events.filter(
				(e: any) =>
					e.event === "agent.log" &&
					e.sessionId === sid &&
					e.data?.agentId === rootId &&
					e.data?.entry?.type === "assistant",
			);
		const idleUpdates = () =>
			events.filter(
				(e: any) =>
					e.event === "agent.update" &&
					e.sessionId === sid &&
					e.data?.agent?.id === rootId &&
					e.data?.agent?.status === "idle",
			);

		await waitFor(
			() => assistantLogs().length > 0 && idleUpdates().length > 0,
			2000,
			"fake assistant response events",
		);

		const content = events
			.filter(
				(e: any) =>
					e.event === "agent.delta" &&
					e.sessionId === sid &&
					e.data?.agentId === rootId &&
					e.data?.kind === "content",
			)
			.map((e: any) => e.data.text)
			.join("");
		expect(content).toBe("Hello from fake");
		expect((assistantLogs()[0] as any).data.entry.text).toBe("Hello from fake");
		expect(
			events.some(
				(e: any) =>
					e.event === "agent.log" &&
					e.data?.agentId === rootId &&
					e.data?.entry?.type === "user" &&
					e.data.entry.text === "say hello",
			),
		).toBe(true);

		const after = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		const root = after.agents.find((a) => a.id === rootId)!;
		expect(root.status).toBe("idle");
		expect(root.result).toBe("Hello from fake");
		expect(root.turns).toBe(1);
		// First user message retitles a "New session".
		expect(after.session.title).toBe("say hello");

		unsub();
	});

	test("session.prompt forwards 'images' to the runtime (and rejects bad image paths)", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>("session.create", { cwd: tempHome }, 2000);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		// A real 1x1 PNG in the session cwd (relative paths resolve against it).
		const imgPath = join(tempHome, "pixel.png");
		const pngB64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		writeFileSync(imgPath, Buffer.from(pngB64, "base64"));

		const res = await c.call<any>(
			"session.prompt",
			{ sessionId: sid, text: "look at this", images: ["pixel.png"] },
			2000,
		);
		expect(res).toEqual({ ok: true });

		const after = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		const userLogs = (after.logs[rootId] ?? []).filter((l) => l.type === "user");
		expect(userLogs.length).toBe(1);
		expect(userLogs[0].text).toBe("look at this");
		// The runtime resolves the path and records the image on the user log entry.
		expect(userLogs[0].images).toEqual([imgPath]);

		// An image-only prompt (no `text`) is forwarded instead of rejected.
		const imgOnly = await c.call<any>(
			"session.prompt",
			{ sessionId: sid, images: [imgPath] },
			2000,
		);
		expect(imgOnly).toEqual({ ok: true });
		const afterImgOnly = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		const userLogs2 = (afterImgOnly.logs[rootId] ?? []).filter((l) => l.type === "user");
		expect(userLogs2.length).toBe(2);
		expect(userLogs2[1].text).toBe("");
		expect(userLogs2[1].images).toEqual([imgPath]);

		// Missing both text and images is still rejected by the daemon guard.
		await expect(c.call("session.prompt", { sessionId: sid }, 2000)).rejects.toThrow(
			"session.prompt requires a string 'text' parameter",
		);

		// Invalid image paths surface the runtime's own error as { ok: false, error }.
		const notFound = await c.call<any>(
			"session.prompt",
			{ sessionId: sid, text: "nope", images: ["definitely-missing.png"] },
			2000,
		);
		expect(notFound).toEqual({ ok: false, error: "Image not found: definitely-missing.png" });

		const badType = await c.call<any>(
			"session.prompt",
			{ sessionId: sid, text: "nope", images: ["notes.txt"] },
			2000,
		);
		expect(badType.ok).toBe(false);
		expect(String(badType.error)).toContain("Unsupported image type");
	});

	test("agent.cancel interrupts a running TO and returns its name", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>("session.create", { cwd: tempHome }, 2000);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		const events: any[] = [];
		const unsub = c.onEvent((ev) => events.push(ev));

		chatState.slow = true;
		const res = await c.call<any>(
			"session.prompt",
			{ sessionId: sid, text: "slow task" },
			2000,
		);
		expect(res).toEqual({ ok: true });

		await waitFor(
			() =>
				events.some(
					(e) =>
						e.event === "agent.update" &&
						e.data?.agent?.id === rootId &&
						e.data?.agent?.status === "running",
				),
			2000,
			"TO running",
		);

		const cancelRes = await c.call<any>("agent.cancel", { sessionId: sid, target: "TO" }, 2000);
		expect(cancelRes).toEqual({ ok: true, cancelled: ["TO"] });

		await waitFor(
			() =>
				events.some(
					(e) =>
						e.event === "agent.update" &&
						e.data?.agent?.id === rootId &&
						e.data?.agent?.status === "idle",
				),
			2000,
			"TO idle after cancel",
		);

		const after = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		const root = after.agents.find((a) => a.id === rootId)!;
		expect(root.status).toBe("idle");
		expect(after.slots.running).toBe(0);
		expect(
			events.some(
				(e) =>
					e.event === "agent.log" &&
					e.data?.agentId === rootId &&
					e.data?.entry?.type === "info" &&
					/interrupt/i.test(e.data.entry.text),
			),
		).toBe(true);

		const missing = await c.call<any>(
			"agent.cancel",
			{ sessionId: sid, target: "nonexistent" },
			2000,
		);
		expect(missing).toEqual({ ok: false, error: 'Agent "nonexistent" not found in this session' });

		unsub();
	});

	test("agent.cancel with no target interrupts the running TO (double-Esc contract)", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>("session.create", { cwd: tempHome }, 2000);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		const events: any[] = [];
		const unsub = c.onEvent((ev) => events.push(ev));

		chatState.slow = true;
		const res = await c.call<any>("session.prompt", { sessionId: sid, text: "slow task" }, 2000);
		expect(res).toEqual({ ok: true });

		await waitFor(
			() =>
				events.some(
					(e) =>
						e.event === "agent.update" &&
						e.data?.agent?.id === rootId &&
						e.data?.agent?.status === "running",
				),
			2000,
			"TO running",
		);

		// The double-Esc interrupt sends `agent.cancel` with { sessionId } only.
		// The daemon defaults the target to the "me" sentinel, which the runtime
		// maps to the session's root agent.
		const cancelRes = await c.call<any>("agent.cancel", { sessionId: sid }, 2000);
		expect(cancelRes).toEqual({ ok: true, cancelled: ["TO"] });

		await waitFor(
			() =>
				events.some(
					(e) =>
						e.event === "agent.update" &&
						e.data?.agent?.id === rootId &&
						e.data?.agent?.status === "idle",
				),
			2000,
			"TO idle after no-target cancel",
		);

		const after = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		const root = after.agents.find((a) => a.id === rootId)!;
		expect(root.status).toBe("idle");
		expect(after.slots.running).toBe(0);

		unsub();
	});

	test("wire.clear empties the session round table over RPC and reports the cleared count", async () => {
		// This test needs real wire traffic, so it runs the daemon against a
		// local runtime whose fake chat can spawn a child and let it finish
		// (a completed child auto-notifies its parent => a wire message).
		let seq = 0;
		let toSpawned = false;
		const wireChatFn: ChatFn = async (opts: ChatOptions): Promise<ChatResult> => {
			const sys = String(
				(opts.messages.find((m) => m.role === "system") as { content?: string } | undefined)?.content ?? "",
			);
			const m = /^You are (.+?) \((A\d+)\),/m.exec(sys);
			const agentName = m?.[1] ?? "unknown";
			const text = opts.messages
				.filter((msg) => msg.role === "user")
				.map((msg) => String((msg as { content?: string }).content ?? ""))
				.join("\n");
			if (agentName === "TO") {
				if (!toSpawned && text.includes("MAKE_WIRE")) {
					toSpawned = true;
					return {
						content: "",
						reasoning: "",
						finishReason: "tool_calls",
						toolCalls: [
							{
								id: `call_${++seq}`,
								type: "function",
								function: {
									name: "spawn_agent",
									arguments: JSON.stringify({ name: "peer", task: "peer task" }),
								},
							},
						],
					};
				}
				return { content: "", reasoning: "", toolCalls: [], finishReason: "stop" };
			}
			// The child finishes with text, which auto-notifies TO => 1 wire message.
			return { content: "PEER_DONE", reasoning: "", toolCalls: [], finishReason: "stop" };
		};

		runtime = new InceptionRuntime({ chatFn: wireChatFn, home: tempHome, persist: false });
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>(
			"session.create",
			{ cwd: tempHome, title: "cleanup session" },
			2000,
		);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		const events: any[] = [];
		const unsub = c.onEvent((ev) => events.push(ev));

		// Missing sessionId is a parameter error (same style as the other RPCs).
		await expect(c.call("wire.clear", {}, 2000)).rejects.toThrow(
			"wire.clear requires a 'sessionId' parameter",
		);

		// Unknown session => reported, not thrown.
		const unknown = await c.call<any>("wire.clear", { sessionId: "missing" }, 2000);
		expect(unknown).toEqual({ ok: false, cleared: 0 });

		// An empty wire clears to zero.
		const emptyRes = await c.call<any>("wire.clear", { sessionId: sid }, 2000);
		expect(emptyRes).toEqual({ ok: true, cleared: 0 });

		// Drive a real round-trip so the wire is non-empty.
		const prompt = await c.call<any>("session.prompt", { sessionId: sid, text: "MAKE_WIRE" }, 2000);
		expect(prompt).toEqual({ ok: true });

		let wireBefore = 0;
		for (let i = 0; i < 150; i++) {
			const attached = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
			wireBefore = attached.wire.length;
			if (wireBefore > 0) break;
			await sleep(20);
		}
		expect(wireBefore).toBeGreaterThan(0);

		const clearRes = await c.call<any>("wire.clear", { sessionId: sid }, 2000);
		expect(clearRes).toEqual({ ok: true, cleared: wireBefore });

		// A following attach reports an empty wire.
		const afterClear = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		expect(afterClear.wire).toEqual([]);

		// A second clear is a harmless no-op.
		const again = await c.call<any>("wire.clear", { sessionId: sid }, 2000);
		expect(again).toEqual({ ok: true, cleared: 0 });

		// Only the wire was cleared: session, agents and logs survive.
		expect(afterClear.session.id).toBe(sid);
		expect(afterClear.agents.some((a) => a.id === rootId)).toBe(true);
		expect(afterClear.agents.some((a) => a.name === "peer")).toBe(true);
		expect((afterClear.logs[rootId] ?? []).length).toBeGreaterThan(0);

		// Clients are told to refresh.
		expect(events.some((e) => e.event === "notice" && e.sessionId === sid && /cleared/i.test(e.data?.text ?? ""))).toBe(
			true,
		);

		unsub();
	});

	test("context.get and agent.compact answer over RPC (root agent, no-op compact, error shapes)", async () => {
		await startTestDaemon();
		const c = await connectClient();

		const snap = await c.call<SessionSnapshot>("session.create", { cwd: tempHome }, 2000);
		const sid = snap.session.id;
		const rootId = snap.session.rootAgentId;

		// Both RPCs validate sessionId the same way as the rest of the daemon.
		await expect(c.call("context.get", {}, 2000)).rejects.toThrow(
			"context.get requires a 'sessionId' parameter",
		);
		await expect(c.call("agent.compact", {}, 2000)).rejects.toThrow(
			"agent.compact requires a 'sessionId' parameter",
		);

		// Drive one real turn so the root agent has a small (non-empty) history.
		const events: any[] = [];
		const unsub = c.onEvent((ev) => events.push(ev));
		const prompted = await c.call<any>(
			"session.prompt",
			{ sessionId: sid, text: "seed some history" },
			2000,
		);
		expect(prompted).toEqual({ ok: true });
		await waitFor(
			() =>
				events.some(
					(e) =>
						e.event === "agent.update" &&
						e.data?.agent?.id === rootId &&
						e.data?.agent?.status === "idle",
				),
			2000,
			"TO idle after the seed prompt",
		);
		unsub();

		// context.get with no agent ref targets the session's root TO.
		const ctx = await c.call<any>("context.get", { sessionId: sid }, 2000);
		expect(ctx.agent).toBe("TO");
		expect(ctx.agentId).toBe(rootId);
		expect(typeof ctx.tokens).toBe("number");
		expect(ctx.tokens).toBeGreaterThan(0);
		expect(typeof ctx.limit).toBe("number");
		expect(ctx.limit).toBeGreaterThan(0);
		// percent = tokens/limit*100 rounded to one decimal by the runtime.
		expect(ctx.percent).toBe(Math.round((ctx.tokens / ctx.limit) * 1000) / 10);
		expect(ctx.messages).toBeGreaterThanOrEqual(2);
		expect(typeof ctx.threshold).toBe("number");

		// A named ref is resolved case-insensitively to the same agent.
		const byName = await c.call<any>("context.get", { sessionId: sid, agent: "to" }, 2000);
		expect(byName.agentId).toBe(rootId);
		expect(byName.tokens).toBe(ctx.tokens);

		// agent.compact on a small history is a successful no-op (before === after).
		const compacted = await c.call<any>("agent.compact", { sessionId: sid }, 2000);
		expect(compacted.ok).toBe(true);
		expect(compacted.agent).toBe("TO");
		expect(compacted.agentId).toBe(rootId);
		expect(typeof compacted.before).toBe("number");
		expect(compacted.before).toBeGreaterThan(0);
		expect(compacted.after).toBe(compacted.before);
		expect(compacted.messagesBefore).toBe(compacted.messagesAfter);
		expect(compacted.error).toBeUndefined();
		// Same result when the ref is spelled out (tui sends { sessionId, agent }).
		const compactedAgain = await c.call<any>(
			"agent.compact",
			{ sessionId: sid, agent: "TO" },
			2000,
		);
		expect(compactedAgain.ok).toBe(true);
		expect(compactedAgain.agentId).toBe(rootId);
		expect(compactedAgain.before).toBe(compacted.before);
		expect(compactedAgain.after).toBe(compacted.before);

		// Unknown session: context.get throws (RPC error), compactAgent reports ok:false.
		await expect(c.call("context.get", { sessionId: "missing" }, 2000)).rejects.toThrow(
			"Session not found",
		);
		const missingCompact = await c.call<any>(
			"agent.compact",
			{ sessionId: "missing" },
			2000,
		);
		expect(missingCompact).toEqual({
			ok: false,
			agent: "",
			agentId: "",
			before: 0,
			after: 0,
			messagesBefore: 0,
			messagesAfter: 0,
			error: "Session not found",
		});

		// Unknown agent ref: same split — RPC error for context.get, ok:false for compact.
		await expect(
			c.call("context.get", { sessionId: sid, agent: "nobody" }, 2000),
		).rejects.toThrow("Agent not found: nobody");
		const badRef = await c.call<any>(
			"agent.compact",
			{ sessionId: sid, agent: "nobody" },
			2000,
		);
		expect(badRef.ok).toBe(false);
		expect(badRef.error).toBe("Agent not found: nobody");

		// A blank ref is treated as omitted (falls back to the root agent).
		const blankRef = await c.call<any>("context.get", { sessionId: sid, agent: "   " }, 2000);
		expect(blankRef.agentId).toBe(rootId);
		const blankCompact = await c.call<any>(
			"agent.compact",
			{ sessionId: sid, agent: "  " },
			2000,
		);
		expect(blankCompact.ok).toBe(true);
		expect(blankCompact.agentId).toBe(rootId);

		// Nothing was compacted away: the session still has its single agent.
		const after = await c.call<SessionSnapshot>("session.attach", { sessionId: sid }, 2000);
		expect(after.agents.some((a) => a.id === rootId)).toBe(true);
	});
	test("daemon.stop flushes replies, closes cleanly, and removes pid file + socket (double-stop safe)", async () => {
		const sigintBefore = process.listenerCount("SIGINT");
		const sigtermBefore = process.listenerCount("SIGTERM");
		const h = await startTestDaemon();
		expect(process.listenerCount("SIGINT")).toBe(sigintBefore + 1);
		expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore + 1);
		const c = await connectClient();

		expectRunningFiles();

		// Two concurrent stop requests must both receive their reply before the server closes,
		// and must not double-stop or throw.
		const [res1, res2] = await Promise.all([
			c.call<any>("daemon.stop", {}, 3000),
			c.call<any>("daemon.stop", {}, 3000),
		]);
		expect(res1).toEqual({ ok: true });
		expect(res2).toEqual({ ok: true });

		await waitFor(
			isCleanedUp,
			3000,
			"endpoint, socket and pid file cleanup",
		);
		await waitFor(() => !c.connected, 1000, "client disconnect");

		// Idempotent repeated stops resolve without error and remove signal listeners.
		await h.stop();
		await h.stop();
		expect(process.listenerCount("SIGINT")).toBe(sigintBefore);
		expect(process.listenerCount("SIGTERM")).toBe(sigtermBefore);

		await expect(c.call("ping", undefined, 1000)).rejects.toThrow();
	});

	test("idle daemon auto-exits after the idle timeout and cleans up", async () => {
		const h = await startTestDaemon({ idleTimeoutMs: 45, idleCheckIntervalMs: 10 });

		expectRunningFiles();

		await waitFor(
			isCleanedUp,
			2000,
			"idle auto-exit cleanup",
		);
		// stop() after idle auto-exit must be a safe no-op.
		await h.stop();
		await h.stop();
	});
});
