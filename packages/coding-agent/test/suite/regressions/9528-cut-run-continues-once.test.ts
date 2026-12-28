/**
 * senpi#9528: a run is cut while the engine itself had stopped its response (to compact, or because the host got
 * SIGTERM). Each case copies the live session's file at one moment, which is what a SIGKILL there leaves, and reopens
 * the copy as the next host does. Under the drain's hold such a run continues once; a run a person stopped never does.
 */
import { copyFileSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createReductionHandoff } from "../../../src/core/extensions/builtin/compaction/context-reduction-handoff.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";
import { cleanupKilledMidRun, reopenContinued } from "./7020-killed-mid-run-support.ts";
import { within } from "./7020-live-park-support.ts";

const TURN_MS = 10_000;
const live: Harness[] = [];

afterEach(() => {
	cleanupKilledMidRun();
	for (const harness of live.splice(0)) harness.cleanup();
});

/** A person's message whose answer is still streaming, on a host that drains. */
async function running(options: { drained?: boolean } = {}) {
	let api: ExtensionAPI | undefined;
	const summary = Promise.withResolvers<void>();
	const compacting = Promise.withResolvers<void>();
	const harness = await createHarness({
		persistSession: true,
		settings: { compaction: { keepRecentTokens: 1 } },
		fauxStreamOptions: { tokensPerSecond: 1 },
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.on("session_before_compact", async (event) => {
					compacting.resolve();
					await summary.promise;
					return {
						compaction: {
							summary: "summary",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					};
				});
			},
		],
	});
	live.push(harness);
	if (api === undefined) throw new Error("the extension api was not captured");
	const { session, sessionManager } = harness;
	sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
	sessionManager.appendMessage(fauxAssistantMessage("earlier answer"));
	await session.refreshContext();
	await session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	harness.setResponses([fauxAssistantMessage("a long answer that is still streaming ".repeat(20))]);
	const streaming = new Promise<void>((resolve) => {
		const unsubscribe = session.subscribe((event) => {
			if (event.type !== "message_update") return;
			unsubscribe();
			resolve();
		});
	});
	session.prompt("send the reply").catch(() => undefined);
	await within(streaming, TURN_MS, "the answer's stream");
	if (options.drained !== false) session.holdAutomaticTurns();
	const handoff = createReductionHandoff(api, "reduce");
	const file = sessionManager.getSessionFile();
	if (file === undefined) throw new Error("the session has no file");
	let copies = 0;
	return {
		harness,
		session,
		compacting: compacting.promise,
		compact: () => handoff.request(harness.getExtensionRunner().createContext()),
		/** Lets the compaction finish under the drain's hold, which keeps its resume as a notice. */
		async resumeHeld(): Promise<void> {
			const held = new Promise<void>((resolve) => {
				session.subscribe((event) => {
					if (event.type === "session_notice" && event.disposition === "notice_persisted") resolve();
				});
			});
			await within(compacting.promise, TURN_MS, "the summary request");
			summary.resolve();
			await within(held, TURN_MS, "the held resume");
		},
		/** The bytes a SIGKILL at this instant leaves. */
		killed: (): string => {
			const copy = `${file}.${++copies}.jsonl`;
			copyFileSync(file, copy);
			return copy;
		},
	};
}

/** Resolves in the tick the aborted response is on disk, before anything after it runs. */
function abortedWritten(harness: Harness): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "entry_appended") return;
			const entry = event.entry;
			if (entry.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "aborted")
				return;
			unsubscribe();
			resolve();
		});
	});
}

async function continuesOnce(base: Harness, file: string): Promise<void> {
	// The reopened session shares the live one's faux provider, whose own request counted already.
	const before = base.faux.state.callCount;
	const { h, turn } = await reopenContinued(base, file);
	await within(turn, TURN_MS, "the continued run's turn");
	await h.session.waitForIdle();
	expect(h.faux.state.callCount - before).toBe(1);
	expect(h.session.holds).toEqual([]);
	// The answered run is over: the next host starts nothing.
	const again = await reopenContinued(base, h.sessionManager.getSessionFile() ?? "");
	await again.h.session.waitForIdle();
	expect(again.h.faux.state.callCount - before).toBe(1);
}

