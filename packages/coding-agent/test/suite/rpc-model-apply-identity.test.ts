import { afterEach, expect, it, vi } from "vitest";
import { EffectLedger } from "../../src/modes/rpc/effect-ledger.ts";
import type { EffectStatus } from "../../src/modes/rpc/effect-record.ts";
import { runSetModel } from "../../src/modes/rpc/handlers-model.ts";
import { hostModelApply } from "../../src/modes/rpc/host-session-model.ts";
import { RpcClient } from "../../src/modes/rpc/rpc-client.ts";
import { buildRpcSessionState } from "../../src/modes/rpc/rpc-session-state.ts";
import { createHarness, type Harness } from "./harness.ts";

const request = {
	ref: "rpc-1",
	model: { provider: "synthetic", id: "selected" },
	effectId: "selection-1",
	settingsRevision: "revision-a",
};
const durableSessionId = "original-session";
const applied: EffectStatus = {
	durableSessionId,
	effectId: request.effectId,
	kind: "set_model",
	state: "done",
	disposition: "applied",
	modelRequest: {
		provider: request.model.provider,
		modelId: request.model.id,
		settingsRevision: request.settingsRevision,
	},
};
const mismatch = { exitCode: 3, payload: { action: "refuse", reason: "session_identity_mismatch" } };
let fixture: Harness | undefined;
afterEach(() => {
	vi.restoreAllMocks();
	fixture?.cleanup();
	fixture = undefined;
});

// No transport: each stub returns a synthetic wire value, including the session identity at listing.
function listedClient() {
	const client = new RpcClient();
	vi.spyOn(client, "supportsSessionModelApply").mockResolvedValue(true);
	vi.spyOn(client, "listSessions").mockResolvedValue([
		{
			sessionId: request.ref,
			durableSessionId,
			cwd: "/fixture",
			sessionPath: "/fixture/session.jsonl",
			status: "open",
		},
	]);
	return client;
}

it("rejects invalid model identity before even the capability RPC", async () => {
	const client = new RpcClient();
	const probe = vi.spyOn(client, "supportsSessionModelApply").mockResolvedValue(false);
	for (const invalid of [
		{ effectId: "" },
		{ settingsRevision: "not valid" },
		{ effectId: "sk-synthetic" },
		{ settingsRevision: "sk-synthetic" },
	]) {
		const result = await hostModelApply(client, { ...request, ...invalid }, "/fixture");
		expect(probe).not.toHaveBeenCalled();
		expect(result).toEqual({ exitCode: 3, payload: { action: "refuse", reason: "invalid_identity" } });
	}
});

it("refuses a successful receipt for another session or effect", async () => {
	const client = listedClient();
	const read = vi.spyOn(client, "getEffectStatus");
	for (const foreign of [{ durableSessionId: "another-session" }, { effectId: "another-effect" }]) {
		read.mockResolvedValueOnce({ found: true, effect: { ...applied, ...foreign } });
		expect(await hostModelApply(client, { ...request, receiptOnly: true }, "/fixture")).toEqual(mismatch);
	}
	expect(read).toHaveBeenCalledTimes(2);
});

it("refuses a swapped session between model apply and state read", async () => {
	fixture = await createHarness();
	const state = buildRpcSessionState(fixture.session);
	const client = listedClient();
	vi.spyOn(client, "attachSession").mockResolvedValue(request.ref);
	const select = vi
		.spyOn(client, "applySessionModel")
		.mockResolvedValue({ effectId: request.effectId, state: "done", effect: applied });
	const read = vi.spyOn(client, "getState").mockResolvedValue({ ...state, sessionId: "replacement-session" });
	expect(await hostModelApply(client, request, "/fixture")).toEqual(mismatch);
	expect(select).toHaveBeenCalledBefore(read);
});

it("stops before model lookup when the session changes inside beginEffect", async () => {
	fixture = await createHarness({
		persistSession: true,
		models: ["original", "selected"].map((id) => ({ id, contextWindow: 500_000, maxTokens: 8000 })),
	});
	const { session, sessionManager } = fixture;
	const original = session.sessionId;
	const before = session.model;
	const ledger = EffectLedger.forSession(session);
	await ledger.ready;
	const begin = ledger.begin.bind(ledger);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(ledger, "begin").mockImplementationOnce(async (...args) => {
		const result = await begin(...args);
		entered.resolve();
		await release.promise;
		return result;
	});
	const lookup = vi.spyOn(session.modelRegistry, "getAvailable");
	const switchModel = vi.spyOn(session, "applyIdleSessionModel");
	const response = runSetModel(
		{ session, by: { connectionId: "synthetic" } },
		{
			type: "set_model",
			scope: "session",
			expectedDurableSessionId: original,
			provider: fixture.models[0].provider,
			modelId: request.model.id,
			effectId: request.effectId,
			settingsRevision: request.settingsRevision,
		},
	);
	await entered.promise;
	vi.spyOn(sessionManager, "getSessionId").mockReturnValue("replacement-session");
	release.resolve();
	expect(await response).toMatchObject({ success: false, errorCode: "session_identity_mismatch" });
	// The final response guard alone also refuses. It is too late if selection was already attempted.
	expect(lookup).not.toHaveBeenCalled();
	expect(switchModel).not.toHaveBeenCalled();
	expect(session.model).toBe(before);
});
