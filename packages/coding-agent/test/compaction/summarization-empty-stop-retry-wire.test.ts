import { createServer, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

// Exercise the real adapter. Options alone cannot prove what a relay sees
// after the adapter has applied its history and thinking defaults.
type CapturedRequest = { body: Record<string, unknown> };
type Scenario = "empty stop" | "toolUse" | "length";
type RelayPhase = "agent-turns" | "summarization";

const WIRE_SUMMARY = "wire summary: parser refactored, tests green";

function writeChunk(response: ServerResponse, delta: Record<string, unknown>, finishReason: string | null): void {
	const payload = {
		id: "chatcmpl-empty-stop",
		object: "chat.completion.chunk",
		created: 0,
		model: "summarizer-wire",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
	};
	response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function finishStream(response: ServerResponse, text: string | undefined, reason = "stop"): void {
	writeChunk(response, { role: "assistant" }, null);
	if (text !== undefined) writeChunk(response, { content: text }, null);
	if (reason === "tool_calls") {
		writeChunk(
			response,
			{
				tool_calls: [
					{
						index: 0,
						id: "call_read",
						type: "function",
						function: { name: "read", arguments: JSON.stringify({ path: "package.json", limit: 1 }) },
					},
				],
			},
			null,
		);
	}
	if (reason === "length") writeChunk(response, { reasoning_content: "Still thinking..." }, null);
	writeChunk(response, {}, reason);
	response.write("data: [DONE]\n\n");
	response.end();
}

async function readJsonBody(request: AsyncIterable<Uint8Array>): Promise<Record<string, unknown>> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of request) chunks.push(chunk);
	return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

async function startRelayStub(scenario: Scenario) {
	const requests: CapturedRequest[] = [];
	const state: { phase: RelayPhase } = { phase: "agent-turns" };
	const server = createServer(async (request, response) => {
		if (request.method !== "POST" || request.url !== "/chat/completions") {
			response.writeHead(404).end();
			return;
		}
		const body = await readJsonBody(request);
		requests.push({ body });
		response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		response.flushHeaders();
		if (state.phase === "agent-turns") {
			if (scenario === "toolUse" && requests.length === 1) finishStream(response, undefined, "tool_calls");
			else finishStream(response, "done");
			return;
		}
		// #8583: this relay ignores tool_choice whenever schemas are offered.
		if (scenario === "toolUse" && Array.isArray(body.tools) && body.tools.length > 0) {
			finishStream(response, undefined, "tool_calls");
			return;
		}
		// #8585: thinking consumes the entire shared output allowance before any text.
		const thinking = body.thinking;
		if (
			scenario === "length" &&
			!(thinking && typeof thinking === "object" && "type" in thinking && thinking.type === "disabled")
		) {
			finishStream(response, undefined, "length");
			return;
		}
		finishStream(
			response,
			scenario === "empty stop" && body.reasoning_effort !== undefined ? undefined : WIRE_SUMMARY,
		);
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP server address");
	return { baseUrl: `http://127.0.0.1:${address.port}`, requests, state, server };
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

const servers: Server[] = [];
afterEach(async () => {
	await Promise.all(servers.splice(0).map(closeServer));
});

describe("summarization on the openai-completions wire", () => {
	it.each<Scenario>(["empty stop", "toolUse", "length"])("recovers a summary from %s", async (scenario) => {
		const relay = await startRelayStub(scenario);
		const id = scenario === "length" ? "glm-5.3-flash" : "summarizer-wire";
		servers.push(relay.server);
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		await runtime.registerProvider("summary-relay", {
			name: "Summary relay",
			api: "openai-completions",
			apiKey: "mock-relay-key",
			baseUrl: relay.baseUrl,
			models: [
				{
					id,
					name: "Summarizer wire",
					reasoning: true,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 32_768,
					...(scenario === "length"
						? { compat: { thinkingFormat: "zai" as const, maxTokensField: "max_tokens" as const } }
						: { compat: { supportsThinkingTokenBudget: true } }),
				},
			],
		});
		const model = runtime.getModel("summary-relay", id);
		if (!model) throw new Error("Expected registered relay model");
		const sessionManager = SessionManager.inMemory();
		const { session } = await createAgentSession({
			modelRuntime: runtime,
			model,
			cwd: process.cwd(),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 1 } }),
			sessionManager,
			tools: ["read"],
		});
		try {
			await session.prompt("please refactor the parser");
			await session.prompt("now add tests");
			const turns = relay.requests.length;
			expect(turns).toBe(scenario === "toolUse" ? 3 : 2);
			relay.state.phase = "summarization";

			const result = await session.compact();

			const summarization = relay.requests.slice(turns);
			expect(result.summary).toBe(WIRE_SUMMARY);
			for (const { body } of summarization) {
				expect(body).not.toHaveProperty("tools");
				expect(body).not.toHaveProperty("tool_choice");
			}
			if (scenario === "length") {
				expect(relay.requests[0]?.body.thinking).toMatchObject({ type: "enabled" });
				expect(summarization).toHaveLength(1);
				expect(summarization[0]?.body).toMatchObject({ max_tokens: 32_768, thinking: { type: "disabled" } });
				expect(summarization[0]?.body).not.toHaveProperty("reasoning_effort");
			} else if (scenario === "toolUse") {
				expect(summarization).toHaveLength(1);
				expect(summarization[0]?.body.messages).toContainEqual(
					expect.objectContaining({ role: "tool", tool_call_id: "call_read" }),
				);
			} else {
				expect(summarization).toHaveLength(2);
				expect(summarization[0]?.body.reasoning_effort).toBe("low");
				expect(summarization[1]?.body).not.toHaveProperty("reasoning_effort");
				expect(summarization.map(({ body }) => body.thinking_token_budget)).toEqual([2048, 2048]);
			}
			const compactionEntry = (await sessionManager.getBranch()).find((entry) => entry.type === "compaction");
			expect(compactionEntry && "summary" in compactionEntry ? compactionEntry.summary : undefined).toBe(
				WIRE_SUMMARY,
			);
		} finally {
			session.dispose();
		}
	});
});
