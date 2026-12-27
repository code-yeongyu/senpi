import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import { goalStoreRef } from "../../../src/core/extensions/builtin/goal/store-ref.ts";
import { writeGoal } from "../../../src/core/extensions/builtin/goal/store.ts";
import type { Goal } from "../../../src/core/extensions/builtin/goal/types.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../../../src/core/extensions/builtin/monitor-state-event.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { GOAL_CONTINUATION_MESSAGE_TYPE } from "../../../src/core/messages.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

describe("#8684 goal-wake parks while the session is still settling", () => {
	it("keeps the parked monitor wait through agent_end and lets fire-now deliver after agent_settled", async () => {
		const observed: Array<{ event: string; idle: boolean }> = [];
		let childAnnounced = false;
		let deliveredCustomType: string | undefined;
		let resolveDeliveryMessage: (() => void) | undefined;
		let resolveDeliveryTurn: (() => void) | undefined;
		const deliveryMessage = new Promise<void>((resolve) => {
			resolveDeliveryMessage = resolve;
		});
		const deliveryTurn = new Promise<void>((resolve) => {
			resolveDeliveryTurn = resolve;
		});
		const probe = (pi: ExtensionAPI) => {
			pi.on("turn_start", (_event, ctx) => {
				observed.push({ event: "turn_start", idle: ctx.isIdle() });
				if (childAnnounced) return;
				childAnnounced = true;
				// The child lane appears inside the running turn, after any snapshot-only
				// park opportunity has passed and while the goal cannot invent a wait.
				pi.events?.emit(WAKE_SOURCE_STATE_EVENT, {
					source: "senpi-task",
					activeCount: 1,
					kind: "children",
				});
			});
			pi.on("agent_start", (_event, ctx) => {
				if (!childAnnounced) return;
				observed.push({ event: "agent_start", idle: ctx.isIdle() });
				if (resolveDeliveryTurn === undefined) return;
				resolveDeliveryTurn();
				resolveDeliveryTurn = undefined;
			});
			pi.on("message_start", (event) => {
				if (event.message.role !== "custom" || event.message.customType !== GOAL_CONTINUATION_MESSAGE_TYPE) return;
				deliveredCustomType = event.message.customType;
				if (resolveDeliveryMessage === undefined) return;
				resolveDeliveryMessage();
				resolveDeliveryMessage = undefined;
			});
			pi.on("agent_end", (_event, ctx) => {
				observed.push({ event: "agent_end", idle: ctx.isIdle() });
			});
			pi.on("agent_settled", (_event, ctx) => {
				observed.push({ event: "agent_settled", idle: ctx.isIdle() });
			});
		};

		const harness = await createHarness({ extensionFactories: [goalExtension, probe], persistSession: true });
		harnesses.push(harness);
		const goal: Goal = {
			id: "goal-settling-park",
			threadId: harness.sessionManager.getSessionId(),
			objective: "Keep moving",
			status: "active",
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: 0,
			updatedAt: 0,
		};
		await writeGoal(goalStoreRef(harness.sessionManager, harness.session.cwd), goal);
		await harness.session.prompt("/goal-wake lanes");
		harness.setResponses([fauxAssistantMessage("worked"), fauxAssistantMessage("continued")]);

		await harness.session.prompt("do a step");

		expect(observed).toContainEqual({ event: "turn_start", idle: false });
		expect(observed).toContainEqual({ event: "agent_end", idle: false });
		expect(observed).toContainEqual({ event: "agent_settled", idle: true });

		const fireNow = await harness.getExtensionRunner().requestRpc("goal_continuation_fire_now", undefined);
		expect(fireNow).toMatchObject({ fired: true, kind: "monitor" });
		await Promise.all([deliveryMessage, deliveryTurn]);
		expect(deliveredCustomType).toBe(GOAL_CONTINUATION_MESSAGE_TYPE);
		expect(observed).toContainEqual({ event: "agent_start", idle: false });
	});
});
