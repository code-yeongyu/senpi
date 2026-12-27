import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness, type Harness } from "../harness.ts";

// A gateway that cuts Anthropic streams mid-thinking ended lanes with "Anthropic stream ended before message_stop":
// the turn kept only a thinking block. The class is transient: bounded same-model retries first, then the configured
// chain continues the turn. It is never a terminal answer while a rung remains.

const STREAM_ENDED = "Anthropic stream ended before message_stop";
const primary = "faux/faux-1";

function cutMidThinking(): AssistantMessage {
	const message = fauxAssistantMessage("", { stopReason: "error", errorMessage: STREAM_ENDED });
	return { ...message, content: [{ type: "thinking", thinking: "", thinkingSignature: "sig" }] };
}

describe("Anthropic stream ended before message_stop", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function run(responses: AssistantMessage[], chain?: readonly string[]): Promise<Harness> {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 2,
					baseDelayMs: 1,
					...(chain === undefined ? {} : { fallbackChains: { [primary]: [...chain] } }),
				},
			},
		});
		harnesses.push(harness);
		if (chain !== undefined) registerFallbackModels(harness, "other-faux", ["faux-2"]);
		harness.setResponses(responses);
		await harness.session.prompt("hello");
		await harness.session.waitForIdle();
		return harness;
	}

	it("retries the same model with backoff and completes when the stream recovers", async () => {
		const harness = await run([cutMidThinking(), fauxAssistantMessage("recovered")], ["other-faux/faux-2"]);

		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-1"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toEqual([]);
		expect(harness.session.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("falls back along the configured chain once the same-model budget is spent", async () => {
		const harness = await run(
			[cutMidThinking(), cutMidThinking(), cutMidThinking(), fauxAssistantMessage("rung answer")],
			["other-faux/faux-2"],
		);

		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-1", "faux-1", "faux-2"]);
		expect(harness.eventsOfType("retry_fallback_applied").map((event) => event.to)).toEqual(["other-faux/faux-2"]);
		expect(harness.session.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
});
