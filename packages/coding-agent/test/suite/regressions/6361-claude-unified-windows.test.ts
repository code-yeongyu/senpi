/**
 * senpi#6361: the Claude CLI bundled with the Agent SDK sets the top-level `utilization` of a
 * `rate_limit_event` only when a window nears its limit. On an ordinary turn the Session and Weekly
 * readings travel only in `rate_limit_info.unifiedWindows` (a 0-1 fraction that passes 1 over the cap,
 * and an epoch-second reset), so a turn through the engine reported no Claude window at all.
 */
import { describe, expect, it } from "vitest";
import { claudeWindowsFromSdkEvent } from "../../../src/core/subscription-limits/limit-windows.ts";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";

// Shaped like the bundled CLI's plain "allowed" event on an ordinary turn (recorded shape, no live call).
const ordinaryTurnEvent = {
	type: "rate_limit_event",
	rate_limit_info: {
		status: "allowed",
		resetsAt: 1_784_000_000,
		rateLimitType: "five_hour",
		isUsingOverage: false,
		unifiedWindows: {
			five_hour: { utilization: 0.25, resetsAt: 1_784_000_000 },
			seven_day: { utilization: 1.04, resetsAt: 1_784_400_000 },
			seven_day_overage_included: { utilization: 0.4, resetsAt: 1_784_400_000 },
		},
	},
};

describe("Claude windows from unifiedWindows (senpi#6361)", () => {
	it("reads Session and Weekly from a plain allowed event and keeps a reading past the cap", () => {
		expect(claudeWindowsFromSdkEvent(ordinaryTurnEvent)).toEqual([
			{
				id: "claude:5h",
				label: "5h",
				windowMinutes: 300,
				usedPercent: 25,
				resetsAt: "2026-07-14T03:33:20.000Z",
			},
			{
				id: "claude:7d",
				label: "7d",
				windowMinutes: 10080,
				usedPercent: 104,
				resetsAt: "2026-07-18T18:40:00.000Z",
			},
		]);
	});

	it("lets the top-level reading win for its own window", () => {
		const event = {
			type: "rate_limit_event",
			rate_limit_info: {
				rateLimitType: "five_hour",
				utilization: 0.91,
				resetsAt: 1_784_000_000,
				unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 1_783_000_000 } },
			},
		};
		expect(claudeWindowsFromSdkEvent(event)).toEqual([
			{ id: "claude:5h", label: "5h", windowMinutes: 300, usedPercent: 91, resetsAt: "2026-07-14T03:33:20.000Z" },
		]);
	});

	it("an ordinary turn fills the account's Session and Weekly rows in the limit store", () => {
		const store = new SubscriptionLimitStore();
		store.record("anthropic-subscription", "team", claudeWindowsFromSdkEvent(ordinaryTurnEvent));
		expect(store.snapshot().map(({ account, windows }) => [account, windows.map((window) => window.id)])).toEqual([
			["team", ["claude:5h", "claude:7d"]],
		]);
	});

	it("ignores malformed entries and still reports nothing for an event without readings", () => {
		const event = {
			type: "rate_limit_event",
			rate_limit_info: {
				status: "allowed",
				unifiedWindows: {
					five_hour: { utilization: "0.2" },
					seven_day: null,
					unknown_window: { utilization: 0.3 },
				},
			},
		};
		expect(claudeWindowsFromSdkEvent(event)).toEqual([]);
	});
});
