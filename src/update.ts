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
 * While the asset is downloading a single live progress line is written to
 * STDERR (never stdout, which would corrupt `-p` print mode and the TUI):
 *   `inception: downloading v0.1.6 — 41% [██████░░░░░░░░░░] 48.1/115.8 MB`
 * On a TTY the line is redrawn in place with `\r` (throttled to <= 10/s);
 * when stderr is redirected only the start line, every 10% step and the final
 * 100% line are printed, each on its own line.
 *
 * Disabled automatically in development/source mode (`bun src/cli.ts`) and for
 * the internal `--daemon` child. Override/disable with:
 *   INCEPTION_NO_UPDATE=1            skip update checks entirely
 *   INCEPTION_UPDATE_BASE=<url>      replace https://github.com/Nitrous-0xide/inception
 *   INCEPTION_RELEASE_URL=<url>      replace the release download base URL
 *   INCEPTION_UPDATE_TIMEOUT_MS=<n>  latest-release check timeout (default 2500)
 *   INCEPTION_UPDATE_DEBUG=1         print update diagnostics to stderr
 *   INCEPTION_UPDATE_QUIET=1         suppress the download progress output (errors still print)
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

/* ------------------------------------------------------------------ *
 * Download progress reporting (stderr only — never stdout)
 * ------------------------------------------------------------------ */

const MB = 1024 * 1024;
const DEFAULT_BAR_WIDTH = 16;
/** Minimum gap between redraws: 100ms => at most 10 redraws/second. */
const DEFAULT_THROTTLE_MS = 100;
/** Minimum gap between byte-only (no Content-Length) lines when not a TTY. */
const NO_TOTAL_STEP_MS = 1000;

export interface ProgressOutputOptions {
	/** Version being downloaded (e.g. "0.1.6"), shown in the progress line. */
	version?: string;
	/**
	 * Suppress the progress output (the bar, the status notes). Defaults to
	 * INCEPTION_UPDATE_QUIET=1|true|yes. The failure line is never suppressed.
	 */
	quiet?: boolean;
	/** Force in-place `\r` redraws (TTY) or one-line-per-step output (non-TTY). Default: process.stderr.isTTY. */
	tty?: boolean;
	/** Sink for progress output. Defaults to process.stderr.write — never stdout. */
	write?: (chunk: string) => void;
	/** Minimum ms between redraws (default 100). */
	throttleMs?: number;
	/** Progress bar width in characters (default 16, shrunk on narrow TTYs). */
	barWidth?: number;
	/** Injectable clock (ms), for tests. */
	now?: () => number;
}

export interface ProgressReporter {
	/**
	 * Render the 0% start line once the total is known. A no-op without a
	 * finite, positive total (a bar-less `— 0.0 MB` line before the download
	 * starts would be noise), so `update()` is what starts the output in that
	 * case. `downloadToFile` reports the start line itself; this exists for
	 * callers/tests that know the size up front.
	 */
	begin(total?: number | null): void;
	/** Report download progress. `done` forces the final line past the throttle. */
	update(received: number, total: number | null, done?: boolean): void;
	/** Terminate the live line so following output starts on a fresh row (idempotent). */
	finish(): void;
	/** Print a short `inception: <message>` status line. */
	note(message: string): void;
	/** Terminate the live line and print `inception: update failed (<reason>)`. */
	fail(reason: string): void;
}

/** True when INCEPTION_UPDATE_QUIET is set to a truthy value. */
export function isProgressQuiet(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.INCEPTION_UPDATE_QUIET;
	if (raw === undefined) return false;
	const v = String(raw).trim().toLowerCase();
	return v === "1" || v === "true" || v === "yes";
}

function stderrIsTty(): boolean {
	try {
		return Boolean((process.stderr as any)?.isTTY);
	} catch {
		return false;
	}
}

function stderrColumns(): number | null {
	try {
		const cols = Number((process.stderr as any)?.columns);
		return Number.isFinite(cols) && cols > 0 ? cols : null;
	} catch {
		return null;
	}
}

