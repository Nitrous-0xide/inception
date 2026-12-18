/**
 * Self-update for standalone (compiled) INCEPTION binaries.
 *
 * On each CLI start the binary asks GitHub for the latest release tag
 * (`/releases/latest` redirect, with API fallback), compares it to VERSION,
 * and if newer downloads the matching platform asset, verifies its SHA-256
 * against SHA256SUMS, atomically replaces itself, and re-executes the new
 * binary with the same arguments.
 *
 * If the install directory is not writable (e.g. system-wide /usr/local/bin or
 * Program Files owned by root/admin), the update is installed to a per-user
 * cache at `$INCEPTION_HOME/bin/inception[.exe]` (with a `.version` sidecar)
 * and executed from there on this and future starts.
 *
 * Disabled automatically in development/source mode (`bun src/cli.ts`) and for
 * the internal `--daemon` child. Override/disable with:
 *   INCEPTION_NO_UPDATE=1            skip update checks entirely
 *   INCEPTION_UPDATE_BASE=<url>      replace https://github.com/Nitrous-0xide/inception
 *   INCEPTION_RELEASE_URL=<url>      replace the release download base URL
 *   INCEPTION_UPDATE_TIMEOUT_MS=<n>  latest-release check timeout (default 2500)
 *   INCEPTION_UPDATE_DEBUG=1         print update diagnostics to stderr
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	accessSync,
	chmodSync,
	constants as fsConstants,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { getPaths } from "./config";
import { VERSION } from "./version";

export interface UpdateResult {
	updated: boolean;
	/** Normalized version (e.g. "0.1.2") when updated. */
	version?: string;
	/** Executable path to re-exec (updated primary binary or per-user cache). */
	exePath?: string;
	/** True when an already-downloaded cached update is being re-used (no fresh download). */
	alreadyCached?: boolean;
	error?: string;
}

export type Semver = [number, number, number];

export function parseSemver(input: string): Semver | null {
	const m = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(String(input ?? "").trim());
	if (!m) return null;
	const major = Number.parseInt(m[1], 10);
	const minor = Number.parseInt(m[2], 10);
	const patch = Number.parseInt(m[3], 10);
	if (![major, minor, patch].every(Number.isFinite)) return null;
	return [major, minor, patch];
}

export function compareSemver(a: Semver, b: Semver): number {
	for (let i = 0; i < 3; i++) {
		if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
	}
	return 0;
}

export function normalizeVersionTag(tag: string): string {
	const parsed = parseSemver(tag);
	return parsed ? `${parsed[0]}.${parsed[1]}.${parsed[2]}` : String(tag ?? "").trim().replace(/^v/i, "");
}

export function isNewerVersion(latest: string, current: string): boolean {
	const a = parseSemver(latest);
	const b = parseSemver(current);
	if (!a || !b) return false;
	return compareSemver(a, b) > 0;
}

