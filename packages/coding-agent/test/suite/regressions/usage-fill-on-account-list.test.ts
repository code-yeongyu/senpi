// A person who runs /claude-account sees usage, or why there is none, instead of waiting out the next scheduled look.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatClaudeAccountList } from "../../../src/core/extensions/builtin/anthropic-subscription/account-list.ts";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";
import type { AccessResult } from "../../../src/core/subscription-limits/usage-accounts.ts";
import { usageKey, writeUsageCache } from "../../../src/core/subscription-limits/usage-cache.ts";
import { UsagePoller } from "../../../src/core/subscription-limits/usage-poller.ts";
import { cliSlot } from "../../support/claude-cli-test-slots.ts";

const PROVIDER = "anthropic-subscription";
const KEY = usageKey(PROVIDER, "my");
const NOW = 1_800_000_000_000;
const LIVE: AccessResult = { access: "dummy-access" };

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "senpi-usage-fill-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(first: AccessResult) {
	const state = { now: NOW, access: first, looks: 0, requests: 0, answer: Promise.resolve() };
	const store = new SubscriptionLimitStore();
	const cachePath = join(dir, "subscription-usage.json");
	const poller = new UsagePoller({
		store,
		cachePath,
		now: () => state.now,
		listAccounts: async () => [
			{
				provider: PROVIDER,
				account: "my",
				access: async () => {
					state.looks++;
					return state.access;
				},
			},
		],
		fetch: async () => {
			state.requests++;
			await state.answer;
			return { limits: [{ kind: "session", percent: 41 }] };
		},
	});
	return { state, store, cachePath, poller };
}

describe("filling the account list on demand", () => {
	it("asks at once for an account whose token was renewed after the last look", async () => {
		const { state, store, poller } = setup({ tokenExpired: true });
		await poller.pollOnce();
		state.access = LIVE;
		state.now = NOW + 20_000;

		expect(await poller.fill(PROVIDER)).toBe(true);

		expect(store.snapshot()[0]).toMatchObject({ windows: [{ usedPercent: 41 }] });
		expect(store.snapshot()[0]?.error).toBeUndefined();
	});

	it("looks at a blank account at most every ten seconds, and leaves one with a fresh reading alone", async () => {
		const { state, poller } = setup({ tokenExpired: true });
		await poller.pollOnce();
		state.now = NOW + 9_999;
		await poller.fill(PROVIDER);
		expect(state.looks).toBe(1);

		state.access = LIVE;
		state.now = NOW + 10_000;
		await poller.fill(PROVIDER);
		state.now += 100_000;
		await poller.fill(PROVIDER);

		expect(state).toMatchObject({ looks: 2, requests: 1 });
	});

	it.each([
		["a blank", { windows: [], pending: true as const }],
		["a blank without the pending mark", { windows: [], updatedAt: NOW - 60_000 }],
		["an old reading", { windows: [{ id: "claude:5h", label: "5h", usedPercent: 7 }] }],
	])("asks about %s that an older version postponed without asking", async (_name, kept) => {
		const { state, store, cachePath, poller } = setup(LIVE);
		// A version that cannot read the Keychain keeps what is there and moves only the next look.
		const postponed = { updatedAt: NOW - 900_000, nextAt: NOW + 200_000, ...kept };
		writeUsageCache(cachePath, { accounts: { [KEY]: postponed }, fetching: {} });

		await poller.fill(PROVIDER);

		expect(state.requests).toBe(1);
		expect(store.snapshot()[0]).toMatchObject({ windows: [{ usedPercent: 41 }] });
	});

	it("leaves a refused account to its backoff", async () => {
		const { state, cachePath, poller } = setup(LIVE);
		const refused = { windows: [], error: "rate limited", updatedAt: NOW - 900_000, nextAt: NOW + 200_000 };
		writeUsageCache(cachePath, { accounts: { [KEY]: refused }, fetching: {} });

		await poller.fill(PROVIDER);

		expect(state.requests).toBe(0);
	});

	it("does not read an unreadable Keychain item again", async () => {
		const { state, poller } = setup({ keychainUnreadable: true });
		await poller.pollOnce();
		state.now = NOW + 60_000;
		await poller.fill(PROVIDER);

		expect(state.looks).toBe(1);
	});

	it("joins a pass that is already asking", async () => {
		const { state, store, poller } = setup(LIVE);
		const gate = Promise.withResolvers<void>();
		state.answer = gate.promise;
		const pass = poller.pollOnce();
		const filled = poller.fill(PROVIDER);
		gate.resolve();

		expect(await filled).toBe(true);
		expect(store.snapshot()).toHaveLength(1);
		expect(state.requests).toBe(1);
		await pass;
	});

	it("says it is not done while a sibling process is asking", async () => {
		const { state, cachePath, poller } = setup(LIVE);
		writeUsageCache(cachePath, { accounts: {}, fetching: { [KEY]: { claimedAt: NOW, token: "sibling" } } });

		expect(await poller.fill(PROVIDER)).toBe(false);
		expect(state.requests).toBe(0);
	});

	it("shows an account still being checked as such", () => {
		const list = (blankLimits?: string) =>
			formatClaudeAccountList({
				accounts: [cliSlot("claude-fill-blank")],
				pinned: undefined,
				pinSource: "stored",
				affinityPick: undefined,
				affinityError: undefined,
				now: NOW,
				...(blankLimits === undefined ? {} : { blankLimits }),
			});

		expect(list("checking now")).toMatch(/limits +checking now/);
		expect(list()).toMatch(/limits +not reported yet/);
	});
});
