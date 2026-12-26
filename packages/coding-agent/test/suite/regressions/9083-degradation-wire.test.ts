import { createServer } from "node:http";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import compaction from "../../../src/core/extensions/builtin/compaction/index.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createTestUiContext } from "../harness.ts";

// #9083: replay HTTP only. The native adapter, tool execution, session boundaries
// and blocking recovery all run through the production path.
async function run(mode: "unavailable" | "applied" | "error" | "ordinary" | "tool") {
	const sendAt = mode === "tool" ? 3 : 1;
	const requests: string[] = [];
	const notices: string[] = [];
	const delivered: string[] = [];
	const ends: string[] = [];
	const stops: string[] = [];
	const server = createServer(async (request, response) => {
		let body = "";
		for await (const chunk of request) body += chunk;
		requests.push(body);
		const n = requests.length;
		if (mode === "error" && n === 4) {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "Invalid request field", type: "invalid_request_error" } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		function frame(delta: object, finish_reason: string | null) {
			const choices = [{ index: 0, delta, finish_reason }];
			response.write(`data: ${JSON.stringify({ id: `chatcmpl-${n}`, model: "wire", choices })}\n\n`);
		}
		frame({ role: "assistant" }, null);
		if (n === sendAt) {
			const call = { name: "send_message", arguments: '{"text":"PONG"}' };
			frame({ tool_calls: [{ index: 0, id: "call_send", type: "function", function: call }] }, null);
		} else if (n > 4) {
			frame({ content: "Summary of the earlier work." }, null);
		}
		frame({}, n === sendAt ? "tool_calls" : "stop");
		response.end("data: [DONE]\n\n");
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing server address");
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		await runtime.registerProvider("wire", {
			api: "openai-completions",
			apiKey: "test-key",
			baseUrl: `http://127.0.0.1:${address.port}`,
			models: [
				{
					id: "wire",
					name: "Wire",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 200_000,
					maxTokens: 4096,
				},
			],
		});
		const model = runtime.getModel("wire", "wire");
		if (!model) throw new Error("Missing wire model");
		const extensionsResult = await createTestExtensionsResult([
			compaction,
			(pi) => {
				pi.registerTool({
					name: "send_message",
					label: "Send",
					description: "Deliver a reply",
					parameters: Type.Object({ text: Type.String() }),
					async execute(_id, { text }) {
						delivered.push(text);
						return {
							content: [{ type: "text", text: "Sent." }],
							details: { kind: "send_result", status: "done" },
						};
					},
				});
				// A host may ask for additional turns without inserting another user message.
				pi.on("turn_end", (event) => {
					if (event.toolResults.length || event.turnIndex >= 3) return;
					return {
						continue: true,
						entries: [{ type: "custom_message", customType: "follow-up", content: "Continue.", display: false }],
					};
				});
			},
		]);
		const sessionManager = SessionManager.inMemory();
		const first = sessionManager.appendMessage({ role: "user", content: "Earlier work", timestamp: 1 });
		const { session } = await createAgentSession({
			modelRuntime: runtime,
			model,
			sessionManager,
			tools: ["send_message"],
			resourceLoader: createTestResourceLoader({ extensionsResult, systemPrompt: "Use tools." }),
			settingsManager: SettingsManager.inMemory({
				compaction: {
					enabled: true,
					keepRecentTokens: mode === "applied" ? 1 : 12000,
					idleCompactionEnabled: false,
				},
				retry: { enabled: false },
			}),
		});
		try {
			await session.bindExtensions({ uiContext: createTestUiContext({ notify: (text) => notices.push(text) }) });
			if (mode !== "ordinary") {
				expect(
					await session.applyCompaction(
						{ summary: "Prior work", firstKeptEntryId: first, tokensBefore: 100 },
						{ reason: "extension", expectedRevision: session.getMessageRevision() },
					),
				).toMatchObject({ applied: true });
			}
			session.subscribe((event) => {
				if (event.type === "compaction_end") ends.push(event.result?.summary ?? event.errorMessage ?? "aborted");
				if (event.type === "turn_end" && event.message.role === "assistant") stops.push(event.message.stopReason);
			});
			await session.prompt("Send PONG.");
			const messages = (await sessionManager.getBranch()).flatMap((entry) =>
				entry.type === "message" ? [entry.message] : [],
			);
			expect(delivered).toEqual(["PONG"]);
			expect(requests[sendAt]).toContain("call_send");
			expect(messages.filter((message) => message.role === "toolResult")).toMatchObject([
				{ toolName: "send_message", isError: false, details: { status: "done" } },
			]);
			return { ends, notices, stops, count: requests.length, last: messages.at(-1) };
		} finally {
			session.dispose();
		}
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
}

it("gives a next step without claiming recovery or replaying the send when compaction is unavailable", async () => {
	const result = await run("unavailable");
	expect(result.stops).toEqual(["toolUse", "stop", "stop", "stop"]);
	expect(result.count).toBe(4);
	expect(result.ends).toEqual(["Compaction did not apply: unavailable"]);
	expect(result.notices).toEqual([expect.stringMatching(/unavailable.*\/compact/i)]);
});

it("reports applied recovery only after a summary is committed", async () => {
	const result = await run("applied");
	expect(result.ends).toEqual(["Summary of the earlier work."]);
	expect(result.notices).toEqual([expect.stringContaining("retried compaction recovery")]);
});

it("counts native tool work as progress after two empty stops", async () => {
	const result = await run("tool");
	expect(result.stops).toEqual(["stop", "stop", "toolUse", "stop"]);
	expect(result.ends).toEqual([]);
	expect(result.notices).toEqual([]);
});

it.each(["ordinary", "error"] as const)("keeps %s terminal behavior without recovery", async (mode) => {
	const result = await run(mode);
	expect(result.last).toMatchObject(
		mode === "error"
			? { stopReason: "error", errorMessage: expect.stringContaining("Invalid request field") }
			: { stopReason: "stop", content: [] },
	);
	expect(result.ends).toEqual([]);
	expect(result.notices).toEqual([]);
	expect(result.count).toBe(4);
});
