/**
 * Newline-delimited JSON RPC over a Unix socket or loopback TCP.
 *
 * Wire format (one JSON object per line):
 *   client -> server: { id: number, method: string, params?: any }
 *   server -> client: { id: number, result: any } | { id: number, error: string }
 *   server -> client: { event: string, sessionId?: string, data: any }
 *
 * Uses Bun.listen / Bun.connect. Partial lines, chunk boundaries, partial
 * writes and backpressure are handled explicitly.
 *
 * Windows has no Unix domain sockets, so callers can use a loopback TCP
 * endpoint with an optional shared auth token. When a token is configured,
 * the first request on a connection must be
 *   { id, method: "__auth", params: { token } }
 * which the server answers with `{ id, result: { ok: true } }`.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type {
	Socket,
	TCPSocketListener,
	UnixSocketListener,
} from "bun";

/**
 * Transport endpoint for an RPC connection. A bare string is treated as a Unix
 * socket path for backward compatibility.
 */
export type RpcEndpoint =
	| { transport?: "unix"; path: string; token?: string }
	| { transport: "tcp"; host: string; port: number; token?: string };

export interface RpcRequest {
	id: number;
	method: string;
	params?: any;
}

export interface RpcResponse {
	id: number;
	result?: any;
	error?: string;
}

export interface RpcEvent {
	event: string;
	sessionId?: string;
	data: any;
}

export type RpcEventListener = (ev: RpcEvent) => void;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Constant-time-ish token comparison (hashes both inputs to equal length). */
function tokensEqual(provided: unknown, expected: string): boolean {
	if (typeof provided !== "string") return false;
	try {
		const a = createHash("sha256").update(provided, "utf8").digest();
		const b = createHash("sha256").update(expected, "utf8").digest();
		return timingSafeEqual(a, b);
	} catch {
		return false;
	}
}

function normalizeEndpoint(endpoint: string | RpcEndpoint): RpcEndpoint {
	if (typeof endpoint === "string") return { transport: "unix", path: endpoint };
	if (endpoint && endpoint.transport === "tcp") {
		return {
			transport: "tcp",
			host: endpoint.host || "127.0.0.1",
			port: endpoint.port,
			...(endpoint.token === undefined ? {} : { token: endpoint.token }),
		};
	}
	const maybePath = (endpoint as { path?: unknown })?.path;
	if (typeof maybePath === "string") {
		const token = (endpoint as { token?: unknown }).token;
		return {
			transport: "unix",
			path: maybePath,
			...(typeof token === "string" ? { token } : {}),
		};
	}
	// Tolerate a raw `{ host, port, token }` object without a transport tag.
	const anyEp = endpoint as any;
	if (anyEp && typeof anyEp.port === "number") {
		return {
			transport: "tcp",
			host: typeof anyEp.host === "string" ? anyEp.host : "127.0.0.1",
			port: anyEp.port,
			...(anyEp.token === undefined ? {} : { token: anyEp.token }),
		};
	}
	throw new Error("Invalid RPC endpoint");
}

function errorText(err: unknown): string {
	if (err instanceof Error) return err.message || err.name || "Error";
	if (typeof err === "string") return err;
	try {
		const s = JSON.stringify(err);
		if (s !== undefined) return s;
	} catch {
		// ignore
	}
	return String(err);
}

/** Incrementally splits a byte stream into newline-delimited UTF-8 lines. */
class LineDecoder {
	private buf: Buffer = Buffer.alloc(0);

	push(data: Buffer | Uint8Array | string): string[] {
		const chunk =
			typeof data === "string"
				? Buffer.from(data, "utf8")
				: Buffer.isBuffer(data)
					? data
					: Buffer.from(data.buffer, data.byteOffset, data.byteLength);
		this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);

		const lines: string[] = [];
		let idx = this.buf.indexOf(0x0a);
		while (idx !== -1) {
			let lineBuf = this.buf.subarray(0, idx);
			this.buf = this.buf.subarray(idx + 1);
			// Tolerate CRLF line endings.
			if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
				lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
			}
			const line = lineBuf.toString("utf8");
			if (line.trim().length > 0) lines.push(line);
			idx = this.buf.indexOf(0x0a);
		}
		return lines;
	}

	reset(): void {
		this.buf = Buffer.alloc(0);
	}
}

/**
 * Queues UTF-8 encoded frames and writes them to a Bun socket, respecting
 * partial writes. Remaining data is flushed from the socket's `drain` handler.
 */
