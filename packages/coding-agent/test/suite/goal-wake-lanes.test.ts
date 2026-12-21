import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	GOAL_CACHE_WARMUP_ENTRY_TYPE,
	GOAL_MONITOR_BACKSTOP_DEFAULT_DELAY_MS,
} from "../../src/core/extensions/builtin/goal/cache-warm.ts";
import {
	GOAL_CONTINUATION_SCHEDULED_EVENT,
	GOAL_CONTINUATION_TIMER_STATE_EVENT,
} from "../../src/core/extensions/builtin/goal/monitor-continuation.ts";
import { GOAL_LIMIT_WAIT_WAKE_LIMIT } from "../../src/core/extensions/builtin/goal/provider-retry.ts";
import { readGoal, updateGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { TURN_DEADLINE_ENTRY_TYPE } from "../../src/core/turn-deadline.ts";
import { cleanAssistantStop, runGoalHandlers, waitForSentCount } from "./goal-monitor-test-harness.ts";
import {
	cleanupGoalWakeTempDirs,
	createGoalWakeContextState,
	createGoalWakeHarness,
	emitWakeSource,
	endGoalTurn,
	type GoalWakeContextState,
	type GoalWakeHarness,
	makeGoalWakeContext,
	runGoalWakeCommand,
	writeActiveGoal,
} from "./goal-wake-test-harness.ts";

const BACKSTOP_MS = GOAL_MONITOR_BACKSTOP_DEFAULT_DELAY_MS;
const HOUR_MS = 3_600_000;
const ASK_USER_TIMEOUT_MS = 1_800_000;

function goalRef(ctx: ExtensionContext) {
	return {
		baseDir: `${ctx.sessionManager.getSessionDir()}/extensions/goal`,
		threadId: ctx.sessionManager.getSessionId(),
	};
}

function providerFailure(errorMessage: string) {
	const base = cleanAssistantStop();
	if (base.role !== "assistant") throw new Error("Expected an assistant message");
	return {
		type: "agent_end" as const,
		aborted: false,
		willRetry: false,
		messages: [{ ...base, stopReason: "error" as const, errorMessage }],
	};
}

function limitFailure() {
	const base = cleanAssistantStop();
	if (base.role !== "assistant") throw new Error("Expected an assistant message");
	return {
		type: "agent_end" as const,
		aborted: false,
		willRetry: false,
		messages: [
			{
				...base,
				stopReason: "error" as const,
				errorMessage: "usage limit exceeded",
				providerDiagnostic: {
					category: "rate_limit" as const,
					evidence: "structured_status" as const,
					httpStatus: 429,
				},
			},
		],
	};
}

async function setup(options: {
	readonly threadId: string;
	readonly lanes: boolean;
	readonly sources?: ReadonlyArray<readonly [string, number]>;
	readonly cacheKeepAlive?: { readonly enabled: boolean };
	readonly state?: GoalWakeContextState;
	readonly notices?: string[];
}): Promise<{ harness: GoalWakeHarness; ctx: ExtensionContext; state: GoalWakeContextState }> {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	const harness = createGoalWakeHarness();
	const state = options.state ?? createGoalWakeContextState();
	const ctx = await makeGoalWakeContext({
		threadId: options.threadId,
		branch: harness.sessionBranch,
		cacheKeepAlive: options.cacheKeepAlive,
		state,
		notices: options.notices,
	});
	await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
	await writeActiveGoal(ctx, `goal-${options.threadId}`);
	if (options.lanes) await runGoalWakeCommand(harness, "lanes", ctx);
	for (const [source, count] of options.sources ?? []) {
		emitWakeSource(harness, source, count, source === "senpi-task" ? { kind: "children" } : {});
	}
	await harness.events.flush();
	return { harness, ctx, state };
}

function childCompletionMessage(): AgentMessage {
	return {
		role: "custom",
		customType: "senpi-task.completion",
		content: [{ type: "text", text: "child finished" }],
		display: true,
		timestamp: 0,
	} as AgentMessage;
}

function errorAssistantMessage(errorMessage = "connection reset") {
	const base = cleanAssistantStop();
	if (base.role !== "assistant") throw new Error("Expected an assistant message");
	return { ...base, stopReason: "error" as const, errorMessage };
}

function malformedToolUseMessage() {
	const base = cleanAssistantStop();
	if (base.role !== "assistant") throw new Error("Expected an assistant message");
	return { ...base, stopReason: "toolUse" as const };
}

async function parkedLanes(threadId: string): Promise<{
	harness: GoalWakeHarness;
	ctx: ExtensionContext;
	state: GoalWakeContextState;
	notices: string[];
}> {
	const notices: string[] = [];
	const { harness, ctx, state } = await setup({
		threadId,
		lanes: true,
		sources: [["senpi-task", 2]],
		state: createGoalWakeContextState(),
		notices,
	});
	await endGoalTurn(harness, ctx);
	notices.length = 0;
	await runGoalWakeCommand(harness, "status", ctx);
	expect(notices.at(-1)).toMatch(/parked by \/goal-wake lanes/i);
	return { harness, ctx, state, notices };
}

async function reloadGoalWake(
	harness: GoalWakeHarness,
	ctx: ExtensionContext,
	source: readonly [string, number] = ["terminal-monitors", 1],
): Promise<{ harness: GoalWakeHarness; ctx: ExtensionContext }> {
	await runGoalHandlers(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
	const next = createGoalWakeHarness();
	const nextCtx = await makeGoalWakeContext({
		threadId: ctx.sessionManager.getSessionId(),
		sessionDir: ctx.cwd,
		branch: [...harness.sessionBranch],
	});
	emitWakeSource(next, source[0], source[1], source[0] === "senpi-task" ? { kind: "children" } : {});
	await next.events.flush();
	await runGoalHandlers(next.handlers, "session_start", { type: "session_start", reason: "reload" }, nextCtx);
	return { harness: next, ctx: nextCtx };
}

function lastScheduledEvent(harness: GoalWakeHarness): Record<string, unknown> | undefined {
	return harness.events.emitted
		.filter((event) => event.channel === GOAL_CONTINUATION_SCHEDULED_EVENT)
		.map((event) => event.data as Record<string, unknown>)
		.at(-1);
}

async function acceptUserInput(harness: GoalWakeHarness, ctx: ExtensionContext, inputId: string): Promise<void> {
	await runGoalHandlers(
		harness.handlers,
		"input",
		{ type: "input", inputId, text: "work", source: "interactive" },
		ctx,
	);
	await runGoalHandlers(
		harness.handlers,
		"input_disposition",
		{ type: "input_disposition", inputId, disposition: "started" },
		ctx,
	);
}

async function expectNoMonitorWait(
	harness: GoalWakeHarness,
	ctx: ExtensionContext,
	notices: string[],
	label: string,
): Promise<void> {
	notices.length = 0;
	await runGoalWakeCommand(harness, "status", ctx);
	expect(notices.at(-1), label).toMatch(/Monitor timer: not armed\./);
	expect(notices.at(-1), label).not.toMatch(/parked|armed \(/i);
	const fireNow = harness.rpcHandlers.get("goal_continuation_fire_now");
	await expect(fireNow?.(undefined), label).resolves.toEqual({ fired: false, reason: "not_armed" });
	await runGoalWakeCommand(harness, "default", ctx);
	await expect(fireNow?.(undefined), label).resolves.toEqual({ fired: false, reason: "not_armed" });
}

describe("/goal-wake lanes (#8684)", () => {
	afterEach(async () => {
		vi.useRealTimers();
		await cleanupGoalWakeTempDirs();
	});

	it("keeps the old default: a live child still gets the 270 s periodic backstop", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-old-default",
			lanes: false,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		expect(harness.sent).toHaveLength(0);

		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(BACKSTOP_MS);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("suppresses every periodic paid follow-up for an hour while a notifying child is live", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-suppressed",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
		expect(harness.events.emitted.filter((event) => event.channel === "goal_continuation_resumed")).toHaveLength(0);
	});

	it("suppresses mixed child + monitor waits, then restores ordinary behavior when the child drains", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-mixed",
			lanes: true,
			sources: [
				["senpi-task", 1],
				["terminal-monitors", 1],
			],
		});
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);

		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(BACKSTOP_MS);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("keeps ordinary behavior when no child is live (terminal monitor only)", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-no-child",
			lanes: true,
			sources: [["terminal-monitors", 1]],
		});
		await endGoalTurn(harness, ctx);

		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(BACKSTOP_MS);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("takes effect on an already-armed timer when lanes is enabled before the child appears", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-armed-before-spawn",
			lanes: false,
			sources: [["terminal-monitors", 1]],
		});
		await endGoalTurn(harness, ctx);
		await vi.advanceTimersByTimeAsync(100_000);

		await runGoalWakeCommand(harness, "lanes", ctx);
		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
	});

	it("re-arms ordinary behavior immediately after /goal-wake default", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-toggle-off",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		await vi.advanceTimersByTimeAsync(100_000);
		expect(harness.sent).toHaveLength(0);

		await runGoalWakeCommand(harness, "default", ctx);
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(BACKSTOP_MS);
		await delivered;
		expect(harness.sent).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(1);
	});

	it("adds no paid follow-up while children remain", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-dedup-remaining",
			lanes: true,
			sources: [["senpi-task", 3]],
		});
		await endGoalTurn(harness, ctx);

		emitWakeSource(harness, "senpi-task", 2, { kind: "children" });
		await harness.events.flush();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(harness.sent, "after one of three children finished").toHaveLength(0);

		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();
		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent, "while one child remains").toHaveLength(0);
	});

	it("uses exactly one guarded drain recovery when the last child disappears silently", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-dedup-silent",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);

		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();

		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(1_000);
		await delivered;
		expect(harness.sent).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(1);
	});

	it("keeps the guarded silent drain after the production status command", async () => {
		const notices: string[] = [];
		const { harness, ctx } = await setup({
			threadId: "goal-wake-status-drain",
			lanes: true,
			sources: [["senpi-task", 1]],
			notices,
		});
		await endGoalTurn(harness, ctx);

		await runGoalWakeCommand(harness, "status", ctx);
		expect(notices.join("\n")).toMatch(/parked by \/goal-wake lanes/i);

		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(1_000);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("does not duplicate the drain when a delivered result owns the turn", async () => {
		const { harness, ctx, state } = await setup({
			threadId: "goal-wake-dedup-delivered",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);

		state.idle = false;
		await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(harness.sent, "the completion turn owns the drain").toHaveLength(0);
		expect(
			harness.events.emitted.filter(
				(event) =>
					event.channel === "goal_continuation_resumed" &&
					(event.data as { wakeCause?: string }).wakeCause === "sources-drained",
			),
		).toHaveLength(0);

		state.idle = true;
		await runGoalHandlers(
			harness.handlers,
			"agent_end",
			{ type: "agent_end", messages: [childCompletionMessage(), cleanAssistantStop()] },
			ctx,
		);
		await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
		expect(harness.sent, "one normal goal turn after the delivered result").toHaveLength(1);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent, "no late drain after the delivered result").toHaveLength(1);
	});

	it("does not duplicate the drain when a result is queued", async () => {
		const { harness, ctx, state } = await setup({
			threadId: "goal-wake-dedup-queued",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);

		state.pendingMessages = true;
		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(harness.sent, "the queued result owns the drain").toHaveLength(0);
		expect(
			harness.events.emitted.filter(
				(event) =>
					event.channel === "goal_continuation_resumed" &&
					(event.data as { wakeCause?: string }).wakeCause === "sources-drained",
			),
		).toHaveLength(0);
	});

	it("still honors the existing fire-now request while the periodic follow-up is suppressed", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-manual",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		expect(harness.sent).toHaveLength(0);

		const fireNow = harness.rpcHandlers.get("goal_continuation_fire_now");
		await expect(fireNow?.(undefined)).resolves.toMatchObject({ fired: true });
		expect(harness.sent).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(1);
	});

	it("reports held instead of firing when a direct input holds a parked monitor", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-parked-held",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);

		await runGoalHandlers(
			harness.handlers,
			"input",
			{ type: "input", inputId: "parked-held", text: "typing", source: "interactive" },
			ctx,
		);

		const fireNow = harness.rpcHandlers.get("goal_continuation_fire_now");
		await expect(fireNow?.(undefined)).resolves.toEqual({ fired: false, reason: "held" });
		expect(harness.sent).toHaveLength(0);

		await runGoalHandlers(
			harness.handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "parked-held", disposition: "rejected" },
			ctx,
		);
		await expect(fireNow?.(undefined)).resolves.toMatchObject({ fired: true, kind: "monitor" });
		expect(harness.sent).toHaveLength(1);
	});

	it("re-parks the suppressed wait after a real user turn and still drains once", async () => {
		const { harness, ctx, state } = await setup({
			threadId: "goal-wake-real-user-turn",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);

		await runGoalHandlers(
			harness.handlers,
			"input",
			{ type: "input", inputId: "real-user-turn", text: "do a step", source: "interactive" },
			ctx,
		);
		await runGoalHandlers(
			harness.handlers,
			"input_disposition",
			{ type: "input_disposition", inputId: "real-user-turn", disposition: "started" },
			ctx,
		);
		state.idle = false;
		await endGoalTurn(harness, ctx);
		state.idle = true;
		await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);

		const beforeDrain = harness.sent.length;
		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();
		const delivered = waitForSentCount(harness, beforeDrain + 1);
		await vi.advanceTimersByTimeAsync(1_000);
		await delivered;
		expect(harness.sent).toHaveLength(beforeDrain + 1);
	});

	it.each(["settled", "required-compaction"] as const)(
		"clears a parked lanes wait after accepted user input with pending messages (%s)",
		async (continuation) => {
			const { harness, ctx, state, notices } = await parkedLanes("goal-wake-stale-queue");
			await acceptUserInput(harness, ctx, "stale-queue");
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			state.pendingMessages = true;
			await runGoalHandlers(
				harness.handlers,
				"agent_end",
				{ type: "agent_end", willRetry: false, continuation, messages: [cleanAssistantStop()] },
				ctx,
			);
			state.pendingMessages = false;
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
			await expectNoMonitorWait(harness, ctx, notices, continuation);
		},
	);

	it.each(["settled", "required-compaction"] as const)(
		"clears a parked lanes wait after accepted user input ends with willRetry (%s)",
		async (continuation) => {
			const { harness, ctx, notices } = await parkedLanes("goal-wake-stale-user-retry");
			await acceptUserInput(harness, ctx, "stale-user-retry");
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			await runGoalHandlers(
				harness.handlers,
				"agent_end",
				{
					type: "agent_end",
					willRetry: true,
					continuation,
					messages: [errorAssistantMessage()],
				},
				ctx,
			);
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
			await expectNoMonitorWait(harness, ctx, notices, continuation);
		},
	);

	it.each(["settled", "required-compaction"] as const)(
		"clears a parked lanes wait after a non-user delivery ends with willRetry (%s)",
		async (continuation) => {
			const { harness, ctx, notices } = await parkedLanes("goal-wake-stale-delivery-retry");
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			await runGoalHandlers(
				harness.handlers,
				"agent_end",
				{
					type: "agent_end",
					willRetry: true,
					continuation,
					messages: [errorAssistantMessage()],
				},
				ctx,
			);
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
			await expectNoMonitorWait(harness, ctx, notices, continuation);
		},
	);

	it.each(["settled", "required-compaction"] as const)(
		"clears a parked lanes wait on afterProviderFailure with willRetry for a non-user delivery (%s)",
		async (continuation) => {
			const { harness, ctx, notices } = await parkedLanes("goal-wake-stale-provider-failure");
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			await runGoalHandlers(
				harness.handlers,
				"agent_end",
				{
					type: "agent_end",
					willRetry: true,
					continuation,
					messages: [malformedToolUseMessage()],
				},
				ctx,
			);
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
			await expectNoMonitorWait(harness, ctx, notices, continuation);
		},
	);

	it("clears a parked lanes wait after a deadline stop", async () => {
		const { harness, ctx, notices } = await parkedLanes("goal-wake-stale-deadline");
		harness.sessionBranch.push(
			{
				type: "message",
				id: "deadline-user",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: { role: "user", content: [] },
			} as unknown as SessionEntry,
			{
				type: "custom",
				id: "deadline-stop",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				customType: TURN_DEADLINE_ENTRY_TYPE,
				data: { kind: "inactivity", limitMs: 120_000, elapsedMs: 120_000, at: 0 },
			} as unknown as SessionEntry,
		);
		await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
		await runGoalHandlers(
			harness.handlers,
			"agent_end",
			{
				type: "agent_end",
				aborted: true,
				abortSource: "system",
				willRetry: false,
				continuation: "settled",
				messages: [{ ...cleanAssistantStop(), stopReason: "aborted" }],
			},
			ctx,
		);
		await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
		await expectNoMonitorWait(harness, ctx, notices, "deadline");
	});

	it("does not revive a stopped parked wait from a fresh idle source snapshot", async () => {
		const notices: string[] = [];
		const { harness, ctx } = await setup({
			threadId: "goal-wake-stop-snapshot",
			lanes: true,
			sources: [["senpi-task", 1]],
			notices,
		});
		await endGoalTurn(harness, ctx);
		await runGoalHandlers(harness.handlers, "session_abort", { type: "session_abort" }, ctx);

		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();

		await updateGoal(goalRef(ctx), { status: "active" }, "user");
		notices.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		const status = notices.join("\n");
		expect(status).toMatch(/Monitor timer: not armed\./);
		expect(status).not.toMatch(/parked/i);

		const fireNow = harness.rpcHandlers.get("goal_continuation_fire_now");
		await expect(fireNow?.(undefined)).resolves.toEqual({ fired: false, reason: "not_armed" });
	});

	it("does not suppress a provider retry while a child is live", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-provider-retry",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		const failTurn = async () => {
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			await runGoalHandlers(
				harness.handlers,
				"agent_end",
				providerFailure("server_error: upstream unavailable"),
				ctx,
			);
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
		};

		await failTurn();
		expect(harness.sent).toHaveLength(1);
		await failTurn();
		expect(harness.sent).toHaveLength(1);

		const delivered = waitForSentCount(harness, 2);
		await vi.advanceTimersByTimeAsync(15_000);
		await delivered;
		expect(harness.sent).toHaveLength(2);
	});

	it("reaches the provider limit park through real limit retries", async () => {
		const notices: string[] = [];
		const { harness, ctx } = await setup({
			threadId: "goal-wake-limit-park-timer",
			lanes: true,
			sources: [["senpi-task", 1]],
			notices,
		});
		await endGoalTurn(harness, ctx);

		const failLimitTurn = async () => {
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			await runGoalHandlers(harness.handlers, "agent_end", limitFailure(), ctx);
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
		};

		for (let attempt = 1; attempt <= GOAL_LIMIT_WAIT_WAKE_LIMIT + 1; attempt += 1) {
			await failLimitTurn();
			if (attempt <= GOAL_LIMIT_WAIT_WAKE_LIMIT) {
				const delivered = waitForSentCount(harness, attempt);
				await vi.advanceTimersByTimeAsync(30 * 60_000);
				await delivered;
			}
		}

		expect(harness.sent).toHaveLength(GOAL_LIMIT_WAIT_WAKE_LIMIT);
		expect(notices.some((message) => message.includes("through 48 re-checks"))).toBe(true);

		notices.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		const status = notices.join("\n");
		expect(status).toMatch(/Monitor timer: not armed\./);
		expect(status).not.toMatch(/parked by \/goal-wake lanes/i);

		const before = harness.sent.length;
		const fireNow = harness.rpcHandlers.get("goal_continuation_fire_now");
		await expect(fireNow?.(undefined)).resolves.toEqual({ fired: false, reason: "not_armed" });
		expect(harness.sent).toHaveLength(before);
	});

	it("does not let a stale lanes monitor bypass a provider limit park from external turns", async () => {
		const notices: string[] = [];
		const { harness, ctx } = await setup({
			threadId: "goal-wake-limit-park-external",
			lanes: true,
			sources: [["senpi-task", 1]],
			notices,
		});
		await endGoalTurn(harness, ctx);

		const failLimitTurn = async () => {
			await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
			await runGoalHandlers(harness.handlers, "agent_end", limitFailure(), ctx);
			await runGoalHandlers(harness.handlers, "agent_settled", { type: "agent_settled" }, ctx);
		};

		for (let attempt = 1; attempt <= GOAL_LIMIT_WAIT_WAKE_LIMIT + 1; attempt += 1) {
			await failLimitTurn();
		}

		expect(harness.sent).toHaveLength(0);
		expect(notices.some((message) => message.includes("through 48 re-checks"))).toBe(true);

		notices.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		const status = notices.join("\n");
		expect(status).toMatch(/Monitor timer: not armed\./);
		expect(status).not.toMatch(/parked by \/goal-wake lanes/i);

		const before = harness.sent.length;
		const fireNow = harness.rpcHandlers.get("goal_continuation_fire_now");
		await expect(fireNow?.(undefined)).resolves.toEqual({ fired: false, reason: "not_armed" });
		expect(harness.sent).toHaveLength(before);
	});

	it("does not suppress a pending question's own deadline while a child is live", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-question",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		harness.events.emit("wake_source_state", {
			source: "ask-user",
			activeCount: 1,
			items: [{ id: "question-1", deadlineAtMs: ASK_USER_TIMEOUT_MS }],
		});
		await harness.events.flush();
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(ASK_USER_TIMEOUT_MS - 1);
		expect(harness.sent).toHaveLength(0);
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("keeps a user Stop effective: the suppressed wait never revives", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-stop",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		await runGoalHandlers(harness.handlers, "session_abort", { type: "session_abort" }, ctx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
		expect(["paused", "blocked"]).toContain((await readGoal(goalRef(ctx)))?.status);
	});

	it("cancels a suppressed wait when the goal is cleared", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-clear",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		await runGoalHandlers(harness.handlers, "session_stop", { type: "session_stop" }, ctx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
		expect(await readGoal(goalRef(ctx))).toBeNull();
	});

	it("adds no cache pings of its own while goal follow-ups are suppressed", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-no-warm",
			lanes: true,
			sources: [["senpi-task", 1]],
			cacheKeepAlive: { enabled: false },
		});
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
		expect(harness.warm).not.toHaveBeenCalled();
	});

	it("leaves the opt-in cache-keepalive independent while goal follow-ups are suppressed", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-keepalive",
			lanes: true,
			sources: [["senpi-task", 1]],
			cacheKeepAlive: { enabled: true },
		});
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(239_999);
		expect(harness.warm).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(harness.warm).toHaveBeenCalledOnce();
		expect(harness.sent).toHaveLength(0);
	});

	it("survives a reload without firing the retired generation's callback", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-reload",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		await vi.advanceTimersByTimeAsync(100_000);

		await runGoalHandlers(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		const next = createGoalWakeHarness();
		const nextCtx = await makeGoalWakeContext({
			threadId: ctx.sessionManager.getSessionId(),
			sessionDir: ctx.cwd,
			branch: await ctx.sessionManager.getBranch(),
		});
		emitWakeSource(next, "senpi-task", 1, { kind: "children" });
		await next.events.flush();
		await runGoalHandlers(next.handlers, "session_start", { type: "session_start", reason: "reload" }, nextCtx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
		expect(next.sent).toHaveLength(0);
	});
});

