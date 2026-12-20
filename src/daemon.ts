/**
 * INCEPTION daemon: owns the runtime and serves RPC clients over a Unix socket.
 *
 * The daemon keeps agents running autonomously when no UI client is connected.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDirs, getPaths } from "./config";
import { randomToken, removeEndpointFile, useTcpTransport, writeEndpointFile } from "./endpoint";
import { RpcServer, type RpcRequest } from "./protocol";
import { InceptionRuntime } from "./runtime";
import { formatRecallResult } from "./rag";
import { VERSION } from "./version";
import type { RuntimeEvent } from "./types";

/** Idle auto-exit delay: 15 minutes with no clients and no running/queued agents. */
export const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const IDLE_CHECK_INTERVAL_MS = 30 * 1000;
/** Grace period for the `daemon.stop` RPC reply to reach the client before closing. */
const STOP_REPLY_GRACE_MS = 50;

export interface DaemonOptions {
	runtime?: InceptionRuntime;
	socketPath?: string;
	/** Force/configure the loopback TCP transport (default on Windows, opt-in via INCEPTION_TRANSPORT=tcp). */
	tcp?: { host?: string; port?: number; token?: string };
	/** Override the idle auto-exit timeout (mainly for tests). Defaults to IDLE_TIMEOUT_MS. */
	idleTimeoutMs?: number;
	/** Override the idle check interval (mainly for tests). */
	idleCheckIntervalMs?: number;
}

export interface DaemonHandle {
	runtime: InceptionRuntime;
	server: RpcServer;
	stop: () => Promise<void>;
	/** Resolves once the daemon has fully stopped and flushed state. */
	stopped: Promise<void>;
}

function errMessage(err: unknown): string {
	if (err instanceof Error) return err.message || String(err);
	return String(err);
}

function requireSessionId(params: any, method: string): string {
	const raw = params?.sessionId ?? params?.session_id ?? params?.id;
	if (typeof raw !== "string" || raw.trim() === "") {
		throw new Error(`${method} requires a 'sessionId' parameter`);
	}
	return raw;
}

function removePidFile(pidFile: string): void {
	try {
		if (!existsSync(pidFile)) return;
		const content = readFileSync(pidFile, "utf8").trim();
		// Only remove our own pid file; never clobber a newer daemon's.
		if (content === String(process.pid) || content === "") {
			rmSync(pidFile, { force: true });
		}
	} catch {
		// best effort
	}
}

