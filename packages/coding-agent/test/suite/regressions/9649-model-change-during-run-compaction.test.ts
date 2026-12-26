import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createReductionHandoff } from "../../../src/core/extensions/builtin/compaction/context-reduction-handoff.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { createHarness, type Harness } from "../harness.ts";

const QUESTION = "What does the report say?";

/** A run that a context reduction paused, with its summary request held open on the first model. */
async function pausedForSummary(
	options: {
		beforePause?: (session: Harness["session"]) => Promise<unknown>;
		/** What the repeated summary requests do; without it they answer. */
		repeat?: "fails" | "is held";
	} = {},
) {
	const release = Promise.withResolvers<AssistantMessage>();
	const requested: PromiseWithResolvers<void>[] = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
	const summaryModels: string[] = [];
	const summary = async (
		_context: unknown,
		request: { signal?: AbortSignal } | undefined,
		_state: unknown,
		model: { id: string },
	): Promise<AssistantMessage> => {
		summaryModels.push(model.id);
		requested[summaryModels.length - 1]?.resolve();
		if (summaryModels.length > 1 && options.repeat === "fails")
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid request: no summary" });
		if (summaryModels.length > 1 && options.repeat === undefined)
			return fauxAssistantMessage("<summary>The work so far.</summary>");
		const stopped = new Promise<AssistantMessage>((resolve) => {
			request?.signal?.addEventListener("abort", () => resolve(fauxAssistantMessage("", { stopReason: "aborted" })));
		});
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
						await options.beforePause?.(harness.session);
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
		...Array.from(
			{ length: 5 },
			() =>
				(...request: Parameters<typeof summary>) =>
					harness.session.isCompacting ? summary(...request) : fauxAssistantMessage("It says all is well."),
		),
	]);
	const asked = harness.session.prompt(QUESTION);
	await requested[0]?.promise;
	expect(harness.session).toMatchObject({ isStreaming: false, isCompacting: true });
	const finishSummary = () => release.resolve(fauxAssistantMessage("<summary>The work so far.</summary>"));
	const summaryRequested = (number: number) => requested[number - 1]?.promise;
	return { harness, asked, summaryModels, finishSummary, summaryRequested };
}

/** A client's connection: each call is one JSON line in and the answer with its id out. */
function connect(session: Harness["session"]) {
	const lines: { id?: string; success?: boolean; data?: Record<string, unknown> }[] = [];
	const runtime = {
		session,
		setRebindSession: () => {},
		rebindSession: async () => {},
		dispose: async () => {},
		runInProjectTrustChangeOrder: async <T>(run: () => Promise<T>) => run(),
	};
	const handler = createRpcConnectionHandler(runtime as never, {
		writeRaw: (chunk) => {
			for (const line of chunk.split("\n")) if (line) lines.push(JSON.parse(line));
		},
		waitForBackpressure: async () => {},
	});
	let sent = 0;
	return async (command: object) => {
		await handler.ready;
		const id = `request-${++sent}`;
		await handler.handleInputLine(JSON.stringify({ id, ...command }));
		return lines.find((line) => line.id === id);
	};
}
const SWITCH = { type: "set_model", provider: "faux", modelId: "two", scope: "session" };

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

	it("reports the error when the repeated summary fails", async () => {
		const { harness, asked, summaryModels } = await pausedForSummary({ repeat: "fails" });
		harnesses.push(harness);

		expect(await connect(harness.session)(SWITCH)).toMatchObject({ success: true });
		await asked;
		await harness.session.waitForSettledSessionWork();

		expect(summaryModels.slice(0, 2)).toEqual(["one", "two"]);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			aborted: false,
			errorMessage: expect.stringContaining("no summary"),
		});
	});

	it("says that the question is open when the model keeps changing", async () => {
		const { harness, asked, summaryModels, summaryRequested } = await pausedForSummary({ repeat: "is held" });
		harnesses.push(harness);
		const send = connect(harness.session);

		for (const [index, modelId] of ["two", "one", "two"].entries()) {
			await summaryRequested(index + 1);
			await send({ ...SWITCH, modelId });
		}
		await asked;
		await harness.session.waitForSettledSessionWork();

		expect(summaryModels).toEqual(["one", "two", "one"]);
		expect(harness.eventsOfType("continuation_error").map((event) => event.errorMessage)).toEqual([
			expect.stringContaining("was not answered"),
		]);
		expect(harness.session.isCompacting).toBe(false);
	});

	it.each([{}, { effectId: "switch-1" }])(
		"RPC set_model with %j applies at once and the question is answered once",
		async (identity) => {
			const { harness, asked, summaryModels } = await pausedForSummary();
			harnesses.push(harness);

			expect(await connect(harness.session)({ ...SWITCH, ...identity })).toMatchObject({ success: true });
			expect(harness.session.model?.id).toBe("two");
			await asked;
			await harness.session.waitForSettledSessionWork();

			expect(summaryModels).toEqual(["one", "two"]);
			const answers = harness
				.eventsOfType("message_end")
				.filter((event) => JSON.stringify(event.message).includes("It says all is well."));
			expect(answers).toHaveLength(1);
		},
	);

	it.each(["during the summary", "just before the pause"])(
		"a tracked RPC set_model %s waits, shows itself and applies after the answer",
		async (when) => {
			const send = async (session: Harness["session"]) => {
				const identity = { effectId: "switch-1", expectedDurableSessionId: session.sessionId };
				expect(await connect(session)({ ...SWITCH, ...identity })).toMatchObject({
					success: true,
					data: { state: "accepted" },
				});
			};
			const before = when === "just before the pause";
			const { harness, asked, summaryModels, finishSummary } = await pausedForSummary(
				before ? { beforePause: send } : {},
			);
			harnesses.push(harness);
			if (!before) await send(harness.session);
			const waitingModel = async () =>
				(await connect(harness.session)({ type: "get_state" }))?.data?.pendingModelSwitch;
			expect(await waitingModel()).toEqual({ provider: "faux", id: "two" });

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
			expect(await waitingModel()).toBeNull();
		},
	);
});
