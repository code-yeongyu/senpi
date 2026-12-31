/**
 * A peer's message whose turn fails before any server answered gets its turn once more (senpi#10150): its sender was
 * told that it arrived, and nobody else sends it again.
 */
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import type { Settings } from "../../../src/core/settings-manager.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

let harness: Harness;

afterEach(() => harness.cleanup());

const failsAtOnce = (): never => {
	throw new Error("Provider scope is closed");
};

async function deliver(
	responses: Parameters<Harness["setResponses"]>[0],
	retry: Settings["retry"] = { enabled: true },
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

const PROVIDER = "faux";
it.each([
	["retries are off", { enabled: false }],
	["retries have no attempt", { enabled: true, maxRetries: 0 }],
	["retries are off for its provider", { enabled: true, providers: { [PROVIDER]: { turn: { enabled: false } } } }],
	[
		"its provider's retries have no attempt",
		{ enabled: true, providers: { [PROVIDER]: { turn: { maxRetries: 0 } } } },
	],
])(
	"isn't asked for again when %s, and its error stays in the conversation and in the session",
	async (_when, retry) => {
		await deliver([failsAtOnce, fauxAssistantMessage("must not be asked for")], retry);

		expect(harness.getModel().provider).toBe(PROVIDER);
		expect(harness.faux.getCallLog()).toHaveLength(1);
		expect(harness.eventsOfType("agent_end").map(({ willRetry }) => willRetry)).toEqual([false]);
		const failure = { role: "assistant", stopReason: "error", errorMessage: "Provider scope is closed" };
		expect(harness.session.agent.state.messages.at(-1)).toMatchObject(failure);
		expect((await harness.sessionManager.buildSessionContext()).messages.at(-1)).toMatchObject(failure);
	},
);

it("runs again when another provider's retries are off", async () => {
	const retry = { enabled: true, providers: { other: { turn: { enabled: false } } } };
	await deliver([failsAtOnce, fauxAssistantMessage("answered")], retry);

	expect(conversation()).toEqual(["from a peer", "answered"]);
});

it("a person's own message isn't repeated: they see the error", async () => {
	harness = await createHarness({ persistSession: true, settings: { retry: { enabled: true } } });
	harness.setResponses([failsAtOnce, fauxAssistantMessage("must not be asked for")]);
	await harness.session.prompt("mine");
	await harness.session.waitForSettledSessionWork();

	expect(harness.faux.getCallLog()).toHaveLength(1);
});
