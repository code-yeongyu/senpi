// A forced usage refresh (a person's turn on a held provider) must not be swallowed by a poll pass that is
// already running: it waits for that pass and then runs one of its own, so the caller reads the store after a
// pass it asked for.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";
import type { PollAccount } from "../../../src/core/subscription-limits/usage-accounts.ts";
import { usageKey, writeUsageCache } from "../../../src/core/subscription-limits/usage-cache.ts";
import { CLAUDE_USAGE_URL } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import { UsagePoller } from "../../../src/core/subscription-limits/usage-poller.ts";

const ANTHROPIC = "anthropic-subscription";
const CHATGPT = "chatgpt-subscription";
const NOW = 1_800_000_000_000;

const CLAUDE_PAYLOAD = { limits: [{ kind: "session", percent: 41, resets_at: "2026-10-19T09:00:00Z" }] };
const CODEX_PAYLOAD = {
	plan_type: "pro",
	rate_limit: { primary_window: { used_percent: 7, limit_window_seconds: 18_000, reset_at: 1_792_400_000 } },
};

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "senpi-usage-refresh-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function account(provider: PollAccount["provider"], name: string): PollAccount {
	return { provider, account: name, access: async () => ({ access: "x".repeat(48) }) };
}

describe("a forced usage refresh during a running pass", () => {
	it("waits for the pass under way and then reads the provider whose reading is old", async () => {
		const store = new SubscriptionLimitStore();
		const cachePath = join(dir, "subscription-usage.json");
		// The turn's provider has an old good reading whose schedule is still ahead: only a refresh makes it due.
		writeUsageCache(cachePath, {
			accounts: {
				[usageKey(ANTHROPIC, "claude")]: {
					windows: [{ id: "claude:5h", label: "5h", usedPercent: 99 }],
					updatedAt: NOW - 120_000,
					nextAt: NOW + 180_000,
				},
			},
			fetching: {},
		});
		const held = Promise.withResolvers<void>();
		const fetchStarted = Promise.withResolvers<void>();
		const requests: string[] = [];
		const poller = new UsagePoller({
			store,
			cachePath,
			now: () => NOW,
			listAccounts: async () => [account(CHATGPT, "codex"), account(ANTHROPIC, "claude")],
			fetch: async (url) => {
				requests.push(url);
				if (url === CLAUDE_USAGE_URL) return CLAUDE_PAYLOAD;
				fetchStarted.resolve();
				await held.promise;
				return CODEX_PAYLOAD;
			},
		});

		const tick = poller.pollOnce();
		const refresh = poller.pollOnce(undefined, { provider: ANTHROPIC });
		await fetchStarted.promise;
		let settled = false;
		void refresh.then(() => {
			settled = true;
		});
		await Promise.resolve();
		// The refresh must not report done while the pass it overlaps is still fetching, and must not have asked yet.
		expect(settled).toBe(false);
		expect(requests.filter((url) => url === CLAUDE_USAGE_URL)).toHaveLength(0);

		held.resolve();
		await Promise.all([tick, refresh]);

		expect(requests).toContain(CLAUDE_USAGE_URL);
		expect(store.snapshot().find((record) => record.provider === ANTHROPIC)?.windows[0]?.usedPercent).toBe(41);
	});
});
