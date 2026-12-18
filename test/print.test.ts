import { describe, expect, test } from "bun:test";
import { runPrint } from "../src/print";
import type { RpcClient } from "../src/protocol";
import type { AgentSnapshot, SessionSnapshot } from "../src/types";

type Event = { event: string; sessionId?: string; data: any };

class FakeClient {
	calls: Array<{ method: string; params: any }> = [];
	listeners = new Set<(ev: Event) => void>();
	snapshot: SessionSnapshot | null = null;
	handlers: Record<string, (params: any) => any> = {};

	async call(method: string, params?: any): Promise<any> {
		this.calls.push({ method, params });
		const handler = this.handlers[method];
		if (handler) return await handler(params);
		if (method === "session.attach") return this.snapshot;
		if (method === "session.prompt") return { ok: true };
		return undefined;
	}

	onEvent(cb: (ev: Event) => void): () => void {
		this.listeners.add(cb);
		return () => this.listeners.delete(cb);
	}

	emit(ev: Event): void {
		for (const cb of [...this.listeners]) cb(ev);
	}

	asClient(): RpcClient {
		return this as unknown as RpcClient;
	}
}

function agent(partial: Partial<AgentSnapshot> & { id: string; status: AgentSnapshot["status"] }): AgentSnapshot {
	const now = Date.now();
	return {
		sessionId: "s1",
		name: partial.id,
		layer: 0,
		parentId: null,
		cwd: "/tmp",
		task: "",
		context: null,
		createdAt: now,
		updatedAt: now,
		completedAt: null,
		result: null,
		error: null,
		runs: 0,
		turns: 0,
		inboxCount: 0,
		...partial,
	} as AgentSnapshot;
}

function makeSnapshot(agents: AgentSnapshot[]): SessionSnapshot {
	const now = Date.now();
	return {
		session: {
			id: "s1",
			title: "test",
			cwd: "/tmp",
			createdAt: now,
			updatedAt: now,
			rootAgentId: "to",
		},
		agents,
		logs: {},
		wire: [],
		maxAgents: 20,
		slots: { running: 0, max: 20, queued: 0, totalAgents: agents.length, sessions: 1 },
	};
}

function capture() {
	let out = "";
	let err = "";
	return {
		stdout: { write: (s: string) => ((out += s), true) },
		stderr: { write: (s: string) => ((err += s), true) },
		get out() {
			return out;
		},
		get err() {
			return err;
		},
	};
}

const optsBase = { sessionId: "s1", rootAgentId: "to", text: "hello" };