export async function startDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
	const runtime = opts.runtime ?? new InceptionRuntime();
	ensureDirs();
	const paths = getPaths();
	const useTcp = opts.tcp !== undefined || (opts.socketPath === undefined && useTcpTransport());
	const socketPath = opts.socketPath ?? paths.socketFile;
	if (!useTcp) {
		const socketDir = dirname(socketPath);
		if (socketDir && !existsSync(socketDir)) {
			mkdirSync(socketDir, { recursive: true });
		}
	}
	const tcpConfig = useTcp
		? {
				host: opts.tcp?.host ?? "127.0.0.1",
				port: opts.tcp?.port ?? 0,
				token: opts.tcp?.token ?? randomToken(),
			}
		: undefined;
	const pidFile = paths.pidFile;

	let stopping = false;
	let stopScheduled = false;
	let stopPromise: Promise<void> | null = null;
	let idleTimer: ReturnType<typeof setInterval> | null = null;
	let offEvents: (() => void) | null = null;
	let resolveStopped!: () => void;
	const stopped = new Promise<void>((resolve) => {
		resolveStopped = resolve;
	});

	let server: RpcServer;

	const idleTimeoutMs =
		typeof opts.idleTimeoutMs === "number" && Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0
			? opts.idleTimeoutMs
			: IDLE_TIMEOUT_MS;
	const idleCheckIntervalMs =
		typeof opts.idleCheckIntervalMs === "number" &&
		Number.isFinite(opts.idleCheckIntervalMs) &&
		opts.idleCheckIntervalMs > 0
			? opts.idleCheckIntervalMs
			: Math.min(IDLE_CHECK_INTERVAL_MS, Math.max(10, Math.floor(idleTimeoutMs / 4)));

	// Fire-and-forget stop used by signals, the idle timer, and daemon.stop.
	// Logs failures instead of leaving an unhandled promise rejection behind.
	const requestStop = () => {
		stop().catch((err) => {
			try {
				process.stderr.write(`[inception daemon] stop error: ${errMessage(err)}\n`);
			} catch {
				// stderr may be closed
			}
		});
	};

	const onSignal = () => {
		requestStop();
	};
	// Closing the launching terminal delivers SIGHUP; a background daemon must survive
	// it so agents keep working autonomously after the UI detaches.
	const onHup = () => {};

	const dispatch = async (req: RpcRequest): Promise<any> => {
		const params: any = req.params ?? {};
		switch (req.method) {
			case "ping":
				return {
					ok: true,
					version: VERSION,
					pid: process.pid,
					maxAgents: runtime.getMaxAgents(),
					slots: runtime.getSlots(),
				};

			case "session.create":
				return await runtime.createSession({ cwd: params.cwd, title: params.title });

			case "session.list":
				return {
					sessions: runtime.listSessions(),
					maxAgents: runtime.getMaxAgents(),
					slots: runtime.getSlots(),
				};

			case "session.attach": {
				const sessionId = requireSessionId(params, "session.attach");
				const snapshot = runtime.attachSnapshot(sessionId);
				if (!snapshot) throw new Error(`Session not found: ${sessionId}`);
				return snapshot;
			}

			case "session.prompt": {
				const sessionId = requireSessionId(params, "session.prompt");
				// An image-only prompt may omit `text`; anything else must send a string.
				const hasImages = Array.isArray(params.images) && params.images.length > 0;
				const text = typeof params.text === "string" ? params.text : hasImages ? "" : null;
				if (text === null) {
					throw new Error("session.prompt requires a string 'text' parameter");
				}
				const displayText = typeof params.displayText === "string" ? params.displayText : undefined;
				return await runtime.prompt(sessionId, text, params.images, displayText);
			}

			case "agent.cancel": {
				const sessionId = requireSessionId(params, "agent.cancel");
				const target = params.target ?? params.name ?? params.agentId ?? params.agent ?? params.id ?? "me";
				if (typeof target !== "string" || target.trim() === "") {
					throw new Error("agent.cancel requires a 'target' parameter");
				}
				return await runtime.cancelAgent(sessionId, target, Boolean(params.subtree));
			}

			case "session.delete": {
				const sessionId = requireSessionId(params, "session.delete");
				return await runtime.deleteSession(sessionId);
			}

			case "wire.clear": {
				const sessionId = requireSessionId(params, "wire.clear");
				return await runtime.clearWire(sessionId);
			}

			case "providers.list":
				return runtime.listProvidersInfo();

			case "providers.add":
				return await runtime.addProvider(params);

			case "providers.use":
				return await runtime.useProvider(params);

			case "providers.remove":
				return await runtime.removeProvider(params.name ?? params.provider);

			case "providers.detect":
				return await runtime.detectProviderModels(params);

			case "models.list":
				return await runtime.listModels(params);

			case "model.get":
				return runtime.getModelInfo();

			case "model.set":
				if (params.model === undefined || params.model === null || String(params.model).trim() === "") {
					throw new Error("model.set requires a non-empty 'model' parameter (use 'auto' to auto-detect)");
				}
				return await runtime.setModel(params.model, params.provider);

			case "maxagents.get":
				return { max: runtime.getMaxAgents(), slots: runtime.getSlots() };

			case "maxagents.set": {
				const raw = params.max ?? params.value ?? params.n ?? params.maxAgents;
				const missing = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
				const max = missing ? Number.NaN : typeof raw === "number" ? raw : Number(raw);
				if (!Number.isFinite(max) || !Number.isInteger(max) || max < 0) {
					throw new Error("maxagents.set requires a non-negative integer 'max' parameter");
				}
				const slots = await runtime.setMaxAgents(max);
				return { max: runtime.getMaxAgents(), slots };
			}

			case "context.get": {
				const sessionId = requireSessionId(params, "context.get");
				const ref = params.agent ?? params.agentRef ?? params.name;
				return runtime.contextInfo(sessionId, typeof ref === "string" && ref.trim() ? ref : undefined);
			}

			case "agent.compact": {
				const sessionId = requireSessionId(params, "agent.compact");
				const ref = params.agent ?? params.agentRef ?? params.name;
				return await runtime.compactAgent(sessionId, typeof ref === "string" && ref.trim() ? ref : undefined);
			}

			case "rag.search": {
				const sessionId = requireSessionId(params, "rag.search");
				const query = typeof params.query === "string" ? params.query : String(params.q ?? "");
				const ref = params.agent ?? params.agentRef ?? params.name;
				const limit =
					params.limit !== undefined && Number.isFinite(Number(params.limit)) ? Number(params.limit) : undefined;
				const before =
					params.before !== undefined && Number.isFinite(Number(params.before)) ? Number(params.before) : undefined;
				const res = runtime.ragSearch(sessionId, query, {
					...(limit !== undefined ? { limit } : {}),
					...(typeof ref === "string" && ref.trim() ? { agent: ref.trim() } : {}),
					...(before !== undefined ? { before } : {}),
				});
				return { ...res, text: formatRecallResult(res) };
			}

			case "daemon.stop": {
				// Defer so the RPC reply is written to the socket before the server closes.
				// The timer stays referenced so the daemon cannot exit before stopping.
				if (!stopping && !stopScheduled) {
					stopScheduled = true;
					setTimeout(() => {
						stopScheduled = false;
						requestStop();
					}, STOP_REPLY_GRACE_MS);
				}
				return { ok: true };
			}

			default:
				throw new Error(`Unknown RPC method: ${req.method}`);
		}
	};

	const handleRequest = async (req: RpcRequest): Promise<any> => {
		try {
			return await dispatch(req);
		} catch (err) {
			throw err instanceof Error ? err : new Error(errMessage(err));
		}
	};

	async function stop(): Promise<void> {
		if (stopPromise) return stopPromise;
		stopping = true;
		stopPromise = (async () => {
			if (idleTimer) {
				clearInterval(idleTimer);
				idleTimer = null;
			}
			unregisterSignals();
			if (offEvents) {
				try {
					offEvents();
				} catch {
					// ignore
				}
				offEvents = null;
			}
			removeEndpointFile(process.pid);
			removePidFile(pidFile);

			let firstError: unknown = null;
			try {
				await server.close();
			} catch (err) {
				firstError = firstError ?? err;
			}
			try {
				await runtime.flush();
			} catch (err) {
				firstError = firstError ?? err;
			}
			try {
				await runtime.shutdown();
			} catch (err) {
				firstError = firstError ?? err;
			}
			if (firstError) throw firstError instanceof Error ? firstError : new Error(errMessage(firstError));
		})();
		void stopPromise.then(
			() => resolveStopped(),
			() => resolveStopped(),
		);
		return stopPromise;
	}

	let idleSince: number | null = null;
	const checkIdle = () => {
		if (stopping) return;
		let busy = false;
		try {
			if (server.clientCount > 0) {
				busy = true;
			} else {
				const slots = runtime.getSlots();
				if (slots.running > 0 || slots.queued > 0) busy = true;
			}
		} catch {
			return;
		}
		if (busy) {
			idleSince = null;
			return;
		}
		const now = Date.now();
		if (idleSince === null) {
			idleSince = now;
			return;
		}
		if (now - idleSince >= idleTimeoutMs) {
			requestStop();
		}
	};

	server = new RpcServer(
		useTcp
			? { tcp: tcpConfig, onRequest: handleRequest }
			: { socketPath, onRequest: handleRequest },
	);

	offEvents = runtime.onEvent((ev: RuntimeEvent) => {
		try {
			server.broadcast(ev.event, ev.data, ev.sessionId);
		} catch {
			// never let a client/broadcast error break the runtime
		}
	});

	const registerSignals = () => {
		for (const [sig, handler] of [
			["SIGINT", onSignal],
			["SIGTERM", onSignal],
			["SIGHUP", onHup],
		] as const) {
			try {
				process.on(sig, handler);
			} catch {
				// Not all signals exist on every platform (e.g. Windows).
			}
		}
	};
	const unregisterSignals = () => {
		for (const [sig, handler] of [
			["SIGINT", onSignal],
			["SIGTERM", onSignal],
			["SIGHUP", onHup],
		] as const) {
			try {
				process.off(sig, handler);
			} catch {
				// ignore
			}
		}
	};
	registerSignals();

	try {
		await server.start();
		if (stopping) {
			// A stop (signal) raced with startup: wait for cleanup and report the cancellation
			// instead of writing a stale pid file or starting an orphaned idle timer.
			try {
				await stop();
			} catch {
				// Cleanup errors are reported via the catch block below.
			}
			throw new Error("Daemon startup was cancelled");
		}
		const tmpPid = `${pidFile}.${process.pid}.tmp`;
		writeFileSync(tmpPid, `${process.pid}\n`, { mode: 0o600 });
		try {
			// Use rename for atomic pid file update.
			renameSync(tmpPid, pidFile);
		} catch {
			writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 });
			try {
				rmSync(tmpPid, { force: true });
			} catch {
				// ignore
			}
		}
		if (useTcp && tcpConfig) {
			const addr: any = server.address();
			const port = typeof addr?.port === "number" ? addr.port : tcpConfig.port;
			const host = typeof addr?.host === "string" && addr.host ? addr.host : tcpConfig.host;
			writeEndpointFile({
				transport: "tcp",
				host,
				port,
				token: tcpConfig.token,
				pid: process.pid,
				startedAt: Date.now(),
			});
		} else {
			writeEndpointFile({
				transport: "unix",
				socketPath,
				pid: process.pid,
				startedAt: Date.now(),
			});
		}
	} catch (err) {
		// Clean up partial startup.
		unregisterSignals();
		if (offEvents) {
			try {
				offEvents();
			} catch {
				// ignore
			}
			offEvents = null;
		}
		removeEndpointFile(process.pid);
		removePidFile(pidFile);
		try {
			await server.close();
		} catch {
			// ignore
		}
		try {
			await runtime.shutdown();
		} catch {
			// ignore
		}
		throw err instanceof Error ? err : new Error(errMessage(err));
	}

	// Start idle tracking immediately: if the daemon starts with no clients and
	// nothing running, it should still auto-exit after 15 minutes.
	idleSince = Date.now();
	idleTimer = setInterval(checkIdle, idleCheckIntervalMs);
	const maybeUnref = idleTimer as any;
	if (maybeUnref && typeof maybeUnref.unref === "function") maybeUnref.unref();
	// Re-check right away so a busy runtime resets idleSince promptly.
	checkIdle();

	return { runtime, server, stop, stopped };
}

if (import.meta.main) {
	startDaemon()
		.then(() => {
			// Keep running until stopped by signal, idle timeout, or daemon.stop.
		})
		.catch((err) => {
			process.stderr.write(`[inception daemon] ${errMessage(err)}\n`);
			process.exit(1);
		});
}
