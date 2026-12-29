import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { clearForcedToolChoiceRefusals } from "@earendil-works/pi-ai/utils/tool-choice-fallback";
import { afterEach, describe, expect, it, vi } from "vitest";
import compactionExtension from "../../../src/core/extensions/builtin/compaction/index.ts";
import { recordSummaryUsage } from "../../../src/core/extensions/builtin/compaction/summary-usage.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";
import {
	createGatewaySession,
	startGateway,
	textChunk,
	UPSTREAM_ERROR_EVENT,
	writeSse,
} from "./9386-forced-tool-choice-harness.ts";

const none = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

type Dependencies = Parameters<typeof compactionExtension>[1];

async function sessionToCompact(options: HarnessOptions, dependencies?: Dependencies): Promise<Harness> {
	const harness = await createHarness({
		settings: { compaction: { enabled: true, keepRecentTokens: 1 } },
		extensionFactories: [(pi) => compactionExtension(pi, dependencies)],
		...options,
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	const model = harness.getModel();
	const user = (text: string, timestamp: number) =>
		harness.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp });
	user("refactor the parser", 1);
	harness.sessionManager.appendMessage({
		...fauxAssistantMessage("done"),
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: 2,
	});
	user("keep this turn", 3);
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
	return harness;
}

async function rows(harness: Harness) {
	return (await harness.sessionManager.getEntries()).filter((entry) => entry.type === "usage");
}

