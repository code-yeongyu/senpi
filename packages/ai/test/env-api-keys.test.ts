import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";

const originalCopilotGitHubToken = process.env.COPILOT_GITHUB_TOKEN;
const originalGhToken = process.env.GH_TOKEN;
const originalGitHubToken = process.env.GITHUB_TOKEN;
const originalZaiCodingCnApiKey = process.env.ZAI_CODING_CN_API_KEY;
const originalAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
const originalAnthropicOauthToken = process.env.ANTHROPIC_OAUTH_TOKEN;
const originalAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
const originalOllamaApiKey = process.env.OLLAMA_API_KEY;
const originalBaiApiKey = process.env.BAI_API_KEY;
const originalTrustedRouterApiKey = process.env.TRUSTEDROUTER_API_KEY;

afterEach(() => {
	if (originalCopilotGitHubToken === undefined) {
		delete process.env.COPILOT_GITHUB_TOKEN;
	} else {
		process.env.COPILOT_GITHUB_TOKEN = originalCopilotGitHubToken;
	}

	if (originalGhToken === undefined) {
		delete process.env.GH_TOKEN;
	} else {
		process.env.GH_TOKEN = originalGhToken;
	}

	if (originalGitHubToken === undefined) {
		delete process.env.GITHUB_TOKEN;
	} else {
		process.env.GITHUB_TOKEN = originalGitHubToken;
	}

	if (originalZaiCodingCnApiKey === undefined) {
		delete process.env.ZAI_CODING_CN_API_KEY;
	} else {
		process.env.ZAI_CODING_CN_API_KEY = originalZaiCodingCnApiKey;
	}

	if (originalAnthropicAuthToken === undefined) {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
	} else {
		process.env.ANTHROPIC_AUTH_TOKEN = originalAnthropicAuthToken;
	}

	if (originalAnthropicOauthToken === undefined) {
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
	} else {
		process.env.ANTHROPIC_OAUTH_TOKEN = originalAnthropicOauthToken;
	}

	if (originalAnthropicApiKey === undefined) {
		delete process.env.ANTHROPIC_API_KEY;
	} else {
		process.env.ANTHROPIC_API_KEY = originalAnthropicApiKey;
	}

	if (originalOllamaApiKey === undefined) {
		delete process.env.OLLAMA_API_KEY;
	} else {
		process.env.OLLAMA_API_KEY = originalOllamaApiKey;
	}

	if (originalBaiApiKey === undefined) {
		delete process.env.BAI_API_KEY;
	} else {
		process.env.BAI_API_KEY = originalBaiApiKey;
	}

	if (originalTrustedRouterApiKey === undefined) {
		delete process.env.TRUSTEDROUTER_API_KEY;
	} else {
		process.env.TRUSTEDROUTER_API_KEY = originalTrustedRouterApiKey;
	}
});

