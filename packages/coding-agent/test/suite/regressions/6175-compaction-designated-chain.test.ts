import { fauxAssistantMessage, type FauxResponseFactory } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

const accountLimit =
	'429 {"error":{"type":"rate_limit_error","message":"You have hit your session limit; resets 11pm"}}';

/** senpi#6175: a session with a designated retry-fallback profile compacts only on its session model or its chain. */
describe("senpi#6175 compaction stays inside a designated session fallback profile", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
	});

	async function openSession(
		profile: Record<string, unknown> | undefined,
		{ spent = true, compactionModel }: { spent?: boolean; compactionModel?: string } = {},
	): Promise<{
		harness: Harness;
		requests: string[];
		compact: () => Promise<void>;
	}> {
		const harness = await createHarness({
			models: [{ id: "primary", contextWindow: 1_000_000, maxTokens: 32_000 }],
			tools: [],
			settings: { compaction: { keepRecentTokens: 1, model: compactionModel }, retry: { enabled: true } },
			fallbackNow: () => 0,
		});
		harnesses.push(harness);
		const primary = harness.getModel();
		harness.modelRegistry.registerProvider("other", {
			api: primary.api,
			apiKey: "faux-key",
			baseUrl: primary.baseUrl,
			models: [
				{
					id: "outside",
					name: "Outside",
					contextWindow: 1_000_000,
					maxTokens: 32_000,
					reasoning: false,
					input: ["text"],
					cost: primary.cost,
				},
				{
					id: "chain-rung",
					name: "Chain Rung",
					contextWindow: 1_000_000,
					maxTokens: 32_000,
					reasoning: false,
					input: ["text"],
					cost: primary.cost,
				},
			],
		});
		if (profile !== undefined) harness.settingsManager.applyOverrides({ retry: profile });
		harness.setResponses([
			spent
				? fauxAssistantMessage("", { stopReason: "error", errorMessage: accountLimit })
				: fauxAssistantMessage("first answer"),
		]);
		await harness.session.prompt("first turn");

		for (const text of ["large live context ".repeat(30_000), "continue"]) {
			harness.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
			const response = fauxAssistantMessage("earlier response");
			harness.sessionManager.appendMessage({
				...response,
				provider: primary.provider,
				model: primary.id,
				usage: { ...response.usage, input: 320_000, totalTokens: 321_000 },
			});
		}
		harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;

		const requests: string[] = [];
		const summarize: FauxResponseFactory = (_context, _options, _state, model) => {
			requests.push(`${model.provider}/${model.id}`);
			return fauxAssistantMessage("a summary");
		};
		harness.setResponses(Array.from({ length: 10 }, () => summarize));
		return { harness, requests, compact: async () => void (await harness.session.compact()) };
	}

	it("fails typed instead of compacting on an outside model when the designated chain is empty", async () => {
		const { harness, requests, compact } = await openSession({
			modelFallback: false,
			fallbackChains: { "faux/primary": [] },
		});

		await expect(compact()).rejects.toMatchObject({ name: "CompactionExecutionError", aborted: false });
		expect(requests).toEqual([]);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("retry.fallbackChains");
	});

	it("compacts on the designated chain rung instead of an outside model", async () => {
		const { harness, requests, compact } = await openSession({
			modelFallback: true,
			fallbackChains: { "faux/primary": ["other/chain-rung"] },
		});

		await expect(compact()).resolves.toBeUndefined();
		expect(requests[0]).toBe("other/chain-rung");
		expect(requests).not.toContain("other/outside");
		expect(
			(await harness.sessionManager.getEntries()).findLast((entry) => entry.type === "compaction"),
		).toMatchObject({ summary: expect.stringContaining("a summary") });
	});

	it.each([
		{
			session: "a designated session ignores",
			profile: { modelFallback: false, fallbackChains: { "faux/primary": [] } },
			used: "faux/primary",
		},
		{ session: "an unpinned session uses", profile: undefined, used: "other/outside" },
	])("$session a compaction.model outside its chain while its own account is healthy", async ({ profile, used }) => {
		const { requests, compact } = await openSession(profile, { spent: false, compactionModel: "other/outside" });

		await expect(compact()).resolves.toBeUndefined();
		expect(requests[0]).toBe(used);
	});

	it("keeps an unpinned session's existing outside-model compaction", async () => {
		const { requests, compact } = await openSession(undefined);

		await expect(compact()).resolves.toBeUndefined();
		expect(requests[0]).toBe("other/outside");
	});
});
