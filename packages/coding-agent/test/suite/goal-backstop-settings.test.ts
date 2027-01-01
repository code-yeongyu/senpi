import { describe, expect, it } from "vitest";
import {
	GOAL_MONITOR_BACKSTOP_DEFAULT_DELAY_MS,
	resolveGoalMonitorContinuationDelayMs,
} from "../../src/core/extensions/builtin/goal/cache-warm.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

describe("promptCache.goalBackstopMaxSeconds resolution", () => {
	it("reports an unset period as unset, and the goal then re-checks after its own default", () => {
		const configured = SettingsManager.inMemory().getPromptCacheGoalBackstopMaxSeconds();
		expect(configured).toBeUndefined();
		expect(resolveGoalMonitorContinuationDelayMs(configured)).toBe(GOAL_MONITOR_BACKSTOP_DEFAULT_DELAY_MS);
	});

	it("tells a period the user set from an unset one, also when it equals the default", () => {
		const manager = SettingsManager.inMemory({ promptCache: { goalBackstopMaxSeconds: 270 } });
		expect(manager.getPromptCacheGoalBackstopMaxSeconds()).toBe(270);
	});

	it("honors a configured ceiling such as the opt-in long backstop", () => {
		const manager = SettingsManager.inMemory({ promptCache: { goalBackstopMaxSeconds: 3570 } });
		expect(manager.getPromptCacheGoalBackstopMaxSeconds()).toBe(3570);
	});
});
