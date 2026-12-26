import { afterEach, describe, expect, it, vi } from "vitest";
import {
	GOAL_WAKE_MODE_ENTRY_TYPE,
	GOAL_WAKE_USAGE,
	parseGoalWakeCommand,
	readGoalWakePreference,
} from "../../src/core/extensions/builtin/goal/goal-wake.ts";
import { readGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { runGoalHandlers } from "./goal-monitor-test-harness.ts";
import {
	cleanupGoalWakeTempDirs,
	createGoalWakeHarness,
	emitWakeSource,
	endGoalTurn,
	makeGoalWakeContext,
	runGoalWakeCommand,
	statusText,
	writeActiveGoal,
} from "./goal-wake-test-harness.ts";

const STALE_CTX_MESSAGE =
	"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx.";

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

	it("emits no goal-wake status updates in default mode before an explicit lanes opt-in", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const harness = createGoalWakeHarness();
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-default-status",
			branch: harness.sessionBranch,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await writeActiveGoal(ctx, "goal-default-status");
		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();
		await endGoalTurn(harness, ctx);
		await runGoalHandlers(harness.handlers, "session_tree", { type: "session_tree" }, ctx);
		await runGoalHandlers(harness.handlers, "session_compact", { type: "session_compact" }, ctx);

		expect(statuses.filter((update) => update.key === "goal-wake")).toEqual([]);
	});

	it("shows the lanes footer and clears it exactly once when switching back to default", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const harness = createGoalWakeHarness();
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-footer-reset",
			branch: harness.sessionBranch,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await writeActiveGoal(ctx, "goal-footer-reset");
		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();
		await endGoalTurn(harness, ctx);
		expect(statuses.filter((update) => update.key === "goal-wake")).toEqual([]);

		await runGoalWakeCommand(harness, "lanes", ctx);
		const shown = statuses.filter((update) => update.key === "goal-wake");
		expect(shown.at(-1)?.text).toMatch(/^Goal wake: lanes/);
		expect(shown.every((update) => typeof update.text === "string")).toBe(true);

		statuses.length = 0;
		await runGoalWakeCommand(harness, "default", ctx);
		const afterDefault = statuses.filter((update) => update.key === "goal-wake");
		expect(afterDefault.filter((update) => update.text === undefined)).toEqual([
			{ key: "goal-wake", text: undefined },
		]);
		expect(afterDefault.at(-1)).toEqual({ key: "goal-wake", text: undefined });

		statuses.length = 0;
		emitWakeSource(harness, "senpi-task", 2, { kind: "children" });
		await harness.events.flush();
		await runGoalWakeCommand(harness, "status", ctx);
		expect(statuses.filter((update) => update.key === "goal-wake")).toEqual([]);
	});

	it("clears a shown lanes footer on session shutdown", async () => {
		const harness = createGoalWakeHarness();
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-footer-shutdown",
			branch: harness.sessionBranch,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await runGoalWakeCommand(harness, "lanes", ctx);
		statuses.length = 0;

		await runGoalHandlers(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "resume" }, ctx);

		expect(statuses.filter((update) => update.key === "goal-wake")).toEqual([{ key: "goal-wake", text: undefined }]);
	});

	it("clears a shown lanes footer when the session resets to a new UI context", async () => {
		const harness = createGoalWakeHarness();
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-footer-old",
			branch: harness.sessionBranch,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await runGoalWakeCommand(harness, "lanes", ctx);

		const nextStatuses: { key: string; text: string | undefined }[] = [];
		const nextCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-footer-new",
			branch: harness.sessionBranch,
			statuses: nextStatuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "new" }, nextCtx);
		expect(nextStatuses.filter((update) => update.key === "goal-wake")).toEqual([
			{ key: "goal-wake", text: undefined },
		]);

		nextStatuses.length = 0;
		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();
		await runGoalHandlers(harness.handlers, "session_compact", { type: "session_compact" }, nextCtx);
		expect(nextStatuses.filter((update) => update.key === "goal-wake")).toEqual([]);
	});

	it("drops a shown lanes footer safely when the context goes stale", async () => {
		const harness = createGoalWakeHarness();
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-footer-stale",
			branch: harness.sessionBranch,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await runGoalWakeCommand(harness, "lanes", ctx);
		let stale = false;
		Object.defineProperty(ctx, "hasUI", {
			configurable: true,
			get() {
				if (stale) throw new Error(STALE_CTX_MESSAGE);
				return true;
			},
		});
		stale = true;
		statuses.length = 0;

		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await expect(harness.events.flush()).resolves.toBeUndefined();
		await expect(
			runGoalHandlers(harness.handlers, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx),
		).resolves.toBeUndefined();
		expect(statuses.filter((update) => update.key === "goal-wake")).toEqual([]);

		const nextStatuses: { key: string; text: string | undefined }[] = [];
		const nextCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-footer-stale-next",
			branch: [],
			statuses: nextStatuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "new" }, nextCtx);
		expect(nextStatuses.filter((update) => update.key === "goal-wake")).toEqual([]);
	});
});

