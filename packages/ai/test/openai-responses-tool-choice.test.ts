import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getModel, stream } from "../src/compat.ts";
import type { Tool } from "../src/types.ts";
import { primeResponsesStream } from "../src/api/openai-responses-forced-choice-prime.ts";
import { clearForcedToolChoiceRefusals, primeStreamUntilContent } from "../src/utils/tool-choice-fallback.ts";

type MockEvent =
	| { type: "response.in_progress" }
	| { type: "error"; message: string }
	| { type: "response.output_text.delta"; delta: string }
	| { type: "response.completed"; response: { id: string; usage?: unknown } };

/** A stream event the fake endpoint sends, or an error the SDK raises in-band after the 200 (senpi#8636). */
type MockStreamStep = MockEvent | { readonly inBandError: string };

interface OpenAIMockState {
	lastParams: unknown | undefined;
	calls: unknown[];
	createErrors: Error[];
	events: MockEvent[] | undefined;
	streamScripts: MockStreamStep[][];
}

const mockState = vi.hoisted<OpenAIMockState>(() => ({
	lastParams: undefined,
	calls: [],
	createErrors: [],
	events: undefined,
	streamScripts: [],
}));

vi.mock("openai", () => {
	class FakeOpenAI {
		responses = {
			create: (params: unknown) => {
				mockState.lastParams = params;
				mockState.calls.push(params);
				const createError = mockState.createErrors.shift();
				const script = mockState.streamScripts.shift();
				const eventStream = {
					async *[Symbol.asyncIterator]() {
						const events = script ??
							mockState.events ?? [
								{ type: "response.output_text.delta", delta: "ok" },
								{
									type: "response.completed",
									response: {
										id: "resp_test",
										usage: {
											input_tokens: 1,
											output_tokens: 1,
											output_tokens_details: { reasoning_tokens: 0 },
										},
									},
								},
							];
						for (const event of events) {
							if ("inBandError" in event) throw new Error(event.inBandError);
							yield event;
						}
					},
				};
				const promise = Promise.resolve(eventStream) as Promise<typeof eventStream> & {
					withResponse: () => Promise<{
						data: typeof eventStream;
						response: { status: number; headers: Headers };
					}>;
				};
				promise.withResponse = async () => {
					if (createError) {
						throw createError;
					}
					return {
						data: eventStream,
						response: { status: 200, headers: new Headers() },
					};
				};
				return promise;
			},
		};
	}

	return { default: FakeOpenAI };
});

class HttpStatusError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function recordAt(values: readonly unknown[], index: number): Record<string, unknown> {
	const value = values[index];
	if (!isRecord(value)) {
		throw new Error(`Expected mock call ${index} to be a record`);
	}
	return value;
}

function makeResponsesModel() {
	const { compat: _compat, ...baseModel } = getModel("openai", "gpt-4o-mini")!;
	return { ...baseModel, api: "openai-responses" } as const;
}