/** Default sink: stderr, wrapped so a broken pipe can never break the update. */
function defaultStderrWrite(chunk: string): void {
	try {
		process.stderr.write(chunk);
	} catch {
		// ignore: a write failure must not break the update path
	}
}

/** Bytes -> "48.1" (MiB, one decimal). */
export function formatMegabytes(bytes: number): string {
	const n = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
	return (n / MB).toFixed(1);
}

/**
 * Pure progress-line formatter (percentage is floored, never rounded up).
 * With a known total:  `inception: downloading v0.1.6 — 41% [██████░░░░░░░░░░] 48.1/115.8 MB`
 * Without a total:     `inception: downloading v0.1.6 — 48.1 MB`
 */
export function formatProgressLine(
	received: number,
	total: number | null = null,
	version: string = "",
	barWidth: number = DEFAULT_BAR_WIDTH,
): string {
	const head = version ? `inception: downloading v${version}` : "inception: downloading";
	const rec = Number.isFinite(received) && received > 0 ? received : 0;
	if (total !== null && Number.isFinite(total) && total > 0) {
		const pct = Math.max(0, Math.min(100, Math.floor((rec / total) * 100)));
		const width = Math.max(1, Math.min(80, Math.floor(barWidth)));
		const filled = Math.max(0, Math.min(width, Math.floor((pct / 100) * width)));
		const bar = "█".repeat(filled) + "░".repeat(width - filled);
		return `${head} — ${pct}% [${bar}] ${formatMegabytes(rec)}/${formatMegabytes(total)} MB`;
	}
	return `${head} — ${formatMegabytes(rec)} MB`;
}

function autoBarWidth(tty: boolean, columns: number | null): number {
	if (!tty || !columns) return DEFAULT_BAR_WIDTH;
	// Everything except the bar occupies up to 54 columns with a 3-part version
	// ("inception: downloading v0.1.6 — 100% [" + "] 115.8/115.8 MB").
	return Math.max(4, Math.min(DEFAULT_BAR_WIDTH, columns - 54));
}

/**
 * Create a progress reporter. Every write goes through a try/catch, and the
 * default sink is stderr — this never touches stdout.
 */