function goalWakeEntry(id: string, data: unknown): SessionEntry {
	return {
		type: "custom",
		id,
		parentId: null,
		timestamp: new Date(0).toISOString(),
		customType: GOAL_WAKE_MODE_ENTRY_TYPE,
		data,
	} as SessionEntry;
}

describe("/goal-wake interval and timing parser (#9259)", () => {
	it("parses both interval forms, mode forms, reset and show", () => {
		expect(parseGoalWakeCommand("")).toEqual({ kind: "show" });
		expect(parseGoalWakeCommand("status")).toEqual({ kind: "show" });
		expect(parseGoalWakeCommand("timing")).toEqual({ kind: "show" });
		expect(parseGoalWakeCommand("15")).toEqual({ kind: "set", minutes: 15 });
		expect(parseGoalWakeCommand("15m")).toEqual({ kind: "set", minutes: 15 });
		expect(parseGoalWakeCommand("timing 15")).toEqual({ kind: "set", minutes: 15 });
		expect(parseGoalWakeCommand("timing 15m")).toEqual({ kind: "set", minutes: 15 });
		expect(parseGoalWakeCommand("1")).toEqual({ kind: "set", minutes: 1 });
		expect(parseGoalWakeCommand("60m")).toEqual({ kind: "set", minutes: 60 });
		expect(parseGoalWakeCommand("lanes")).toEqual({ kind: "set", mode: "lanes" });
		expect(parseGoalWakeCommand("default")).toEqual({ kind: "set", mode: "default" });
		expect(parseGoalWakeCommand("lanes 5")).toEqual({ kind: "set", mode: "lanes", minutes: 5 });
		expect(parseGoalWakeCommand("lanes 5m")).toEqual({ kind: "set", mode: "lanes", minutes: 5 });
		expect(parseGoalWakeCommand("default 60m")).toEqual({ kind: "set", mode: "default", minutes: 60 });
		expect(parseGoalWakeCommand("reset")).toEqual({ kind: "reset" });
	});

	it("rejects out-of-range, decimal and extra-word arguments with usage help", () => {
		for (const args of [
			"0",
			"0m",
			"61",
			"61m",
			"1.5",
			"1.5m",
			"5min",
			"5 m",
			"lanes 0",
			"lanes 61",
			"lanes 1.5",
			"lanes 5 extra",
			"default 0",
			"default 61m",
			"default 5 extra",
			"timing 0",
			"timing 61",
			"timing 1.5",
			"timing abc",
			"timing 5 extra",
			"reset 5",
			"status foo",
			"not-a-mode",
		]) {
			expect(parseGoalWakeCommand(args), args).toEqual({ kind: "help" });
		}
	});

	it("shows both interval forms and reset in the usage string", () => {
		expect(GOAL_WAKE_USAGE).toContain("/goal-wake <minutes>");
		expect(GOAL_WAKE_USAGE).toContain("/goal-wake timing <minutes>");
		expect(GOAL_WAKE_USAGE).toContain("lanes");
		expect(GOAL_WAKE_USAGE).toContain("default");
		expect(GOAL_WAKE_USAGE).toContain("reset");
	});
});