describe("openai-responses tool_choice fallback", () => {
	beforeEach(() => {
		clearForcedToolChoiceRefusals();
		mockState.lastParams = undefined;
		mockState.calls.length = 0;
		mockState.createErrors.length = 0;
		mockState.events = undefined;
		mockState.streamScripts.length = 0;
	});

	it("retries forced toolChoice 400 once without tool_choice", async () => {
		mockState.createErrors.push(new HttpStatusError(400, "tool_choice is not supported by this model"));

		const model = makeResponsesModel();
		const tools: Tool[] = [
			{
				name: "ping",
				description: "Ping tool",
				parameters: Type.Object({
					ok: Type.Boolean(),
				}),
			},
		];

		const response = await stream(
			model,
			{
				messages: [{ role: "user", content: "Call ping with ok=true", timestamp: Date.now() }],
				tools,
			},
			{
				apiKey: "test",
				toolChoice: "required",
			},
		).result();

		const firstParams = recordAt(mockState.calls, 0);
		const secondParams = recordAt(mockState.calls, 1);
		expect(response.stopReason).toBe("stop");
		expect(mockState.calls).toHaveLength(2);
		expect(firstParams.tool_choice).toBe("required");
		expect(secondParams.tool_choice).toBeUndefined();
	});

	it("retries without tool_choice when an auto-only gateway model refuses the forced choice (#2224)", async () => {
		// Observed on OmniRoute for opencode-go/muse-spark-1.3-contributor, 2026-09-27.
		mockState.createErrors.push(
			new HttpStatusError(
				400,
				`400: only \`"auto"\` is supported for \`tool_choice\`. \`"none"\`, \`"required"\`, and named function choices are not currently supported`,
			),
		);

		const model = makeResponsesModel();
		const tools: Tool[] = [
			{ name: "todo", description: "Todo tool", parameters: Type.Object({ op: Type.String() }) },
		];

		const response = await stream(
			model,
			{ messages: [{ role: "user", content: "Plan the work", timestamp: Date.now() }], tools },
			{ apiKey: "test", toolChoice: { type: "function", name: "todo" } },
		).result();

		expect(response.stopReason).toBe("stop");
		expect(mockState.calls).toHaveLength(2);
		expect(recordAt(mockState.calls, 0).tool_choice).toEqual({ type: "function", name: "todo" });
		expect(recordAt(mockState.calls, 1).tool_choice).toBeUndefined();
	});

	it("stops forcing a model after a Kiro refusal was retried successfully (senpi#2218)", async () => {
		mockState.createErrors.push(
			new HttpStatusError(400, "400 Kiro supports only automatic tool choice or tool_choice:none"),
		);
		const model = makeResponsesModel();
		const request = () =>
			stream(
				model,
				{
					messages: [{ role: "user", content: "Plan the work", timestamp: Date.now() }],
					tools: [{ name: "todo", description: "Todo tool", parameters: Type.Object({ op: Type.String() }) }],
				},
				{ apiKey: "test", toolChoice: { type: "function", name: "todo" } },
			).result();

		const first = await request();
		const second = await request();

		expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
		expect(mockState.calls.map((_, index) => recordAt(mockState.calls, index).tool_choice)).toEqual([
			{ type: "function", name: "todo" },
			undefined,
			undefined,
		]);
	});

	it("never sends a forced choice when compat.supportsForcedToolChoice is false", async () => {
		const model = { ...makeResponsesModel(), compat: { supportsForcedToolChoice: false } };

		const response = await stream(
			model,
			{
				messages: [{ role: "user", content: "Plan the work", timestamp: Date.now() }],
				tools: [{ name: "todo", description: "Todo tool", parameters: Type.Object({ op: Type.String() }) }],
			},
			{ apiKey: "test", toolChoice: { type: "function", name: "todo" } },
		).result();

		expect(response.stopReason).toBe("stop");
		expect(mockState.calls).toHaveLength(1);
		expect(recordAt(mockState.calls, 0).tool_choice).toBeUndefined();
	});

	it("does not retry when tool_choice was not forced", async () => {
		mockState.createErrors.push(new HttpStatusError(400, "tool_choice is not supported by this model"));

		const model = makeResponsesModel();
		const tools: Tool[] = [
			{ name: "ping", description: "Ping tool", parameters: Type.Object({ ok: Type.Boolean() }) },
		];

		const response = await stream(
			model,
			{
				messages: [{ role: "user", content: "Call ping with ok=true", timestamp: Date.now() }],
				tools,
			},
			{
				apiKey: "test",
				toolChoice: "auto",
			},
		).result();

		expect(response.stopReason).toBe("error");
		expect(mockState.calls).toHaveLength(1);
		expect(recordAt(mockState.calls, 0).tool_choice).toBe("auto");
	});
});

