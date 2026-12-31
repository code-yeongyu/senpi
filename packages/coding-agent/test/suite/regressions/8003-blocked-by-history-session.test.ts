import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { MANUAL_CONTINUE_CUSTOM_TYPE } from "../../../src/core/manual-continue.ts";
import { BLOCKED_BY_HISTORY_HOLD_KEY } from "../../../src/core/policy-refusal-streak.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../src/core/stop-resume-directive.ts";
import { createHarness, getAssistantTexts, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";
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

function secondModel(h: Harness) {
	const model = h.getModel("second-model");
	if (!model) throw new Error("second-model missing");
	return model;
}

async function cycleModel(h: Harness) {
	const first = h.getModel("first-model");
	if (!first) throw new Error("first-model missing");
	h.session.setFavoriteModels([{ model: first }, { model: secondModel(h) }]);
	await h.session.cycleModel();
	await h.session.resumeSettled();
}

async function switchModel(h: Harness) {
	await h.session.setModel(secondModel(h));
	await h.session.resumeSettled();
}

describe("senpi#8003 blocked by history", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function refusedTwice(options: HarnessOptions = {}): Promise<Harness> {
		const harness = await createBoundLifecycleHarness({
			persistSession: true,
			models: [{ id: "first-model" }, { id: "second-model" }],
			...options,
		});
		harnesses.push(harness);
		harness.setResponses([REFUSAL, REFUSAL, fauxAssistantMessage("answered")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		return harness;
	}

	async function reopen(original: Harness) {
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
		return h;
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
		await cycleModel(harness);
		expect(harness.session.model?.id).toBe("second-model");
		expectDelivered(harness, deliveries);
	});

	it("a background selection cannot run held input and an explicit switch delivers only notices", async () => {
		const h = await refusedTwice();
		const deliveries = await holdPeers(h, 1);
		h.session.holdInput({ inputId: "later", revision: 0, text: "wait for me" });
		const outcome = await h.session.applyIdleSessionModel(
			() => true,
			(current) => h.session.setSessionModel(secondModel(h), { source: "rpc" }, undefined, current),
		);
		await h.session.resumeSettled();
		expect(outcome).toBe("interrupted");
		expect(h.faux.state.callCount).toBe(2);
		expect(heldByHistory(h)).toBe(true);

		await switchModel(h);
		expectDelivered(h, deliveries);
		expect(h.session.pausedHeldInputCount).toBe(1);
		const sent = h.faux.getCallLog().at(-1)?.context.messages.map(getMessageText).join("\n");
		expect(sent).not.toContain("wait for me");
		expect(h.session.messages).not.toContainEqual(expect.objectContaining({ customType: STOP_RESUME_CUSTOM_TYPE }));
	});

	it.each(["prompt", "resume"])("after cycling behind a fence, %s takes notices with no hold", async (action) => {
		const h = await refusedTwice();
		const deliveries = await holdPeers(h, 2);
		const ctx = h.session.extensionRunner.createContext();
		const run = { kind: "task", id: "other" } as const;
		ctx.fenceRun?.(run);
		await cycleModel(h);
		expect(h.session.holds.map((hold) => hold.kind)).toEqual(["run_fence"]);
		expect(h.session.pausedNoticeCount).toBe(2);
		expect(h.faux.state.callCount).toBe(2);
		ctx.releaseRunFence?.(run);
		expect(h.session.holds).toEqual([]);

		if (action === "prompt") {
			await h.session.prompt("continue");
			expectDelivered(h, deliveries);
		} else {
			const restored = await reopen(h);
			restored.setResponses([fauxAssistantMessage("read the updates")]);
			expect(restored.session.holds).toEqual([]);
			expect(restored.session.pausedNoticeCount).toBe(2);
			expect(await restored.session.resumeSessionRequest({})).toMatchObject({ resumed: true, deliveredNotices: 2 });
			expectDelivered(restored, deliveries);
		}
	});

	it("changing between Fast and its base keeps the refused request model blocked", async () => {
		const h = await refusedTwice({
			models: [{ id: "second-model-fast" }, { id: "second-model" }],
			upstreamModelId: "second-model",
			serviceTier: "priority",
		});
		await holdPeers(h, 1);
		await switchModel(h);
		expect(h.session.model?.id).toBe("second-model");
		expect(heldByHistory(h)).toBe(true);
		expect(h.session.pausedNoticeCount).toBe(1);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("a peer arriving at session_resumed cannot overtake a held peer", async () => {
		const h = await refusedTwice();
		const deliveries = await holdPeers(h, 1);
		const next = peer(2);
		let admission: string | undefined;
		h.session.subscribe((event) => {
			if (event.type === "session_resumed") admission = h.session.externalAdmission.admit(next).kind;
		});
		await cycleModel(h);
		expect(admission).toBe("held_draft");
		expectDelivered(h, deliveries);
		h.appendResponses([fauxAssistantMessage("read the next update")]);
		await runToAgentIdle(h, async () => {
			expect(h.session.externalAdmission.admit(next).kind).toBe("started");
		});
		expectDelivered(h, [...deliveries, next]);
	});

	it.each(["set", "cycle"])("%s leaves notices held when a subscriber rejects the switch", async (action) => {
		const h = await refusedTwice();
		await holdPeers(h, 1);
		h.session.subscribe((event) => {
			if (event.type === "model_changed") throw new Error("reject switch");
		});
		await expect(action === "set" ? switchModel(h) : cycleModel(h)).rejects.toThrow("reject switch");
		await h.session.resumeSettled();
		expect(h.session.model?.id).toBe("first-model");
		expect(heldByHistory(h)).toBe(true);
		expect(h.session.pausedNoticeCount).toBe(1);
		expect(h.faux.state.callCount).toBe(2);
	});

	it("a Stop at session_resumed keeps the notices until the next prompt", async () => {
		const h = await refusedTwice();
		const deliveries = await holdPeers(h, 2);
		let stopped: Promise<void> | undefined;
		const unsubscribe = h.session.subscribe((event) => {
			if (event.type === "session_resumed") stopped = h.session.stop();
		});
		await switchModel(h);
		unsubscribe();
		await stopped;
		expect(h.session.holds.map((hold) => hold.kind)).toEqual(["session_hold"]);
		expect(h.session.pausedNoticeCount).toBe(2);
		expect(h.faux.state.callCount).toBe(2);
		await h.session.prompt("continue");
		expectDelivered(h, deliveries);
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
		const h = await reopen(original);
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
		expect(sent.indexOf("person first")).toBeLessThan(sent.indexOf("payload-1"));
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
		expect(h.faux.state.callCount).toBe(6);
		expectDelivered(h, deliveries, ["payload-1", "invented delivery", "payload-2"]);
	});
});