describe("runPrint", () => {
	test("streams TO deltas to stdout, tool calls to stderr, ignores assistant log duplicate", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => {
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "running" }) } });
			c.emit({ event: "agent.delta", sessionId: "s1", data: { agentId: "to", kind: "reasoning", text: "think" } });
			c.emit({ event: "agent.delta", sessionId: "s1", data: { agentId: "to", kind: "content", text: "Hello " } });
			c.emit({ event: "agent.delta", sessionId: "s1", data: { agentId: "to", kind: "content", text: "world" } });
			c.emit({ event: "agent.delta_end", sessionId: "s1", data: { agentId: "to" } });
			c.emit({
				event: "agent.log",
				sessionId: "s1",
				data: {
					agentId: "to",
					entry: { id: "e1", ts: 1, type: "tool_call", name: "read", args: '{"path":"x"}' },
				},
			});
			c.emit({
				event: "agent.log",
				sessionId: "s1",
				data: {
					agentId: "to",
					entry: { id: "e2", ts: 2, type: "tool_result", name: "read", text: "ok", ok: true },
				},
			});
			c.emit({
				event: "agent.log",
				sessionId: "s1",
				data: {
					agentId: "to",
					entry: { id: "e3", ts: 3, type: "assistant", text: "Hello world" },
				},
			});
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "idle" }) } });
			return { ok: true };
		};

		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});

		expect(code).toBe(0);
		expect(cap.out).toBe("Hello world\n");
		expect(cap.err).toContain("[tool] read");
		expect(cap.err).toContain('{"path":"x"}');
		expect(cap.err).not.toContain("think");
		expect(cap.err).not.toContain("assistant");
		// unsubscribe happened
		expect(c.listeners.size).toBe(0);
	});

	test("falls back to assistant log when no deltas were received", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => {
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "running" }) } });
			c.emit({
				event: "agent.log",
				sessionId: "s1",
				data: { agentId: "to", entry: { id: "a1", ts: 1, type: "assistant", text: "Fallback answer" } },
			});
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "idle" }) } });
			return { ok: true };
		};

		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});

		expect(code).toBe(0);
		expect(cap.out).toBe("Fallback answer\n");
	});

	test("ignores other sessions and prints other-agent activity when waitAgents is set", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.snapshot = makeSnapshot([
			agent({ id: "to", status: "idle" }),
			agent({ id: "w1", name: "worker", layer: 1, parentId: "to", status: "idle" }),
		]);
		c.handlers["session.prompt"] = () => {
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "running" }) } });
			c.emit({
				event: "agent.delta",
				sessionId: "s2",
				data: { agentId: "to", kind: "content", text: "WRONG SESSION" },
			});
			c.emit({
				event: "agent.log",
				sessionId: "s1",
				data: { agentId: "to", entry: { id: "a1", ts: 1, type: "assistant", text: "TO done" } },
			});
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "idle" }) } });
			c.emit({
				event: "agent.update",
				sessionId: "s1",
				data: { agent: agent({ id: "w1", name: "worker", layer: 1, parentId: "to", status: "running" }) },
			});
			setTimeout(() => {
				c.emit({
					event: "agent.update",
					sessionId: "s1",
					data: { agent: agent({ id: "w1", name: "worker", layer: 1, parentId: "to", status: "idle" }) },
				});
			}, 25);
			return { ok: true };
		};

		const code = await runPrint(c.asClient(), {
			...optsBase,
			waitAgents: true,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});

		expect(code).toBe(0);
		expect(cap.out).toBe("TO done\n");
		expect(cap.out).not.toContain("WRONG SESSION");
		expect(cap.err).toContain("worker L1");
		expect(cap.err).toContain("running");
		expect(cap.err).toContain("idle");
	});

	test("returns 1 on prompt error", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => {
			throw new Error("boom");
		};
		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});
		expect(code).toBe(1);
		expect(cap.err).toContain("boom");
		expect(cap.out).toBe("");
	});

	test("returns 1 when prompt returns ok:false", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => ({ ok: false, error: "no provider" });
		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});
		expect(code).toBe(1);
		expect(cap.err).toContain("no provider");
	});

	test("times out and returns 1", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => {
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "running" }) } });
			return { ok: true };
		};
		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 40,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});
		expect(code).toBe(1);
		expect(cap.err).toContain("timed out");
		expect(c.listeners.size).toBe(0);
	});

	test("returns 1 when TO ends in error and prints error", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => {
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "running" }) } });
			c.emit({
				event: "agent.update",
				sessionId: "s1",
				data: { agent: agent({ id: "to", status: "error", error: "model exploded" }) },
			});
			return { ok: true };
		};
		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});
		expect(code).toBe(1);
		expect(cap.err).toContain("model exploded");
	});

	test("returns 1 when TO is cancelled", async () => {
		const c = new FakeClient();
		const cap = capture();
		c.handlers["session.prompt"] = () => {
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "running" }) } });
			c.emit({ event: "agent.update", sessionId: "s1", data: { agent: agent({ id: "to", status: "cancelled" }) } });
			return { ok: true };
		};
		const code = await runPrint(c.asClient(), {
			...optsBase,
			timeoutMs: 1000,
			stdout: cap.stdout,
			stderr: cap.stderr,
		});
		expect(code).toBe(1);
		expect(cap.err).toContain("cancelled");
	});
});
