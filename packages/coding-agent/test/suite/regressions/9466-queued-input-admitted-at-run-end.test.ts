import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, type Harness } from "../harness.ts";

// senpi#9466: input with a clientMessageId is recorded before it is queued. When the run ended while that record was
// being written, the input landed on the idle session and nothing ever started it. Sibling of #8002, where an input
// hook outlived the run. The record is held open here until the run has settled, so nothing depends on timing.
describe("senpi#9466 input whose record is written as its run ends", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	/** From now on the next record waits, before it reaches the session file, until `release` is called. */
	function holdNextRecord({ sessionManager }: Harness) {
		const held = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const persistHeader = sessionManager.persistHeaderNow.bind(sessionManager);
		sessionManager.persistHeaderNow = async () => {
			sessionManager.persistHeaderNow = persistHeader;
			held.resolve();
			await released.promise;
			await persistHeader();
		};
		return { held: held.promise, release: () => released.resolve() };
	}

	/** Runs "first" and submits "second" from its `agent_end`, after the run looked at its queue for the last time. */
	async function submitAtRunEnd(streamingBehavior: "followUp" | "steer", releaseWhile: "ending" | "idle") {
		let second: Promise<void> | undefined;
		let disposition: string | undefined;
		let record: ReturnType<typeof holdNextRecord> | undefined;
		const harness = await createHarness({
			persistSession: true,
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", async () => {
						if (second !== undefined) return;
						record = holdNextRecord(harness);
						second = harness.session.prompt("second", {
							streamingBehavior,
							clientMessageId: "m-9466",
							promptDisposition: (next) => {
								disposition = next;
							},
						});
						// The input is on its way into the queue of a run that is still active.
						await record.held;
						if (releaseWhile === "idle") return;
						record.release();
						await second;
					});
				},
			],
		});
		harnesses.push(harness);
		const { session } = harness;
		harness.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);

		await session.prompt("first");
		if (releaseWhile === "idle") {
			await session.waitForIdle();
			record?.release();
		}
		await second;
		await session.waitForIdle();
		return {
			disposition,
			calls: harness.faux.getCallLog().length,
			answers: getAssistantTexts(harness),
			queued: session.pendingMessageCount,
			streaming: session.isStreaming,
		};
	}

	it.each([
		["followUp", "idle"],
		["steer", "idle"],
		["followUp", "ending"],
		["steer", "ending"],
	] as const)("starts one turn for a %s recorded while the run is %s", async (streamingBehavior, releaseWhile) => {
		expect(await submitAtRunEnd(streamingBehavior, releaseWhile)).toEqual({
			disposition: "queued",
			calls: 2,
			answers: ["first answer", "second answer"],
			queued: 0,
			streaming: false,
		});
	});

	it.each(["followUp", "steer"] as const)(
		"starts one turn for a %s recorded while auto-compaction ends",
		async (streamingBehavior) => {
			const compacting = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			const harness = await createHarness({
				persistSession: true,
				settings: { compaction: { keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async ({ preparation }) => {
							compacting.resolve();
							await finish.promise;
							return {
								compaction: {
									summary: "summary",
									firstKeptEntryId: preparation.firstKeptEntryId,
									tokensBefore: preparation.tokensBefore,
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			const { session } = harness;
			harness.setResponses([
				fauxAssistantMessage("one"),
				fauxAssistantMessage("two"),
				fauxAssistantMessage("three"),
			]);
			await session.prompt("first");
			await session.prompt("second");
			const compact: unknown = Reflect.get(session, "_runAutoCompaction");
			if (typeof compact !== "function") throw new Error("Expected AgentSession._runAutoCompaction");

			const compaction = Promise.resolve(compact.call(session, "threshold", false));
			await compacting.promise;
			const record = holdNextRecord(harness);
			const third = session.prompt("third", { streamingBehavior, clientMessageId: "m-9466" });
			await record.held;
			finish.resolve();
			await compaction;
			await session.waitForSessionWork();
			record.release();
			await third;
			await session.waitForIdle();

			expect({
				compacting: session.isCompacting,
				calls: harness.faux.getCallLog().length,
				answer: getAssistantTexts(harness).at(-1),
				queued: session.pendingMessageCount,
			}).toEqual({ compacting: false, calls: 3, answer: "three", queued: 0 });
		},
	);
});
