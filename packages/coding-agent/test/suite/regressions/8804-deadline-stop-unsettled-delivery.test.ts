// senpi#8804 regression: a run held by work its abort cannot end (here the next-turn preparation, where in-turn
// compaction also runs) outlived its inactivity deadline stop. The run never settled, the session stayed streaming,
// and every later delivery was queued as a steer/follow-up that nothing would ever consume. After both graces the
// deadline stop must force-settle the run honestly, so the session goes idle and a later delivery starts a turn.
import { clearTimeout as clearRealTimeout, setTimeout as setRealTimeout } from "node:timers";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TURN_DEADLINE_GRACE_MS } from "../../../src/core/turn-deadline.ts";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

const INACTIVITY_MS = 60_000;

/** Bounded wait for a session event under fake timers: the escape hatch runs on the real clock. */
function waitForSessionEvent<K extends Harness["events"][number]["type"]>(
	harness: Harness,
	type: K,
	predicate: (event: Extract<Harness["events"][number], { type: K }>) => boolean = () => true,
	timeoutMs = 5_000,
): Promise<Extract<Harness["events"][number], { type: K }>> {
	type Matched = Extract<Harness["events"][number], { type: K }>;
	const existing = (harness.eventsOfType(type) as Matched[]).find(predicate);
	if (existing !== undefined) return Promise.resolve(existing);
	return new Promise((resolve, reject) => {
		const deadline = setRealTimeout(() => {
			unsubscribe();
			reject(new Error(`Timed out waiting for session event "${type}"`));
		}, timeoutMs);
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== type) return;
			const candidate = event as Matched;
			if (!predicate(candidate)) return;
			clearRealTimeout(deadline);
			unsubscribe();
			resolve(candidate);
		});
	});
}

const tickTool: AgentTool = {
	name: "tick",
	label: "Tick",
	description: "Returns immediately",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "ticked" }], details: {} }),
};

describe("deadline stop of a run that never settles (senpi#8804)", () => {
	let harness: Harness | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
		harness?.cleanup();
		harness = undefined;
	});

	async function stopHeldTurn(
		duringGrace?: (h: Harness) => Promise<void>,
	): Promise<{ h: Harness; preparationSignal: () => AbortSignal | undefined }> {
		let preparationSignal: AbortSignal | undefined;
		const h = await createHarness({
			settings: { turn_inactivity_ms: INACTIVITY_MS, turn_max_runtime_ms: 0 },
			tools: [tickTool],
			initialActiveToolNames: ["tick"],
			// The first preparation never returns and ignores its abort signal, as a hung in-turn step does.
			prepareNextTurnWithContext: (_turn, signal) => {
				if (preparationSignal !== undefined) return Promise.resolve(undefined);
				preparationSignal = signal;
				return new Promise(() => {});
			},
		});
		harness = h;
		h.setResponses([fauxAssistantMessage([fauxToolCall("tick", {})], { stopReason: "toolUse" })]);
		const toolDone = waitForSessionEvent(h, "tool_execution_end");
		void h.session.prompt("tick then keep going");
		await toolDone;
		await vi.advanceTimersByTimeAsync(INACTIVITY_MS);
		await duringGrace?.(h);
		// Both graces run out: the abort's own grace, then the grace after the held handlers are released.
		await vi.advanceTimersByTimeAsync(2 * TURN_DEADLINE_GRACE_MS + 1_000);
		return { h, preparationSignal: () => preparationSignal };
	}

	it("force-settles the stopped run so the session goes idle with an honest agent_end", async () => {
		const { h, preparationSignal } = await stopHeldTurn();
		const agentEnd = await waitForSessionEvent(h, "agent_end", (event) => event.aborted === true);

		expect(preparationSignal()?.aborted).toBe(true);
		expect(agentEnd.abortSource).toBe("system");
		expect(agentEnd.deadline?.kind).toBe("inactivity");
		expect(agentEnd.deadlineUnsettled).toBe(true);
		expect(h.session.isIdle).toBe(true);
		expect(h.session.isStreaming).toBe(false);
	}, 30_000);

	it("starts a turn for a delivery that arrives after the deadline stop", async () => {
		const { h } = await stopHeldTurn();
		await waitForSessionEvent(h, "agent_end", (event) => event.aborted === true);
		h.setResponses([fauxAssistantMessage("answered the peer")]);
		const answered = waitForSessionEvent(
			h,
			"message_end",
			(event) =>
				event.message.role === "assistant" && JSON.stringify(event.message.content).includes("answered the peer"),
		);

		await h.session.sendCustomMessage(
			{ customType: "peer-note", content: "are you there?", display: true },
			{ triggerTurn: true },
		);
		await answered;

		expect(getAssistantTexts(h)).toContain("answered the peer");
		expect(h.agent.hasQueuedMessages()).toBe(false);
	}, 30_000);

	it("does not leave a delivery that arrived while the stopped run was still settling parked forever", async () => {
		let sending: Promise<void> | undefined;
		const { h } = await stopHeldTurn(async (held) => {
			held.setResponses([fauxAssistantMessage("answered the early peer")]);
			sending = held.session.sendCustomMessage(
				{ customType: "peer-note", content: "still there?", display: true },
				{ triggerTurn: true },
			);
		});
		await waitForSessionEvent(h, "agent_end", (event) => event.aborted === true);
		await sending;
		await waitForSessionEvent(
			h,
			"message_end",
			(event) =>
				event.message.role === "assistant" &&
				JSON.stringify(event.message.content).includes("answered the early peer"),
		);

		expect(h.agent.hasQueuedMessages()).toBe(false);
	}, 30_000);
});
