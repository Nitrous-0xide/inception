import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, unlinkSync } from "node:fs";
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
// Helpers
// ---------------------------------------------------------------------------

let sockCounter = 0;
const cleanupFns: Array<() => void | Promise<void>> = [];
const tempSockets: string[] = [];

// Bun has no Unix domain socket support on Windows.
const HAS_UNIX_SOCKETS = process.platform !== "win32";
const unixTest = test.skipIf(!HAS_UNIX_SOCKETS);

function tempSockPath(): string {
	sockCounter++;
	const p = join(
		tmpdir(),
		`inc-tr-${process.pid}-${sockCounter}-${Math.random().toString(36).slice(2, 8)}.sock`,
	);
	tempSockets.push(p);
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

afterEach(async () => {
	for (const fn of cleanupFns.splice(0)) {
		try {
			await fn();
		} catch {
			// ignore
		}
	}
	for (const p of tempSockets.splice(0)) {
		try {
			if (existsSync(p)) {
				// best-effort cleanup for failed tests
				unlinkSync(p);
			}
		} catch {
			// ignore
		}
	}
});

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor(
	cond: () => boolean,
	timeoutMs = 1500,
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

interface RawTcpConn {
	send(data: string): void;
	close(): void;
	messages: any[];
	closed: boolean;
}

/** Minimal raw NDJSON client over TCP (no auth handshake). */
async function rawTcpConnect(
	host: string,
	port: number,
): Promise<RawTcpConn> {
	const messages: any[] = [];
	let buf: Buffer = Buffer.alloc(0);
	let socket: Socket<any> | null = null;
	const conn: RawTcpConn = {
		messages,
		closed: false,
		send(data: string) {
			socket?.write(data);
		},
		close() {
			try {
				socket?.close();
			} catch {
				// ignore
			}
		},
	};

	await new Promise<void>((resolve, reject) => {
		Bun.connect({
			hostname: host,
			port,
			socket: {
				open: (s) => {
					socket = s;
					resolve();
				},
				data: (_s, data) => {
					const chunk =
						typeof data === "string"
							? Buffer.from(data, "utf8")
							: Buffer.from(data.buffer, data.byteOffset, data.byteLength);
					buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
					let idx = buf.indexOf(0x0a);
					while (idx !== -1) {
						const line = buf.subarray(0, idx).toString("utf8").trim();
						buf = buf.subarray(idx + 1);
						if (line) {
							try {
								messages.push(JSON.parse(line));
							} catch {
								// ignore
							}
						}
						idx = buf.indexOf(0x0a);
					}
				},
				close: () => {
					conn.closed = true;
				},
				error: () => {
					conn.closed = true;
				},
			},
		}).catch(reject);
	});

	return conn;
}

// ---------------------------------------------------------------------------
// TCP transport
// ---------------------------------------------------------------------------

describe("protocol transport: TCP", () => {
	test("token-authenticated TCP server: address(), call, broadcast, auth not forwarded", async () => {
		const seen: RpcRequest[] = [];
		const server = trackServer(
			new RpcServer({
				tcp: { port: 0, token: "s3cret-token" },
				onRequest: (req) => {
					seen.push(req);
					if (req.method === "ping") return "pong";
					if (req.method === "echo") return req.params;
					throw new Error("unknown method");
				},
			}),
		);
		await server.start();

		const addr = server.address();
		expect(addr.transport).toBe("tcp");
		if (addr.transport !== "tcp") throw new Error("expected tcp");
		expect((addr as { path?: string }).path).toBeUndefined();
		expect(addr.host).toBe("127.0.0.1");
		expect(addr.port).toBeGreaterThan(0);
		expect(addr.token).toBe("s3cret-token");

		const client = trackClient(await RpcClient.connect(addr, 1500));
		expect(client.connected).toBe(true);
		expect(await client.call("ping")).toBe("pong");
		expect(await client.call("echo", { a: 1 })).toEqual({ a: 1 });

		// __auth was handled by the transport and never forwarded.
		expect(seen.some((r) => r.method === "__auth")).toBe(false);
		expect(seen.map((r) => r.method)).toEqual(["ping", "echo"]);

		const events: RpcEvent[] = [];
		const off = client.onEvent((ev) => events.push(ev));
		server.broadcast("tick", { n: 1 }, "sess-1");
		await waitFor(() => events.length === 1, 1500, "broadcast event");
		expect(events[0]).toEqual({
			event: "tick",
			sessionId: "sess-1",
			data: { n: 1 },
		});
		off();
		server.broadcast("tick", { n: 2 });
		await sleep(20);
		expect(events.length).toBe(1);

		// Explicit endpoint form works too.
		const explicit = trackClient(
			await RpcClient.connect({
				transport: "tcp",
				host: addr.host,
				port: addr.port,
				token: "s3cret-token",
			}),
		);
		expect(await explicit.call("ping")).toBe("pong");
	});

	test("wrong token is rejected and connection closed", async () => {
		const server = trackServer(
			new RpcServer({
				tcp: { port: 0, token: "right-token" },
				onRequest: () => "ok",
			}),
		);
		await server.start();
		const addr = server.address();
		if (addr.transport !== "tcp") throw new Error("expected tcp");

		const start = Date.now();
		await expect(
			RpcClient.connect(
				{ transport: "tcp", host: addr.host, port: addr.port, token: "wrong-token" },
				1500,
			),
		).rejects.toThrow(/auth|unauthorized/i);
		expect(Date.now() - start).toBeLessThan(1500);
		await waitFor(() => server.clientCount === 0, 1500, "server drops rejected client");
	});

	test("missing token: unauthenticated calls get Unauthorized and connection closes", async () => {
		const server = trackServer(
			new RpcServer({
				tcp: { port: 0, token: "needed-token" },
				onRequest: () => "ok",
			}),
		);
		await server.start();
		const addr = server.address();
		if (addr.transport !== "tcp") throw new Error("expected tcp");

		// Client without token connects (no handshake) but cannot call.
		const client = trackClient(
			await RpcClient.connect(
				{ transport: "tcp", host: addr.host, port: addr.port },
				1500,
			),
		);
		await expect(client.call("ping")).rejects.toThrow(/Unauthorized/i);
		await waitFor(() => !client.connected, 1500, "client disconnected");
		await waitFor(() => server.clientCount === 0, 1500, "server drops client");

		// Raw connection sending a normal request before auth also fails.
		const raw = await rawTcpConnect(addr.host, addr.port);
		raw.send(JSON.stringify({ id: 1, method: "ping" }) + "\n");
		await waitFor(() => raw.messages.length === 1, 1500, "unauthorized reply");
		expect(raw.messages[0].id).toBe(1);
		expect(raw.messages[0].error).toBe("Unauthorized");
		await waitFor(() => raw.closed, 1500, "raw connection closed");
	});

	test("TCP without token requires no handshake", async () => {
		const server = trackServer(
			new RpcServer({
				tcp: { port: 0 },
				onRequest: (req) => req.method === "ping" ? "pong" : req.params,
			}),
		);
		await server.start();
		const addr = server.address();
		if (addr.transport !== "tcp") throw new Error("expected tcp");
		expect(addr.host).toBe("127.0.0.1");
		expect(addr.port).toBeGreaterThan(0);
		expect(addr.token).toBeUndefined();

		const client = trackClient(await RpcClient.connect(addr, 1500));
		expect(await client.call("ping")).toBe("pong");

		const events: RpcEvent[] = [];
		client.onEvent((ev) => events.push(ev));
		server.broadcast("hello", { ok: true });
		await waitFor(() => events.length === 1, 1500, "event delivery");
		expect(events[0].data).toEqual({ ok: true });
	});

	test("broadcast only reaches authenticated connections; __auth not forwarded", async () => {
		const seen: string[] = [];
		const server = trackServer(
			new RpcServer({
				tcp: { port: 0, token: "tok" },
				onRequest: (req) => {
					seen.push(req.method);
					return "ok";
				},
			}),
		);
		await server.start();
		const addr = server.address();
		if (addr.transport !== "tcp") throw new Error("expected tcp");

		const authed = trackClient(await RpcClient.connect(addr, 1500));
		const events: RpcEvent[] = [];
		authed.onEvent((ev) => events.push(ev));

		const unauth = await rawTcpConnect(addr.host, addr.port);
		// Let the server register the raw connection.
		await waitFor(() => server.clientCount === 2, 1500, "two server conns");

		server.broadcast("only-authed", 42);
		await waitFor(() => events.length === 1, 1500, "authed gets event");
		await sleep(30);
		expect(unauth.messages).toEqual([]);
		expect(seen).toEqual([]);

		// Raw connection can still manually authenticate and then call.
		unauth.send(
			JSON.stringify({ id: 7, method: "__auth", params: { token: "tok" } }) + "\n",
		);
		await waitFor(() => unauth.messages.length === 1, 1500, "auth ack");
		expect(unauth.messages[0]).toEqual({ id: 7, result: { ok: true } });

		unauth.send(JSON.stringify({ id: 8, method: "ping" }) + "\n");
		await waitFor(() => unauth.messages.length === 2, 1500, "call reply");
		expect(unauth.messages[1]).toEqual({ id: 8, result: "ok" });
		expect(seen).toEqual(["ping"]);
		// __auth was never forwarded.
		expect(seen).not.toContain("__auth");
		unauth.close();
	});

	test("server close is idempotent in TCP mode and drops clients", async () => {
		const server = new RpcServer({
			tcp: { host: "127.0.0.1", port: 0, token: "close-tok" },
			onRequest: () => "ok",
		});
		await server.start();
		const addr = server.address();
		if (addr.transport !== "tcp") throw new Error("expected tcp");

		const client = await RpcClient.connect(addr, 1500);
		expect(client.connected).toBe(true);
		expect(await client.call("ping")).toBe("ok");

		const pending = client.call("slow", undefined, 5000);
		await server.close();
		await expect(pending).rejects.toThrow(/closed/i);
		await waitFor(() => !client.connected, 1500, "client disconnected after server close");
		expect(server.clientCount).toBe(0);
		await server.close(); // idempotent
		client.close();
	});
});

// ---------------------------------------------------------------------------
// Unix transport with token
// ---------------------------------------------------------------------------

describe("protocol transport: Unix with token", () => {
	unixTest("unix server with token accepts authenticated client and rejects wrong/missing token", async () => {
		const path = tempSockPath();
		const seen: string[] = [];
		const server = trackServer(
			new RpcServer({
				socketPath: path,
				token: "unix-token",
				onRequest: (req) => {
					seen.push(req.method);
					if (req.method === "ping") return "pong";
					return req.params;
				},
			}),
		);
		await server.start();

		const addr = server.address();
		expect(addr.transport).toBe("unix");
		if (addr.transport !== "unix") throw new Error("expected unix");
		expect(addr.path).toBe(path);
		expect(existsSync(path)).toBe(true);

		// Correct token via unix endpoint object works.
		const client = trackClient(
			await RpcClient.connect({ transport: "unix", path, token: "unix-token" }, 1500),
		);
		expect(await client.call("ping")).toBe("pong");
		expect(seen).toEqual(["ping"]);

		const events: RpcEvent[] = [];
		client.onEvent((ev) => events.push(ev));
		server.broadcast("evt", { hello: "unix" });
		await waitFor(() => events.length === 1, 1500, "unix broadcast");
		expect(events[0].data).toEqual({ hello: "unix" });

		// Wrong token rejected.
		await expect(
			RpcClient.connect({ transport: "unix", path, token: "bad" }, 1500),
		).rejects.toThrow(/auth|unauthorized/i);

		// Missing token: legacy string path connects but cannot call.
		const noToken = trackClient(await RpcClient.connect(path, 1500));
		await expect(noToken.call("ping")).rejects.toThrow(/Unauthorized/i);
		await waitFor(() => !noToken.connected, 1500, "no-token client disconnected");

		await client.close();
		await server.close();
		expect(existsSync(path)).toBe(false);
	});

	unixTest("unix server without token stays backward compatible (address returns path)", async () => {
		const path = tempSockPath();
		const server = trackServer(
			new RpcServer({ socketPath: path, onRequest: () => "pong" }),
		);
		await server.start();
		const addr = server.address();
		expect(addr.transport).toBe("unix");
		if (addr.transport !== "unix") throw new Error("expected unix");
		expect(addr.path).toBe(path);
		expect(addr.token).toBeUndefined();

		const client = trackClient(await RpcClient.connect(addr, 1000));
		expect(await client.call("ping")).toBe("pong");
	});
});
