import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { projectModelUsabilityBudget } from "../../../src/core/extensions/builtin/compaction/model-usability-budget.ts";
import { planResumeSlice } from "../../../src/core/extensions/builtin/compaction/resume-slice.ts";
import { createHarness, type Harness } from "../harness.ts";

const TURNS = 12;
/**
 * About 1,500 estimated tokens a turn, so the whole transcript stays under the 20,000 a compaction keeps. The provider
 * counts both kinds of text as about four times that; the cut's own estimate notices it for Korean, not for JSON.
 */
const TEXTS = { JSON: '{"a":1},'.repeat(750), Korean: "작업 기록 ".repeat(1_000) };
/** What the provider reported for it: more than four tokens for each estimated one, as in the report. */
const REPORTED_TOKENS = 78_771;

/** A dense transcript on a roomy model, and a held switch to a 155,000-token model that reserves 65,536 for its answer. */
async function heldSwitch(text: string): Promise<Harness> {
	const harness = await createHarness({
		models: [
			{ id: "roomy", contextWindow: 1_000_000, maxTokens: 32_000 },
			{ id: "small", contextWindow: 155_000, maxTokens: 65_536 },
		],
	});
	const model = harness.getModel();
	const now = Date.now();
	for (let turn = 0; turn < TURNS; turn++) {
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `question ${turn} ${text}` }],
			timestamp: now - 100 + turn * 2,
		});
		const input = Math.round((REPORTED_TOKENS * (turn + 1)) / TURNS) - 100;
		harness.sessionManager.appendMessage({
			...fauxAssistantMessage(`answer ${turn}`),
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input,
				output: 100,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: input + 100,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: now - 99 + turn * 2,
		});
	}
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
	const target = harness.getModel("small");
	if (!target) throw new Error("missing switch target");
	await harness.session.setModel(target);
	expect(harness.session.pendingModelSwitch?.model.id).toBe("small");
	return harness;
}

describe.each(Object.entries(TEXTS))(
	"senpi#9737: a held switch measures the transcript in one unit (%s)",
	(_kind, text) => {
		const harnesses: Harness[] = [];
		afterEach(() => {
			while (harnesses.length > 0) harnesses.pop()?.cleanup();
		});

		it("summarizes the older history instead of cutting it", async () => {
			const harness = await heldSwitch(text);
			harnesses.push(harness);
			harness.setResponses([fauxAssistantMessage("summary of the earlier work"), fauxAssistantMessage("answered")]);

			await harness.session.prompt("continue");

			const compactions = (await harness.sessionManager.getEntries()).filter((entry) => entry.type === "compaction");
			expect(harness.eventsOfType("resume_context_reduced")).toEqual([]);
			expect(compactions).toHaveLength(1);
			expect(compactions[0]?.summary).toContain("summary of the earlier work");
			expect(harness.session.model?.id).toBe("small");
		});

		it("keeps what fits and names the switch when no summary can be written", async () => {
			const harness = await heldSwitch(text);
			harnesses.push(harness);
			harness.setResponses([
				{ ...fauxAssistantMessage(""), stopReason: "error", errorMessage: "invalid request: no summary" },
				fauxAssistantMessage("answered"),
			]);

			await harness.session.prompt("continue");

			const [reduced] = harness.eventsOfType("resume_context_reduced");
			expect(reduced?.tokensAfter).toBeGreaterThan(50_000);
			expect(reduced?.notice).toContain("small");
			expect(reduced?.notice).not.toContain("Restored");
			expect(harness.session.model?.id).toBe("small");
		});
	},
);

describe("senpi#9737: a slice of a Korean transcript", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** 60 turns of about 1,500 estimated tokens, which the cut counts as almost twice that. */
	async function sliceFor(tokenScale?: number) {
		const harness = await createHarness({ models: [{ id: "small", contextWindow: 72_000, maxTokens: 4_000 }] });
		harnesses.push(harness);
		for (let turn = 0; turn < 60; turn++) {
			const text = `${turn} ${TEXTS.Korean}`;
			harness.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: turn * 2 });
			harness.sessionManager.appendMessage({ ...fauxAssistantMessage(`answer ${turn}`), timestamp: turn * 2 + 1 });
		}
		const projection = projectModelUsabilityBudget({
			model: harness.getModel(),
			systemPrompt: "",
			tools: [],
			liveContextTokens: 90_000,
			compaction: harness.session.settingsManager.getCompactionSettings(),
		});
		// Everything the projection asks for beside the conversation itself.
		const budget = projection.contextWindow - (projection.requiredTokens - projection.liveContextTokens);
		const entries = await harness.sessionManager.getEntries();
		const plan = planResumeSlice({ entries, projection, ...(tokenScale === undefined ? {} : { tokenScale }) });
		return { filled: (plan?.tokensAfter ?? 0) / budget, dropped: plan?.droppedEntries ?? 0 };
	}

	it.each([1, 1.5])("fills the budget when the provider reported a scale of %s", async (tokenScale) => {
		const { filled, dropped } = await sliceFor(tokenScale);
		expect(filled).toBeGreaterThan(0.9);
		expect(filled).toBeLessThanOrEqual(1);
		expect(dropped).toBeGreaterThan(0);
	});

	it("keeps the cut's own, higher count when no scale was reported", async () => {
		// Korean text costs about four times its estimate, so filling the budget by the estimate would overflow the model.
		expect((await sliceFor()).filled).toBeLessThan(0.6);
	});
});