describe("openai-responses forced tool_choice refused inside a 200 stream (senpi#8636)", () => {
	// The refusal opencode-go relays from an auto-only upstream (senpi#8636).
	const AUTO_ONLY_REFUSAL =
		'[invalid_request_error] only `"auto"` is supported for `tool_choice`. `"none"`, `"required"`, and named function choices are not currently supported';
	const keepalive: MockEvent = { type: "response.in_progress" };
	const answer: MockStreamStep[] = [
		{ type: "response.output_text.delta", delta: "planned" },
		{
			type: "response.completed",
			response: {
				id: "resp_ok",
				usage: { input_tokens: 1, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 } },
			},
		},
	];
	const forceTodo = (toolChoice: "auto" | { type: "function"; name: string } = { type: "function", name: "todo" }) =>
		stream(
			makeResponsesModel(),
			{
				messages: [{ role: "user", content: "Plan the work", timestamp: Date.now() }],
				tools: [{ name: "todo", description: "Todo tool", parameters: Type.Object({ op: Type.String() }) }],
			},
			{ apiKey: "test", toolChoice },
		).result();
	const sentToolChoices = () => mockState.calls.map((_, index) => recordAt(mockState.calls, index).tool_choice);

	beforeEach(() => {
		clearForcedToolChoiceRefusals();
		mockState.calls.length = 0;
		mockState.createErrors.length = 0;
		mockState.events = undefined;
		mockState.streamScripts.length = 0;
	});

	it("#given a keepalive and then an in-band refusal of the forced choice #when the forced request streams #then it is retried once without tool_choice, completes, and the model is remembered", async () => {
		mockState.streamScripts.push([keepalive, { inBandError: AUTO_ONLY_REFUSAL }], answer, answer);

		const first = await forceTodo();
		const second = await forceTodo();

		expect(first.stopReason).toBe("stop");
		expect(second.stopReason).toBe("stop");
		expect(sentToolChoices()).toEqual([{ type: "function", name: "todo" }, undefined, undefined]);
	});

	it("#given the refusal arrives as an error event the SDK passes through #when the forced request streams #then it is retried once without tool_choice", async () => {
		mockState.streamScripts.push([keepalive, { type: "error", message: AUTO_ONLY_REFUSAL }], answer);

		const response = await forceTodo();

		expect(response.stopReason).toBe("stop");
		expect(sentToolChoices()).toEqual([{ type: "function", name: "todo" }, undefined]);
	});

	it("#given the refusal arrives after content #when the forced request streams #then the turn fails with no retry", async () => {
		mockState.streamScripts.push([
			{ type: "response.output_text.delta", delta: "par" },
			{ inBandError: AUTO_ONLY_REFUSAL },
		]);

		const response = await forceTodo();

		expect(response.stopReason).toBe("error");
		expect(sentToolChoices()).toEqual([{ type: "function", name: "todo" }]);
	});

	it("#given a request that forced no tool #when the stream refuses in-band #then it fails as before with no retry", async () => {
		mockState.streamScripts.push([keepalive, { inBandError: AUTO_ONLY_REFUSAL }], answer);

		const response = await forceTodo("auto");

		expect(response.stopReason).toBe("error");
		expect(sentToolChoices()).toEqual(["auto"]);
	});
});

describe("forced-choice priming closes the request it read from when priming fails (senpi#8636)", () => {
	/** An SDK-like stream whose `finally` is where the pinned OpenAI SDK aborts the unfinished request. */
	function trackedStream<T>(events: readonly T[]) {
		const state = { finalized: false };
		async function* generate() {
			try {
				yield* events;
			} finally {
				state.finalized = true;
			}
		}
		return { state, stream: generate() };
	}

	it("#given an in-band error frame before any content #when the Responses stream is primed #then priming rejects and the stream is finalized", async () => {
		const { state, stream } = trackedStream([
			{ type: "response.created" },
			{
				type: "error",
				code: "invalid_request_error",
				message: "tool_choice is not supported",
				param: null,
				sequence_number: 1,
			},
		] as never[]);

		await expect(primeResponsesStream(stream, false)).rejects.toThrow("tool_choice is not supported");
		expect(state.finalized).toBe(true);
	});

	it("#given a content predicate that throws an unrelated error #when a stream is primed #then that error surfaces and the stream is finalized", async () => {
		const { state, stream } = trackedStream([1, 2, 3]);

		await expect(
			primeStreamUntilContent(stream, (event) => {
				if (event === 2) throw new Error("unrelated failure");
				return false;
			}),
		).rejects.toThrow("unrelated failure");
		expect(state.finalized).toBe(true);
	});
});
