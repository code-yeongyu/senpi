import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { stream, streamSimple } from "../src/api/openai-responses.ts";
import { getSupportedThinkingLevels } from "../src/models.ts";
import type { Message, Model, SimpleStreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { catalogModel } from "./catalog-model.ts";

// senpi#9837: capture the SDK's serialized requests, including the continuation after a local tool.
const astra = catalogModel(
	"openai",
	"openai-responses",
	(model) =>
		model.compat?.supportsConfigurationUpdate === true && getSupportedThinkingLevels(model).includes("persistent"),
	"persistent reasoning and configuration updates",
);
const user = { role: "user", content: "Check the schedule", timestamp: 1 } as const;
const tool = { name: "schedule", description: "Read schedule", parameters: Type.Object({}) };
const refusal = { code: "unsupported_parameter", param: "reasoning.experimental", message: "Not available" };
// Synthetic values, with the four server item shapes from OpenAI's example:
// https://developers.openai.com/api/docs/guides/persistent-reasoning#read-timing-items
const deadline = { type: "reasoning_deadline", id: "d1", reason: "activated", deadline: "2026-12-28T00:00:00Z" };
const clock = { type: "clock_call", id: "c1", call_id: "clock1" };
const timing = [
	deadline,
	{ type: "current_time_reminder", id: "t1", current_time: "2026-12-27T00:00:00Z" },
	clock,
	{ type: "clock_call_output", id: "c2", call_id: "clock1", output: "2026-12-27T00:00:01Z" },
];

function sse(events: unknown[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
}

function completed(output: unknown[] = []): Response {
	return sse([
		...output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item })),
		{ type: "response.completed", response: { status: "completed", output } },
	]);
}

async function socketTurn(frame: unknown, options: SimpleStreamOptions = {}) {
	const requests: unknown[] = [];
	class Socket extends EventTarget {
		readyState = 1;
		constructor() {
			super();
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(data: string) {
			requests.push(JSON.parse(data));
			setImmediate(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) })));
		}
		close() {
			this.readyState = 3;
		}
	}
	vi.stubGlobal("WebSocket", Socket);
	try {
		const stream = streamSimple(
			{ ...astra, compat: { ...astra.compat, supportsWebSocket: true } },
			normalizeContext({ messages: [user] }),
			{
				apiKey: "dummy",
				transport: "websocket",
				reasoning: "persistent",
				...options,
				fetch: async (url, init) => {
					requests.push(await new Request(url, init).json());
					return completed();
				},
			},
		);
		const events = [];
		for await (const event of stream) events.push(event.type);
		return { requests, events, result: await stream.result() };
	} finally {
		vi.unstubAllGlobals();
	}
}

it("ends a WebSocket deadline expiry with an error event, never a successful stop", async () => {
	const { events, result, requests } = await socketTurn({
		type: "response.incomplete",
		response: { status: "incomplete", incomplete_details: { reason: "reasoning_deadline_exceeded" } },
	});
	expect(result.rawStopReason).toBe("incomplete.reasoning_deadline_exceeded");
	expect(result.stopReason).toBe("error");
	expect(events).toEqual(["start", "error"]);
	expect(requests).toHaveLength(1);
});

it("retries a WebSocket admission refusal at max with only one start and terminal event", async () => {
	const { events, result, requests } = await socketTurn({ type: "error", error: refusal });
	expect(events).toEqual(["start", "done"]);
	expect(requests).toMatchObject([
		{ type: "response.create", tools: [{ type: "clock" }] },
		{ reasoning: { effort: "max" } },
	]);
	expect(result.diagnostics).toMatchObject([{ type: "persistent_reasoning_fallback" }]);
});

const failed = (tokens?: number) => ({
	type: "response.failed",
	response: {
		status: "failed",
		output: [],
		error: { ...refusal, message: "Unsupported parameter: reasoning.experimental" },
		usage: tokens ? { input_tokens: tokens, output_tokens: 0, total_tokens: tokens } : null,
	},
});

