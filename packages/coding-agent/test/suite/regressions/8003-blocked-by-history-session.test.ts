import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { BLOCKED_BY_HISTORY_HOLD_KEY } from "../../../src/core/policy-refusal-streak.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness } from "../harness.ts";
import { createBoundLifecycleHarness, nextSessionEvent, runToAgentIdle } from "../lifecycle-test-harness.ts";

// senpi#8003: two policy refusals in a row on one model, for different inputs, mean the history is what is refused.
const REFUSAL = fauxAssistantMessage("", {
	stopReason: "error",
	errorMessage: "Cyber safeguards flagged this message. (invalid_request)",
});

const heldByHistory = (harness: Harness) =>
	harness.session.holds.some((hold) => hold.key === BLOCKED_BY_HISTORY_HOLD_KEY);

const peer = (n: number) => ({
	delivery_id: `delivery-${n}`,
	sender: { kind: "agent" as const, session_id: "sender" },
	deliverAs: "followUp" as const,
	text: `payload-${n}`,
});

async function holdPeers({ session }: Harness, count: number) {
	const previous = session.heldPeerDeliveryIds;
	const total = session.pausedNoticeCount + count;
	const deliveries = Array.from({ length: count }, (_, i) => peer(previous.length + i + 1));
	const written = nextSessionEvent(
		{ session },
		(event) =>
			event.type === "session_notice" && event.disposition === "notice_persisted" && event.noticeCount === total,
	);
	const admissions = deliveries.map((delivery) => session.externalAdmission.admit(delivery).kind);
	await written;
	expect(admissions).toEqual(Array(count).fill("held"));
	expect(session.heldPeerDeliveryIds).toEqual([...previous, ...deliveries.map((delivery) => delivery.delivery_id)]);
	return deliveries;
}

function expectDelivered(h: Harness, deliveries: ReturnType<typeof peer>[], expected = deliveries.map((d) => d.text)) {
	const last = h.faux.getCallLog().at(-1);
	const payloads = last?.context.messages.flatMap(
		(message) => getMessageText(message).match(/payload-\d+|invented delivery/g) ?? [],
	);
	expect(payloads).toEqual(expected);
	expect(h.session.pausedNoticeCount).toBe(0);
	expect(h.session.externalAdmission.list()).toEqual({
		pending: [],
		emitted: deliveries.map((delivery) => delivery.delivery_id),
	});
}

describe("senpi#8003 blocked by history", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function refusedTwice(): Promise<Harness> {
		const harness = await createBoundLifecycleHarness({
			persistSession: true,
			models: [{ id: "first-model" }, { id: "second-model" }],
		});
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL, fauxAssistantMessage("answered")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		return harness;
	}

	it("one refusal is the input's; a second for a different input holds the session on its history", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL]);
		await harness.session.prompt("first");
		expect({ blocked: harness.session.blockedByHistory, held: heldByHistory(harness) }).toEqual({
			blocked: undefined,
			held: false,
		});
		await harness.session.prompt("second");
		expect({ refusals: harness.session.blockedByHistory?.refusals, held: heldByHistory(harness) }).toEqual({
			refusals: 2,
			held: true,
		});
	});

	it("the same input refused again is not counted twice", async () => {
		const harness = await createHarness({ persistSession: true });
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL]);
		await harness.session.prompt("same");
		await harness.session.prompt("same");
		expect(harness.session.blockedByHistory).toBeUndefined();
	});

	it("an answered turn clears the state and lifts the hold", async () => {
		const harness = await refusedTwice();
		await harness.session.prompt("third");
		expect({
			last: getAssistantTexts(harness).at(-1),
			blocked: harness.session.blockedByHistory,
			held: heldByHistory(harness),
		}).toEqual({ last: "answered", blocked: undefined, held: false });
	});

	it("a person's input still runs while the history hold is up", async () => {
		const harness = await refusedTwice();
		await harness.session.prompt("third");
		expect(harness.faux.getCallLog().length).toBe(3);
	});

	it("a model switch clears the state and lifts the hold", async () => {
		const harness = await createHarness({
			persistSession: true,
			models: [{ id: "first-model" }, { id: "second-model" }],
		});
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(heldByHistory(harness)).toBe(true);
		const next = harness.getModel("second-model");
		if (next === undefined) throw new Error("second-model missing");
		await harness.session.setModel(next);
		expect({ blocked: harness.session.blockedByHistory, held: heldByHistory(harness) }).toEqual({
			blocked: undefined,
			held: false,
		});
	});

	it("a switch lifts the refusal hold when a Stop keeps what waits", async () => {
		const harness = await refusedTwice();
		await holdPeers(harness, 1);
		await harness.session.stop();
		const next = harness.getModel("second-model");
		if (next === undefined) throw new Error("second-model missing");
		await harness.session.setModel(next);
		expect(harness.session.holds.map((hold) => hold.kind)).toEqual(["session_hold"]);
		expect(harness.session.pausedNoticeCount).toBe(1);
	});

	// senpi#10102: the switch deleted the hold, and nothing looked at the 64 waiting messages any more.
	it.each(["the person's next message", "Resume"])(
		"what waits when the model is switched goes with %s",
		async (way) => {
			const harness = await refusedTwice();
			const deliveries = await holdPeers(harness, 64);
			const later = peer(65);
			expect(harness.session.externalAdmission.admit(later).kind).toBe("held_deliveries_full");

			const next = harness.getModel("second-model");
			if (next === undefined) throw new Error("second-model missing");
			await harness.session.setModel(next);
			expect(harness.session.blockedByHistory).toBeUndefined();
			expect(harness.faux.state.callCount).toBe(2);

			if (way === "Resume") await harness.session.resumeSession();
			else await harness.session.prompt("go on");
			expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([
				"first-model",
				"first-model",
				"second-model",
			]);
			expectDelivered(harness, deliveries);
			expect(harness.session.holds).toEqual([]);

			harness.appendResponses([fauxAssistantMessage("read the next one")]);
			await runToAgentIdle(harness, async () => {
				expect(harness.session.externalAdmission.admit(later).kind).toBe("started");
			});
			expectDelivered(harness, [...deliveries, later]);
		},
	);
});
