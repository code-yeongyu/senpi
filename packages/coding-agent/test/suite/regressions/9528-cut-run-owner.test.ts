/**
 * senpi#9528: whose run it is, once a retry, a compaction's resume or a restart's continuation goes on with it. A person
 * who ends the run while its next turn is still being admitted ends it for good, and a failure that was theirs is shown.
 */
import { copyFileSync } from "node:fs";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	createReductionHandoff,
	REDUCTION_RESUME_TYPE,
} from "../../../src/core/extensions/builtin/compaction/context-reduction-handoff.ts";
import { TTSR_INJECTION_CUSTOM_TYPE } from "../../../src/core/extensions/builtin/ttsr/types.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "../../../src/core/extensions/session-control-types.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { HOST_DRAIN_HOLD_KEY, restartHoldData } from "../../../src/core/host-restart-continuation.ts";
import { lastRunEnd } from "../../../src/core/lifecycle-history.ts";
import { type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { STOP_RESUME_CUSTOM_TYPE } from "../../../src/core/stop-resume-directive.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";
import {
	answer,
	asStart,
	cleanupKilledMidRun,
	continuedStart,
	killedMidRun,
	reopenContinued,
} from "./7020-killed-mid-run-support.ts";
import { within } from "./7020-live-park-support.ts";

const TURN_MS = 10_000;
const live: Harness[] = [];
afterEach(() => {
	cleanupKilledMidRun();
	for (const harness of live.splice(0).reverse()) harness.cleanup();
});

const failed = (errorMessage: string): AssistantMessage => ({
	...answer(""),
	content: [],
	stopReason: "error",
	errorMessage,
});
const LIMITED = failed("429 rate limited");
const OVERFLOW = failed("prompt is too long: 213462 tokens > 200000 maximum");
const LONG = fauxAssistantMessage("a long answer that is still streaming ".repeat(20));
const PROVIDER_HOLD = [{ key: "interrupted-run", data: { reason: "ended_on_provider_error" } }];

let copies = 0;
/** The bytes a SIGKILL at this instant leaves. */
function killed({ sessionManager }: Harness): string {
	const file = sessionManager.getSessionFile() ?? "";
	const copy = `${file}.${++copies}.jsonl`;
	copyFileSync(file, copy);
	return copy;
}

async function reopened(base: Harness, file: string) {
	const before = base.faux.state.callCount;
	const { h } = await reopenContinued(base, file);
	await h.session.waitForSettledSessionWork();
	await h.session.waitForIdle();
	return { calls: h.faux.state.callCount - before, holds: h.session.holds.map(({ key, data }) => ({ key, data })), h };
}
const pick = ({ calls, holds }: { calls: number; holds: unknown }) => ({ calls, holds });

/** A session whose summary is written at once; `admission` holds the admission of every turn after `arm`. */
async function session(options: HarnessOptions = {}) {
	let api: ExtensionAPI | undefined;
	let armed = false;
	const gate = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>();
	const harness = await createHarness({
		persistSession: true,
		...options,
		settings: {
			compaction: { keepRecentTokens: 1, reserveTokens: 0 },
			retry: { baseDelayMs: 60_000 },
			...options.settings,
		},
		extensionFactories: [
			(pi) => {
				api = pi;
				pi.on("session_before_compact", async ({ preparation }) => ({
					compaction: {
						summary: "summary",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						details: {},
					},
				}));
				pi.on("before_agent_start", async () => {
					if (!armed) return undefined;
					waiting.resolve();
					await gate.promise;
					return undefined;
				});
			},
			...(options.extensionFactories ?? []),
		],
	});
	live.push(harness);
	if (options.sessionManager === undefined) {
		harness.sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		harness.sessionManager.appendMessage(answer("earlier answer"));
		await harness.session.refreshContext();
		await harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	}
	return {
		harness,
		reduce: () => {
			if (api === undefined) throw new Error("the extension api was not captured");
			createReductionHandoff(api, "reduce").request(harness.getExtensionRunner().createContext());
		},
		arm: () => {
			armed = true;
		},
		waiting: waiting.promise,
		open: () => gate.resolve(),
	};
}

/** The bytes a SIGKILL leaves in the tick the `count`th response is on disk. */
function killedAtResponse({ session: live, ...rest }: Harness, stopReason: string, count = 1): Promise<string> {
	let seen = 0;
	return new Promise((resolve) => {
		live.subscribe((event) => {
			if (event.type !== "entry_appended" || event.entry.type !== "message") return;
			if (event.entry.message.role !== "assistant" || event.entry.message.stopReason !== stopReason) return;
			if (++seen === count) resolve(killed({ session: live, ...rest }));
		});
	});
}

const streaming = ({ session: live }: Harness): Promise<void> =>
	new Promise((resolve) => {
		live.subscribe((event) => event.type === "message_update" && resolve());
	});

const drainedRun = (saved: SessionManager): void => {
	saved.appendMessage({ role: "user", content: "go", timestamp: 3 });
	saved.appendCustomEntry("session-hold", {
		op: "add",
		kind: "unattended",
		key: HOST_DRAIN_HOLD_KEY,
		pauseSeq: 1,
		at: "2026-12-23T00:00:00.000Z",
	});
};

describe("a person ends the run while its next turn is being admitted (senpi#9528)", () => {
	it.each(["abort", "stop"] as const)("a restart's continuation never starts after %s", async (how) => {
		const { base, file } = await killedMidRun(drainedRun);
		const next = await session({
			siblingOf: base,
			sessionManager: SessionManager.open(file),
			sessionStartEvent: asStart(continuedStart),
		});
		next.arm();
		await next.harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
		await within(next.waiting, TURN_MS, "the continuation's admission");
		await next.harness.session[how]();
		const cut = killed(next.harness);
		expect((await reopened(base, cut)).calls).toBe(0);
		next.open();
		await next.harness.session.waitForSettledSessionWork();
		expect(next.harness.session.agent.hasQueuedMessages()).toBe(false);
		expect((await reopened(base, killed(next.harness))).calls).toBe(0);
	});

	it("a restart's continuation that waits for other session work never starts after an abort", async () => {
		const { base, file } = await killedMidRun(drainedRun);
		const next = await session({
			siblingOf: base,
			sessionManager: SessionManager.open(file),
			sessionStartEvent: asStart(continuedStart),
		});
		const { session: live, faux } = next.harness;
		const working = (live as unknown as { _beginSessionWork(name: string): () => void })._beginSessionWork("test");
		const before = faux.state.callCount;
		const sent = new Promise<void>((resolve) => {
			live.subscribe((event) => {
				if (event.type !== "entry_appended" || event.entry.type !== "custom") return;
				if (
					event.entry.customType === "work-custody" &&
					JSON.stringify(event.entry.data).includes(STOP_RESUME_CUSTOM_TYPE)
				)
					resolve();
			});
		});
		const bound = live.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
		await within(sent, TURN_MS, "the continuation");
		await live.abort();
		working();
		await bound;
		await live.waitForSettledSessionWork();
		await live.waitForIdle();
		expect(faux.state.callCount - before).toBe(0);
	});

	it("a compaction's resume never starts after an abort", async () => {
		const run = await session({ fauxStreamOptions: { tokensPerSecond: 1 } });
		run.harness.setResponses([LONG, answer("resumed")]);
		const started = streaming(run.harness);
		run.harness.session.prompt("send the reply").catch(() => undefined);
		await within(started, TURN_MS, "the answer's stream");
		run.arm();
		run.reduce();
		await within(run.waiting, TURN_MS, "the resume's admission");
		await run.harness.session.abort();
		expect((await reopened(run.harness, killed(run.harness))).calls).toBe(0);
		run.open();
		await run.harness.session.waitForSettledSessionWork();
		expect(run.harness.session.agent.hasQueuedMessages()).toBe(false);
		expect((await reopened(run.harness, killed(run.harness))).calls).toBe(0);
	});
});

describe("a person ends the run between its compaction and its next turn (senpi#9528)", () => {
	it.each([false, true])("while handlers read the summary (drained: %s)", async (drained) => {
		const reading = Promise.withResolvers<void>();
		const read = Promise.withResolvers<void>();
		const run = await session({
			fauxStreamOptions: { tokensPerSecond: 1 },
			extensionFactories: [
				(pi) => {
					pi.on("session_compact", async () => {
						reading.resolve();
						await read.promise;
					});
				},
			],
		});
		run.harness.setResponses([LONG, answer("resumed")]);
		const started = streaming(run.harness);
		run.harness.session.prompt("send the reply").catch(() => undefined);
		await within(started, TURN_MS, "the answer's stream");
		const before = run.harness.faux.state.callCount;
		run.reduce();
		await within(reading.promise, TURN_MS, "the summary");
		if (drained) run.harness.session.holdAutomaticTurns();
		await run.harness.session.abort();
		read.resolve();
		await run.harness.session.waitForSettledSessionWork();
		await run.harness.session.waitForIdle();
		expect(run.harness.faux.state.callCount - before).toBe(0);
		expect((await reopened(run.harness, killed(run.harness))).calls).toBe(0);
	});

	it.each(["abort", "stop"] as const)("while their own Resume is being admitted, by %s", async (how) => {
		const run = await session({ fauxStreamOptions: { tokensPerSecond: 1 } });
		run.harness.setResponses([LONG, answer("resumed")]);
		const started = streaming(run.harness);
		run.harness.session.prompt("send the reply").catch(() => undefined);
		await within(started, TURN_MS, "the answer's stream");
		await run.harness.session.stop();
		run.arm();
		run.harness.session.resumeSession().catch(() => undefined);
		await within(run.waiting, TURN_MS, "the Resume's admission");
		await run.harness.session[how]();
		expect((await reopened(run.harness, killed(run.harness))).calls).toBe(0);
		run.open();
	});
});

describe("a held resume belongs to the run that carries it (senpi#9528)", () => {
	it.each([
		["once its answer is written: it is over", "stop", []],
		["before it has done any work: it waits, visibly", undefined, ["repeated_restart_no_progress"]],
	] as const)("killed under a second drain %s", async (_moment, stopReason, reasons) => {
		const run = await session({ fauxStreamOptions: { tokensPerSecond: 1 } });
		run.harness.setResponses([LONG]);
		const started = streaming(run.harness);
		run.harness.session.prompt("send the reply").catch(() => undefined);
		await within(started, TURN_MS, "the answer's stream");
		run.harness.session.holdAutomaticTurns();
		const held = new Promise<void>((resolve) => {
			run.harness.session.subscribe((event) => event.type === "session_notice" && resolve());
		});
		run.reduce();
		await within(held, TURN_MS, "the held resume");

		const next = await session({
			siblingOf: run.harness,
			sessionManager: SessionManager.open(killed(run.harness)),
			sessionStartEvent: asStart(continuedStart),
		});
		next.harness.setResponses([answer("the answer")]);
		const cut = new Promise<string>((resolve) => {
			next.harness.session.subscribe((event) => {
				if (event.type === "agent_start") next.harness.session.holdAutomaticTurns();
				if (event.type !== "message_start" && event.type !== "entry_appended") return;
				const message = event.type === "message_start" ? event.message : undefined;
				if (stopReason === undefined && message?.role === "assistant") resolve(killed(next.harness));
				if (event.type !== "entry_appended" || event.entry.type !== "message") return;
				const written = event.entry.message;
				if (written.role === "assistant" && written.stopReason === stopReason) resolve(killed(next.harness));
			});
		});
		await next.harness.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
		const file = await within(cut, TURN_MS, "the continued run's cut");
		await next.harness.session.waitForSettledSessionWork();
		await next.harness.session.waitForIdle();
		const { calls, holds } = await reopened(run.harness, file);
		expect(calls).toBe(0);
		expect(holds.map(({ data }) => (data as { reason?: string } | undefined)?.reason)).toEqual(reasons);
	});
});

describe("a person's run killed before its provider failure was reported waits for them (senpi#9528)", () => {
	it("when a connector sent the message", async () => {
		const { harness } = await session();
		harness.setResponses([LIMITED]);
		const cut = killedAtResponse(harness, "error");
		harness.session
			.sendCustomMessage(
				{
					customType: SESSION_CONTROL_DELIVERY_TYPE,
					content: "please answer",
					display: true,
					details: {
						delivery_id: "d-1",
						source: "session_control",
						deliverAs: "followUp",
						sender: { kind: "external", platform: "chat" },
					},
				},
				{ triggerTurn: true },
			)
			.catch(() => undefined);
		expect(pick(await reopened(harness, await within(cut, TURN_MS, "the failure")))).toEqual({
			calls: 0,
			holds: PROVIDER_HOLD,
		});
	});

	it("when the failure came after a compaction's resume", async () => {
		const { harness, reduce } = await session({ fauxStreamOptions: { tokensPerSecond: 1 } });
		harness.setResponses([LONG, LIMITED]);
		const started = streaming(harness);
		harness.session.prompt("send the reply").catch(() => undefined);
		await within(started, TURN_MS, "the answer's stream");
		const cut = killedAtResponse(harness, "error");
		reduce();
		expect(pick(await reopened(harness, await within(cut, TURN_MS, "the failure")))).toEqual({
			calls: 0,
			holds: PROVIDER_HOLD,
		});
	});

	it("when the failure came after an overflow's compaction", async () => {
		const { harness } = await session();
		harness.setResponses([OVERFLOW, LIMITED]);
		const cut = killedAtResponse(harness, "error", 2);
		harness.session.prompt("send the reply").catch(() => undefined);
		expect(pick(await reopened(harness, await within(cut, TURN_MS, "the failure")))).toEqual({
			calls: 0,
			holds: PROVIDER_HOLD,
		});
	});

	it("and does not hold a goal's wake that fails after their failure was reported", async () => {
		const { harness } = await session({ settings: { retry: { enabled: false } } });
		harness.setResponses([LIMITED, LIMITED]);
		await harness.session.prompt("hello").catch(() => undefined);
		await harness.session.waitForIdle();
		const cut = killedAtResponse(harness, "error");
		harness.session
			.sendCustomMessage(
				{ customType: "goal-continuation", content: "go on", display: false },
				{ triggerTurn: true },
			)
			.catch(() => undefined);
		expect((await reopened(harness, await within(cut, TURN_MS, "the wake's failure"))).holds).toEqual([]);
	});
});

const TRUNCATING: HarnessOptions = { models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }] };

