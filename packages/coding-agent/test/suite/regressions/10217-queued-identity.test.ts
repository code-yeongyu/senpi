import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { createHarness, getUserTexts } from "../harness.ts";

// senpi#10217
it.each(["steer", "followUp"] as const)("removes a delivered %s after its text changes", async (mode) => {
	// given a waiting message with no client id
	const value = "synthetic-queued-value";
	const h = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerSecretResolver({ prefix: "test://code/", resolve: async () => ({ ok: true, value }) });
			},
		],
	});
	try {
		const { session } = h;
		h.setResponses([fauxAssistantMessage("ready"), fauxAssistantMessage("ok")]);
		await session.prompt("seed");
		await session[mode]("note " + value);
		const [queued] = session.getQueuedInputs();
		expect(queued.clientMessageId).toBeUndefined();

		// when the value is filled before delivery
		const ctx = h.getExtensionRunner().createContext();
		expect(await ctx.resolveSecretForFill?.({ ref: "test://code/1", origin: "https://example.com" })).toMatchObject({
			ok: true,
		});
		await session.agent.continue();
		await session.waitForIdle();

		// then the message arrived once and both queue views agree
		expect(getUserTexts(h)).toEqual(["seed", "note [secret]"]);
		expect(session.getQueuedInputs()).toEqual([]);
		expect(session.getSteeringMessages()).toEqual([]);
		expect(session.getFollowUpMessages()).toEqual([]);
		expect(session.dequeueQueuedInput(queued.queuedId)).toBe("already_delivered");
	} finally {
		h.cleanup();
	}
});

it("keeps a follow-up when a different message with the same words starts", async () => {
	// given two independently admitted messages
	const h = await createHarness();
	try {
		const { session } = h;
		h.setResponses([fauxAssistantMessage("ready"), fauxAssistantMessage("ok"), fauxAssistantMessage("done")]);
		await session.prompt("seed");
		await session.followUp("same words");
		const [queued] = session.getQueuedInputs();
		session.agent.steer({ role: "user", content: "same words", timestamp: Date.now() });
		const pending: string[][] = [];
		session.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "user")
				pending.push(session.getQueuedInputs().map((input) => input.queuedId));
		});

		// when steering reaches the agent first
		await session.agent.continue();
		await session.waitForIdle();

		// then only the follow-up's own delivery removes it
		expect(pending).toEqual([[queued.queuedId], []]);
		expect(session.getFollowUpMessages()).toEqual([]);
	} finally {
		h.cleanup();
	}
});
