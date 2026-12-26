import { describe, expect, it } from "vitest";
import { type BedrockOptions, stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { getModel, normalizeContext } from "../src/compat.ts";
import type { AssistantMessage, Context, Model } from "../src/types.ts";
import { hasBedrockCredentials } from "./bedrock-utils.ts";
import { catalogModel } from "./catalog-model.ts";

interface BedrockThinkingPayload {
	messages?: Array<{ role?: string; content?: Array<Record<string, unknown>> }>;
	additionalModelRequestFields?: {
		thinking?: { type: string; budget_tokens?: number; display?: string };
		output_config?: { effort?: string };
		anthropic_beta?: string[];
	};
}

async function capturePayloadWithoutReasoning(
	model: Model<"bedrock-converse-stream">,
	context: Context,
): Promise<BedrockThinkingPayload> {
	let capturedPayload: BedrockThinkingPayload | undefined;
	const s = streamBedrock(model, normalizeContext(context), {
		signal: AbortSignal.abort(),
		onPayload: (payload) => {
			capturedPayload = payload as BedrockThinkingPayload;
			return payload;
		},
	});

	for await (const event of s) {
		if (event.type === "error") break;
	}

	if (!capturedPayload) {
		throw new Error("Expected Bedrock payload to be captured before request abort");
	}

	return capturedPayload;
}

function makeContext(): Context {
	return {
		messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
	};
}

async function capturePayload(
	model: Model<"bedrock-converse-stream">,
	options?: BedrockOptions,
): Promise<BedrockThinkingPayload> {
	let capturedPayload: BedrockThinkingPayload | undefined;
	const s = streamBedrock(model, normalizeContext(makeContext()), {
		...options,
		reasoning: options?.reasoning ?? "high",
		signal: AbortSignal.abort(),
		onPayload: (payload) => {
			capturedPayload = payload as BedrockThinkingPayload;
			return payload;
		},
	});

	for await (const event of s) {
		if (event.type === "error") {
			break;
		}
	}

	if (!capturedPayload) {
		throw new Error("Expected Bedrock payload to be captured before request abort");
	}

	return capturedPayload;
}

describe("Bedrock thinking payload", () => {
	it("uses adaptive thinking for Claude Opus 4.8 when reasoning is enabled", async () => {
		const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "global.anthropic.claude-opus-4-8-v1",
			name: "Claude Opus 4.8 (Global)",
		};

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	it("maps xhigh reasoning to effort=xhigh for Claude Opus 4.8", async () => {
		const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "global.anthropic.claude-opus-4-8-v1",
			name: "Claude Opus 4.8 (Global)",
		};

		const payload = await capturePayload(model, { reasoning: "xhigh" });

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	it("uses adaptive thinking for Claude Fable 5 when reasoning is enabled", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-fable-5");

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	it("uses adaptive thinking for Claude Sonnet 5 when reasoning is enabled", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-sonnet-5");

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	it("uses adaptive thinking for Claude Opus 5 when reasoning is enabled", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-opus-5");

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	it("maps xhigh reasoning to effort=xhigh for Claude Opus 5", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-opus-5");

		const payload = await capturePayload(model, { reasoning: "xhigh" });

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	it("maps xhigh reasoning to effort=xhigh for Claude Fable 5", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-fable-5");

		const payload = await capturePayload(model, { reasoning: "xhigh" });

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
	});

	it("omits display for GovCloud model ids on non-adaptive Claude thinking", async () => {
		const baseModel = getModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "us-gov.anthropic.claude-sonnet-4-5-20250929-v1:0",
			name: "Claude Sonnet 4.5 (GovCloud)",
		};

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "enabled", budget_tokens: 16384 });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toEqual(["interleaved-thinking-2025-05-14"]);
	});

	it("omits display for GovCloud regions on adaptive Claude thinking", async () => {
		const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "global.anthropic.claude-opus-4-8-v1",
			name: "Claude Opus 4.8 (Global)",
		};

		const payload = await capturePayload(model, { region: "us-gov-west-1" });

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" });
		expect(payload.additionalModelRequestFields?.anthropic_beta).toBeUndefined();
	});

	const opus = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
	const profile = {
		...opus,
		id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile",
		name: "prod_claude_sonnet_4_5",
	};
	const nova = catalogModel("amazon-bedrock", "bedrock-converse-stream", (m) => m.id.startsWith("amazon.nova-pro"));
	const withReasoning = [{ text: "prior Bedrock reasoning" }, { text: "previous answer" }];
	it.each([
		{ model: opus, expected: [{ text: "previous answer" }] },
		{ model: profile, expected: [{ text: "previous answer" }] },
		{ model: { ...profile, name: "ClaudeSonnet45" }, expected: [{ text: "previous answer" }] },
		{ model: { ...profile, name: "Anthropic Claude (Sonnet 4.5)" }, expected: [{ text: "previous answer" }] },
		{ model: { ...profile, name: "Claude: Sonnet 4.5" }, expected: [{ text: "previous answer" }] },
		{ model: { ...profile, name: "Claude v4.5 Sonnet" }, expected: [{ text: "previous answer" }] },
		{ model: { ...profile, name: "prod_claude_v4_5_sonnet" }, expected: [{ text: "previous answer" }] },
		{
			model: { ...opus, id: "us.anthropic.claude-3-5-sonnet-20241022-v2:0", name: "production" },
			expected: [{ text: "previous answer" }],
		},
		{ model: { ...profile, upstreamModelId: nova.id }, expected: withReasoning },
		{ model: { ...nova, id: profile.id }, expected: withReasoning },
		{ model: { ...nova, id: profile.id, name: "production" }, expected: withReasoning },
		{ model: { ...nova, id: profile.id, name: "Nova Pro (Claude Code compatible)" }, expected: withReasoning },
		{ model: { ...nova, id: profile.id, name: "NotClaudeSonnet" }, expected: withReasoning },
	])("replays history with thinking off for $model.name ($model.id, $model.upstreamModelId)", async ({ model, expected }) => {
		const previousAssistant: AssistantMessage = {
			role: "assistant",
			api: "bedrock-converse-stream",
			provider: "amazon-bedrock",
			model: opus.id,
			content: [
				{
					type: "thinking",
					thinking: "prior Bedrock reasoning",
					thinkingSignature: "opaque-signature",
				},
				{ type: "text", text: "previous answer" },
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const payload = await capturePayloadWithoutReasoning(model, {
			messages: [
				{ role: "user", content: "first turn", timestamp: Date.now() },
				previousAssistant,
				{ role: "user", content: "follow-up", timestamp: Date.now() },
			],
		});

		const assistantMessage = payload.messages?.find((message) => message.role === "assistant");
		expect(JSON.stringify(assistantMessage?.content)).not.toContain("reasoningContent");
		expect(assistantMessage?.content).toEqual(expected);
	});
});

describe.skipIf(!hasBedrockCredentials())("Bedrock Claude max tokens E2E", () => {
	it("uses the model maxTokens cap instead of Bedrock's 4096-token default for adaptive Claude models", {
		retry: 2,
		timeout: 180000,
	}, async () => {
		const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-sonnet-4-6");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			maxTokens: 6000,
		};

		const response = await streamBedrock(
			model,
			normalizeContext({
				systemPrompt: "You are a deterministic text generator. Follow the requested output format exactly.",
				messages: [
					{
						role: "user",
						content:
							"Output exactly 5200 repetitions of the token alpha, separated by single spaces. Do not number them. Do not use markdown. Do not add any other text.",
						timestamp: Date.now(),
					},
				],
			}),
			{ reasoning: "low" },
		).result();

		expect(response.stopReason, response.errorMessage).not.toBe("error");
		expect(response.usage.output).toBeGreaterThan(4096);
	});
});

describe("Application inference profile support", () => {
	it("uses adaptive thinking when model.name contains the model name but ARN does not", async () => {
		const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile",
			name: "Claude Opus 4.6",
		};

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "high" });
	});

	it("injects cache points when model.name identifies a supported Claude model", async () => {
		const baseModel = getModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile",
			name: "Claude Sonnet 4.6",
		};

		let capturedPayload: any;
		const s = streamBedrock(
			model,
			normalizeContext({
				systemPrompt: "You are helpful.",
				messages: [{ role: "user", content: "Hello", timestamp: Date.now() }],
			}),
			{
				signal: AbortSignal.abort(),
				onPayload: (payload) => {
					capturedPayload = payload;
					return payload;
				},
			},
		);

		for await (const event of s) {
			if (event.type === "error") break;
		}

		// System prompt should have a cache point
		expect(capturedPayload.system).toHaveLength(2);
		expect(capturedPayload.system[1]).toHaveProperty("cachePoint");

		// Last user message should have a cache point
		const lastMsg = capturedPayload.messages[capturedPayload.messages.length - 1];
		const lastContent = lastMsg.content[lastMsg.content.length - 1];
		expect(lastContent).toHaveProperty("cachePoint");
	});

	it("falls back to fixed-budget thinking for non-adaptive Claude via model.name", async () => {
		const baseModel = getModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
		const model: Model<"bedrock-converse-stream"> = {
			...baseModel,
			id: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/my-profile",
			name: "Claude Sonnet 4.5",
		};

		const payload = await capturePayload(model);

		expect(payload.additionalModelRequestFields?.thinking).toMatchObject({
			type: "enabled",
			budget_tokens: expect.any(Number),
		});
		expect(payload.additionalModelRequestFields?.anthropic_beta).toEqual(["interleaved-thinking-2025-05-14"]);
	});
});