it("preserves a metered failure without replaying the request on either transport", async () => {
	const ws = await socketTurn(failed(123));
	const http = fixture(sse([failed(123)]));
	const result = await http.send([user]);
	expect(ws.requests).toHaveLength(1);
	expect(http.bodies).toHaveLength(1);
	for (const message of [ws.result, result]) {
		expect(message.stopReason).toBe("error");
		expect(message.rawStopReason).toBe("failed");
		expect(message.usage.totalTokens).toBe(123);
	}
});

it("does not retry when a gateway reports usage only in token details", async () => {
	const usage = { total_tokens: 0, output_tokens_details: { reasoning_tokens: 12 } };
	const frame = failed();
	const { requests, result } = await socketTurn({ ...frame, response: { ...frame.response, usage } });
	expect(requests).toHaveLength(1);
	expect(result.usage.reasoning).toBe(12);
	expect(result.rawStopReason).toBe("failed");
});

it("does not interpret a local WebSocket callback failure as a provider refusal", async () => {
	const { result, requests } = await socketTurn(failed(), {
		onResponse: ({ status }) => {
			if (status === 101) {
				throw Object.assign(new Error("Unsupported parameter: reasoning.experimental"), { status: 400 });
			}
		},
	});
	expect(requests).toHaveLength(1);
	expect(result.stopReason).toBe("error");
});

function fixture(...responses: Response[]) {
	const bodies: { input: unknown[]; reasoning?: unknown; tools?: unknown[] }[] = [];
	const fetch: typeof globalThis.fetch = async (url, init) => {
		bodies.push(await new Request(url, init).json());
		return responses.shift() ?? completed();
	};
	const send = (messages: Message[], options: SimpleStreamOptions = {}, model: Model<"openai-responses"> = astra) =>
		streamSimple(model, normalizeContext({ messages, tools: [tool] }), {
			apiKey: "dummy",
			reasoning: "persistent",
			...options,
			fetch,
		}).result();
	return { bodies, send, fetch };
}

it.each(["streamed", "terminal-only", "partial"])("replays %s timing in order", async (mode) => {
	const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] };
	const call = { type: "function_call", id: "fc_1", call_id: "local", name: tool.name, arguments: "{}" };
	const output = [deadline, reasoning, ...timing.slice(1), call];
	const answer = {
		type: "message",
		id: "msg_1",
		role: "assistant",
		phase: "final_answer",
		status: "completed",
		content: [{ type: "output_text", text: "Done", annotations: [] }],
	};
	const streamed = output.map((item, output_index) => ({ type: "response.output_item.done", output_index, item }));
	const firstResponse = sse([
		...streamed.filter(
			({ item }) =>
				mode === "streamed" || item === call || item === reasoning || (mode === "partial" && item === clock),
		),
		{ type: "response.completed", response: { status: "completed", output } },
	]);
	const { send, bodies } = fixture(firstResponse, completed([answer]));
	const first = await send([user]);
	expect(first.stopReason).toBe("toolUse");
	expect(first.content.filter((block) => block.type === "toolCall")).toEqual([
		{ type: "toolCall", name: tool.name, id: "local|fc_1", arguments: {} },
	]);
	const history: Message[] = [
		user,
		first,
		{
			role: "toolResult",
			toolCallId: "local|fc_1",
			toolName: tool.name,
			content: [{ type: "text", text: "free" }],
			isError: false,
			timestamp: 2,
		},
	];
	const second = await send(history);
	const replay = [...output, { type: "function_call_output", call_id: "local", output: "free" }];
	expect(bodies[1]?.input.slice(1)).toEqual(replay);
	history.push(second, { ...user, timestamp: 3 });
	await send(history);
	expect(bodies[2]?.input.slice(1, -1)).toEqual([...replay, answer]);
	// Repeat the settings, not a configuration_update that would reset the deadline.
	// https://developers.openai.com/api/docs/guides/persistent-reasoning#manage-a-deadline-across-requests
	for (const request of [bodies[1], bodies[2]]) {
		expect(request).toMatchObject({
			store: false,
			include: ["reasoning.encrypted_content"],
			reasoning: { experimental: { persistent: { deadline: "24h" } } },
			tools: [{ type: "function", name: tool.name }, { type: "clock" }],
		});
		expect(request).not.toHaveProperty("reasoning.effort");
	}
	await send(history, {}, { ...astra, provider: "other" });
	expect(bodies[3]?.input).not.toContainEqual(clock);
});

