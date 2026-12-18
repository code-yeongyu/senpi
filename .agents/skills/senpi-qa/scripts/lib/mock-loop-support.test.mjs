import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { API_PRESETS, writeMockModelsJson } from "./mock-loop-support.mjs";

const server = { origin: "http://localhost", url: "http://localhost/v1" };

function fixture(t, api, models) {
	const dir = mkdtempSync(join(tmpdir(), "mock-models-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeMockModelsJson(dir, server, api, {}, { models });
	return JSON.parse(readFileSync(join(dir, "models.json"), "utf8")).providers;
}

for (const [api, preset] of Object.entries(API_PRESETS)) {
	test(`${api} keeps same-provider additions on the primary by default`, (t) => {
		const providers = fixture(t, api, [{ id: "other" }]);
		assert.deepEqual(Object.keys(providers), [preset.provider]);
		assert.deepEqual(providers[preset.provider].models.map((model) => model.id), [preset.modelId, "other"]);
	});

	test(`${api} groups fallback models under their own provider on the same local server`, (t) => {
		const providers = fixture(t, api, [
			{ id: "first", provider: "backup" },
			{ id: "sibling" },
			{ id: "second", provider: "backup", maxTokens: 512 },
		]);
		assert.deepEqual(Object.keys(providers), [preset.provider, "backup"]);
		assert.deepEqual(providers[preset.provider].models.map((model) => model.id), [preset.modelId, "sibling"]);
		const primary = providers[preset.provider].models[0];
		assert.deepEqual(providers.backup, {
			api,
			baseUrl: preset.baseUrl(server),
			apiKey: preset.apiKey,
			models: [{ ...primary, id: "first" }, { ...primary, id: "second", maxTokens: 512 }],
		});
	});
}

test("model ids identify requests uniquely across all mock providers", (t) => {
	assert.throws(
		() => fixture(t, "openai-completions", [{ id: "mock-model", provider: "backup" }]),
		/must not repeat id mock-model/,
	);
});

test("rejects malformed provider overrides before writing the fixture", (t) => {
	for (const provider of [null, 1, "", "  ", "backup/model"]) {
		assert.throws(() => fixture(t, "openai-completions", [{ id: "fallback", provider }]), /provider/);
	}
});