describe("an answer the output limit cut (senpi#9528)", () => {
	it("is not asked for again once it was the retry's own answer", async () => {
		const settling = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const { harness } = await session({
			...TRUNCATING,
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", async ({ messages }) => {
						const last = messages.at(-1);
						if (last?.role !== "assistant" || last.stopReason !== "length") return;
						settling.resolve();
						await gate.promise;
					});
				},
			],
		});
		harness.setResponses([
			OVERFLOW,
			fauxAssistantMessage("x".repeat(400), { stopReason: "length" }),
			answer("again"),
		]);
		harness.session.prompt("go").catch(() => undefined);
		await within(settling.promise, TURN_MS, "the retry's end");
		harness.session.holdAutomaticTurns();
		const stopping = harness.session.abortForHostShutdown();
		const cut = killed(harness);
		gate.resolve();
		await stopping;
		expect(pick(await reopened(harness, cut))).toEqual({ calls: 0, holds: [] });
		expect(pick(await reopened(harness, killed(harness)))).toEqual({ calls: 0, holds: [] });
	});
});

const entry = (fields: object): SessionEntry =>
	({ id: "e", parentId: null, timestamp: "2026-12-23T00:00:00.000Z", ...fields }) as SessionEntry;

it("a context Cursor refused as too large is an overflow, not a limit (senpi#9528)", () => {
	const message = { ...failed("resource_exhausted"), provider: "cursor" };
	expect(lastRunEnd.add({}, entry({ type: "message", message }))).toMatchObject({
		end: "overflowed",
		overflowed: true,
	});
});

it.each([REDUCTION_RESUME_TYPE, TTSR_INJECTION_CUSTOM_TYPE])(
	"a %s turn gives a crashing run no new tries (senpi#9528)",
	(customType) => {
		const aborted = entry({ type: "message", message: { role: "assistant", content: [], stopReason: "aborted" } });
		const continued = [
			entry({
				type: "custom_message",
				customType: STOP_RESUME_CUSTOM_TYPE,
				details: { resumeCause: "interrupted" },
			}),
			aborted,
			entry({ type: "custom", customType: "engine-turn-start", data: { customType } }),
			aborted,
		];
		const branch = [entry({ type: "message", message: { role: "user", content: "go" } }), aborted, ...continued];
		expect(restartHoldData(true, () => branch, true)).toEqual({ reason: "repeated_restart_no_progress" });
	},
);
