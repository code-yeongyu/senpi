/**
 * senpi#9528: a run whose response failed in a way the engine recovers from (a context that did not fit, an answer the
 * output limit cut) is cut at each moment of that recovery, and a run the engine cannot go on with stops being tried.
 */
import { copyFileSync } from "node:fs";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	createReductionHandoff,
	REDUCTION_RESUME_TYPE,
} from "../../../src/core/extensions/builtin/compaction/context-reduction-handoff.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { HOST_DRAIN_HOLD_KEY } from "../../../src/core/host-restart-continuation.ts";
import type { SessionManager } from "../../../src/core/session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../src/core/stop-resume-directive.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";
import {
	answer,
	cleanupKilledMidRun,
	engineStarted,
	killedMidRun,
	reopenContinued,
} from "./7020-killed-mid-run-support.ts";
import { within } from "./7020-live-park-support.ts";

const TURN_MS = 10_000;
const live: Harness[] = [];
afterEach(() => {
	cleanupKilledMidRun();
	for (const harness of live.splice(0)) harness.cleanup();
});

const failed = (errorMessage: string): AssistantMessage => ({
	...answer(""),
	content: [],
	stopReason: "error",
	errorMessage,
});
const OVERFLOW = failed("prompt is too long: 213462 tokens > 200000 maximum");
const LIMITED = failed("429 rate limited");

async function callsAfterReopen(base: Harness, file: string) {
	const before = base.faux.state.callCount;
	const { h } = await reopenContinued(base, file);
	// The reopen decides while it binds; what it started settles with the session's work.
	await h.session.waitForSettledSessionWork();
	await h.session.waitForIdle();
	return { calls: h.faux.state.callCount - before, holds: h.session.holds.map(({ key, data }) => ({ key, data })), h };
}

