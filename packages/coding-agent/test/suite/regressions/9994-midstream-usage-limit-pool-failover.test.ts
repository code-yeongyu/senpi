import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type RunSlot,
	runCredentialFailover,
	TURN_RETRY_SUPPRESSION_PREFIX,
} from "../../../src/core/credential-pool/failover.ts";
import { streamWithCredentialRotation } from "../../../src/core/credential-pool/rotation-stream.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

const NOW = 1_760_000_000_000;
const USAGE_LIMIT_MSG =
	'429 {"type":"usage_limit_reached","message":"The usage limit has been reached","plan_type":"pro"} resets in 5 hours';

function baseAssistant(partial: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "partial answer " }],
		api: "openai-completions",
		provider: "fakeprov",
		model: "m1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage: USAGE_LIMIT_MSG,
		timestamp: NOW,
		...partial,
	};
}

function createRepo(tempDirs: string[]): CredentialSlotRepository {
	const dir = mkdtempSync(join(tmpdir(), "senpi-9994-"));
	tempDirs.push(dir);
	return new CredentialSlotRepository(join(dir, "credential-pool-state.json"));
}

async function* streamEvents(...events: AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
	for (const event of events) yield event;
}

async function collect<T>(stream: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const item of stream) out.push(item);
	return out;
}

function makeErrorEvent(partial: Partial<AssistantMessage> = {}): AssistantMessageEvent {
	const error = baseAssistant(partial);
	return { type: "error", reason: "error", error };
}

function makeTextDelta(delta: string): AssistantMessageEvent {
	return {
		type: "text_delta",
		contentIndex: 0,
		delta,
		partial: baseAssistant({ stopReason: "stop", errorMessage: undefined }),
	};
}

function firstAvailable(slots: readonly RunSlot[]): RunSlot {
	const slot = slots[0];
	if (!slot) throw new Error("no candidate slot");
	return slot;
}

describe("runCredentialFailover mid-stream pool retry signal (senpi#9994)", () => {
	it("marks terminalEvent after persistBlock commits when another usable slot remains and releases leases", async () => {
		let blocked = false;
		const released: string[] = [];
		const marks: number[] = [];
		const terminal = makeErrorEvent();
		const seen = await collect(
			runCredentialFailover<AssistantMessageEvent, RunSlot>({
				listSlots: () =>
					blocked
						? [{ name: "alpha", blockReason: "rate_limit", blockedUntil: NOW + 60_000 }, { name: "beta" }]
						: [{ name: "alpha" }, { name: "beta" }],
				select: firstAvailable,
				runAttempt: () => streamEvents(makeTextDelta("partial answer "), terminal),
				isCommittedOutput: (event) => event.type !== "start",
				errorFromEvent: (event) => (event.type === "error" ? new Error(event.error.errorMessage) : undefined),
				persistBlock: () => {
					blocked = true;
					return true;
				},
				releaseSlot: (slot) => {
					released.push(slot.name);
				},
				markPoolRetryAvailable: (event, remainingSlots) => {
					marks.push(remainingSlots);
					return event.type === "error"
						? { ...event, error: { ...event.error, credentialPoolRemainingSlots: remainingSlots } }
						: event;
				},
				now: () => NOW,
			}),
		);
		expect(marks).toEqual([1]);
		expect(released).toContain("beta");
		const last = seen.at(-1);
		expect(last?.type === "error" ? last.error.credentialPoolRemainingSlots : undefined).toBe(1);
	});

	it("does not mark terminalEvent when persistBlock reports STORE_BUSY (false)", async () => {
		const marks: number[] = [];
		const seen = await collect(
			runCredentialFailover<AssistantMessageEvent, RunSlot>({
				listSlots: () => [{ name: "alpha" }, { name: "beta" }],
				select: firstAvailable,
				runAttempt: () => streamEvents(makeTextDelta("partial "), makeErrorEvent()),
				isCommittedOutput: (event) => event.type !== "start",
				errorFromEvent: (event) => (event.type === "error" ? new Error(event.error.errorMessage) : undefined),
				persistBlock: () => false,
				markPoolRetryAvailable: (event, remainingSlots) => {
					marks.push(remainingSlots);
					return event;
				},
				now: () => NOW,
			}),
		);
		expect(marks).toEqual([]);
		const last = seen.at(-1);
		expect(last?.type === "error" ? last.error.credentialPoolRemainingSlots : undefined).toBeUndefined();
	});
});

