import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import todotoolsExtension from "../../src/core/extensions/builtin/todotools/index.ts";
import { cleanupGoalMonitorTempDirs } from "./goal-monitor-test-harness.ts";
import { createHarness, getAssistantTexts, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	await cleanupGoalMonitorTempDirs();
});

describe("a goal the model declared blocked", () => {
	it("says so once and asks the model for nothing more, although todos are open", async () => {
		const harness = await createHarness({
			extensionFactories: [todotoolsExtension, goalExtension],
			fileSettings: true,
			settings: { todo: { firstTurnPlan: "off" } },
		});
		harnesses.push(harness);
		const runner = harness.getExtensionRunner();
		runner.setUIContext(runner.getUIContext(), "tui");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("create_goal", { objective: "Ship it" }),
					fauxToolCall("todo", { op: "init", list: [{ phase: "Build", items: ["Write the parser", "Wire it"] }] }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("update_goal", { status: "blocked", reason: "needs a key" })], {
				stopReason: "toolUse",
			}),
			...Array.from({ length: 4 }, () => fauxAssistantMessage("Blocked: I need the key.")),
		]);

		await harness.session.prompt("ship it");

		expect(getAssistantTexts(harness).filter((text) => text !== "")).toEqual(["Blocked: I need the key."]);
		expect(harness.faux.state.callCount).toBe(3);
	});
});