describe("/goal-wake interval override and lanes parking (#9259)", () => {
	afterEach(async () => {
		vi.useRealTimers();
		await cleanupGoalWakeTempDirs();
	});

	it("uses the session interval override for the default-mode backstop and re-arms an armed wait", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-default",
			lanes: false,
			sources: [["terminal-monitors", 1]],
		});
		await endGoalTurn(harness, ctx);
		await vi.advanceTimersByTimeAsync(100_000);
		expect(harness.sent).toHaveLength(0);

		await runGoalWakeCommand(harness, "timing 10", ctx);
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(600_000 - 1);
		expect(harness.sent).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("applies a bare <minutes> override to the backstop in default mode", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-bare",
			lanes: false,
			sources: [["terminal-monitors", 1]],
		});
		await runGoalWakeCommand(harness, "5m", ctx);
		await endGoalTurn(harness, ctx);

		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(299_999);
		expect(harness.sent).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("keeps lanes parking while a child is live and applies the interval override after park release", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-lanes-release",
			lanes: true,
			sources: [
				["senpi-task", 1],
				["terminal-monitors", 1],
			],
		});
		await runGoalWakeCommand(harness, "timing 10", ctx);
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);

		emitWakeSource(harness, "senpi-task", 0, { kind: "children" });
		await harness.events.flush();
		await vi.advanceTimersByTimeAsync(600_000 - 1);
		expect(harness.sent).toHaveLength(0);
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("keeps the pending question deadline ahead of the session interval override while lanes are live", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-question",
			lanes: true,
			sources: [["senpi-task", 1]],
		});
		await runGoalWakeCommand(harness, "timing 1", ctx);
		harness.events.emit("wake_source_state", {
			source: "ask-user",
			activeCount: 1,
			items: [{ id: "question-1", deadlineAtMs: ASK_USER_TIMEOUT_MS }],
		});
		await harness.events.flush();
		await endGoalTurn(harness, ctx);

		await vi.advanceTimersByTimeAsync(ASK_USER_TIMEOUT_MS - 1);
		expect(harness.sent).toHaveLength(0);
		const delivered = waitForSentCount(harness, 1);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(harness.sent).toHaveLength(1);
	});

	it("applies /goal-wake lanes <minutes> in one park decision without a re-arm flicker", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-combined-park",
			lanes: false,
			sources: [["senpi-task", 1]],
		});
		await endGoalTurn(harness, ctx);
		expect(
			harness.events.emitted.filter((event) => event.channel === GOAL_CONTINUATION_SCHEDULED_EVENT),
		).toHaveLength(1);
		const warmupBefore = harness.entries.filter((entry) => entry.customType === GOAL_CACHE_WARMUP_ENTRY_TYPE).length;
		const eventMark = harness.events.emitted.length;

		await runGoalWakeCommand(harness, "lanes 10", ctx);

		const after = harness.events.emitted.slice(eventMark);
		expect(after.filter((event) => event.channel === GOAL_CONTINUATION_SCHEDULED_EVENT)).toEqual([]);
		expect(
			after.filter((event) => event.channel === GOAL_CONTINUATION_TIMER_STATE_EVENT).map((event) => event.data),
		).toEqual([{ armed: false, kind: "monitor", reason: "goal-wake-lanes" }]);
		expect(harness.entries.filter((entry) => entry.customType === GOAL_CACHE_WARMUP_ENTRY_TYPE)).toHaveLength(
			warmupBefore,
		);

		await vi.advanceTimersByTimeAsync(HOUR_MS);
		expect(harness.sent).toHaveLength(0);
	});

	it("persists an interval re-arm so a reload past the old deadline still waits the active interval", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-reload-extend",
			lanes: false,
			sources: [["terminal-monitors", 1]],
		});
		await endGoalTurn(harness, ctx);
		await vi.advanceTimersByTimeAsync(100_000);
		await runGoalWakeCommand(harness, "30", ctx);

		await vi.advanceTimersByTimeAsync(200_000); // t=300s, past the old 270s deadline
		const reloaded = await reloadGoalWake(harness, ctx);

		await vi.advanceTimersByTimeAsync(1_000);
		expect(reloaded.harness.sent).toHaveLength(0);
		expect(lastScheduledEvent(reloaded.harness)).toEqual(
			expect.objectContaining({ delayMs: 1_800_000, dueAtMs: 1_900_000, iteration: 1 }),
		);
		const delivered = waitForSentCount(reloaded.harness, 1);
		await vi.advanceTimersByTimeAsync(1_599_000 - 1);
		expect(reloaded.harness.sent).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(reloaded.harness.sent).toHaveLength(1);
	});

	it("persists a reset re-arm so a reload past the override deadline honors the configured default", async () => {
		const { harness, ctx } = await setup({
			threadId: "goal-wake-interval-reload-reset",
			lanes: false,
			sources: [["terminal-monitors", 1]],
		});
		await runGoalWakeCommand(harness, "1", ctx);
		await endGoalTurn(harness, ctx);
		await vi.advanceTimersByTimeAsync(10_000);
		await runGoalWakeCommand(harness, "reset", ctx);

		await vi.advanceTimersByTimeAsync(90_000); // t=100s, past the 60s override deadline
		const reloaded = await reloadGoalWake(harness, ctx);

		await vi.advanceTimersByTimeAsync(1_000);
		expect(reloaded.harness.sent).toHaveLength(0);
		expect(lastScheduledEvent(reloaded.harness)).toEqual(
			expect.objectContaining({ delayMs: BACKSTOP_MS, dueAtMs: 280_000, iteration: 1 }),
		);
		const delivered = waitForSentCount(reloaded.harness, 1);
		await vi.advanceTimersByTimeAsync(179_000 - 1);
		expect(reloaded.harness.sent).toHaveLength(0);
		await vi.advanceTimersByTimeAsync(1);
		await delivered;
		expect(reloaded.harness.sent).toHaveLength(1);
	});
});
