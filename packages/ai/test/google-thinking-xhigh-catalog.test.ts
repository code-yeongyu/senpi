import type { GenerateContentParameters } from "@google/genai";
import { describe, expect, it } from "vitest";
import { streamSimple as streamSimpleGoogle } from "../src/api/google-generative-ai.ts";
import {
	resolveGoogleThinkingLevel,
	toGoogleThinkingLevel,
	usesGoogleThinkingLevel,
} from "../src/api/google-shared.ts";
import { streamSimple as streamSimpleVertex } from "../src/api/google-vertex.ts";
import { getModels } from "../src/compat.ts";
import { getSupportedThinkingLevels } from "../src/models.ts";
import type { Model, ThinkingBudgets, ThinkingLevel, ThinkingLevelMap } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

type GoogleModel = Model<"google-generative-ai"> | Model<"google-vertex">;

const context = normalizeContext({
	messages: [{ role: "user", content: "Hello", timestamp: 0 }],
});

async function captureThinkingConfig(
	model: GoogleModel,
	reasoning: ThinkingLevel,
	thinkingBudgets?: ThinkingBudgets,
): Promise<GenerateContentParameters["config"]> {
	let payload: GenerateContentParameters | undefined;
	const options = {
		apiKey: "test",
		reasoning,
		thinkingBudgets,
		onPayload: (request: unknown) => {
			payload = request as GenerateContentParameters;
			throw new Error("payload captured");
		},
	};
	const result =
		model.api === "google-vertex"
			? await streamSimpleVertex(model, context, options).result()
			: await streamSimpleGoogle(model, context, options).result();

	expect(result.errorMessage).toContain("payload captured");
	if (!payload) throw new Error(`payload for ${model.provider}/${model.id} was not captured`);
	return payload.config;
}

function syntheticModel(api: GoogleModel["api"], id: string, thinkingLevelMap: ThinkingLevelMap): GoogleModel {
	return {
		id,
		name: id,
		api,
		provider: `test-${api}`,
		baseUrl: "https://example.invalid/v1",
		reasoning: true,
		thinkingLevelMap,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	} as GoogleModel;
}

const catalogs = [
	{ provider: "google", models: getModels("google") as GoogleModel[] },
	{ provider: "google-vertex", models: getModels("google-vertex") as GoogleModel[] },
] as const;

const catalogCases = catalogs.flatMap(({ provider, models }) =>
	models
		.filter((model) => model.reasoning)
		.flatMap((model) =>
			getSupportedThinkingLevels(model)
				.filter((level): level is ThinkingLevel => level !== "off")
				.map((level) => ({ provider, id: model.id, model, level })),
		),
);

describe("Google catalog thinking levels (senpi#8754)", () => {
	it.each(catalogs)("$provider catalog advertises xhigh on at least one reasoning row", ({ models }) => {
		expect(models.some((model) => getSupportedThinkingLevels(model).includes("xhigh"))).toBe(true);
	});

	it.each(catalogCases)("$provider/$id accepts advertised level $level", async ({ model, level }) => {
		const resolved = resolveGoogleThinkingLevel(model, level);
		const config = await captureThinkingConfig(model, level);

		if (usesGoogleThinkingLevel(model)) {
			expect(config?.thinkingConfig).toEqual({
				includeThoughts: true,
				thinkingLevel: toGoogleThinkingLevel(resolved),
			});
		} else {
			expect(config?.thinkingConfig).toMatchObject({ includeThoughts: true });
			expect(typeof config?.thinkingConfig?.thinkingBudget).toBe("number");
		}
	});

	it.each(catalogCases.filter(({ level }) => level === "xhigh"))(
		"$provider/$id sends native XHIGH for xhigh",
		async ({ model }) => {
			const config = await captureThinkingConfig(model, "xhigh");

			expect(config?.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: "XHIGH" });
		},
	);
});

describe("Google xhigh resolution", () => {
	it("resolves native and aliased xhigh, keeps unmapped max and invalid maps rejected", () => {
		expect(resolveGoogleThinkingLevel(syntheticModel("google-generative-ai", "gemini-4-neon", {}), "xhigh")).toBe(
			"xhigh",
		);
		expect(
			resolveGoogleThinkingLevel(syntheticModel("google-vertex", "gemini-4-neon", { xhigh: "XHIGH" }), "xhigh"),
		).toBe("xhigh");
		expect(
			resolveGoogleThinkingLevel(syntheticModel("google-vertex", "gemini-4-neon", { xhigh: "high" }), "xhigh"),
		).toBe("high");
		expect(() =>
			resolveGoogleThinkingLevel(syntheticModel("google-generative-ai", "gemini-4-neon", {}), "max"),
		).toThrow("max -> undefined");
		expect(() =>
			resolveGoogleThinkingLevel(syntheticModel("google-vertex", "gemini-4-neon", { xhigh: "extreme" }), "xhigh"),
		).toThrow("xhigh -> extreme");
	});

	it.each(["google-generative-ai", "google-vertex"] as const)("drops xhigh when the %s map vetoes it", (api) => {
		const model = syntheticModel(api, "gemini-4-neon", { xhigh: null });

		expect(getSupportedThinkingLevels(model)).not.toContain("xhigh");
	});

	// senpi#9025: a catalog refresh can add a native level model with no version in its id.
	it.each(["google-generative-ai", "google-vertex"] as const)(
		"sends discrete levels for an unversioned %s model advertising native XHIGH",
		async (api) => {
			const model = syntheticModel(api, "named-release", { high: "high", xhigh: "XHIGH" });

			expect((await captureThinkingConfig(model, "xhigh"))?.thinkingConfig).toEqual({
				includeThoughts: true,
				thinkingLevel: "XHIGH",
			});
			expect((await captureThinkingConfig(model, "high"))?.thinkingConfig).toEqual({
				includeThoughts: true,
				thinkingLevel: "HIGH",
			});
		},
	);

	it.each(["google-generative-ai", "google-vertex"] as const)(
		"uses the high token budget for xhigh on the %s budget path",
		async (api) => {
			const model = syntheticModel(api, "gemini-2.5-pro", { xhigh: "xhigh" });

			expect((await captureThinkingConfig(model, "xhigh"))?.thinkingConfig).toMatchObject({ thinkingBudget: 32768 });
			expect((await captureThinkingConfig(model, "xhigh", { high: 777 }))?.thinkingConfig).toMatchObject({
				thinkingBudget: 777,
			});
		},
	);
});
