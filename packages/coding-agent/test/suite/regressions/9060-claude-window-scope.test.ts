import { describe, expect, it } from "vitest";
import { selectAccount } from "../../../src/core/extensions/builtin/anthropic-subscription/affinity.ts";
import { usageLimitBlockMs } from "../../../src/core/extensions/builtin/anthropic-subscription/usage-limit-block.ts";
import { SubscriptionLimitStore, subscriptionLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import { claudeWindowsFromSdkEvent } from "../../../src/core/subscription-limits/limit-windows.ts";
import { accountsWithCapacity } from "../../../src/core/subscription-limits/usage-capacity.ts";
import { claudeWindowsFromUsage } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import { cliSlot } from "../../support/claude-cli-test-slots.ts";

const PROVIDER = "anthropic-subscription";
const NOW = Date.UTC(2026, 11, 20, 4);
const HOUR = 3_600_000;
const RESET = NOW + 6 * 24 * HOUR;
const FABLE = { utilization: 100, resets_at: new Date(RESET).toISOString() };
const SCOPED = claudeWindowsFromUsage({ seven_day_fable: FABLE });
const ACCOUNT = { utilization: 100, resets_at: new Date(NOW + HOUR).toISOString() };

describe("a weekly model window is not an account signal (#9060)", () => {
	it("keeps the top-level Fable reading over its nested value without inventing an overage model", () => {
		const windows = claudeWindowsFromSdkEvent({
			type: "rate_limit_event",
			rate_limit_info: {
				rateLimitType: "seven_day_fable",
				utilization: 1,
				resetsAt: RESET / 1000,
				unifiedWindows: {
					seven_day_fable: { utilization: 0.7 },
					seven_day_overage_included: { utilization: 1 },
					seven_day_haiku: { utilization: 0.2 },
				},
			},
		});
		expect(windows).toEqual([
			...SCOPED,
			{ id: "claude:7d_haiku", label: "7d haiku", usedPercent: 20, windowMinutes: 10080 },
		]);
	});

	it("does not lend a model reset to an account, with or without a spent session window", () => {
		const mixed = claudeWindowsFromUsage({ five_hour: ACCOUNT, seven_day_fable: FABLE });
		subscriptionLimits.record(PROVIDER, "mixed-reset", mixed, new Date(NOW));
		subscriptionLimits.record(PROVIDER, "model-reset", SCOPED, new Date(NOW));
		const text = "Claude AI usage limit reached";
		expect([usageLimitBlockMs(text, "mixed-reset", NOW), usageLimitBlockMs(text, "model-reset", NOW)]).toEqual([
			HOUR,
			undefined,
		]);
	});

	it("does not treat an unfamiliar weekly_scoped model as an account limit", () => {
		const windows = claudeWindowsFromUsage({
			limits: [
				{
					kind: "weekly_scoped",
					scope: { model: { display_name: "New family" } },
					percent: 100,
					resets_at: FABLE.resets_at,
				},
			],
		});
		expect(windows.map((window) => window.id)).toEqual(["claude:7d_new_family"]);
		subscriptionLimits.record(PROVIDER, "unfamiliar", windows, new Date(NOW));
		expect(usageLimitBlockMs("Claude AI usage limit reached", "unfamiliar", NOW)).toBeUndefined();
	});

	it("requires a newer positive account observation, not an unspent model or a stale reading", () => {
		const store = new SubscriptionLimitStore();
		const free = { ...ACCOUNT, utilization: 20 };
		store.record(
			PROVIDER,
			"account-free",
			claudeWindowsFromUsage({ five_hour: free, seven_day_fable: FABLE }),
			new Date(NOW),
		);
		store.record(PROVIDER, "model-free", claudeWindowsFromUsage({ seven_day_fable: free }), new Date(NOW));
		store.record(PROVIDER, "old-free", claudeWindowsFromUsage({ five_hour: free }), new Date(NOW - 100));
		store.record(PROVIDER, "old-free", claudeWindowsFromUsage({ seven_day_fable: free }), new Date(NOW));
		expect(accountsWithCapacity(store.snapshot(), PROVIDER, NOW - 10, NOW)).toEqual(["account-free"]);
	});

	it("mirrors the new weekly row but keeps the previous account timestamp and poll failure", () => {
		const store = new SubscriptionLimitStore();
		const mirror = new SubscriptionLimitStore();
		store.subscribeMirror((reading) => mirror.adopt(reading));
		const old = new Date(NOW - 100);
		const shared = claudeWindowsFromUsage({ five_hour: ACCOUNT });
		store.report(PROVIDER, "mirror", { windows: shared, reportedAt: old });
		store.report(PROVIDER, "mirror", { error: "unavailable", reportedAt: new Date(NOW - 10) });
		store.record(PROVIDER, "mirror", SCOPED, new Date(NOW));
		expect(mirror.snapshot()).toEqual(store.snapshot());
		expect(mirror.snapshot()[0]).toMatchObject({
			reportedAt: old.toISOString(),
			error: "unavailable",
			windows: [...shared, ...SCOPED],
		});
		store.report(PROVIDER, "mirror", { windows: shared, reportedAt: new Date(NOW + 1) });
		expect(mirror.snapshot()[0]?.error).toBeUndefined();
	});

	it("prefers a spare only for the requested model family, including a versioned model id", () => {
		const slots = [cliSlot("scoped-headroom"), cliSlot("spare-headroom")];
		subscriptionLimits.record(PROVIDER, "scoped-headroom", SCOPED, new Date(NOW));
		const choose = (model?: string) => selectAccount(slots, { now: NOW, model, accountStrategy: "fill-first" }).name;
		expect([choose("claude-opus-5-5"), choose("claude-fable-5-2"), choose()]).toEqual([
			"scoped-headroom",
			"spare-headroom",
			"scoped-headroom",
		]);
	});
});
