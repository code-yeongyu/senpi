import { beforeEach, describe, expect, it, vi } from "vitest";
import { stream } from "../src/compat.ts";
import type { Message, Model } from "../src/types.ts";
import { getOpenAICompletionsCompat } from "../src/utils/prompt-cache-ttl.ts";
import { catalogModel } from "./catalog-model.ts";

// senpi#2928: Claude models that reject sampling parameters must not receive them through an OpenAI-compatible
// gateway either, whether they come as the named field or through samplingParams.

const mockState = vi.hoisted(() => ({ lastParams: undefined as unknown }));

vi.mock("openai", () => {
	class FakeOpenAI {
		chat = {
			completions: {
				create: (params: unknown) => {
					mockState.lastParams = params;
					const chunks = {
						async *[Symbol.asyncIterator]() {
							yield {
								choices: [{ delta: {}, finish_reason: "stop" }],
								usage: {
									prompt_tokens: 1,
									completion_tokens: 1,
									prompt_tokens_details: { cached_tokens: 0 },
									completion_tokens_details: { reasoning_tokens: 0 },
								},
							};
						},
					};
					const promise = Promise.resolve(chunks) as Promise<typeof chunks> & {
						withResponse: () => Promise<{ data: typeof chunks; response: { status: number; headers: Headers } }>;
					};
					promise.withResponse = async () => ({ data: chunks, response: { status: 200, headers: new Headers() } });
					return promise;
				},
			},
		};
	}
	return { default: FakeOpenAI };
});

const messages: Message[] = [{ role: "user", content: "hi", timestamp: 1 }];

function gatewayModel(provider: string, id: string, baseUrl: string): Model<"openai-completions"> {
	const { compat: _compat, ...base } = catalogModel("openrouter", "openai-completions");
	return {
		...base,
		id,
		provider,
		baseUrl,
		api: "openai-completions",
		samplingParams: { top_p: 0.9, top_k: 40, seed: 7 },
	};
}

const rejecting = [
	gatewayModel("venice", "claude-opus-4-7", "https://api.venice.ai/api/v1"),
	gatewayModel("openrouter", "anthropic/claude-haiku-5.5:batch", "https://openrouter.ai/api/v1"),
];

describe("openai-completions sampling parameters for Claude models that reject them (#2928)", () => {
	beforeEach(() => {
		mockState.lastParams = undefined;
	});

	it.each(rejecting.map((model) => [model.provider, model] as const))(
		"drops temperature, top_p and top_k on %s and keeps other passthrough keys",
		async (_provider, model) => {
			expect(getOpenAICompletionsCompat(model).supportsSamplingParams).toBe(false);

			await stream(model, { messages }, { apiKey: "test", temperature: 0.4, samplingParams: { top_p: 0.5 } }).result();

			expect(mockState.lastParams).not.toHaveProperty("temperature");
			expect(mockState.lastParams).not.toHaveProperty("top_p");
			expect(mockState.lastParams).not.toHaveProperty("top_k");
			expect(mockState.lastParams).toHaveProperty("seed", 7);
		},
	);

	it("keeps sampling parameters for a model that accepts them, and honors an explicit override", async () => {
		const accepting = gatewayModel("openrouter", "anthropic/claude-sonnet-4.6", "https://openrouter.ai/api/v1");
		expect(getOpenAICompletionsCompat(accepting).supportsSamplingParams).toBe(true);
		await stream(accepting, { messages }, { apiKey: "test", temperature: 0.4 }).result();
		expect(mockState.lastParams).toMatchObject({ temperature: 0.4, top_p: 0.9, top_k: 40 });

		const overridden = { ...rejecting[0], compat: { supportsSamplingParams: true } };
		expect(getOpenAICompletionsCompat(overridden).supportsSamplingParams).toBe(true);
	});
});