describe("streamWithCredentialRotation mid-stream usage-limit marking (senpi#9994)", () => {
	let tempDirs: string[] = [];
	beforeEach(() => {
		tempDirs = [];
	});
	afterEach(async () => {
		await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
	});

	it("marks credentialPoolRemainingSlots for mid-stream usage_limit_reached while another login is free", async () => {
		const repository = createRepo(tempDirs);
		const seen = await collect(
			streamWithCredentialRotation({
				sources: {
					providerId: "openai",
					credential: undefined,
					env: (name) => ({ OPENAI_API_KEY: "k1", OPENAI_API_KEY_2: "k2" })[name],
					repository,
					now: () => NOW,
				},
				affinityKey: "s1",
				runAttempt: () => streamEvents(makeTextDelta("partial answer "), makeErrorEvent()),
			}),
		);
		const last = seen.at(-1);
		expect(last?.type === "error" ? last.error.credentialPoolRemainingSlots : undefined).toBe(1);
		const states = await repository.listSlots("openai", "env");
		expect(Object.keys(states)).toHaveLength(1);
		expect(Object.values(states)[0]?.blockReason).toBe("rate_limit");
	});

	it("never marks when replay is suppressed or a toolCall block is present", async () => {
		const repository = createRepo(tempDirs);
		const suppressed = await collect(
			streamWithCredentialRotation({
				sources: {
					providerId: "openai",
					credential: undefined,
					env: (name) => ({ OPENAI_API_KEY: "k1", OPENAI_API_KEY_2: "k2" })[name],
					repository,
					now: () => NOW,
				},
				affinityKey: "s-suppressed",
				runAttempt: () =>
					streamEvents(
						makeTextDelta("partial "),
						makeErrorEvent({ errorMessage: `${TURN_RETRY_SUPPRESSION_PREFIX}${USAGE_LIMIT_MSG}` }),
					),
			}),
		);
		expect(
			suppressed.at(-1)?.type === "error"
				? (suppressed.at(-1) as Extract<AssistantMessageEvent, { type: "error" }>).error
						.credentialPoolRemainingSlots
				: undefined,
		).toBeUndefined();

		const repo2 = createRepo(tempDirs);
		const withToolCall = await collect(
			streamWithCredentialRotation({
				sources: {
					providerId: "openai",
					credential: undefined,
					env: (name) => ({ OPENAI_API_KEY: "k1", OPENAI_API_KEY_2: "k2" })[name],
					repository: repo2,
					now: () => NOW,
				},
				affinityKey: "s-tool",
				runAttempt: () =>
					streamEvents(
						makeTextDelta("partial "),
						makeErrorEvent({
							content: [
								{ type: "text", text: "partial " },
								{ type: "toolCall", id: "tc-1", name: "read", arguments: {} },
							],
						}),
					),
			}),
		);
		expect(
			withToolCall.at(-1)?.type === "error"
				? (withToolCall.at(-1) as Extract<AssistantMessageEvent, { type: "error" }>).error
						.credentialPoolRemainingSlots
				: undefined,
		).toBeUndefined();
	});
});

