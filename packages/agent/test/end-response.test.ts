import {
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { Agent } from "../src/index.ts";

interface OpenResponse {
	readonly stream: AssistantMessageEventStream;
	readonly partial: AssistantMessage;
	readonly signal: AbortSignal | undefined;
}

function drivenAgent() {
	const responses: OpenResponse[] = [];
	const waiting: Array<(response: OpenResponse) => void> = [];
	const agent = new Agent({
		streamFn: (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			const response = {
				stream,
				partial: fauxAssistantMessage([{ type: "text", text: "" }]),
				signal: options?.signal,
			};
			const next = waiting.shift();
			if (next) next(response);
			else responses.push(response);
			return stream;
		},
	});
	const nextResponse = (): Promise<OpenResponse> => {
		const ready = responses.shift();
		return ready ? Promise.resolve(ready) : new Promise((resolve) => waiting.push(resolve));
	};
	const updated = () =>
		new Promise<number | undefined>((resolve) => {
			const stop = agent.subscribe((event) => {
				if (event.type !== "message_update") return;
				stop();
				resolve(agent.responseId);
			});
		});
	const write = async ({ stream, partial }: OpenResponse, text: string) => {
		const seen = updated();
		partial.content = [{ type: "text", text }];
		stream.push({ type: "start", partial });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
		const id = await seen;
		if (id === undefined) throw new Error("no response is open");
		return id;
	};
	const finish = ({ stream, partial }: OpenResponse) => {
		stream.push({ type: "done", reason: "stop", message: partial });
		stream.end(partial);
	};
	const replies = () =>
		agent.state.messages.flatMap((message) =>
			message.role === "assistant" ? [[message.stopReason, message.content] as const] : [],
		);
	return { agent, nextResponse, write, finish, replies };
}

// senpi#10148; the contract is specs/tla/response-end.tla.ts
describe("Agent.endResponse", () => {
	it("closes the request, completes the reply and runs the input queued behind it once", async () => {
		const { agent, nextResponse, write, finish, replies } = drivenAgent();
		const run = agent.prompt("hello");
		const first = await nextResponse();
		const id = await write(first, "answer");
		agent.followUp({ role: "user", content: "next", timestamp: 1 });

		expect(agent.endResponse(id)).toBe(true);
		const second = await nextResponse();
		expect(first.signal?.aborted).toBe(true);
		await write(second, "second answer");
		expect(agent.endResponse(id)).toBe(false);
		finish(second);
		await run;

		expect(second.partial.stopReason).toBe("stop");
		expect(replies()).toEqual([
			["stop", [{ type: "text", text: "answer" }]],
			["stop", [{ type: "text", text: "second answer" }]],
		]);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("leaves a response alone once it holds a tool call", async () => {
		const { agent, nextResponse, write, finish, replies } = drivenAgent();
		const run = agent.prompt("hello");
		const first = await nextResponse();
		const id = await write(first, "answer");
		first.partial.content.push(fauxToolCall("missing", {}, { id: "call" }));

		expect(agent.endResponse(id)).toBe(false);
		first.partial.stopReason = "toolUse";
		first.stream.push({ type: "done", reason: "toolUse", message: first.partial });
		first.stream.end(first.partial);
		const second = await nextResponse();
		await write(second, "done");
		finish(second);
		await run;

		expect(replies().map(([reason]) => reason)).toEqual(["toolUse", "stop"]);
	});

	it("reports the user's stop when both arrive together", async () => {
		const { agent, nextResponse, write, replies } = drivenAgent();
		const run = agent.prompt("hello");
		const id = await write(await nextResponse(), "answer");
		agent.followUp({ role: "user", content: "next", timestamp: 1 });

		expect(agent.endResponse(id)).toBe(true);
		agent.abort();
		await run;

		expect(replies().map(([reason]) => reason)).toEqual(["aborted"]);
		expect(agent.hasQueuedMessages()).toBe(true);
	});
});