describe("environment API keys", () => {
	it("does not treat generic GitHub tokens as GitHub Copilot credentials", () => {
		delete process.env.COPILOT_GITHUB_TOKEN;
		process.env.GH_TOKEN = "gh-token";
		process.env.GITHUB_TOKEN = "github-token";

		expect(findEnvKeys("github-copilot")).toBeUndefined();
		expect(getEnvApiKey("github-copilot")).toBeUndefined();
	});

	it("resolves GitHub Copilot credentials from COPILOT_GITHUB_TOKEN", () => {
		process.env.COPILOT_GITHUB_TOKEN = "copilot-token";
		process.env.GH_TOKEN = "gh-token";
		process.env.GITHUB_TOKEN = "github-token";

		expect(findEnvKeys("github-copilot")).toEqual(["COPILOT_GITHUB_TOKEN"]);
		expect(getEnvApiKey("github-copilot")).toBe("copilot-token");
	});

	it("resolves ZAI China Coding Plan credentials from ZAI_CODING_CN_API_KEY", () => {
		process.env.ZAI_CODING_CN_API_KEY = "zai-coding-cn-token";

		expect(findEnvKeys("zai-coding-cn")).toEqual(["ZAI_CODING_CN_API_KEY"]);
		expect(getEnvApiKey("zai-coding-cn")).toBe("zai-coding-cn-token");
	});

	it("resolves Ollama Cloud credentials from OLLAMA_API_KEY", () => {
		process.env.OLLAMA_API_KEY = "ollama-token";

		expect(findEnvKeys("ollama")).toEqual(["OLLAMA_API_KEY"]);
		expect(getEnvApiKey("ollama")).toBe("ollama-token");
	});

	it("resolves B.AI credentials from BAI_API_KEY", () => {
		process.env.BAI_API_KEY = "bai-token";

		expect(findEnvKeys("bai")).toEqual(["BAI_API_KEY"]);
		expect(getEnvApiKey("bai")).toBe("bai-token");
	});

	it("resolves TrustedRouter credentials from TRUSTEDROUTER_API_KEY", () => {
		process.env.TRUSTEDROUTER_API_KEY = "trustedrouter-token";

		expect(findEnvKeys("trustedrouter")).toEqual(["TRUSTEDROUTER_API_KEY"]);
		expect(getEnvApiKey("trustedrouter")).toBe("trustedrouter-token");
	});

	it("reports ANTHROPIC_AUTH_TOKEN but preserves OAuth token API key lookup", () => {
		process.env.ANTHROPIC_AUTH_TOKEN = "auth-token";
		process.env.ANTHROPIC_OAUTH_TOKEN = "oauth-token";
		process.env.ANTHROPIC_API_KEY = "api-key";

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);
		expect(getEnvApiKey("anthropic")).toBe("oauth-token");
	});

	it("does not return ANTHROPIC_AUTH_TOKEN as an API key", () => {
		process.env.ANTHROPIC_AUTH_TOKEN = "auth-token";
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		delete process.env.ANTHROPIC_API_KEY;

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBeUndefined();
	});

	it("preserves ANTHROPIC_OAUTH_TOKEN as an API key", () => {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
		process.env.ANTHROPIC_OAUTH_TOKEN = "oauth-token";
		delete process.env.ANTHROPIC_API_KEY;

		expect(findEnvKeys("anthropic")).toEqual(["ANTHROPIC_OAUTH_TOKEN"]);
		expect(getEnvApiKey("anthropic")).toBe("oauth-token");
	});

	it("falls back to ANTHROPIC_API_KEY for API key lookup", () => {
		delete process.env.ANTHROPIC_AUTH_TOKEN;
		delete process.env.ANTHROPIC_OAUTH_TOKEN;
		process.env.ANTHROPIC_API_KEY = "api-key";

		expect(getEnvApiKey("anthropic")).toBe("api-key");
	});

	it("re-checks Vertex ADC credentials after the credentials file appears or disappears", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-vertex-adc-"));
		const explicitPath = join(dir, "explicit.json");
		const ambientPath = join(dir, "ambient.json");
		const saved = {
			GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
			GOOGLE_CLOUD_API_KEY: process.env.GOOGLE_CLOUD_API_KEY,
			GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT,
			GCLOUD_PROJECT: process.env.GCLOUD_PROJECT,
			GOOGLE_CLOUD_LOCATION: process.env.GOOGLE_CLOUD_LOCATION,
		};
		const restore = (name: keyof typeof saved) => {
			if (saved[name] === undefined) delete process.env[name];
			else process.env[name] = saved[name];
		};
		try {
			delete process.env.GOOGLE_CLOUD_API_KEY;
			delete process.env.GOOGLE_CLOUD_PROJECT;
			delete process.env.GCLOUD_PROJECT;
			delete process.env.GOOGLE_CLOUD_LOCATION;
			const env = { GOOGLE_CLOUD_PROJECT: "project", GOOGLE_CLOUD_LOCATION: "us-central1" };
			// Wait for the lazy fs binding to load so the absent-file lookup really reaches the check.
			writeFileSync(explicitPath, "{}");
			process.env.GOOGLE_APPLICATION_CREDENTIALS = explicitPath;
			await vi.waitFor(() => {
				expect(getEnvApiKey("google-vertex", { ...env, GOOGLE_APPLICATION_CREDENTIALS: explicitPath })).toBe(
					"<authenticated>",
				);
			});

			process.env.GOOGLE_APPLICATION_CREDENTIALS = ambientPath;
			expect(getEnvApiKey("google-vertex", env)).toBeUndefined();
			writeFileSync(ambientPath, "{}");
			expect(getEnvApiKey("google-vertex", env)).toBe("<authenticated>");
			rmSync(ambientPath);
			expect(getEnvApiKey("google-vertex", env)).toBeUndefined();
		} finally {
			for (const name of Object.keys(saved) as Array<keyof typeof saved>) restore(name);
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
