import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import type { AgentSessionEvent } from "../../../src/core/agent-session.ts";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import {
	TURN_END_LIVENESS_ENTRY_TYPE,
	TURN_END_LIVENESS_EVENT,
	type TurnEndLivenessVerdict,
} from "../../../src/core/extensions/builtin/goal/turn-end-liveness.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../../../src/core/extensions/builtin/monitor-state-event.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";
import { nextSessionEvent, runToAgentIdle } from "../lifecycle-test-harness.ts";

// senpi#3863: at every turn end the goal extension publishes whether the session is waiting, continuing,
// stalled or done, from the outcomes the goal lane and the todo-owed backstop produced.

const harnesses: Harness[] = [];
afterEach(() => {
	for (const h of harnesses.splice(0)) h.cleanup();
});

type Probe = {
	readonly verdicts: TurnEndLivenessVerdict[];
	publishWakeSource(source: string, count: number): void;
	verdictAt(count: number, timeoutMs: number): Promise<TurnEndLivenessVerdict | "timeout">;
};

async function livenessHarness(options: HarnessOptions = {}): Promise<{ h: Harness; probe: Probe }> {
	const verdicts: TurnEndLivenessVerdict[] = [];
	const waiters = new Set<() => void>();
	let api: ExtensionAPI | undefined;
	const probe = (pi: ExtensionAPI): void => {
		api = pi;
		pi.events.on(TURN_END_LIVENESS_EVENT, (data) => {
			verdicts.push((data as { verdict: TurnEndLivenessVerdict }).verdict);
			for (const wake of [...waiters]) wake();
		});
	};
	const verdictAt = (count: number, timeoutMs: number): Promise<TurnEndLivenessVerdict | "timeout"> =>
		new Promise((resolve) => {
			const settle = (): void => {
				const verdict = verdicts[count - 1];
				if (verdict === undefined) return;
				clearTimeout(timer);
				waiters.delete(settle);
				resolve(verdict);
			};
			const timer = setTimeout(() => {
				waiters.delete(settle);
				resolve("timeout");
			}, timeoutMs);
			waiters.add(settle);
			settle();
		});
	const h = await createHarness({
		...options,
		extensionFactories: [...(options.extensionFactories ?? []), goalExtension, probe],
	});
	harnesses.push(h);
	const runner = h.getExtensionRunner();
	runner.setUIContext(runner.getUIContext(), "tui");
	return {
		h,
		probe: {
			verdicts,
			publishWakeSource: (source, activeCount) => api?.events.emit(WAKE_SOURCE_STATE_EVENT, { source, activeCount }),
			verdictAt,
		},
	};
}

function nextAgentStart(h: Harness, timeoutMs: number): Promise<"started" | "timeout"> {
	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			unsubscribe();
			resolve("timeout");
		}, timeoutMs);
		const unsubscribe = h.session.subscribe((event: AgentSessionEvent) => {
			if (event.type !== "agent_start") return;
			clearTimeout(timer);
			unsubscribe();
			resolve("started");
		});
	});
}

it("a goal with unmet work and nothing armed reports continuing and the host continues", async () => {
	const { h, probe } = await livenessHarness();
	h.setResponses([
		fauxAssistantMessage("Started on the docs."),
		fauxAssistantMessage([fauxToolCall("update_goal", { status: "complete" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("The docs are current."),
	]);

	await h.session.prompt("/goal Keep the docs current");
	expect(await probe.verdictAt(2, 10_000)).toEqual({ kind: "done" });

	expect(probe.verdicts).toEqual([{ kind: "continuing", via: "goal" }, { kind: "done" }]);
	expect(h.faux.state.callCount).toBe(3);
}, 20_000);

it("a running child holds the goal as waiting, and its completion wakes the parent once", async () => {
	const { h, probe } = await livenessHarness();
	probe.publishWakeSource("senpi-task", 1);
	h.setResponses([
		fauxAssistantMessage("Waiting for the review child."),
		fauxAssistantMessage([fauxToolCall("update_goal", { status: "complete" })], { stopReason: "toolUse" }),
		fauxAssistantMessage("Review merged."),
	]);

	await h.session.prompt("/goal Land the reviewed change");
	const first = await probe.verdictAt(1, 10_000);

	expect(first).toMatchObject({ kind: "waiting" });
	expect(first !== "timeout" && first.kind === "waiting" ? first.on : []).toEqual(
		expect.arrayContaining([{ kind: "wake-source", source: "senpi-task" }]),
	);
	expect(h.faux.state.callCount).toBe(1);

	const woken = nextAgentStart(h, 10_000);
	probe.publishWakeSource("senpi-task", 0);
	expect(await woken).toBe("started");
	expect(await probe.verdictAt(2, 10_000)).toEqual({ kind: "done" });
	expect(h.faux.state.callCount).toBe(3);
}, 20_000);

it("a turn the core will retry reports continuing via retry and records no stall", async () => {
	const { h, probe } = await livenessHarness({
		settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } },
	});
	h.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate_limit_error: slow down" }),
		fauxAssistantMessage("Here is the summary."),
	]);

	await h.session.prompt("summarize the open issues");
	expect(await probe.verdictAt(2, 10_000)).toEqual({ kind: "done" });

	expect(probe.verdicts).toEqual([{ kind: "continuing", via: "retry" }, { kind: "done" }]);
	expect(h.faux.state.callCount).toBe(2);
	expect(
		(await h.sessionManager.getEntries()).filter(
			(entry) => entry.type === "custom" && entry.customType === TURN_END_LIVENESS_ENTRY_TYPE,
		),
	).toEqual([]);
}, 20_000);

