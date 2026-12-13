import { expect, it, vi } from "vitest";
import { createTestExtensionsResult } from "../utilities.ts";
import googleAntigravityExtension, {
	configuredAntigravity,
} from "../../src/core/extensions/builtin/google-antigravity.ts";
const client = {
	OMO_GOOGLE_ANTIGRAVITY_CLIENT_ID: "test.invalid",
	OMO_GOOGLE_ANTIGRAVITY_CLIENT_SECRET: "fixture-client",
};
it("keeps the Cloud Code client scoped to this host, independently of Ultra and ACP", () => {
	const flag = { OMO_GOOGLE_ANTIGRAVITY: "1" };
	expect(configuredAntigravity({ ...client, OMO_GOOGLE_PER_USER_QUOTA: "1" }, "OMO")).toBeUndefined();
	expect(
		configuredAntigravity(
			{ ...flag, OMO_GOOGLE_ANTIGRAVITY_CLIENT_ID: "test.invalid", SENPI_GOOGLE_ANTIGRAVITY_CLIENT_SECRET: "other" },
			"OMO",
		),
	).toBeUndefined();
	const provider = configuredAntigravity(
		{ ...client, ...flag, OMO_GOOGLE_ANTIGRAVITY_USER_AGENT: "omo/1.2.3" },
		"OMO",
	);
	expect(provider?.id).toBe("google-antigravity");
	expect(provider?.getModels().find((model) => model.id === "gemini-3-flash")?.headers).toEqual({
		"User-Agent": "omo/1.2.3",
	});
});

// senpi#8601: the entire legacy namespace can be present in a launcher environment.
it("refuses the legacy client when the host has no Antigravity configuration", async () => {
	const legacy = {
		SENPI_GOOGLE_ANTIGRAVITY: "1",
		SENPI_GOOGLE_ANTIGRAVITY_CLIENT_ID: "legacy.invalid",
		SENPI_GOOGLE_ANTIGRAVITY_CLIENT_SECRET: "fixture-legacy",
	};
	expect(configuredAntigravity(legacy, "OMO")).toBeUndefined();
	expect(configuredAntigravity({ ...legacy, OMO_GOOGLE_ANTIGRAVITY: "1" }, "OMO")).toBeUndefined();
	for (const [key, value] of Object.entries(legacy)) vi.stubEnv(key, value);
	try {
		const { runtime } = await createTestExtensionsResult([googleAntigravityExtension]);
		expect(runtime.pendingNativeProviderRegistrations.map((entry) => entry.provider.id)).not.toContain(
			"google-antigravity",
		);
	} finally {
		vi.unstubAllEnvs();
	}
});