export function createProgressReporter(options: ProgressOutputOptions = {}): ProgressReporter {
	const version = options.version ?? "";
	const throttleRaw = Number(options.throttleMs ?? DEFAULT_THROTTLE_MS);
	const throttleMs = Number.isFinite(throttleRaw) ? Math.max(0, throttleRaw) : DEFAULT_THROTTLE_MS;
	const now = options.now ?? (() => Date.now());
	const quiet = options.quiet ?? isProgressQuiet();
	const tty = options.tty ?? stderrIsTty();
	const widthRaw = Math.floor(Number(options.barWidth ?? autoBarWidth(tty, stderrColumns())));
	const barWidth = Number.isFinite(widthRaw) ? Math.max(1, Math.min(80, widthRaw)) : DEFAULT_BAR_WIDTH;
	const sink = options.write ?? defaultStderrWrite;

	let started = false;
	let finished = false;
	let lastRenderAt = Number.NEGATIVE_INFINITY;
	let lastWidth = 0;
	let lastBucket = -1;
	let lastReceived = 0;
	let lastTotal: number | null = null;
	let lastLine = "";

	const writeChunk = (chunk: string): void => {
		try {
			sink(chunk);
		} catch {
			// a broken pipe / failing sink must never break the update
		}
	};

	const bucketOf = (received: number, total: number | null): number => {
		if (total === null || !Number.isFinite(total) || total <= 0) return -1;
		const pct = Math.max(0, Math.min(100, Math.floor((received / total) * 100)));
		return Math.floor(pct / 10);
	};

	/**
	 * End a live line without pretending the download completed: the final
	 * frame is followed by a newline, but no extra `100%` line is invented.
	 */
	function closeLine(): void {
		if (tty) writeChunk("\n");
		lastWidth = 0;
		finished = true;
		lastRenderAt = now();
	}

	function render(received: number, total: number | null, final: boolean): void {
		lastReceived = received;
		lastTotal = total;
		const line = formatProgressLine(received, total, version, barWidth);
		if (line === lastLine) {
			// Identical text: never redraw it. A final call only terminates the line
			// (a non-TTY line already ended with a newline, so nothing is written).
			if (final && tty) {
				writeChunk("\n");
				lastWidth = 0;
			}
			lastRenderAt = now();
			started = true;
			if (final) finished = true;
			return;
		}
		const wasEmpty = lastLine === "";
		lastLine = line;
		if (tty) {
			// Pad to the previous width so a shorter line cannot leave stale
			// characters behind (spaces rather than \x1b[2K, so legacy Windows
			// consoles without VT processing stay readable).
			const pad = lastWidth > line.length ? " ".repeat(lastWidth - line.length) : "";
			writeChunk(`\r${line}${pad}${final ? "\n" : ""}`);
			lastWidth = final ? 0 : line.length;
		} else {
			writeChunk(`${line}\n`);
			lastBucket = bucketOf(received, total);
		}
		// The very first line is drawn immediately; seeding the clock one window
		// back keeps the rate at <= 10 redraws/second from the start.
		lastRenderAt = wasEmpty ? now() - throttleMs : now();
		started = true;
		if (final) finished = true;
	}

	return {
		begin(total?: number | null): void {
			if (quiet || started) return;
			if (total === null || total === undefined) return;
			if (!Number.isFinite(total) || total <= 0) return;
			render(0, total, false);
		},
		update(received: number, total: number | null, done = false): void {
			if (quiet) return;
			lastReceived = received;
			lastTotal = total;
			if (done) {
				// A repeated `done` must not append line after line.
				if (finished) return;
				render(received, total, true);
				return;
			}
			if (finished) return; // nothing more to draw once the line is closed
			if (!started) {
				render(received, total, false);
				return;
			}
			const at = now();
			if (tty) {
				// Live redraws: at most ~10/second (100ms apart).
				if (at - lastRenderAt < throttleMs) return;
			} else {
				// Redirected stderr: no `\r` spam — the start line, one line per
				// 10% bucket and the final line. Gating on the bucket (not on the
				// clock) is what makes the output deterministic: a dense report
				// stream yields exactly the 0,10,...,100 steps. A sparse stream
				// (chunks 15% apart) prints one line per bucket it actually lands in.
				const bucket = bucketOf(received, total);
				if (bucket >= 0) {
					if (bucket <= lastBucket) return;
				} else if (at - lastRenderAt < Math.max(throttleMs, NO_TOTAL_STEP_MS)) {
					return;
				}
			}
			render(received, total, false);
		},
		finish(): void {
			if (quiet || finished) return;
			if (!started) {
				finished = true;
				return;
			}
			render(lastReceived, lastTotal, true);
		},
		note(message: string): void {
			if (quiet) return;
			if (started && !finished) render(lastReceived, lastTotal, true);
			writeChunk(`inception: ${message}\n`);
		},
		fail(reason: string): void {
			// Deliberately NOT gated on `quiet`: the quiet hatch silences progress and
			// informational lines, never the news that the update failed.
			if (!quiet && started && !finished) closeLine();
			writeChunk(`inception: update failed (${reason})\n`);
		},
	};
}

