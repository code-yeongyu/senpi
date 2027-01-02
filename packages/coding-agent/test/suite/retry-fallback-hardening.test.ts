import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { applyRetryFallbackProfile } from "../../src/core/agent-session-runtime.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const primary = "faux/faux-1";
const fallback = "faux/faux-2";

const overloaded = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });

function fallbackLogLines(harness: Harness): Array<Record<string, unknown>> {
	const logPath = join(harness.tempDir, "agent", "logs", "fallback.log");
	return readFileSync(logPath, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => {
			const parsed: Record<string, unknown> = JSON.parse(line);
			return parsed;
		});
}

describe("retry fallback hardening", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("logs a startup validation warning for malformed raw chain config", async () => {
		const retrySettings: Partial<Settings> = JSON.parse(
			`{"retry":{"enabled":true,"fallbackChains":{"${primary}":"not-an-array"}}}`,
		);
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: retrySettings,
		});
		harnesses.push(harness);

		const warnings = fallbackLogLines(harness).filter((line) => line.event === "validation_warning");
		expect(warnings.length).toBeGreaterThan(0);
	});

	it("refuses a self-referential-only chain and logs the exhaustion decision", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: { enabled: true, baseDelayMs: 1, maxRetries: 1, fallbackChains: { [primary]: [primary] } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([overloaded(), overloaded()]);

		await harness.session.prompt("self chain");

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		expect(harness.session.model?.id).toBe("faux-1");
		const events = fallbackLogLines(harness).map((line) => line.event);
		expect(events).toContain("candidates_exhausted");
	});

	it("skips a self-referential entry and lands on the next candidate", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: { enabled: true, baseDelayMs: 1, maxRetries: 0, fallbackChains: { [primary]: [primary, fallback] } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([overloaded(), fauxAssistantMessage("fallback answer")]);

		await harness.session.prompt("self first");

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(1);
		expect(harness.faux.getCallLog()[1]?.modelId).toBe("faux-2");
	});

	it("submits a clean full request for a responses-API fallback candidate", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			api: "openai-responses",
			settings: {
				retry: { enabled: true, baseDelayMs: 1, maxRetries: 0, fallbackChains: { [primary]: [fallback] } },
			},
		});
		harnesses.push(harness);
		harness.setResponses([overloaded(), fauxAssistantMessage("fallback answer")]);

		await harness.session.prompt("responses api fallback");

		const fallbackRequest = harness.faux.getCallLog()[1];
		if (!fallbackRequest) throw new Error("missing fallback request");
		expect(fallbackRequest.modelId).toBe("faux-2");
		expect(fallbackRequest.options).not.toHaveProperty("previous_response_id");
		expect(JSON.stringify(fallbackRequest.context.messages)).toContain("responses api fallback");
	});

	it("logs the no-chain decision for an unconfigured model", async () => {
		// The shipped `"*"` lane means every model now resolves a chain, so the
		// no_chain decision is only reachable once that lane is tombstoned too.
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: { retry: { enabled: true, baseDelayMs: 1, maxRetries: 0, fallbackChains: { "*": [] } } },
		});
		harnesses.push(harness);
		harness.setResponses([overloaded(), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("no chain here");

		const events = fallbackLogLines(harness).map((line) => line.event);
		expect(events).toContain("no_chain");
	});

	it("leaves the no_chain trace on an admission probe when no walk runs", async () => {
		// Admission probes (canTryFallback and friends) scan with the decision log off, so a
		// chainless model previously left no trace unless a usage-limit walk happened to run.
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([overloaded(), fauxAssistantMessage("recovered")]);

		await harness.session.prompt("no chain admission");

		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		const events = fallbackLogLines(harness).map((line) => line.event);
		expect(events).toContain("no_chain");
	});

	it("names why no chain governed a usage-limit death", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: '429 {"type":"usage_limit_reached","message":"The usage limit has been reached"}',
			}),
		]);

		await harness.session.prompt("no chain");

		const warnings = fallbackLogLines(harness).filter((line) => line.event === "no_fallback_for_limit");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatchObject({ selector: "faux/faux-1", reason: "no-chain-for-model" });
	});

	it("names a designated policy that leaves the model without a chain", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		// The opener designated a chain that does not govern this session's model.
		applyRetryFallbackProfile(harness.settingsManager, {
			modelFallback: true,
			fallbackChains: { "faux/faux-2": ["faux/faux-1"] },
		});
		harness.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: '429 {"type":"usage_limit_reached","message":"The usage limit has been reached"}',
			}),
		]);

		await harness.session.prompt("designated elsewhere");

		const warnings = fallbackLogLines(harness).filter((line) => line.event === "no_fallback_for_limit");
		expect(warnings[0]).toMatchObject({ selector: "faux/faux-1", reason: "session-policy-no-chain-for-model" });
	});
});