describe("AgentSession mid-stream usage-limit pool failover (senpi#9994)", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length) harnesses.pop()?.cleanup();
	});

	it("retires partial output and retries immediately on the same model when another pool login is free", async () => {
		const harness = await createHarness({
			models: [{ id: "m1" }],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			{
				...fauxAssistantMessage("partial answer ", {
					stopReason: "error",
					errorMessage: USAGE_LIMIT_MSG,
				}),
				credentialPoolRemainingSlots: 1,
			},
			fauxAssistantMessage("completed answer from login B"),
		]);

		await harness.session.prompt("say ok");

		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(0);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		expect(getAssistantTexts(harness)).toEqual(["completed answer from login B"]);
		const contextMessages = (await harness.session.sessionManager.buildSessionContext()).messages;
		const assistantTexts = contextMessages
			.filter((m) => m.role === "assistant")
			.map((m) =>
				m.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text")
					.map((c) => c.text)
					.join(""),
			);
		expect(assistantTexts).toEqual(["completed answer from login B"]);
	});

	it("prefers same-provider pool failover over configured retry.fallbackChains", async () => {
		const harness = await createHarness({
			models: [{ id: "m1" }, { id: "m2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 0,
					baseDelayMs: 1,
					fallbackChains: { "faux/m1": ["faux/m2"] },
				},
			},
		});
		harnesses.push(harness);
		harness.setResponses([
			{
				...fauxAssistantMessage("partial answer ", {
					stopReason: "error",
					errorMessage: USAGE_LIMIT_MSG,
				}),
				credentialPoolRemainingSlots: 1,
			},
			fauxAssistantMessage("recovered on primary login B"),
		]);

		await harness.session.prompt("say ok");

		expect(harness.session.model?.id).toBe("m1");
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(0);
		expect(getAssistantTexts(harness)).toEqual(["recovered on primary login B"]);
	});

	it("caps per-turn pool failover retries to the initial remaining slot count", async () => {
		const harness = await createHarness({
			models: [{ id: "m1" }],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			{
				...fauxAssistantMessage("partial 1", {
					stopReason: "error",
					errorMessage: USAGE_LIMIT_MSG,
				}),
				credentialPoolRemainingSlots: 1,
			},
			{
				...fauxAssistantMessage("partial 2", {
					stopReason: "error",
					errorMessage: USAGE_LIMIT_MSG,
				}),
				credentialPoolRemainingSlots: 1,
			},
			fauxAssistantMessage("should never run"),
		]);

		await harness.session.prompt("say ok");

		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(1);
		expect(getAssistantTexts(harness)).toEqual(["partial 2"]);
	});

	it("keeps existing usage-limit error behavior when no usable login remains", async () => {
		const harness = await createHarness({
			models: [{ id: "m1" }],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial answer ", {
				stopReason: "error",
				errorMessage: USAGE_LIMIT_MSG,
			}),
		]);

		await harness.session.prompt("say ok");

		const unavailable = harness.eventsOfType("retry_fallback_unavailable");
		expect(unavailable).toHaveLength(1);
		expect(unavailable[0]).toMatchObject({ model: "faux/m1", error: USAGE_LIMIT_MSG });
		expect(unavailable[0]?.resetAt).toBeGreaterThan(Date.now());
	});

	it("never replays when TURN_RETRY_SUPPRESSION_PREFIX or a toolCall block is present", async () => {
		const suppressed = await createHarness({
			models: [{ id: "m1" }],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(suppressed);
		suppressed.setResponses([
			{
				...fauxAssistantMessage("partial ", {
					stopReason: "error",
					errorMessage: `${TURN_RETRY_SUPPRESSION_PREFIX}${USAGE_LIMIT_MSG}`,
				}),
				credentialPoolRemainingSlots: 1,
			},
			fauxAssistantMessage("should not replay"),
		]);
		await suppressed.session.prompt("say ok");
		expect(getAssistantTexts(suppressed)).toEqual(["partial "]);

		const withToolCall = await createHarness({
			models: [{ id: "m1" }],
			settings: { retry: { enabled: true, maxRetries: 0, baseDelayMs: 1 } },
		});
		harnesses.push(withToolCall);
		withToolCall.setResponses([
			{
				...fauxAssistantMessage(
					[
						{ type: "text", text: "partial " },
						{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a" } },
					],
					{
						stopReason: "error",
						errorMessage: USAGE_LIMIT_MSG,
					},
				),
				credentialPoolRemainingSlots: 1,
			},
			fauxAssistantMessage("should not replay"),
		]);
		await withToolCall.session.prompt("say ok");
		expect(getAssistantTexts(withToolCall)).toEqual(["partial "]);
	});
});
