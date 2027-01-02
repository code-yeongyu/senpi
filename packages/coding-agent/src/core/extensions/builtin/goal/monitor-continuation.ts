import { randomUUID } from "node:crypto";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { subscribeProviderAccountEvents } from "../anthropic-subscription/account-events.ts";
import type { RepeatableText } from "../../../repeated-text.ts";
import type { ExtensionAPI, ExtensionContext } from "../../types.ts";
import {
	isHumanInputMonitorNotification,
	isMonitorNotification,
	pausedMonitorsToldIn,
	type WakeSourceStateEvent,
	type WakeSourceStateItem,
} from "../monitor-state-event.ts";
import { readGoalBranchFacts } from "./branch-facts.ts";
import {
	createGoalCacheWarmScheduleData,
	estimateCacheWarmMetrics,
	GOAL_CACHE_WARMUP_ENTRY_TYPE,
	GOAL_LOSS_GRACE_MS,
	GOAL_MONITOR_CONTINUATION_FALLBACK_DELAY_MS,
	GOAL_REPORT_GRACE_MS,
	type GoalCacheWarmMetrics,
	type GoalCacheWarmupEntryData,
	type LiveGoalCacheWarmupEntryData,
	nextGoalWaitDelayMs,
	resolveGoalBackstopMaxSecondsForCache,
	resolveGoalMonitorContinuationDelayMs,
	resolveGoalPromptCacheLifetime,
} from "./cache-warm.ts";
import { subscribeGoalChannelState, TERMINAL_MONITORS_WAKE_SOURCE } from "./channel-state-subscriptions.ts";
import { type GoalContinuationFireNowResult, publishGoalContinuationEvent } from "./rpc-wait-surface.ts";
import type { GoalWakeMode, GoalWakeState } from "./goal-wake.ts";

export {
	GOAL_MONITOR_BACKSTOP_DEFAULT_DELAY_MS,
	
} from "./cache-warm.ts";

import {
	continuationTurnUsedTools,
	evaluateGoalContinuation,
	GOAL_TOOL_EFFECT_WINDOW,
	GOAL_USER_GRACE_DELAY_MS,
	type GoalContinuationInput,
	type GoalContinuationPath,
	hasGoalContinuationProgress,
	hasGoalTodoProgress,
	hashAssistantText,
	isMalformedToolUseTurn,
	normalizeAssistantText,
	toolCallSignatures,
	toolEffectFingerprint,
} from "./continuation.ts";
import { lastAssistantMessage } from "./last-assistant-message.ts";
import {
	admitAndQueueGoalContinuation,
	buildCurrentGoalContinuationSignature,
	isLastTurnStuckOnContextOverflow,
	lastAssistantText,
} from "./lifecycle-helpers.ts";
import type {
	AgentEndOptions,
	ContinuingGoalContinuationVerdict,
	DelayedContinuationKind,
	GoalContinuationAdmission,
	ProviderRecoveryOptions,
	SystemAbortOptions,
} from "./monitor-continuation-types.ts";
import {
	findParkedGoalWait,
	GOAL_WAIT_PARKED_ENTRY_TYPE,
	type GoalWaitParkedEntryData,
	type ParkedGoalTimer,
	type ParkedGoalWait,
} from "./parked-wait.ts";
import {
	buildContinuationPrompt,
	buildGoalStallNotice,
	buildGoalWaitLookNotice,
	buildGoalWaitNotice,
	buildTruncationRecoveryPrompt,
	repeatableContinuationText,
} from "./prompt.ts";
import {
	exhaustedLadderResumeDelayMs,
	GOAL_LIMIT_WAIT_WAKE_LIMIT,
	isLimitRefusal,
	limitWaitFloorMs,
	PROVIDER_RETRY_BASE_MS,
	providerRetryAt,
	providerRetryDelayMs,
	restartProviderRetryDelayMs,
} from "./provider-retry.ts";
import { SessionDisposedError } from "../../../session-read-errors.ts";
import type { TrailingProviderFailure } from "./session-start-continuation.ts";
import { isStaleExtensionContextError } from "./stale-context.ts";
import { resetContinuationStreak } from "./store.ts";
import { goalStoreRef } from "./store-ref.ts";
import { stopHoldLive } from "./stop-pause.ts";
import { collectAssistantUsage } from "./turn-usage.ts";
import type { Goal, TokenUsageSnapshot } from "./types.ts";
import { WaitChannels } from "./wait-channels.ts";
import type { GoalWaitTicker } from "./wait-ticker.ts";

/** Wake source the ask-user extension publishes while an async question is pending. */
const ASK_USER_WAKE_SOURCE = "ask-user";
/** `askUser.timeoutMinutes` default (settings-manager.ts), used when the session exposes no ask-user settings. */
const ASK_USER_DEFAULT_TIMEOUT_MINUTES = 30;

export const GOAL_CONTINUATION_SCHEDULED_EVENT = "goal_continuation_scheduled";
export const GOAL_CONTINUATION_RESUMED_EVENT = "goal_continuation_resumed";
export const GOAL_CONTINUATION_TIMER_STATE_EVENT = "goal_continuation_timer_state";
const GOAL_MONITOR_STALL_EVENT = "goal_monitor_continuation_stall";
/** A limit outlasted GOAL_LIMIT_WAIT_WAKE_LIMIT re-checks: the goal waits for a sign-in, a block reset or input. */
const GOAL_LIMIT_WAIT_PARKED_EVENT = "goal_limit_wait_parked";

/** Why a wait fires: its timer, the last channel ended, a person asked, or a channel cannot be waited for any longer. */
type WaitFire = "timer" | "drained" | "manual" | "channel";

/** The one notice a provider-limit park shows: when the goal resumes, in local time and as the exact instant. */
function providerPauseNotice(retryAt: number): string {
	const local = new Date(retryAt).toLocaleString("en-US", {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		timeZoneName: "short",
	});
	return `Goal paused until ${local} (${new Date(retryAt).toISOString()}): the provider cannot serve before then. It resumes once at that time.`;
}

function isProviderAnswer(message: AgentMessage): boolean {
	return message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted";
}

export class MonitorAwareGoalContinuation {
	readonly #pi: ExtensionAPI;
	readonly #isContinuationPending: () => boolean;
	readonly #markContinuationPending: () => void;
	readonly #waitTicker: GoalWaitTicker | undefined;
	readonly #onWakeState: ((state: GoalWakeState) => void) | undefined;
	readonly #channels = new WaitChannels();
	/** Looks at a lost, stalled or silent channel before the wait's own timer is due. */
	#channelTimer: { readonly handle: ReturnType<typeof setTimeout>; readonly dueAtMs: number } | undefined;
	/** Ends the time the sources of a restored wait have to report. */
	#reportTimer: ReturnType<typeof setTimeout> | undefined;
	#turnRunning = false;
	#hasStarted = false;
	#ctx: ExtensionContext | undefined;
	#goal: Goal | null = null;
	#instructions: { readonly state: string; readonly source: string } | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#deadlineTimer: ReturnType<typeof setTimeout> | undefined;
	#timerGeneration = 0;
	#scheduledContinuationKind: DelayedContinuationKind | undefined;
	#armedDrainFire = false;
	#channelStateUnsubscribers: Array<() => void> = [];
	#lastAgentEndMessages: readonly AgentMessage[] = [];
	#consecutiveLengthRecoveries = new Map<string, number>();
	#recentNormalizedOutputHashes: string[] = [];
	#toollessContinuationStreak = 0;
	#recentToolEffects: string[] = [];
	#lastTurnNewToolEffect = false;
	#recentToolCalls: string[] = [];
	#idleReplyStreak = 0;
	/** Timer wakes in a row that fired only because a question to the user was still pending (#5160). */
	#askUserWaitWakes = 0;
	/** The next turn answers an admitted monitor-delayed continuation (a backstop or drain fire). */
	#awaitingMonitorWakeReply = false;
	/** The next turn answers a timer re-check of a wait; the value is how long that re-check waited. */
	#answeringWaitCheckMs: number | undefined;
	/** How long an unconfigured wait lasts before its next re-check; undefined is the first re-check's delay. */
	#quietWaitMs: number | undefined;
	#toollessStreakGoalId: string | null = null;
	#endedTurnWasUserInitiated = false;
	#lastTurnUsage: TokenUsageSnapshot | undefined;
	#scheduledAtMs: number | undefined;
	#scheduledDueAtMs: number | undefined;
	#scheduledCache: GoalCacheWarmMetrics | undefined;
	#scheduledDelayMs: number | undefined;
	#askUserDeadlineAtMs: number | undefined;
	#cacheWarmIteration = 0;
	#scheduledCacheWarmIteration: number | undefined;
	#heldTimer:
		| { kind: DelayedContinuationKind; remainingMs: number; heldAtMs: number; totalMs: number; drainFire: boolean }
		| undefined;
	#directInputHolds = new Set<string>();
	#pendingSystemRecovery: SystemAbortOptions | undefined;
	#pendingProviderRecovery: ProviderRecoveryOptions | undefined;
	#providerRetryAttempts = 0;
	#providerRetryDelayMs: number | undefined;
	/** The armed provider retry waits out a usage or rate limit, so its wake spends no continuation budget (senpi#4085). */
	#limitWait = false;
	#limitWakes = 0;
	#limitParked = false;
	#goalWakeMode: GoalWakeMode = "default";
	#suppressedMonitorWait = false;

