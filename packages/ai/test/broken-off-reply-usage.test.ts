import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { Api, AssistantMessage, Model } from "../src/types.ts";

/** What each backend reports before a reply breaks off, in its own words: 511 tokens in, 500 of them cached, 3 out. */
const sse = (data: object) => `${"type" in data ? `event: ${data.type}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
const responsesUsage = {
	input_tokens: 511,
	output_tokens: 3,
	total_tokens: 514,
	input_tokens_details: { cached_tokens: 500 },
	output_tokens_details: { reasoning_tokens: 0 },
};
const item = { type: "message", id: "i", role: "assistant", status: "in_progress", content: [] };
const responsesHead =
	sse({ type: "response.created", response: { id: "r", status: "in_progress", output: [], usage: null } }) +
	sse({ type: "response.output_item.added", output_index: 0, item }) +
	sse({
		type: "response.content_part.added",
		item_id: "i",
		output_index: 0,
		content_index: 0,
		part: { type: "output_text", text: "", annotations: [] },
	}) +
	sse({ type: "response.output_text.delta", item_id: "i", output_index: 0, content_index: 0, delta: "Hel" });
const responsesFailure = sse({
	type: "response.failed",
	response: { id: "r", status: "failed", error: { code: "invalid_prompt", message: "broken" }, usage: responsesUsage },
});

const BACKENDS: Record<string, { provider: string; path: string; head: string; failure: string }> = {
	"anthropic-messages": {
		provider: "anthropic",
		path: "",
		head:
			sse({
				type: "message_start",
				message: {
					id: "m",
					type: "message",
					role: "assistant",
					content: [],
					usage: { input_tokens: 11, cache_read_input_tokens: 500, output_tokens: 3 },
				},
			}) +
			sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
			sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
		failure: sse({ type: "error", error: { type: "invalid_request_error", message: "broken" } }),
	},
	"google-generative-ai": {
		provider: "google",
		path: "/v1beta",
		head: sse({
			candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }],
			usageMetadata: {
				promptTokenCount: 511,
				cachedContentTokenCount: 500,
				candidatesTokenCount: 3,
				totalTokenCount: 514,
			},
		}),
		failure: sse({ error: { code: 400, message: "broken", status: "INVALID_ARGUMENT" } }),
	},
	"openai-completions": {
		provider: "openai",
		path: "/v1",
		head: sse({
			id: "c",
			choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }],
			usage: {
				prompt_tokens: 511,
				completion_tokens: 3,
				total_tokens: 514,
				prompt_tokens_details: { cached_tokens: 500 },
			},
		}),
		failure: sse({ error: { message: "broken", type: "invalid_request_error" } }),
	},
	"openai-responses": { provider: "openai", path: "/v1", head: responsesHead, failure: responsesFailure },
	"openai-codex-responses": { provider: "openai-codex", path: "", head: responsesHead, failure: responsesFailure },
};
const REPORTED = { input: 11, output: 3, cacheRead: 500 };
const accountToken = `h.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "a" } })).toString("base64url")}.s`;

const servers: Server[] = [];
afterEach(() => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

/** Sends the head of a reply and ends it as asked once its text has arrived. */
async function breakOff(api: string, ending: "failure" | "cut" | "stop"): Promise<AssistantMessage> {
	const backend = BACKENDS[api];
	if (!backend) throw new Error(`no backend ${api}`);
	let reply: ServerResponse | undefined;
	const server = createServer((request, response) => {
		request.resume();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(backend.head);
		reply = response;
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const model = {
		id: "test-model",
		name: "Test model",
		api,
		provider: backend.provider,
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}${backend.path}`,
		reasoning: false,
		input: ["text"],
		cost: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 1_000,
	} as Model<Api>;
	const stop = new AbortController();
	const stream = streamSimple(
		model,
		{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
		{ apiKey: accountToken, signal: stop.signal, maxRetries: 0, transport: "sse" },
	);
	for await (const event of stream) {
		if (event.type !== "text_delta") continue;
		if (ending === "failure") reply?.end(backend.failure);
		else if (ending === "cut") reply?.destroy();
		else stop.abort();
	}
	return stream.result();
}

describe("a reply that breaks off keeps the usage its backend reported (senpi#7686)", () => {
	it.each(Object.keys(BACKENDS))("%s: the backend ends it with a failure", async (api) => {
		const message = await breakOff(api, "failure");

		expect(message).toMatchObject({ stopReason: "error", usage: REPORTED });
		expect(message.usage.cost.total).toBe(11);
	});

	it.each(["anthropic-messages", "google-generative-ai", "openai-completions"])(
		"%s: cut off or stopped",
		async (api) => {
			expect(await breakOff(api, "cut")).toMatchObject({ stopReason: "error", usage: REPORTED });
			expect(await breakOff(api, "stop")).toMatchObject({ stopReason: "aborted", usage: REPORTED });
		},
	);
});
