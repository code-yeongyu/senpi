import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
	clearForcedToolChoiceRefusals,
	hasRefusedForcedToolChoice,
} from "@earendil-works/pi-ai/utils/tool-choice-fallback";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import todotoolsExtension from "../../../src/core/extensions/builtin/todotools/index.ts";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

interface RecordedRequest {
	readonly model: string;
	readonly toolChoice: unknown;
}

type GatewayScript = (request: RecordedRequest, index: number, response: ServerResponse) => void;

const UPSTREAM_ERROR_EVENT = JSON.stringify({
	error: {
		message: "The provider failed to complete the request.",
		type: "server_error",
		param: null,
		code: "upstream_server_error",
	},
});

function writeSse(response: ServerResponse, payloads: readonly string[]): void {
	response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const payload of payloads) {
		response.write(`data: ${payload}\n\n`);
	}
	response.end();
}

function textChunk(text: string, finishReason: string | null = null): string {
	return JSON.stringify({
		id: "chatcmpl-9386",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finishReason }],
	});
}

function toolCallChunk(name: string, args: string): string {
	return JSON.stringify({
		id: "chatcmpl-9386-tool",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: args } }] },
				finish_reason: null,
			},
		],
	});
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

async function startGateway(script: GatewayScript): Promise<{
	readonly baseUrl: string;
	readonly requests: RecordedRequest[];
	readonly close: () => Promise<void>;
}> {
	const requests: RecordedRequest[] = [];
	const server: Server = createServer((req, res) => {
		void readJsonBody(req).then((body) => {
			const record: RecordedRequest = {
				model: typeof body.model === "string" ? body.model : "",
				toolChoice: body.tool_choice,
			};
			const index = requests.length;
			requests.push(record);
			script(record, index, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
	};
}

const PRIMARY_ID = "antigravity-acp/gemini-helium";
const SECONDARY_ID = "fallback/claude-backup";
const PROVIDER = "opencodex";
const FORCED_TODO = { type: "function", function: { name: "todo" } };

function primaryTarget(baseUrl: string) {
	return { api: "openai-completions" as const, provider: PROVIDER, baseUrl, id: PRIMARY_ID };
}

function gatewayModel(id: string, name: string, baseUrl: string) {
	return {
		id,
		name,
		api: "openai-completions" as const,
		reasoning: false,
		input: ["text"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		baseUrl,
	};
}

async function createGatewaySession(
	harnesses: Harness[],
	baseUrl: string,
	options: {
		readonly withFallback: boolean;
		readonly firstTurnPlan?: "force" | "remind" | "off";
	},
): Promise<Harness> {
	const harness = await createHarness({
		extensionFactories: [todotoolsExtension],
		fileSettings: true,
		settings: {
			todo: { firstTurnPlan: options.firstTurnPlan ?? "force" },
			retry: {
				enabled: true,
				maxRetries: 2,
				baseDelayMs: 1,
				...(options.withFallback
					? { fallbackChains: { [`${PROVIDER}/${PRIMARY_ID}`]: [`${PROVIDER}/${SECONDARY_ID}`] } }
					: {}),
			},
		},
	});
	harnesses.push(harness);
	harness.getExtensionRunner().setUIContext(undefined, "rpc");
	harness.modelRegistry.registerProvider(PROVIDER, {
		baseUrl,
		apiKey: "test-gateway-key",
		api: "openai-completions",
		models: [gatewayModel(PRIMARY_ID, "Gemini Helium", baseUrl), gatewayModel(SECONDARY_ID, "Backup Model", baseUrl)],
	});
	const primaryModel = harness.modelRegistry.find(PROVIDER, PRIMARY_ID);
	if (!primaryModel) throw new Error("Primary gateway model not found");
	await harness.session.setModel(primaryModel);
	return harness;
}

// senpi#9386
describe("first-turn forced todo stream error recovery (senpi#9386)", () => {
	const harnesses: Harness[] = [];
	const closers: Array<() => Promise<void>> = [];

	beforeEach(() => {
		clearForcedToolChoiceRefusals();
	});

	afterEach(async () => {
		clearForcedToolChoiceRefusals();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (closers.length > 0) await closers.pop()?.();
	});

	it("retries once on the same model without forced tool_choice instead of falling back, and remembers the model for later sessions", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.model === PRIMARY_ID && req.toolChoice !== undefined) {
				writeSse(res, [textChunk("Code review catches bugs early."), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk(`answered by ${req.model}`), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const first = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await first.session.prompt("Write two short sentences about code review.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
		]);
		expect(first.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(getAssistantTexts(first)).toEqual([`answered by ${PRIMARY_ID}`]);
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(true);

		const second = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await second.session.prompt("Write two short sentences about testing.");

		expect(gateway.requests).toHaveLength(3);
		expect(gateway.requests[2]).toEqual({ model: PRIMARY_ID, toolChoice: undefined });
		expect(getAssistantTexts(second)).toEqual([`answered by ${PRIMARY_ID}`]);
	});

	it("recovers on the same model even when no fallback chain is configured", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.toolChoice !== undefined) {
				writeSse(res, [textChunk("Partial answer."), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk("Clean unforced answer."), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: false });
		await harness.session.prompt("Summarize the change.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
		]);
		expect(getAssistantTexts(harness)).toEqual(["Clean unforced answer."]);
	});

	it("does not remember the model or loop when the unforced retry also fails", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.model === PRIMARY_ID) {
				writeSse(res, [textChunk("Broken attempt."), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk("fallback recovered"), textChunk("", "stop"), "[DONE]"]);
		});
		closers.push(gateway.close);

		const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: true });
		await harness.session.prompt("Summarize the change.");

		expect(gateway.requests).toEqual([
			{ model: PRIMARY_ID, toolChoice: FORCED_TODO },
			{ model: PRIMARY_ID, toolChoice: undefined },
			{ model: SECONDARY_ID, toolChoice: undefined },
		]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(false);
	});

	it("does not treat an unforced stream error or a post-tool-call error as a forced tool_choice refusal", async () => {
		const gateway = await startGateway((req, _index, res) => {
			if (req.toolChoice !== undefined) {
				writeSse(res, [toolCallChunk("todo", '{"op":"view"}'), UPSTREAM_ERROR_EVENT]);
				return;
			}
			writeSse(res, [textChunk("Unforced text."), UPSTREAM_ERROR_EVENT]);
		});
		closers.push(gateway.close);

		const unforced = await createGatewaySession(harnesses, gateway.baseUrl, {
			withFallback: false,
			firstTurnPlan: "off",
		});
		await unforced.session.prompt("Summarize the change.");
		expect(gateway.requests).toEqual([{ model: PRIMARY_ID, toolChoice: undefined }]);

		const withToolCall = await createGatewaySession(harnesses, gateway.baseUrl, {
			withFallback: false,
			firstTurnPlan: "force",
		});
		await withToolCall.session.prompt("Summarize the change.");
		expect(gateway.requests).toHaveLength(2);
		expect(gateway.requests[1]).toEqual({ model: PRIMARY_ID, toolChoice: FORCED_TODO });
		expect(hasRefusedForcedToolChoice(primaryTarget(gateway.baseUrl))).toBe(false);
	});
});
