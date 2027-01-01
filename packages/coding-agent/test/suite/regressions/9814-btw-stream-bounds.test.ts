import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import btwExtension from "../../../src/core/extensions/builtin/btw/index.ts";
import type { Settings } from "../../../src/core/settings-manager.ts";
import { createHarness, createTestUiContext, type Harness } from "../harness.ts";

const PROVIDER_ID = "local-openai";

function sendAnswer(response: ServerResponse, text: string): void {
	const chunk = (delta: object, finishReason: string | null) =>
		`data: ${JSON.stringify({
			id: "chatcmpl-9814",
			object: "chat.completion.chunk",
			created: 1,
			model: "local-model",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})}\n\n`;
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(`${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
}

describe("issue #9814: /btw waits as long as a normal turn", () => {
	let harness: Harness | undefined;
	let server: Server | undefined;

	afterEach(async () => {
		vi.useRealTimers();
		harness?.cleanup();
		harness = undefined;
		server?.closeAllConnections();
		if (server) await new Promise((resolve) => server?.close(resolve));
		server = undefined;
	});

	/** Asks `/btw` over HTTP and returns once the model server holds the unanswered request. */
	async function askSilentServer(settings: Partial<Settings> = {}) {
		server = createServer();
		const requested = once(server, "request") as Promise<[unknown, ServerResponse]>;
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const { port } = server.address() as AddressInfo;

		harness = await createHarness({ extensionFactories: [btwExtension], settings });
		const { agent, settingsManager, session } = harness;
		// The harness builds its own Agent; give it the bounds createAgentSession gives a real one.
		Object.assign(agent, settingsManager.getAgentStreamBounds());

		const baseUrl = `http://127.0.0.1:${port}/v1`;
		const runtime = harness.modelRegistry.modelRuntime;
		await runtime.registerProvider(PROVIDER_ID, {
			api: "openai-completions",
			apiKey: "local-key",
			baseUrl,
			models: [{ ...harness.getModel(), api: "openai-completions", id: "local-model", baseUrl }],
		});
		const model = runtime.getModel(PROVIDER_ID, "local-model");
		if (!model) throw new Error("local model was not registered");
		await session.setModel(model);

		const notices: string[] = [];
		session.extensionRunner.setUIContext(
			createTestUiContext({ notify: (message) => void notices.push(message) }),
			"rpc",
		);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		const settled = session.prompt("/btw still there?");
		const [, response] = await requested;
		return { notices, response, settled };
	}

	it("delivers an answer that starts after 45 silent seconds", async () => {
		const { notices, response, settled } = await askSilentServer();

		await vi.advanceTimersByTimeAsync(45_000);
		sendAnswer(response, "late but complete");
		await settled;

		expect(notices).toEqual(["late but complete"]);
	});

	it("ends a dead request at the configured start bound and names the setting", async () => {
		const { notices, settled } = await askSilentServer({
			retry: { provider: { streamStartTimeoutMs: 5_000 } },
		});

		await vi.advanceTimersByTimeAsync(4_999);
		expect(notices).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await settled;

		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("retry.provider.streamStartTimeoutMs");
	});
});