describe("a compaction's model calls are recorded (senpi#7686)", () => {
	it("writes one row for the call, before the compaction it made", async () => {
		const harness = await sessionToCompact({});
		harness.setResponses([fauxAssistantMessage("the summary")]);
		await harness.session.compact();

		const { provider, id } = harness.getModel();
		expect(await rows(harness)).toEqual([expect.objectContaining({ kind: "compaction", provider, model: id })]);
		expect((await rows(harness))[0]?.usage.totalTokens).toBeGreaterThan(0);
		const types = (await harness.sessionManager.getEntries()).map((entry) => entry.type);
		expect(types.indexOf("usage")).toBeLessThan(types.indexOf("compaction"));
	});

	it("writes a row for every call of a summary that is asked for again", async () => {
		const harness = await sessionToCompact({
			api: "anthropic-messages",
			models: [{ id: "thinker", reasoning: true }],
		});
		harness.setResponses([fauxAssistantMessage(""), fauxAssistantMessage("the summary")]);
		await harness.session.compact();
		expect(harness.faux.state.callCount).toBe(2);
		expect(await rows(harness)).toHaveLength(2);
	});

	it("writes a row for a summary that never becomes a compaction", async () => {
		const harness = await sessionToCompact({});
		const compaction = harness.session.compact();
		harness.setResponses([
			() => {
				harness.session.abortCompaction();
				return fauxAssistantMessage("too late");
			},
		]);
		await expect(compaction).rejects.toThrow();
		await vi.waitFor(async () => expect(await rows(harness)).toHaveLength(1));
		expect((await harness.sessionManager.getEntries()).some((entry) => entry.type === "compaction")).toBe(false);
	});

	it("reads and prices the usage of OpenAI's compact endpoint, cached tokens apart", async () => {
		const answer = {
			id: "resp",
			created_at: 1,
			object: "response.compaction",
			output: [{ type: "compaction", encrypted_content: "x" }],
			usage: { input_tokens: 1_000_000, input_tokens_details: { cached_tokens: 400_000 }, output_tokens: 100_000 },
		};
		const harness = await sessionToCompact(
			{
				api: "openai-responses",
				provider: "openai",
				models: [{ id: "gpt-5.4", cost: { input: 2, output: 10, cacheRead: 1, cacheWrite: 0 } }],
			},
			{
				fetch: async () =>
					new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } }),
			},
		);
		await harness.session.compact();
		const [row] = await rows(harness);
		expect(row).toMatchObject({
			provider: "openai",
			model: "gpt-5.4",
			usage: { input: 600_000, cacheRead: 400_000, output: 100_000, totalTokens: 1_100_000 },
		});
		expect(row?.usage.cost.total).toBeCloseTo(1.2 + 0.4 + 1);
	});

	it("writes a marked row for a call whose usage never arrived (senpi#9828)", async () => {
		const answer = {
			id: "resp",
			created_at: 1,
			object: "response.compaction",
			output: [{ type: "compaction", encrypted_content: "x" }],
		};
		for (const [reported, incomplete] of [
			[{}, true],
			[{ usage: { input_tokens: 0, output_tokens: 0 } }, undefined],
		] as const) {
			const harness = await sessionToCompact(
				{ api: "openai-responses", provider: "openai", models: [{ id: "gpt-5.4" }] },
				{
					fetch: async () =>
						new Response(JSON.stringify({ ...answer, ...reported }), {
							headers: { "content-type": "application/json" },
						}),
				},
			);
			await harness.session.compact();
			const written = await rows(harness);
			expect(written.map((row) => row.usage.incomplete)).toEqual(incomplete ? [true] : []);
			if (incomplete) expect(written[0]?.usage).toMatchObject({ input: 0, output: 0, totalTokens: 0 });
		}
	});

	it("names the model that was asked, although the session changed to another one meanwhile", async () => {
		const usage = { ...none, input: 5, totalTokens: 5 };
		const target = (id: string) => {
			const model = harness.getModel(id);
			if (!model) throw new Error(`missing model ${id}`);
			return model;
		};
		const harness = await sessionToCompact(
			{ api: "openai-responses", provider: "openai", models: [{ id: "gpt-5.4" }, { id: "gpt-5.5" }] },
			{
				streamRunner: () => ({
					result: async () => {
						await harness.session.setModel(target("gpt-5.5"));
						return { ...fauxAssistantMessage("no compaction in here"), usage };
					},
				}),
				fetch: async () => new Response("no", { status: 500 }),
			},
		);
		for (const id of ["gpt-5.4", "gpt-5.5"]) target(id).baseUrl = "https://api.openai.com/v1";
		await harness.session.compact().catch(() => undefined);
		expect((await rows(harness))[0]).toMatchObject({ provider: "openai", model: "gpt-5.4", usage });
	});

	it("does not keep a failed answer in the conversation when a row lands right after it", async () => {
		const gateway = await startGateway((request, _index, response) =>
			writeSse(
				response,
				request.toolChoice === undefined
					? [textChunk("whole"), textChunk("", "stop"), "[DONE]"]
					: [textChunk("half"), UPSTREAM_ERROR_EVENT],
			),
		);
		try {
			const harness = await createGatewaySession(harnesses, gateway.baseUrl, { withFallback: false });
			const stop = harness.session.subscribe((event) => {
				if (event.type !== "agent_end") return;
				stop();
				harness.sessionManager.appendUsage("compaction", "p", "m", { ...none, input: 5, totalTokens: 5 });
			});
			await harness.session.prompt("go");

			const { messages } = await harness.sessionManager.buildSessionContext();
			const answers = messages.flatMap((message) => (message.role === "assistant" ? [message.stopReason] : []));
			expect(answers).toEqual(["stop"]);
			expect(await rows(harness)).toHaveLength(1);
		} finally {
			clearForcedToolChoiceRefusals();
			await gateway.close();
		}
	});

	it("writes nothing for a provider that reports zero, and survives a closed session", () => {
		const model = { provider: "p", id: "m" };
		const recordUsage = vi.fn(() => {
			throw new Error("stale extension generation");
		});
		recordSummaryUsage({ recordUsage }, model, none);
		expect(recordUsage).not.toHaveBeenCalled();
		recordSummaryUsage({ recordUsage }, model, { ...none, input: 1, totalTokens: 1 });
		expect(recordUsage).toHaveBeenCalledOnce();
	});
});
