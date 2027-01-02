import { describe, expect, it } from "vitest";
import { ModelConfig } from "../../../src/core/model-config.ts";

// senpi#9891: a quoted "false" is truthy when the transport selects its fetch wrapper.
describe("Anthropic request compression in models.json", () => {
	const placements = {
		provider: (compat: object) => ({ compat }),
		model: (compat: object) => ({ models: [{ id: "custom", compat }] }),
		override: (compat: object) => ({ modelOverrides: { custom: { compat } } }),
	};

	for (const [scope, place] of Object.entries(placements)) {
		it(`requires a boolean gzip switch at the ${scope} level`, () => {
			function validate(compat: object) {
				const proxy = { api: "anthropic-messages", baseUrl: "https://proxy.example", ...place(compat) };
				return ModelConfig.validationError(JSON.stringify({ providers: { proxy } }), "models.json");
			}

			expect(validate({ supportsWebSearch: true })).toBeUndefined();
			for (const value of [false, true]) {
				expect(validate({ supportsGzipRequestBody: value, supportsWebSearch: true })).toBeUndefined();
			}
			for (const value of ["false", "true", 0, null]) {
				expect(validate({ supportsGzipRequestBody: value })).toContain("Invalid models.json schema");
			}
		});
	}
});