it("honors switches into and out of persistent even with an earlier cached effort", async () => {
	const { send, bodies } = fixture();
	const update = (effort: string): Message => ({ role: "configurationUpdate", effort, content: [], timestamp: 1 });
	await send([update("low"), user, update("persistent"), user], { reasoning: "high" });
	expect(bodies[0]?.reasoning).toMatchObject({ experimental: { persistent: { deadline: "24h" } } });
	expect(bodies[0]?.reasoning).not.toHaveProperty("effort");
	expect(bodies[0]?.input).toMatchObject([{ role: "user" }, { role: "user" }]);
	await send([update("high"), user]);
	expect(bodies[1]?.reasoning).toMatchObject({ effort: "high" });
	expect(bodies[1]?.tools).toMatchObject([{ type: "function" }]);
});

it("honors an explicit effort mapping instead of enabling the beta", async () => {
	const { send, bodies } = fixture();
	await send([user], {}, { ...astra, thinkingLevelMap: { ...astra.thinkingLevelMap, persistent: "high" } });
	expect(bodies[0]?.reasoning).toMatchObject({ effort: "high" });
	expect(bodies[0]?.tools).toMatchObject([{ type: "function" }]);
});

// senpi#9837: changing the endpoint must not opt a gateway into the hosted clock.
const gateway = { ...astra, baseUrl: "https://api.openai.com.gateway.example/v1" };

it("sends max for a saved persistent level at a gateway, even with OpenAI catalog metadata", async () => {
	const { send, bodies } = fixture();
	await send([user], {}, gateway);
	expect(bodies).toMatchObject([{ reasoning: { effort: "max" }, tools: [{ type: "function", name: tool.name }] }]);
	expect(bodies[0]?.reasoning).not.toHaveProperty("experimental");
	expect(getSupportedThinkingLevels(gateway)).not.toContain("persistent");
});

it("uses the gateway's mapped max for a direct persistent SDK request", async () => {
	const { fetch, bodies } = fixture();
	const model = { ...gateway, thinkingLevelMap: { max: "high" } };
	await stream(model, normalizeContext({ messages: [user] }), {
		apiKey: "dummy",
		reasoningEffort: "persistent",
		fetch,
	}).result();
	expect(bodies).toMatchObject([{ reasoning: { effort: "high" } }]);
	expect(bodies[0]?.tools).toBeUndefined();
});

it("uses max instead of the cached effort when a gateway resumes a persistent selection", async () => {
	const { send, bodies } = fixture();
	const update: Message = { role: "configurationUpdate", effort: "persistent", content: [], timestamp: 1 };
	await send([{ ...update, effort: "high" }, user, update, user], { reasoning: "low" }, gateway);
	expect(bodies).toMatchObject([{ reasoning: { effort: "max" }, input: [{ role: "user" }, { role: "user" }] }]);
});

it("maps the live max update appended when a session clamps a saved persistent level", async () => {
	const { send, bodies } = fixture();
	const model = { ...gateway, thinkingLevelMap: { ...gateway.thinkingLevelMap, max: "high" } };
	const update = (effort: string): Message => ({ role: "configurationUpdate", effort, content: [], timestamp: 1 });
	await send([update("persistent"), update("max"), user], { reasoning: "low" }, model);
	expect(bodies).toMatchObject([
		{
			reasoning: { effort: "low" },
			input: [{ type: "configuration_update", reasoning: { effort: "high" } }, { role: "user" }],
			tools: [{ type: "function", name: tool.name }],
		},
	]);
});