describe("Bedrock adaptive thinking-off parity", () => {
	function maplessSonnet46(): Model<"bedrock-converse-stream"> {
		const base = getModel("amazon-bedrock", "anthropic.claude-sonnet-4-6") as Model<"bedrock-converse-stream">;
		const { thinkingLevelMap: _thinkingLevelMap, ...rest } = base;
		return rest as Model<"bedrock-converse-stream">;
	}

	it("disables thinking explicitly for an adaptive Claude family when reasoning is off", async () => {
		const model = getModel("amazon-bedrock", "anthropic.claude-opus-4-8") as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(model, makeContext());

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "disabled" });
		expect(payload.additionalModelRequestFields?.output_config).toBeUndefined();
	});

	it("pins effort low for a Claude family that rejects disabled thinking when reasoning is off", async () => {
		const model = getModel("amazon-bedrock", "anthropic.claude-fable-5") as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(model, makeContext());

		expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "low" });
	});

	it("pins effort low for Bedrock Claude Opus 5.5 when reasoning is off", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-opus-5-5") as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(model, makeContext());

		expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "low" });
	});

	it("still sends no thinking config for a budget-based Claude when reasoning is off", async () => {
		const model = getModel(
			"amazon-bedrock",
			"anthropic.claude-sonnet-4-5-20250929-v1:0",
		) as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(model, makeContext());

		expect(payload.additionalModelRequestFields).toBeUndefined();
	});

	it("maps max to max for a map-less adaptive Sonnet 4.6", async () => {
		const payload = await capturePayload(maplessSonnet46(), { reasoning: "max" });

		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "max" });
	});

	it("maps xhigh down to max for a map-less adaptive Sonnet 4.6", async () => {
		const payload = await capturePayload(maplessSonnet46(), { reasoning: "xhigh" });

		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "max" });
	});
});

