import { createServer } from "node:http";
import { getModel, streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { Agent, type AgentTool } from "../src/index.ts";

const modelId = ["claude", "sonnet", "4", "6"].join("-") as Parameters<typeof getModel>[1];

// Replay only the wire. The native adapter must decode the stop, and the loop must
// execute the tool and send its result before the endpoint returns an empty turn.
function frames(reason: string, call: boolean): string {
	const events = [
		{
			type: "message_start",
			message: {
				id: call ? "msg_send" : "msg_finish",
				type: "message",
				role: "assistant",
				model: modelId,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		},
		...(call
			? [
					{
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "toolu_send", name: "send_message", input: {} },
					},
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "input_json_delta", partial_json: '{"text":"PONG"}' },
					},
					{ type: "content_block_stop", index: 0 },
				]
			: []),
		{ type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

async function run(status: "done" | "pending" | "failed" | "no-call", reason = "end_turn") {
	const requests: string[] = [];
	const delivered: string[] = [];
	const server = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			requests.push(body);
			const call = requests.length === 1 && status !== "no-call";
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(frames(call ? "tool_use" : reason, call));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
		const parameters = Type.Object({ text: Type.String() });
		const send: AgentTool<typeof parameters> = {
			name: "send_message",
			label: "Send",
			description: "Send a reply",
			parameters,
			async execute(_id, { text }) {
				if (status === "failed") throw new Error("Delivery failed");
				if (status === "done") delivered.push(text);
				return {
					content: [{ type: "text", text: status === "done" ? "Sent." : "Not confirmed yet." }],
					details: { kind: "send_result", status, op: "post" },
				};
			},
		};
		const agent = new Agent({
			streamFn: streamSimple,
			getApiKey: () => "test-key",
			initialState: {
				model: { ...getModel("anthropic", modelId), baseUrl: `http://127.0.0.1:${address.port}` },
				thinkingLevel: "off",
				tools: [send],
			},
		});
		const stops: string[] = [];
		agent.subscribe((event) => {
			if (event.type === "turn_end" && event.message.role === "assistant") stops.push(event.message.stopReason);
		});
		await agent.prompt("Send PONG.");
		return { requests, delivered, stops, final: agent.state.messages.at(-1) };
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

it("settles a native empty end_turn after send_message without another request", async () => {
	const { requests, delivered, stops, final } = await run("done");
	expect(delivered).toEqual(["PONG"]);
	expect(requests[1]).toContain('"tool_use_id":"toolu_send"');
	expect(requests[1]).toContain("Sent.");
	expect.soft(final).toMatchObject({ role: "assistant", content: [], rawStopReason: "end_turn", stopReason: "stop" });
	expect.soft(final).not.toHaveProperty("errorMessage");
	expect.soft(stops).toEqual(["toolUse", "stop"]);
	expect(requests).toHaveLength(2);
});

it.each([
	["no-call", "end_turn", 2],
	["failed", "end_turn", 3],
	["pending", "end_turn", 3],
	["done", "stop_sequence", 3],
] as const)("retains bounded empty recovery for %s then %s", async (status, reason, count) => {
	const { requests, final } = await run(status, reason);
	expect(requests).toHaveLength(count);
	expect(final).toMatchObject({ stopReason: "error", errorMessage: "Model returned an empty response twice" });
});

it("preserves a native refusal even after delivery", async () => {
	const { requests, final } = await run("done", "refusal");
	expect(requests).toHaveLength(2);
	expect(final).toMatchObject({ stopReason: "error", rawStopReason: "refusal" });
});
