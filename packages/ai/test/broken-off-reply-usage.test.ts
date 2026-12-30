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

/** How each backend ends a reply, with its final usage or with none at all. */
const responsesDone = (usage: object | null) =>
	sse({ type: "response.output_text.done", item_id: "i", output_index: 0, content_index: 0, text: "Hel" }) +
	sse({
		type: "response.output_item.done",
		output_index: 0,
		item: { ...item, status: "completed", content: [{ type: "output_text", text: "Hel", annotations: [] }] },
	}) +
	sse({ type: "response.completed", response: { id: "r", status: "completed", output: [], usage } });
const zeroResponses = { input_tokens: 0, output_tokens: 0, total_tokens: 0 };
const anthropicEnd = (usage: object | undefined) =>
	sse({ type: "content_block_stop", index: 0 }) +
	sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, ...(usage ? { usage } : {}) }) +
	sse({ type: "message_stop" });
const googleEnd = (usageMetadata: object | undefined) =>
	sse({ candidates: [{ content: { role: "model", parts: [{ text: "lo" }] }, finishReason: "STOP" }], usageMetadata });
const completionsEnd = (usage: object | undefined) =>
	sse({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
	(usage ? sse({ id: "c", choices: [], usage }) : "") +
	"data: [DONE]\n\n";
const responsesEnd = {
	reported: responsesDone({ ...responsesUsage, output_tokens: 7, total_tokens: 518 }),
	zeros: responsesDone(zeroResponses),
	none: responsesDone(null),
	open: responsesHead,
};
type Backend = {
	provider: string;
	path: string;
	head: string;
	failure: string;
	/** The reply's normal end: with a usage, with one that says zero, and with none; `open` is a head without any usage. */
	end: { reported: string; zeros: string; none: string; open: string };
};

const BACKENDS: Record<string, Backend> = {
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
		end: {
			reported: anthropicEnd({ output_tokens: 7 }),
			zeros: anthropicEnd({ input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0 }),
			none: anthropicEnd(undefined),
			open:
				sse({
					type: "message_start",
					message: {
						id: "m",
						type: "message",
						role: "assistant",
						content: [],
						usage: { input_tokens: 0, output_tokens: 0 },
					},
				}) +
				sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) +
				sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }),
		},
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
		end: {
			reported: googleEnd({ promptTokenCount: 511, cachedContentTokenCount: 500, candidatesTokenCount: 7 }),
			zeros: googleEnd({ promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }),
			none: googleEnd(undefined),
			open: sse({ candidates: [{ content: { role: "model", parts: [{ text: "Hel" }] } }] }),
		},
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
		end: {
			reported: completionsEnd({
				prompt_tokens: 511,
				completion_tokens: 7,
				total_tokens: 518,
				prompt_tokens_details: { cached_tokens: 500 },
			}),
			zeros: completionsEnd({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }),
			none: completionsEnd(undefined),
			open: sse({
				id: "c",
				choices: [{ index: 0, delta: { role: "assistant", content: "Hel" }, finish_reason: null }],
			}),
		},
	},
	"openai-responses": {
		provider: "openai",
		path: "/v1",
		head: responsesHead,
		failure: responsesFailure,
		end: responsesEnd,
	},
	"openai-codex-responses": {
		provider: "openai-codex",
		path: "",
		head: responsesHead,
		failure: responsesFailure,
		end: responsesEnd,
	},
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

/** Sends the head of a reply and ends it as asked once its text has arrived; `open` sends a head without any usage. */
async function breakOff(
	api: string,
	ending: "failure" | "cut" | "stop" | "reported" | "zeros" | "none",
	head: "head" | "open" = "head",
): Promise<AssistantMessage> {
	const backend = BACKENDS[api];
	if (!backend) throw new Error(`no backend ${api}`);
	let reply: ServerResponse | undefined;
	const server = createServer((request, response) => {
		request.resume();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(head === "open" ? backend.end.open : backend.head);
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
	let ended = false;
	for await (const event of stream) {
		if (event.type !== "text_delta" || ended) continue;
		ended = true;
		if (ending === "failure") reply?.end(backend.failure);
		else if (ending === "cut") reply?.destroy();
		else if (ending === "stop") stop.abort();
		else reply?.end(backend.end[ending]);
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

describe("usage that never arrived as final is marked (senpi#9828)", () => {
	it.each(Object.keys(BACKENDS))("%s: a final usage has no mark, also when it says zero", async (api) => {
		const reported = await breakOff(api, "reported");
		expect(reported).toMatchObject({ stopReason: "stop", usage: { input: 11, output: 7, cacheRead: 500 } });
		expect(reported.usage).not.toHaveProperty("incomplete");

		const zeros = await breakOff(api, "zeros");
		expect(zeros).toMatchObject({ stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0 } });
		expect(zeros.usage).not.toHaveProperty("incomplete");
	});

	it.each(Object.keys(BACKENDS))("%s: a reply that ends normally without any usage is marked", async (api) => {
		expect(await breakOff(api, "none", "open")).toMatchObject({
			stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, incomplete: true },
		});
	});

	it.each(Object.keys(BACKENDS))("%s: a reply cut before its final usage is marked", async (api) => {
		for (const [ending, stopReason] of [
			["cut", "error"],
			["stop", "aborted"],
		] as const) {
			expect(await breakOff(api, ending)).toMatchObject({ stopReason, usage: { incomplete: true } });
			expect(await breakOff(api, ending, "open")).toMatchObject({
				stopReason,
				usage: { input: 0, output: 0, incomplete: true },
			});
		}
	});

	it("a gateway that opens with 0/0 and is cut looks different from one that reported zero", async () => {
		const cut = await breakOff("anthropic-messages", "cut", "open");
		const zero = await breakOff("anthropic-messages", "zeros", "open");
		expect({ ...cut.usage, incomplete: undefined }).toEqual({ ...zero.usage, incomplete: undefined });
		expect([cut.usage.incomplete, zero.usage.incomplete]).toEqual([true, undefined]);
	});
});
