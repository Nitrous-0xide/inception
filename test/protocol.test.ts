import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "bun";
import {
	RpcClient,
	RpcServer,
	type RpcEvent,
	type RpcRequest,
} from "../src/protocol";

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

let counter = 0;
const socketPaths: string[] = [];
const cleanupFns: Array<() => void | Promise<void>> = [];

// Bun has no Unix domain socket support on Windows.
const HAS_UNIX_SOCKETS = process.platform !== "win32";
const unixTest = test.skipIf(!HAS_UNIX_SOCKETS);

function sockPath(): string {
	counter++;
	const p = join(tmpdir(), `inc-${process.pid}-${counter}-${Math.random().toString(36).slice(2, 8)}.sock`);
	socketPaths.push(p);
	return p;
}

function trackServer(server: RpcServer): RpcServer {
	cleanupFns.push(() => server.close());
	return server;
}

function trackClient(client: RpcClient): RpcClient {
	cleanupFns.push(() => client.close());
	return client;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(
	cond: () => boolean,
	timeoutMs = 1000,
	label = "condition",
): Promise<void> {
	const start = Date.now();
	while (!cond()) {
		if (Date.now() - start > timeoutMs) {
			throw new Error(`Timed out waiting for ${label}`);
		}
		await sleep(2);
	}
}

interface RawConn {
	socket: Socket<any>;
	send(data: string | Buffer): void;
	close(): void;
}

/** Minimal raw NDJSON client for testing server-side framing. */
async function rawConnect(
	socketPath: string,
	onMessage: (msg: any) => void,
): Promise<RawConn> {
	let buf: Buffer = Buffer.alloc(0);
	let resolveOpen!: (s: Socket<any>) => void;
	let rejectOpen!: (e: Error) => void;
	const opened = new Promise<Socket<any>>((resolve, reject) => {
		resolveOpen = resolve;
		rejectOpen = reject;
	});

	Bun.connect({
		unix: socketPath,
		socket: {
			open: (s) => resolveOpen(s),
			data: (_s, data) => {
				const chunk =
					typeof data === "string"
						? Buffer.from(data, "utf8")
						: Buffer.from(data.buffer, data.byteOffset, data.byteLength);
				buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
				let idx = buf.indexOf(0x0a);
				while (idx !== -1) {
					const line = buf.subarray(0, idx).toString("utf8").replace(/\r$/, "");
					buf = buf.subarray(idx + 1);
					if (line.trim()) {
						try {
							onMessage(JSON.parse(line));
						} catch {
							// ignore malformed test input
						}
					}
					idx = buf.indexOf(0x0a);
				}
			},
			close: () => {},
			error: () => {},
			connectError: (_s, err) => rejectOpen(err),
		},
	}).catch((err) => rejectOpen(err));

	const socket = await opened;
	return {
		socket,
		send(data) {
			const bufData =
				typeof data === "string" ? Buffer.from(data, "utf8") : data;
			let offset = 0;
			while (offset < bufData.length) {
				const n = socket.write(bufData, offset, bufData.length - offset);
				if (n <= 0) throw new Error("raw socket write failed");
				offset += n;
			}
			socket.flush();
		},
		close() {
			try {
				socket.close();
			} catch {
				// ignore
			}
		},
	};
}

afterEach(async () => {
	while (cleanupFns.length > 0) {
		const fn = cleanupFns.pop()!;
		try {
			await fn();
		} catch {
			// ignore cleanup errors
		}
	}
	for (const p of socketPaths.splice(0)) {
		try {
			unlinkSync(p);
		} catch {
			// ignore
		}
	}
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("protocol", () => {
	unixTest("request/response roundtrip, async handlers, thrown errors, concurrent calls", async () => {
		const path = sockPath();
		const seen: RpcRequest[] = [];

		const server = trackServer(
			new RpcServer({
				socketPath: path,
				onRequest: async (req) => {
					seen.push(req);
					switch (req.method) {
						case "ping":
							return "pong";
						case "echo": {
							await sleep(5);
							return req.params;
						}
						case "add":
							return req.params.a + req.params.b;
						case "void":
							return undefined;
						case "throwSync":
							throw new Error("sync boom");
						case "throwAsync":
							await sleep(2);
							throw new Error("async boom");
						case "throwString":
							throw "plain failure";
						case "slow":
							await sleep(req.params.ms);
							return req.params.tag;
						default:
							throw new Error(`unknown method: ${req.method}`);
					}
				},
			}),
		);
		await server.start();
		expect(existsSync(path)).toBe(true);
		expect(server.clientCount).toBe(0);

		const client = trackClient(await RpcClient.connect(path));
		expect(client.connected).toBe(true);
		expect(server.clientCount).toBe(1);

		expect(await client.call("ping")).toBe("pong");
		expect(await client.call("add", { a: 2, b: 3 })).toBe(5);
		expect(
			await client.call("echo", { text: "héllo 🚀", nested: [1, 2] }),
		).toEqual({ text: "héllo 🚀", nested: [1, 2] });
		expect(await client.call("void")).toBeNull();

		await expect(client.call("throwSync")).rejects.toThrow("sync boom");
		await expect(client.call("throwAsync")).rejects.toThrow("async boom");
		await expect(client.call("unknown")).rejects.toThrow(
			"unknown method: unknown",
		);

		let plainErr = "";
		try {
			await client.call("throwString");
		} catch (err) {
			plainErr = (err as Error).message;
		}
		expect(plainErr).toBe("plain failure");

		// Params omitted when not provided.
		expect(seen.find((r) => r.method === "ping")?.params).toBeUndefined();

		// Concurrent calls: results correlated by id even when out of order.
		const order: string[] = [];
		const [r1, r2, r3] = await Promise.all([
			client.call("slow", { ms: 30, tag: "a" }).then((v) => {
				order.push(v);
				return v;
			}),
			client.call("slow", { ms: 5, tag: "b" }).then((v) => {
				order.push(v);
				return v;
			}),
			client.call("slow", { ms: 15, tag: "c" }).then((v) => {
				order.push(v);
				return v;
			}),
		]);
		expect([r1, r2, r3]).toEqual(["a", "b", "c"]);
		expect(order).toEqual(["b", "c", "a"]);

		// Per-call timeout rejects client-side.
		await expect(
			client.call("slow", { ms: 100, tag: "late" }, 10),
		).rejects.toThrow(/timeout/i);

		// The connection remains usable after errors and timeouts.
		expect(await client.call("ping")).toBe("pong");
	});

	unixTest("multiple clients, open/close hooks and clientCount", async () => {
		const path = sockPath();
		let opens = 0;
		let closes = 0;
		const server = trackServer(
			new RpcServer({
				socketPath: path,
				onRequest: (req) => ({
					method: req.method,
					params: req.params ?? null,
				}),
				onOpen: () => {
					opens++;
				},
				onClose: () => {
					closes++;
				},
			}),
		);
		await server.start();

		const clients = await Promise.all(
			[0, 1, 2].map(async () => trackClient(await RpcClient.connect(path))),
		);
		expect(server.clientCount).toBe(3);
		expect(opens).toBe(3);

		const results = await Promise.all(
			clients.map((c, i) => c.call("who", { i })),
		);
		expect(results).toEqual([
			{ method: "who", params: { i: 0 } },
			{ method: "who", params: { i: 1 } },
			{ method: "who", params: { i: 2 } },
		]);

		clients[0].close();
		expect(clients[0].connected).toBe(false);
		await waitFor(() => server.clientCount === 2, 1000, "clientCount 2");
		await waitFor(() => closes === 1, 1000, "onClose fired once");

		// Remaining clients keep working, and a new client can join.
		expect(await clients[1].call("ping")).toEqual({
			method: "ping",
			params: null,
		});
		const late = trackClient(await RpcClient.connect(path));
		expect(server.clientCount).toBe(3);
		expect(await late.call("ping")).toEqual({ method: "ping", params: null });
	});

	unixTest("broadcast reaches all clients; unsubscribing stops delivery", async () => {
		const path = sockPath();
		const server = trackServer(
			new RpcServer({ socketPath: path, onRequest: () => "ok" }),
		);
		await server.start();

		const c1 = trackClient(await RpcClient.connect(path));
		const c2 = trackClient(await RpcClient.connect(path));

		const got1: RpcEvent[] = [];
		const got2: RpcEvent[] = [];
		const unsub1 = c1.onEvent((ev) => got1.push(ev));
		c2.onEvent((ev) => got2.push(ev));

		server.broadcast("notice", { level: "info", text: "hello" }, "sess-1");
		server.broadcast("slots", { max: 20 });

		await waitFor(
			() => got1.length === 2 && got2.length === 2,
			1000,
			"both clients receive events",
		);

		expect(got1[0]).toEqual({
			event: "notice",
			sessionId: "sess-1",
			data: { level: "info", text: "hello" },
		});
		expect(got1[1]).toEqual({ event: "slots", data: { max: 20 } });
		expect("sessionId" in got1[1]).toBe(false);
		expect(got2).toEqual(got1);

		unsub1();
		server.broadcast("after", { n: 1 });
		await waitFor(() => got2.length === 3, 1000, "second client receives third");
		await sleep(20);
		expect(got1.length).toBe(2);
		expect(got2[2]).toEqual({ event: "after", data: { n: 1 } });

		// Events keep flowing after a client disconnects.
		c2.close();
		await waitFor(() => server.clientCount === 1, 1000, "one client left");
		const got3: RpcEvent[] = [];
		c1.onEvent((ev) => got3.push(ev));
		server.broadcast("final", { ok: true });
		await waitFor(() => got3.length === 1, 1000, "remaining client receives");
		expect(got3[0]).toEqual({ event: "final", data: { ok: true } });
	});

	unixTest("server handles chunk-split lines, multi-byte boundaries, and batched requests", async () => {
		const path = sockPath();
		const server = trackServer(
			new RpcServer({
				socketPath: path,
				onRequest: (req) => {
					if (req.method === "echo") return req.params.text;
					if (req.method === "sum") return req.params.a + req.params.b;
					return null;
				},
			}),
		);
		await server.start();

		const received: any[] = [];
		const raw = await rawConnect(path, (m) => received.push(m));
		try {
			await waitFor(() => server.clientCount === 1, 1000, "raw client");

			// Split a request in the middle of a multi-byte character.
			const line =
				JSON.stringify({
					id: 42,
					method: "echo",
					params: { text: "héllo 🚀 wörld" },
				}) + "\n";
			const buf = Buffer.from(line, "utf8");
			const emojiStart = buf.indexOf(Buffer.from("🚀", "utf8"));
			expect(emojiStart).toBeGreaterThan(0);

			raw.send(buf.subarray(0, emojiStart + 1));
			await sleep(15);
			expect(received.length).toBe(0);
			raw.send(buf.subarray(emojiStart + 1));

			await waitFor(() => received.length === 1, 1000, "echo response");
			expect(received[0]).toEqual({ id: 42, result: "héllo 🚀 wörld" });

			// One line delivered without its newline, then the newline separately.
			const line4 =
				JSON.stringify({
					id: 4,
					method: "sum",
					params: { a: 7, b: 8 },
				});
			raw.send(line4);
			await sleep(15);
			expect(received.length).toBe(1);
			raw.send("\n");
			await waitFor(() => received.length === 2, 1000, "newline-flushed response");
			expect(received[1]).toEqual({ id: 4, result: 15 });

			// Two requests in a single chunk.
			raw.send(
				JSON.stringify({ id: 1, method: "sum", params: { a: 1, b: 2 } }) +
					"\n" +
					JSON.stringify({ id: 2, method: "sum", params: { a: 10, b: 20 } }) +
					"\n",
			);
			await waitFor(() => received.length === 4, 1000, "batched responses");
			const byId = new Map(received.map((m) => [m.id, m]));
			expect(byId.get(1)).toEqual({ id: 1, result: 3 });
			expect(byId.get(2)).toEqual({ id: 2, result: 30 });

			// Malformed lines are ignored; CRLF and empty lines are tolerated.
			raw.send("this is not json\n\n");
			raw.send(
				JSON.stringify({ id: 3, method: "sum", params: { a: 5, b: 6 } }) +
					"\r\n",
			);
			await waitFor(() => received.length === 5, 1000, "post-garbage response");
			expect(received[4]).toEqual({ id: 3, result: 11 });
		} finally {
			raw.close();
		}
		await waitFor(() => server.clientCount === 0, 1000, "raw client closed");
	});

	unixTest("RpcClient handles partial response lines, chunk boundaries, and events", async () => {
		const path = sockPath();

		const rawServer = Bun.listen({
			unix: path,
			socket: {
				open() {},
				data(socket, data) {
					const text = Buffer.from(
						(data as Uint8Array).buffer,
						(data as Uint8Array).byteOffset,
						(data as Uint8Array).byteLength,
					).toString("utf8");
					for (const line of text.split("\n")) {
						if (!line.trim()) continue;
						let req: any;
						try {
							req = JSON.parse(line);
						} catch {
							continue;
						}
						const payload = Buffer.from(
							JSON.stringify({ id: req.id, result: "reply-🚀-é" }) +
								"\n" +
								JSON.stringify({
									event: "notice",
									sessionId: "s1",
									data: { text: "evt-🚀" },
								}) +
								"\n",
							"utf8",
						);
						const emoji = payload.indexOf(Buffer.from("🚀", "utf8"));
						const parts = [
							payload.subarray(0, emoji + 1),
							payload.subarray(emoji + 1, emoji + 11),
							payload.subarray(emoji + 11),
						];
						try {
							socket.write(parts[0]);
							socket.flush();
						} catch {
							continue;
						}
						setTimeout(() => {
							try {
								socket.write(parts[1]);
								socket.flush();
							} catch {
								// ignore
							}
						}, 5);
						setTimeout(() => {
							try {
								socket.write(parts[2]);
								socket.flush();
							} catch {
								// ignore
							}
						}, 15);
					}
				},
				close() {},
				error() {},
			},
		});
		cleanupFns.push(() => {
			try {
				rawServer.stop(true);
			} catch {
				// ignore
			}
		});

		const client = trackClient(await RpcClient.connect(path));
		const events: RpcEvent[] = [];
		client.onEvent((ev) => events.push(ev));

		const result = await client.call("whatever");
		expect(result).toBe("reply-🚀-é");
		expect(client.connected).toBe(true);
		await waitFor(() => events.length === 1, 1000, "event from raw server");
		expect(events[0]).toEqual({
			event: "notice",
			sessionId: "s1",
			data: { text: "evt-🚀" },
		});
	});

	unixTest("large payloads round-trip across backpressure/partial writes", async () => {
		const path = sockPath();
		const server = trackServer(
			new RpcServer({
				socketPath: path,
				onRequest: (req) => req.params,
			}),
		);
		await server.start();
		const client = trackClient(await RpcClient.connect(path));

		const big = "abc-🚀-xyz".repeat(60_000); // ~1 MB of UTF-8
		const res = await client.call<{ text: string; n: number }>("echo", {
			text: big,
			n: big.length,
		});
		expect(res.n).toBe(big.length);
		expect(res.text.length).toBe(big.length);
		expect(res.text === big).toBe(true);
	});

	unixTest("client close rejects pending calls and subsequent calls", async () => {
		const path = sockPath();
		const releases: Array<() => void> = [];
		const server = trackServer(
			new RpcServer({
				socketPath: path,
				onRequest: (req) => {
					if (req.method === "hang") {
						return new Promise((resolve) => {
							releases.push(() => resolve("done"));
						});
					}
					return "ok";
				},
			}),
		);
		await server.start();

		const client = await RpcClient.connect(path);
		expect(await client.call("ping")).toBe("ok");

		const p1 = client.call("hang");
		const p2 = client.call("hang");
		await waitFor(() => releases.length === 2, 1000, "handlers invoked");

		const settled = Promise.allSettled([p1, p2]);
		client.close();
		expect(client.connected).toBe(false);

		const results = await settled;
		expect(results.every((r) => r.status === "rejected")).toBe(true);
		for (const r of results) {
			if (r.status === "rejected") {
				expect(String(r.reason?.message ?? r.reason)).toMatch(/closed/i);
			}
		}

		// Calling after close rejects immediately; closing twice is safe.
		await expect(client.call("ping")).rejects.toThrow(/closed/i);
		client.close();
		expect(client.connected).toBe(false);

		await waitFor(() => server.clientCount === 0, 1000, "server drops client");
		for (const release of releases) release();
	});

	unixTest("server close rejects pending calls, drops clients, and removes the socket", async () => {
		const path = sockPath();
		const releases: Array<() => void> = [];
		const server = trackServer(
			new RpcServer({
				socketPath: path,
				onRequest: (req) => {
					if (req.method === "hang") {
						return new Promise((resolve) => {
							releases.push(() => resolve("done"));
						});
					}
					return "ok";
				},
			}),
		);
		await server.start();

		const c1 = trackClient(await RpcClient.connect(path));
		const c2 = trackClient(await RpcClient.connect(path));
		expect(await c1.call("ping")).toBe("ok");

		const pending = c2.call("hang");
		await waitFor(() => releases.length === 1, 1000, "hang handler invoked");

		await server.close();
		expect(existsSync(path)).toBe(false);
		expect(server.clientCount).toBe(0);

		await expect(pending).rejects.toThrow(/closed/i);
		await waitFor(() => !c1.connected && !c2.connected, 1000, "clients disconnect");
		await expect(c1.call("ping")).rejects.toThrow(/not connected|closed/i);

		// Idempotent close.
		await server.close();

		// Connecting to a closed server fails.
		await expect(RpcClient.connect(path, 500)).rejects.toThrow(
			/Failed to connect|timeout/i,
		);
		for (const release of releases) release();
	});

	unixTest("start unlinks a stale socket file and close removes the socket", async () => {
		const path = sockPath();
		writeFileSync(path, "stale-file-not-a-socket");
		expect(existsSync(path)).toBe(true);

		const server = trackServer(
			new RpcServer({ socketPath: path, onRequest: () => "pong" }),
		);
		await server.start();

		const client = trackClient(await RpcClient.connect(path, 1000));
		expect(await client.call("ping")).toBe("pong");

		client.close();
		await server.close();
		expect(existsSync(path)).toBe(false);
	});

	unixTest("connect to a missing socket rejects", async () => {
		const path = sockPath();
		const start = Date.now();
		await expect(RpcClient.connect(path, 500)).rejects.toThrow(
			/Failed to connect|timeout/i,
		);
		expect(Date.now() - start).toBeLessThan(1500);
	});
});
