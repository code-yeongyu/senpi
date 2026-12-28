/**
 * A long run sends its next requests without passing `before_agent_start`, and core compacts it only at the
 * hard limit. The summary starts at a tool boundary two speculation leads before that limit, and the limit uses
 * it although the run has moved the cut point on since then.
 *
 * The provider id is `anthropic-subscription`: its append-only transcript gets no per-turn reduction, so its
 * context climbs to the limit. Other lanes keep the context below it.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { CompactionSettings } from "../../src/core/compaction-settings-access.ts";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { flushCompactionLogs } from "../../src/core/extensions/builtin/compaction/log.ts";
import type { StructuralYield } from "../../src/core/extensions/builtin/compaction/yield.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { getMessageText, type Harness } from "./harness.ts";
import { createHarnessWithMinimalRequestPrefix } from "./minimal-request-prefix.ts";

const CONTEXT_WINDOW = 100_000;
// Two leads of 8,192 before it is 67,232.
const HARD_LIMIT = 83_616;
// 5,000 tokens at the estimate of 4 characters per token for words.
const RESULT_TEXT = "word ".repeat(4_000);
// The summary starts after result 14, the limit comes after result 17, and one more step follows it.
const STEPS_PAST_THE_LIMIT = 18;

const resultMarker = (step: number): string => `<result-${step}>`;
const resultMarkers = (count: number): string[] => Array.from({ length: count }, (_, index) => resultMarker(index + 1));
const occurrences = (text: string, marker: string): number => text.split(marker).length - 1;

interface Request {
	kind: "turn" | "summary";
	text: string;
	signal: AbortSignal | undefined;
}

interface Run {
	harness: Harness;
	requests: Request[];
	/** Each request and compaction in order: `t` a turn, `S` a summary, `C` the start of a compaction. */
	order: string;
	/** Runs before the model answers `request`, the `index`th of its kind; a returned message replaces the answer. */
	onRequest: (request: Request, index: number) => Promise<AssistantMessage | undefined>;
}

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

interface RunOptions {
	steps: number;
	callsInStep?: (step: number) => number;
	provider?: string;
	contextWindow?: number;
	api?: string;
	compaction?: CompactionSettings;
	retry?: Settings["retry"];
}

async function createRun(options: RunOptions): Promise<Run> {
	const read: AgentTool = {
		name: "read_part",
		label: "Read part",
		description: "Read one part",
		parameters: Type.Object({ step: Type.Number() }),
		execute: async (_id, params) => {
			const step = (params as { step: number }).step;
			return { content: [{ type: "text", text: `${resultMarker(step)}${RESULT_TEXT}` }], details: {} };
		},
	};
	const harness = await createHarnessWithMinimalRequestPrefix({
		provider: options.provider ?? "anthropic-subscription",
		api: options.api,
		models: [{ id: "faux-1", contextWindow: options.contextWindow ?? CONTEXT_WINDOW, maxTokens: 4_096 }],
		settings: {
			compaction: { keepRecentTokens: 6_000, ...options.compaction },
			retry: options.retry ?? { enabled: false },
		},
		tools: [read],
		extensionFactories: [compactionExtension],
	});
	harnesses.push(harness);
	const run: Run = { harness, requests: [], order: "", onRequest: async () => undefined };
	harness.session.subscribe((event) => {
		if (event.type === "compaction_start") run.order += "C";
	});
	let step = 0;
	const answer = async (context: Context, streamOptions: StreamOptions | undefined) => {
		const text = context.messages.map(getMessageText).join("\n");
		const kind = text.includes("ONLY the <summary>") ? "summary" : "turn";
		const request: Request = { kind, text, signal: streamOptions?.signal };
		run.requests.push(request);
		run.order += kind === "summary" ? "S" : "t";
		const index = run.requests.filter((candidate) => candidate.kind === kind).length;
		const replacement = await run.onRequest(request, index);
		if (replacement) return replacement;
		if (kind === "summary") return fauxAssistantMessage(`<summary>summary ${index}</summary>`);
		if (step >= options.steps) return fauxAssistantMessage("done");
		step++;
		const calls = Array.from({ length: options.callsInStep?.(step) ?? 1 }, () => fauxToolCall("read_part", { step }));
		return fauxAssistantMessage(calls, { stopReason: "toolUse" });
	};
	harness.setResponses(Array.from({ length: options.steps * 3 }, () => answer));
	return run;
}

const summaryRequests = (run: Run): Request[] => run.requests.filter((request) => request.kind === "summary");

const aborted = (signal: AbortSignal | undefined): Promise<void> =>
	new Promise((resolve) => {
		if (signal?.aborted) resolve();
		else signal?.addEventListener("abort", () => resolve(), { once: true });
	});