class Outbox {
	private chunks: Buffer[] = [];
	private offset = 0;
	private flushing = false;
	private closed = false;

	constructor(private socket: Socket<any>) {}

	push(text: string): void {
		if (this.closed) return;
		this.chunks.push(Buffer.from(text, "utf8"));
		this.flush();
	}

	flush(): void {
		if (this.flushing || this.closed) return;
		this.flushing = true;
		try {
			while (this.chunks.length > 0) {
				const buf = this.chunks[0];
				const len = buf.length - this.offset;
				if (len <= 0) {
					this.chunks.shift();
					this.offset = 0;
					continue;
				}
				const n = this.socket.write(buf, this.offset, len);
				if (n < 0) {
					// Socket is closed / shutting down.
					this.chunks = [];
					this.offset = 0;
					this.closed = true;
					break;
				}
				this.offset += n;
				if (this.offset >= buf.length) {
					this.chunks.shift();
					this.offset = 0;
				} else {
					// Backpressure: wait for `drain`.
					break;
				}
			}
		} catch {
			this.chunks = [];
			this.offset = 0;
			this.closed = true;
		} finally {
			this.flushing = false;
		}
	}

	close(): void {
		this.closed = true;
		this.chunks = [];
		this.offset = 0;
	}
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

interface PendingCall {
	resolve: (value: any) => void;
	reject: (err: Error) => void;
	timer: ReturnType<typeof setTimeout> | null;
}

export class RpcClient {
	private socket: Socket<any> | null = null;
	private outbox: Outbox | null = null;
	private readonly decoder = new LineDecoder();
	private readonly pending = new Map<number, PendingCall>();
	private readonly listeners = new Set<RpcEventListener>();
	private nextId = 1;
	private isOpen = false;
	private isClosed = false;

	private constructor() {}

	static connect(
		endpoint: string | RpcEndpoint,
		timeoutMs: number = 5000,
	): Promise<RpcClient> {
		const client = new RpcClient();
		return client
			.connectInternal(normalizeEndpoint(endpoint), timeoutMs)
			.then(() => client);
	}

	private connectInternal(endpoint: RpcEndpoint, timeoutMs: number): Promise<void> {
		const isTcp = endpoint.transport === "tcp";
		const label = isTcp ? `${endpoint.host}:${endpoint.port}` : endpoint.path;
		const token = endpoint.token;

		return new Promise<void>((resolve, reject) => {
			let settled = false;
			let abandoned = false;
			let timer: ReturnType<typeof setTimeout> | null = null;

			const finishOk = () => {
				if (settled) return;
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				resolve();
			};

			const finishErr = (err: Error) => {
				if (settled) return;
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				reject(err);
			};

			if (typeof timeoutMs === "number" && timeoutMs > 0) {
				timer = setTimeout(() => {
					abandoned = true;
					finishErr(new Error(`RPC connect timeout after ${timeoutMs}ms (${label})`));
					if (this.isOpen) this.close();
				}, timeoutMs);
			}

			const handlers = {
				open: (socket: Socket<any>) => {
					if (abandoned || this.isClosed) {
						try {
							socket.close();
						} catch {
							// ignore
						}
						return;
					}
					this.socket = socket;
					this.outbox = new Outbox(socket);
					this.isOpen = true;

					if (token !== undefined) {
						// Automatic auth handshake before connect resolves.
						const authId = 0;
						const entry: PendingCall = {
							resolve: (value: any) => {
								if (value && typeof value === "object" && value.ok === true) {
									finishOk();
								} else {
									finishErr(
										new Error(`RPC authentication failed (${label})`),
									);
									this.close();
								}
							},
							reject: (err: Error) => {
								finishErr(
									new Error(
										`RPC authentication failed: ${errorText(err)} (${label})`,
									),
								);
								this.close();
							},
							timer: null,
						};
						this.pending.set(authId, entry);
						this.outbox.push(
							JSON.stringify({
								id: authId,
								method: "__auth",
								params: { token },
							}) + "\n",
						);
					} else {
						finishOk();
					}
				},
				data: (_socket: Socket<any>, data: Buffer | Uint8Array | string) => {
					this.onData(data);
				},
				close: (_socket: Socket<any>, error?: Error) => {
					this.handleDisconnect(error ?? undefined);
				},
				error: (socket: Socket<any>, error: Error) => {
					this.handleDisconnect(error);
					try {
						socket.close();
					} catch {
						// ignore
					}
				},
				drain: () => {
					this.outbox?.flush();
				},
				connectError: (_socket: Socket<any>, error: unknown) => {
					finishErr(
						new Error(`Failed to connect to ${label}: ${errorText(error)}`),
					);
				},
			};

			const connectOptions: any = isTcp
				? {
						hostname: endpoint.host,
						port: endpoint.port,
						socket: handlers,
					}
				: { unix: endpoint.path, socket: handlers };

			Bun.connect(connectOptions).catch((err) => {
				finishErr(new Error(`Failed to connect to ${label}: ${errorText(err)}`));
			});
		});
	}

