// senpi#8604: Claude Code can read an item whose secret is denied to the engine.
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import type { AnthropicSubscriptionCredential } from "../../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	activeBoundary,
	overrideAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane-boundary.ts";
import { readClaudeCliKeychainToken } from "../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import {
	overrideSdkBoundary,
	type SdkQuery,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { forgetBinding } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	closeSession,
	getSession,
	overrideSessionRegistryBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import {
	installSingleAccountLane,
	resetScriptedSdk,
	SCRIPTED_PROVIDER,
	ScriptedResidentQuery,
	sdkMessage,
	streamEvent,
} from "../../helpers/anthropic-subscription-scripted-sdk.ts";

const sessionId = "opaque-claude-login";
const model: Model<Api> = {
	id: "claude-test",
	name: "Claude test",
	api: "claude-sdk-oauth",
	provider: SCRIPTED_PROVIDER,
	baseUrl: "claude-sdk-oauth",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8192,
};
const rejected = "Failed to authenticate. API Error: 401 OAuth access token has been revoked. (authentication_failed)";
const first = { role: "user" as const, content: "first", timestamp: 1 };
const turn = (messages: Context["messages"]) =>
	streamAnthropicSubscription(
		model,
		{ messages },
		{ cwd: activeBoundary.getAgentDir(), sessionId, streamKind: "main" },
	).result();

afterEach(() => {
	closeSession(sessionId, "test_cleanup");
	forgetBinding(sessionId);
	resetScriptedSdk();
});

async function opaqueStore(
	marker: "changed" | "same" | "hidden",
	failure?: "always" | "visible" | "grant" | "rotateOnRetry",
) {
	await installSingleAccountLane();
	let generation = 0;
	overrideAuthLaneBoundary({
		...activeBoundary,
		readClaudeCliKeychain: async (dir, now) =>
			readClaudeCliKeychainToken(dir, now, {
				platform: "darwin",
				user: () => "fixture",
				run: async (args) => {
					if (args.includes("-w") || marker === "hidden") throw new Error("interaction not allowed");
					const seconds = marker === "changed" ? generation : 0;
					const date = "2026121308300" + seconds + "Z";
					return '    "mdat"<timedate>=0x' + Buffer.from(date + "\0").toString("hex") + '  "' + date + '\\000"';
				},
			}),
	});
	const queries: ScriptedResidentQuery[] = [];
	const sends: number[] = [];
	const query: SdkQuery = ({ prompt, options }) => {
		if (typeof prompt === "string") throw new Error("expected a resident");
		expect(options?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		// A fresh CLI reads its own login once at launch. A resident keeps that generation.
		const loaded = generation;
		const handle = new ScriptedResidentQuery(
			prompt,
			(id, uuid, n) => {
				sends.push(loaded);
				if (failure === "rotateOnRetry" && sends.length === 2) generation++;
				if (loaded !== generation || failure) {
					return [
						...(failure === "visible"
							? [
									streamEvent(id, {
										type: "content_block_delta",
										index: 0,
										delta: { type: "text_delta", text: "visible" },
									}),
								]
							: []),
						sdkMessage({
							type: "result",
							subtype: "success",
							is_error: true,
							result: failure === "grant" ? "invalid_grant" : rejected,
							user_message_uuid: uuid,
							session_id: id,
						}),
					];
				}
				return [
					sdkMessage({
						type: "assistant",
						message: { id: "m-" + n, type: "message", role: "assistant", content: [] },
						parent_tool_use_id: null,
						uuid: "assistant-" + n,
						session_id: id,
					}),
					sdkMessage({
						type: "result",
						subtype: "success",
						result: "ok",
						user_message_uuid: uuid,
						session_id: id,
					}),
				];
			},
			options,
		);
		queries.push(handle);
		return handle;
	};
	overrideSdkBoundary({ query, getSessionMessages: async () => [] });
	overrideSessionRegistryBoundary({ queryFactory: query });
	return {
		queries,
		sends,
		rotate: () => {
			generation++;
		},
		async block() {
			const stored = (await activeBoundary.createStore().read(SCRIPTED_PROVIDER)) as AnthropicSubscriptionCredential;
			expect(stored.accounts).toHaveLength(1);
			return stored.accounts?.[0]?.blockReason;
		},
	};
}

it.each(["changed", "same", "hidden"] as const)("recovers on a fresh CLI with %s Keychain metadata", async (marker) => {
	const store = await opaqueStore(marker);
	const answer = await turn([first]);
	expect(answer.errorMessage).toBeUndefined();
	const bound = getSession(sessionId)?.sdkSessionId;
	expect(bound).toBeTruthy();
	store.rotate();
	const next = await turn([first, answer, { role: "user", content: "second", timestamp: 3 }]);
	expect(store.sends).toEqual(marker === "changed" ? [0, 1] : [0, 0, 1]);
	expect(next.errorMessage).toBeUndefined();
	expect(await store.block()).toBeUndefined();
	expect(store.queries).toHaveLength(2);
	expect(store.queries[1]?.options?.resume).toBe(bound);
});

it("stops after the fresh CLI also rejects the opaque login", async () => {
	const store = await opaqueStore("hidden", "always");
	const result = await turn([first]);
	expect(store.sends).toEqual([0, 0]);
	expect(store.queries).toHaveLength(2);
	expect(result.errorMessage).toBeDefined();
	expect(await store.block()).toBe("auth_error");
});

it("neither replays visible output nor blocks the opaque account on a single rejection", async () => {
	const store = await opaqueStore("hidden", "visible");
	const result = await turn([first]);
	expect(store.sends).toEqual([0]);
	expect(result.errorMessage).toBeDefined();
	expect(await store.block()).toBeUndefined();
});

it("shares one retry when the Keychain item changes during the fresh attempt", async () => {
	const store = await opaqueStore("changed", "rotateOnRetry");
	const result = await turn([first]);
	expect(store.sends).toEqual([0, 0]);
	expect(result.errorMessage).toBeDefined();
	expect(await store.block()).toBeUndefined();
});

it("does not ask the CLI to replay a refused refresh grant", async () => {
	const store = await opaqueStore("hidden", "grant");
	const result = await turn([first]);
	expect(store.sends).toEqual([0]);
	expect(result.errorMessage).toBeDefined();
	expect(await store.block()).toBe("auth_error");
});