it.each([{ ...astra.thinkingLevelMap, persistent: "persistent" }, { persistent: "persistent" }])(
	"sends the deadline and clock for an explicit gateway opt-in: %j",
	async (thinkingLevelMap) => {
		const { send, bodies } = fixture();
		const model = { ...gateway, thinkingLevelMap };
		await send([user], {}, model);
		expect(bodies).toMatchObject([
			{
				reasoning: { experimental: { persistent: { deadline: "24h" } } },
				tools: [{ type: "function", name: tool.name }, { type: "clock" }],
			},
		]);
		expect(bodies[0]?.reasoning).not.toHaveProperty("effort");
		expect(getSupportedThinkingLevels(model)).toContain("persistent");
	},
);

it("does not promote max or retry at an unsupported max when only persistent is mapped", async () => {
	const { send, bodies } = fixture(Response.json({ error: refusal }, { status: 400 }));
	const model = { ...gateway, thinkingLevelMap: { persistent: "persistent" } };
	expect((await send([user], {}, model)).stopReason).toBe("error");
	expect(bodies).toHaveLength(1);
	expect(bodies[0]?.tools).toContainEqual({ type: "clock" });
	await send([user], { reasoning: "max" }, model);
	expect(bodies[1]?.reasoning).toMatchObject({ effort: "high" });
	expect(bodies[1]?.tools).not.toContainEqual({ type: "clock" });
});

it.each([astra.thinkingLevelMap, { ...astra.thinkingLevelMap, persistent: "persistent" }])(
	"does not send the clock or a persistent effort on Sign in with ChatGPT",
	async (thinkingLevelMap) => {
		const { send, bodies } = fixture();
		await send([user], {}, { ...astra, thinkingLevelMap, compat: { ...astra.compat, siwc: true } });
		expect(bodies[0]?.reasoning).toMatchObject({ effort: "max" });
		expect(bodies[0]?.tools).not.toContainEqual({ type: "clock" });
	},
);

it.each([
	refusal,
	{ param: "tools[2].type", message: "'clock' is not supported" },
	{ param: "tool_choice.tools[1].type", message: "tool_choice.tools[1].type: unsupported value: 'clock'" },
	{ param: "tool_choice.tools[1].type", message: "Unsupported value: clock in allowed_tools" },
])("preserves active tools during and after a refusal of $param", async (error) => {
	const requests: unknown[] = [];
	const send = (reasoning: "persistent" | "max") =>
		streamSimple(
			astra,
			normalizeContext({
				messages: [user],
				tools: [tool, { ...tool, name: "inactive" }],
				activeToolNames: [tool.name],
			}),
			{
				apiKey: "dummy",
				reasoning,
				fetch: async (url, init) => {
					requests.push(await new Request(url, init).json());
					return requests.length === 1 ? Response.json({ error }, { status: 400 }) : completed();
				},
			},
		).result();
	const result = await send("persistent");
	expect(result.stopReason, result.errorMessage).toBe("stop");
	await send("max");
	const local = { type: "function", name: tool.name };
	expect(requests).toMatchObject([
		{ tool_choice: { type: "allowed_tools", tools: [local, { type: "clock" }] } },
		{ tool_choice: { type: "allowed_tools", tools: [local] }, reasoning: { effort: "max" } },
		{ tool_choice: { type: "allowed_tools", tools: [local] }, reasoning: { effort: "max" } },
	]);
});

it.each(["gpt-6.3-astra", "gpt-6.3-astra-fast"])("never promotes fixed max to persistent on %s", async (id) => {
	const { send, bodies } = fixture();
	const model = { ...astra, id, thinkingLevelMap: { high: "high", xhigh: "xhigh" } };
	expect(getSupportedThinkingLevels(model)).not.toContain("max");
	await send([user], { reasoning: "max" }, model);
	expect(bodies[0]?.reasoning).toMatchObject({ effort: "xhigh" });
	expect(bodies[0]?.tools).not.toContainEqual({ type: "clock" });
	expect(getSupportedThinkingLevels(model)).not.toContain("persistent");
});