async function compactions(run: Run) {
	return (await run.harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction");
}

/** Each marker is in the applied summary's input or in the last request, and in only one of them, once. */
function expectNothingLostOrDoubled(run: Run, applied: Request, markers: string[]): void {
	const last = run.requests.findLast((request) => request.kind === "turn");
	expect(
		markers.map((marker) => ({
			marker,
			copies: occurrences(applied.text, marker) + occurrences(last?.text ?? "", marker),
		})),
	).toEqual(markers.map((marker) => ({ marker, copies: 1 })));
}

describe("a summary for the hard limit is made while the run goes on", () => {
	it("applies the summary started between tool steps, so the run never waits for one", async () => {
		const run = await createRun({ steps: STEPS_PAST_THE_LIMIT });

		await run.harness.session.prompt("<prompt> read every part");

		// The request after result 14 leaves together with the summary.
		expect(run.order).toMatch(/^t{14,15}St+Ct+$/);
		const [compaction, ...others] = await compactions(run);
		expect(others).toEqual([]);
		expect(compaction.summary).toBe("summary 1");
		expect(compaction.tokensBefore).toBeGreaterThan(HARD_LIMIT);
		const { structuralYield } = compaction.details as { structuralYield: StructuralYield };
		expect(structuralYield).toEqual({
			savedTokens: structuralYield.savedTokens,
			tokensBefore: compaction.tokensBefore,
			savingsRatio: structuralYield.savedTokens / compaction.tokensBefore,
		});
		expectNothingLostOrDoubled(run, summaryRequests(run)[0], resultMarkers(STEPS_PAST_THE_LIMIT));
	});

	it("keeps text and tool results that arrive while the summary is being made", async () => {
		const run = await createRun({ steps: STEPS_PAST_THE_LIMIT });
		const summary = Promise.withResolvers<void>();
		run.harness.session.subscribe((event) => {
			if (event.type === "compaction_start") summary.resolve();
		});
		run.onRequest = async (request, index) => {
			if (request.kind === "summary") {
				await run.harness.session.steer("<steer> also check the last part");
				await summary.promise;
			} else if (index === 17) summary.resolve();
			return undefined;
		};

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+St{2,}Ct+$/);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 1" })]);
		expectNothingLostOrDoubled(run, summaryRequests(run)[0], [...resultMarkers(STEPS_PAST_THE_LIMIT), "<steer>"]);
	});

	it("drops the summary of a cancelled run and loses nothing when the work goes on", async () => {
		const run = await createRun({ steps: STEPS_PAST_THE_LIMIT });
		let cancelled: Promise<void> | undefined;
		const cancel = () => {
			cancelled ??= run.harness.session.abort();
		};
		run.harness.session.subscribe((event) => {
			if (event.type === "compaction_start") cancel();
		});
		run.onRequest = async (request, index) => {
			if (request.kind === "turn" && run.order.endsWith("St") && !cancelled) {
				cancel();
				await aborted(request.signal);
			}
			if (request.kind === "summary" && index === 1) await aborted(request.signal);
			return undefined;
		};

		await run.harness.session.prompt("<prompt> read every part");
		await cancelled;
		expect(run.order).toMatch(/^t+St$/);
		expect(summaryRequests(run)[0].signal?.aborted).toBe(true);
		await run.harness.session.prompt("<second-prompt> go on");

		expect(run.order).toMatch(/^t+StCSt+$/);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 2" })]);
		// The cancelled answer had asked for the step after result 15, so that one never ran.
		const ran = resultMarkers(STEPS_PAST_THE_LIMIT).filter((marker) => marker !== resultMarker(16));
		expectNothingLostOrDoubled(run, summaryRequests(run)[1], [...ran, "<second-prompt>"]);
	});

	it("applies it before a retry, which core compacts at the threshold already", async () => {
		const run = await createRun({ steps: 15, retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
		run.onRequest = async (request, index) =>
			request.kind === "turn" && index === 16
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" })
				: undefined;

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+St+Ct$/);
		expect(run.harness.eventsOfType("compaction_end").map((event) => event.reason)).toEqual(["pre_prompt"]);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 1" })]);
		expectNothingLostOrDoubled(run, summaryRequests(run)[0], resultMarkers(15));
	});

	it("leaves a step that jumps over the limit to the compaction at the limit", async () => {
		// Nine results stay below the start; the nine of step 10 land past the limit at once.
		const run = await createRun({ steps: 10, callsInStep: (step) => (step === 10 ? 9 : 1) });

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+CSt$/);
		expect(await compactions(run)).toEqual([
			expect.objectContaining({ details: expect.objectContaining({ origin: "core-route" }) }),
		]);
	});
});

const nothing = async (): Promise<void> => {};
// Cursor requests carry earlier results shortened, so only one step with many results reaches the start.
const CURSOR = { provider: "cursor", steps: 5, callsInStep: (step: number): number => (step === 5 ? 15 : 1) };
// The start is 31,232 and the limit 47,616, but only 27,008 tokens may stay after a compaction.
const SMALL_WINDOW = { contextWindow: 64_000, steps: 8, compaction: { keepRecentTokens: 20_000 } };

async function cancelAfterResult14(run: Run): Promise<void> {
	let results = 0;
	run.harness.session.subscribe((event) => {
		if (event.type === "tool_execution_end" && ++results === 14) void run.harness.session.abort();
	});
}

