/**
 * Small cross-platform filesystem helpers.
 */

import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";

const RESERVED_DEVICE_BASE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** True when a file/dir name is a reserved DOS device name on Windows (CON, NUL, COM1, ...). */
export function isReservedDeviceName(name: string): boolean {
	const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
	const stem = base.split(".")[0].trim();
	return RESERVED_DEVICE_BASE.test(stem);
}

/** True when a name is unusable as a Windows path component (reserved device or trailing dot/space). */
export function isWindowsUnsafeName(name: string): boolean {
	const base = String(name ?? "").split(/[\\/]/).pop() ?? "";
	if (!base) return true;
	if (/[. ]$/.test(base)) return true;
	if (base.includes(":")) return true;
	return isReservedDeviceName(base);
}

function block(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		// ignore
	}
}

/**
 * Atomically write a file (tmp + rename), with retries and a direct-write
 * fallback for Windows where an open target can make rename fail with
 * EPERM/EBUSY (antivirus, indexer, concurrent reader).
 */
export function atomicWriteFile(
	file: string,
	data: string | Uint8Array,
	opts: { mode?: number } = {},
): void {
	const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	const writeOpts = opts.mode !== undefined ? { mode: opts.mode } : undefined;
	writeFileSync(tmp, data, writeOpts);
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			renameSync(tmp, file);
			return;
		} catch {
			if (attempt === 4) break;
			block(20 * (attempt + 1));
		}
	}
	try {
		writeFileSync(file, data, writeOpts);
	} finally {
		try {
			rmSync(tmp, { force: true });
		} catch {
			// ignore cleanup failure
		}
	}
	if (opts.mode !== undefined) {
		try {
			// Keep best-effort mode semantics even on the fallback path.
			chmodSync(file, opts.mode);
		} catch {
			// ignore
		}
	}
}
