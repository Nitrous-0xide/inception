import { describe, expect, test } from "bun:test";
import {
	createClientState,
	dispatchSlashCommand,
	submitInput,
	type DispatchContext,
} from "../src/tui";
import { VERSION } from "../src/version";
import type { SessionSnapshot } from "../src/types";

// Stale-daemon handling: a daemon older than this CLI (it survived an update
// because it was busy) rejects newer RPCs with "Unknown RPC method: …".
// The TUI must turn that into something actionable instead of showing the raw
// protocol error ("unknown rpc method wire.clear").

const snapshot: SessionSnapshot = {
	session: {
		id: "s1",
		title: "stale",
		cwd: "C:/tmp",
		rootAgentId: "a-to",
		createdAt: 1,
		updatedAt: 1,
	} as any,
	agents: [
		{ id: "a-to", name: "TO", layer: 0, status: "idle", sessionId: "s1", parentId: null } as any,
	],
	logs: {},
	wire: [],
	maxAgents: 20,
	slots: { running: 0, max: 20, queued: 0, totalAgents: 1, sessions: 1 },
} as any;

function rejectingClient(err: Error) {
	return {
		calls: [] as string[],
		call(method: string): Promise<any> {
			this.calls.push(method);
			return Promise.reject(err);
		},
	};
}

function ctxWith(client: any): DispatchContext {
	return {
		state: createClientState(snapshot),
		client,
		sessionId: "s1",
		now: () => 1000,
	} as any;
}

describe("stale daemon (daemon older than this CLI)", () => {
	test("/cleanup against an old daemon explains what to do", async () => {
		const client = rejectingClient(new Error("Unknown RPC method: wire.clear"));
		const ctx = ctxWith(client);
		await dispatchSlashCommand(ctx, "/cleanup");
		expect(client.calls).toEqual(["wire.clear"]);
		expect(ctx.state.banner?.level).toBe("error");
		expect(ctx.state.banner?.text).toBe(
			`cleanup: the running daemon is older than this CLI (v${VERSION}) and has no wire.clear — restart inception to enable it`,
		);
		// Remembered so the condition can be surfaced again.
		expect(ctx.state.daemonOutdated).toBe(true);
	});

	test("the detector is case-insensitive about the protocol wording", async () => {
		const client = rejectingClient(new Error("unknown RPC METHOD: wire.clear"));
		const ctx = ctxWith(client);
		await dispatchSlashCommand(ctx, "/cleanup");
		expect(ctx.state.banner?.text).toContain("restart inception to enable it");
	});

	test("other /cleanup failures keep the plain error text", async () => {
		for (const msg of ["socket closed", "unknown session"]) {
			const ctx = ctxWith(rejectingClient(new Error(msg)));
			await dispatchSlashCommand(ctx, "/cleanup");
			expect(ctx.state.banner?.text).toBe(`cleanup: ${msg}`);
			expect(ctx.state.daemonOutdated).toBeUndefined();
		}
	});

	test("a prompt rejected for its images explains the stale daemon too", async () => {
		const ctx = ctxWith(rejectingClient(new Error("Unknown RPC method: session.prompt")));
		ctx.state.attachments = ["C:/tmp/shot.png"];
		await submitInput(ctx, "have a look");
		expect(ctx.state.banner?.text).toBe(
			`prompt: the running daemon is older than this CLI (v${VERSION}) and has no image attachments — restart inception to enable it`,
		);
		// The queue survives a failure so the user need not re-attach.
		expect(ctx.state.attachments).toEqual(["C:/tmp/shot.png"]);
	});

	test("a prompt rejected for an unrelated reason keeps 'prompt failed: …'", async () => {
		const ctx = ctxWith(rejectingClient(new Error("boom")));
		ctx.state.attachments = ["C:/tmp/shot.png"];
		await submitInput(ctx, "have a look");
		expect(ctx.state.banner?.text).toBe("prompt failed: boom");
		expect(ctx.state.daemonOutdated).toBeUndefined();
	});

	test("createClientState leaves the stale-daemon flags unset", () => {
		const state = createClientState(snapshot);
		expect(state.daemonOutdated).toBeUndefined();
		expect(state.daemonVersion).toBeUndefined();
		expect(state.banner).toBeNull();
	});
});
