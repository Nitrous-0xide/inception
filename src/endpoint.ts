/**
 * Cross-platform daemon endpoint discovery.
 *
 * POSIX uses a Unix domain socket (permission-protected by the home directory).
 * Windows uses a loopback TCP listener with a random bearer token; the token is
 * written to `<INCEPTION_HOME>/daemon.json` (mode 0600) so only the local user
 * who can read the file can connect. `INCEPTION_TRANSPORT=tcp` can force the
 * TCP transport on POSIX too (useful for testing the Windows path).
 */

import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { getPaths } from "./config";
import type { RpcEndpoint } from "./protocol";

export interface DaemonEndpointFile {
	transport: "unix" | "tcp";
	socketPath?: string;
	host?: string;
	port?: number;
	token?: string;
	pid?: number;
	startedAt?: number;
}

export function useTcpTransport(): boolean {
	return process.platform === "win32" || process.env.INCEPTION_TRANSPORT === "tcp";
}

export function randomToken(): string {
	return randomBytes(24).toString("hex");
}

export function readEndpointFile(): DaemonEndpointFile | null {
	try {
		const file = getPaths().endpointFile;
		if (!existsSync(file)) return null;
		const raw = JSON.parse(readFileSync(file, "utf8"));
		if (!raw || typeof raw !== "object") return null;
		if (raw.transport !== "unix" && raw.transport !== "tcp") return null;
		if (raw.transport === "tcp") {
			if (typeof raw.port !== "number" || !Number.isFinite(raw.port) || raw.port <= 0) return null;
			return {
				transport: "tcp",
				host: typeof raw.host === "string" && raw.host ? raw.host : "127.0.0.1",
				port: raw.port,
				token: typeof raw.token === "string" ? raw.token : undefined,
				pid: typeof raw.pid === "number" ? raw.pid : undefined,
				startedAt: typeof raw.startedAt === "number" ? raw.startedAt : undefined,
			};
		}
		const socketPath =
			typeof raw.socketPath === "string" && raw.socketPath ? raw.socketPath : getPaths().socketFile;
		return {
			transport: "unix",
			socketPath,
			pid: typeof raw.pid === "number" ? raw.pid : undefined,
			startedAt: typeof raw.startedAt === "number" ? raw.startedAt : undefined,
		};
	} catch {
		return null;
	}
}

export function writeEndpointFile(ep: DaemonEndpointFile): void {
	const file = getPaths().endpointFile;
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(ep, null, 2) + "\n", { mode: 0o600 });
	try {
		renameSync(tmp, file);
	} catch {
		// Windows can fail rename when the target is momentarily locked; fall back.
		writeFileSync(file, JSON.stringify(ep, null, 2) + "\n", { mode: 0o600 });
		try {
			rmSync(tmp, { force: true });
		} catch {
			// ignore
		}
	}
}

export function removeEndpointFile(pid?: number): void {
	try {
		const file = getPaths().endpointFile;
		if (!existsSync(file)) return;
		const current = readEndpointFile();
		if (pid !== undefined && current?.pid !== undefined && current.pid !== pid) return;
		rmSync(file, { force: true });
	} catch {
		// best effort
	}
}

export function toRpcEndpoint(ep: DaemonEndpointFile): string | RpcEndpoint {
	if (ep.transport === "tcp") {
		return { transport: "tcp", host: ep.host ?? "127.0.0.1", port: ep.port!, token: ep.token };
	}
	return ep.socketPath ?? getPaths().socketFile;
}
