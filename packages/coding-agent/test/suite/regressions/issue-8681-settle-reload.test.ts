import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createHarness, getAssistantTexts } from "../harness.ts";

// #8681: a pending config reload used to retire the runner before the last observer closed the turn.
it("keeps settle observers live after a provider error and admits the next input", async () => {
	const closed: string[] = [];
	let nested: { cancelled: boolean } | undefined;
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(pi) => {
				pi.on("agent_settled", async () => {
					if (!nested) nested = await harness.session.reload();
				});
			},
			(pi) => {
				pi.on("agent_settled", (_event, ctx) => {
					closed.push(ctx.sessionManager.getSessionId());
				});
			},
		],
	});
	try {
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "request refused" }),
			fauxAssistantMessage("second reply"),
		]);
		const session = harness.session;
		await session.prompt("first");
		await session.waitForIdle();
		expect(closed).toEqual([session.sessionId]);
		expect(nested?.cancelled).toBe(true);
		await session.prompt("second", { streamingBehavior: "steer" });
		await session.waitForIdle();
		expect(getAssistantTexts(harness).at(-1)).toBe("second reply");
		expect(harness.eventsOfType("agent_idle")).toHaveLength(2);
		expect(session.pendingMessageCount).toBe(0);
		expect(await session.reload()).toEqual({ cancelled: false });
	} finally {
		harness.cleanup();
	}
});