async function failThreeCompactions(run: Run): Promise<void> {
	for (const requestId of ["failed-1", "failed-2", "failed-3"]) {
		await run.harness.getExtensionRunner().emit({
			type: "session_compact",
			reason: "threshold",
			requestId,
			accepted: false,
			rejectionCause: "transient-failure",
			fromExtension: false,
			willRetry: false,
		});
	}
}

describe("a run that passes the start and ends below the limit", () => {
	it.each([
		["starts one summary", 1, {}, nothing],
		["starts none when compaction is off", 0, { compaction: { enabled: false } }, nothing],
		["starts none when background summaries are off", 0, { compaction: { speculativeEnabled: false } }, nothing],
		["starts none when the provider makes its own", 0, { provider: "openai", api: "openai-responses" }, nothing],
		["starts none on Cursor, which core never compacts at the limit of a run", 0, CURSOR, nothing],
		["starts none on a window too small to keep what follows", 0, SMALL_WINDOW, nothing],
		["starts none when it is cancelled at that step", 0, {}, cancelAfterResult14],
		["starts none while failures pause compaction", 0, {}, failThreeCompactions],
	] as const)("%s", async (_name, starts, options, arrange) => {
		const run = await createRun({ steps: 15, ...options });
		await arrange(run);

		await run.harness.session.prompt("<prompt> read every part");

		await flushCompactionLogs();
		const log = join(run.harness.tempDir, "agent", "logs", "compaction.log");
		expect(existsSync(log) ? occurrences(readFileSync(log, "utf8"), '"speculative_started"') : 0).toBe(starts);
	});
});

describe("a summary made during the run is not used", () => {
	it("when too much came after it to keep word for word", async () => {
		// The twelve results of step 15 alone are more than a compaction may leave.
		const run = await createRun({ steps: 15, callsInStep: (step) => (step === 15 ? 12 : 1) });

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+St?CSt$/);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 2" })]);
	});

	it("when making it failed, and the limit asks the model for another", async () => {
		const run = await createRun({ steps: STEPS_PAST_THE_LIMIT });
		run.onRequest = async (request, index) =>
			request.kind === "summary" && index === 1
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." })
				: undefined;

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+St+CSt+$/);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 2" })]);
	});

	it.each([
		["leave the context over the point where the next one starts", 35_000, {}],
		["overflow the limit again", 65_000, {}],
		// The new reserve puts the limit at 45,000, below the 51,808 that a compaction may leave otherwise.
		["overflow a limit that a new setting lowers", 28_000, { reserveTokens: 55_000, reserveScalingEnabled: false }],
	])("when the limit waited for it and its text would %s", async (_name, summaryTokens, newSettings) => {
		const run = await createRun({ steps: STEPS_PAST_THE_LIMIT });
		const limit = Promise.withResolvers<void>();
		run.harness.session.subscribe((event) => {
			if (event.type === "compaction_start") limit.resolve();
		});
		run.onRequest = async (request, index) => {
			if (request.kind === "turn" && index === 17)
				run.harness.settingsManager.applyOverrides({ compaction: newSettings });
			if (request.kind !== "summary" || index !== 1) return undefined;
			await limit.promise;
			return fauxAssistantMessage(`<summary>summary 1 ${"word ".repeat((summaryTokens * 4) / 5)}</summary>`);
		};

		await run.harness.session.prompt("<prompt> read every part");

		expect(
			run.harness
				.eventsOfType("compaction_end")
				.map(({ result, errorMessage }) => ({ summary: result?.summary.slice(0, 9), errorMessage })),
		).toEqual([{ summary: "summary 2", errorMessage: undefined }]);
		expect(run.order).toMatch(/^t+St+CSt+$/);
		expectNothingLostOrDoubled(run, summaryRequests(run)[1], resultMarkers(STEPS_PAST_THE_LIMIT));
	});

	it("when it replaces entries that a new setting keeps", async () => {
		const run = await createRun({ steps: STEPS_PAST_THE_LIMIT });
		run.onRequest = async (request, index) => {
			if (request.kind === "summary" && index === 1)
				run.harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 30_000 } });
			return undefined;
		};

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+St+CSt+$/);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 2" })]);
	});

	it("when a person asks for a compaction", async () => {
		const run = await createRun({ steps: 15 });
		await run.harness.session.prompt("<prompt> read every part");
		expect(run.order).toMatch(/^t+St*$/);

		await run.harness.session.compact();

		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 2" })]);
	});

	it("when the provider refuses the context as too long", async () => {
		const run = await createRun({ steps: 16 });
		run.onRequest = async (request, index) =>
			request.kind === "turn" && index === 17
				? fauxAssistantMessage("", {
						stopReason: "error",
						errorMessage: "Error Code context_too_large: Your input exceeds the context window of this model.",
					})
				: undefined;

		await run.harness.session.prompt("<prompt> read every part");

		expect(run.order).toMatch(/^t+St+CSt+$/);
		expect(await compactions(run)).toEqual([expect.objectContaining({ summary: "summary 2" })]);
	});
});
