import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createHarness } from "../harness.ts";

it.each([
	{ reason: "incomplete.reasoning_deadline_exceeded", expected: ["primary"] },
	{ reason: "failed", expected: ["primary", "backup"] },
])("respects the turn deadline without disabling normal fallback: $reason", async ({ reason, expected }) => {
	const harness = await createHarness({
		models: [{ id: "primary" }, { id: "backup" }],
		settings: {
			retry: { enabled: true, maxRetries: 0, fallbackChains: { "faux/primary": ["faux/backup"] } },
		},
	});
	try {
		harness.setResponses([
			{
				...fauxAssistantMessage("", { stopReason: "error", errorMessage: "Response incomplete" }),
				rawStopReason: reason,
			},
			fauxAssistantMessage("backup response"),
		]);
		await harness.session.prompt("Check the schedule");
		await harness.session.waitForIdle();
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(expected);
	} finally {
		harness.cleanup();
	}
});