describe("/goal-wake interval persistence and status (#9259)", () => {
	afterEach(async () => {
		vi.useRealTimers();
		await cleanupGoalWakeTempDirs();
	});

	it("rejects invalid interval and timing arguments without mutating entries, preference or goal", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-invalid-interval",
			branch: harness.sessionBranch,
			notices,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		const goal = await writeActiveGoal(ctx, "goal-invalid-interval");
		await runGoalWakeCommand(harness, "lanes 15", ctx);
		const entriesBefore = harness.entries.length;
		const branchBefore = harness.sessionBranch.length;
		const preferenceBefore = await readGoalWakePreference(ctx.sessionManager);

		for (const args of [
			"0",
			"61",
			"1.5",
			"5 extra",
			"timing 0",
			"timing 61",
			"timing 1.5",
			"timing abc",
			"timing 5 extra",
			"reset 5",
		]) {
			notices.length = 0;
			await runGoalWakeCommand(harness, args, ctx);
			expect(statusText(notices), args).toMatch(/usage/i);
		}

		expect(harness.entries.length).toBe(entriesBefore);
		expect(harness.sessionBranch.length).toBe(branchBefore);
		expect(await readGoalWakePreference(ctx.sessionManager)).toEqual(preferenceBefore);
		expect(await readGoal(goalRef(ctx))).toEqual(goal);
	});

	it("persists timing <minutes> as interval-only and bare timing as status", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-timing",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await runGoalWakeCommand(harness, "lanes", ctx);
		await runGoalWakeCommand(harness, "timing 15", ctx);

		expect(harness.entries.at(-1)).toMatchObject({
			customType: GOAL_WAKE_MODE_ENTRY_TYPE,
			data: { version: 1, mode: "lanes", sessionId: "thread-goal-wake-timing", backstopSeconds: 900 },
		});
		const entriesAfterSet = harness.entries.length;
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "timing", ctx);
		const text = statusText(notices, statuses);
		expect(text).toMatch(/Goal wake mode: lanes/i);
		expect(text).toMatch(/Backstop interval: 15m \(session\)/i);
		expect(harness.entries.length).toBe(entriesAfterSet);
	});

	it("reloads the session interval while forks and new sessions stay on configured/default timing", async () => {
		const first = createGoalWakeHarness();
		const firstCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-interval-parent",
			branch: first.sessionBranch,
			notices: [],
		});
		await runGoalHandlers(first.handlers, "session_start", { type: "session_start", reason: "startup" }, firstCtx);
		await runGoalWakeCommand(first, "lanes", firstCtx);
		await runGoalWakeCommand(first, "timing 15", firstCtx);

		for (const reason of ["reload", "resume"] as const) {
			const next = createGoalWakeHarness();
			const notices: string[] = [];
			const statuses: { key: string; text: string | undefined }[] = [];
			const ctx = await makeGoalWakeContext({
				threadId: "thread-goal-wake-interval-parent",
				sessionDir: firstCtx.cwd,
				branch: [...first.sessionBranch],
				notices,
				statuses,
			});
			await runGoalHandlers(next.handlers, "session_start", { type: "session_start", reason }, ctx);
			await runGoalWakeCommand(next, "", ctx);
			const text = statusText(notices, statuses);
			expect(text, reason).toMatch(/Goal wake mode: lanes/i);
			expect(text, reason).toMatch(/Backstop interval: 15m \(session\)/i);
		}

		const fork = createGoalWakeHarness();
		const forkNotices: string[] = [];
		const forkStatuses: { key: string; text: string | undefined }[] = [];
		const forkCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-interval-fork",
			branch: [...first.sessionBranch],
			notices: forkNotices,
			statuses: forkStatuses,
		});
		await runGoalHandlers(fork.handlers, "session_start", { type: "session_start", reason: "startup" }, forkCtx);
		await runGoalWakeCommand(fork, "", forkCtx);
		const forkText = statusText(forkNotices, forkStatuses);
		expect(forkText).toMatch(/Goal wake mode: default/i);
		expect(forkText).toMatch(/\(configured\/default\)/i);
		expect(forkText).not.toMatch(/\(session\)/i);

		const fresh = createGoalWakeHarness();
		const freshNotices: string[] = [];
		const freshStatuses: { key: string; text: string | undefined }[] = [];
		const freshCtx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-interval-new",
			branch: fresh.sessionBranch,
			notices: freshNotices,
			statuses: freshStatuses,
		});
		await runGoalHandlers(fresh.handlers, "session_start", { type: "session_start", reason: "startup" }, freshCtx);
		await runGoalWakeCommand(fresh, "", freshCtx);
		const freshText = statusText(freshNotices, freshStatuses);
		expect(freshText).toMatch(/Goal wake mode: default/i);
		expect(freshText).toMatch(/Backstop interval: .*\(configured\/default\)/i);
	});

	it("keeps mode and interval independent across mode-only updates and reset", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-independent",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		await runGoalWakeCommand(harness, "15", ctx);
		expect(await readGoalWakePreference(ctx.sessionManager)).toEqual({ mode: "default", backstopSeconds: 900 });

		await runGoalWakeCommand(harness, "lanes", ctx);
		expect(await readGoalWakePreference(ctx.sessionManager)).toEqual({ mode: "lanes", backstopSeconds: 900 });

		await runGoalWakeCommand(harness, "default", ctx);
		expect(await readGoalWakePreference(ctx.sessionManager)).toEqual({ mode: "default", backstopSeconds: 900 });

		await runGoalWakeCommand(harness, "reset", ctx);
		expect(await readGoalWakePreference(ctx.sessionManager)).toEqual({ mode: "default", backstopSeconds: undefined });

		await runGoalWakeCommand(harness, "default 10m", ctx);
		expect(await readGoalWakePreference(ctx.sessionManager)).toEqual({ mode: "default", backstopSeconds: 600 });

		await runGoalWakeCommand(harness, "lanes", ctx);
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		const text = statusText(notices, statuses);
		expect(text).toMatch(/Goal wake mode: lanes/i);
		expect(text).toMatch(/Backstop interval: 10m \(session\)/i);
	});

	it("folds each owning session's last mode and interval independently and ignores invalid legacy values", async () => {
		const branch: SessionEntry[] = [
			goalWakeEntry("e1", { version: 1, mode: "lanes", sessionId: "session-a", backstopSeconds: 30 }),
			goalWakeEntry("e2", { version: 1, mode: "default", sessionId: "session-b", backstopSeconds: 900 }),
			goalWakeEntry("e3", { version: 1, mode: "lanes", sessionId: "session-a" }),
			goalWakeEntry("e4", { version: 1, mode: "lanes", sessionId: "session-a", backstopSeconds: "bad" }),
			goalWakeEntry("e5", { version: 1, mode: "default", sessionId: "session-a", backstopSeconds: 7200 }),
			goalWakeEntry("e6", { version: 1, mode: "lanes", sessionId: "session-b", backstopSeconds: 0 }),
			goalWakeEntry("e7", { version: 1, mode: "default", sessionId: "session-a", backstopSeconds: null }),
			goalWakeEntry("e8", { version: 1, mode: "lanes", sessionId: "session-b" }),
			goalWakeEntry("e9", { version: 1, mode: "lanes", sessionId: "session-c", backstopSeconds: "oops" }),
			goalWakeEntry("e10", { version: 1, mode: "default", sessionId: "session-d" }),
			goalWakeEntry("e11", { version: 1, mode: "lanes", sessionId: "session-e", backstopSeconds: 30 }),
			goalWakeEntry("e12", { version: 1, mode: "default", sessionId: "session-f", backstopSeconds: 7200 }),
		];
		const preferenceFor = async (threadId: string) => {
			const ctx = await makeGoalWakeContext({ threadId, branch, notices: [] });
			return readGoalWakePreference(ctx.sessionManager);
		};

		expect(await preferenceFor("session-a")).toEqual({ mode: "default", backstopSeconds: undefined });
		expect(await preferenceFor("session-b")).toEqual({ mode: "lanes", backstopSeconds: 900 });
		expect(await preferenceFor("session-c")).toEqual({ mode: "lanes", backstopSeconds: undefined });
		expect(await preferenceFor("session-d")).toEqual({ mode: "default", backstopSeconds: undefined });
		expect(await preferenceFor("session-e")).toEqual({ mode: "lanes", backstopSeconds: 60 });
		expect(await preferenceFor("session-f")).toEqual({ mode: "default", backstopSeconds: 3600 });
	});

	it("reports the effective backstop source and warns when a new interval exceeds the prompt-cache safe wait", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-status-source",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		await runGoalWakeCommand(harness, "status", ctx);
		let text = statusText(notices, statuses);
		expect(text).toMatch(/Backstop interval: .*\(configured\/default\)/i);

		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "10", ctx);
		expect(notices.at(-1)).toMatch(/Backstop interval set to 10m \(this session\)/i);
		expect(notices.at(-1)).toMatch(/prompt cache may expire/i);

		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		text = statusText(notices, statuses);
		expect(text).toMatch(/Backstop interval: 10m \(session\)/i);

		notices.length = 0;
		await runGoalWakeCommand(harness, "timing 5", ctx);
		expect(notices.at(-1)).toMatch(/Backstop interval set to 5m \(this session\)/i);
		expect(notices.at(-1)).not.toMatch(/prompt cache may expire/i);

		await runGoalWakeCommand(harness, "lanes", ctx);
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "reset", ctx);
		expect(notices.at(-1)).toMatch(/backstop interval reset/i);
		expect(notices.at(-1)).toMatch(/Mode remains lanes/i);
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		text = statusText(notices, statuses);
		expect(text).toMatch(/Goal wake mode: lanes/i);
		expect(text).toMatch(/Backstop interval: .*\(configured\/default\)/i);
	});

	it("warns in /goal-wake status when a non-parked backstop exceeds the prompt-cache safe wait", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const statuses: { key: string; text: string | undefined }[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-status-cache-warning",
			branch: harness.sessionBranch,
			notices,
			statuses,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);
		await writeActiveGoal(ctx, "goal-status-cache-warning");

		await runGoalWakeCommand(harness, "10", ctx);
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		let text = statusText(notices, statuses);
		expect(text).toMatch(/Backstop interval: 10m \(session\)/i);
		expect(text).toMatch(/prompt cache may expire/i);

		await runGoalWakeCommand(harness, "5", ctx);
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		text = statusText(notices, statuses);
		expect(text).toMatch(/Backstop interval: 5m \(session\)/i);
		expect(text).not.toMatch(/prompt cache may expire/i);

		emitWakeSource(harness, "senpi-task", 1, { kind: "children" });
		await harness.events.flush();
		await runGoalWakeCommand(harness, "lanes 10", ctx);
		notices.length = 0;
		statuses.length = 0;
		await runGoalWakeCommand(harness, "status", ctx);
		text = statusText(notices, statuses);
		expect(text).toMatch(/Effective: periodic Goal monitor turns paused/i);
		expect(text.match(/prompt cache may expire/gi)).toHaveLength(1);
	});

	it("keeps the default-mode notice accurate when a session interval override is active", async () => {
		const harness = createGoalWakeHarness();
		const notices: string[] = [];
		const ctx = await makeGoalWakeContext({
			threadId: "thread-goal-wake-default-notice",
			branch: harness.sessionBranch,
			notices,
		});
		await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason: "startup" }, ctx);

		await runGoalWakeCommand(harness, "lanes", ctx);
		await runGoalWakeCommand(harness, "10", ctx);
		notices.length = 0;
		await runGoalWakeCommand(harness, "default", ctx);
		let notice = notices.at(-1) ?? "";
		expect(notice).toMatch(/Goal wake mode: default \(this session\)/i);
		expect(notice).toMatch(/session backstop again/i);
		expect(notice).not.toMatch(/configured backstop/i);

		await runGoalWakeCommand(harness, "lanes", ctx);
		await runGoalWakeCommand(harness, "reset", ctx);
		notices.length = 0;
		await runGoalWakeCommand(harness, "default", ctx);
		notice = notices.at(-1) ?? "";
		expect(notice).toMatch(/configured backstop again/i);
	});
});