	constructor(
		pi: ExtensionAPI,
		isContinuationPending: () => boolean = () => false,
		markContinuationPending: () => void = () => {},
		waitTicker?: GoalWaitTicker,
		onWakeState?: (state: GoalWakeState) => void,
	) {
		this.#pi = pi;
		this.#isContinuationPending = isContinuationPending;
		this.#markContinuationPending = markContinuationPending;
		this.#waitTicker = waitTicker;
		this.#onWakeState = onWakeState;
		this.#subscribeToChannelState();
		// A login or an explicit block reset can end the wait early: re-check the provider now (senpi#4085).
		this.#channelStateUnsubscribers.push(
			subscribeProviderAccountEvents((event) => {
				if (event.type === "accounts_changed" && event.remedy !== undefined) this.#wakeLimitWait();
			}),
		);
	}

	#wakeLimitWait(): void {
		const goal = this.#goal;
		const waiting = this.#scheduledContinuationKind === "providerRetry" || this.#limitParked;
		if (!this.#limitWait || !waiting || goal === null) return;
		this.#limitWakes = 0;
		this.#limitParked = false;
		this.#cancelTimer();
		this.#providerRetryDelayMs = 0;
		this.#schedule(goal, "providerRetry");
	}

	/**
	 * Arms the next re-check of a limit wait, never sooner than the provider backoff. A limit that outlasts
	 * GOAL_LIMIT_WAIT_WAKE_LIMIT re-checks parks the goal, still active, until a sign-in, a block reset or input.
	 */
	#armLimitWait(goal: Goal, delayMs: number): boolean {
		this.#limitWait = true;
		this.#limitWakes += 1;
		if (this.#limitWakes > GOAL_LIMIT_WAIT_WAKE_LIMIT) {
			this.#limitParked = true;
			this.#publish(GOAL_LIMIT_WAIT_PARKED_EVENT, { goalId: goal.id, wakes: GOAL_LIMIT_WAIT_WAKE_LIMIT });
			if (this.#ctxHasUI()) {
				this.#ctx?.ui.notify(
					`Goal paused: the provider kept refusing for a usage limit through ${GOAL_LIMIT_WAIT_WAKE_LIMIT} re-checks. It resumes after a sign-in, an account block reset, or your next message.`,
					"warning",
				);
			}
			return false;
		}
		this.#providerRetryDelayMs = Math.max(delayMs, limitWaitFloorMs(this.#providerRetryAttempts));
		this.#schedule(goal, "providerRetry");
		return true;
	}

	start(ctx: ExtensionContext): void {
		this.#cancelTimer();
		this.#ctx = ctx;
		this.#goalWakeMode = "default";
		this.#suppressedMonitorWait = false;
		this.#clearReportTimer();
		this.#turnRunning = false;
		if (this.#hasStarted) this.#clearWakeSources();
		else this.#hasStarted = true;
		this.#goal = null;
		this.#lastAgentEndMessages = [];
		this.#directInputHolds.clear();
		this.#resetContinuationState();
		this.#notifyWakeState();
	}

	async afterAgentEnd(options: AgentEndOptions): Promise<Goal | null> {
		const answeredMonitorWake =
			this.#awaitingMonitorWakeReply || options.messages.some((message) => isMonitorNotification(message));
		this.#awaitingMonitorWakeReply = false;
		const checkedAfterMs = this.#answeringWaitCheckMs;
		this.#answeringWaitCheckMs = undefined;
		if (options.goal?.id !== this.#goal?.id) this.#resetContinuationState();
		if (this.#scheduledContinuationKind !== undefined && this.#scheduledContinuationKind !== "monitor") {
			this.#cancelTimer();
		}
		// A failed run that the host retries inside the turn ends here too, and it is still the same outage.
		if (options.messages.some(isProviderAnswer)) this.#restartProviderBackoff();
		this.#ctx = options.ctx;
		this.#goal = options.goal;
		this.#lastAgentEndMessages = options.messages;
		this.#lastTurnUsage = collectAssistantUsage([...options.messages]);
		this.#resetLengthRecoveryAfterCleanStop(options.goal, options.messages);
		const turnUsedTools = continuationTurnUsedTools(options.messages);
		// A person's words delivered by a human-input monitor are new input, exactly like a typed message.
		const humanInput = options.messages.some(isHumanInputMonitorNotification);
		this.#recordAssistantOutput(options.messages, turnUsedTools || humanInput, answeredMonitorWake);
		if (options.goal?.status !== "active") {
			this.#cancelTimer();
			this.#resetContinuationState();
			return options.goal;
		}
		// A turn the provider refused (a blocked pool, an outage) was not the model choosing to skip tools:
		// it neither counts toward nor clears the stall streak (senpi#3975).
		if (lastAssistantMessage(options.messages)?.stopReason !== "error") {
			this.#recordToollessContinuationTurn(options.goal, turnUsedTools || humanInput);
		}
		const immediateInput = await this.#buildVerdictInput(options.ctx, options.goal, "immediate", options.messages);
		const toolEffect = this.#recordToolEffect(options.messages);
		this.#lastTurnNewToolEffect = toolEffect.newEffect;
		const otherProgress = humanInput || hasGoalTodoProgress(immediateInput);
		const madeProgress = toolEffect.progress || otherProgress;
		// Work done between wakes means the goal is not only waiting on the question.
		if (toolEffect.newEffect || otherProgress) this.#askUserWaitWakes = 0;
		this.#channels.noteTold(TERMINAL_MONITORS_WAKE_SOURCE, pausedMonitorsToldIn(options.messages));
		const lostDuringTurn = this.#channels.hasLoss();
		this.#channels.explainLosses();
		if (
			otherProgress ||
			toolEffect.newCall ||
			lostDuringTurn ||
			(checkedAfterMs === undefined && toolEffect.newEffect)
		) {
			// The far re-check armed during the quiet wait would hide a goal that stopped early after this work.
			if (this.#quietWaitMs !== undefined && this.#scheduledContinuationKind === "monitor") this.#cancelTimer();
			this.#quietWaitMs = undefined;
		} else if (checkedAfterMs !== undefined)
			this.#quietWaitMs = nextGoalWaitDelayMs(checkedAfterMs);
		const goal =
			!this.#endedTurnWasUserInitiated && (madeProgress || hasGoalContinuationProgress(immediateInput))
				? ((await resetContinuationStreak(goalStoreRef(options.ctx.sessionManager, options.ctx.cwd), {
						progress: madeProgress,
						unattended: humanInput,
					})) ?? options.goal)
				: options.goal;
		this.#goal = goal;
		this.#recordIdleReply(options.messages, {
			turnUsedTools,
			progressed: toolEffect.newEffect || otherProgress,
			answeredMonitorWake,
		});
		const immediateVerdict = evaluateGoalContinuation({
			goal,
			...(await this.#buildVerdictInput(options.ctx, goal, "immediate", options.messages)),
		});
		if (this.#endedTurnWasUserInitiated) {
			this.#endedTurnWasUserInitiated = false;
			this.#cancelTimer();
			if (immediateVerdict.kind === "continue") {
				if (this.#activeWakeSourceCount() > 0) this.#waitForChannels(goal);
				else this.#schedule(goal, "userGrace");
				return goal;
			}
			switch (immediateVerdict.reason) {
				case "not-eligible":
				case "single-flight":
					return goal;
				case "stale":
				case "idle":
				case "awaiting-input":
				case "context-overflow":
				case "cap":
				case "repetition":
				case "length-exhausted":
				case "no-progress": {
					const admission = await this.#admitAndQueue(options.ctx, goal, "immediate", options.messages);
					return admission.goal;
				}
			}
		}
		if (immediateVerdict.kind === "deny" && immediateVerdict.reason === "not-eligible") {
			this.#cancelSuppressedMonitorWait();
			return goal;
		}

		if (this.#activeWakeSourceCount() === 0) {
			this.#cancelTimer();
			const admission = await this.#admitAndQueue(options.ctx, goal, "immediate", options.messages);
			return admission.goal;
		}
		this.#waitForChannels(goal);
		return goal;
	}

	async afterSystemAbort(options: SystemAbortOptions): Promise<Goal | null> {
		this.noteContinuationStarted();
		if (options.goal?.id !== this.#goal?.id) this.#resetContinuationState();
		this.#pendingSystemRecovery = undefined;
		this.#ctx = options.ctx;
		this.#goal = options.goal;
		this.#lastAgentEndMessages = options.messages;
		this.#lastTurnUsage = collectAssistantUsage([...options.messages]);
		if (options.goal?.status !== "active") {
			this.#resetContinuationState();
			return options.goal;
		}
		if (options.willRetry) {
			this.#cancelSuppressedMonitorWait();
			return options.goal;
		}
		// A deadline stop is never auto-continued; the hold releases on admitted user input.
		if ((await readGoalBranchFacts(options.ctx.sessionManager)).deadlineStop !== undefined) {
			this.#cancelSuppressedMonitorWait();
			return options.goal;
		}
		if (this.#activeWakeSourceCount() > 0) this.#waitForChannels(options.goal);
		else if (lastAssistantMessage(options.messages)?.stopReason === "error") {
			this.#pendingSystemRecovery = options;
		}
		return options.goal;
	}

	async afterProviderFailure(options: ProviderRecoveryOptions): Promise<Goal | null> {
		this.noteContinuationStarted();
		if (options.goal?.id !== this.#goal?.id) this.#resetContinuationState();
		// The last answer is the failure, whatever its stop reason says; the run may have worked before it.
		const failure = options.messages.findLastIndex((message) => message.role === "assistant");
		if (options.messages.slice(0, failure).some(isProviderAnswer)) this.#restartProviderBackoff();
		this.#pendingProviderRecovery = undefined;
		this.#cancelSuppressedMonitorWait();
		this.#ctx = options.ctx;
		this.#goal = options.goal;
		this.#lastAgentEndMessages = options.messages;
		this.#lastTurnUsage = collectAssistantUsage([...options.messages]);
		if (options.goal?.status !== "active") {
			this.#resetContinuationState();
			return options.goal;
		}
		if (!options.willRetry) this.#pendingProviderRecovery = options;
		return options.goal;
	}

	async afterAgentSettled(fallbackExhausted?: { resumeAt?: number }): Promise<Goal | null | undefined> {
		const kind = this.#scheduledContinuationKind;
		if (
			kind !== undefined &&
			this.#scheduledDueAtMs !== undefined &&
			this.#scheduledDueAtMs <= Date.now() &&
			this.#directInputHolds.size === 0
		) {
			await this.#continueIfEligible(kind, this.#armedDrainFire ? "drained" : "timer");
		}
		const pendingSystem = this.#pendingSystemRecovery;
		const pendingProvider = this.#pendingProviderRecovery;
		this.#pendingSystemRecovery = undefined;
		this.#pendingProviderRecovery = undefined;
		if (fallbackExhausted !== undefined) return this.#parkUntilLadderReset(fallbackExhausted.resumeAt);
		if (pendingSystem !== undefined && pendingSystem.goal !== null && pendingSystem.event.abortSource !== "user") {
			return (
				await this.#admitAndQueue(pendingSystem.ctx, pendingSystem.goal, "systemRecovery", pendingSystem.messages)
			).goal;
		}
		if (
			pendingProvider === undefined ||
			pendingProvider.goal === null ||
			pendingProvider.event.abortSource === "user"
		) {
			return undefined;
		}
		this.#providerRetryAttempts += 1;
		this.#limitWait = isLimitRefusal(pendingProvider.messages);
		const now = Date.now();
		const retryAt = providerRetryAt(pendingProvider.messages, now);
		const delayMs = providerRetryDelayMs(this.#providerRetryAttempts, retryAt, now);
		if (this.#limitWait) {
			this.#cancelTimer();
			const armed = this.#armLimitWait(pendingProvider.goal, delayMs);
			if (armed && retryAt !== undefined && this.#ctxHasUI(pendingProvider.ctx)) {
				pendingProvider.ctx.ui.notify(providerPauseNotice(retryAt), "info");
			}
			return pendingProvider.goal;
		}
		if (delayMs > 0) {
			this.#cancelTimer();
			this.#providerRetryDelayMs = delayMs;
			this.#schedule(pendingProvider.goal, "providerRetry");
			if (retryAt !== undefined && this.#ctxHasUI(pendingProvider.ctx)) {
				pendingProvider.ctx.ui.notify(providerPauseNotice(retryAt), "info");
			}
			return pendingProvider.goal;
		}
		return (
			await this.#admitAndQueue(
				pendingProvider.ctx,
				pendingProvider.goal,
				"providerRecovery",
				pendingProvider.messages,
			)
		).goal;
	}

	/**
	 * senpi#3709: every fallback rung failed, so a continuation now would hit the same limits. Park on
	 * the soonest reset the run named; with no known reset, re-check on the provider backoff (senpi#4085).
	 */
	#parkUntilLadderReset(resumeAt: number | undefined): Goal | undefined {
		const goal = this.#goal;
		if (goal?.status !== "active") return undefined;
		this.#cancelTimer();
		this.#providerRetryAttempts += 1;
		// No failure named a reset: re-check on the provider backoff (15 s doubling to 30 min) rather than wait for input.
		this.#armLimitWait(goal, resumeAt === undefined ? 0 : exhaustedLadderResumeDelayMs(resumeAt, Date.now()));
		return goal;
	}

	/**
	 * A restart reopened a goal whose newest run ended on a provider error (senpi#7449): re-arm that run's retry wait
	 * instead of asking the provider again during start.
	 */
	resumeProviderRetryAfterRestart(ctx: ExtensionContext, goal: Goal, failure: TrailingProviderFailure): void {
		this.#cancelTimer();
		this.#ctx = ctx;
		this.#goal = goal;
		this.#lastAgentEndMessages = [failure.failure];
		this.#providerRetryAttempts = failure.attempts;
		this.#limitWait = isLimitRefusal([failure.failure]);
		this.#providerRetryDelayMs = restartProviderRetryDelayMs(
			failure.failure,
			failure.attempts,
			ctx.sessionManager.getSessionId(),
			Date.now(),
		);
		this.#schedule(goal, "providerRetry");
	}

	syncGoal(goal: Goal | null): void {
		if (goal?.id !== this.#goal?.id) this.#resetContinuationState();
		// Only a resume (`/goal resume`, an accepted message) clears a stop, so the resumed goal starts a fresh idle count.
		if (this.#goal?.continuationStoppedAt !== undefined && goal?.continuationStoppedAt === undefined) {
			this.#idleReplyStreak = 0;
			this.#askUserWaitWakes = 0;
		}
		this.#goal = goal;
		if (goal?.status !== "active") {
			this.#cancelTimer();
			this.#resetContinuationState();
		}
		this.#notifyWakeState();
	}

	/** The user's per-session `/goal-wake` mode; restoring it parks or releases the monitor immediately. */
	setGoalWakeMode(mode: GoalWakeMode): void {
		if (this.#goalWakeMode === mode) return;
		const wasLanes = this.#goalWakeMode === "lanes";
		this.#goalWakeMode = mode;
		if (this.#policySuppressesMonitor()) {
			this.#parkMonitorForPolicy();
			this.#notifyWakeState();
			return;
		}

		const goal = this.#goal;
		const hasLiveSources = this.#activeWakeSourceCount() > 0;
		// Extension slash commands dispatch before input events, so a command does not cancel the
		// timer itself. A real user prompt's admission calls noteUserPrompt -> cancelTimer, which
		// clears scheduledContinuationKind; default mode must not re-arm from live sources alone.
		const parkedMonitorWait =
			this.#scheduledContinuationKind === "monitor" && this.#suppressedMonitorWait;
		if (wasLanes && goal?.status === "active" && hasLiveSources && parkedMonitorWait && !this.#stopHeld()) {
			this.#suppressedMonitorWait = false;
			this.#scheduledContinuationKind = undefined;
			this.#schedule(goal, "monitor");
		} else if (this.#suppressedMonitorWait) {
			this.#cancelTimer();
		}
		this.#notifyWakeState();
	}

	goalWakeState(): GoalWakeState {
		const scheduled = this.scheduledContinuation();
		return {
			mode: this.#goalWakeMode,
			goalActive: this.#goal?.status === "active",
			childCount: this.#channels.children(),
			wakeSourceCount: this.#activeWakeSourceCount(),
			questionPending: this.#questionPending(),
			scheduled,
			effective: this.#policySuppressesMonitor() && this.#goal?.status === "active",
			parked: this.#scheduledContinuationKind === "monitor" && this.#suppressedMonitorWait,
		};
	}

	/** Unattended replies in a row that made no progress, the count the idle guard reads (#5160). */
	idleReplyStreak(): number {
		return this.#idleReplyStreak;
	}

	/** The continuation timer armed right now, if any (monitor backstop, user grace, provider retry). */
	scheduledContinuation(): DelayedContinuationKind | undefined {
		return this.#scheduledContinuationKind;
	}

	/** A system or provider recovery staged for `agent_settled`. */
	hasStagedRecovery(): boolean {
		return this.#pendingSystemRecovery !== undefined || this.#pendingProviderRecovery !== undefined;
	}

	/** Live resumption channels known to this generation (e.g. terminal snapshots replayed on reload). */
	hasActiveWakeSources(): boolean {
		return this.#activeWakeSourceCount() > 0;
	}

	/**
	 * Re-arms the monitor-delayed backstop a reload tore down with the retired
	 * generation, so a later wake-source drain can still deliver the goal
	 * continuation. No-op unless the goal is active, a wake source is live, and
	 * no continuation is already scheduled.
	 */
	rearmMonitorBackstop(goal: Goal): void {
		if (goal.status !== "active" || this.#activeWakeSourceCount() === 0) return;
		this.#goal = goal;
		this.#schedule(goal, "monitor");
	}

	/**
	 * Goes on with the wait the branch records as parked, after a reload or in a new host: same iteration, cache snapshot,
	 * step and due time, no second card and no model turn. Most sources report only after this extension started, the
	 * task extension after it has re-attached its children, so each of the wait's sources counts as live until it reports
	 * or GOAL_REPORT_GRACE_MS has passed. Answers false when no wait is parked, and for a goal whose continuation stopped:
	 * it is still active, and its parked wait is still on the branch, but only a person's words start it again (#5160).
	 */
	async restoreParkedWait(goal: Goal): Promise<boolean> {
		if (goal.status !== "active" || goal.continuationStoppedAt !== undefined) return false;
		const parked = await this.#parkedWait(goal.id);
		if (parked === undefined) return false;
		this.#channels.expect(parked.wakeSources, parked.toldNotices);
		if (this.#activeWakeSourceCount() === 0 && !this.#channels.hasLoss()) return false;
		this.#goal = goal;
		if (parked.timer?.quiet === true) this.#quietWaitMs = parked.timer.delayMs;
		this.#schedule(goal, "monitor", false, parked.timer);
		if (this.#channels.awaitsReports())
			this.#reportTimer = setTimeout(() => {
				this.#reportTimer = undefined;
				this.#channels.giveUpOnUnreported();
				this.#followChannels();
			}, GOAL_REPORT_GRACE_MS);
		this.#watchChannels();
		return true;
	}

	/** A turn is running from here to `noteTurnEnded`; it tells the model itself what its channels delivered. */
	noteTurnStarted(): void {
		this.#turnRunning = true;
		this.#clearChannelTimer();
		this.#channels.explainLosses();
	}

	noteTurnEnded(): void {
		this.#turnRunning = false;
	}

	/** A retired ctx throws from its getters (see `#ctxHasUI`); it has no branch to restore from. */
	async #parkedWait(goalId: string): Promise<ParkedGoalWait | undefined> {
		try {
			return findParkedGoalWait((await this.#ctx?.sessionManager?.getBranch(undefined, { withoutImages: true })) ?? [], goalId);
		} catch (error) {
			if (isStaleExtensionContextError(error)) return undefined;
			throw error;
		}
	}

	/** Temporarily prevents a scheduled continuation from racing unresolved direct-input admission. */
	holdDirectInput(inputId: string): void {
		if (this.#directInputHolds.has(inputId)) return;
		this.#directInputHolds.add(inputId);
		if (
			this.#directInputHolds.size !== 1 ||
			this.#timer === undefined ||
			this.#scheduledContinuationKind === undefined
		) {
			return;
		}
		const heldAtMs = Date.now();
		this.#heldTimer = {
			kind: this.#scheduledContinuationKind,
			remainingMs: Math.max(0, (this.#scheduledDueAtMs ?? heldAtMs) - heldAtMs),
			heldAtMs,
			totalMs: this.#scheduledDelayMs ?? GOAL_USER_GRACE_DELAY_MS,
			drainFire: false,
		};
		this.#clearArmedTimers();
		this.#scheduledDueAtMs = undefined;
		this.#waitTicker?.stop();
	}

	/** Resolves one admission hold without allowing overlapping inputs to consume each other. */
	resolveDirectInput(inputId: string, accepted: boolean): void {
		if (!this.#directInputHolds.delete(inputId)) return;
		if (accepted) {
			this.#heldTimer = undefined;
			this.noteUserPrompt();
			return;
		}
		if (this.#directInputHolds.size > 0 || this.#heldTimer === undefined) return;
		const held = this.#heldTimer;
		this.#heldTimer = undefined;
		const elapsedWhileHeldMs = Math.max(0, Date.now() - held.heldAtMs);
		this.#armTimer(held.kind, Math.max(0, held.remainingMs - elapsedWhileHeldMs), held.totalMs, held.drainFire);
	}

	/** An accepted real user prompt starts a grace-governed user turn. */
	noteUserPrompt(): void {
		this.#cancelTimer();
		this.#pendingProviderRecovery = undefined;
		this.#endedTurnWasUserInitiated = true;
		this.#resetContinuationState();
	}

	/** Cancel parked work before asynchronous user-abort accounting can yield. */
	cancelWait(): void {
		this.#cancelTimer();
		this.#resetContinuationState();
	}

	/** A hidden continuation or system recovery has started, so the next end is not user-initiated. */
	noteContinuationStarted(): void {
		this.#endedTurnWasUserInitiated = false;
	}

	dispose(): void {
		this.#cancelTimer();
		this.#clearReportTimer();
		for (const unsubscribe of this.#channelStateUnsubscribers) unsubscribe();
		this.#channelStateUnsubscribers = [];
		this.#ctx = undefined;
		this.#goal = null;
		this.#clearWakeSources();
		this.#lastAgentEndMessages = [];
		this.#directInputHolds.clear();
		this.#resetContinuationState();
	}

	/** The turn ended while channels are live: arms the wait, or keeps the one a delivery interrupted. */
	#waitForChannels(goal: Goal): void {
		const kept = this.#scheduledContinuationKind === "monitor" && !this.#suppressedMonitorWait;
		this.#schedule(goal, "monitor");
		// The turn's messages follow the wait's own entry, so a restart would no longer find it.
		if (kept) this.#recordParkedWait(goal);
		this.#watchChannels();
	}

	#recordParkedWait(goal: Goal): void {
		const iteration = this.#scheduledCacheWarmIteration;
		const delayMs = this.#scheduledDelayMs;
		const dueAtMs = this.#scheduledDueAtMs;
		const cache = this.#scheduledCache;
		this.#pi.appendEntry?.<GoalWaitParkedEntryData>(GOAL_WAIT_PARKED_ENTRY_TYPE, {
			goalId: goal.id,
			...(iteration !== undefined && delayMs !== undefined && dueAtMs !== undefined
				? {
						iteration,
						delayMs,
						dueAtMs,
						...(cache !== undefined ? { cache } : {}),
						...(this.#quietWaitMs !== undefined && !this.#questionPending() ? { quiet: true } : {}),
					}
				: {}),
			wakeSources: this.#channels.snapshot(),
			toldNotices: this.#channels.told(),
		});
	}

	#schedule(goal: Goal, kind: DelayedContinuationKind, repark = false, parked?: ParkedGoalTimer): void {
		if (kind === "monitor" && this.#policySuppressesMonitor()) {
			this.#parkRequestedMonitor();
			this.#recordParkedWait(goal);
			return;
		}
		if (this.#scheduledContinuationKind !== undefined) return;
		// A live wake source arms the periodic backstop only: the normal resumption
		// is the drain fire in #setWakeSourceCount, and the backstop re-checks the
		// goal every `promptCache.goalBackstopMaxSeconds` in case the source never
		// delivers. A pending ask-user question is the exception: re-prompting the
		// model every backstop while the user is deciding is noise it cannot act
		// on, so the wait is parked on the question's own deadline instead.
		// A best-effort prompt cache has no TTL to land inside, so an unconfigured
		// backstop there is the long liveness re-check (senpi#831).
		// Without a period of the user's own, a wait on watched channels whose re-check changed nothing grows (`#quietWaitMs`).
		const askUserWaitMs = kind === "monitor" ? this.#askUserWaitMs() : undefined;
		const delayMs =
			kind === "monitor"
				? (parked?.delayMs ??
					askUserWaitMs ??
					this.#wakeSourceWaitMs())
				: kind === "providerRetry"
					? (this.#providerRetryDelayMs ?? PROVIDER_RETRY_BASE_MS)
					: GOAL_USER_GRACE_DELAY_MS;
		this.#scheduledDelayMs = delayMs;
		let remainingMs = delayMs;
		if (kind === "monitor") {
			if (parked !== undefined) this.#cacheWarmIteration = parked.iteration;
			else if (!repark) this.#cacheWarmIteration += 1;
			this.#scheduledCacheWarmIteration = this.#cacheWarmIteration;
			const iteration = this.#scheduledCacheWarmIteration;
			const cache =
				parked !== undefined
					? parked.cache
					: estimateCacheWarmMetrics(this.#ctx?.model, process.env, this.#lastTurnUsage);
			const wakeSources = this.#wakeSourceSnapshot();
			this.#scheduledCache = cache;
			this.#scheduledAtMs = parked !== undefined ? parked.dueAtMs - delayMs : Date.now();
			if (parked !== undefined) remainingMs = Math.max(0, parked.dueAtMs - Date.now());
			const scheduleData = createGoalCacheWarmScheduleData({
				goalId: goal.id,
				delayMs,
				scheduledAtMs: this.#scheduledAtMs,
				iteration,
				activeMonitorCount: this.#activeWakeSourceCount(),
				wakeSources,
				toldNotices: this.#channels.told(),
				...(cache !== undefined ? { cache } : {}),
				quiet: this.#quietWaitMs !== undefined && askUserWaitMs === undefined,
			});
			this.#publish(GOAL_CONTINUATION_SCHEDULED_EVENT, scheduleData);
			// Progress adjusts this wait; it is not another cache-warm iteration
			// or transcript entry for every keystroke in the answer composer.
			if (!repark && parked === undefined)
				this.#appendWarmupEntry({
					phase: "scheduled",
					...scheduleData,
				});
		} else {
			this.#scheduledAtMs = undefined;
			this.#scheduledCache = undefined;
			this.#scheduledCacheWarmIteration = undefined;
		}
		this.#scheduledContinuationKind = kind;
		this.#publish(GOAL_CONTINUATION_TIMER_STATE_EVENT, { armed: true, kind, dueAtMs: Date.now() + remainingMs });
		if (this.#directInputHolds.size > 0) {
			this.#heldTimer = { kind, remainingMs, heldAtMs: Date.now(), totalMs: delayMs, drainFire: false };
			return;
		}
		this.#armTimer(kind, remainingMs, delayMs);
	}

	/** The wait on a live wake source that is not a question: the configured period, or one that grows while it is quiet. */
	#wakeSourceWaitMs(): number {
		const configured = this.#ctx?.getPromptCacheGoalBackstopMaxSeconds?.();
		const periodMs = resolveGoalMonitorContinuationDelayMs(
			resolveGoalBackstopMaxSecondsForCache(
				configured,
				resolveGoalPromptCacheLifetime(this.#ctx?.model, process.env),
			),
		);
		return configured === undefined && this.#channels.allWatched()
			? Math.max(periodMs, this.#quietWaitMs ?? 0)
			: periodMs;
	}

	/**
	 * `hasUI` is an `assertActive()`-guarded getter, so a ctx retired by session
	 * replacement or reload THROWS instead of reporting false. Optional chaining
	 * only guards an undefined ctx (what `dispose()` leaves behind), never a stale
	 * object left by a replacement that never disposed this monitor. Callers reach
	 * this from timer and event callbacks where a throw is fatal, so a retired ctx
	 * reports "no UI" and any other failure keeps its current behavior.
	 */
	#ctxHasUI(ctx: ExtensionContext | undefined = this.#ctx): boolean {
		try {
			return ctx?.hasUI === true;
		} catch (error) {
			if (isStaleExtensionContextError(error)) return false;
			throw error;
		}
	}

	#stopHeld(): boolean {
		const ctx = this.#ctx;
		if (ctx === undefined) return true;
		try {
			return stopHoldLive(ctx);
		} catch (error) {
			if (isStaleExtensionContextError(error)) return true;
			throw error;
		}
	}

	/** Runs from a bare setTimeout: anything thrown there escapes as an uncaughtException and kills the session. */
	#noteFireFailure(error: unknown): void {
		// A retired ctx cannot be notified, and its own staleness is the expected cause of this rejection after a session
		// replacement, so drop it quietly. A session disposed while the continuation read its history is the same
		// retirement seen from the read side.
		if (isStaleExtensionContextError(error) || error instanceof SessionDisposedError || !this.#ctxHasUI()) return;
		const message = error instanceof Error ? error.message : String(error);
		this.#ctx?.ui.notify(`Goal continuation delivery failed: ${message}`, "error");
	}

	/** The channels changed while the goal waits: an ended wait fires, a doubtful channel is looked at soon. */
	#followChannels(): void {
		if (this.#activeWakeSourceCount() === 0 && this.#scheduledContinuationKind === "monitor" && !this.#channels.hasLoss())
			this.#armDrainFire();
		else this.#watchChannels();
	}

	/**
	 * Arms the early look at a channel that stalled, has been silent for long, or went away. One that went away gets time
	 * to deliver: a turn that starts meanwhile, or a queue that takes its place, calls the look off.
	 */
	#watchChannels(): void {
		if (this.#turnRunning || this.#scheduledContinuationKind !== "monitor") return;
		const graceMs = this.#channels.hasUntoldNotice()
			? 1_000
			: this.#channels.hasLoss() && !this.#policySuppressesMonitor()
				? GOAL_LOSS_GRACE_MS
				: undefined;
		if (graceMs === undefined) return this.#clearChannelTimer();
		const dueAtMs = Date.now() + graceMs;
		if (this.#channelTimer !== undefined && this.#channelTimer.dueAtMs <= dueAtMs) return;
		this.#clearChannelTimer();
		const handle = setTimeout(() => {
			this.#channelTimer = undefined;
			// The person is typing: look again once they had time to send it.
			if (this.#directInputHolds.size > 0) return this.#watchChannels();
			this.#continueIfEligible("monitor", "channel").catch((error: unknown) => {
				this.#cancelTimer();
				this.#noteFireFailure(error);
			});
		}, graceMs);
		this.#channelTimer = { handle, dueAtMs };
	}

	#clearChannelTimer(): void {
		if (this.#channelTimer !== undefined) clearTimeout(this.#channelTimer.handle);
		this.#channelTimer = undefined;
	}

	#clearReportTimer(): void {
		clearTimeout(this.#reportTimer);
		this.#reportTimer = undefined;
	}

	#armTimer(kind: DelayedContinuationKind, delayMs: number, totalMs: number, drainFire = false): void {
		this.#clearArmedTimers();
		const generation = this.#timerGeneration;
		this.#scheduledDueAtMs = Date.now() + delayMs;
		this.#armedDrainFire = drainFire;
		const ctx = this.#ctx;
		if (ctx !== undefined && this.#ctxHasUI(ctx)) {
			this.#waitTicker?.sync(ctx, {
				kind,
				remainingMs: delayMs,
				totalMs,
				channelCounts: this.#wakeSourceSnapshot(),
			});
		}
		let running = false;
		const fire = () => {
			if (generation !== this.#timerGeneration || running) return;
			running = true;
			void this.#continueIfEligible(kind, drainFire ? "drained" : "timer")
				.catch((error: unknown) => {
					if (generation === this.#timerGeneration) this.#cancelTimer();
					this.#noteFireFailure(error);
				})
				.finally(() => {
					running = false;
				});
		};
		this.#timer = setTimeout(fire, delayMs);
		// Independently armed: losing the primary callback must not lose the wait's deadline (#4050).
		// A busy session retains its due work for agent_settled instead of scheduling over an active turn.
		this.#deadlineTimer = setTimeout(fire, delayMs + 1_000);
	}

	async #continueIfEligible(kind: DelayedContinuationKind, cause: WaitFire): Promise<void> {
		const drainFire = cause === "drained";
		const ctx = this.#ctx;
		const goal = this.#goal;
		if (ctx === undefined || goal?.status !== "active") {
			this.#cancelTimer();
			return;
		}
		if (kind === "monitor" && this.#goalWakeMode === "lanes" && this.#stopHeld()) {
			this.#cancelTimer();
			return;
		}
		if (kind === "monitor" && cause === "timer" && this.#policySuppressesMonitor()) {
			this.#parkMonitorForPolicy();
			return;
		}
		// This callback can race the end of a turn. Do not consume its only recovery state on a decline:
		// the independent deadline retries once, and agent_settled retries as soon as the run is idle.
		if (!ctx.isIdle() || ctx.hasPendingMessages() || this.#directInputHolds.size > 0) return;
		this.#clearArmedTimers();
		this.#clearChannelTimer();
		this.#scheduledDueAtMs = undefined;
		this.#scheduledContinuationKind = undefined;
		this.#suppressedMonitorWait = false;
		this.#publish(GOAL_CONTINUATION_TIMER_STATE_EVENT, { armed: false, kind });
		this.#waitTicker?.stop();
		const delayMs =
			this.#scheduledDelayMs ??
			(kind === "monitor"
				? GOAL_MONITOR_CONTINUATION_FALLBACK_DELAY_MS
				: kind === "providerRetry"
					? PROVIDER_RETRY_BASE_MS
					: GOAL_USER_GRACE_DELAY_MS);
		const waitedMs = this.#scheduledAtMs === undefined ? delayMs : Math.max(0, Date.now() - this.#scheduledAtMs);
		const dueAtMs = this.#scheduledAtMs === undefined ? undefined : this.#scheduledAtMs + delayMs;
		const wakeCause = drainFire ? "sources-drained" : "timer";
		const cache = this.#scheduledCache;
		const iteration = this.#scheduledCacheWarmIteration;
		this.#scheduledAtMs = undefined;
		this.#scheduledCache = undefined;
		this.#scheduledDelayMs = undefined;
		this.#scheduledCacheWarmIteration = undefined;
		if ((await readGoalBranchFacts(ctx.sessionManager)).deadlineStop !== undefined) return;
		if (kind === "monitor" && this.#activeWakeSourceCount() === 0 && !drainFire && cause !== "channel") return;
		// A wake source armed during the grace owns the resumption; park on it instead of re-prompting (#5160).
		if (kind === "userGrace" && this.#activeWakeSourceCount() > 0) {
			this.#schedule(goal, "monitor");
			return;
		}
		// A wait that only a pending question keeps alive counts toward the ask-user wake limit; a manual "Check now" does not.
		if (kind === "monitor" && cause === "timer" && this.#onlyAskUserIsLive()) this.#askUserWaitWakes += 1;
		const timedLook = kind === "monitor" && cause === "timer" && !this.#questionPending();
		const quiet = timedLook && this.#quietWaitMs !== undefined;
		const admission = await this.#admitAndQueue(
			ctx,
			goal,
			kind === "monitor" ? "monitorDelayed" : kind === "providerRetry" ? "providerRecovery" : "userGrace",
			this.#lastAgentEndMessages,
			timedLook,
		);
		if (kind === "monitor" && admission.admitted) {
			this.#awaitingMonitorWakeReply = true;
			if (timedLook) this.#answeringWaitCheckMs = delayMs;
		}
		if (kind !== "monitor" || !admission.admitted || iteration === undefined) return;
		const wakeSources = this.#wakeSourceSnapshot();
		this.#publish(GOAL_CONTINUATION_RESUMED_EVENT, {
			goalId: goal.id,
			delayMs,
			dueAtMs,
			waitedMs,
			wakeCause,
			iteration,
			activeMonitorCount: this.#activeWakeSourceCount(),
			wakeSources,
			cache,
		});
		this.#appendWarmupEntry({
			phase: "resumed",
			goalId: goal.id,
			delayMs,
			dueAtMs,
			waitedMs,
			wakeCause,
			iteration,
			activeMonitorCount: this.#activeWakeSourceCount(),
			wakeSources,
			...(cache !== undefined ? { cache } : {}),
			...(quiet ? { quiet: true } : {}),
		});
		if (drainFire || admission.goal.status !== "active") this.#resetCacheWarmIteration();
	}

	async #admitAndQueue(
		ctx: ExtensionContext,
		goal: Goal,
		path: GoalContinuationPath,
		messages: readonly AgentMessage[],
		timedLook = false,
	): Promise<GoalContinuationAdmission> {
		const repeatableText = await this.repeatableInstructions(ctx, goal);
		const input = {
			...(await this.#buildVerdictInput(ctx, goal, path, messages)),
			...(path === "providerRecovery" && this.#limitWait ? { limitWait: true } : {}),
			...(timedLook ? { waitLook: true } : {}),
		};
		const verdict = evaluateGoalContinuation({ goal, ...input });
		const admittedGoal = await admitAndQueueGoalContinuation(this.#pi, ctx, goal, {
			input,
			content: (continuationVerdict) => this.#buildContinuationContent(ctx, goal, continuationVerdict, timedLook),
			repeatableText,
			markContinuationPending: this.#markContinuationPending,
		});
		if (admittedGoal === null) {
			this.#goal = null;
			this.#cancelTimer();
			this.#resetToollessContinuationStreak();
			return { goal, admitted: false };
		}
		if (verdict.kind === "continue" && input.lastStopReason === "length") {
			this.#consecutiveLengthRecoveries.set(goal.id, input.consecutiveLengthRecoveries + 1);
		}
		this.#goal = admittedGoal;
		if (admittedGoal.status !== "active") {
			this.#cancelTimer();
			this.#resetToollessContinuationStreak();
		}
		return { goal: admittedGoal, admitted: verdict.kind === "continue" };
	}

	/**
	 * Names the goal instructions a request may send once. The name is new, so the next continuation goes out whole,
	 * in a new process and whenever the objective or the todo list changed.
	 */
	async repeatableInstructions(ctx: ExtensionContext, goal: Goal): Promise<(content: string) => RepeatableText[]> {
		const { todo } = await readGoalBranchFacts(ctx.sessionManager);
		const state = JSON.stringify([goal.id, goal.objective, todo.phases]);
		if (this.#instructions?.state !== state) {
			this.#instructions = { state, source: `the goal instructions (copy ${randomUUID().slice(0, 8)})` };
		}
		const { source } = this.#instructions;
		return (content) => repeatableContinuationText(content, goal, source);
	}

	#appendWarmupEntry(data: LiveGoalCacheWarmupEntryData): void {
		this.#pi.appendEntry?.<GoalCacheWarmupEntryData>(GOAL_CACHE_WARMUP_ENTRY_TYPE, data);
	}

	async #buildVerdictInput(
		ctx: ExtensionContext,
		goal: Goal,
		path: GoalContinuationPath,
		messages: readonly AgentMessage[],
	): Promise<Omit<GoalContinuationInput, "goal">> {
		const lastAssistant = lastAssistantMessage(messages);
		return {
			isIdle: ctx.isIdle(),
			hasPendingMessages: ctx.hasPendingMessages(),
			path,
			lastStopReason: lastAssistant?.stopReason,
			lastTurnWasMalformedToolUse: lastAssistant?.role === "assistant" && isMalformedToolUseTurn(lastAssistant),
			consecutiveContinuations: goal.consecutiveContinuations ?? 0,
			lastContinuationSignature: goal.lastContinuationSignature,
			newToolEffect: this.#lastTurnNewToolEffect,
			currentSignature: await buildCurrentGoalContinuationSignature(ctx, goal, lastAssistantText(messages)),
			consecutiveLengthRecoveries: this.#consecutiveLengthRecoveries.get(goal.id) ?? 0,
			recentNormalizedOutputHashes: this.#recentNormalizedOutputHashes,
			toollessContinuationStreak: this.#toollessContinuationStreak,
			idleReplyStreak: this.#idleReplyStreak,
			askUserWaitWakes: this.#askUserWaitWakes,
			continuationPending: this.#isContinuationPending(),
			lastTurnStuckOnContextOverflow: isLastTurnStuckOnContextOverflow(ctx, lastAssistant),
		};
	}

	#buildContinuationContent(
		ctx: ExtensionContext,
		goal: Goal,
		verdict: ContinuingGoalContinuationVerdict,
		timedLook: boolean,
	): string {
		let content =
			verdict.prompt === "minimal"
				? buildTruncationRecoveryPrompt()
				: buildContinuationPrompt(goal, { modelId: ctx.model?.id });
		const notices = this.#channels.takeNotices();
		if (notices.length > 0) content = `${buildGoalWaitNotice(notices)}\n\n${content}`;
		else if (timedLook) content = `${buildGoalWaitLookNotice()}\n\n${content}`;
		if (!verdict.stallNotice) return content;

		const liveSources = this.liveWakeSources();
		this.#pi.events?.emit(GOAL_MONITOR_STALL_EVENT, {
			goalId: goal.id,
			consecutiveContinuations: this.#toollessContinuationStreak,
			toolless: true,
		});
		// A timed look may add one row, the model's own line.
		if (!timedLook && this.#ctxHasUI(ctx)) {
			const context =
				liveSources.length > 0 ? `while ${liveSources.join(", ")} channels stayed active` : "without tool use";
			ctx.ui.notify(
				`Goal continuation repeated ${this.#toollessContinuationStreak} toolless turns ${context} - injected a stall check.`,
				"info",
			);
		}
		content = `${buildGoalStallNotice(this.#toollessContinuationStreak, { liveSources })}\n\n${content}`;
		return content;
	}

	/**
	 * A tool-using turn is forward progress, so it clears the repetition window instead of extending it. "Still waiting"
	 * is the right answer to every re-check of a wait, so a reply to a monitor wake holds the window.
	 */
	#recordAssistantOutput(
		messages: readonly AgentMessage[],
		turnUsedTools: boolean,
		answeredMonitorWake: boolean,
	): void {
		if (turnUsedTools) {
			this.#recentNormalizedOutputHashes = [];
			return;
		}
		if (answeredMonitorWake) return;
		const text = lastAssistantText(messages);
		if (normalizeAssistantText(text).length === 0) return;
		this.#recentNormalizedOutputHashes = [...this.#recentNormalizedOutputHashes, hashAssistantText(text)].slice(-3);
	}

	/**
	 * A tool turn is progress only when its calls and outcomes differ from every recent tool turn. With no history
	 * (first turn, or after a reload or input reset) there is nothing to prove change against, so it only seeds the
	 * no-progress guard; `newEffect` still reports it, because for the idle-reply streak a first real action is new.
	 */
	#recordToolEffect(messages: readonly AgentMessage[]): { progress: boolean; newEffect: boolean; newCall: boolean } {
		const fingerprint = toolEffectFingerprint(messages);
		if (fingerprint === undefined) return { progress: false, newEffect: false, newCall: false };
		// Reading the same thing again is not work, whatever it answers.
		const calls = toolCallSignatures(messages);
		const newCall = calls.some((call) => !this.#recentToolCalls.includes(call));
		this.#recentToolCalls = [...this.#recentToolCalls, ...calls].slice(-GOAL_TOOL_EFFECT_WINDOW);
		const seen = this.#recentToolEffects.includes(fingerprint);
		const seeding = this.#recentToolEffects.length === 0;
		this.#recentToolEffects = [...this.#recentToolEffects, fingerprint].slice(-GOAL_TOOL_EFFECT_WINDOW);
		return { progress: !seen && !seeding, newEffect: !seen, newCall };
	}

	/**
	 * Counts unattended replies that made no progress (#5160): a tool-less reply adds one; a new tool effect (the
	 * first one included), human input or todo progress resets; a tool turn repeating a recent effect, a truncated
	 * reply, or a reply to a monitor wake (backstop, drain fire, or monitor event) holds the count.
	 */
	#recordIdleReply(
		messages: readonly AgentMessage[],
		turn: { turnUsedTools: boolean; progressed: boolean; answeredMonitorWake: boolean },
	): void {
		if (this.#endedTurnWasUserInitiated || turn.progressed) {
			this.#idleReplyStreak = 0;
			return;
		}
		if (turn.turnUsedTools || turn.answeredMonitorWake) return;
		if (lastAssistantMessage(messages)?.stopReason === "length") return;
		this.#idleReplyStreak += 1;
	}

	#recordToollessContinuationTurn(goal: Goal, turnUsedTools: boolean): void {
		if (goal.id !== this.#toollessStreakGoalId) {
			this.#toollessStreakGoalId = goal.id;
			this.#toollessContinuationStreak = 0;
		}
		if (this.#endedTurnWasUserInitiated) return;
		if (turnUsedTools) {
			this.#toollessContinuationStreak = 0;
			return;
		}
		this.#toollessContinuationStreak += 1;
	}

	#resetLengthRecoveryAfterCleanStop(goal: Goal | null, messages: readonly AgentMessage[]): void {
		if (goal === null || lastAssistantMessage(messages)?.stopReason !== "stop") return;
		this.#consecutiveLengthRecoveries.delete(goal.id);
	}

	#subscribeToChannelState(): void {
		const events = this.#pi.events;
		if (events === undefined) return;
		this.#channelStateUnsubscribers.push(
			...subscribeGoalChannelState(events, {
				onWakeSource: (source, activeCount, event) => this.#setWakeSourceCount(source, activeCount, event),
				onContinuationHold: (source, active) => {
					const inputId = `external:${source}`;
					if (active) this.holdDirectInput(inputId);
					else this.resolveDirectInput(inputId, false);
				},
			}),
		);
	}

	/**
	 * Remaining wait on a pending async ask-user question, or `undefined` when no
	 * question is live. A deadline already in the past means the question outlived
	 * its first idle window - the extension restarts that timer whenever the user
	 * interacts - so the goal parks for one more window instead of falling back to
	 * the periodic backstop. Clamped through the shared monitor bounds so a
	 * misconfigured `askUser.timeoutMinutes` cannot park the goal past the
	 * monitor's own ceiling.
	 */
	#askUserWaitMs(): number | undefined {
		if (!this.#questionPending()) return undefined;
		const remainingMs = (this.#askUserDeadlineAtMs ?? 0) - Date.now();
		const waitMs = remainingMs > 0 ? remainingMs : this.#askUserIdleTimeoutMs();
		return resolveGoalMonitorContinuationDelayMs(waitMs / 1000);
	}

	#askUserIdleTimeoutMs(): number {
		const minutes = this.#ctx?.getAskUserSettings?.().timeoutMinutes;
		const resolved =
			typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
				? minutes
				: ASK_USER_DEFAULT_TIMEOUT_MINUTES;
		return resolved * 60_000;
	}

	/**
	 * Prefer the earliest authoritative request deadline. Legacy count-only
	 * emitters retain the settings-window heuristic; zero clears the deadline.
	 */
	#noteAskUserWait(activeCount: number, items?: readonly WakeSourceStateItem[]): void {
		if (activeCount <= 0) {
			this.#askUserDeadlineAtMs = undefined;
			this.#askUserWaitWakes = 0;
			return;
		}
		const deadlines = items?.flatMap((item) => (item.deadlineAtMs === undefined ? [] : [item.deadlineAtMs])) ?? [];
		if (deadlines.length > 0) {
			this.#askUserDeadlineAtMs = Math.min(...deadlines);
			return;
		}
		const previousCount = this.#channels.count(ASK_USER_WAKE_SOURCE);
		if (activeCount > previousCount || this.#askUserDeadlineAtMs === undefined) {
			this.#askUserDeadlineAtMs = Date.now() + this.#askUserIdleTimeoutMs();
		}
	}

	#clearWakeSources(): void {
		this.#channels.clear();
		this.#askUserDeadlineAtMs = undefined;
	}

	#setWakeSourceCount(source: string, activeCount: number, event?: WakeSourceStateEvent): void {
		const previousTotal = this.#activeWakeSourceCount();
		const previousDeadline = this.#askUserDeadlineAtMs;
		const wasSuppressed = this.#policySuppressesMonitor();
		if (source === ASK_USER_WAKE_SOURCE) this.#noteAskUserWait(activeCount, event?.items);
		this.#channels.report(source, activeCount, event);
		if (!this.#channels.awaitsReports()) this.#clearReportTimer();
		const nextTotal = this.#activeWakeSourceCount();
		const nowSuppressed = this.#policySuppressesMonitor();
		if (nowSuppressed) {
			this.#parkMonitorForPolicy();
		} else if (wasSuppressed || this.#suppressedMonitorWait) {
			this.#releasePolicyPark(nextTotal);
		}
		if (previousTotal > 0 && nextTotal === 0) {
			if (this.#scheduledContinuationKind === "monitor") this.#armDrainFire();
			else this.#resetCacheWarmIteration();
			this.#resetToollessContinuationStreak();
			this.#idleReplyStreak = 0;
			this.#quietWaitMs = undefined;
			this.#notifyWakeState();
			return;
		}
		// A channel nobody watches joined a grown wait: its silence says nothing, so the goal looks again on the short period.
		const joinedUnwatched =
			this.#quietWaitMs !== undefined &&
			!this.#questionPending() &&
			!this.#channels.allWatched() &&
			(this.#scheduledDelayMs ?? 0) > this.#wakeSourceWaitMs();
		if (this.#scheduledContinuationKind === "monitor" && !this.#suppressedMonitorWait) {
			if ((joinedUnwatched || previousDeadline !== this.#askUserDeadlineAtMs) && this.#goal !== null) {
				// Only the wait changes: a channel that is due to be told about keeps its time.
				this.#cancelWait();
				this.#schedule(this.#goal, "monitor", true);
			} else this.#waitTicker?.setChannelCounts(this.#wakeSourceSnapshot());
		}
		this.#watchChannels();
		this.#notifyWakeState();
	}

	#armDrainFire(): void {
		this.#suppressedMonitorWait = false;
		if (this.#directInputHolds.size > 0) {
			this.#heldTimer = {
				kind: "monitor",
				remainingMs: 1_000,
				heldAtMs: Date.now(),
				totalMs: 1_000,
				drainFire: true,
			};
			return;
		}
		this.#clearArmedTimers();
		this.#scheduledDueAtMs = undefined;
		this.#waitTicker?.stop();
		this.#armTimer("monitor", 1_000, 1_000, true);
	}

	#onlyAskUserIsLive(): boolean {
		const askUser = this.#channels.count(ASK_USER_WAKE_SOURCE);
		return askUser > 0 && askUser === this.#activeWakeSourceCount();
	}

	#activeWakeSourceCount(): number {
		return this.#channels.total();
	}

	#wakeSourceSnapshot() {
		return this.#channels.snapshot();
	}

	liveWakeSources(): string[] {
		return this.#channels.live();
	}

	#questionPending(): boolean {
		return this.#channels.count(ASK_USER_WAKE_SOURCE) > 0;
	}

	#policySuppressesMonitor(): boolean {
		return this.#goalWakeMode === "lanes" && this.#channels.children() > 0 && !this.#questionPending();
	}

	/**
	 * Parks a monitor wait this generation requested. Called from `#schedule`, including the
	 * `agent_end` scheduling request where `ctx.isIdle()` can still be false.
	 */
	#parkRequestedMonitor(): void {
		const kind = this.#scheduledContinuationKind;
		if (kind !== undefined && kind !== "monitor") return;
		const armed = this.#timer !== undefined || this.#deadlineTimer !== undefined || this.#heldTimer !== undefined;
		this.#clearArmedTimers();
		this.#heldTimer = undefined;
		this.#scheduledDueAtMs = undefined;
		this.#scheduledDelayMs = undefined;
		this.#scheduledAtMs = undefined;
		this.#scheduledCache = undefined;
		this.#scheduledCacheWarmIteration = undefined;
		this.#armedDrainFire = false;
		this.#waitTicker?.stop();
		this.#scheduledContinuationKind = "monitor";
		this.#suppressedMonitorWait = true;
		if (armed) {
			this.#publish(GOAL_CONTINUATION_TIMER_STATE_EVENT, {
				armed: false,
				kind: "monitor",
				reason: "goal-wake-lanes",
			});
		}
		this.#notifyWakeState();
	}

	/** A source snapshot may park an existing monitor wait, but never invent one during active execution. */
	#parkMonitorForPolicy(): void {
		if (this.#scheduledContinuationKind === "monitor") this.#parkRequestedMonitor();
	}

	#releasePolicyPark(nextTotal: number): void {
		if (!this.#suppressedMonitorWait) return;
		// Leave the logical monitor parked: the all-zero branch below arms the existing guarded 1s drain.
		if (nextTotal === 0) return;
		this.#suppressedMonitorWait = false;
		this.#scheduledContinuationKind = undefined;
		if (this.#goal?.status !== "active") {
			this.#cancelTimer();
			return;
		}
		this.#schedule(this.#goal, "monitor");
	}

	/**
	 * A parked monitor wait belongs to the idle state it was parked in; a turn that ends in
	 * provider failure, retry, deadline stop or pending input must not leave it behind.
	 */
	#cancelSuppressedMonitorWait(): void {
		if (this.#suppressedMonitorWait) this.#cancelTimer();
	}

	#notifyWakeState(): void {
		if (this.#onWakeState === undefined) return;
		try {
			this.#onWakeState(this.goalWakeState());
		} catch (error) {
			if (!isStaleExtensionContextError(error)) throw error;
		}
	}

	/** Only an answer of the provider, or a new goal or person's input, ends an outage or a limit wait (senpi#3264). */
	#restartProviderBackoff(): void {
		this.#providerRetryAttempts = 0;
		this.#limitWait = false;
		this.#limitWakes = 0;
		this.#limitParked = false;
	}

	#resetContinuationState(): void {
		this.#pendingSystemRecovery = undefined;
		this.#pendingProviderRecovery = undefined;
		this.#restartProviderBackoff();
		this.#consecutiveLengthRecoveries.clear();
		this.#recentNormalizedOutputHashes = [];
		this.#recentToolEffects = [];
		this.#lastTurnNewToolEffect = false;
		this.#recentToolCalls = [];
		this.#idleReplyStreak = 0;
		this.#askUserWaitWakes = 0;
		this.#awaitingMonitorWakeReply = false;
		this.#answeringWaitCheckMs = undefined;
		this.#quietWaitMs = undefined;
		this.#resetToollessContinuationStreak();
		this.#resetCacheWarmIteration();
	}

	#resetCacheWarmIteration(): void {
		this.#cacheWarmIteration = 0;
		this.#scheduledCacheWarmIteration = undefined;
	}

	#resetToollessContinuationStreak(): void {
		this.#toollessContinuationStreak = 0;
		this.#toollessStreakGoalId = null;
	}

	/**
	 * Runs the armed continuation now, through the same eligibility checks as its timer (the
	 * desktop's "Check now"). A held timer (the user is typing) stays held.
	 */
	async fireNow(): Promise<GoalContinuationFireNowResult> {
		if (this.#heldTimer !== undefined) return { fired: false, reason: "held" };
		const kind = this.scheduledContinuation();
		if (kind === undefined || this.#goal?.status !== "active") return { fired: false, reason: "not_armed" };
		if (kind === "monitor" && this.#goalWakeMode === "lanes" && this.#stopHeld()) {
			return { fired: false, reason: "not_armed" };
		}
		const parkedMonitor = kind === "monitor" && this.#suppressedMonitorWait;
		if (this.#timer === undefined && !parkedMonitor) return { fired: false, reason: "not_armed" };
		if (parkedMonitor && this.#directInputHolds.size > 0) return { fired: false, reason: "held" };
		await this.#continueIfEligible(kind, this.#armedDrainFire ? "drained" : "manual");
		return { fired: true, kind };
	}

	#publish(name: string, data: unknown): void {
		publishGoalContinuationEvent(this.#pi, name, data);
	}

	#clearArmedTimers(): void {
		this.#timerGeneration += 1;
		if (this.#timer !== undefined) clearTimeout(this.#timer);
		if (this.#deadlineTimer !== undefined) clearTimeout(this.#deadlineTimer);
		this.#timer = undefined;
		this.#deadlineTimer = undefined;
	}

	#cancelTimer(): void {
		this.#clearChannelTimer();
		this.#cancelWait();
	}

	#cancelWait(): void {
		const kind = this.#scheduledContinuationKind;
		this.#scheduledAtMs = undefined;
		this.#scheduledDueAtMs = undefined;
		this.#scheduledCache = undefined;
		this.#scheduledDelayMs = undefined;
		this.#scheduledCacheWarmIteration = undefined;
		this.#heldTimer = undefined;
		this.#suppressedMonitorWait = false;
		this.#clearArmedTimers();
		this.#scheduledContinuationKind = undefined;
		if (kind !== undefined) this.#publish(GOAL_CONTINUATION_TIMER_STATE_EVENT, { armed: false, kind });
		this.#waitTicker?.stop();
	}
}
