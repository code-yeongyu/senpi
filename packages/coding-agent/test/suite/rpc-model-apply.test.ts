import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { EffectLedger } from "../../src/modes/rpc/effect-ledger.ts";
import { runSetModel } from "../../src/modes/rpc/handlers-model.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

let fixture: Harness | undefined;
afterEach(() => {
	fixture?.cleanup();
	vi.restoreAllMocks();
});

async function setup() {
	const h = await createHarness({
		persistSession: true,
		autoTitleSessions: false,
		models: ["initial", "a", "b"].map((id) => ({ id, contextWindow: 500_000, maxTokens: 8000 })),
	});
	fixture = h;
	const session = h.session;
	const ctx = { session, by: { connectionId: "synthetic" } };
	const command = {
		type: "set_model",
		scope: "session",
		provider: session.model?.provider ?? "missing",
		modelId: "a",
		effectId: "request-a",
		settingsRevision: "rev-z",
		expectedDurableSessionId: session.sessionId,
	} as const;
	const newer = { ...command, modelId: "b", effectId: "request-b", settingsRevision: "rev-a" };
	const ledger = EffectLedger.forSession(session);
	await ledger.ready;
	return { h, ctx, session, command, newer, ledger };
}

it("binds the durable session, target and opaque revision; a duplicate cannot select twice", async () => {
	const { h, ctx, command, ledger, session } = await setup();
	const saved = h.settingsManager.getDefaultModel();
	const changes: string[] = [];
	session.subscribe((e) => {
		if (e.type === "model_changed") changes.push(e.model.id);
	});
	expect(await runSetModel(ctx, { ...command, expectedDurableSessionId: "wrong" })).toMatchObject({ success: false });
	expect(ledger.status(command.effectId)).toBeUndefined();
	const apply = () => runSetModel(ctx, command);
	const replies = await Promise.all([apply(), apply()]);
	expect(replies[0]).toMatchObject({
		data: { state: "done", effect: { modelRequest: { settingsRevision: "rev-z" } } },
	});
	expect(replies[1]).toMatchObject({ data: { replayed: true, state: "done" } });
	for (const change of [{ settingsRevision: "rev-a" }, { modelId: "b" }]) {
		expect(await runSetModel(ctx, { ...command, ...change })).toMatchObject({
			success: false,
			errorCode: "effect_id_conflict",
		});
	}
	expect(changes).toEqual(["a"]);
	expect(await runSetModel(ctx, { ...command, effectId: "fresh", settingsRevision: "rev-a" })).toMatchObject({
		data: { state: "done", effect: { modelRequest: { settingsRevision: "rev-a" } } },
	});
	expect(h.settingsManager.getDefaultModel()).toBe(saved);
});

it("does not expose a registry failure in a receipt or retry a failed selection", async () => {
	const { ctx, command, ledger, session } = await setup();
	const lookup = vi.spyOn(session.modelRegistry, "getAvailable").mockImplementation(() => {
		throw new Error("private-diagnostic-sentinel");
	});
	const result = await runSetModel(ctx, command);
	expect(result).toMatchObject({ data: { state: "failed", effect: { outcome: { kind: "error" } } } });
	expect(await runSetModel(ctx, command)).toMatchObject({ data: { state: "failed", replayed: true } });
	expect(lookup).toHaveBeenCalledTimes(1);
	expect(JSON.stringify([result, ledger.status(command.effectId)])).not.toContain("private-diagnostic-sentinel");
});

it("rejects incomplete or credential-shaped tracking fields before recording an effect", async () => {
	const { ctx, command, session } = await setup();
	const before = await session.sessionManager.getEntries();
	for (const change of [
		{ effectId: undefined },
		{ settingsRevision: undefined },
		{ settingsRevision: "sk-synthetic-not-a-credential" },
		{ expectedDurableSessionId: undefined },
		{ scope: undefined },
	]) {
		const result = await runSetModel(ctx, { ...command, ...change });
		expect(result).toMatchObject({ success: false, errorCode: "invalid_argument" });
		expect(JSON.stringify(result)).not.toContain("sk-synthetic");
	}
	expect(await session.sessionManager.getEntries()).toEqual(before);
});

it("never releases an interrupted-run hold or starts a provider turn", async () => {
	const { h, ctx, session, command } = await setup();
	const transcriptEntryId = h.sessionManager.appendMessage({ role: "user", content: "abandoned", timestamp: 1 });
	const ticket = session.workObligations.open("delivery:abandoned", "background").ticket();
	session.workObligations.consumed(ticket, { runId: "abandoned", transcriptEntryId });
	await session.sendCustomMessage(
		{ customType: "completion", content: "held", display: false },
		{ triggerTurn: true },
	);
	expect(session.holds.map((row) => row.key)).toContain("interrupted-run");
	expect(await runSetModel(ctx, command)).toMatchObject({
		data: { state: "failed", effect: { outcome: { reason: "interrupted" } } },
	});
	expect(session.holds.map((row) => row.key)).toContain("interrupted-run");
	expect(session.model?.id).toBe("initial");
	expect(h.faux.state.callCount).toBe(0);
});