/** A person's message, under a drain unless `drained` is false, answered by `first`; its compaction waits for `release`. */
async function recovering(
	first: AssistantMessage,
	{ drained = true, ...options }: HarnessOptions & { drained?: boolean } = {},
) {
	const release = Promise.withResolvers<void>();
	const compacting = Promise.withResolvers<void>();
	const copies = new Map<string, string>();
	const harness = await createHarness({
		...options,
		persistSession: true,
		settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", async (event) => {
					compacting.resolve();
					await release.promise;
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
	const { session, sessionManager } = harness;
	const file = sessionManager.getSessionFile() ?? "";
	const kill = (moment: string): string => {
		const copy = `${file}.${moment}.jsonl`;
		copyFileSync(file, copy);
		copies.set(moment, copy);
		return copy;
	};
	sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
	sessionManager.appendMessage(answer("earlier answer"));
	await session.refreshContext();
	await session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	harness.setResponses([first, answer("recovered")]);
	session.subscribe((event) => {
		if (drained && event.type === "message_start" && event.message.role === "user") session.holdAutomaticTurns();
		if (event.type === "entry_appended" && event.entry.type === "message" && event.entry.message.role === "assistant")
			if (!copies.has("written")) kill("written");
		if (event.type === "compaction_start") kill("starting");
		if (event.type === "compaction_end") kill("compacted");
	});
	const prompt = session.prompt("send the reply").catch(() => undefined);
	await within(compacting.promise, TURN_MS, "the compaction");
	kill("summarizing");
	return {
		harness,
		session,
		copies,
		kill,
		finish: () => {
			release.resolve();
			return within(prompt, TURN_MS, "the retry");
		},
	};
}

describe("a cut in the engine's own recovery, under the drain hold (senpi#9528)", () => {
	it("an overflow's compaction: continues once from every moment of it", async () => {
		const run = await recovering(OVERFLOW);
		await run.finish();
		expect([...run.copies.keys()]).toEqual(["written", "starting", "summarizing", "compacted"]);
		for (const moment of ["written", "starting", "summarizing", "compacted"])
			expect({ moment, ...pick(await callsAfterReopen(run.harness, run.copies.get(moment) ?? "")) }).toEqual({
				moment,
				calls: 1,
				holds: [],
			});
	});

	it("an answer the output limit cut, compacted for to ask again: continues once after a kill or a SIGTERM", async () => {
		const run = await recovering(fauxAssistantMessage("partial response", { stopReason: "length" }), {
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
		});
		expect(pick(await callsAfterReopen(run.harness, run.copies.get("summarizing") ?? ""))).toEqual({
			calls: 1,
			holds: [],
		});
		const stopping = run.session.abortForHostShutdown();
		expect(pick(await callsAfterReopen(run.harness, run.kill("sigterm")))).toEqual({ calls: 1, holds: [] });
		await run.finish();
		await stopping;
	});
});

it("a crash in the compaction of a truncated answer waits for the person, at every reopen (senpi#9528)", async () => {
	const run = await recovering(fauxAssistantMessage("partial response", { stopReason: "length" }), {
		models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
		drained: false,
	});
	const file = run.copies.get("summarizing") ?? "";
	for (const open of ["first", "second", "third"]) {
		const { calls, h } = await callsAfterReopen(run.harness, file);
		expect({ open, calls, state: h.session.lifecycle.state }).toEqual({ open, calls: 0, state: "waiting_human" });
	}
	await run.finish();
});

const pick = ({ calls, holds }: { calls: number; holds: unknown }) => ({ calls, holds });

describe("a run the restart must not repeat (senpi#9528)", () => {
	it("a person's run killed before its provider failure was reported waits for them, naming the failure", async () => {
		const { base, file } = await killedMidRun(() => {}, { cutTool: false });
		base.sessionManager.appendMessage({ role: "user", content: "go", timestamp: 3 });
		base.sessionManager.appendMessage(LIMITED);
		expect(pick(await callsAfterReopen(base, file))).toEqual({
			calls: 0,
			holds: [{ key: "interrupted-run", data: { reason: "ended_on_provider_error" } }],
		});
	});

	it("a lane nobody asked, killed at the same moment, goes on with its next wake", async () => {
		const { base, file } = await killedMidRun(engineStarted, { cutTool: false });
		base.sessionManager.appendMessage(LIMITED);
		const { calls, holds, h } = await callsAfterReopen(base, file);
		expect({ calls, holds }).toEqual({ calls: 0, holds: [] });
		await h.session.sendCustomMessage(
			{ customType: "goal-continuation", content: "go on", display: false },
			{ triggerTurn: true },
		);
		await h.session.waitForIdle();
		expect(h.session.pausedNoticeCount).toBe(0);
	});

	it("a compaction that is not for the failed response does not make it repeatable", async () => {
		const { base, file } = await killedMidRun(engineStarted, { cutTool: false });
		const { sessionManager } = base;
		sessionManager.appendMessage(LIMITED);
		const records = await sessionManager.getEntries();
		const last = records.findLast((entry) => entry.type === "custom" && entry.customType === "session-lifecycle");
		if (last?.type !== "custom") throw new Error("no lifecycle record");
		sessionManager.appendCustomEntry("session-lifecycle", {
			...(last.data as object),
			seq: 9,
			runActive: false,
			interrupted: true,
		});
		sessionManager.appendCompaction("the person's own /compact", records[0]?.id ?? "", 10);
		expect(pick(await callsAfterReopen(base, file))).toEqual({
			calls: 0,
			holds: [{ key: "interrupted-run", data: { reason: "ended_on_provider_error" } }],
		});
	});

	it("a run that ends the engine whenever it compacts again is held after its first try", async () => {
		const drained = (saved: SessionManager): void => {
			saved.appendCustomEntry("session-hold", {
				op: "add",
				kind: "unattended",
				key: HOST_DRAIN_HOLD_KEY,
				pauseSeq: 1,
				at: "2026-12-23T00:00:00.000Z",
			});
		};
		const { base, file } = await killedMidRun(
			(saved) => {
				saved.appendMessage({ role: "user", content: "go", timestamp: 3 });
				saved.appendCustomMessageEntry(STOP_RESUME_CUSTOM_TYPE, "resumed", false, { resumeCause: "interrupted" });
				saved.appendCustomEntry("engine-turn-start", { customType: REDUCTION_RESUME_TYPE });
				saved.appendCustomMessageEntry(REDUCTION_RESUME_TYPE, "go on", false, {});
				drained(saved);
			},
			{ cutTool: false },
		);
		expect(pick(await callsAfterReopen(base, file))).toEqual({
			calls: 0,
			holds: [{ key: "interrupted-run", data: { reason: "repeated_restart_no_progress" } }],
		});
	});
});

it("a compacted run whose resume the engine refuses is recorded as over, not as running (senpi#9528)", async () => {
	let api: ExtensionAPI | undefined;
	const harness = await createHarness({
		persistSession: true,
		settings: { compaction: { keepRecentTokens: 1 } },
		fauxStreamOptions: { tokensPerSecond: 1 },
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.on("session_before_compact", async (event) => ({
					compaction: {
						summary: "summary",
						firstKeptEntryId: event.preparation.firstKeptEntryId,
						tokensBefore: event.preparation.tokensBefore,
						details: {},
					},
				}));
			},
		],
	});
	live.push(harness);
	const { session, sessionManager } = harness;
	sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
	sessionManager.appendMessage(answer("earlier answer"));
	await session.refreshContext();
	await session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	harness.setResponses([answer("a long answer that is still streaming ".repeat(20))]);
	const streaming = new Promise<void>((resolve) => {
		session.subscribe((event) => event.type === "message_update" && resolve());
	});
	session.prompt("send the reply").catch(() => undefined);
	await within(streaming, TURN_MS, "the answer's stream");
	// The engine-turn cap refuses the resume.
	(session as unknown as { _stopEngineTurn: () => boolean })._stopEngineTurn = () => true;
	const compacted = new Promise<void>((resolve) => {
		session.subscribe((event) => event.type === "compaction_end" && resolve());
	});
	if (api === undefined) throw new Error("the extension api was not captured");
	createReductionHandoff(api, "reduce").request(harness.getExtensionRunner().createContext());
	await within(compacted, TURN_MS, "the compaction");
	await session.waitForSettledSessionWork();
	const records = (await sessionManager.getEntries()).flatMap((entry) =>
		entry.type === "custom" && entry.customType === "session-lifecycle"
			? [entry.data as { interrupted?: boolean }]
			: [],
	);
	expect(records.at(-1)?.interrupted).toBe(false);
	expect(session.lifecycle.state).not.toBe("running");
});