it("resolves the fallback level through the model's max mapping", async () => {
	const { send, bodies } = fixture(Response.json({ error: refusal }, { status: 400 }));
	const model = { ...astra, thinkingLevelMap: { ...astra.thinkingLevelMap, max: "high" } };
	await send([user], {}, model);
	await send([user], { reasoning: "max" }, model);
	expect(bodies[2]?.reasoning).toMatchObject({ effort: "high" });
	expect(bodies[1]?.reasoning).toEqual(bodies[2]?.reasoning);
});

it("does not retry a local schema error whose offending value happens to be clock", async () => {
	const error = { param: "tools[0].parameters.properties.duration.type", message: "Invalid value: 'clock'" };
	const { send, bodies } = fixture(Response.json({ error }, { status: 400 }));
	expect((await send([user])).stopReason).toBe("error");
	expect(bodies).toHaveLength(1);
});

it.each([
	[
		"deadline",
		() => Response.json({ error: { message: "Unknown parameter: reasoning.experimental" } }, { status: 400 }),
	],
	["clock", () => sse([{ type: "error", code: "invalid_value", message: "Unsupported tool: clock" }])],
	["stream parameter", () => sse([{ type: "error", ...refusal }])],
	["unmetered failure", () => sse([{ type: "response.created", response: { id: "resp_1" } }, failed()])],
	[
		"zero usage",
		() =>
			sse([
				{
					type: "response.failed",
					response: {
						status: "failed",
						output: [],
						error: refusal,
						usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
					},
				},
			]),
	],
] as const)("continues at max on a %s refusal without resending timing or losing local tools", async (_, refuse) => {
	const { send, bodies } = fixture(completed(timing), refuse());
	const prior = await send([user]);
	const result = await send([user, prior, user]);
	expect(result.stopReason, result.errorMessage).toBe("stop");
	expect(bodies).toHaveLength(3);
	expect(bodies[1]?.input).toContainEqual(clock);
	expect(bodies[2]?.reasoning).toEqual({ effort: "max", summary: "auto" });
	expect(bodies[2]?.tools).toMatchObject([{ type: "function", name: tool.name }]);
	expect(bodies[2]?.input).toMatchObject([{ role: "user" }, { role: "user" }]);
	expect(result.diagnostics).toMatchObject([{ type: "persistent_reasoning_fallback" }]);
});

it.each([
	"Invalid input",
	"Persistent reasoning deadline exceeded",
	"Unsupported function: clockwork",
	"Invalid value: 'bad'. Supported values are: 'function', 'clock'.",
	"Unknown parameter: tools[0].parameters.properties.clock",
])("does not retry an unrelated 400: %s", async (message) => {
	const { send, bodies } = fixture(Response.json({ error: { message } }, { status: 400 }));
	expect((await send([user])).stopReason).toBe("error");
	expect(bodies).toHaveLength(1);
});

// https://developers.openai.com/api/docs/guides/persistent-reasoning#handle-an-expired-deadline
it("surfaces an expired deadline without starting another attempt at max", async () => {
	const { send, bodies } = fixture(
		sse([
			{
				type: "response.incomplete",
				response: { status: "incomplete", incomplete_details: { reason: "reasoning_deadline_exceeded" } },
			},
		]),
	);
	const result = await send([user]);
	expect(result.stopReason).toBe("error");
	expect(result.rawStopReason).toBe("incomplete.reasoning_deadline_exceeded");
	expect(bodies).toHaveLength(1);
});

it("does not retry a refusal after a local tool was emitted", async () => {
	const { send, bodies } = fixture(
		sse([
			{
				type: "response.output_item.done",
				output_index: 0,
				item: { type: "function_call", id: "fc_1", call_id: "local", name: tool.name, arguments: "{}" },
			},
			{ type: "error", code: "unsupported_parameter", message: "Unsupported tool: clock" },
		]),
	);
	expect((await send([user])).stopReason).toBe("error");
	expect(bodies).toHaveLength(1);
});

it("does not attempt the beta again if the fallback fails", async () => {
	const reject = () => Response.json({ error: refusal }, { status: 400 });
	const { send, bodies } = fixture(reject(), reject());
	expect((await send([user])).stopReason).toBe("error");
	expect(bodies).toHaveLength(2);
});
