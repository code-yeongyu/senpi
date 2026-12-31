import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { MANUAL_CONTINUE_CUSTOM_TYPE } from "../../../src/core/manual-continue.ts";
import { BLOCKED_BY_HISTORY_HOLD_KEY } from "../../../src/core/policy-refusal-streak.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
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

async function interleavedWakes(h: Harness) {
	const first = await holdPeers(h, 1);
	expect(h.session.noteAutomaticInput("invented delivery")).toBe(true);
	const last = await holdPeers(h, 1);
	return [...first, ...last];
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

async function switchModel(h: Harness) {
	const next = h.getModel("second-model");
	if (next === undefined) throw new Error("second-model missing");
	await h.session.setModel(next);
	await h.session.resumeSettled();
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
		const deliveries = await holdPeers(harness, 2);
		await harness.session.prompt("third");
		expectDelivered(harness, deliveries);
		expect({
			last: getAssistantTexts(harness).at(-1),
			blocked: harness.session.blockedByHistory,
			held: heldByHistory(harness),
		}).toEqual({ last: "answered", blocked: undefined, held: false });
	});

	it("a person's input still runs while the history hold is up", async () => {
		const harness = await refusedTwice();
		expect(harness.session.noteAutomaticInput("invented delivery")).toBe(true);
		await harness.session.prompt("third");
		expect(harness.faux.getCallLog().length).toBe(3);
		expectDelivered(harness, [], ["invented delivery"]);
	});

	it("a model switch clears the state and lifts the hold", async () => {
		const harness = await refusedTwice();
		expect(heldByHistory(harness)).toBe(true);
		await switchModel(harness);
		expect({ blocked: harness.session.blockedByHistory, held: heldByHistory(harness) }).toEqual({
			blocked: undefined,
			held: false,
		});
	});

	it("the same model chosen again keeps the hold and what it keeps", async () => {
		const harness = await refusedTwice();
		await holdPeers(harness, 1);
		const same = harness.getModel("first-model");
		if (same === undefined) throw new Error("first-model missing");
		await harness.session.setModel(same);
		await harness.session.resumeSettled();
		expect(heldByHistory(harness)).toBe(true);
		expect(harness.faux.state.callCount).toBe(2);
	});

	it("cycling to another model runs what is held", async () => {
		const harness = await refusedTwice();
		const deliveries = await holdPeers(harness, 2);
		const [first, second] = [harness.getModel("first-model"), harness.getModel("second-model")];
		if (!first || !second) throw new Error("models missing");
		harness.session.setFavoriteModels([{ model: first }, { model: second }]);
		await harness.session.cycleModel();
		await harness.session.resumeSettled();
		expect(harness.session.model?.id).toBe("second-model");
		expectDelivered(harness, deliveries);
	});

	it("a model switch leaves a concurrent Stop and its deliveries in place until a person continues", async () => {
		const harness = await refusedTwice();
		const deliveries = await interleavedWakes(harness);
		await harness.session.stop();
		expect(heldByHistory(harness)).toBe(true);
		await switchModel(harness);
		expect(harness.session.holds.map((hold) => hold.kind)).toEqual(["session_hold"]);
		expect(harness.session.pausedNoticeCount).toBe(3);
		expect(harness.faux.state.callCount).toBe(2);
		await harness.session.prompt("continue");
		expectDelivered(harness, deliveries, ["payload-1", "payload-2", "invented delivery"]);
	});

	it("delivers all 64 peers once in order on switch and accepts the next delivery", async () => {
		const h = await refusedTwice();
		const deliveries = await holdPeers(h, 64);
		const next = peer(65);
		expect(h.session.externalAdmission.admit(next).kind).toBe("held_deliveries_full");

		await switchModel(h);
		expect(h.session.holds).toEqual([]);
		expect(h.faux.getCallLog().map((call) => call.modelId)).toEqual(["first-model", "first-model", "second-model"]);
		expectDelivered(h, deliveries);

		h.appendResponses([fauxAssistantMessage("read the next update")]);
		await runToAgentIdle(h, async () => {
			expect(h.session.externalAdmission.admit(next).kind).toBe("started");
		});
		expectDelivered(h, [...deliveries, next]);
	});

	it("runs the held deliveries and a person's waiting prompt once each when a reopened session switches", async () => {
		const original = await refusedTwice();
		const deliveries = await holdPeers(original, 3);
		await original.sessionManager.transcriptCommitted();
		const file = original.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a saved session");
		original.cleanup();
		const h = await createBoundLifecycleHarness({
			models: [{ id: "first-model" }, { id: "second-model" }],
			sessionManager: SessionManager.open(file),
			restoreSessionContext: true,
		});
		harnesses.push(h);
		expect(heldByHistory(h)).toBe(true);
		expect(h.session.pausedNoticeCount).toBe(3);
		await h.session.restoreQueuedInput({
			text: "person first",
			mode: "followUp",
			source: "interactive",
			enqueueOrder: 1,
		});
		h.setResponses([fauxAssistantMessage("read the question"), fauxAssistantMessage("read the updates")]);

		await switchModel(h);
		const sent = h.faux.getCallLog().at(-1)?.context.messages.map(getMessageText).join("\n") ?? "";
		expect(sent.split("person first")).toHaveLength(2);
		expectDelivered(h, deliveries);
	});

	it("delivers what is held after a turn answers without a new prompt or model switch", async () => {
		const h = await refusedTwice();
		const deliveries = await interleavedWakes(h);
		h.appendResponses(["first peer", "automatic input", "last peer"].map((text) => fauxAssistantMessage(text)));
		await h.session.sendCustomMessage(
			{ customType: MANUAL_CONTINUE_CUSTOM_TYPE, content: "continue", display: false },
			{ triggerTurn: true },
		);
		await h.session.resumeSettled();
		expect(h.session.blockedByHistory).toBeUndefined();
		// The two peers go together in one turn, the other wake in the next.
		expect(h.faux.state.callCount).toBe(5);
		expectDelivered(h, deliveries, ["payload-1", "payload-2", "invented delivery"]);
	});
});
