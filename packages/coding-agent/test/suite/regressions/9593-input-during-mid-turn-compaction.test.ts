import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type Model,
} from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import compactionExtension from "../../../src/core/extensions/builtin/compaction/index.ts";
import type { RpcClientInput } from "../../../src/modes/rpc/client-admission-record.ts";
import { handleClientInput } from "../../../src/modes/rpc/client-input-handler.ts";
import { createHarness, type Harness } from "../harness.ts";

const API = "senpi-9593";
const WINDOW = 100_000;
const PAGES = [43_442, 18_149];
const MESSAGE = "MESSAGE-DURING-COMPACTION";
const usage = (input: number) => ({
	input,
	output: 50,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + 50,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

/** One turn that has to compact between its two tool calls. `contexts` holds what the model was given, summaries left out. */
async function survey(contexts: string[], summary: "answers" | "fails" | (() => void) = "answers"): Promise<Harness> {
	let fetched = 0;
	let onSummary = typeof summary === "function" ? summary : undefined;
	const harness = await createHarness({
		settings: { compaction: { enabled: true } },
		extensionFactories: [
			compactionExtension,
			(pi) => {
				pi.registerTool({
					name: "fetch_page",
					label: "Fetch page",
					description: "Return the full text of page n",
					parameters: Type.Object({ n: Type.Number() }),
					execute: async (_id, params) => {
						const { n } = params as { n: number };
						fetched = Math.max(fetched, n);
						return {
							content: [
								{
									type: "text",
									text: "lorem ipsum dolor sit amet ".repeat(Math.ceil((PAGES[n - 1] ?? 10) / 27)),
								},
							],
							details: {},
						};
					},
				});
			},
		],
	});
	const respond = (
		_model: unknown,
		context: { messages: { content: unknown }[] },
		options?: { signal?: AbortSignal },
	) => {
		const text = JSON.stringify(context.messages);
		const input = 70_500 + Math.ceil(text.length / 4);
		const summarizes = JSON.stringify(context.messages.at(-1)?.content ?? "").includes("[INTERNAL ");
		if (!summarizes) contexts.push(text);
		const message: AssistantMessage =
			input > WINDOW
				? {
						...fauxAssistantMessage(""),
						stopReason: "error",
						errorMessage: `prompt is too long: ${input} tokens > ${WINDOW} maximum`,
					}
				: summarizes
					? summary === "fails"
						? { ...fauxAssistantMessage(""), stopReason: "error", errorMessage: "invalid request: no summary" }
						: fauxAssistantMessage("<summary>Fetched the earlier pages; continue.</summary>")
					: fetched < PAGES.length
						? fauxAssistantMessage(
								[fauxToolCall("fetch_page", { n: fetched + 1 }, { id: `call-${fetched + 1}` })],
								{ stopReason: "toolUse" },
							)
						: fauxAssistantMessage([fauxText("DONE")]);
		const done = { ...message, api: API, provider: API, model: API, usage: usage(input) };
		const stream = createAssistantMessageEventStream();
		if (summarizes && onSummary !== undefined) {
			// Only the first summary waits to be stopped; the retry after it answers.
			const asked = onSummary;
			onSummary = undefined;
			const aborted = { ...done, stopReason: "aborted", content: [] } as AssistantMessage;
			options?.signal?.addEventListener("abort", () => {
				stream.push({ type: "error", reason: "aborted", error: aborted });
				stream.end(aborted);
			});
			asked();
			return stream;
		}
		stream.push({ type: "done", reason: done.stopReason, message: done } as never);
		stream.end(done);
		return stream;
	};
	registerApiProvider({ api: API, stream: respond as never, streamSimple: respond as never }, API);
	const model: Model<typeof API> = {
		...harness.getModel(),
		api: API,
		provider: API,
		id: API,
		name: "Small window",
		baseUrl: API,
		contextWindow: WINDOW,
		maxTokens: 24_000,
	};
	const runtime = harness.modelRegistry.modelRuntime;
	await runtime.registerProvider(API, { api: API, apiKey: "test-key", baseUrl: API, models: [model] });
	const registered = runtime.getModel(API, API);
	if (!registered) throw new Error("test setup: the model was not registered");
	await harness.session.bindExtensions({});
	await harness.session.setModel(registered);
	return harness;
}

const RPC_PROMPT = {
	type: "prompt",
	message: MESSAGE,
	expandPromptTemplates: false,
	unknownCommandAsText: true,
} as const;

/** The input as an RPC client sends it, over a socket or stdio; a refusal is answered, not thrown. */
async function overRpc(harness: Harness, command: RpcClientInput): Promise<void> {
	const answers: { success?: boolean; error?: string }[] = [];
	await handleClientInput(harness.session, command, {
		output: (record) => answers.push(record),
		promptCalls: new Set(),
	});
	expect(answers).toMatchObject([{ success: true, data: { disposition: "queued" } }]);
}

const INPUTS = (["steer", "followUp"] as const).flatMap((mode) =>
	(
		[
			[`${mode}()`, (h: Harness) => h.session[mode](MESSAGE)],
			[`prompt() as ${mode}`, (h: Harness) => h.session.prompt(MESSAGE, { streamingBehavior: mode })],
			[`RPC prompt as ${mode}`, (h: Harness) => overRpc(h, { ...RPC_PROMPT, streamingBehavior: mode })],
			[
				`RPC ${mode} with whenIdle "start"`,
				(h: Harness) =>
					overRpc(h, { type: mode === "steer" ? "steer" : "follow_up", message: MESSAGE, whenIdle: "start" }),
			],
		] as const
	).map(([name, send]) => ({ name, send })),
);

describe("senpi#9593: input with a streamingBehavior during a compaction in the middle of a turn", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		unregisterApiProviders(API);
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** Sends the input when the turn's compaction starts and resolves when the run is over. */
	async function sendDuringCompaction(harness: Harness, send: (h: Harness) => Promise<unknown>) {
		harnesses.push(harness);
		const sent = Promise.withResolvers<unknown>();
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "compaction_start") return;
			unsubscribe();
			expect(harness.session.isStreaming).toBe(true);
			sent.resolve(send(harness));
		});
		await harness.session.prompt("Survey the pages and write a report.");
		await sent.promise;
		await harness.session.waitForIdle();
	}

	it.each(INPUTS)("$name is accepted and the model reads it once", async ({ send }) => {
		const contexts: string[] = [];
		await sendDuringCompaction(await survey(contexts), send);

		expect((contexts.at(-1) ?? "").split(MESSAGE).length - 1).toBe(1);
	});

	it.each(INPUTS)("$name is still read when the compaction fails", async ({ send }) => {
		const contexts: string[] = [];
		const harness = await survey(contexts, "fails");
		await sendDuringCompaction(harness, send);

		expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({ result: undefined, aborted: false });
		expect((contexts.at(-1) ?? "").split(MESSAGE).length - 1).toBe(1);
	});

	it.each(INPUTS)("$name is still read when the compaction is stopped", async ({ send }) => {
		const contexts: string[] = [];
		const sent = Promise.withResolvers<unknown>();
		const harness = await survey(contexts, () => {
			expect(harness.session.isStreaming).toBe(true);
			sent.resolve(send(harness).finally(() => harness.session.abortCompaction()));
		});
		harnesses.push(harness);
		await harness.session.prompt("Survey the pages and write a report.");
		await sent.promise;
		await harness.session.waitForIdle();

		expect(harness.eventsOfType("compaction_end").some((event) => event.aborted)).toBe(true);
		expect((contexts.at(-1) ?? "").split(MESSAGE).length - 1).toBe(1);
	});
});
