import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "./harness.ts";

const primary = "faux/faux-1";
const fallback = "faux/faux-2";

const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });

describe("retry fallback revert-to-primary", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it.each(["recover", "manual"] as const)(
		"retains the profile through both fallback rungs (%s, #10262)",
		async (next) => {
			let now = 0;
			const harness = await createHarness({
				models: ["faux-1", "faux-2", "faux-3"].map((id) => ({ id, reasoning: true })),
				fallbackNow: () => now,
				settings: { retry: { enabled: true, maxRetries: 0 } },
			});
			harnesses.push(harness);
			const route = {
				profileId: "work",
				models: [
					{ provider: "faux", id: "faux-1", thinkingLevel: "high" },
					{ provider: "faux", id: "faux-2", thinkingLevel: "medium" },
					{ provider: "faux", id: "faux-3", thinkingLevel: "low" },
				],
			};
			expect(await harness.session.applyModelRoute(route)).toBe(true);
			harness.setResponses([
				overloaded(),
				overloaded(),
				fauxAssistantMessage("last resort answers"),
				fauxAssistantMessage("cooldown still in force"),
				fauxAssistantMessage("answer after cooldown"),
			]);

			await harness.session.prompt("first");
			expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1", "faux-2", "faux-3"]);
			expect(harness.session.modelRouting).toMatchObject({
				configured: route.models[0],
				route,
				activeFallback: true,
				revertPolicy: "cooldown-expiry",
			});
			expect(harness.session.thinkingLevel).toBe("low");

			await harness.session.prompt("during cooldown");
			expect(harness.faux.getCallLog().at(-1)?.modelId).toBe("faux-3");
			if (next === "manual") {
				const serving = harness.session.model;
				if (!serving) throw new Error("Expected the last resort to be serving");
				await harness.session.setSessionModel(serving);
				expect(harness.session.modelRouting).toMatchObject({ activeFallback: false, route: null });
				expect(await harness.session.applyModelRoute({ ...route, inherited: true })).toBe(false);
			}

			now += 10 * 60_000;
			await harness.session.prompt("after cooldown");
			expect(harness.session.modelRouting.activeFallback).toBe(false);
			expect(harness.faux.getCallLog().at(-1)?.modelId).toBe(next === "recover" ? "faux-1" : "faux-3");
			if (next === "recover") expect(harness.session.thinkingLevel).toBe("high");
			expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(next === "recover" ? 1 : 0);
		},
	);

	it.each([
		["cooldown-expiry", "message"],
		["turn", "message"],
		["manual", "message"],
		["turn", "diagnostic"],
	] as const)(
		"honors a provider's weekly reset past the ordinary cooldown (%s, %s, #10249)",
		async (policy, source) => {
			let now = Date.UTC(2026, 11, 27);
			const resetAt = now + 6 * 24 * 60 * 60_000;
			const harness = await createHarness({
				models: [{ id: "claude-fable-5-1" }, { id: "claude-opus-5-5" }],
				fallbackNow: () => now,
				settings: { retry: { enabled: true, maxRetries: 0, hintedWaitCapMs: 1_000 } },
			});
			harnesses.push(harness);
			const head = { provider: "faux", id: "claude-fable-5-1" };
			const backup = { provider: "faux", id: "claude-opus-5-5" };
			expect(
				await harness.session.applyModelRoute({
					profileId: "work",
					models: [head, backup],
					revertPolicy: policy === "manual" ? undefined : policy,
				}),
			).toBe(true);
			const weeklyLimit = "You've hit your Fable weekly limit";
			const rejection = fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage:
					source === "message"
						? `${weeklyLimit}. Your limit will reset at ${new Date(resetAt).toISOString()}`
						: "HTTP 429: rate_limit_error (retry-after-ms: 60000)",
			});
			if (source === "diagnostic") {
				rejection.providerDiagnostic = {
					category: "rate_limit",
					evidence: "structured_status",
					httpStatus: 429,
					resetsAt: resetAt,
				};
			}
			harness.setResponses([
				rejection,
				fauxAssistantMessage("fallback answers"),
				fauxAssistantMessage("fallback after circuit cooldown"),
				fauxAssistantMessage("fallback until reset"),
				fauxAssistantMessage("answer after reset"),
			]);

			await harness.session.prompt("first");
			expect(harness.eventsOfType("retry_probe_scheduled")).toHaveLength(0);
			expect(harness.session.modelRouting).toMatchObject({
				configured: head,
				activeFallback: true,
				nextResetAt: resetAt,
			});
			now = resetAt - 24 * 60 * 60_000;
			await harness.session.prompt("past the cooldown and two-day cap");
			now = resetAt - 1;
			await harness.session.prompt("just before the reset");
			expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([
				head.id,
				backup.id,
				backup.id,
				backup.id,
			]);
			expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(0);
			if (policy === "manual") {
				const serving = harness.session.model;
				if (!serving) throw new Error("Expected the backup to be serving");
				await harness.session.setSessionModel(serving);
				expect(harness.session.modelRouting.route).toBeNull();
			}

			now = resetAt;
			await harness.session.prompt("first turn after the reset");
			expect(harness.faux.getCallLog().at(-1)?.modelId).toBe(policy === "manual" ? backup.id : head.id);
			expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(policy === "manual" ? 0 : 1);
		},
	);

	it("keeps a configured head when the profile starts on a lower rung (#10262)", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: true },
			],
		});
		harnesses.push(harness);
		const head = { provider: "faux", id: "faux-1", thinkingLevel: "high" };
		const start = { provider: "faux", id: "faux-2", thinkingLevel: "low" };
		expect(await harness.session.applyModelRoute({ profileId: "work", models: [head, start] }, start)).toBe(true);
		expect(harness.session.model?.id).toBe("faux-2");
		expect(harness.session.modelRouting).toMatchObject({
			configured: head,
			activeFallback: true,
			reason: "unavailable",
		});

		harness.setResponses([fauxAssistantMessage("primary available")]);
		await harness.session.prompt("first eligible turn");
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(["faux-1"]);
		expect(harness.session.thinkingLevel).toBe("high");
		expect(harness.session.modelRouting.activeFallback).toBe(false);
	});

	it("(a) reverts at the next prompt after the primary cooldown expires", async () => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 1,
					maxRetries: 0,
					fallbackRevertPolicy: "cooldown-expiry",
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			fauxAssistantMessage("fallback answer"),
			fauxAssistantMessage("primary answer"),
		]);

		await harness.session.prompt("first");
		expect(harness.session.model?.id).toBe("faux-2");

		now += 10 * 60_000; // past overloaded cooldown (45s + <=30s jitter)
		await harness.session.prompt("second");

		const reverted = harness.eventsOfType("retry_fallback_reverted");
		expect(reverted).toHaveLength(1);
		expect(reverted[0]).toMatchObject({ from: fallback, to: primary });
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.faux.getCallLog()[2]?.modelId).toBe("faux-1");
	});

	it("(b) reverts between the retry sleep and the continuation when suppression expires mid-backoff", async () => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 200,
					maxRetries: 2,
					fallbackRevertPolicy: "cooldown-expiry",
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			overloaded(),
			overloaded(),
			overloaded(),
			fauxAssistantMessage("primary recovered"),
		]);
		// Two same-model retries spend the budget, the third error switches, and the
		// fallback's own retry then sleeps with real backoff; advancing the clock during
		// that sleep expires the primary cooldown.
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start" && event.delayMs > 0) now += 10 * 60_000;
		});

		await harness.session.prompt("flaky twice");

		const reverted = harness.eventsOfType("retry_fallback_reverted");
		expect(reverted).toHaveLength(1);
		expect(reverted[0]).toMatchObject({ from: fallback, to: primary });
		const callLog = harness.faux.getCallLog();
		expect(callLog).toHaveLength(5);
		expect(callLog[4]?.modelId).toBe("faux-1");
	});

	it('(d) never auto-reverts when revertPolicy is "never"', async () => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 1,
					maxRetries: 0,
					fallbackChains: { [primary]: [fallback] },
					fallbackRevertPolicy: "never",
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			fauxAssistantMessage("fallback answer"),
			fauxAssistantMessage("fallback again"),
		]);

		await harness.session.prompt("first");
		expect(harness.session.model?.id).toBe("faux-2");

		now += 10 * 60_000;
		await harness.session.prompt("second");

		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(0);
		expect(harness.session.model?.id).toBe("faux-2");
	});

	it("(e) preserves a user thinking-level override through the revert", async () => {
		let now = 0;
		const harness = await createHarness({
			models: [
				{ id: "faux-1", reasoning: true },
				{ id: "faux-2", reasoning: true },
			],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 1,
					maxRetries: 0,
					fallbackRevertPolicy: "cooldown-expiry",
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			fauxAssistantMessage("fallback answer"),
			fauxAssistantMessage("primary answer"),
		]);

		await harness.session.prompt("first");
		expect(harness.session.model?.id).toBe("faux-2");
		harness.session.setThinkingLevel("high");
		expect(harness.session.thinkingLevel).toBe("high");

		now += 10 * 60_000;
		await harness.session.prompt("second");

		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(1);
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.session.thinkingLevel).toBe("high");
	});

	it("(f) manual setModel during an active fallback clears state and continues the pending retry on the picked model", async () => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 200,
					maxRetries: 2,
					fallbackRevertPolicy: "cooldown-expiry",
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			overloaded(),
			overloaded(),
			overloaded(),
			fauxAssistantMessage("answer on the picked model"),
		]);
		let switched = false;
		harness.session.subscribe((event) => {
			// Only the fallback model's own delayed retry counts: the earlier same-model
			// backoffs happen before any switch, when there is no fallback state to clear.
			const fallbackActive = harness.eventsOfType("retry_fallback_applied").length > 0;
			if (event.type === "auto_retry_start" && event.delayMs > 0 && fallbackActive && !switched) {
				switched = true;
				const manual = harness.getModel("faux-1");
				if (!manual) throw new Error("missing faux-1");
				void harness.session.setModel(manual);
			}
		});

		await harness.session.prompt("flaky then manual");

		// The manual change cut the pending fallback retry sleep, cleared fallback
		// state, and the turn continued on the picked model (senpi#6893): no later surprise revert.
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([
			"faux-1",
			"faux-1",
			"faux-1",
			"faux-2",
			"faux-1",
		]);
		expect(harness.eventsOfType("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(harness.session.model?.id).toBe("faux-1");
		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(0);
		now += 10 * 60_000;
		harness.setResponses([fauxAssistantMessage("after manual")]);
		await harness.session.prompt("after manual");
		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(0);
		expect(harness.session.model?.id).toBe("faux-1");
	});

	it("(g) delivers queued steering on the next turn regardless of the active model", async () => {
		let now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 200,
					maxRetries: 2,
					fallbackRevertPolicy: "cooldown-expiry",
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			overloaded(),
			overloaded(),
			overloaded(),
			fauxAssistantMessage("recovered with steering"),
		]);
		let steered = false;
		harness.session.subscribe((event) => {
			// Steer only once a fallback is actually active, so the assertion cannot pass
			// on a turn that never left the primary model.
			const fallbackActive = harness.eventsOfType("retry_fallback_applied").length > 0;
			if (event.type === "auto_retry_start" && event.delayMs > 0 && fallbackActive && !steered) {
				steered = true;
				void harness.session.steer("steer note");
				now += 10 * 60_000;
			}
		});

		await harness.session.prompt("flaky with steering");

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(steered).toBe(true);
		const finalRequest = harness.faux.getCallLog().at(-1);
		if (!finalRequest) throw new Error("missing final provider request");
		const serialized = JSON.stringify(finalRequest.context.messages);
		expect(serialized).toContain("steer note");
	});

	it("(h) overflow on the fallback model triggers neither fallback nor revert", async () => {
		const now = 0;
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			fallbackNow: () => now,
			settings: {
				retry: {
					enabled: true,
					baseDelayMs: 1,
					maxRetries: 0,
					fallbackRevertPolicy: "cooldown-expiry",
					fallbackChains: { [primary]: [fallback] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			overloaded(),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "prompt is too long: 200000 tokens > 100000 maximum",
			}),
		]);

		await harness.session.prompt("overflowing");

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(harness.eventsOfType("retry_fallback_reverted")).toHaveLength(0);
		expect(harness.session.model?.id).toBe("faux-2");
	});
});
