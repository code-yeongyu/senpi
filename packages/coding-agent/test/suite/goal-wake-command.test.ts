import { afterEach, describe, expect, it, vi } from "vitest";
import { readGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import { runGoalHandlers } from "./goal-monitor-test-harness.ts";
import {
	cleanupGoalWakeTempDirs,
	createGoalWakeHarness,
	emitWakeSource,
	makeGoalWakeContext,
	runGoalWakeCommand,
	statusText,
	writeActiveGoal,
} from "./goal-wake-test-harness.ts";

function goalRef(ctx: { sessionManager: { getSessionDir: () => string; getSessionId: () => string } }) {
	return {
		baseDir: `${ctx.sessionManager.getSessionDir()}/extensions/goal`,
		threadId: ctx.sessionManager.getSessionId(),
	};
}

describe("/goal-wake command (#8684)", () => {
	afterEach(async () => {
		vi.useRealTimers();
		await cleanupGoalWakeTempDirs();
	});

	it("registers a user command, reports default, and never creates a goal", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-default",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		await runGoalWakeCommand(harness, "", ctx);

		const text = statusText(notices, statuses);
		expect(text).toMatch(/mode:\s*default/i);
		expect(await readGoal(goalRef(ctx))).toBeNull();
		expect([...harness.tools.keys()].filter((name) => /wake/i.test(name))).toEqual([]);
	});

	it("enables lanes for the session and reports live child counts without a health claim", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-status",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		const goal = await writeActiveGoal(ctx, "goal-lanes-status");

		await runGoalWakeCommand(harness, "lanes", ctx);
		emitWakeSource(harness, "senpi-task", 2, { kind: "children" });
		await harness.events.flush();

		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		const text = statusText(notices, statuses);

		expect(text).toMatch(/lanes/i);
		expect(text).toMatch(/\b2\b/);
		expect(text).toMatch(/task|child|senpi-task/i);
		// Counts alone are not producer health: status must not claim the source is healthy.
		expect(text).not.toMatch(/healthy|verified healthy|producer is (ok|alive)/i);
		expect(await readGoal(goalRef(ctx))).toEqual(goal);
	});

	it("restores the default mode with /goal-wake default and leaves the goal untouched", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-reset",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		const goal = await writeActiveGoal(ctx, "goal-lanes-reset");

		await runGoalWakeCommand(harness, "lanes", ctx);
		const before = await readGoal(goalRef(ctx));
		await runGoalWakeCommand(harness, "default", ctx);

		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "", ctx);
		const text = statusText(notices, statuses);

		expect(text).toMatch(/default/i);
		expect(await readGoal(goalRef(ctx))).toEqual(before);
		expect(before).toMatchObject({ id: goal.id, status: "active", objective: goal.objective });
	});

	it("shows help for an unknown argument and keeps the previous mode", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-help",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await writeActiveGoal(ctx, "goal-lanes-help");

		await runGoalWakeCommand(harness, "lanes", ctx);
		notices.length = 0;
		await runGoalWakeCommand(harness, "not-a-mode", ctx);
		expect(statusText(notices)).toMatch(/usage|unknown/i);

		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		expect(statusText(notices, statuses)).toMatch(/lanes/i);
	});

	it("keeps the mode per-session: a fork that copies the entries stays default", async () => {
		const first = createGoalWakeHarness();
		const firstCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-parent",
			branch: first.sessionBranch,
			notices: [],
		});
		await runGoalHandlers(first.handlers, "session_start", { type: "session_start", reason: "startup" }, firstCtx);
		await writeActiveGoal(firstCtx, "goal-parent");
		await runGoalWakeCommand(first, "lanes", firstCtx);

		const fork = createGoalWakeHarness();
		const forkNotices: string[] = [];
		const forkStatuses: { key: string; text: string | undefined }[] = [];
		const forkCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-fork",
			branch: [...first.sessionBranch],
			notices: forkNotices,
			statuses: forkStatuses,
		});
		await runGoalHandlers(fork.handlers, "session_start", { type: "session_start", reason: "startup" }, forkCtx);
		await runGoalWakeCommand(fork, "", forkCtx);
		const text = statusText(forkNotices, forkStatuses);

		expect(text).toMatch(/default/i);
		expect(text).not.toMatch(/lanes/i);
	});

	it("rehydrates lanes on reload and resume of the same session", async () => {
		const first = createGoalWakeHarness();
		const firstCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-reload",
			branch: first.sessionBranch,
			notices: [],
		});
		await runGoalHandlers(first.handlers, "session_start", { type: "session_start", reason: "startup" }, firstCtx);
		await writeActiveGoal(firstCtx, "goal-reload");
		await runGoalWakeCommand(first, "lanes", firstCtx);

		for (const reason of ["reload", "resume"] as const) {
			const next = createGoalWakeHarness();
			const notices: string[] = [];
			const statuses: { key: string; text: string | undefined }[] = [];
			const ctx = await makeGoalWakeContext({
				threadId: "thread-goal-wake-reload",
				sessionDir: firstCtx.cwd,
				branch: [...first.sessionBranch],
				notices,
				statuses,
			});
			await runGoalHandlers(next.handlers, "session_start", { type: "session_start", reason }, ctx);
			await runGoalWakeCommand(next, "", ctx);
			expect(statusText(notices, statuses), `session_start reason ${reason}`).toMatch(/lanes/i);
		}
	});
});
