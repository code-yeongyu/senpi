/**
 * ChatGPT's usage endpoint answers a Sign in with ChatGPT token with 401 `no_matching_rule`, although the same token
 * serves turns. That is no stale login, and a new sign-in gets the same answer (senpi#7117). Real HTTP answers.
 */
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";
import { listPollAccounts } from "../../../src/core/subscription-limits/usage-accounts.ts";
import { fetchUsageJson } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import { UsagePoller } from "../../../src/core/subscription-limits/usage-poller.ts";

const NOW = Date.parse("2026-12-31T00:00:00Z");
const HOUR = 60 * 60_000;

/** What the account list knows after one look that the endpoint answered with `status` and `body`. */
async function look(status: number, body: string) {
	let requests = 0;
	await using server = Object.assign(
		createServer((_request, response) => {
			requests++;
			response.writeHead(status, { "content-type": "application/json" }).end(body);
		}),
		{
			async [Symbol.asyncDispose]() {
				server.closeAllConnections();
				server.close();
				await once(server, "close");
			},
		},
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("no port");
	const store = AuthStorage.inMemory({
		"chatgpt-subscription": { type: "oauth", access: "token", refresh: "refresh", expires: NOW + 24 * HOUR },
	});
	const limits = new SubscriptionLimitStore();
	let now = NOW;
	const poller = new UsagePoller({
		store: limits,
		cachePath: join(makeTempDir(join(tmpdir(), "7117-")), "subscription-usage.json"),
		listAccounts: () => listPollAccounts({ store, env: () => undefined, now: () => now }),
		fetch: (_url, headers) => fetchUsageJson(`http://127.0.0.1:${address.port}/`, headers),
		now: () => now,
	});
	await poller.pollOnce();
	now += HOUR - 1;
	await poller.pollOnce();
	const [record] = limits.snapshot();
	return { error: record?.error, windows: record?.windows, requests };
}

it("says that this kind of sign-in has no readable limits, asks for no new one, and asks the endpoint hourly", async () => {
	expect(await look(401, JSON.stringify({ error: { code: "no_matching_rule" } }))).toMatchObject({
		error: "limits can't be read for this kind of sign-in",
		requests: 1,
	});
});

it.each([
	["another code", JSON.stringify({ error: { code: "token_expired" } })],
	["no JSON", "<html>sign in</html>"],
	["no body", ""],
])("still asks for a sign-in after a 401 with %s", async (_what, body) => {
	expect((await look(401, body)).error).toBe("auth stale - run /login");
});

it("shows the windows of a sign-in whose limits can be read", async () => {
	const primary_window = { used_percent: 12, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 600 };
	const seen = await look(200, JSON.stringify({ plan_type: "pro", rate_limit: { allowed: true, primary_window } }));
	expect(seen.error).toBeUndefined();
	expect(seen.windows).toMatchObject([{ usedPercent: 12 }]);
});
