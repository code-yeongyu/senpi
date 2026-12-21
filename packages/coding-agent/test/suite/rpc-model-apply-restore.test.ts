import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { runGetEffectStatus } from "../../src/modes/rpc/effect-commands.ts";
import { runSetModel } from "../../src/modes/rpc/handlers-model.ts";
import { createHarness } from "./harness.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

// As in #7016, the last durable answer distinguishes a finished run from one lost during restart.
async function restore(answered: boolean) {
	const models = ["initial", "selected"].map((id) => ({ id, contextWindow: 500_000, maxTokens: 8000 }));
	const previous = await createHarness({ persistSession: true, models });
	cleanups.push(previous.cleanup);
	const saved = previous.sessionManager;
	const sessionId = saved.getSessionId();
	saved.appendMessage({ role: "user", content: "before restart", timestamp: 1 });
	saved.appendMessage(fauxAssistantMessage("previous answer"));
	saved.appendCustomEntry("session-lifecycle", {
		sessionId,
		state: "running",
		seq: 2,
		epoch: 1,
		epochOrigin: "human",
		humanInputRevision: 1,
		selfSettleEligible: true,
		runPaused: false,
		since: "2026-11-19T02:40:53.619Z",
		role: "root",
		rootSessionId: sessionId,
		persisted: true,
		runActive: true,
		epochSealed: false,
		runId: "before-restart",
	});
	if (answered) saved.appendMessage(fauxAssistantMessage("finished"));
	const file = saved.getSessionFile();
	if (!file) throw new Error("Expected a persisted session");
	previous.cleanup();
	const h = await createHarness({
		models,
		sessionManager: SessionManager.open(file),
		restoreSessionContext: true,
		sessionStartEvent: { type: "session_start", reason: "resume", attended: false },
	});
	cleanups.push(h.cleanup);
	await h.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	expect(h.session.sessionId).toBe(sessionId);
	expect(h.session.isStreaming).toBe(false);
	expect(h.session.model?.id).toBe("initial");
	return h;
}

it.each(["unattended", "interrupted"] as const)("tracked selection after a real %s restore", async (kind) => {
	const h = await restore(kind === "unattended");
	const { session } = h;
	const holds = session.holds.map(({ kind, key }) => ({ kind, key }));
	if (kind === "unattended") expect(holds.map((hold) => hold.kind)).toEqual(["unattended"]);
	else expect(holds.map((hold) => hold.key)).toContain("interrupted-run");
	const ctx = { session, by: { connectionId: "fresh" } };
	const command = {
		type: "set_model",
		scope: "session",
		provider: h.models[0].provider,
		modelId: "selected",
		effectId: "setup-after-restart",
		settingsRevision: "opaque-revision",
		expectedDurableSessionId: session.sessionId,
	} as const;
	const changes: string[] = [];
	session.subscribe((event) => {
		if (event.type === "model_changed") changes.push(String(event.origin.effectId));
	});
	const expected = {
		effectId: command.effectId,
		durableSessionId: session.sessionId,
		modelRequest: { settingsRevision: command.settingsRevision },
		...(kind === "unattended"
			? { state: "done", disposition: "applied" }
			: { state: "failed", outcome: { reason: "interrupted" } }),
	};
	expect(await runSetModel(ctx, command)).toMatchObject({ data: { effect: expected } });
	expect(await runGetEffectStatus(ctx, { type: "get_effect_status", effectId: command.effectId })).toMatchObject({
		data: { found: true, effect: expected },
	});
	expect(await runSetModel({ session, by: { connectionId: "reconnect" } }, command)).toMatchObject({
		data: { replayed: true, effect: expected },
	});
	expect(changes).toEqual(kind === "unattended" ? [command.effectId] : []);
	expect(session.model?.id).toBe(kind === "unattended" ? "selected" : "initial");
	expect(session.holds.map(({ kind, key }) => ({ kind, key }))).toEqual(holds);
	expect(session.isStreaming).toBe(false);
	expect(h.faux.state.callCount).toBe(0);
});
