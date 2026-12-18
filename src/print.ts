/**
 * Non-interactive print mode for INCEPTION.
 *
 * Streams the TO assistant response to stdout while reporting concise tool and
 * other-agent activity to stderr. Resolves with a process exit code (0/1).
 */

import type { RpcClient } from "./protocol";
import type { AgentSnapshot, LogEntry, SessionSnapshot, WireMessage } from "./types";

export interface PrintOptions {
	sessionId: string;
	rootAgentId: string;
	text: string;
	waitAgents?: boolean;
	timeoutMs?: number;
	/** Optional stream overrides (mainly for tests); default to process stdout/stderr. */
	stdout?: { write(chunk: string): unknown };
	stderr?: { write(chunk: string): unknown };
}

interface PrintEvent {
	event: string;
	sessionId?: string;
	data: any;
}

interface PrintStream {
	write(chunk: string): unknown;
}

function clip(text: string, max = 160): string {
	const flat = String(text ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (flat.length <= max) return flat;
	return `${flat.slice(0, Math.max(0, max - 3))}...`;
}

function isTerminalStatus(status: string | undefined): boolean {
	return status === "idle" || status === "error" || status === "cancelled";
}

export async function runPrint(client: RpcClient, opts: PrintOptions): Promise<number> {
	const stdout: PrintStream = opts.stdout ?? process.stdout;
	const stderr: PrintStream = opts.stderr ?? process.stderr;
	const sessionId = opts.sessionId;
	const rootId = opts.rootAgentId;
	const waitAgents = Boolean(opts.waitAgents);
	const timeoutMs = opts.timeoutMs === undefined ? 600_000 : Math.max(0, opts.timeoutMs);

	let stdoutMidLine = false;
	const writeStdout = (text: string) => {
		if (!text) return;
		stdout.write(text);
		stdoutMidLine = !text.endsWith("\n");
	};
	const ensureNewline = () => {
		if (stdoutMidLine) {
			stdout.write("\n");
			stdoutMidLine = false;
		}
	};
	const writeStderrLine = (line: string) => {
		ensureNewline();
		stderr.write(line + "\n");
	};

	// Agent id -> last known status.
	const agents = new Map<string, string>();
	const seenEventAgents = new Set<string>();
	let rootName = rootId;
	let rootStatus: string | undefined;
	let rootStarted = false;
	let rootError: string | null = null;
	let rootErrorPrinted = false;
	/** True once content deltas were emitted for the current uncommitted turn. */
	let turnHadDeltas = false;

	let finished = false;
	let scheduledFinish = false;
	let resolveDone: (() => void) | null = null;
	let donePromise = new Promise<void>((resolve) => {
		resolveDone = resolve;
	});
	const resetDone = () => {
		donePromise = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
	};

	const conditionMet = (): boolean => {
		if (!isTerminalStatus(rootStatus)) return false;
		if (!rootStarted) return false;
		if (waitAgents) {
			for (const status of agents.values()) {
				if (status === "running" || status === "queued") return false;
			}
		}
		return true;
	};

	const maybeFinish = () => {
		if (finished || scheduledFinish) return;
		if (!conditionMet()) return;
		// Defer to a microtask so events emitted in the same batch (e.g. a lower-layer
		// agent starting right as TO goes idle) are observed before we finish.
		scheduledFinish = true;
		queueMicrotask(() => {
			scheduledFinish = false;
			if (finished) return;
			if (!conditionMet()) return;
			finished = true;
			resolveDone?.();
		});
	};

	const handleRootLog = (entry: LogEntry | undefined) => {
		if (!entry) return;
		switch (entry.type) {
			case "assistant": {
				rootStarted = true;
				// Fallback: if no content deltas were seen for this turn, print the log entry.
				if (!turnHadDeltas && typeof entry.text === "string" && entry.text.length > 0) {
					writeStdout(entry.text);
				}
				turnHadDeltas = false;
				ensureNewline();
				return;
			}
			case "tool_call": {
				rootStarted = true;
				const args = entry.args ? ` ${clip(entry.args, 160)}` : "";
				writeStderrLine(`[tool] ${entry.name ?? "tool"}${args}`);
				return;
			}
			case "tool_result": {
				rootStarted = true;
				if (entry.ok === false) {
					const detail = entry.text ? `: ${clip(entry.text, 200)}` : "";
					writeStderrLine(`[tool] ${entry.name ?? "tool"} failed${detail}`);
				}
				return;
			}
			case "error": {
				rootStarted = true;
				const text = entry.text ?? "";
				if (!(rootErrorPrinted && rootError === text)) {
					writeStderrLine(`[error] ${clip(text, 400)}`);
					rootErrorPrinted = true;
				}
				rootError = text;
				return;
			}
			default:
				return;
		}
	};

	const handleEvent = (ev: PrintEvent) => {
		try {
			if (!ev || typeof ev.event !== "string") return;
			if (ev.sessionId !== undefined && ev.sessionId !== sessionId) return;
			const data = ev.data ?? {};

			switch (ev.event) {
				case "agent.delta": {
					if (data.agentId !== rootId) return;
					if (data.kind === "content" && typeof data.text === "string" && data.text.length > 0) {
						rootStarted = true;
						turnHadDeltas = true;
						writeStdout(data.text);
					}
					return;
				}
				case "agent.delta_end": {
					if (data.agentId === rootId) ensureNewline();
					return;
				}
				case "agent.log": {
					if (data.agentId !== rootId) return;
					handleRootLog(data.entry as LogEntry | undefined);
					maybeFinish();
					return;
				}
				case "agent.update": {
					const agent = data.agent as AgentSnapshot | undefined;
					if (!agent || typeof agent.id !== "string") return;
					if (agent.sessionId && agent.sessionId !== sessionId) return;
					const prevStatus = agents.get(agent.id);
					agents.set(agent.id, agent.status);
					seenEventAgents.add(agent.id);

					if (agent.id === rootId) {
						if (agent.name) rootName = agent.name;
						rootStatus = agent.status;
						if (agent.status === "running" || agent.status === "queued") rootStarted = true;
						if (agent.status === "error" && agent.error) {
							rootError = agent.error;
							if (!rootErrorPrinted) {
								writeStderrLine(`[error] ${clip(agent.error, 400)}`);
								rootErrorPrinted = true;
							}
						}
						maybeFinish();
					} else {
						if (prevStatus !== agent.status) {
							const label = `[${agent.name ?? agent.id}${typeof agent.layer === "number" ? ` L${agent.layer}` : ""}]`;
							const detail =
								agent.status === "error" && agent.error ? `: ${clip(agent.error, 160)}` : "";
							writeStderrLine(`${label} ${agent.status}${detail}`);
						}
						maybeFinish();
					}
					return;
				}
				case "message": {
					const m = data.message as WireMessage | undefined;
					if (!m) return;
					if (Array.isArray(m.sessionIds) && m.sessionIds.length > 0 && !m.sessionIds.includes(sessionId)) {
						return;
					}
					writeStderrLine(`[msg] ${m.fromName} → ${m.toName}: ${clip(m.preview ?? "", 140)}`);
					return;
				}
				case "notice": {
					if (typeof data.text === "string" && data.text.length > 0) {
						const level = data.level === "error" ? "error" : "notice";
						writeStderrLine(`[${level}] ${clip(data.text, 300)}`);
					}
					return;
				}
				default:
					return;
			}
		} catch {
			// Never let a UI reporting error break event dispatch.
		}
	};

	let unsubscribe: (() => void) | null = null;
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timedOut = false;

	const timeoutPromise: Promise<"timeout"> | null =
		timeoutMs > 0
			? new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => {
						timedOut = true;
						resolve("timeout");
					}, timeoutMs);
				})
			: null;

	const fetchSnapshot = async (): Promise<SessionSnapshot | null> => {
		const call = client
			.call<SessionSnapshot>("session.attach", { sessionId })
			.then((snap) => ({ status: "ok" as const, snap }))
			.catch(() => ({ status: "err" as const }));
		const outcome = timeoutPromise
			? await Promise.race([call, timeoutPromise.then(() => ({ status: "timeout" as const }))])
			: await call;
		if (outcome.status === "ok") return outcome.snap ?? null;
		return null;
	};

	const applySnapshot = (snap: SessionSnapshot | null) => {
		if (!snap || typeof snap !== "object") return;
		const list = Array.isArray(snap.agents) ? snap.agents : [];
		for (const agent of list) {
			if (!agent || typeof agent.id !== "string") continue;
			if (agent.sessionId && agent.sessionId !== sessionId) continue;
			// Events received after subscribing are newer than this snapshot.
			if (seenEventAgents.has(agent.id)) continue;
			agents.set(agent.id, agent.status);
			if (agent.id === rootId) {
				if (agent.name) rootName = agent.name;
				rootStatus = agent.status;
				if (agent.status === "running" || agent.status === "queued") rootStarted = true;
				if (agent.status === "error" && agent.error) rootError = agent.error;
			}
		}
	};

	try {
		// Subscribe before seeding so no event emitted while we fetch is lost.
		unsubscribe = client.onEvent(handleEvent);
		// Seed known agents/statuses before the prompt starts. Ignore failures: the
		// event stream alone is enough to complete in the common case.
		const initial = await fetchSnapshot();
		if (timedOut) {
			writeStderrLine(`[timeout] timed out after ${timeoutMs}ms`);
			return 1;
		}
		applySnapshot(initial);

		const promptCall = client
			.call<{ ok?: boolean; error?: string } | undefined>("session.prompt", {
				sessionId,
				text: opts.text,
			})
			.then((value) => ({ status: "ok" as const, value }))
			.catch((err) => ({ status: "err" as const, err }));
		const promptOutcome = timeoutPromise
			? await Promise.race([promptCall, timeoutPromise.then(() => ({ status: "timeout" as const }))])
			: await promptCall;

		if (promptOutcome.status === "timeout" || timedOut) {
			writeStderrLine(`[timeout] timed out after ${timeoutMs}ms`);
			return 1;
		}
		if (promptOutcome.status === "err") {
			const message = promptOutcome.err instanceof Error ? promptOutcome.err.message : String(promptOutcome.err);
			writeStderrLine(`error: ${message}`);
			return 1;
		}
		const res = promptOutcome.value;
		if (res && res.ok === false) {
			writeStderrLine(`error: ${res.error || "prompt failed"}`);
			return 1;
		}

		maybeFinish();

		while (!timedOut) {
			if (conditionMet()) {
				finished = true;
				break;
			}
			maybeFinish();
			if (finished) break;
			if (timeoutPromise) {
				await Promise.race([donePromise, timeoutPromise]);
			} else {
				await donePromise;
			}
			if (timedOut) break;
			if (conditionMet()) {
				finished = true;
				break;
			}
			// State changed before we actually finished (e.g. an agent became active):
			// re-arm and keep waiting.
			finished = false;
			scheduledFinish = false;
			resetDone();
		}

		if (timedOut || !finished) {
			writeStderrLine(`[timeout] timed out after ${timeoutMs}ms`);
			return 1;
		}

		if (rootStatus === "error") {
			if (rootError && !rootErrorPrinted) {
				writeStderrLine(`[error] ${clip(rootError, 400)}`);
				rootErrorPrinted = true;
			}
			return 1;
		}
		if (rootStatus === "cancelled") {
			writeStderrLine(`[cancelled] ${rootName} was cancelled`);
			return 1;
		}
		return 0;
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		writeStderrLine(`error: ${message}`);
		return 1;
	} finally {
		if (timer) clearTimeout(timer);
		if (unsubscribe) {
			try {
				unsubscribe();
			} catch {
				// ignore
			}
		}
		ensureNewline();
	}
}
