/**
 * A peer's message whose turn fails before any server answered gets its turn once more (senpi#10150): its sender was
 * told that it arrived, and nobody else sends it again.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

let harness: Harness;

afterEach(() => harness.cleanup());

const failsAtOnce = (): never => {
	throw new Error("Provider scope is closed");
};

async function deliver(
	responses: Parameters<Harness["setResponses"]>[0],
	retry: { enabled: boolean; maxRetries?: number } = { enabled: true },
): Promise<void> {
	harness = await createHarness({ persistSession: true, settings: { retry } });
	harness.setResponses(responses);
	const answer = harness.session.externalAdmission.admit({
		delivery_id: "peer-1",
		text: "from a peer",
		deliverAs: "followUp",
		whenIdle: "start",
	});
	expect(answer).toMatchObject({ kind: "started" });
	await harness.session.waitForSettledSessionWork();
}

/** The conversation as the next request would carry it. */
const conversation = () => harness.session.agent.state.messages.map((message) => getMessageText(message));

it("its turn runs again, once, and the message stands in the conversation once", async () => {
	await deliver([failsAtOnce, fauxAssistantMessage("answered")]);

	expect(harness.faux.getCallLog()).toHaveLength(2);
	expect(conversation()).toEqual(["from a peer", "answered"]);
	expect(harness.eventsOfType("agent_end").map(({ willRetry }) => willRetry)).toEqual([true, false]);
});

it("a second failure stands", async () => {
	await deliver([failsAtOnce, failsAtOnce, fauxAssistantMessage("must not be asked for")]);

	expect(harness.faux.getCallLog()).toHaveLength(2);
	expect(harness.session.isIdle).toBe(true);
	expect(harness.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
});

it("a failure that a server answered with isn't asked for again", async () => {
	const refused = (): never => {
		throw new Error("403 this model isn't for you");
	};
	await deliver([refused, fauxAssistantMessage("must not be asked for")]);

	expect(harness.faux.getCallLog()).toHaveLength(1);
});

it("without retries the failure stays in the conversation and in the session", async () => {
	await deliver([failsAtOnce, fauxAssistantMessage("must not be asked for")], { enabled: false });

	expect(harness.faux.getCallLog()).toHaveLength(1);
	expect(harness.eventsOfType("agent_end").map(({ willRetry }) => willRetry)).toEqual([false]);
	const failure = { role: "assistant", stopReason: "error", errorMessage: "Provider scope is closed" };
	expect(harness.session.agent.state.messages.at(-1)).toMatchObject(failure);
	expect((await harness.sessionManager.buildSessionContext()).messages.at(-1)).toMatchObject(failure);
});

it("with no attempts left to a turn its error still ends the conversation", async () => {
	await deliver([failsAtOnce, failsAtOnce, fauxAssistantMessage("must not be asked for")], {
		enabled: true,
		maxRetries: 0,
	});

	expect(harness.session.isIdle).toBe(true);
	expect(harness.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
});

it("a person's own message isn't repeated: they see the error", async () => {
	harness = await createHarness({ persistSession: true, settings: { retry: { enabled: true } } });
	harness.setResponses([failsAtOnce, fauxAssistantMessage("must not be asked for")]);
	await harness.session.prompt("mine");
	await harness.session.waitForSettledSessionWork();

	expect(harness.faux.getCallLog()).toHaveLength(1);
});
