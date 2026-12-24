import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9590: a message sent during a tool run without starting a turn was missing from the rest of that turn and then
// appeared in the middle of the next turn's history, so everything after it was written to the prompt cache again.
const harnesses: Harness[] = [];

const servers: Server[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});

const work: AgentTool = {
	name: "work",
	label: "Work",
	description: "Does some work",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "worked" }], details: {} }),
};

/** Runs two turns, three requests with a tool call in the first, and returns the messages of every request. */
async function requestsOf(notify: (pi: ExtensionAPI) => void): Promise<string[][]> {
	const harness = await createHarness({ tools: [work], extensionFactories: [notify] });
	harnesses.push(harness);
	const requests: string[][] = [];
	const answer = (message: ReturnType<typeof fauxAssistantMessage>) => (context: Context) => {
		requests.push(context.messages.map(({ role, content }) => JSON.stringify({ role, content })));
		return message;
	};
	const call = () => answer(fauxAssistantMessage(fauxToolCall("work", {}), { stopReason: "toolUse" }));
	harness.setResponses([
		call(),
		call(),
		answer(fauxAssistantMessage("first done")),
		answer(fauxAssistantMessage("second done")),
	]);
	await harness.session.prompt("first");
	await harness.session.prompt("second");
	return requests;
}

function expectAppendOnly(requests: readonly string[][]): void {
	for (const [index, request] of requests.entries()) {
		const previous = requests[index - 1] ?? [];
		expect(request.slice(0, previous.length), `request ${index + 1} keeps what request ${index} sent`).toEqual(
			previous,
		);
	}
}

const holdsNotice = (request: readonly string[] | undefined) =>
	request?.some((message) => message.includes("NOTICE")) ?? false;

describe("a message that starts no turn keeps the history append-only (senpi#9590)", () => {
	it.each([{ deliverAs: "steer" as const }, {}])(
		"reaches the next request of the running turn with %o",
		async (options) => {
			let sent = false;
			const requests = await requestsOf((pi) => {
				pi.on("tool_execution_end", () => {
					if (sent) return;
					sent = true;
					pi.sendMessage(
						{ customType: "notice", content: "NOTICE", display: true },
						{ triggerTurn: false, ...options },
					);
				});
			});

			expect(requests).toHaveLength(4);
			expectAppendOnly(requests);
			expect(requests.map(holdsNotice)).toEqual([false, true, true, true]);
		},
	);

	it("waits for the next turn when the running one makes no further request, and starts none", async () => {
		let answers = 0;
		const requests = await requestsOf((pi) => {
			pi.on("message_start", ({ message }) => {
				if (message.role !== "assistant" || ++answers !== 3) return;
				pi.sendMessage(
					{ customType: "notice", content: "NOTICE", display: true },
					{ triggerTurn: false, deliverAs: "steer" },
				);
			});
		});

		expect(requests).toHaveLength(4);
		expectAppendOnly(requests);
		expect(requests.map(holdsNotice)).toEqual([false, false, false, true]);
	});
});

type Api = "openai-completions" | "anthropic-messages";

/** One streamed answer: a call of the `work` tool, or the final text. */
function answerOf(api: Api, callsTool: boolean): string {
	const events: object[] =
		api === "openai-completions"
			? [
					{
						id: "a",
						choices: [
							{
								index: 0,
								delta: callsTool
									? { tool_calls: [{ index: 0, id: "call", function: { name: "work", arguments: "{}" } }] }
									: { content: "done" },
								finish_reason: null,
							},
						],
					},
					{ id: "a", choices: [{ index: 0, delta: {}, finish_reason: callsTool ? "tool_calls" : "stop" }] },
				]
			: [
					{
						type: "message_start",
						message: {
							id: "a",
							type: "message",
							role: "assistant",
							model: "wire",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 1, output_tokens: 1 },
						},
					},
					{
						type: "content_block_start",
						index: 0,
						content_block: callsTool
							? { type: "tool_use", id: "call", name: "work", input: {} }
							: { type: "text", text: "" },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: callsTool
							? { type: "input_json_delta", partial_json: "{}" }
							: { type: "text_delta", text: "done" },
					},
					{ type: "content_block_stop", index: 0 },
					{
						type: "message_delta",
						delta: { stop_reason: callsTool ? "tool_use" : "end_turn", stop_sequence: null },
						usage: { output_tokens: 1 },
					},
					{ type: "message_stop" },
				];
	const frames = events.map(
		(event) => `${"type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
	);
	return frames.join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : "");
}

/** The same two turns against a local HTTP provider: the body of every request, as it arrived there. */
async function bodiesOf(api: Api, notify: (pi: ExtensionAPI) => void): Promise<Record<string, unknown>[]> {
	const bodies: Record<string, unknown>[] = [];
	const server = createServer(async (request, response) => {
		let text = "";
		for await (const chunk of request) text += chunk;
		// Cache markers move to the newest messages by design and are not part of the cached text.
		bodies.push(JSON.parse(text, (key, value) => (key === "cache_control" ? undefined : value)));
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(answerOf(api, bodies.length < 3));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const harness = await createHarness({
		tools: [work],
		extensionFactories: [notify],
		modelsJson: {
			providers: {
				wire: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "test", api, models: [{ id: "wire" }] },
			},
		},
	});
	harnesses.push(harness);
	const model = harness.modelRegistry.find("wire", "wire");
	if (!model) throw new Error("the wire model was not registered");
	await harness.session.setModel(model);
	await harness.session.prompt("first");
	await harness.session.prompt("second");
	return bodies;
}

describe("the request bodies a provider receives stay append-only (senpi#9590)", () => {
	it.each(["openai-completions", "anthropic-messages"] as const)("on %s", async (api) => {
		let sent = false;
		const bodies = await bodiesOf(api, (pi) => {
			pi.on("tool_execution_end", () => {
				if (sent) return;
				sent = true;
				pi.sendMessage(
					{ customType: "notice", content: "NOTICE", display: true },
					{ triggerTurn: false, deliverAs: "steer" },
				);
			});
		});

		expect(bodies).toHaveLength(4);
		const messages = bodies.map((body) => (body.messages as unknown[]).map((message) => JSON.stringify(message)));
		expectAppendOnly(messages);
		expect(messages.map(holdsNotice)).toEqual([false, true, true, true]);
		for (const { system, tools } of bodies)
			expect({ system, tools }).toEqual({ system: bodies[0]?.system, tools: bodies[0]?.tools });
	});
});
