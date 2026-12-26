import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createReductionHandoff } from "../../../src/core/extensions/builtin/compaction/context-reduction-handoff.ts";
import type { EffectCommandContext } from "../../../src/modes/rpc/effect-answers.ts";
import { runSetModel } from "../../../src/modes/rpc/handlers-model.ts";
import { buildRpcSessionState } from "../../../src/modes/rpc/rpc-session-state.ts";
import { createHarness, type Harness } from "../harness.ts";

const QUESTION = "What does the report say?";

/** A run that a context reduction paused, with its summary request held open on the first model. */
async function pausedForSummary(beforePause: (session: Harness["session"]) => Promise<unknown> = async () => {}) {
	const release = Promise.withResolvers<AssistantMessage>();
	const held = Promise.withResolvers<void>();
	const summaryModels: string[] = [];
	const summary = async (
		_context: unknown,
		options: { signal?: AbortSignal } | undefined,
		_state: unknown,
		model: { id: string },
	): Promise<AssistantMessage> => {
		summaryModels.push(model.id);
		if (summaryModels.length > 1) return fauxAssistantMessage("<summary>The work so far.</summary>");
		const stopped = new Promise<AssistantMessage>((resolve) => {
			options?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })));
		});
		held.resolve();
		return Promise.race([stopped, release.promise]);
	};
	const harness: Harness = await createHarness({
		models: [
			{ id: "one", contextWindow: 200_000 },
			{ id: "two", contextWindow: 400_000 },
		],
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				const handoff = createReductionHandoff(pi, "reduce");
				pi.registerTool({
					name: "read_report",
					label: "Read report",
					description: "Reads the report",
					parameters: Type.Object({}),
					execute: async () => {
						await beforePause(harness.session);
						return { content: [{ type: "text", text: "report ".repeat(4_000) }], details: {} };
					},
				});
				pi.on("turn_end", (_event, ctx) => {
					if (summaryModels.length === 0) handoff.request(ctx);
				});
			},
		],
	});
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("read_report", {})], { stopReason: "toolUse" }),
		summary,
		(...request) =>
			harness.session.isCompacting ? summary(...request) : fauxAssistantMessage("It says all is well."),
		fauxAssistantMessage("It says all is well."),
	]);
	const asked = harness.session.prompt(QUESTION);
	await held.promise;
	expect(harness.session).toMatchObject({ isStreaming: false, isCompacting: true });
	const finishSummary = () => release.resolve(fauxAssistantMessage("<summary>The work so far.</summary>"));
	return { harness, asked, summaryModels, finishSummary };
}

describe("senpi#9649: a model change while a paused run is being summarized", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("makes the summary again on the new model and answers the question", async () => {
		const { harness, asked, summaryModels } = await pausedForSummary();
		harnesses.push(harness);
		const two = harness.getModel("two");
		if (!two) throw new Error("missing model");

		await harness.session.setSessionModel(two);
		await asked;
		await harness.session.waitForSettledSessionWork();

		expect(summaryModels).toEqual(["one", "two"]);
		expect(harness.eventsOfType("compaction_end").map((event) => event.aborted)).toEqual([true, false]);
		expect(harness.session.getLastAssistantText()).toBe("It says all is well.");
		expect(harness.session.model?.id).toBe("two");
	});

	it("does not make it again after a stop", async () => {
		const { harness, asked, summaryModels } = await pausedForSummary();
		harnesses.push(harness);

		await harness.session.stop();
		await asked;
		await harness.session.waitForSettledSessionWork();

		expect(summaryModels).toEqual(["one"]);
		expect(harness.session.isCompacting).toBe(false);
	});

	const setModel = (session: Harness["session"], identity: { effectId?: string; expectedDurableSessionId?: string }) =>
		runSetModel({ session, by: { connectionId: "client" } } satisfies EffectCommandContext, {
			type: "set_model",
			provider: "faux",
			modelId: "two",
			scope: "session",
			...identity,
		});

	it.each([{}, { effectId: "switch-1" }])(
		"RPC set_model with %j applies at once and the question is answered",
		async (identity) => {
			const { harness, asked, summaryModels } = await pausedForSummary();
			harnesses.push(harness);

			expect(await setModel(harness.session, identity)).toMatchObject({ success: true });
			expect(harness.session.model?.id).toBe("two");
			await asked;
			await harness.session.waitForSettledSessionWork();

			expect(summaryModels).toEqual(["one", "two"]);
			expect(harness.session.getLastAssistantText()).toBe("It says all is well.");
		},
	);

	it.each(["during the summary", "just before the pause"])(
		"a tracked RPC set_model %s waits, shows itself and applies after the answer",
		async (when) => {
			const send = async (session: Harness["session"]) => {
				const answer = await setModel(session, {
					effectId: "switch-1",
					expectedDurableSessionId: session.sessionId,
				});
				expect(answer).toMatchObject({ success: true, data: { state: "accepted" } });
			};
			const before = when === "just before the pause";
			const { harness, asked, summaryModels, finishSummary } = await pausedForSummary(before ? send : undefined);
			harnesses.push(harness);
			if (!before) await send(harness.session);
			expect((await buildRpcSessionState(harness.session)).pendingModelSwitch).toEqual({
				provider: "faux",
				id: "two",
			});

			const applied = new Promise<void>((resolve) => {
				harness.session.subscribe((event) => {
					if (event.type === "model_changed") resolve();
				});
			});
			finishSummary();
			await asked;
			await applied;

			expect(summaryModels).toEqual(["one"]);
			expect(harness.session.getLastAssistantText()).toBe("It says all is well.");
			expect(harness.session.model?.id).toBe("two");
			expect((await buildRpcSessionState(harness.session)).pendingModelSwitch).toBeNull();
		},
	);
});
