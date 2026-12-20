import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { getMessageText, type Harness } from "../harness.ts";
import { createBoundLifecycleHarness, runToAgentIdle } from "../lifecycle-test-harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0).reverse()) harness.cleanup();
});

it("persists hidden environment context before a recovered ticketed delivery", async () => {
	const harness = await createBoundLifecycleHarness({ environmentContext: true, persistSession: true });
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("done")]);
	const source = harness.session.workObligations.open("task:test", "children");
	const ticket = source.transfer("omo-wake-queue:test").ticket();

	await runToAgentIdle(harness, () =>
		harness.session.sendCustomMessage(
			{ customType: "senpi-task.completion", content: "delivery", display: false },
			{ triggerTurn: true, ticket },
		),
	);

	const entries = await harness.sessionManager.getEntries();
	const customTypes = entries.filter((entry) => entry.type === "custom_message").map((entry) => entry.customType);
	expect(customTypes.slice(-2)).toEqual(["environment-context", "senpi-task.completion"]);

	const providerText = (harness.faux.getCallLog()[0]?.context.messages ?? []).map(getMessageText).join("\n");
	expect(providerText).toContain("<environment_context>");
	expect(providerText).toContain("delivery");

	const sessionFile = harness.sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("persisted harness has no session file");
	const reopened = await SessionManager.open(sessionFile).buildSessionContext();
	const reopenedTypes = reopened.messages
		.filter((message) => message.role === "custom")
		.map((message) => message.customType);
	expect(reopenedTypes.slice(-2)).toEqual(["environment-context", "senpi-task.completion"]);
});
