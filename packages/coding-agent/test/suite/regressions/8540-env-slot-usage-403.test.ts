/**
 * senpi#8540: the `CLAUDE_CODE_OAUTH_TOKEN` env slot is read from the process environment and never stored, so
 * `/login` cannot repair it. A 401/403 from the usage route on that slot says the token cannot read limits instead
 * of asking for `/login`; a 429 on it is still a rate limit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";
import { listPollAccounts, SIGN_IN_NEEDED } from "../../../src/core/subscription-limits/usage-accounts.ts";
import { UsageHttpError } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import { UsagePoller } from "../../../src/core/subscription-limits/usage-poller.ts";

const NOW = Date.parse("2026-12-11T04:00:00Z");

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

async function pollEnvSlot(status: number): Promise<string | undefined> {
	const dir = mkdtempSync(join(tmpdir(), "senpi-8540-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	const store = AuthStorage.inMemory({
		"anthropic-subscription": {
			type: "oauth",
			access: "claude-sdk-oauth-managed",
			refresh: "claude-sdk-oauth-managed",
			expires: 4102444800000,
			accounts: [],
		},
	} as never);
	const limits = new SubscriptionLimitStore();
	const poller = new UsagePoller({
		store: limits,
		cachePath: join(dir, "subscription-usage.json"),
		listAccounts: () =>
			listPollAccounts({
				store,
				env: (name) => (name === "CLAUDE_CODE_OAUTH_TOKEN" ? `env-${"t".repeat(48)}` : undefined),
				now: () => NOW,
			}),
		fetch: async () => {
			throw new UsageHttpError(status, undefined);
		},
		now: () => NOW,
	});
	await poller.pollOnce();
	const record = limits.snapshot().find((entry) => entry.provider === "anthropic-subscription");
	expect(record?.account).toBe("env");
	return record?.error;
}

describe("env slot usage refusals (senpi#8540)", () => {
	it("a 403 on the env token slot is not reported as a stale login", async () => {
		const error = await pollEnvSlot(403);
		expect(error).not.toBe(SIGN_IN_NEEDED);
		expect(error).not.toContain("/login");
		expect(error).toBe("limits unavailable for this token");
	});

	it("a 401 on the env token slot is not reported as a stale login", async () => {
		expect(await pollEnvSlot(401)).toBe("limits unavailable for this token");
	});

	it("a 429 on the env token slot is still a rate limit", async () => {
		expect(await pollEnvSlot(429)).toBe("rate limited");
	});
});