it("does not select after a Stop while the asynchronous provider check is outstanding", async () => {
	const { session, command, ctx } = await setup();
	const available = await session.modelRuntime.checkAuth(command.provider);
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	vi.spyOn(session.modelRuntime, "checkAuth").mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
		return available;
	});
	const answer = runSetModel(ctx, command);
	await entered.promise;
	const stopped = session.stop();
	release.resolve();
	await stopped;
	expect(await answer).toMatchObject({ data: { state: "failed", effect: { outcome: { reason: "interrupted" } } } });
	expect(session.model?.id).toBe("initial");
});

it("only the latest request runs at idle, even when the older id reconnects", async () => {
	const { h, ctx, session, command, newer, ledger } = await setup();
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	h.setResponses([
		async () => {
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("answered");
		},
	]);
	const changes: string[] = [];
	const applied = Promise.withResolvers<void>();
	session.subscribe((event) => {
		if (event.type !== "model_changed") return;
		changes.push(event.model.id);
		if (event.origin.effectId === newer.effectId) applied.resolve();
	});
	const turn = session.prompt("hold this turn");
	await started.promise;
	try {
		expect(await runSetModel(ctx, command)).toMatchObject({
			data: { state: "accepted", effect: { disposition: "turn_active" } },
		});
		expect(await runSetModel(ctx, newer)).toMatchObject({ data: { state: "accepted" } });
		expect(await runSetModel(ctx, command)).toMatchObject({ data: { state: "failed", replayed: true } });
		expect(ledger.status(command.effectId)?.outcome?.kind).toBe("superseded");
		expect(session.model?.id).toBe("initial");
		expect(changes).toEqual([]);
	} finally {
		release.resolve();
		await turn;
	}
	await applied.promise;
	expect(changes).toEqual(["b"]);
	expect(ledger.status(newer.effectId)).toMatchObject({ state: "done", disposition: "applied" });
});

// senpi#3900: an idle between retry cancellation and a queued follow-up refused the waiting selection as interrupted.
it.each(["a normal turn", "retry cancellation", "retry cancellation with a newer selection"] as const)(
	"keeps a model selection pending through the follow-up after %s",
	async (scenario) => {
		const { h, session, ctx, command, newer, ledger } = await setup();
		const reconnected = { session, by: { connectionId: "reconnected" } };
		const replace = scenario === "retry cancellation with a newer selection";
		const cancel = scenario !== "a normal turn";
		session.subscribe((event) => {
			if (event.type === "auto_retry_start") session.abortRetry();
		});
		let duringFollowUp: Awaited<ReturnType<typeof runSetModel>> | undefined;
		const answer: FauxResponseFactory = async ({ messages }) => {
			if (getMessageText(messages.at(-1)) === "Follow-up") {
				duringFollowUp = await runSetModel(reconnected, command);
				if (replace) await runSetModel(reconnected, newer);
			}
			return fauxAssistantMessage("Answered.");
		};
		h.setResponses([
			async () => {
				await runSetModel(ctx, command);
				await session.followUp("Follow-up", undefined, { source: "rpc" });
				return cancel
					? fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })
					: fauxAssistantMessage("First answer.");
			},
			answer,
			answer,
		]);

		await session.prompt("First request");
		await session.waitForSettledSessionWork();
		const replay = await runSetModel(reconnected, command);

		expect(duringFollowUp).toMatchObject({
			data: { state: "accepted", replayed: true, effect: { disposition: "turn_active" } },
		});
		if (cancel) expect(h.eventsOfType("auto_retry_end")).toMatchObject([{ finalError: "Retry cancelled" }]);
		expect(h.faux.getCallLog().map((call) => [getMessageText(call.context.messages.at(-1)), call.modelId])).toEqual([
			["First request", "initial"],
			["Follow-up", "initial"],
		]);
		const winner = replace ? newer : command;
		expect(h.eventsOfType("model_changed").map((event) => event.model.id)).toEqual([winner.modelId]);
		expect(ledger.status(winner.effectId)).toMatchObject({ state: "done", disposition: "applied" });
		if (replace) expect(ledger.status(command.effectId)?.outcome?.kind).toBe("superseded");
		expect(replay).toMatchObject({ data: { replayed: true, state: replace ? "failed" : "done" } });
	},
);
