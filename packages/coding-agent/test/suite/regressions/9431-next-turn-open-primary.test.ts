import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, getAssistantTexts, type Harness, type HarnessOptions } from "../harness.ts";

const primary = "faux/faux-1";
const fallback = "faux/faux-2";
const transient = "HTTP 503 upstream_unavailable";

describe("next turn after a fallback on a circuit-open primary", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
		vi.useRealTimers();
	});

	async function setup(
		settings: HarnessOptions["settings"],
		models: HarnessOptions["models"] = [{ id: "faux-1" }, { id: "faux-2" }],
	): Promise<Harness> {
		vi.useFakeTimers();
		const harness = await createHarness({
			models,
			settings: { retry: { enabled: true, fallbackChains: { [primary]: [fallback] } }, ...settings },
			fallbackNow: () => Date.now(),
			fallbackWallNow: () => Date.now(),
			retryRandom: () => 0,
		});
		harnesses.push(harness);
		return harness;
	}

	it("probes the reverted primary once and falls back immediately on its first failure", async () => {
		const harness = await setup(undefined);
		const requested: string[] = [];
		const failingPrimary: FauxResponseFactory = (_context, _options, _state, model) => {
			requested.push(`${model.provider}/${model.id}`);
			return model.id === "faux-1"
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: transient })
				: fauxAssistantMessage(`fallback answer ${requested.length}`);
		};
		harness.setResponses(Array.from({ length: 20 }, () => failingPrimary));

		await promptAndSettle(harness, "turn 1");
		const afterTurn1 = requested.length;
		await promptAndSettle(harness, "turn 2");

		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(1);
		expect(requested.slice(afterTurn1)).toEqual([primary, fallback]);
		expect(getAssistantTexts(harness).at(-1)).toContain("fallback answer");
	});

	it("keeps the primary when the reverted primary answers on the next turn", async () => {
		const harness = await setup(undefined);
		const requested: string[] = [];
		let turn = 1;
		const responses: FauxResponseFactory = (_context, _options, _state, model) => {
			requested.push(`${model.provider}/${model.id}`);
			if (turn === 1 && model.id === "faux-1") {
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: transient });
			}
			return fauxAssistantMessage(model.id === "faux-1" ? "primary recovered" : "fallback answer");
		};
		harness.setResponses(Array.from({ length: 20 }, () => responses));

		await promptAndSettle(harness, "turn 1");
		const afterTurn1 = requested.length;
		turn = 2;
		await promptAndSettle(harness, "turn 2");

		expect(requested.slice(afterTurn1)).toEqual([primary]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(harness.session.model && `${harness.session.model.provider}/${harness.session.model.id}`).toBe(primary);
		expect(getAssistantTexts(harness).at(-1)).toBe("primary recovered");
	});

	it("keeps retrying the reverted primary when the only fallback refuses the switch", async () => {
		const harness = await setup(undefined, [
			{ id: "faux-1", contextWindow: 200_000 },
			{ id: "faux-2", contextWindow: 5_120 },
		]);
		const requested: string[] = [];
		let primaryFailures = Number.POSITIVE_INFINITY;
		const responses: FauxResponseFactory = (_context, _options, _state, model) => {
			requested.push(`${model.provider}/${model.id}`);
			if (model.id !== "faux-1") return fauxAssistantMessage("fallback answer");
			return primaryFailures-- > 0
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: transient })
				: fauxAssistantMessage("primary answer");
		};
		harness.setResponses(Array.from({ length: 20 }, () => responses));

		await promptAndSettle(harness, "turn 1");
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "context ".repeat(3_000) }],
			timestamp: Date.now(),
		});
		const afterTurn1 = requested.length;
		const rejectedInTurn1 = harness.eventsOfType("model_change_rejected").length;
		primaryFailures = 2;
		await promptAndSettle(harness, "turn 2");

		const rejectedInTurn2 = harness.eventsOfType("model_change_rejected").slice(rejectedInTurn1);
		expect(rejectedInTurn2.map((event) => event.model.id)).toEqual(["faux-2"]);
		expect(requested.slice(afterTurn1)).toEqual([primary, primary, primary]);
		expect(getAssistantTexts(harness).at(-1)).toBe("primary answer");
	});
});

async function promptAndSettle(harness: Harness, text: string): Promise<void> {
	let done = false;
	const turn = harness.session.prompt(text).then(
		() => {
			done = true;
		},
		() => {
			done = true;
		},
	);
	for (let i = 0; i < 20_000 && !done; i++) {
		await vi.advanceTimersByTimeAsync(250);
	}
	await vi.advanceTimersByTimeAsync(1_000);
	await turn;
	await harness.session.waitForIdle();
}
