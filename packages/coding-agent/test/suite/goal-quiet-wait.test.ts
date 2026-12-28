import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../src/core/extensions/builtin/goal/store-ref.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../../src/core/extensions/builtin/monitor-state-event.ts";
import type { ExtensionContext, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import {
	cleanAssistantStop,
	cleanupGoalMonitorTempDirs,
	createGoalHarness,
	type GoalHarness,
	makeGoalContext,
	runGoalHandlers,
	waitForSentCount,
} from "./goal-monitor-test-harness.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

afterEach(async () => {
	vi.useRealTimers();
	await cleanupGoalMonitorTempDirs();
});

function reply(text: string): AgentMessage {
	const message = cleanAssistantStop();
	if (message.role !== "assistant") throw new Error("Expected an assistant message");
	return { ...message, content: [{ type: "text", text }] };
}

function ranTool(output: string): AgentMessage[] {
	const last = reply("Checked the job.");
	if (last.role !== "assistant") throw new Error("Expected an assistant message");
	return [
		{
			...last,
			content: [{ type: "toolCall", id: "poll", name: "bash_output", arguments: { bash_id: "job" } }],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: "poll",
			toolName: "bash_output",
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp: last.timestamp,
		},
		last,
	];
}

async function waitingGoal(
	source: string,
	goalBackstopMaxSeconds?: number,
	event: {
		readonly stalled?: readonly { readonly id: string; readonly reason: string; readonly description?: string }[];
	} = {},
) {
	vi.useFakeTimers();
	const harness = createGoalHarness();
	const ctx = await makeGoalContext([], `quiet-wait-${source}`, {
		pendingMessages: false,
		...(goalBackstopMaxSeconds === undefined ? {} : { goalBackstopMaxSeconds }),
	});
	await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "reload" }, ctx);
	await harness.tools
		.get("create_goal")
		?.execute("create", { objective: "Wait for it" }, undefined, undefined, ctx as ExtensionToolContext);
	harness.events.emit(WAKE_SOURCE_STATE_EVENT, { source, activeCount: 1, ...event });
	await harness.events.flush();
	return { harness, ctx };
}

async function endTurn(harness: GoalHarness, ctx: ExtensionContext, messages: AgentMessage[]): Promise<number> {
	await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
	await runGoalHandlers(harness.handlers, "agent_end", { type: "agent_end", messages }, ctx);
	const delays = harness.events.emitted
		.filter((event) => event.channel === "goal_continuation_scheduled")
		.map((event) => (event.data as { delayMs: number }).delayMs);
	return delays.at(-1) ?? 0;
}

function lastScheduledDelay(harness: GoalHarness): number {
	const delays = harness.events.emitted
		.filter((event) => event.channel === "goal_continuation_scheduled")
		.map((event) => (event.data as { delayMs: number }).delayMs);
	return delays.at(-1) ?? 0;
}

/** The wait before each re-check, when the model answers the first turn and then each re-check with the next reply. */
async function waitsBetweenChecks(
	{ harness, ctx }: { harness: GoalHarness; ctx: ExtensionContext },
	replies: readonly AgentMessage[][],
): Promise<number[]> {
	const waits: number[] = [];
	for (const [index, messages] of replies.entries()) {
		const delayMs = await endTurn(harness, ctx, messages);
		waits.push(delayMs);
		if (index === replies.length - 1) break;
		const checked = waitForSentCount(harness, harness.sent.length + 1);
		await vi.advanceTimersByTimeAsync(delayMs);
		await checked;
	}
	return waits;
}

