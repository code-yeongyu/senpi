import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PromptOptions } from "../../../src/core/agent-session.ts";
import { subscriptionLimits } from "../../../src/core/subscription-limits/limit-store.ts";
import { codexUsage } from "../../../src/core/subscription-limits/usage-endpoints.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#6536: a Claude subscription limit states its reset ("resets in 2 hours"), so the session holds the provider
// until then and a person's turn does not re-ask (senpi#5568 re-asks only a guessed hold). The user then resets the
// account's usage early. Usage the provider reports after the hold began, under every limit, must release it.
// The limit store is process-wide: each case runs at a later epoch than the one before, so an earlier case's
// reading is always older than a later case's hold.
const PROVIDER = "anthropic-subscription";
const HOUR = 60 * 60_000;
const SESSION_LIMIT = "You've hit your session limit · resets in 2 hours";

function reportUsage(account: string, usedPercent: number, at: number): void {
	subscriptionLimits.report(PROVIDER, account, {
		windows: [
			{ id: "claude:5h", label: "5h", windowMinutes: 300, usedPercent, resetsAt: new Date(at + HOUR).toISOString() },
		],
		reportedAt: new Date(at),
	});
}

describe("a held Claude subscription serves again once its usage shows the limit was reset early (senpi#6536)", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.useRealTimers();
	});

	async function heldSession(epoch: number): Promise<Harness> {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(epoch);
		const harness = await createHarness({
			provider: PROVIDER,
			fallbackNow: () => Date.now(),
			fallbackWallNow: () => Date.now(),
			settings: { retry: { enabled: true, maxRetries: 0 }, compaction: { enabled: false } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: SESSION_LIMIT })]);
		await harness.session.prompt("first");
		expect(harness.faux.getCallLog()).toHaveLength(1);
		vi.setSystemTime(epoch + 10 * 60_000);
		return harness;
	}

	it.each<{ name: string; epoch: number; options: PromptOptions }>([
		{ name: "a person's turn", epoch: Date.UTC(2026, 10, 12, 1), options: {} },
		{ name: "an automated turn", epoch: Date.UTC(2026, 10, 12, 2), options: { source: "extension" } },
	])("$name runs once newer usage is under every limit", async ({ epoch, options }) => {
		const harness = await heldSession(epoch);
		reportUsage(`reset-${epoch}`, 0, Date.now());
		harness.setResponses([fauxAssistantMessage("served after the early reset")]);

		await harness.session.prompt("continue", options);

		expect(harness.faux.getCallLog()).toHaveLength(2);
		expect(harness.session.messages.at(-1)).toMatchObject({
			content: [expect.objectContaining({ text: "served after the early reset" })],
		});
	});

	it.each<{ name: string; epoch: number; usedPercent: number; readAgo: number }>([
		{
			name: "no reading newer than the hold",
			epoch: Date.UTC(2026, 10, 12, 3),
			usedPercent: 0,
			readAgo: 20 * 60_000,
		},
		{ name: "a newer reading still at the limit", epoch: Date.UTC(2026, 10, 12, 4), usedPercent: 100, readAgo: 0 },
	])("keeps the hold with $name, and sends nothing", async ({ epoch, usedPercent, readAgo }) => {
		const harness = await heldSession(epoch);
		reportUsage(`held-${epoch}`, usedPercent, Date.now() - readAgo);

		const refusal = harness.session.prompt("continue");

		await expect(refusal).rejects.toMatchObject({ name: "AccountUsageLimitError" });
		expect(harness.faux.getCallLog()).toHaveLength(1);
	});
});

// #9180: a new poll can show funded overage even though the plan percentage never drops.
it("admits the next ChatGPT turn only after fresh evidence of usable plan credits", async () => {
	const provider = "chatgpt-subscription";
	let now = Date.now();
	const harness = await createHarness({
		provider,
		fallbackNow: () => now,
		fallbackWallNow: () => now,
		settings: { retry: { enabled: true, maxRetries: 0 }, compaction: { enabled: false } },
	});
	try {
		const report = (credits: object, spend_control?: object) => {
			const usage = codexUsage({
				rate_limit: {
					limit_reached: true,
					allowed: false,
					primary_window: { used_percent: 100, reset_at: (now + HOUR) / 1000 },
				},
				credits,
				spend_control,
			});
			subscriptionLimits.report(provider, "default", { ...usage, reportedAt: new Date(now) });
		};
		report({ has_credits: true });
		now += 1000;
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "You have hit your ChatGPT usage limit. Try again in ~60 min.",
			}),
		]);
		await harness.session.prompt("first");
		const held = async () =>
			expect(harness.session.prompt("continue")).rejects.toMatchObject({ name: "AccountUsageLimitError" });
		await held();
		now += 60_000;
		report({ balance: "80" });
		await held();
		now += 60_000;
		report({ has_credits: true, overage_limit_reached: true });
		await held();
		now += 60_000;
		report({ has_credits: true }, { individual_limit: { remaining: 0 } });
		await held();
		now += 60_000;
		report({ unlimited: true });
		harness.setResponses([fauxAssistantMessage("served")]);
		await harness.session.prompt("continue");
		expect(harness.faux.getCallLog()).toHaveLength(2);
		expect(harness.session.messages.at(-1)).toMatchObject({ content: [expect.objectContaining({ text: "served" })] });
	} finally {
		await harness.cleanup();
	}
});
