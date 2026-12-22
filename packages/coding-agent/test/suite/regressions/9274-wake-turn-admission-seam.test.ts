// senpi#9274
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { PromptDisposition } from "../../../src/core/agent-session.ts";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "../harness.ts";

function sessionLogEvents(harness: Harness): Array<Record<string, unknown>> {
	const path = join(harness.tempDir, "agent", "logs", "session.log");
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf-8")
		.trim()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label}: deadline after ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

describe("senpi#9274 wake-turn admission seams", () => {
	let harness: Harness;

	afterEach(() => {
		harness?.cleanup();
	});

	it("acknowledges a plain prompt arriving after onTurnAdmitted while the wake turn is streaming", async () => {
		harness = await createHarness();
		harness.setResponses([fauxAssistantMessage("wake complete"), fauxAssistantMessage("prompt complete")]);

		const streamEntered = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		const baseStream = harness.agent.streamFunction;
		let callIndex = 0;
		harness.agent.streamFunction = async (model, context, options) => {
			callIndex++;
			if (callIndex === 1) {
				streamEntered.resolve();
				await releaseStream.promise;
			}
			return baseStream(model, context, options);
		};

		const wake = harness.session.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		await streamEntered.promise;
		expect(harness.session.isStreaming).toBe(true);

		let disposition: PromptDisposition | undefined;
		const plain = harness.session.prompt("plain during stream", {
			promptDisposition: (next) => {
				disposition = next;
			},
		});
		await bounded(plain, 1_500, "plain prompt during wake streaming");
		expect(disposition).toBe("queued");

		releaseStream.resolve();
		await wake;
		await harness.session.waitForIdle();
		await harness.session.waitForSettledSessionWork();

		expect(getUserTexts(harness)).toContain("plain during stream");
		expect(getAssistantTexts(harness)).toEqual(["wake complete", "prompt complete"]);
	});

	it("drains a joined plain prompt when the starting wake exits before admission", async () => {
		const beforeStartEntered = Promise.withResolvers<void>();
		const releaseWake = Promise.withResolvers<void>();
		let pausedOnce = false;

		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async (event) => {
						if (pausedOnce || event.prompt !== "wake") return;
						pausedOnce = true;
						beforeStartEntered.resolve();
						await releaseWake.promise;
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("prompt complete")]);

		const wake = harness.session.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
			undefined,
			() => false,
		);
		await beforeStartEntered.promise;

		let disposition: PromptDisposition | undefined;
		await bounded(
			harness.session.prompt("plain after fail", {
				promptDisposition: (next) => {
					disposition = next;
				},
			}),
			1_500,
			"plain prompt joining failing wake",
		);
		expect(disposition).toBe("queued");

		releaseWake.resolve();
		await wake;
		await bounded(harness.session.waitForIdle(), 5_000, "drained prompt idle");
		await bounded(harness.session.waitForSettledSessionWork(), 5_000, "drained prompt settled");

		expect(getUserTexts(harness)).toContain("plain after fail");
		expect(getAssistantTexts(harness)).toEqual(["prompt complete"]);
	});

	it("rejects thinkingLevel on a plain prompt joining a streaming wake without TypeError and logs queueBehavior on idle settle", async () => {
		const inputEntered = Promise.withResolvers<void>();
		const releaseInput = Promise.withResolvers<void>();
		const streamEntered = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		let blockInput = false;

		harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						if (!blockInput || event.text !== "late joiner") return { action: "continue" as const };
						blockInput = false;
						inputEntered.resolve();
						await releaseInput.promise;
						return { action: "continue" as const };
					});
				},
			],
		});
		harness.setResponses([fauxAssistantMessage("wake complete"), fauxAssistantMessage("late complete")]);

		const baseStream = harness.agent.streamFunction;
		let callIndex = 0;
		harness.agent.streamFunction = async (model, context, options) => {
			callIndex++;
			if (callIndex === 1) {
				streamEntered.resolve();
				await releaseStream.promise;
			}
			return baseStream(model, context, options);
		};

		const wake = harness.session.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		await streamEntered.promise;

		await expect(
			bounded(harness.session.prompt("with thinking", { thinkingLevel: "high" }), 1_500, "thinkingLevel rejection"),
		).rejects.toThrow("Cannot set thinkingLevel on a queued prompt");

		blockInput = true;
		const lateJoiner = harness.session.prompt("late joiner");
		await inputEntered.promise;

		releaseStream.resolve();
		await wake;
		await harness.session.waitForIdle();
		await harness.session.waitForSettledSessionWork();

		releaseInput.resolve();
		await bounded(lateJoiner, 1_500, "late joiner queued");
		await bounded(harness.session.waitForIdle(), 5_000, "late joiner drained");
		await bounded(harness.session.waitForSettledSessionWork(), 5_000, "late joiner settled");

		expect(getUserTexts(harness)).toContain("late joiner");
		expect(getAssistantTexts(harness)).toEqual(["wake complete", "late complete"]);
		const idleWarn = sessionLogEvents(harness).find((event) => event.event === "queued_input_on_idle_session");
		expect(idleWarn).toMatchObject({ event: "queued_input_on_idle_session", mode: "followUp" });
	});

	it("keeps plain prompts fail-closed with AgentBusyError during a normal user prompt turn", async () => {
		harness = await createHarness();
		harness.setResponses([fauxAssistantMessage("first complete")]);

		const streamEntered = Promise.withResolvers<void>();
		const releaseStream = Promise.withResolvers<void>();
		const baseStream = harness.agent.streamFunction;
		harness.agent.streamFunction = async (model, context, options) => {
			streamEntered.resolve();
			await releaseStream.promise;
			return baseStream(model, context, options);
		};

		const first = harness.session.prompt("first user prompt");
		await streamEntered.promise;

		await expect(harness.session.prompt("second plain prompt")).rejects.toThrow(
			"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
		);

		releaseStream.resolve();
		await first;
	});
});
