import {
	type Api,
	type AssistantMessage,
	type Context,
	InMemoryCredentialStore,
	type Model,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	overrideAuthLaneBoundary,
	resetAuthLaneBoundary,
} from "../src/core/extensions/builtin/anthropic-subscription/auth-lane-boundary.ts";
import {
	type ContentBlockParam,
	type Options,
	overrideSdkBoundary,
	resetSdkBoundary,
	type SDKMessage,
} from "../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { streamAnthropicSubscription } from "../src/core/extensions/builtin/anthropic-subscription/stream.ts";

const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	baseUrl: "claude-sdk-oauth",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};
const answered = {
	role: "assistant",
	content: [{ type: "text", text: "It is blue." }],
	api: "claude-sdk-oauth",
	provider: "anthropic-subscription",
	model: "claude-test",
	stopReason: "stop",
	timestamp: 2,
} as AssistantMessage;
const withHistory: Context = {
	messages: [
		{ role: "user", content: "Which colour?", timestamp: 1 },
		answered,
		{ role: "user", content: "Sure?", timestamp: 3 },
	],
};
const firstMessage: Context = { messages: [{ role: "user", content: "Which colour?", timestamp: 1 }] };

/** One request on Claude Code's own login: what it was asked about the login, and what the request then carried. */
async function request(
	home: string,
	account: object | undefined,
	context = withHistory,
	env: Record<string, string> = {},
) {
	overrideAuthLaneBoundary({ createStore: () => new InMemoryCredentialStore(), env: () => ({ HOME: home }) });
	let loginChecks = 0;
	let sent: { lifetime: string | undefined; marks: unknown[] } | undefined;
	overrideSdkBoundary({
		query: ({ prompt, options }) => {
			const isRequest = (options as Options).maxTurns !== undefined || options?.model !== undefined;
			if (!isRequest) loginChecks++;
			return {
				async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
					const marks: unknown[] = [];
					for await (const message of prompt as AsyncIterable<{ message: { content: ContentBlockParam[] } }>)
						for (const block of message.message.content)
							if ("cache_control" in block && block.cache_control) marks.push(block.cache_control);
					sent = { lifetime: options?.env?.CLAUDE_CODE_PROMPT_CACHE_TTL, marks };
					yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
				},
				initializationResult: async () => {
					if (account === undefined) throw new Error("no answer");
					return { account };
				},
				async interrupt() {},
				close() {},
			};
		},
	});
	await streamAnthropicSubscription(model, context, { cwd: process.cwd(), env }).result();
	return { loginChecks, ...sent };
}

// The plain-text replay carries the mark in the prompt itself, where this test can see it.
beforeEach(() => {
	process.env.SENPI_CLAUDE_SDK_OAUTH_REPLAY = "flat";
});

afterEach(() => {
	delete process.env.SENPI_CLAUDE_SDK_OAUTH_REPLAY;
	resetSdkBoundary();
	resetAuthLaneBoundary();
});

describe("the cache lifetime on Claude Code's own login (senpi#2988)", () => {
	it.each([
		["a subscription", { subscriptionType: "Claude Max", apiProvider: "firstParty" }, "1h"],
		["an API key", { tokenSource: "none", apiKeySource: "/login managed key", apiProvider: "firstParty" }, "5m"],
		["another provider", { subscriptionType: "Claude Max", apiProvider: "bedrock" }, "5m"],
		["no answer", undefined, "5m"],
	])("%s", async (name, account, ttl) => {
		expect(await request(`/home/${name}`, account)).toEqual({
			loginChecks: 1,
			lifetime: ttl,
			marks: [{ type: "ephemeral", ttl }],
		});
	});

	it("asks once and remembers the answer", async () => {
		const account = { subscriptionType: "Claude Max", apiProvider: "firstParty" };
		await request("/home/asked-once", account);

		expect(await request("/home/asked-once", undefined)).toMatchObject({ loginChecks: 0, lifetime: "1h" });
	});

	it("does not ask for a first message, or when a lifetime is set by hand", async () => {
		const account = { subscriptionType: "Claude Max", apiProvider: "firstParty" };

		expect(await request("/home/first", account, firstMessage)).toEqual({
			loginChecks: 0,
			lifetime: undefined,
			marks: [],
		});
		expect(
			await request("/home/by-hand", account, withHistory, { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" }),
		).toMatchObject({ loginChecks: 0, lifetime: "5m" });
	});
});