it("a turn that ends on a provider error records a durable stall with the reset time", async () => {
	const { h, probe } = await livenessHarness({ settings: { retry: { enabled: false } } });
	const reset = "2099-01-01T00:00:00.000Z";
	h.setResponses([
		fauxAssistantMessage("", { stopReason: "error", errorMessage: `usage limit reached; blocked until ${reset}` }),
	]);

	await h.session.prompt("summarize the open issues");
	await probe.verdictAt(1, 10_000);

	const expected = { kind: "stalled", reason: "provider-error", retryAtMs: Date.parse(reset) };
	expect(probe.verdicts).toEqual([expected]);
	const entries = (await h.sessionManager.getEntries()).filter(
		(entry) => entry.type === "custom" && entry.customType === TURN_END_LIVENESS_ENTRY_TYPE,
	);
	expect(entries.map((entry) => (entry as { data?: unknown }).data)).toEqual([
		{ verdict: expected, openWork: { kind: "none" } },
	]);
}, 20_000);

// senpi#3900: queue membership at agent_end does not tell us whether the input will run.
const queued = { kind: "waiting", on: [{ kind: "user-input-queued" }] } as const;
const kept = { ...queued, heldBy: "user-abort" } as const;
it.each([
	["abort", [{ kind: "held", reason: "user-abort" }]],
	[
		"abort with child",
		[{ kind: "waiting", on: [{ kind: "wake-source", source: "senpi-task" }], heldBy: "user-abort" }],
	],
	["keep queued", [kept, { kind: "done" }]],
	["Stop keeping person input", [kept, { kind: "held", reason: "session_hold" }]],
	["account hold", [{ kind: "stalled", reason: "provider-error" }]],
	["provider error", [queued, { kind: "done" }]],
] as const)("reports only admitted queue wakes after %s", async (outcome, expected) => {
	const { h, probe } = await livenessHarness({
		settings: { retry: { enabled: false }, compaction: { enabled: false } },
	});
	if (outcome === "abort with child") probe.publishWakeSource("senpi-task", 1);
	let stopped: Promise<void> | undefined;
	h.setResponses([
		async () => {
			await h.session.followUp("Next request", undefined, { source: "rpc", interactiveUser: true });
			if (outcome === "account hold" || outcome === "provider error") {
				const errorMessage =
					outcome === "account hold"
						? '429 {"error":{"type":"rate_limit_error","message":"You have hit your session limit; resets 11pm"}}'
						: "invalid_request_error: the request was malformed";
				return fauxAssistantMessage("", { stopReason: "error", errorMessage });
			}
			if (outcome === "Stop keeping person input") {
				const input = h.session.keepPersonQueuedThroughStop();
				stopped = h.session.stop().finally(() => input.release());
			} else {
				stopped = h.session.abort({ keepQueued: outcome === "keep queued" });
			}
			return fauxAssistantMessage("", { stopReason: "aborted" });
		},
		fauxAssistantMessage("Follow-up answered."),
	]);

	await runToAgentIdle(h, () => h.session.prompt("First request"));
	await stopped;
	if (outcome === "keep queued" || outcome === "Stop keeping person input") await probe.verdictAt(2, 10_000);
	await h.session.waitForSettledSessionWork();

	expect(h.faux.state.callCount).toBe(expected.length);
	expect(h.session.getFollowUpMessages()).toEqual(expected.length === 1 ? ["Next request"] : []);
	expect(probe.verdicts).toEqual(expected);
});