describe("Bedrock Opus 5 and custom Fable thinking parity", () => {
	it("uses adaptive thinking with an effort for Bedrock Claude Opus 5", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-opus-5") as Model<"bedrock-converse-stream">;
		const payload = await capturePayload(model, { reasoning: "xhigh" });

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "adaptive", display: "summarized" });
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "xhigh" });
	});

	it("disables thinking explicitly for Bedrock Claude Opus 5 when reasoning is off", async () => {
		const model = getModel("amazon-bedrock", "global.anthropic.claude-opus-5") as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(model, makeContext());

		expect(payload.additionalModelRequestFields?.thinking).toEqual({ type: "disabled" });
	});

	it("never sends thinking.type=disabled for a Bedrock Fable model with no catalog metadata", async () => {
		const base = getModel("amazon-bedrock", "anthropic.claude-fable-5") as Model<"bedrock-converse-stream">;
		const { thinkingLevelMap: _thinkingLevelMap, ...rest } = base;
		const custom = rest as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(custom, makeContext());

		expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "low" });
	});

	it("pins effort low for a Bedrock Mythos model with no catalog metadata", async () => {
		const base = getModel("amazon-bedrock", "anthropic.claude-fable-5") as Model<"bedrock-converse-stream">;
		const { thinkingLevelMap: _thinkingLevelMap, ...rest } = base;
		const custom = {
			...rest,
			id: "anthropic.claude-mythos-5",
			name: "Claude Mythos 5",
		} as Model<"bedrock-converse-stream">;
		const payload = await capturePayloadWithoutReasoning(custom, makeContext());

		expect(payload.additionalModelRequestFields?.thinking).toBeUndefined();
		expect(payload.additionalModelRequestFields?.output_config).toEqual({ effort: "low" });
	});
});
