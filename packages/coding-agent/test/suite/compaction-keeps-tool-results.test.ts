/**
 * senpi#9716: a summary request that was too large used to lose tool results without a word. Runs with fixed random
 * sizes, parallel calls and typed messages must account for everything the model was given: it is in the input of an
 * applied summary, or still in the conversation. The order of events is fixed too: a summary answers after a set
 * number of later requests, or when the run has to wait for it; no step waits for time.
 */
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { getMessageText, type Harness } from "./harness.ts";
import { createHarnessWithMinimalRequestPrefix } from "./minimal-request-prefix.ts";

const WINDOWS = [64_000, 100_000, 200_000];
const SEEDS = [1, 2, 3, 4];

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** A repeatable stream of numbers below `limit` (mulberry32). */
function fixedRandom(seed: number): (limit: number) => number {
	let state = Math.imul(seed, 2_654_435_761);
	return (limit) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
	};
}

async function randomRun(seed: number, contextWindow: number) {
	const random = fixedRandom(seed);
	const given: string[] = [];
	const mark = (kind: string): string => {
		const marker = `<${kind}-${given.length + 1}>`;
		given.push(marker);
		return marker;
	};
	const read: AgentTool = {
		name: "read_part",
		label: "Read part",
		description: "Read one part",
		parameters: Type.Object({}),
		execute: async () => {
			const words = Math.round(((600 + random(6_500)) * contextWindow) / 100_000);
			return { content: [{ type: "text", text: `${mark("result")}${"word ".repeat(words)}` }], details: {} };
		},
	};
	const harness = await createHarnessWithMinimalRequestPrefix({
		// Its append-only transcript gets no per-turn reduction, so the context climbs to the limit.
		provider: "anthropic-subscription",
		models: [{ id: "faux-1", contextWindow, maxTokens: 4_096 }],
		settings: { compaction: { keepRecentTokens: 6_000 }, retry: { enabled: false } },
		tools: [read],
		extensionFactories: [compactionExtension],
	});
	harnesses.push(harness);

	const summaryInputs: string[] = [];
	let waiting: { release: () => void; laterRequests: number } | undefined;
	const releaseSummary = () => {
		waiting?.release();
		waiting = undefined;
	};
	harness.session.subscribe((event) => {
		if (event.type === "compaction_start") releaseSummary();
	});
	const steps = 16 + random(16);
	let step = 0;
	const answer = async (context: Context) => {
		const text = context.messages.map(getMessageText).join("\n");
		if (/Respond with ONLY the <(summary|task-intent)>/.test(text)) {
			const number = summaryInputs.push(text);
			const laterRequests = random(4);
			// Held only while the run goes on beside it; a compaction that waits for its summary gets it at once.
			if (laterRequests > 0 && !harness.session.isCompacting) {
				await new Promise<void>((release) => {
					waiting = { release, laterRequests };
				});
			}
			return fauxAssistantMessage(`<summary>summary ${number}</summary>`);
		}
		if (waiting && --waiting.laterRequests <= 0) releaseSummary();
		if (step++ >= steps) return fauxAssistantMessage("done");
		if (random(9) === 0) await harness.session.steer(`${mark("typed")} go on`);
		const calls = random(3) === 0 ? 1 + random(4) : 1;
		return fauxAssistantMessage(
			Array.from({ length: calls }, () => fauxToolCall("read_part", {})),
			{ stopReason: "toolUse" },
		);
	};
	harness.setResponses(Array.from({ length: steps * 4 }, () => answer));

	await harness.session.prompt(`${mark("prompt")} read every part`);
	releaseSummary();
	await harness.session.waitForSettledSessionWork();

	const entries = await harness.sessionManager.getEntries();
	const applied = entries.flatMap((entry) => (entry.type === "compaction" ? [entry] : []));
	const summarized = applied.map((entry) => {
		const input = summaryInputs[Number(/summary (\d+)/.exec(entry.summary)?.[1]) - 1];
		if (input === undefined) throw new Error(`no request for the applied summary: ${entry.summary.slice(0, 80)}`);
		return input;
	});
	const conversation = harness.session.agent.state.messages.map(getMessageText);
	const seen = [...summarized, ...conversation].join("\n");
	return { given, compactions: applied.length, lost: given.filter((marker) => !seen.includes(marker)) };
}

it.each(WINDOWS)("loses no tool result and no message with a window of %i tokens", async (contextWindow) => {
	for (const seed of SEEDS) {
		const { given, compactions, lost } = await randomRun(seed, contextWindow);

		expect(compactions, `seed ${seed} has to compact`).toBeGreaterThan(0);
		expect(given.length).toBeGreaterThan(16);
		expect(lost, `seed ${seed}`).toEqual([]);
	}
});