	/** True while the underlying socket is open (false after close/disconnect). */
	get connected(): boolean {
		return this.isOpen && !this.isClosed;
	}

	call<T = any>(method: string, params?: any, timeoutMs?: number): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			if (this.isClosed) {
				reject(new Error("RPC client closed"));
				return;
			}
			if (!this.isOpen || !this.socket || !this.outbox) {
				reject(new Error("RPC client is not connected"));
				return;
			}

			const id = this.nextId++;
			const req: RpcRequest =
				params === undefined ? { id, method } : { id, method, params };

			const entry: PendingCall = {
				resolve: (value: any) => resolve(value as T),
				reject,
				timer: null,
			};

			if (typeof timeoutMs === "number" && timeoutMs > 0) {
				entry.timer = setTimeout(() => {
					if (!this.pending.has(id)) return;
					this.pending.delete(id);
					reject(new Error(`RPC call timeout after ${timeoutMs}ms: ${method}`));
				}, timeoutMs);
			}

			this.pending.set(id, entry);

			let line: string;
			try {
				line = JSON.stringify(req) + "\n";
			} catch (err) {
				this.pending.delete(id);
				if (entry.timer) clearTimeout(entry.timer);
				reject(new Error(`Failed to serialize RPC request: ${errorText(err)}`));
				return;
			}
			this.outbox.push(line);
		});
	}

	/** Subscribe to server-pushed events. Returns an unsubscribe function. */
	onEvent(cb: RpcEventListener): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	/** Close the connection, rejecting all pending calls. */
	close(): void {
		if (this.isClosed) return;
		this.isClosed = true;
		const socket = this.socket;
		this.socket = null;
		this.isOpen = false;
		this.outbox?.close();
		this.outbox = null;
		this.decoder.reset();
		this.rejectPending("RPC client closed");
		this.listeners.clear();
		if (socket) {
			try {
				socket.close();
			} catch {
				// ignore
			}
		}
	}

	private rejectPending(message: string): void {
		for (const entry of this.pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(new Error(message));
		}
		this.pending.clear();
	}

	private handleDisconnect(error?: Error): void {
		const wasOpen = this.isOpen;
		this.isOpen = false;
		this.socket = null;
		this.outbox?.close();
		this.outbox = null;
		this.decoder.reset();
		if (this.pending.size > 0) {
			const msg = this.isClosed
				? "RPC client closed"
				: error
					? `RPC connection closed: ${errorText(error)}`
					: "RPC connection closed";
			this.rejectPending(msg);
		}
		void wasOpen;
	}

	private onData(data: Buffer | Uint8Array | string): void {
		const lines = this.decoder.push(data);
		for (const line of lines) {
			let msg: any;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			if (!msg || typeof msg !== "object") continue;

			if (typeof msg.id === "number" && !("event" in msg)) {
				const id = msg.id as number;
				const entry = this.pending.get(id);
				if (!entry) continue;
				this.pending.delete(id);
				if (entry.timer) clearTimeout(entry.timer);
				if (msg.error !== undefined && msg.error !== null) {
					entry.reject(new Error(errorText(msg.error)));
				} else {
					entry.resolve(msg.result);
				}
				continue;
			}

			if (typeof msg.event === "string") {
				const ev: RpcEvent =
					msg.sessionId === undefined
						? { event: msg.event, data: msg.data }
						: { event: msg.event, sessionId: msg.sessionId, data: msg.data };
				for (const cb of [...this.listeners]) {
					try {
						cb(ev);
					} catch {
						// Listener errors must not break the protocol loop.
					}
				}
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export interface RpcServerOptions {
	socketPath?: string;
	tcp?: { host?: string; port?: number; token?: string };
	/** Optional auth token for unix mode too. */
	token?: string;
	onRequest: (req: RpcRequest) => Promise<any> | any;
	onOpen?: () => void;
	onClose?: () => void;
}

class ServerConn {
	readonly decoder = new LineDecoder();
	readonly out: Outbox;
	open = true;
	authed: boolean;

	constructor(
		readonly socket: Socket<any>,
		authed: boolean,
	) {
		this.out = new Outbox(socket);
		this.authed = authed;
	}
}

export class RpcServer {
	private readonly socketPath?: string;
	private readonly tcpHost: string;
	private readonly tcpPort: number;
	private readonly token?: string;
	private readonly mode: "unix" | "tcp";
	private readonly onRequest: (req: RpcRequest) => Promise<any> | any;
	private readonly onOpen?: () => void;
	private readonly onClose?: () => void;

	private listener: UnixSocketListener<any> | TCPSocketListener<any> | null = null;
	private boundPort = 0;
	private readonly conns = new Map<Socket<any>, ServerConn>();
	private closePromise: Promise<void> | null = null;

	constructor(opts: RpcServerOptions) {
		if (!opts || typeof opts.onRequest !== "function") {
			throw new Error("RpcServer requires an onRequest handler");
		}
		if (opts.socketPath) {
			this.mode = "unix";
			this.socketPath = opts.socketPath;
			this.tcpHost = "127.0.0.1";
			this.tcpPort = 0;
			this.token = opts.token;
		} else if (opts.tcp) {
			this.mode = "tcp";
			this.tcpHost = opts.tcp.host || "127.0.0.1";
			this.tcpPort = opts.tcp.port ?? 0;
			this.token = opts.tcp.token ?? opts.token;
		} else {
			throw new Error("RpcServer requires either socketPath or tcp options");
		}
		this.onRequest = opts.onRequest;
		this.onOpen = opts.onOpen;
		this.onClose = opts.onClose;
	}

	get clientCount(): number {
		return this.conns.size;
	}

	/** Actual bound endpoint (resolved TCP port after start()). */
	address(): RpcEndpoint {
		if (this.mode === "unix") {
			return {
				transport: "unix",
				path: this.socketPath!,
				...(this.token === undefined ? {} : { token: this.token }),
			};
		}
		let port = this.boundPort;
		if (!port && this.listener) {
			const maybePort = (this.listener as any).port;
			if (typeof maybePort === "number" && maybePort > 0) port = maybePort;
		}
		if (!port) port = this.tcpPort;
		return {
			transport: "tcp",
			host: this.tcpHost,
			port,
			...(this.token === undefined ? {} : { token: this.token }),
		};
	}

	private makeHandlers(): any {
		return {
			open: (socket: Socket<any>) => {
				if (!this.listener) {
					try {
						socket.close();
					} catch {
						// ignore
					}
					return;
				}
				const conn = new ServerConn(socket, this.token === undefined);
				this.conns.set(socket, conn);
				try {
					this.onOpen?.();
				} catch {
					// ignore hook errors
				}
			},
			data: (socket: Socket<any>, data: Buffer | Uint8Array | string) => {
				const conn = this.conns.get(socket);
				if (!conn || !conn.open) return;
				for (const line of conn.decoder.push(data)) {
					this.handleLine(conn, line);
					if (!conn.open) break;
				}
			},
			close: (socket: Socket<any>, error?: unknown) => {
				this.dropConn(socket, error);
			},
			error: (socket: Socket<any>, error?: unknown) => {
				this.dropConn(socket, error);
				try {
					socket.close();
				} catch {
					// ignore
				}
			},
			drain: (socket: Socket<any>) => {
				this.conns.get(socket)?.out.flush();
			},
		};
	}

	async start(): Promise<void> {
		if (this.listener) return;
		this.closePromise = null;

		if (this.mode === "unix") {
			const socketPath = this.socketPath!;
			const dir = dirname(socketPath);
			if (dir && dir !== ".") {
				mkdirSync(dir, { recursive: true });
			}

			// Remove a stale socket file left behind by a previous run.
			try {
				unlinkSync(socketPath);
			} catch (err: any) {
				if (err?.code !== "ENOENT") throw err;
			}

			this.listener = Bun.listen({
				unix: socketPath,
				socket: this.makeHandlers(),
			});
			return;
		}

		this.listener = Bun.listen({
			hostname: this.tcpHost,
			port: this.tcpPort,
			socket: this.makeHandlers(),
		});
		const actual = (this.listener as any).port;
		if (typeof actual === "number" && actual > 0) {
			this.boundPort = actual;
		}
	}

	private handleLine(conn: ServerConn, line: string): void {
		if (!conn.open) return;
		let msg: any;
		try {
			msg = JSON.parse(line);
		} catch {
			// Malformed JSON cannot be correlated to a request id; ignore.
			return;
		}
		if (!msg || typeof msg !== "object") return;

		const id = msg.id;
		if (typeof id !== "number" || typeof msg.method !== "string") {
			if (typeof id === "number") {
				this.sendTo(conn, { id, error: "invalid request" });
			}
			return;
		}

		// Auth handshake is always intercepted and never forwarded to onRequest.
		if (msg.method === "__auth") {
			this.handleAuth(conn, id, msg.params);
			return;
		}

		if (!conn.authed) {
			this.sendTo(conn, { id, error: "Unauthorized" });
			this.closeConn(conn);
			return;
		}

		const req: RpcRequest =
			msg.params === undefined
				? { id, method: msg.method }
				: { id, method: msg.method, params: msg.params };

		void this.dispatch(conn, req);
	}

	private handleAuth(conn: ServerConn, id: number, params: any): void {
		if (this.token === undefined) {
			conn.authed = true;
			this.sendTo(conn, { id, result: { ok: true } });
			return;
		}
		const provided = params && typeof params === "object" ? params.token : undefined;
		if (tokensEqual(provided, this.token)) {
			conn.authed = true;
			this.sendTo(conn, { id, result: { ok: true } });
			return;
		}
		this.sendTo(conn, { id, error: "Unauthorized" });
		this.closeConn(conn);
	}

	/** Flush any queued reply, drop the connection, then end the socket. */
	private closeConn(conn: ServerConn): void {
		const socket = conn.socket as any;
		try {
			socket.flush?.();
		} catch {
			// ignore
		}
		this.dropConn(conn.socket);
		try {
			if (typeof socket.end === "function") socket.end();
			else socket.close();
		} catch {
			try {
				socket.close();
			} catch {
				// ignore
			}
		}
	}

	private async dispatch(conn: ServerConn, req: RpcRequest): Promise<void> {
		try {
			const result = await this.onRequest(req);
			this.sendTo(conn, {
				id: req.id,
				result: result === undefined ? null : result,
			});
		} catch (err) {
			this.sendTo(conn, { id: req.id, error: errorText(err) });
		}
	}

	private sendTo(conn: ServerConn, msg: RpcResponse | Record<string, any>): void {
		if (!conn.open) return;
		if (this.conns.get(conn.socket) !== conn) return;
		let line: string;
		try {
			line = JSON.stringify(msg) + "\n";
		} catch {
			return;
		}
		conn.out.push(line);
	}

	/** Push an event to every connected client. */
	broadcast(event: string, data: any, sessionId?: string): void {
		const msg: Record<string, any> =
			sessionId === undefined ? { event, data } : { event, sessionId, data };
		let line: string;
		try {
			line = JSON.stringify(msg) + "\n";
		} catch {
			return;
		}
		for (const conn of this.conns.values()) {
			if (!conn.open || !conn.authed) continue;
			conn.out.push(line);
		}
	}

	private dropConn(socket: Socket<any>, _error?: unknown): void {
		const conn = this.conns.get(socket);
		if (!conn) return;
		this.conns.delete(socket);
		conn.open = false;
		conn.out.close();
		try {
			this.onClose?.();
		} catch {
			// ignore hook errors
		}
	}

	async close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.closePromise = (async () => {
			const listener = this.listener;
			this.listener = null;

			// Drop and terminate every client connection first.
			for (const socket of [...this.conns.keys()]) {
				this.dropConn(socket);
				try {
					socket.terminate();
				} catch {
					// ignore
				}
			}

			if (listener) {
				try {
					const maybe = listener.stop(true) as any;
					if (maybe && typeof maybe.then === "function") await maybe;
				} catch {
					// ignore
				}
			}

			if (this.mode === "unix" && this.socketPath) {
				try {
					unlinkSync(this.socketPath);
				} catch (err: any) {
					if (err?.code !== "ENOENT") {
						// ignore cleanup failures
					}
				}
			}
		})();
		return this.closePromise;
	}
}
