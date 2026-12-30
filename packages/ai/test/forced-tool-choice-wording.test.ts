import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stream } from "../src/api/openai-completions.ts";
import type { Model } from "../src/types.ts";
import { clearForcedToolChoiceRefusals } from "../src/utils/tool-choice-fallback.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// senpi#9834: a proxy refused the forced choice of the job widget author with an article in the sentence. It was not
// recognised, so every widget request was forced again and refused again.
const FORCED = { type: "function", function: { name: "respond" } } as const;

describe("a server that refuses a forced tool_choice in its own words (senpi#9834)", () => {
	let server: Server;
	let refusal = "";
	let choices: unknown[] = [];

	beforeEach(async () => {
		clearForcedToolChoiceRefusals();
		choices = [];
		server = createServer(async (request, response) => {
			let body = "";
			for await (const chunk of request) body += chunk;
			const { tool_choice } = JSON.parse(body) as { tool_choice?: unknown };
			choices.push(tool_choice);
			if (tool_choice !== undefined) {
				response.writeHead(400, { "content-type": "application/json" });
				response.end(JSON.stringify({ error: { type: "invalid_request_error", message: refusal } }));
				return;
			}
			response.writeHead(200, { "content-type": "text/event-stream" });
			const chunk = { id: "c", object: "chat.completion.chunk", created: 0, model: "m" };
			const choice = { index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" };
			response.end(`data: ${JSON.stringify({ ...chunk, choices: [choice] })}\n\ndata: [DONE]\n\n`);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	});
	afterEach(async () => {
		clearForcedToolChoiceRefusals();
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	});

	function ask() {
		const model: Model<"openai-completions"> = {
			id: "claude-sonnet-5-6",
			name: "Proxied Claude",
			api: "openai-completions",
			provider: "proxy",
			baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 1024,
		};
		const tools = [{ name: "respond", description: "Respond", parameters: Type.Object({}) }];
		return stream(model, normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 1 }], tools }), {
			apiKey: "test",
			maxRetries: 0,
			toolChoice: FORCED,
		}).result();
	}

	it.each([
		'claude-sonnet-5-6 does not support a forced tool_choice. Send tool_choice "auto" and ask for the tool in the prompt.',
		"claude-sonnet-5-6 does not support forced tool_choice.",
	])("asks once more without it and remembers the model: %s", async (message) => {
		refusal = message;
		expect((await ask()).stopReason).toBe("stop");
		expect((await ask()).stopReason).toBe("stop");
		expect(choices).toEqual([FORCED, undefined, undefined]);
	});

	it("reports a refusal of something else as it is", async () => {
		refusal = "claude-sonnet-5-6 does not support a temperature next to tool_choice.";
		const answer = await ask();
		expect(answer.stopReason).toBe("error");
		expect(answer.errorMessage).toContain("does not support a temperature");
		expect(choices).toEqual([FORCED]);
	});
});
