import { registerBundledOAuthFlowLoaders } from "./auth/oauth/load.ts";

/**
 * Register the OAuth flows embedded in the standalone Bun binary. Each import is a literal, so the bundler embeds the
 * flow, and dynamic, so a flow loads when a sign-in or a token refresh first needs it instead of on every start.
 */
export function registerBunOAuthFlows(): void {
	registerBundledOAuthFlowLoaders({
		chatgptSubscription: async () => (await import("./auth/oauth/chatgpt-subscription.ts")).chatgptSubscriptionOAuth,
		openaiChatGPT: async () => (await import("./auth/oauth/openai-chatgpt.ts")).openaiChatGPTOAuth,
		githubCopilot: async () => (await import("./auth/oauth/github-copilot.ts")).githubCopilotOAuth,
		openrouter: async () => (await import("./auth/oauth/openrouter.ts")).openRouterOAuth,
		kimiCoding: async () => (await import("./auth/oauth/kimi-coding.ts")).kimiCodingOAuth,
		meta: async () => (await import("./auth/oauth/meta.ts")).metaOAuth,
		xai: async () => (await import("./auth/oauth/xai.ts")).xaiOAuth,
		cursor: async () => (await import("./auth/oauth/cursor.ts")).cursorOAuth,
		devin: async () => (await import("./auth/oauth/devin.ts")).devinOAuth,
		radius: async (options) => (await import("./auth/oauth/radius.ts")).createRadiusOAuth(options),
		googlePerUserQuota: async (options) =>
			(await import("./auth/oauth/google-per-user-quota.ts")).createGooglePerUserQuotaOAuth(options),
	});
}