/** Release asset name for the current (or given) platform/architecture. */
export function selectAssetName(
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | null {
	if (platform === "linux") {
		if (arch === "x64") return "inception-linux-x64";
		if (arch === "arm64") return "inception-linux-arm64";
		return null;
	}
	if (platform === "win32") {
		if (arch === "x64") return "inception-windows-x64.exe";
		if (arch === "arm64") return "inception-windows-arm64.exe";
		return null;
	}
	return null;
}

/** True when running as a compiled standalone binary (not `bun src/cli.ts`). */
export function isStandaloneBinary(): boolean {
	if (import.meta.dir.includes("$bunfs") || import.meta.dir.includes("~BUN")) return true;
	if (process.execPath && !/(^|[\\/])bun(\.exe)?$/i.test(process.execPath)) return true;
	return false;
}

/** Parse a SHA256SUMS file and return the expected hash for `asset` (lowercase) or null. */
export function expectedHashFromSums(text: string, asset: string): string | null {
	for (const rawLine of String(text ?? "").split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const parts = line.split(/\s+/);
		if (parts.length < 2) continue;
		const hash = parts[0]?.toLowerCase() ?? "";
		const name = (parts[1] ?? "").replace(/^\*/, "").trim();
		if (name === asset && /^[0-9a-f]{64}$/.test(hash)) return hash;
	}
	return null;
}

function debugLog(msg: string): void {
	if (process.env.INCEPTION_UPDATE_DEBUG === "1" || process.env.INCEPTION_UPDATE_DEBUG === "true") {
		try {
			process.stderr.write(`[inception update] ${msg}\n`);
		} catch {
			// ignore
		}
	}
}

function updateBaseUrl(): string {
	return (process.env.INCEPTION_UPDATE_BASE || "https://github.com/Nitrous-0xide/inception").replace(/\/+$/, "");
}

function downloadBaseUrl(tag: string): string {
	if (process.env.INCEPTION_RELEASE_URL) return process.env.INCEPTION_RELEASE_URL.replace(/\/+$/, "");
	return `${updateBaseUrl()}/releases/download/${tag}`;
}

async function fetchLatestTag(base: string, timeoutMs: number): Promise<string | null> {
	const userAgent = `inception/${VERSION}`;
	const timeout = () => AbortSignal.timeout(Math.max(150, timeoutMs));
	try {
		const res = await fetch(`${base}/releases/latest`, {
			redirect: "manual",
			headers: { "User-Agent": userAgent, Accept: "application/json, text/html" },
			signal: timeout(),
		});
		const loc = res.headers.get("location") ?? res.headers.get("Location") ?? "";
		const m = /\/releases\/tag\/([^/?#\s]+)/i.exec(loc);
		if (m) return decodeURIComponent(m[1]);
		if (res.ok) {
			const ct = (res.headers.get("content-type") ?? "").toLowerCase();
			if (ct.includes("json")) {
				try {
					const j: any = await res.json();
					if (typeof j?.tag_name === "string") return j.tag_name;
				} catch {
					// ignore
				}
			}
		}
	} catch (err: any) {
		debugLog(`latest check failed: ${err?.message ?? err}`);
	}
	// GitHub API fallback when the redirect could not be followed (e.g. rate-limited proxy).
	if (/github\.com/i.test(base)) {
		try {
			const res = await fetch("https://api.github.com/repos/Nitrous-0xide/inception/releases/latest", {
				headers: { "User-Agent": userAgent, Accept: "application/vnd.github+json" },
				signal: timeout(),
			});
			if (res.ok) {
				const j: any = await res.json();
				if (typeof j?.tag_name === "string") return j.tag_name;
			}
		} catch (err: any) {
			debugLog(`API fallback failed: ${err?.message ?? err}`);
		}
	}
	return null;
}

async function fetchText(url: string, timeoutMs: number): Promise<string | null> {
	try {
		const res = await fetch(url, {
			headers: { "User-Agent": `inception/${VERSION}` },
			signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
		});
		if (!res.ok) return null;
		return await res.text();
	} catch {
		return null;
	}
}

async function downloadToFile(url: string, dest: string, timeoutMs = 180_000): Promise<void> {
	const res = await fetch(url, {
		headers: { "User-Agent": `inception/${VERSION}` },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
	const writer = Bun.file(dest).writer();
	const reader = res.body.getReader();
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value && value.length) await writer.write(value);
		}
		await writer.end();
	} catch (err) {
		try {
			await writer.end();
		} catch {
			// ignore
		}
		throw err;
	}
}

export async function sha256File(path: string): Promise<string> {
	return await new Promise<string>((resolve, reject) => {
		const hash = createHash("sha256");
		const stream = createReadStream(path);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolve(hash.digest("hex")));
		stream.on("error", reject);
	});
}

function canWriteDir(dir: string): boolean {
	try {
		const probe = join(dir, `.inception-write-test-${process.pid}-${Date.now()}`);
		writeFileSync(probe, "");
		rmSync(probe, { force: true });
		return true;
	} catch {
		return false;
	}
}

function cleanupStaleBinaries(dir: string, baseName: string): void {
	try {
		if (!existsSync(dir)) return;
		for (const entry of readdirSync(dir)) {
			if (entry.startsWith(`.${baseName}.update-`) || entry.startsWith(`${baseName}.old-`)) {
				try {
					rmSync(join(dir, entry), { force: true });
				} catch {
					// still locked (e.g. Windows old exe) — try again next start
				}
			}
		}
	} catch {
		// ignore
	}
}

function resolveExecutablePath(): string {
	const raw = process.execPath;
	try {
		return realpathSync(raw);
	} catch {
		return raw;
	}
}

export function installBinary(tmpPath: string, targetPath: string): void {
	const dir = dirname(targetPath);
	mkdirSync(dir, { recursive: true });
	const base = basename(targetPath);
	cleanupStaleBinaries(dir, base);
	const staged = join(dir, `.${base}.update-${process.pid}-${Date.now()}`);
	copyFileSync(tmpPath, staged);
	try {
		chmodSync(staged, 0o755);
	} catch {
		// Windows ignores POSIX mode bits
	}
	if (process.platform === "win32") {
		// Windows cannot overwrite a running executable, but it can rename it.
		const old = `${targetPath}.old-${process.pid}-${Date.now()}`;
		let movedOld = false;
		if (existsSync(targetPath)) {
			renameSync(targetPath, old);
			movedOld = true;
		}
		try {
			renameSync(staged, targetPath);
		} catch (err) {
			if (movedOld) {
				try {
					renameSync(old, targetPath);
				} catch {
					// restore failed; leave old file for manual recovery
				}
			}
			try {
				rmSync(staged, { force: true });
			} catch {
				// ignore
			}
			throw err;
		}
		// Usually fails while the old exe is still running; next start cleans it up.
		try {
			rmSync(old, { force: true });
		} catch {
			// ignore
		}
	} else {
		// POSIX rename atomically replaces the target even while it is running.
		renameSync(staged, targetPath);
	}
}

function readCacheVersion(versionFile: string): string {
	try {
		return existsSync(versionFile) ? readFileSync(versionFile, "utf8").trim() : "";
	} catch {
		return "";
	}
}

/**
 * Check for and apply an update. Never throws; returns { updated:false } on
 * failure/no-op. Caller should re-exec `exePath` when `updated` is true.
 */
export async function maybeSelfUpdate(): Promise<UpdateResult> {
	// One-shot guard set on the re-exec'd child: clear it so it isn't inherited
	// by the daemon/agents, and skip this start's check.
	if (process.env.INCEPTION_JUST_UPDATED) {
		delete process.env.INCEPTION_JUST_UPDATED;
		return { updated: false };
	}
	const disable = process.env.INCEPTION_NO_UPDATE;
	if (disable === "1" || disable === "true" || disable === "yes") return { updated: false };
	if (!isStandaloneBinary()) return { updated: false };

	const currentRaw = process.env.INCEPTION_VERSION_OVERRIDE || VERSION;
	// Never leak a test override into the re-exec'd child or daemon.
	delete process.env.INCEPTION_VERSION_OVERRIDE;

	const timeoutMs = Number.parseInt(process.env.INCEPTION_UPDATE_TIMEOUT_MS ?? "", 10);
	const checkTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 30_000) : 2500;

	try {
		const base = updateBaseUrl();
		const tag = await fetchLatestTag(base, checkTimeout);
		if (!tag) {
			debugLog("could not determine latest release tag");
			return { updated: false };
		}
		const latest = parseSemver(tag);
		const current = parseSemver(currentRaw);
		if (!latest || !current) return { updated: false };
		if (compareSemver(latest, current) <= 0) {
			debugLog(`up to date (current ${currentRaw}, latest ${tag})`);
			return { updated: false };
		}
		const asset = selectAssetName();
		if (!asset) return { updated: false };
		const normalized = `${latest[0]}.${latest[1]}.${latest[2]}`;
		const dlBase = downloadBaseUrl(tag);

		// Pick the install target: the running executable if its directory is writable,
		// otherwise a per-user cache under $INCEPTION_HOME/bin.
		const exePath = resolveExecutablePath();
		const exeDir = dirname(exePath);
		const baseName = process.platform === "win32" ? "inception.exe" : "inception";
		const cacheDir = join(getPaths().home, "bin");
		const cachePath = join(cacheDir, baseName);
		const cacheVersion = join(cacheDir, `${baseName}.version`);
		const isCacheBinary =
			exePath === cachePath || (existsSync(cachePath) && realpathOrSelf(cachePath) === realpathOrSelf(exePath));
		let targetPath = exePath;
		let cacheVersionFile: string | null = isCacheBinary ? cacheVersion : null;
		let useCache = false;

		if (!isCacheBinary && existsSync(exePath) && canWriteDir(exeDir)) {
			targetPath = exePath;
		} else if (isCacheBinary) {
			targetPath = exePath;
			cacheVersionFile = cacheVersion;
		} else {
			try {
				mkdirSync(cacheDir, { recursive: true });
			} catch {
				// fall through: cache dir creation failed
			}
			if (canWriteDir(cacheDir) || existsSync(cachePath)) {
				const cached = readCacheVersion(cacheVersion);
				const cachedParsed = parseSemver(cached);
				if (existsSync(cachePath) && cachedParsed && compareSemver(cachedParsed, latest) === 0) {
					debugLog(`using cached update at ${cachePath} (${normalized})`);
					return { updated: true, version: normalized, exePath: cachePath, alreadyCached: true };
				}
				targetPath = cachePath;
				cacheVersionFile = cacheVersion;
				useCache = true;
			} else {
				debugLog("install directory and user cache are not writable");
				return { updated: false, error: "no writable install location" };
			}
		}

		cleanupStaleBinaries(dirname(targetPath), basename(targetPath));

		// Fetch checksum (required). Abort update if unavailable/missing.
		const sums = await fetchText(`${dlBase}/SHA256SUMS`, 15_000);
		const expected = sums ? expectedHashFromSums(sums, asset) : null;
		if (!expected) {
			debugLog("SHA256SUMS unavailable or missing entry; refusing unverified update");
			return { updated: false, error: "missing checksum" };
		}

		const tmpFile = join(tmpdir(), `inception-update-${process.pid}-${Date.now()}${process.platform === "win32" ? ".exe" : ""}`);
		try {
			debugLog(`downloading ${dlBase}/${asset} (${normalized})`);
			await downloadToFile(`${dlBase}/${asset}`, tmpFile);
			const actual = await sha256File(tmpFile);
			if (actual !== expected) {
				debugLog(`checksum mismatch (expected ${expected}, got ${actual})`);
				return { updated: false, error: "checksum mismatch" };
			}
			try {
				installBinary(tmpFile, targetPath);
			} catch (err: any) {
				// If replacing the primary binary failed (race/permission), try the cache.
				if (!useCache) {
					try {
						mkdirSync(cacheDir, { recursive: true });
						if (canWriteDir(cacheDir)) {
							installBinary(tmpFile, cachePath);
							try {
								writeFileSync(cacheVersion, `${normalized}\n`);
							} catch {
								// ignore
							}
							return { updated: true, version: normalized, exePath: cachePath };
						}
					} catch {
						// fall through to error
					}
				}
				debugLog(`install failed: ${err?.message ?? err}`);
				return { updated: false, error: String(err?.message ?? err) };
			}
			if (cacheVersionFile) {
				try {
					writeFileSync(cacheVersionFile, `${normalized}\n`);
				} catch {
					// ignore; next start will re-download if needed
				}
			}
			debugLog(`updated to ${normalized} at ${targetPath}`);
			return { updated: true, version: normalized, exePath: targetPath };
		} finally {
			try {
				rmSync(tmpFile, { force: true });
			} catch {
				// ignore
			}
		}
	} catch (err: any) {
		debugLog(`update error: ${err?.message ?? err}`);
		return { updated: false, error: String(err?.message ?? err) };
	}
}

function realpathOrSelf(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return p;
	}
}
