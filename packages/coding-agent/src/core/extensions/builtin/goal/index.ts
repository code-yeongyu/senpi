import { MANUAL_CONTINUE_CUSTOM_TYPE } from "../../../manual-continue.ts";
import { buildDeadlineStopNotice, type DeadlineStopData, TURN_DEADLINE_ENTRY_TYPE } from "../../../turn-deadline.ts";
import { noticeEntryRenderer } from "../../notice/index.ts";
import type { AgentEndEvent, ExtensionAPI, ExtensionContext, ExtensionGoalStatus } from "../../types.ts";
import { continueGoalAfterAgentEnd } from "./agent-end-continuation.ts";
import { forgetGoalBranchFacts, readGoalBranchFacts } from "./branch-facts.ts";
import { GOAL_CACHE_WARMUP_ENTRY_TYPE } from "./cache-warm.ts";
import { isSameGoalCacheWarmCard, renderGoalCacheWarmupEntry } from "./cache-warm-renderer.ts";
import { type GoalCommandRegistrationDeps, registerGoalCommand, setGoalStatus } from "./command-registration.ts";
import { registerGoalStatusSetter } from "./goal-control.ts";
import { GOAL_CONTINUATION_CAP } from "./continuation.ts";
import { registerGoalWakeCommand } from "./goal-wake-command.ts";
import { GOAL_WAKE_MODE_ENTRY_TYPE, goalWakeModeEntryData, type GoalWakeMode, readGoalWakeMode } from "./goal-wake.ts";
import { GoalDirectInputLifecycle } from "./direct-input-lifecycle.ts";
import { GoalElapsedTicker } from "./elapsed-ticker.ts";
import { formatGoalForTool, goalStatusLabel } from "./format.ts";
import { goalLifecycleChanged, registerGoalLifecycleCollector } from "./lifecycle-facts.ts";
import {
	GOAL_STALE_STOP_NOTICE,
	isResumeOfStoppedGoal,
	recoverMissingGoalContinuationStop,
} from "./lifecycle-helpers.ts";
import { GOAL_CONTINUATION_SCHEDULED_EVENT, MonitorAwareGoalContinuation } from "./monitor-continuation.ts";
import { reengageGoalAfterReload } from "./reload-reengagement.ts";
import { registerGoalFireNowRequest } from "./rpc-wait-surface.ts";
import {
	queueGoalContinuation,
	readTrailingGoalContinuations,
	readTrailingProviderFailure,
} from "./session-start-continuation.ts";
import { isStaleExtensionContextError } from "./stale-context.ts";
import { interruptedRunHeld, markStopPaused, markStopResumed, pausedByStop, stopHoldLive } from "./stop-pause.ts";
import { accountGoalUsage, clearGoal, migrateLegacyGoal, readGoal, updateGoal } from "./store.ts";
import { GOAL_STORE_CHANGED_EVENT, isGoalStoreChangedEvent } from "./store-changed-event.ts";
import { goalStoreRef as buildGoalStoreRef } from "./store-ref.ts";
import { staleGoalTodoReminder, todoResultAddsOpenTasks } from "./todo-gate.ts";
import { TodoOwedBackstop, type TodoOwedOutcome } from "./todo-owed-backstop.ts";
import { registerGoalTools } from "./tool-registration.ts";
import {
	collectTurnEndLivenessInput,
	reportTurnEndLiveness,
	type TurnEndLivenessState,
} from "./turn-end-liveness-report.ts";
import { TurnUsageTracker } from "./turn-usage.ts";
import type { Goal, GoalAccountingMode, GoalStoreRef } from "./types.ts";
import { clearGoalWakeUi, type GoalWakeFooterState, updateGoalUi, updateGoalWakeUi } from "./ui.ts";
import { registerGoalWaitInterrupt } from "./wait-interrupt.ts";
import { GOAL_WAIT_STATUS_KEY, GoalWaitTicker } from "./wait-ticker.ts";

const RESUME_GOAL_CHOICE = "Resume goal";
const LEAVE_GOAL_STOPPED_CHOICE = "Leave stopped";

type AgentGoalAccounting = {
	goalId: string;
	measuredFromMilliseconds: number;
};