async function staysEnded(base: Harness, file: string): Promise<void> {
	const before = base.faux.state.callCount;
	const { h } = await reopenContinued(base, file);
	await h.session.waitForIdle();
	expect(h.faux.state.callCount - before).toBe(0);
}

describe("a run cut while it compacts, under the drain hold (senpi#9528)", () => {
	it.each(["requested", "aborted", "summarizing", "resume held"] as const)(
		"continues once when killed with the compaction %s",
		async (moment) => {
			const run = await running();
			const aborted = abortedWritten(run.harness);
			run.compact();
			if (moment !== "requested") await within(aborted, TURN_MS, "the aborted response");
			if (moment === "summarizing" || moment === "resume held") {
				await within(run.compacting, TURN_MS, "the summary request");
				await run.session.waitForIdle().catch(() => undefined);
			}
			if (moment === "resume held") await run.resumeHeld();
			await continuesOnce(run.harness, run.killed());
		},
	);

	it("continues once when the drained host closed the session that waited with its held resume", async () => {
		const run = await running();
		run.compact();
		await run.resumeHeld();
		await run.session.abort({ closing: true });
		await continuesOnce(run.harness, run.killed());
	});

	it("continues once after a SIGTERM in the compaction", async () => {
		const run = await running();
		run.compact();
		await within(run.compacting, TURN_MS, "the summary request");
		await run.session.abortForHostShutdown();
		await continuesOnce(run.harness, run.killed());
	});

	it("without the drain hold it waits for the person instead of ending silently", async () => {
		const run = await running({ drained: false });
		run.compact();
		await within(run.compacting, TURN_MS, "the summary request");
		const before = run.harness.faux.state.callCount;
		const { h } = await reopenContinued(run.harness, run.killed());
		await h.session.waitForIdle();
		expect(h.faux.state.callCount - before).toBe(0);
		expect(h.session.holds.map(({ key }) => key)).toEqual(["interrupted-run"]);
	});
});

describe("a run cut by SIGTERM during a drain (senpi#9528)", () => {
	it("continues once when a second signal ends the host as soon as the response is aborted", async () => {
		const run = await running();
		const aborted = abortedWritten(run.harness);
		const stopping = run.session.abortForHostShutdown();
		await within(aborted, TURN_MS, "the aborted response");
		const file = run.killed();
		await stopping;
		await continuesOnce(run.harness, file);
		await continuesOnce(run.harness, run.killed());
	});
});

describe("a run a person ended (senpi#9528)", () => {
	it.each(["abort", "stop"] as const)("never continues after %s, killed before the abort settles", async (how) => {
		const run = await running();
		const ending = run.session[how]();
		const file = run.killed();
		await ending;
		await staysEnded(run.harness, file);
		await staysEnded(run.harness, run.killed());
	});

	it("never continues when the abort follows a SIGTERM that has not settled", async () => {
		const run = await running();
		const stopping = run.session.abortForHostShutdown();
		const ending = run.session.abort();
		const file = run.killed();
		await Promise.all([stopping, ending]);
		await staysEnded(run.harness, file);
		await staysEnded(run.harness, run.killed());
	});

	it("never continues when a SIGTERM in the compaction comes before the abort", async () => {
		const run = await running();
		run.compact();
		await within(run.compacting, TURN_MS, "the summary request");
		await run.session.abortForHostShutdown();
		await run.session.abort();
		await staysEnded(run.harness, run.killed());
	});

	it("never continues with a resume the drain had held", async () => {
		const run = await running();
		run.compact();
		await run.resumeHeld();
		await run.session.abort();
		await staysEnded(run.harness, run.killed());
	});

	it("never continues when SIGTERM follows the abort", async () => {
		const run = await running();
		const ending = run.session.abort();
		await run.session.abortForHostShutdown();
		await ending;
		await staysEnded(run.harness, run.killed());
	});

	it("never continues when the person aborts in the compaction", async () => {
		const run = await running();
		run.compact();
		await within(run.compacting, TURN_MS, "the summary request");
		const ending = run.session.abort();
		const file = run.killed();
		await ending;
		await staysEnded(run.harness, file);
	});
});
