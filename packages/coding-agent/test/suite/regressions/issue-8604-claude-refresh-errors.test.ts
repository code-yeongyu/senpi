// senpi#8604: a login can change again while the retried SDK request is in flight.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import type { SDKMessage, SdkQuery } from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { sdkMessage, streamEvent } from "../../helpers/anthropic-subscription-scripted-sdk.ts";
import {
	drain,
	linkedAccount,
	NOW,
	ownerAccount,
	ownLogin,
	removeLinkedFixtures,
} from "../../support/linked-claude-cli-fixture.ts";

afterEach(() => {
	resetAuthLaneBoundary();
	removeLinkedFixtures();
});

it.each([
	{
		scenario: "retries only once when both requests see a new login",
		visible: false,
		expected: ["access-0", "access-1"],
	},
	{ scenario: "never retries after a visible text delta", visible: true, expected: ["access-0"] },
])("on 401, $scenario", async ({ visible, expected }) => {
	const { writeLogin } = linkedAccount({ seat: "dir" });
	const replace = (generation: number) => writeLogin("access-" + generation, NOW + 3_600_000);
	replace(0);
	const sent: (string | undefined)[] = [];
	const delta = streamEvent("session", {
		type: "content_block_delta",
		index: 0,
		delta: { type: "text_delta", text: "visible" },
	});
	const query: SdkQuery = ({ options }) => {
		sent.push(options?.env?.CLAUDE_CODE_OAUTH_TOKEN);
		return {
			initializationResult: async () => ({ account: ownLogin }),
			async *[Symbol.asyncIterator]() {
				if (visible) yield delta;
				// Bound the script even if the retry guard regresses.
				if (sent.length <= 2) replace(sent.length);
				throw new Error(
					"Failed to authenticate. API Error: 401 OAuth access token has been revoked. (authentication_failed)",
				);
			},
			async interrupt() {},
			close() {},
		};
	};
	const received: SDKMessage[] = [];
	async function run() {
		for await (const message of queryWithAuthLane({
			prompt: "hello",
			query,
			buildOptions: () => ({ model: "claude-test" }),
			providerSettings: {},
		}))
			received.push(message);
	}
	await expect(run()).rejects.toThrow(/401/);
	expect(sent).toEqual(expected);
	expect(received).toEqual(visible ? [delta] : []);
});

it("surfaces the SDK error result when refresh leaves the owner login stale", async () => {
	const { ownerSeat } = ownerAccount();
	writeFileSync(
		join(ownerSeat, ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: { accessToken: "stale", expiresAt: NOW - 1 },
		}),
	);
	const requests: (boolean | undefined)[] = [];
	const query: SdkQuery = ({ options }) => {
		requests.push(options?.persistSession);
		return {
			initializationResult: async () => ({ account: ownLogin }),
			async *[Symbol.asyncIterator]() {
				yield sdkMessage({ type: "result", subtype: "success", is_error: true, result: "SDK renewal refused" });
			},
			async interrupt() {},
			close() {},
		};
	};
	await expect(drain(query)).rejects.toThrow("SDK renewal refused");
	expect(requests).toEqual([false]);
});