/** Compact, single-line failure reason for `inception: update failed (<reason>)`. */
function shortReason(err: any): string {
	const raw = String(err?.message ?? err ?? "unknown error")
		.replace(/\s+/g, " ")
		.trim();
	if (!raw) return "unknown error";
	return raw.length > 120 ? `${raw.slice(0, 117)}…` : raw;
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

/** Progress callback for `downloadToFile` (bytes received, total or null, finished?). */
export type DownloadProgress = (received: number, total: number | null, done: boolean) => void;

export async function downloadToFile(
	url: string,
	dest: string,
	timeoutMs = 180_000,
	onProgress?: DownloadProgress,
): Promise<void> {
	const res = await fetch(url, {
		headers: { "User-Agent": `inception/${VERSION}` },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!res.ok || !res.body) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
	// Content-Length drives the percentage/bar; without it we fall back to a byte counter.
	const rawTotal = res.headers.get("content-length");
	const parsedTotal = rawTotal === null ? Number.NaN : Number.parseInt(rawTotal, 10);
	const total = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
	let received = 0;
	const report = (done: boolean): void => {
		if (!onProgress) return;
		try {
			onProgress(received, total, done);
		} catch {
			// progress reporting must never break the download
		}
	};
	const writer = Bun.file(dest).writer();
	const reader = res.body.getReader();
	try {
		if (total !== null) report(false); // start line (0%) as soon as the size is known
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			if (value && value.length) {
				await writer.write(value);
				received += value.length;
				report(false);
			}
		}
		await writer.end();
		report(true); // always emit the final line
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

export interface SelfUpdateOptions {
	/** Treat this process as a standalone binary (bypasses isStandaloneBinary). Test hook. */
	standalone?: boolean;
	/** Override the install target path (tests point this at a temp file). */
	exePath?: string;
	/** Override the current version used for the up-to-date comparison. */
	version?: string;
	/** Progress output options (TTY/writer/quiet/throttle). */
	progress?: ProgressOutputOptions;
}

/**
 * Check for and apply an update. Never throws; returns { updated:false } on
 * failure/no-op. Caller should re-exec `exePath` when `updated` is true.
 */
export async function maybeSelfUpdate(options: SelfUpdateOptions = {}): Promise<UpdateResult> {
	// One-shot guard set on the re-exec'd child: clear it so it isn't inherited
	// by the daemon/agents, and skip this start's check.
	if (process.env.INCEPTION_JUST_UPDATED) {
		delete process.env.INCEPTION_JUST_UPDATED;
		return { updated: false };
	}
	const disable = process.env.INCEPTION_NO_UPDATE;
	if (disable === "1" || disable === "true" || disable === "yes") return { updated: false };
	if (!(options.standalone ?? isStandaloneBinary())) return { updated: false };

	const currentRaw = options.version ?? process.env.INCEPTION_VERSION_OVERRIDE ?? VERSION;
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
		const exePath = options.exePath ? realpathOrSelf(options.exePath) : resolveExecutablePath();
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
					// No download happens here: one short line at most.
					const cachedReporter = createProgressReporter({ ...options.progress, version: normalized });
					cachedReporter.note(`using cached update v${normalized}`);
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
			// Nothing has been printed yet (no download started) — stay silent like before.
			debugLog("SHA256SUMS unavailable or missing entry; refusing unverified update");
			return { updated: false, error: "missing checksum" };
		}

		const tmpFile = join(tmpdir(), `inception-update-${process.pid}-${Date.now()}${process.platform === "win32" ? ".exe" : ""}`);
		// Progress output only starts once we are actually downloading.
		const reporter = createProgressReporter({ ...options.progress, version: normalized });
		try {
			const dlUrl = `${dlBase}/${asset}`;
			debugLog(`downloading ${dlUrl} (${normalized})`);
			try {
				await downloadToFile(dlUrl, tmpFile, 180_000, (received, total, done) =>
					reporter.update(received, total, done),
				);
			} catch (err: any) {
				reporter.fail(shortReason(err));
				throw err;
			}
			reporter.note("verifying checksum…");
			const actual = await sha256File(tmpFile);
			if (actual !== expected) {
				debugLog(`checksum mismatch (expected ${expected}, got ${actual})`);
				reporter.fail("checksum mismatch");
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
				reporter.fail(`install failed: ${shortReason(err)}`);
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