describe("a goal that waits on a live channel", () => {
	it.each(["terminal-monitors", "terminal-background-sessions"])(
		"is checked once early and then rarely while %s stays quiet, and stays active",
		async (source) => {
			const goal = await waitingGoal(source);
			const quiet = Array.from({ length: 6 }, () => [reply("Still waiting.")]);

			expect(await waitsBetweenChecks(goal, quiet)).toEqual([
				4.5 * MINUTE,
				HOUR,
				2 * HOUR,
				4 * HOUR,
				4 * HOUR,
				4 * HOUR,
			]);
			expect(await readGoal(goalStoreRef(goal.ctx.sessionManager, goal.ctx.cwd))).toMatchObject({
				status: "active",
			});
		},
	);

	it.each(["senpi-task", "senpi-codemode", "unknown-source"])(
		"keeps today's 270 s period while %s has no stalled-list watchdog signal",
		async (source) => {
			const goal = await waitingGoal(source);
			const quiet = Array.from({ length: 6 }, () => [reply("Still waiting.")]);

			expect(await waitsBetweenChecks(goal, quiet)).toEqual(Array.from({ length: 6 }, () => 4.5 * MINUTE));
			expect(await readGoal(goalStoreRef(goal.ctx.sessionManager, goal.ctx.cwd))).toMatchObject({
				status: "active",
			});
		},
	);

	it("takes the long steps for a child source that sends its stalled list, also when empty", async () => {
		const goal = await waitingGoal("senpi-task", undefined, { stalled: [] });
		const quiet = Array.from({ length: 6 }, () => [reply("Still waiting.")]);

		expect(await waitsBetweenChecks(goal, quiet)).toEqual([
			4.5 * MINUTE,
			HOUR,
			2 * HOUR,
			4 * HOUR,
			4 * HOUR,
			4 * HOUR,
		]);
		expect(await readGoal(goalStoreRef(goal.ctx.sessionManager, goal.ctx.cwd))).toMatchObject({
			status: "active",
		});
	});

	it("moves to the next step when a check only reads something new (polls a job's output)", async () => {
		const goal = await waitingGoal("terminal-background-sessions");
		const polls = [[reply("Started the job.")], ranTool("12/200 done"), ranTool("40/200 done")];

		// The first look is a new action, so only the next checks are mere reads.
		expect(await waitsBetweenChecks(goal, [...polls, ranTool("90/200 done")])).toEqual([
			4.5 * MINUTE,
			4.5 * MINUTE,
			HOUR,
			2 * HOUR,
		]);
	});

	it("starts over with the early check after a delivery that led to work", async () => {
		const goal = await waitingGoal("terminal-monitors");
		expect(await waitsBetweenChecks(goal, [[reply("Waiting.")], [reply("Waiting.")]])).toEqual([4.5 * MINUTE, HOUR]);

		expect(await endTurn(goal.harness, goal.ctx, ranTool("first result delivered"))).toBe(4.5 * MINUTE);
		const checked = waitForSentCount(goal.harness, 2);
		await vi.advanceTimersByTimeAsync(4.5 * MINUTE);
		await checked;
	});

	it.each([600, 270])(
		"keeps a period of %i s the user configured, also when it equals the default",
		async (seconds) => {
			const goal = await waitingGoal("terminal-monitors", seconds);
			const quiet = Array.from({ length: 4 }, () => [reply("Still waiting.")]);

			expect(await waitsBetweenChecks(goal, quiet)).toEqual(Array.from({ length: 4 }, () => seconds * 1000));
		},
	);

	it("checks 8 times in the first 24 h and 6 times in the second day of a 48 h wait", async () => {
		const goal = await waitingGoal("terminal-monitors");
		await endTurn(goal.harness, goal.ctx, [reply("Initial answer.")]);
		const start = Date.now();
		const sentAt: number[] = [];
		while (true) {
			const delay = lastScheduledDelay(goal.harness);
			if (delay <= 0 || Date.now() + delay > start + 48 * HOUR) break;
			const nextSent = goal.harness.sent.length + 1;
			await vi.advanceTimersByTimeAsync(delay);
			await waitForSentCount(goal.harness, nextSent);
			sentAt.push(Date.now() - start);
			await endTurn(goal.harness, goal.ctx, [reply("Still waiting.")]);
		}

		expect(sentAt.filter((at) => at <= 24 * HOUR).length).toBe(8);
		expect(sentAt.filter((at) => at > 24 * HOUR).length).toBe(6);
	});

	it("keeps a waiting goal active for 30 simulated days of the same reply, and goes on when the wait ends", async () => {
		const goal = await waitingGoal("terminal-monitors");
		await endTurn(goal.harness, goal.ctx, [reply("Still waiting: the build.")]);
		const start = Date.now();
		let rechecks = 0;
		while (true) {
			const delay = lastScheduledDelay(goal.harness);
			if (delay <= 0 || Date.now() + delay > start + 30 * 24 * HOUR) break;
			const nextSent = goal.harness.sent.length + 1;
			await vi.advanceTimersByTimeAsync(delay);
			await waitForSentCount(goal.harness, nextSent);
			rechecks += 1;
			await endTurn(goal.harness, goal.ctx, [reply("Still waiting: the build.")]);
		}

		expect(rechecks).toBe(182);
		const resumed = waitForSentCount(goal.harness, goal.harness.sent.length + 1);
		goal.harness.events.emit(WAKE_SOURCE_STATE_EVENT, { source: "terminal-monitors", activeCount: 0 });
		await goal.harness.events.flush();
		await vi.advanceTimersByTimeAsync(1_000);
		await resumed;
		expect(await readGoal(goalStoreRef(goal.ctx.sessionManager, goal.ctx.cwd))).toMatchObject({
			status: "active",
		});
	});
});
