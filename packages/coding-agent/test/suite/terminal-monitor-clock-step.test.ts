import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorNotifier } from "../../src/core/extensions/builtin/terminal/monitor-notify.ts";
import { line } from "./terminal-monitor-notify-harness.ts";

const HOUR_MS = 3_600_000;

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it.each([
	["back", -HOUR_MS],
	["forward and back again", 0],
])("a paced monitor still wakes the session after the wall clock went one hour %s", async (_name, step) => {
	const sent: string[] = [];
	const notifier = new MonitorNotifier({
		sendMessage: (message) => sent.push(String(message.content)),
		getContext: () => ({ mode: "tui", model: { id: "mock", api: "openai-completions" } }) as never,
		getMode: () => "wake",
		getSettings: () => ({
			coalesceWindowMs: 2000,
			rateLimitMs: 5000,
			maxLinesPerInjection: 50,
			maxCharsPerInjection: 4096,
			wakeBudget: 5,
			wakesPerHour: 12,
		}),
		wakesPerHour: () => 12,
	});
	const wake = async (text: string) => {
		notifier.notifyEvent(line("bash_watch", "watch", text));
		await vi.advanceTimersByTimeAsync(10_000);
	};
	await wake("before");
	if (step === 0) {
		vi.setSystemTime(Date.now() + HOUR_MS);
		await wake("ahead");
		vi.setSystemTime(Date.now() - HOUR_MS);
	} else vi.setSystemTime(Date.now() + step);
	const before = sent.length;

	await wake("after the step");

	expect(sent.slice(before)).toEqual([expect.stringContaining("after the step")]);
	notifier.dispose();
});
