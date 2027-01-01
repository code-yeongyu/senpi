// A turn reports only the account windows (5h, 7d). A polled reading that is older than the last turn, because a sibling
// process took it or a turn ended during the request, still holds the newest word on the account's model limits.
import { expect, it } from "vitest";
import { SubscriptionLimitStore } from "../../../src/core/subscription-limits/limit-store.ts";

const PROVIDER = "anthropic-subscription";
const at = (second: number) => new Date(1_800_000_000_000 + second * 1000);
const window = (label: string, usedPercent: number) => ({
	id: `claude:${label.replace(" ", "_")}`,
	label,
	usedPercent,
});
const shares = (store: SubscriptionLimitStore) =>
	Object.fromEntries((store.snapshot()[0]?.windows ?? []).map(({ label, usedPercent }) => [label, usedPercent]));

it("takes the model limits of a polled reading older than the last turn, and keeps the turn's own windows", () => {
	const store = new SubscriptionLimitStore();
	store.record(PROVIDER, "my", [window("5h", 12), window("7d", 55)], at(10));

	store.report(PROVIDER, "my", {
		windows: [window("5h", 10), window("7d", 54), window("7d fable", 30)],
		reportedAt: at(5),
	});

	expect(shares(store)).toEqual({ "5h": 12, "7d": 55, "7d fable": 30 });
	expect(store.snapshot()[0]?.reportedAt).toBe(at(10).toISOString());
});

it("keeps the model limits current while every polled reading arrives behind a turn", () => {
	const store = new SubscriptionLimitStore();
	store.report(PROVIDER, "my", {
		windows: [window("5h", 1), window("7d", 2), window("7d fable", 3)],
		reportedAt: at(0),
	});
	store.record(PROVIDER, "my", [window("5h", 20), window("7d", 60)], at(310));

	store.report(PROVIDER, "my", {
		windows: [window("5h", 19), window("7d", 59), window("7d fable", 44)],
		reportedAt: at(300),
	});

	expect(shares(store)).toEqual({ "5h": 20, "7d": 60, "7d fable": 44 });
});

it("still ignores a polled reading older than the reading held", () => {
	const store = new SubscriptionLimitStore();
	store.report(PROVIDER, "my", { windows: [window("5h", 9), window("7d fable", 8)], reportedAt: at(300) });

	store.report(PROVIDER, "my", { windows: [window("5h", 1), window("7d fable", 2)], reportedAt: at(0) });

	expect(shares(store)).toEqual({ "5h": 9, "7d fable": 8 });
});

it("never takes an account window from it, which would pass for as new as the turn", () => {
	const store = new SubscriptionLimitStore();
	store.record(PROVIDER, "my", [window("5h", 12)], at(10));

	store.report(PROVIDER, "my", { windows: [window("7d", 50), window("7d fable", 30)], reportedAt: at(5) });

	expect(shares(store)).toEqual({ "5h": 12, "7d fable": 30 });
});

it("leaves a model limit another isolate's turn reported since, and still renews the one it did not touch", () => {
	const store = new SubscriptionLimitStore();
	store.report(PROVIDER, "my", {
		windows: [window("5h", 1), window("7d fable", 30), window("7d sonnet", 10)],
		reportedAt: at(0),
	});
	const [held] = store.mirrorSnapshot();
	if (held === undefined) throw new Error("the store holds no record");
	store.adopt({
		...held,
		windows: [window("5h", 20), window("7d fable", 100), window("7d sonnet", 10)],
		reportedAt: at(310).toISOString(),
	});

	store.report(PROVIDER, "my", {
		windows: [window("5h", 19), window("7d fable", 44), window("7d sonnet", 15)],
		reportedAt: at(300),
	});

	expect(shares(store)).toEqual({ "5h": 20, "7d fable": 100, "7d sonnet": 15 });
});
