// senpi#9458: usage reported after a rate limit can lift its hold. An access token that expires later does not make that
// reading wrong, and a refused account gets no turn to renew the token, so the hold must stay lifted.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	AllAccountsBlockedError,
	selectAccount,
} from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import { subscriptionLimits, TOKEN_EXPIRED } from "../../../src/core/subscription-limits/limit-store.ts";
import type { AccessResult } from "../../../src/core/subscription-limits/usage-accounts.ts";
import { UsagePoller } from "../../../src/core/subscription-limits/usage-poller.ts";
import { cliSlot } from "../../support/claude-cli-test-slots.ts";

const PROVIDER = "anthropic-subscription";
const NAME = "claude-9458-hold";
const NOW = 1_800_000_000_000;
const HOUR_MS = 3_600_000;

it("an expired token does not put back a hold that later usage lifted", async () => {
	const dir = mkdtempSync(join(tmpdir(), "senpi-9458-"));
	try {
		const held = {
			...cliSlot(NAME),
			blockReason: "rate_limit" as const,
			blockedAt: NOW,
			blockedUntil: NOW + 120 * HOUR_MS,
		};
		const state: { now: number; access: AccessResult } = { now: NOW + HOUR_MS, access: { access: "dummy-access" } };
		const poller = new UsagePoller({
			store: subscriptionLimits,
			cachePath: join(dir, "subscription-usage.json"),
			now: () => state.now,
			listAccounts: async () => [{ provider: PROVIDER, account: NAME, access: async () => state.access }],
			fetch: async () => ({
				limits: [
					{ kind: "session", percent: 3 },
					{ kind: "weekly_all", percent: 1 },
				],
			}),
		});
		const select = () => selectAccount([held], { now: state.now }).name;
		expect(select).toThrow(AllAccountsBlockedError);

		await poller.pollOnce();
		expect(select()).toBe(NAME);

		state.now += 2 * HOUR_MS;
		state.access = { tokenExpired: true };
		await poller.pollOnce();

		const shown = subscriptionLimits.snapshot().find((limits) => limits.account === NAME);
		expect(shown?.error).toBe(TOKEN_EXPIRED);
		expect(select()).toBe(NAME);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