// senpi#3900: retry cancellation and a full abort reach the same queue admission after backoff.
it.each([
	["abort_retry", "a pending follow-up", [queued, { kind: "done" }], 1],
	["abort_retry", "a follow-up added during backoff", [queued, { kind: "done" }], 1],
	["abort_retry", "an accepted compaction before backoff", [queued, { kind: "done" }], 1],
	["abort", "an accepted compaction before backoff", [{ kind: "held", reason: "user-abort" }], 1],
	["keepQueued", "an accepted compaction before backoff", [kept, { kind: "done" }], 2],
] as const)("%s never replays the cancelled request with %s", async (action, timing, expected, settlements) => {
	const compact = timing === "an accepted compaction before backoff";
	// A slow notification observer can still be handling auto_retry_end on the next start.
	const notice = Promise.withResolvers<void>();
	const { h, probe } = await livenessHarness({
		models: [{ id: "primary", contextWindow: 30_000 }],
		settings: {
			retry: { enabled: true, maxRetries: 1, baseDelayMs: 60_000 },
			compaction: { enabled: false, reserveTokens: 15_000, keepRecentTokens: 1 },
		},
		extensionFactories: [
			(pi) => {
				pi.on("auto_retry_end", () => notice.promise);
				pi.on("session_before_compact", ({ preparation }) => ({
					compaction: {
						summary: "Prior work finished.",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
					},
				}));
			},
		],
	});
	if (compact) {
		h.setResponses([fauxAssistantMessage("Ready."), fauxAssistantMessage("Processed.")]);
		await runToAgentIdle(h, () => h.session.prompt("Start."));
		await runToAgentIdle(h, () => h.session.prompt("Prior context. ".repeat(4_700)));
	}
	const prior = h.faux.state.callCount;
	const followUp = () => h.session.followUp("Next request", undefined, { source: "rpc" });
	let stopped: Promise<void> | undefined;
	h.session.subscribe((event) => {
		if (event.type !== "auto_retry_start") return;
		if (timing === "a follow-up added during backoff") stopped = followUp().then(() => h.session.abortRetry());
		else if (action === "abort_retry") h.session.abortRetry();
		else stopped = h.session.abort({ keepQueued: action === "keepQueued" });
	});
	h.setResponses([
		async () => {
			if (timing !== "a follow-up added during backoff") await followUp();
			if (compact) h.session.setAutoCompactionEnabled(true);
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
		},
		fauxAssistantMessage("Answered."),
		fauxAssistantMessage("Unexpected extra request."),
	]);

	try {
		await runToAgentIdle(h, () => h.session.prompt("First request"));
		await stopped;
		await h.session.waitForSettledSessionWork();
	} finally {
		notice.resolve();
	}
	if (compact) expect(h.eventsOfType("compaction_end")).toMatchObject([{ reason: "threshold", accepted: true }]);
	expect(h.eventsOfType("auto_retry_end")).toMatchObject([{ success: false, finalError: "Retry cancelled" }]);
	const requests = h.faux
		.getCallLog()
		.slice(prior)
		.map((call) => getMessageText(call.context.messages.at(-1)));
	expect.soft(requests).toEqual(action === "abort" ? ["First request"] : ["First request", "Next request"]);
	expect.soft(h.session.getFollowUpMessages()).toEqual(action === "abort" ? ["Next request"] : []);
	expect.soft(h.eventsOfType("agent_settled").slice(prior)).toHaveLength(settlements);
	if (action === "abort_retry") expect.soft(h.eventsOfType("agent_idle").slice(prior)).toHaveLength(1);
	expect(probe.verdicts.slice(prior)).toEqual(expected);
});

// senpi#3900: the new prompt releases one slow handler and the rest of the old walk runs detached (omo#11419).
it("does not count a fresh prompt as a wake from cleared input while settlement handlers are still running", async () => {
	const held = Promise.withResolvers<void>();
	const holdFirstSettle = (pi: ExtensionAPI) => {
		let first = true;
		pi.on("agent_settled", async () => {
			if (!first) return;
			first = false;
			await held.promise;
		});
	};
	const { h, probe } = await livenessHarness({ extensionFactories: [holdFirstSettle, holdFirstSettle] });
	let stopped: Promise<void> | undefined;
	h.setResponses([
		async () => {
			await h.session.followUp("Discard this", undefined, { source: "rpc" });
			stopped = h.session.abort();
			return fauxAssistantMessage("", { stopReason: "aborted" });
		},
		fauxAssistantMessage("Fresh response."),
	]);
	const settled = nextSessionEvent(h, (event) => event.type === "agent_settled");
	try {
		const first = h.session.prompt("First request");
		await settled;
		h.session.clearQueue();
		await Promise.all([first, stopped, h.session.prompt("Fresh request")]);
		await h.session.waitForSettledSessionWork();
		expect(h.faux.getCallLog().map((call) => getMessageText(call.context.messages.at(-1)))).toEqual([
			"First request",
			"Fresh request",
		]);
		expect(probe.verdicts).toEqual([{ kind: "held", reason: "user-abort" }, { kind: "done" }]);
	} finally {
		held.resolve();
	}
});
