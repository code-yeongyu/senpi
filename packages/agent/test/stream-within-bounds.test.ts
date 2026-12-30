import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	type Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AssistantStreamBounds, streamWithinBounds } from "../src/index.ts";

type RequestOptions = Parameters<Parameters<typeof streamWithinBounds>[3]>[0];

function createModel(api: "openai-completions" | "anthropic-messages"): Model<typeof api> {
	return {
		id: "bounded",
		name: "bounded",
		api,
		provider: "local",
		baseUrl: "http://127.0.0.1:1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

const MESSAGE: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "hi" }],
	api: "openai-completions",
	provider: "local",
	model: "bounded",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
};

describe("streamWithinBounds", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	/** Starts reading a silent provider stream; `outcome` settles with the event types read, or the error. */
	function open(
		bounds: AssistantStreamBounds,
		options: { api?: "openai-completions" | "anthropic-messages"; signal?: AbortSignal } = {},
	) {
		const stream: AssistantMessageEventStream = createAssistantMessageEventStream();
		let request: RequestOptions | undefined;
		const events = streamWithinBounds(
			createModel(options.api ?? "openai-completions"),
			bounds,
			options.signal,
			(given) => {
				request = given;
				return stream;
			},
		);
		let settled = false;
		const read = async (): Promise<string[] | Error> => {
			const types: string[] = [];
			try {
				for await (const event of events) types.push(event.type);
				return types;
			} catch (error) {
				return error as Error;
			} finally {
				settled = true;
			}
		};
		const outcome = read();
		if (!request) throw new Error("the provider stream was not opened");
		return { stream, request, outcome, isSettled: () => settled };
	}

	it("yields the stream's events and leaves no timer behind", async () => {
		const { stream, outcome } = open({ timeoutMs: 1_000, streamStartTimeoutMs: 1_000 });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "hi", partial: MESSAGE });
		stream.push({ type: "done", reason: "stop", message: MESSAGE });

		expect(await outcome).toEqual(["text_delta", "done"]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("ends a request without a first event at the start bound", async () => {
		const { request, outcome } = open({ timeoutMs: 9_000, streamStartTimeoutMs: 1_000 });
		await vi.advanceTimersByTimeAsync(1_000);

		expect(await outcome).toMatchObject({ name: "StreamStartTimeoutError" });
		expect(request.signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("waits without a limit when the bounds are off", async () => {
		const { stream, outcome, isSettled } = open({ timeoutMs: undefined, streamStartTimeoutMs: 0 });
		await vi.advanceTimersByTimeAsync(3_600_000);
		expect(isSettled()).toBe(false);

		stream.push({ type: "done", reason: "stop", message: MESSAGE });
		expect(await outcome).toEqual(["done"]);
	});

	it("ends a stream that stops midway at the idle bound", async () => {
		const { stream, outcome, isSettled } = open({ timeoutMs: 2_000, streamStartTimeoutMs: 1_000 });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "h", partial: MESSAGE });
		await vi.advanceTimersByTimeAsync(1_999);
		expect(isSettled()).toBe(false);
		await vi.advanceTimersByTimeAsync(1);

		expect(await outcome).toMatchObject({ name: "StreamIdleTimeoutError" });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("lets keep-alive bytes extend the start bound up to their own cap", async () => {
		const { request, outcome, isSettled } = open({
			timeoutMs: 1_000,
			streamStartTimeoutMs: 1_000,
			streamKeepAliveTimeoutMs: 3_000,
		});
		for (let elapsed = 0; elapsed < 2_500; elapsed += 500) {
			request.onTransportActivity?.();
			await vi.advanceTimersByTimeAsync(500);
		}
		expect(isSettled()).toBe(false);
		request.onTransportActivity?.();
		await vi.advanceTimersByTimeAsync(499);
		request.onTransportActivity?.();
		await vi.advanceTimersByTimeAsync(1_000);

		expect(await outcome).toMatchObject({ name: "StreamKeepAliveTimeoutError" });
	});

	it("applies the transport-silence bound only to routes that send keep-alives", async () => {
		const bounds = { timeoutMs: 9_000, streamStartTimeoutMs: 9_000, transportSilenceTimeoutMs: 1_000 };
		const keepAliveRoute = open(bounds, { api: "anthropic-messages" });
		const quietRoute = open(bounds);
		await vi.advanceTimersByTimeAsync(1_000);

		expect(await keepAliveRoute.outcome).toMatchObject({ name: "StreamTransportSilentError" });
		expect(quietRoute.isSettled()).toBe(false);
		await vi.advanceTimersByTimeAsync(8_000);
		expect(await quietRoute.outcome).toMatchObject({ name: "StreamStartTimeoutError" });
	});

	it.each(["before the first event", "mid-stream"])("ends at once when the caller aborts %s", async (phase) => {
		const caller = new AbortController();
		const { stream, request, outcome } = open(
			{ timeoutMs: 5_000, streamStartTimeoutMs: 5_000 },
			{ signal: caller.signal },
		);
		if (phase === "mid-stream") {
			stream.push({ type: "text_delta", contentIndex: 0, delta: "h", partial: MESSAGE });
			await vi.advanceTimersByTimeAsync(0);
		}
		caller.abort(new Error("stopped by the user"));

		expect(await outcome).toMatchObject({ message: "stopped by the user" });
		expect(request.signal?.aborted).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});
});
