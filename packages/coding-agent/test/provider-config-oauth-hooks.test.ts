import type { Api, AuthCheck, AuthContext, AuthResult, OAuthCredential, OAuthCredentials } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { withProviderLoginStart } from "../src/core/extensions/provider-login-start.ts";
import type { ProviderConfig } from "../src/core/extensions/types.ts";
import { ModelConfig } from "../src/core/model-config.ts";
import { composeApiKeyAuth } from "../src/core/provider-api-key-auth.ts";
import { composeModelProvider, type ExtensionOAuthConfig } from "../src/core/provider-composer.ts";

function fakeAuthContext(): AuthContext {
	return {
		env: async () => undefined,
		readFile: async () => undefined,
		fileExists: async () => false,
		exec: async () => ({ stdout: "", stderr: "", exitCode: 1 }),
	} as unknown as AuthContext;
}

describe("ProviderConfig.oauth check and resolveAmbient hooks (#9786)", () => {
	it("types both hooks on public ProviderConfig.oauth, preserves them across login wrapping, and threads them through adaptOAuth and composeApiKeyAuth", async () => {
		const checkCalls: Array<{ ctx: AuthContext; credential?: OAuthCredential; signal?: AbortSignal }> = [];
		const ambientCalls: Array<{ ctx: AuthContext; env?: Record<string, string>; signal?: AbortSignal }> = [];
		const loginEvents: string[] = [];

		const oauthCheckResult: AuthCheck = { type: "oauth", source: "Test CLI" };
		const ambientResult: AuthResult = {
			auth: { apiKey: "ambient-sentinel" },
			env: { FROM_AMBIENT: "1" },
			source: "Test Ambient CLI",
		};
		const creds: OAuthCredentials = {
			access: "tok-access",
			refresh: "tok-refresh",
			expires: Date.now() + 60_000,
		};

		const config: ProviderConfig = {
			name: "Hooked Provider",
			api: "openai-completions" as Api,
			baseUrl: "https://example.invalid/v1",
			models: [
				{
					id: "hooked-model",
					name: "Hooked Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 16_384,
				},
			],
			oauth: {
				name: "Hooked OAuth",
				check: async (input) => {
					const _typedSignal: AbortSignal | undefined = input.signal;
					checkCalls.push({ ...input, signal: _typedSignal });
					return oauthCheckResult;
				},
				resolveAmbient: async (input) => {
					ambientCalls.push(input);
					return ambientResult;
				},
				login: async () => creds,
				refreshToken: async (current) => current,
				getApiKey: (current) => current.access,
			},
		};

		// Public ProviderConfig.oauth must satisfy internal ExtensionOAuthConfig with no casts.
		const oauth = config.oauth;
		if (!oauth) throw new Error("expected config.oauth");
		const asExtensionOAuth = oauth satisfies ExtensionOAuthConfig;
		expect(asExtensionOAuth.check).toBe(oauth.check);
		expect(asExtensionOAuth.resolveAmbient).toBe(oauth.resolveAmbient);

		const wrapped = withProviderLoginStart("hooked", config, async (event) => {
			loginEvents.push(event.provider);
		});
		const wrappedOAuth = wrapped.oauth;
		if (!wrappedOAuth) throw new Error("expected wrapped.oauth");
		expect(wrappedOAuth.check).toBe(oauth.check);
		expect(wrappedOAuth.resolveAmbient).toBe(oauth.resolveAmbient);

		const loginResult = await wrappedOAuth.login({
			onAuth: () => {},
			onDeviceCode: () => {},
			onPrompt: async () => "",
			onSelect: async () => "",
		});
		expect(loginEvents).toEqual(["hooked"]);
		expect(loginResult).toBe(creds);

		const ctx = fakeAuthContext();
		const controller = new AbortController();
		const storedCredential: OAuthCredential = { type: "oauth", ...creds };

		const modelConfig = ModelConfig.loadSync(undefined);
		const provider = composeModelProvider("hooked", undefined, modelConfig, wrapped);
		expect(
			await provider.auth.oauth?.check?.({ ctx, credential: storedCredential, signal: controller.signal }),
		).toEqual(oauthCheckResult);
		expect(checkCalls).toEqual([{ ctx, credential: storedCredential, signal: controller.signal }]);

		const composedApiKey = composeApiKeyAuth("hooked", undefined, undefined, wrapped);
		if (!composedApiKey) throw new Error("expected composed API key auth");
		expect(composedApiKey.ambientOnly).toBe(true);

		const resolved = await composedApiKey.resolve({
			ctx,
			credential: { type: "api_key", key: "ambient-sentinel", env: { REQUEST_FLAG: "yes" } },
			signal: controller.signal,
		});
		expect(resolved).toEqual({
			auth: { apiKey: "ambient-sentinel", headers: undefined },
			env: { FROM_AMBIENT: "1" },
			source: "Test Ambient CLI",
		});
		expect(ambientCalls).toEqual([{ ctx, env: { REQUEST_FLAG: "yes" }, signal: controller.signal }]);

		// Unrelated explicit keys stay outside an OAuth-only provider's ambient resolver.
		const rejected = await composedApiKey.resolve({
			ctx,
			credential: { type: "api_key", key: "unrelated-key" },
			signal: controller.signal,
		});
		expect(rejected).toBeUndefined();

		expect(await provider.auth.apiKey?.check?.({ ctx, signal: controller.signal })).toEqual({
			type: "oauth",
			source: "Test Ambient CLI",
		});
	});

	it("returns undefined from composed ambient check when resolveAmbient declines", async () => {
		const resolveAmbient = vi.fn(async () => undefined);
		const config: ProviderConfig = {
			oauth: {
				name: "Declining Ambient",
				resolveAmbient,
				login: async () => ({ access: "a", refresh: "r", expires: 1 }),
				refreshToken: async (c) => c,
				getApiKey: (c) => c.access,
			},
		};
		const apiKey = composeApiKeyAuth("declining", undefined, undefined, config);
		if (!apiKey) throw new Error("expected composed API key auth");
		expect(apiKey.ambientOnly).toBe(true);
		expect(
			await apiKey.check?.({
				ctx: fakeAuthContext(),
				signal: new AbortController().signal,
			}),
		).toBeUndefined();
		expect(resolveAmbient).toHaveBeenCalledTimes(1);
	});
});