export default function goalExtension(pi: ExtensionAPI): void {
	// A user Stop pauses the goal with the session; a plain interrupt keeps blocking it (senpi#3811).
	async function pauseOrBlockOnUserAbort(ctx: ExtensionContext, goalId: string): Promise<Goal> {
		if (stopHoldLive(ctx)) {
			markStopPaused(pi, goalId);
			return updateGoal(goalStoreRef(ctx), { status: "paused" }, "user");
		}
		return updateGoal(goalStoreRef(ctx), { status: "blocked", reason: "user interrupted the turn" }, "model");
	}
	let agentTurnInProgress = false;
	let staleGoalReminderSentThisTurn = false;
	let agentGoalAccounting: AgentGoalAccounting | null = null;
	let blockedThisTurnGoalId: string | null = null;
	let completedThisTurnGoalId: string | null = null;
	let continuationPending = false;
	let activeContext: ExtensionContext | undefined;
	const goalWakeFooter: GoalWakeFooterState = { shown: false };
	let unsubscribeWaitInterrupt: (() => void) | undefined;
	let lastAgentEnd: AgentEndEvent | undefined;
	let pendingReport: TurnEndLivenessState | undefined;
	let lastTodoOutcome: TodoOwedOutcome | undefined;
	let retireLifecycleCollector: (() => void) | undefined;
	let retireStatusSetter: (() => void) | undefined;
	const turnUsage = new TurnUsageTracker();
	// No stale-ctx swallow here: GoalWaitTicker retires itself on a stale render
	// (a ticker that keeps ticking against a retired ctx freezes the footer
	// countdown forever); non-stale render errors still propagate.
	const goalWaitTicker = new GoalWaitTicker({
		render: (renderCtx, status) => renderCtx.ui.setStatus(GOAL_WAIT_STATUS_KEY, status),
	});
	const monitorContinuation = new MonitorAwareGoalContinuation(
		pi,
		() => continuationPending,
		() => {
			continuationPending = true;
		},
		goalWaitTicker,
		(state) => {
			const ctx = activeContext;
			if (ctx === undefined) return;
			try {
				updateGoalWakeUi(ctx, state, goalWakeFooter);
			} catch (error) {
				if (isStaleExtensionContextError(error)) return;
				throw error;
			}
		},
	);
	registerGoalFireNowRequest(pi, () => monitorContinuation.fireNow());
	const todoOwedBackstop = new TodoOwedBackstop(pi);
	const directInputLifecycle = new GoalDirectInputLifecycle({
		monitor: monitorContinuation,
		goalStoreRef,
		beginAgentGoalAccounting,
		refreshGoalUi: refreshGoalUiBestEffort,
		resumeAfterSuppressedLoad: (resumeCtx, goal) => queueGoalContinuationForCurrentSession(pi, resumeCtx, goal),
		onAcceptedDirectInput: () => todoOwedBackstop.resetChain(),
	});

	const goalTicker = new GoalElapsedTicker({
		render: (renderCtx, renderGoal, live) => updateGoalUi(renderCtx, renderGoal, live),
	});

	pi.registerEntryRenderer(GOAL_CACHE_WARMUP_ENTRY_TYPE, renderGoalCacheWarmupEntry, {
		replaces: isSameGoalCacheWarmCard,
	});
	pi.registerEntryRenderer(
		TURN_DEADLINE_ENTRY_TYPE,
		noticeEntryRenderer((entry) => {
			const data = (entry as { data?: DeadlineStopData }).data;
			if (data === undefined) return undefined;
			return { title: "turn stopped on a deadline", why: buildDeadlineStopNotice(data) };
		}),
	);
	registerGoalTools(pi, {
		goalStoreRef: (ctx) => buildGoalStoreRef(ctx.sessionManager, ctx.cwd),
		accountCurrentAgentTurn,
		beginAgentGoalAccounting: (goal) => {
			monitorContinuation.noteContinuationStarted();
			beginAgentGoalAccounting(goal);
		},
		markGoalBlockedThisTurn,
		markGoalCompletedThisTurn,
		refreshGoalUi,
	});
	const goalCommandDeps: GoalCommandRegistrationDeps = {
		goalStoreRef: (ctx) => buildGoalStoreRef(ctx.sessionManager, ctx.cwd),
		accountCurrentAgentTurn,
		beginAgentGoalAccounting,
		stopAgentGoalAccounting,
		clearAgentGoalAccounting,
		queueGoalContinuation: (extensionApi, commandCtx, goal) => {
			void queueGoalContinuationForCurrentSession(extensionApi, commandCtx, goal).catch((error: unknown) => {
				// The session was closed or replaced meanwhile; the goal goes on when it is opened again.
				if (!isStaleExtensionContextError(error)) throw error;
			});
		},
		refreshGoalUi,
	};
	registerGoalCommand(pi, goalCommandDeps);
	registerGoalWakeCommand(pi, {
		syncMode: syncGoalWakeMode,
		setMode: setGoalWakeMode,
		snapshot: async (commandCtx) => {
			const goal = await readGoal(goalStoreRef(commandCtx));
			monitorContinuation.syncGoal(goal);
			return monitorContinuation.goalWakeState();
		},
	});

	// A full stop (oh-my-openagent#14390) clears the goal rather than pausing it, and cancels any continuation already
	// scheduled, so nothing resumes the work now or after a reopen. The armed continuation is cancelled before the first
	// await: a continuation falling due during the store reads, or a handler cut off at its budget, must not resume work.
	pi.on("session_stop", async (_event, ctx) => {
		monitorContinuation.syncGoal(null);
		// The todo list ends with the stop as well (senpi#10251): no footer and no reminder count outlives it.
		ctx.ui.setStatus("todo-waiting", undefined);
		todoOwedBackstop.resetChain();
		const goal = await readGoal(goalStoreRef(ctx));
		if (goal === null) return undefined;
		await accountCurrentAgentTurn(ctx, "active");
		await clearGoal(goalStoreRef(ctx));
		clearAgentGoalAccounting();
		refreshGoalUiBestEffort(ctx, null);
		return { stopped: [{ kind: "goal", id: goal.id, label: goal.objective }], failed: [] };
	});

	const unsubscribeGoalStoreChanged =
		pi.events?.on(GOAL_STORE_CHANGED_EVENT, async (data) => {
			if (!isGoalStoreChangedEvent(data)) return;
			const ctx = data.ctx ?? activeContext;
			if (
				ctx === undefined ||
				ctx.sessionManager.getSessionId() !== data.threadId ||
				!ctx.isIdle() ||
				ctx.hasPendingMessages()
			) {
				return;
			}
			const goal = await readGoal(goalStoreRef(ctx));
			if (goal?.status !== "active") return;
			monitorContinuation.syncGoal(goal);
			beginAgentGoalAccounting(goal);
			refreshGoalUiBestEffort(ctx, goal);
			pi.events?.emit(GOAL_CONTINUATION_SCHEDULED_EVENT, {
				goalId: goal.id,
				delayMs: 0,
				activeMonitorCount: 0,
				wakeSources: {},
				reason: GOAL_STORE_CHANGED_EVENT,
			});
			await queueGoalContinuationForCurrentSession(pi, ctx, goal);
		}) ?? (() => {});

	pi.on("session_start", async (event, ctx) => {
		forgetGoalBranchFacts(ctx.sessionManager);
		ctx.ui.setStatus("todo-waiting", undefined);
		// A reset or session switch replaces the UI surface; clear a footer this generation showed.
		clearGoalWakeFooter(ctx);
		activeContext = ctx;
		retireStatusSetter?.();
		retireStatusSetter = registerGoalStatusSetter(ctx.sessionManager, (status, reason) =>
			setStatusForExtension(ctx, status, reason),
		);
		monitorContinuation.start(ctx);
		await syncGoalWakeMode(ctx);
		unsubscribeWaitInterrupt?.();
		unsubscribeWaitInterrupt = registerGoalWaitInterrupt(ctx, monitorContinuation, onUserAbort);
		retireLifecycleCollector?.();
		retireLifecycleCollector = registerGoalLifecycleCollector(
			ctx.sessionManager,
			async (restoredEnd, changedGoal) => {
				const goal = changedGoal === undefined ? await readGoal(goalStoreRef(ctx)) : changedGoal;
				const end = lastAgentEnd ?? restoredEnd;
				return {
					goal,
					...(lastTodoOutcome === undefined ? {} : { todoOutcome: lastTodoOutcome }),
					...(end
						? {
								input: await collectTurnEndLivenessInput(ctx, end, {
									goal,
									todoOutcome: lastTodoOutcome,
									deadlineStop: (await readGoalBranchFacts(ctx.sessionManager)).deadlineStop !== undefined,
									continuationPending,
									monitor: monitorContinuation,
								}),
							}
						: {}),
				};
			},
		);
		directInputLifecycle.reset();
		todoOwedBackstop.resetChain();
		const ref = goalStoreRef(ctx);
		await migrateLegacyGoal(ref);
		let goal = await readGoal(goalStoreRef(ctx));
		// senpi#3015: a crash between the stop claim and the session append leaves the claim
		// without its entries; re-append the missing ones once on reopen.
		if (goal) await recoverMissingGoalContinuationStop(pi, ctx, goal);
		// A process that died mid-turn never ran the quit-time abort that stops an active goal (senpi#5753). Stop it the
		// same way here, so the resume prompt below asks before any continuation runs (senpi#5755). Opening that session
		// at launch (`--continue`, `--session`) is the same resume, so it asks too.
		let stoppedInterruptedGoal = false;
		if (
			(event.reason === "resume" || event.reason === "startup") &&
			ctx.hasUI &&
			goal?.status === "active" &&
			goal.continuationStoppedAt === undefined &&
			interruptedRunHeld(ctx)
		) {
			goal = await pauseOrBlockOnUserAbort(ctx, goal.id);
			stoppedInterruptedGoal = true;
		}
		if (goal?.status === "active") {
			beginAgentGoalAccounting(goal);
		} else {
			clearAgentGoalAccounting();
		}
		refreshGoalUi(ctx, goal);
		// A session reopened under a live Stop keeps its goal paused until the Stop is released.
		if (await pauseGoalWithHeldSession(ctx)) return;
		// A goal a live Stop paused (a crashed run included) resumes with the session once the Stop is released, so the
		// resume prompt would only restart its counter under the hold.
		if (goal?.status === "paused" && stopHoldLive(ctx) && (await pausedByStop(ctx, goal.id))) return;
		// Opening the session earns one reminder; renders and extension reloads do not.
		// Stale stops retain active status, unlike user-paused or blocking stops.
		if (
			(event.reason === "startup" || event.reason === "resume") &&
			goal?.status === "active" &&
			goal.continuationStoppedAt !== undefined
		) {
			if (ctx.hasUI) ctx.ui.notify(GOAL_STALE_STOP_NOTICE, "info");
			return;
		}
		if (await maybePromptResumeStoppedGoal(pi, ctx, stoppedInterruptedGoal ? "resume" : event.reason, goal)) {
			return;
		}
		if (
			goal &&
			(await readGoalBranchFacts(ctx.sessionManager)).deadlineStop === undefined &&
			(await monitorContinuation.restoreParkedWait(goal))
		) {
			return;
		}
		if (goal && event.reason === "reload") {
			// A reload retires the extension generation and every armed continuation
			// timer with it. Re-engage through the reload path: stopped goals stay
			// stopped, active goals resume the wait the reload tore down.
			await reengageGoalAfterReload({
				ctx,
				goal,
				monitor: monitorContinuation,
				readTrailingContinuations: async () =>
					readTrailingGoalContinuations(await ctx.sessionManager.getBranch(undefined, { withoutImages: true })),
				queueContinuation: (limitWait) => queueGoalContinuationForCurrentSession(pi, ctx, goal, limitWait),
			});
		} else if (goal) {
			// Migration-lite admission: a resumed session carrying a trailing flood of
			// historical continuations must not reignite on load. Skip the auto-queue,
			// leave the goal active (no status rewrite), and tell the user how to resume.
			const trailing = readTrailingGoalContinuations(
				await ctx.sessionManager.getBranch(undefined, { withoutImages: true }),
			);
			// A session a host restart interrupted is not a cold resume (senpi#7020): its streak goes on.
			if (trailing.counted >= GOAL_CONTINUATION_CAP && event.continued !== true) {
				// The load-time flood suppression parks the goal without rewriting its
				// status, so the only resume signal left is the user's next message.
				// Arm the one-shot latch the direct-input lifecycle fires when that
				// message is accepted; without it the promise in the notice is a lie
				// and the resumed session sits idle until the goal is recreated.
				directInputLifecycle.armSuppressedLoadResume();
				ctx.ui.notify(
					`Goal auto-continuation suppressed for this resumed session (${trailing.counted} historical continuations). Send a message to resume.`,
					"info",
				);
			} else {
				// A run that ended on a provider error was waiting out its retry backoff, not cut by the restart: resume that
				// wait, so the restart neither asks the provider again at once nor wakes every such session together (senpi#7449).
				// Held engine turns ask nothing anyway; they keep the held wake the queue path records (senpi#3853).
				const providerFailure =
					(event.reason === "startup" || event.reason === "resume") && ctx.engineTurnsHeld?.() !== true
						? readTrailingProviderFailure(await ctx.sessionManager.getBranch(undefined, { withoutImages: true }))
						: undefined;
				if (providerFailure !== undefined) {
					monitorContinuation.resumeProviderRetryAfterRestart(ctx, goal, providerFailure);
				} else {
					await queueGoalContinuationForCurrentSession(pi, ctx, goal, trailing.waitingOutLimit);
				}
			}
		}
	});

	// A Stop that lands while no turn runs emits no `session_abort`, so the goal pauses and resumes with the session here.
	// Edges are applied one at a time against the hold as it is now: an input that admits no turn (a slash command)
	// releases the Stop and takes it back within milliseconds, and handling those two edges concurrently let the resume
	// write land after the pause read, leaving the goal running under a live Stop (senpi#6897).
	let holdChange: Promise<void> = Promise.resolve();
	pi.on("session_hold_changed", (_event, ctx) => {
		const applied = holdChange.then(() =>
			stopHoldLive(ctx) ? pauseGoalWithHeldSession(ctx).then(() => {}) : resumeGoalWithReleasedSession(ctx),
		);
		holdChange = applied.catch(() => {});
		return applied;
	});

	pi.on("held_wakes_released", async (event, ctx) => {
		if (!event.sources.goal) return;
		const goal = await readGoal(goalStoreRef(ctx));
		if (goal?.status !== "active") return;
		monitorContinuation.noteContinuationStarted();
		const trailing = readTrailingGoalContinuations(
			await ctx.sessionManager.getBranch(undefined, { withoutImages: true }),
		);
		await queueGoalContinuationForCurrentSession(pi, ctx, goal, trailing.waitingOutLimit);
	});

	pi.on("session_tree", async (_event, ctx) => {
		forgetGoalBranchFacts(ctx.sessionManager);
		ctx.ui.setStatus("todo-waiting", undefined);
		todoOwedBackstop.resetChain();
		await syncGoalWakeMode(ctx);
	});

	pi.on("session_compact", async (_event, ctx) => {
		await syncGoalWakeMode(ctx);
	});

	pi.on("input", async (event, ctx) => {
		await directInputLifecycle.onInput(event, ctx);
	});

	pi.on("input_disposition", async (event, ctx) => {
		await directInputLifecycle.onDisposition(event, ctx);
	});

	pi.on("turn_start", async () => {
		staleGoalReminderSentThisTurn = false;
	});

	// When the model starts tracking new open todo work while the thread has no
	// goal (or only a stale, already-complete one), append a system reminder to
	// the todo result so the model registers the goal when the work warrants it.
	pi.on(
		"tool_result",
		async (event, ctx) => {
			if (event.toolName !== "todo" || event.isError || staleGoalReminderSentThisTurn) return undefined;
			if (!todoResultAddsOpenTasks(event.details)) return undefined;
			const reminder = staleGoalTodoReminder(await readGoal(goalStoreRef(ctx)));
			if (reminder === undefined) return undefined;
			staleGoalReminderSentThisTurn = true;
			return { content: [...event.content, { type: "text" as const, text: reminder }] };
		},
		{ tools: ["todo"] },
	);

	pi.on("agent_start", async (_event, ctx) => {
		monitorContinuation.noteTurnStarted();
		if (pendingReport) await reportPendingEnd(ctx);
		lastAgentEnd = undefined;
		lastTodoOutcome = undefined;
		ctx.ui.setStatus("todo-waiting", undefined);
		const continuationStarted = continuationPending;
		continuationPending = false;
		if (continuationStarted) monitorContinuation.noteContinuationStarted();
		agentTurnInProgress = true;
		blockedThisTurnGoalId = null;
		completedThisTurnGoalId = null;
		turnUsage.reset();
		const goal = await readGoal(goalStoreRef(ctx));
		if (goal?.status === "active") {
			beginAgentGoalAccounting(goal);
		} else {
			agentGoalAccounting = null;
		}
	});

	pi.on("message_start", async (event, ctx) => {
		if (event.message.role !== "custom" || event.message.customType !== MANUAL_CONTINUE_CUSTOM_TYPE) return;
		const ref = goalStoreRef(ctx);
		const goal = await readGoal(ref);
		if (goal?.status !== "blocked") return;
		syncContinuationGoal(ctx, await updateGoal(ref, { status: "active" }, "user"));
	});

	pi.on("message_end", async (event) => {
		turnUsage.noteMessageEnd(event.message);
	});

	pi.on("agent_end", async (event, ctx) => {
		monitorContinuation.noteTurnEnded();
		const mode: GoalAccountingMode =
			blockedThisTurnGoalId !== null
				? "activeOrBlocked"
				: completedThisTurnGoalId === null
					? "active"
					: "activeOrComplete";
		let goal = await accountCurrentAgentTurn(ctx, mode, event.messages);
		agentTurnInProgress = false;
		blockedThisTurnGoalId = null;
		completedThisTurnGoalId = null;
		if (goal?.status === "paused" && !stopHoldLive(ctx) && (await pausedByStop(ctx, goal.id))) {
			markStopResumed(pi, goal.id);
			goal = await updateGoal(goalStoreRef(ctx), { status: "active" }, "user");
		}
		if (event.aborted === true && event.abortSource === "user" && goal?.status === "active") {
			goal = await pauseOrBlockOnUserAbort(ctx, goal.id);
		} else if (goal?.status === "active" && goal.continuationStoppedAt === undefined && stopHoldLive(ctx)) {
			// A Stop that joined this turn's agent_end boundary leaves the turn un-aborted; the goal still pauses with it.
			markStopPaused(pi, goal.id);
			goal = await updateGoal(goalStoreRef(ctx), { status: "paused" }, "user");
		}
		if (goal?.status === "active") {
			beginAgentGoalAccounting(goal);
		} else {
			clearAgentGoalAccounting();
		}
		refreshGoalUiBestEffort(ctx, goal);
		const continuationGoal = await continueGoalAfterAgentEnd(monitorContinuation, { ctx, event, goal });
		if (continuationGoal !== goal) {
			goal = continuationGoal;
			syncContinuationGoal(ctx, goal);
		}
		const deadlineStop = (await readGoalBranchFacts(ctx.sessionManager)).deadlineStop !== undefined;
		const todoOutcome = deadlineStop
			? undefined
			: await todoOwedBackstop.afterAgentEnd({
					ctx,
					event,
					goal,
					continuationPending,
					hasActiveWakeSources: monitorContinuation.hasActiveWakeSources(),
					wakeSourceNames: monitorContinuation.liveWakeSources(),
				});
		lastAgentEnd = event;
		lastTodoOutcome = todoOutcome;
		const state = { goal, todoOutcome, deadlineStop, continuationPending, monitor: monitorContinuation };
		// An agent_end prediction can still be cancelled or refused. The host decides whether
		// a queued input or retry actually continues the run after these handlers return (#3900).
		if (event.willRetry || (ctx.hasPendingMessages() && !continuationPending && todoOutcome !== "delivered")) {
			pendingReport = state;
		} else {
			await reportTurnEndLiveness(pi, ctx, event, state);
		}
	});

	async function reportPendingEnd(ctx: ExtensionContext): Promise<void> {
		// An earlier agent_settled walk can run detached (omo#11419). Only consume a decided end.
		if (!pendingReport || !lastAgentEnd?.continuation) return;
		const state = pendingReport;
		pendingReport = undefined;
		await reportTurnEndLiveness(pi, ctx, lastAgentEnd, state);
	}

	pi.on("agent_settled", async (event, ctx) => {
		if (pendingReport) await reportPendingEnd(ctx);
		const goal = await monitorContinuation.afterAgentSettled(event.fallbackExhausted);
		if (goal !== undefined) syncContinuationGoal(ctx, goal);
	});

	pi.on("session_abort", async (event, ctx) => {
		if (event.abortSource !== "system") await onUserAbort(ctx);
	});

	async function onUserAbort(ctx: ExtensionContext): Promise<void> {
		monitorContinuation.cancelWait();
		continuationPending = false;
		const goal = await readGoal(goalStoreRef(ctx));
		if (goal?.status !== "active") return;
		const accounted = await accountCurrentAgentTurn(ctx, "active");
		if (accounted?.status === "active") {
			const stopped = await pauseOrBlockOnUserAbort(ctx, accounted.id);
			clearAgentGoalAccounting();
			refreshGoalUiBestEffort(ctx, stopped);
		}
	}

	pi.on("session_shutdown", async (event, ctx) => {
		pendingReport = undefined;
		retireLifecycleCollector?.();
		retireStatusSetter?.();
		clearGoalWakeFooter(ctx);
		activeContext = undefined;
		unsubscribeWaitInterrupt?.();
		unsubscribeWaitInterrupt = undefined;
		unsubscribeGoalStoreChanged();
		if (agentGoalAccounting !== null) {
			await accountCurrentAgentTurn(ctx, "active");
		}
		clearAgentGoalAccounting();
		// A graceful close stops the goal cleanly (oh-my-openagent#14313): it reopens paused, never mid-continuation.
		if (event.closed === true && (await readGoal(goalStoreRef(ctx)))?.status === "active")
			await updateGoal(goalStoreRef(ctx), { status: "paused" }, "user");
		goalTicker.stop();
		monitorContinuation.dispose();
	});

	async function setStatusForExtension(
		ctx: ExtensionContext,
		status: ExtensionGoalStatus,
		reason: string | undefined,
	): Promise<Goal> {
		const current = await readGoal(goalStoreRef(ctx));
		if (current?.status === status) return current;
		if (status === "active" && stopHoldLive(ctx))
			throw new Error("cannot resume the goal: the session is stopped, and only a person ends that");
		return setGoalStatus(
			pi,
			ctx,
			{ status, source: "extension", ...(reason === undefined ? {} : { reason }) },
			goalCommandDeps,
		);
	}

	async function syncGoalWakeMode(ctx: ExtensionContext): Promise<GoalWakeMode> {
		const mode = await readGoalWakeMode(ctx.sessionManager);
		monitorContinuation.setGoalWakeMode(mode);
		renderGoalWakeUi(ctx);
		return mode;
	}

	async function setGoalWakeMode(ctx: ExtensionContext, mode: GoalWakeMode): Promise<void> {
		pi.appendEntry(GOAL_WAKE_MODE_ENTRY_TYPE, goalWakeModeEntryData(mode, ctx.sessionManager.getSessionId()));
		monitorContinuation.setGoalWakeMode(mode);
		renderGoalWakeUi(ctx);
	}

	function renderGoalWakeUi(ctx: ExtensionContext): void {
		try {
			updateGoalWakeUi(ctx, monitorContinuation.goalWakeState(), goalWakeFooter);
		} catch (error) {
			if (isStaleExtensionContextError(error)) return;
			throw error;
		}
	}

	function clearGoalWakeFooter(ctx: ExtensionContext): void {
		try {
			clearGoalWakeUi(ctx, goalWakeFooter);
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
			// A retired ctx cannot clear its own footer; the replacement UI starts clean.
			goalWakeFooter.shown = false;
		}
	}

	async function maybePromptResumeStoppedGoal(
		pi: ExtensionAPI,
		ctx: ExtensionContext,
		sessionStartReason: string,
		goal: Goal | null,
	): Promise<boolean> {
		if (!isResumeOfStoppedGoal(ctx, sessionStartReason, goal)) {
			return false;
		}
		// RPC switch_session cannot service a nested interactive UI request until the
		// switch response completes. Keep the goal stopped and let the user resume it
		// explicitly after the new session finishes binding.
		if (ctx.mode === "rpc") {
			ctx.ui.notify(
				`Goal remains ${goal.status} after session resume. Resume it explicitly after the session finishes loading.`,
				"info",
			);
			return true;
		}

		const choice = await ctx.ui.select(`Resume ${goal.status} goal?\nGoal: ${goal.objective}`, [
			RESUME_GOAL_CHOICE,
			LEAVE_GOAL_STOPPED_CHOICE,
		]);
		if (choice !== RESUME_GOAL_CHOICE) return true;

		const resumed = await updateGoal(goalStoreRef(ctx), { status: "active" }, "user");
		beginAgentGoalAccounting(resumed);
		refreshGoalUi(ctx, resumed);
		ctx.ui.notify(`Goal ${goalStatusLabel(resumed.status)}\n${formatGoalForTool(resumed)}`, "info");
		await queueGoalContinuationForCurrentSession(pi, ctx, resumed);
		return true;
	}

	async function queueGoalContinuationForCurrentSession(
		extensionApi: ExtensionAPI,
		ctx: ExtensionContext,
		goal: Goal,
		limitWait = false,
	): Promise<void> {
		const repeatableText = await monitorContinuation.repeatableInstructions(ctx, goal);
		const continuedGoal = await queueGoalContinuation(extensionApi, ctx, goal, {
			continuationPending,
			repeatableText,
			idleReplyStreak: monitorContinuation.idleReplyStreak(),
			markContinuationPending: () => {
				continuationPending = true;
			},
			limitWait,
		});
		if (continuedGoal === null) {
			clearAgentGoalAccounting();
			refreshGoalUiBestEffort(ctx, null);
			return;
		}
		if (continuedGoal === goal) return;
		syncContinuationGoal(ctx, continuedGoal);
	}

	/** Close the accounting window at the Stop and pause an idle active goal; a running turn pauses at its `agent_end`. */
	async function pauseGoalWithHeldSession(ctx: ExtensionContext): Promise<boolean> {
		if (agentTurnInProgress || !stopHoldLive(ctx)) return false;
		const goal = await readGoal(goalStoreRef(ctx));
		if (goal?.status !== "active" || goal.continuationStoppedAt !== undefined) return false;
		const accounted = await accountCurrentAgentTurn(ctx, "active");
		if (accounted?.status !== "active") return false;
		markStopPaused(pi, accounted.id);
		const paused = await updateGoal(goalStoreRef(ctx), { status: "paused" }, "user");
		clearAgentGoalAccounting();
		refreshGoalUiBestEffort(ctx, paused);
		return true;
	}

	async function resumeGoalWithReleasedSession(ctx: ExtensionContext): Promise<void> {
		if (stopHoldLive(ctx)) return;
		const goal = await readGoal(goalStoreRef(ctx));
		if (goal?.status !== "paused" || !(await pausedByStop(ctx, goal.id))) return;
		markStopResumed(pi, goal.id);
		const resumed = await updateGoal(goalStoreRef(ctx), { status: "active" }, "user");
		beginAgentGoalAccounting(resumed);
		refreshGoalUiBestEffort(ctx, resumed);
	}

	function beginAgentGoalAccounting(goal: Goal): void {
		// Goal usage accrues only while its accounting window is open. A stale stop
		// excludes extension-driven turns, like other inactive goals, until input or resume.
		if (goal.status !== "active" || goal.continuationStoppedAt !== undefined) return;
		if (agentGoalAccounting?.goalId === goal.id) return;
		turnUsage.discardPending();
		agentGoalAccounting = { goalId: goal.id, measuredFromMilliseconds: Date.now() };
	}

	function markGoalBlockedThisTurn(goal: Goal): void {
		if (agentTurnInProgress) blockedThisTurnGoalId = goal.id;
	}

	function markGoalCompletedThisTurn(goal: Goal): void {
		if (!agentTurnInProgress) return;
		completedThisTurnGoalId = goal.id;
		agentGoalAccounting = { goalId: goal.id, measuredFromMilliseconds: Date.now() };
	}

	function stopAgentGoalAccounting(goalId: string): void {
		if (agentGoalAccounting?.goalId === goalId) {
			agentGoalAccounting = null;
		}
		if (blockedThisTurnGoalId === goalId) {
			blockedThisTurnGoalId = null;
		}
		if (completedThisTurnGoalId === goalId) {
			completedThisTurnGoalId = null;
		}
	}

	function clearAgentGoalAccounting(): void {
		agentGoalAccounting = null;
		blockedThisTurnGoalId = null;
		completedThisTurnGoalId = null;
	}

	function syncContinuationGoal(ctx: ExtensionContext, goal: Goal | null): void {
		if (goal?.status === "active" && goal.continuationStoppedAt === undefined) beginAgentGoalAccounting(goal);
		else clearAgentGoalAccounting();
		refreshGoalUiBestEffort(ctx, goal);
	}

	function refreshGoalUi(ctx: ExtensionContext, goal: Goal | null): void {
		monitorContinuation.syncGoal(goal);
		goalLifecycleChanged(ctx.sessionManager, goal);
		const accounting = agentGoalAccounting;
		if (ctx.hasUI && goal?.status === "active" && accounting?.goalId === goal.id) {
			goalTicker.sync(ctx, goal, accounting.measuredFromMilliseconds);
			return;
		}
		goalTicker.stop();
		updateGoalUi(ctx, goal);
	}

	function refreshGoalUiBestEffort(ctx: ExtensionContext, goal: Goal | null): void {
		try {
			refreshGoalUi(ctx, goal);
		} catch (error) {
			if (isStaleExtensionContextError(error)) {
				return;
			}
			throw error;
		}
	}

	async function accountCurrentAgentTurn(
		ctx: ExtensionContext,
		mode: GoalAccountingMode,
		agentRunMessages?: unknown[],
	): Promise<Goal | null> {
		const accounting = agentGoalAccounting;
		const ref = goalStoreRef(ctx);
		if (accounting === null) return readGoal(ref);

		const usage =
			agentRunMessages === undefined ? turnUsage.takePending() : turnUsage.takeRemaining(agentRunMessages);
		const now = Date.now();
		const elapsedSeconds = Math.max(0, Math.round((now - accounting.measuredFromMilliseconds) / 1000));
		const goal = await accountGoalUsage(ref, usage, elapsedSeconds, mode, accounting.goalId);
		if (goal?.id === accounting.goalId) {
			agentGoalAccounting = { goalId: accounting.goalId, measuredFromMilliseconds: now };
		} else {
			clearAgentGoalAccounting();
		}
		return goal;
	}
}

function goalStoreRef(ctx: ExtensionContext): GoalStoreRef {
	return buildGoalStoreRef(ctx.sessionManager, ctx.cwd);
}
