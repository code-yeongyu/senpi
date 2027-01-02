import type { Tool } from "@earendil-works/pi-ai";
import type { CompactionResult } from "../../../compaction/index.ts";
import { beginDeliveryOperation } from "../../../delivery-timing.ts";
import { isWarmSummaryAnchorValid } from "../../../compaction/warm-anchor.ts";
import { formatCompactionFailure } from "../../../compaction-failure-text.ts";
import { AccountUsageLimitError } from "../../../retry-fallback/usage-limit.ts";
import type { SessionEntry } from "../../../session-manager.ts";
import { SessionDisposedError } from "../../../session-read-errors.ts";
import type {
	AgentEndEvent,
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
	SessionBeforeCompactEvent,
	SessionCompactEvent,
} from "../../types.ts";
import {
	IDLE_CACHE_STATE_EVENT,
	IDLE_COMPACTION_MIN_TOKENS,
	IDLE_PRECOMPACT_EVENT,
	type IdleCacheState,
	type IdlePrecompactRequest,
	usesIdleCacheWarming,
} from "../cache-keepalive/policy.ts";
import * as checkpointState from "./checkpoint-state.ts";
import * as breaker from "./circuit-breaker.ts";
import { registerContextReductionLifecycle } from "./context-reduction-lifecycle.ts";
import {
	createDegradationMonitorState,
	handleMessageEnd,
	handleTurnEnd,
	RECOVERY_INSTRUCTIONS,
	resetOnSessionCompact,
} from "./degradation-monitor.ts";
import {
	classifyRequiredCompactionFallbackFailure,
	createRequiredCompactionFallback,
	type DeterministicFallbackDiagnostic,
	formatRequiredCompactionFallbackNotice,
	formatRequiredCompactionFallbackRejection,
	type RequiredCompactionFallbackFailure,
	stripTurnRetrySuppressionPrefix,
	UnsafeRetainedSuffixError,
} from "./deterministic-fallback.ts";
import * as idle from "./idle.ts";
import * as idleRetry from "./idle-retry.ts";
import {
	ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE,
	collectCompactBoundaryEntries,
	createCompactionLanePolicy,
	SDK_NATIVE_LANE_REJECTION_REASON,
} from "./lane-policy.ts";
import { type CompactionLogger, createCompactionLogger } from "./log.ts";
import { handleCompactionModelSelect } from "./model-selection.ts";
import {
	type OpenAiRemoteCompactionDependencies,
	rewriteOpenAiPayloadWithRemoteCompaction,
	runOpenAiRemoteCompaction,
	SENPI_COMPACTION_EVENT,
} from "./openai-remote.ts";
import {
	createOpenAiRemoteCompactionHeaders,
	isOpenAiRemoteCompactionModel,
	openAiRemoteCompactionOrigin,
} from "./openai-remote-model.ts";
import { resolveCompactionGeometry, resolveIdleWarmAction, shouldDeferGraceBand } from "./orchestration.ts";
import * as cap from "./per-turn-cap.ts";
import * as policy from "./policy.ts";
import {
	compactionRecoveryStateKey,
	isAutomaticCompactionBlocked,
	REJECTED_RECOVERY_ENTRY,
	usesCursorHistoryAdmission,
	wouldCompactionOverflow,
} from "./rejected-recovery.ts";
import * as restoration from "./restoration-tracker.ts";
import {
	applyGeneratedCompaction,
	createEmergencyPruneLatch,
	createSpeculativeCompactionSnapshot,
	getPromptVariant,
	isRetryableSummaryAttempt,
	runExtensionCompaction,
	type SpeculativeCompactionResult,
	type SpeculativeCompactionSnapshot,
	SummaryGenerationError,
} from "./speculative.ts";
import { type SpeculativeJob, trackSpeculativeJob } from "./speculative-job.ts";
import { assessWarmCandidateFit, readWarmCandidateBranch, type WarmCandidateFit } from "./warm-candidate.ts";
import { type CompactionExtensionState, createInitialState, resetTurnCounter } from "./state.ts";
import { resolveInheritedTaskIntent } from "./task-intent.ts";
import * as todoBridge from "./todo-bridge.ts";
import { isTransientSummarizationFailure } from "./transient-failure.ts";

export { getPromptContextWindow } from "./extension-wiring.ts";

import {
	createBlockingRemoteCompactionEvent,
	endCompactionFeedback,
	estimatePendingPromptTokens,
	isAbortedAssistantMessage,
	isMonitorableMessageEvent,
	linkAbortSignal,
	recentCheckpoint,
	reportRemoteCompactionTimeout,
	requiresDeterministicCompactionFallback,
	withAdditionalTokens,
} from "./extension-wiring.ts";
import { computeStructuralYield, isIneffectiveCompaction, withTokensBefore } from "./yield.ts";

const DEFAULT_CONTEXT_WINDOW = 200_000;
const EMERGENCY_COMPACTION_INSTRUCTIONS =
	"EMERGENCY: hard context limit reached. Produce an aggressive recovery summary that preserves current goal, constraints, files touched, tool outcomes, and exact next steps. Prefer concise factual state over transcript detail.";
const PROACTIVE_COMPACTION_INSTRUCTIONS = "Proactively compact before the next agent turn.";
const MAX_PENDING_METADATA = 8;
const MAX_WARM_REGENERATIONS = 1;
/** One lead can go by in a single step with several large tool results. */
const RUN_START_LEADS = 2;

interface PendingCompactionMetadata {
	checkpoint: checkpointState.AgentCheckpoint;
	todoSnapshot: todoBridge.TodoSnapshotPayload;
}

export default function compactionExtension(
	pi: ExtensionAPI,
	remoteCompactionDependencies: OpenAiRemoteCompactionDependencies = {},
): void {
	let state: CompactionExtensionState = createInitialState();
	const lanePolicy = createCompactionLanePolicy();
	const restorationDirectiveState = checkpointState.createRestorationDirectiveState();
	const emergencyPruneLatch = createEmergencyPruneLatch();
	const degradationState = createDegradationMonitorState();
	const restorationState = state.restoration ?? restoration.createRestorationTrackerState();
	state = { ...state, restoration: restorationState };
	let speculativeGeneration = 0;
	let speculativeJob: SpeculativeJob | undefined;
	let reusedLoggedGeneration: number | undefined;
	let warmRegenerations = 0;
	const wastedConversationSummaries = new Map<string, number>();
	const pendingMetadata = new Map<string, PendingCompactionMetadata>();
	let logger: CompactionLogger | undefined;
	const getLogger = (ctx: ExtensionContext): CompactionLogger =>
		(logger ??= createCompactionLogger(ctx.agentDir, { getSessionId: () => ctx.sessionManager.getSessionId() }));

	function getSummarizationTools(): Tool[] {
		if (typeof pi.getAllTools !== "function" || typeof pi.getActiveTools !== "function") return [];
		try {
			const definitionsByName = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
			return pi.getActiveTools().flatMap((name) => {
				const tool = definitionsByName.get(name);
				return tool ? [{ name: tool.name, description: tool.description, parameters: tool.parameters }] : [];
			});
		} catch {
			return [];
		}
	}

	let idleWarmupTimer: ReturnType<typeof setTimeout> | undefined;
	let idleWarmupAttempt = 0;
	// True from the `agent_end` idle trigger until the next turn starts (or the
	// session shuts down). The idle-apply watcher below is fenced on it so a
	// summary that lands after the user has already prompted is never applied
	// out from under the turn that is starting; the warm-consume path in
	// `before_agent_start` owns the job from that point on.
	let sessionIdleSinceAgentEnd = false;

	function cancelIdleWarmupRetry(): void {
		if (idleWarmupTimer === undefined) return;
		clearTimeout(idleWarmupTimer);
		idleWarmupTimer = undefined;
	}

	// A session reload retires this extension generation while the warm-up
	// watcher below is still armed: `AgentSession.reload()` invalidates the old
	// runner, after which every `ExtensionContext` getter throws
	// "stale extension generation after reload". The watcher outlives that
	// invalidation in two places — the `job.failure` continuation and the armed
	// retry timer — and neither had a caller left to receive the throw: the
	// continuation is spawned with `void` (unhandled rejection) and the timer
	// callback throws straight into the timer queue, which terminates the
	// process. The context carries no liveness flag, so a retired generation is
	// only observable by reading a getter and catching the assertion.
	function isContextRetired(ctx: ExtensionContext): boolean {
		try {
			ctx.isIdle();
			return false;
		} catch {
			return true;
		}
	}

	// Fenced on the observed job: a prompt, invalidation, a reload, or a newer
	// warm-up stands this watcher down before it can start a duplicate
	// summarization.
	function armIdleWarmupRetry(ctx: ExtensionContext): void {
		const job = speculativeJob;
		if (!job) return;
		void job.failure.then((failure) => {
			if (failure === undefined) {
				idleWarmupAttempt = 0;
				return;
			}
			if (speculativeJob !== job) return;
			// A reload between arming and this continuation retires the context.
			if (isContextRetired(ctx)) {
				cancelIdleWarmupRetry();
				return;
			}
			const usage = ctx.getContextUsage();
			const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
			const settings = ctx.getCompactionSettings();
			const breakerTripped = breaker.isTripped(state, Date.now());
			const retryDecision: idleRetry.IdleWarmupRetryDecision = {
				attempt: idleWarmupAttempt,
				transient: isTransientSummarizationFailure(failure, failure.message),
				isIdle: ctx.isIdle(),
				breakerTripped,
				stillWarmEligible: idle.shouldWarmAtIdle({
					willRetry: false,
					aborted: false,
					settings,
					usage,
					contextWindow,
					breakerTripped,
					lastYield: state.lastYield ?? undefined,
					mode: ctx.mode,
				}),
			};
			if (!idleRetry.shouldRetryIdleWarmup(retryDecision)) return;
			cancelIdleWarmupRetry();
			idleWarmupTimer = setTimeout(() => {
				idleWarmupTimer = undefined;
				if (speculativeJob !== job) return;
				// The reload may land after the timer was armed; a throw here would
				// escape into the timer queue as an uncaughtException.
				if (isContextRetired(ctx)) return;
				if (!ctx.isIdle()) return;
				idleWarmupAttempt += 1;
				getLogger(ctx).debug("idle_trigger", {
					contextWindow,
					tokens: usage?.tokens ?? 0,
					count: idleWarmupAttempt,
				});
				invalidateSpeculativeCompaction(ctx);
				void startSpeculativeCompaction(ctx, idle.IDLE_COMPACTION_INSTRUCTIONS)
					.then(() => {
						armIdleWarmupRetry(ctx);
						armIdleApply(ctx);
					})
					.catch((error: unknown) => {
						// The session may close or reload while the warm-up reads its branch.
						if (error instanceof SessionDisposedError || isContextRetired(ctx)) return;
						getLogger(ctx).debug("summary_failed", {
							route: "idle-retry",
							reason: error instanceof Error ? error.message : String(error),
						});
					});
			}, idleRetry.IDLE_WARMUP_RETRY_DELAY_MS);
		});
	}

	/**
	 * Apply the idle warm summary as soon as it finishes generating, while the
	 * session is still idle. Holding it warm until the next `before_agent_start`
	 * makes the user watch their own prompt wait behind a compaction they could
	 * not see coming; applying during the idle gap renders the [compaction] block
	 * first and lets the next message stack below it.
	 *
	 * Every guard is re-read at continuation time, because generation takes long
	 * enough for all of them to change: the session may no longer be idle, the
	 * job may have been invalidated or claimed, the context may have dropped
	 * below the threshold, the lane may have been handed to the SDK, or the
	 * breaker may have tripped. A refused apply (stale anchor/revision) silently
	 * keeps the warm hold, so the next prompt consumes it exactly as before.
	 */
	function armIdleApply(ctx: ExtensionContext): void {
		const job = speculativeJob;
		if (!job) return;
		// Never throws out of the continuation: a retired context, a refused apply,
		// or a provider failure all resolve into a silent stand-down.
		void job.promise.then((compaction) => tryIdleApply(ctx, job, compaction)).catch(() => {});
	}

	async function tryIdleApply(
		ctx: ExtensionContext,
		job: SpeculativeJob,
		compaction: CompactionResult | undefined,
	): Promise<void> {
		const skip = (reason: string) =>
			getLogger(ctx).debug("idle_apply_skipped", { generation: job.generation, reason });
		if (!compaction) return skip("no-summary");
		if (speculativeJob !== job) return skip("superseded");
		if (!sessionIdleSinceAgentEnd) return skip("turn-started");
		if (isContextRetired(ctx)) return;
		if (!ctx.isIdle()) return skip("not-idle");
		if (lanePolicy.disablesSenpiCompaction(ctx)) return skip("lane");
		if (breaker.isTripped(state, Date.now())) return skip("breaker");
		if (cap.shouldRejectByCap(state).cancel) return skip("cap");
		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
		if (
			!usage ||
			!policy.shouldTriggerCompaction(
				usage,
				contextWindow,
				ctx.getCompactionSettings(),
				state.lastYield ?? undefined,
			)
		) {
			return skip("below-threshold");
		}
		// Generation and agent_settled can both offer this job before the first apply returns.
		if (job.idleApplyInFlight) return skip("in-flight");
		job.idleApplyInFlight = true;
		try {
			const result = await applyGeneratedCompaction(ctx, job.snapshot, () => speculativeGeneration, compaction);
			if (!result.applied) return skip(`refused-${result.reason}`);
		} finally {
			job.idleApplyInFlight = false;
		}
		// The job is consumed: clearing it here is also what stands the idle
		// retry watcher down for this generation.
		if (speculativeJob === job) speculativeJob = undefined;
		cancelIdleWarmupRetry();
		getLogger(ctx).debug("idle_applied", { generation: job.generation, origin: "speculative" });
	}

	function isSameModelIdentity(
		left: SpeculativeCompactionSnapshot["model"],
		right: ExtensionContext["model"],
	): boolean {
		return (
			right !== undefined &&
			left.api === right.api &&
			left.provider === right.provider &&
			left.id === right.id &&
			left.baseUrl === right.baseUrl &&
			left.contextWindow === right.contextWindow
		);
	}

	/**
	 * Detach the warm job for the core route with no `await` between the checks and
	 * the claim, so exactly one claimant can own it: the branch is read first. The
	 * controller is deliberately NOT aborted: the whole point is to keep the
	 * already-paid summarization alive and hand its result to core, and clearing the
	 * reference is what stands the idle-retry watcher down.
	 */
	async function claimWarmSummaryForCoreRoute(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
	): Promise<typeof speculativeJob> {
		if (!speculativeJob) return undefined;
		const branchEntries = event.branchEntries ?? (await ctx.sessionManager.getBranch());
		const job = speculativeJob;
		if (!job) return undefined;
		if (event.customInstructions !== undefined) return undefined;
		if (job.snapshot.origin !== "speculative") return undefined;
		if (!isSameModelIdentity(job.snapshot.model, ctx.model)) return undefined;
		if (!job.anchor || !isWarmSummaryAnchorValid(job.anchor, branchEntries)) {
			return undefined;
		}
		if (!isWarmCutUsable(event, ctx, job, branchEntries, job.result)) return undefined;
		speculativeJob = undefined;
		return job;
	}

	/**
	 * A run moves core's cut on while its summary is made. At core's own limit the earlier cut stays usable: it only
	 * keeps more entries verbatim, as long as they fit. A cut before the summary's own would drop entries core wants to
	 * keep. A person who asks for a compaction gets the deepest cut, and so does a provider overflow, which has just
	 * proved the size estimate behind the fit wrong. A summary still being made counts as empty here, so its cut is
	 * checked again with the finished text.
	 */
	function isWarmCutUsable(
		event: SessionBeforeCompactEvent,
		ctx: ExtensionContext,
		job: SpeculativeJob,
		branchEntries: SessionEntry[],
		result: CompactionResult | undefined,
	): boolean {
		const { anchor } = job;
		if (!anchor) return false;
		const coreFirstKeptEntryId = event.preparation.firstKeptEntryId;
		if (anchor.firstKeptEntryId === coreFirstKeptEntryId) return true;
		if (event.reason !== "threshold" && event.reason !== "pre_prompt") return false;
		const coreCutIndex = branchEntries.findIndex((entry) => entry.id === coreFirstKeptEntryId);
		if (coreCutIndex < anchor.prefixEntryIds.length) return false;
		const { model, contextWindow, preparation } = job.snapshot;
		const settings = ctx.getCompactionSettings();
		const compaction = result ?? {
			summary: "",
			firstKeptEntryId: anchor.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
		};
		const lastYield = state.lastYield ?? undefined;
		return (
			assessWarmCandidateFit({ branchEntries, compaction, model, contextWindow, settings, lastYield }).fits &&
			!wouldCompactionOverflow(branchEntries, compaction, true, model, settings)
		);
	}

	function invalidateSpeculativeCompaction(ctx: ExtensionContext): void {
		const previousGeneration = speculativeGeneration;
		speculativeGeneration++;
		getLogger(ctx).debug("speculative_invalidated", { generation: previousGeneration });
		speculativeJob?.controller.abort();
		speculativeJob = undefined;
	}

	async function startSpeculativeCompaction(
		ctx: ExtensionContext,
		customInstructions: string,
		canContinue?: () => boolean,
	): Promise<void> {
		if (speculativeJob || (canContinue && !canContinue())) return;
		const generation = ++speculativeGeneration;
		if (isAutomaticCompactionBlocked(await ctx.sessionManager.getBranch(), ctx.model, ctx.getCompactionSettings())) {
			return;
		}
		if (speculativeJob || generation !== speculativeGeneration || (canContinue && !canContinue())) return;
		const snapshot = await createSpeculativeCompactionSnapshot(ctx, {
			generation,
			customInstructions,
			origin: "speculative",
			tools: getSummarizationTools(),
		});
		// Another start or an invalidation may have landed while the branch was read.
		if (!snapshot || speculativeJob || generation !== speculativeGeneration || (canContinue && !canContinue()))
			return;
		getLogger(ctx).debug("speculative_started", { generation, origin: "speculative" });
		launchSpeculativeJob(ctx, snapshot);
	}

	/**
	 * The later requests of a run pass no `before_agent_start`, and core compacts a run only at the hard limit. The
	 * lead therefore counts back from that limit here, so core finds the summary there instead of making the run wait,
	 * and the entries kept after it stay few.
	 */
	async function startSpeculativeCompactionDuringRun(ctx: ExtensionContext): Promise<void> {
		const model = ctx.model;
		const usage = ctx.getContextUsage();
		const settings = ctx.getCompactionSettings();
		if (!model || !usage || !settings.enabled || ctx.signal?.aborted) return;
		// Nothing would use it at the limit: the remote route makes its own, and core never compacts a Cursor run there.
		if (isOpenAiRemoteCompactionModel(model) || usesCursorHistoryAdmission(model)) return;
		if (breaker.isTripped(state, Date.now())) return;
		const lastYield = state.lastYield ?? undefined;
		const { contextWindow } = usage;
		const { reserveTokens, thresholdTokens, leadTokens } = resolveCompactionGeometry({
			contextWindow,
			settings,
			lastYield,
		});
		const growthTokens = RUN_START_LEADS * leadTokens;
		// Core compacts before the next request: its own summary shows progress and retries, a background one does not.
		if (policy.isAtHardLimit(usage, contextWindow, reserveTokens)) return;
		if (!policy.isAtHardLimit(usage, contextWindow, reserveTokens, growthTokens)) return;
		// On a small window what stays after the compaction would not fit, so core would ask for a new summary anyway.
		const keepRecentTokens = policy.computeEffectiveKeepRecentTokens(
			settings.keepRecentTokens,
			contextWindow,
			policy.computeEffectiveThreshold(contextWindow),
		);
		if (keepRecentTokens + growthTokens > thresholdTokens - leadTokens) return;
		if (!policy.shouldStartSpeculativeCompaction(usage, contextWindow, settings, lastYield, leadTokens)) return;
		await startSpeculativeCompaction(ctx, PROACTIVE_COMPACTION_INSTRUCTIONS);
	}

	/** Decide anchor validity and fit from a single branch read. */
	async function assessWarmJob(
		ctx: ExtensionContext,
		job: SpeculativeJob,
	): Promise<{ anchorValid: boolean; fit?: WarmCandidateFit }> {
		const { anchor, result } = job;
		const model = ctx.model;
		if (!anchor || !result || !model || !isSameModelIdentity(job.snapshot.model, model)) {
			return { anchorValid: await hasValidWarmAnchor(ctx, job) };
		}
		const branchEntries = await readWarmCandidateBranch(ctx.sessionManager, anchor, model);
		if (!branchEntries || speculativeJob !== job) return { anchorValid: false };
		return {
			anchorValid: true,
			fit: assessWarmCandidateFit({
				branchEntries,
				compaction: result,
				model,
				contextWindow: ctx.getContextUsage()?.contextWindow ?? model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
				settings: ctx.getCompactionSettings(),
				lastYield: state.lastYield ?? undefined,
			}),
		};
	}

	/** False only when the summarized prefix of the job's snapshot was rewritten on the current branch. */
	async function hasValidWarmAnchor(ctx: ExtensionContext, job: SpeculativeJob): Promise<boolean> {
		return !job.anchor || isWarmSummaryAnchorValid(job.anchor, await ctx.sessionManager.getBranch());
	}

	/** A job whose summarized prefix was rewritten can only come back stale: abort it and start over. */
	async function replaceRewrittenWarmJob(ctx: ExtensionContext): Promise<boolean> {
		const job = speculativeJob;
		// A job replaced while its anchor was read is no longer this check's to abort.
		if (!job || (await hasValidWarmAnchor(ctx, job)) || speculativeJob !== job) return false;
		getLogger(ctx).debug("speculative_regenerated", { generation: job.generation, reason: "anchor-invalid" });
		invalidateSpeculativeCompaction(ctx);
		warmRegenerations = 0;
		return true;
	}

	/**
	 * Regenerate a finished warm summary that no longer fits (senpi#5481): at most once per
	 * lineage, and only when the fresh cut point moved past the summary's own anchor, so a
	 * session that keeps outgrowing the budget pays for one more summary, not one per turn.
	 */
	async function regenerateWarmCandidate(
		ctx: ExtensionContext,
		base: SpeculativeJob,
		customInstructions: string,
	): Promise<void> {
		if (warmRegenerations >= MAX_WARM_REGENERATIONS) {
			getLogger(ctx).debug("speculative_reused", { generation: base.generation, reason: "regeneration-cap" });
			return;
		}
		const fresh = await createSpeculativeCompactionSnapshot(ctx, { generation: speculativeGeneration + 1 });
		if (!fresh || fresh.preparation.firstKeptEntryId === base.result?.firstKeptEntryId) {
			getLogger(ctx).debug("speculative_reused", { generation: base.generation, reason: "cut-unchanged" });
			return;
		}
		warmRegenerations++;
		getLogger(ctx).debug("speculative_regenerated", { generation: base.generation, reason: "tail-over-budget" });
		invalidateSpeculativeCompaction(ctx);
		await startSpeculativeCompaction(ctx, customInstructions);
	}

	function launchSpeculativeJob(
		ctx: ExtensionContext,
		snapshot: SpeculativeCompactionSnapshot,
		controller = new AbortController(),
	): SpeculativeJob {
		const generation = snapshot.generation;
		const settled = generateCompaction(ctx, snapshot, controller.signal).then(
			(result) => ({ result, error: undefined }),
			(error: unknown) => ({ result: undefined, error: error instanceof Error ? error : new Error(String(error)) }),
		);
		speculativeJob = trackSpeculativeJob({
			generation,
			snapshot,
			controller,
			settled,
			armedAtTokens: ctx.getContextUsage()?.tokens ?? 0,
		});
		void settled.then(() => remoteCompactionDependencies.onSpeculativeJobSettled?.());
		return speculativeJob;
	}

	async function capturePendingMetadata(requestId: string, ctx: ExtensionContext): Promise<void> {
		const [checkpoint, todoSnapshot] = await Promise.all([
			checkpointState.captureAgentCheckpoint(pi, ctx),
			todoBridge.createTodoSnapshot(ctx),
		]);
		pendingMetadata.set(requestId, { checkpoint, todoSnapshot });
		while (pendingMetadata.size > MAX_PENDING_METADATA) {
			const oldestRequestId = pendingMetadata.keys().next().value;
			if (oldestRequestId === undefined) break;
			pendingMetadata.delete(oldestRequestId);
		}
	}

	function persistAcceptedMetadata(requestId: string): void {
		const metadata = pendingMetadata.get(requestId);
		if (!metadata) return;
		pendingMetadata.delete(requestId);
		checkpointState.persistCheckpoint(pi, metadata.checkpoint);
		todoBridge.persistTodoSnapshot(pi, metadata.todoSnapshot);
	}

	async function generateCompaction(
		ctx: ExtensionContext,
		snapshot: SpeculativeCompactionSnapshot,
		signal?: AbortSignal,
		onProgress?: (progress: { delta: string } | { text: string }) => void,
	): Promise<CompactionResult | undefined> {
		const compaction = await runExtensionCompaction(ctx, snapshot, signal, (delta) => onProgress?.({ delta }), {
			wastedAttempts: wastedConversationSummaries,
			onUnused: (reason) => {
				getLogger(ctx).debug("fork_summary_unused", { reason, origin: snapshot.origin });
				onProgress?.({ text: "" });
			},
		});
		if (!compaction || signal?.aborted) return compaction;
		if (
			!wouldCompactionOverflow(
				snapshot.branchEntries ?? [],
				compaction,
				true,
				snapshot.model,
				snapshot.preparation.settings,
			)
		)
			return compaction;
		if (
			!wouldCompactionOverflow(
				snapshot.branchEntries ?? [],
				{ ...compaction, summary: "" },
				true,
				snapshot.model,
				snapshot.preparation.settings,
			)
		)
			return compaction;

		// #3061: only a SUCCESSFUL summary can establish a terminal context fault.
		// A failed summary plus a rejected emergency checkpoint says nothing about
		// whether a recovered provider could produce a smaller, usable summary.
		// Probe with zero summary text so marker/previous-summary overhead alone
		// cannot turn a provider failure or an oversized summary into a durable latch.
		const diagnostics: DeterministicFallbackDiagnostic = {};
		const viable = createRequiredCompactionFallback(
			snapshot.preparation,
			snapshot.contextWindow,
			"unsafe-retained-content",
			{ summary: "" },
			snapshot.branchEntries,
			diagnostics,
		);
		if (
			!viable &&
			(diagnostics.rejectionReason === "unsafe-retained-content" ||
				diagnostics.rejectionReason === "atomic-tool-chain-cut" ||
				diagnostics.rejectionReason === "retained-token-budget-exceeded")
		) {
			throw new UnsafeRetainedSuffixError(diagnostics);
		}
		return compaction;
	}

	function recoverRequiredCompaction(
		ctx: ExtensionContext,
		snapshot: SpeculativeCompactionSnapshot,
		failureKind: RequiredCompactionFallbackFailure,
		cause: unknown,
	): { compaction?: CompactionResult; rejectionReason?: string } {
		const terminal = cause instanceof UnsafeRetainedSuffixError;
		const diagnostics: DeterministicFallbackDiagnostic = terminal ? cause.diagnostics : {};
		const compaction = terminal
			? undefined
			: createRequiredCompactionFallback(
					snapshot.preparation,
					snapshot.contextWindow,
					failureKind,
					{ taskIntent: resolveInheritedTaskIntent(snapshot.branchEntries ?? []) },
					snapshot.branchEntries,
					diagnostics,
				);
		if (!compaction) {
			const branch = snapshot.branchEntries ?? [];
			// Provider/timeout/abort/empty-summary failures never create or replace
			// this record, even when their opportunistic deterministic fallback fails.
			if (terminal && !isAutomaticCompactionBlocked(branch, snapshot.model, ctx.getCompactionSettings())) {
				pi.appendEntry(REJECTED_RECOVERY_ENTRY, {
					failureKind: "unsafe-retained-content",
					stateKey: compactionRecoveryStateKey(branch, snapshot.model, ctx.getCompactionSettings()),
					reason: diagnostics.rejectionReason,
					entryId:
						diagnostics.candidateRejections?.at(-1)?.unsafeEntryId ??
						diagnostics.candidateRejections?.at(-1)?.firstKeptEntryId,
				});
			}
			return { rejectionReason: formatRequiredCompactionFallbackRejection(diagnostics, terminal) };
		}
		// The compaction itself succeeds, so nothing else tells the user their
		// transcript was reduced without a provider summary. Say it plainly here,
		// and never with the internal retry-suppression marker (#1741).
		ctx.ui.notify(formatRequiredCompactionFallbackNotice(failureKind, cause), "warning");
		return { compaction };
	}

	/** `branch`, when the caller already read it, lets admission and feedback begin before this call first yields. */
	async function applyBlockingCompaction(
		ctx: ExtensionContext,
		customInstructions: string,
		branch?: readonly SessionEntry[],
	): Promise<SpeculativeCompactionResult> {
		const branchEntries = branch ?? (await ctx.sessionManager.getBranch());
		if (isAutomaticCompactionBlocked(branchEntries, ctx.model, ctx.getCompactionSettings())) {
			return { applied: false, reason: "rejected" };
		}
		const provider = ctx.model?.provider;
		if ((provider === "cursor" || provider === "cursor-cli-oauth") && !ctx.isIdle()) {
			getLogger(ctx).debug("skip_cursor_mid_turn", { route: "blocking" });
			return { applied: false, reason: "rejected" };
		}
		if (breaker.isTripped(state, Date.now())) {
			getLogger(ctx).debug("skip_breaker", { route: "blocking" });
			return { applied: false, reason: "rejected" };
		}
		if (cap.shouldRejectByCap(state).cancel) {
			getLogger(ctx).debug("skip_cap", { route: "blocking" });
			return { applied: false, reason: "rejected" };
		}
		let feedbackSignal = ctx.beginCompaction?.({ reason: "extension" });
		try {
			let remoteFallbackReason: string | undefined;
			let remoteRequestTooLarge = false;
			if (isOpenAiRemoteCompactionModel(ctx.model) && (ctx.getCompactionModel?.() ?? ctx.model) === ctx.model) {
				const remoteGeneration = speculativeGeneration + 1;
				const remoteSnapshot = await createSpeculativeCompactionSnapshot(ctx, {
					generation: remoteGeneration,
					customInstructions,
					origin: "blocking",
				});
				getLogger(ctx).debug("blocking_started", { generation: remoteGeneration, origin: "blocking" });
				if (remoteSnapshot) {
					const remoteSignal = feedbackSignal ?? new AbortController().signal;
					const remoteCompaction = await runOpenAiRemoteCompaction(
						ctx,
						await createBlockingRemoteCompactionEvent(ctx, remoteSnapshot, customInstructions, remoteSignal),
						(data) => {
							if (data?.action === "remote_fallback" && typeof data.reason === "string") {
								remoteFallbackReason = data.reason;
								if (data.requestTooLarge) remoteRequestTooLarge = true;
							}
							reportRemoteCompactionTimeout(ctx, "extension", feedbackSignal, data);
							pi.events.emit(SENPI_COMPACTION_EVENT, data);
						},
						remoteCompactionDependencies,
					);
					if (remoteCompaction) {
						if (speculativeGeneration !== remoteGeneration - 1) {
							const result = { applied: false, reason: "stale" } as const;
							getLogger(ctx).debug("speculative_stale", { generation: remoteGeneration });
							endCompactionFeedback(ctx, feedbackSignal, result);
							return result;
						}
						speculativeGeneration = remoteGeneration;
						speculativeJob?.controller.abort();
						speculativeJob = undefined;
						const result = await applyGeneratedCompaction(
							ctx,
							remoteSnapshot,
							() => speculativeGeneration,
							remoteCompaction,
							feedbackSignal,
						);
						getLogger(ctx).debug("speculative_applied", { generation: remoteGeneration, origin: "blocking" });
						endCompactionFeedback(ctx, feedbackSignal, result);
						return result;
					}
				}
			}

			await replaceRewrittenWarmJob(ctx);
			const pendingJob = speculativeJob;
			if (pendingJob) {
				const unlinkAbort = linkAbortSignal(feedbackSignal, pendingJob.controller);
				let compaction: CompactionResult | undefined;
				let inheritedFailure: Error | undefined;
				try {
					compaction = await pendingJob.promise;
					inheritedFailure = await pendingJob.failure;
					if (compaction)
						getLogger(ctx).debug("warm_consumed", { generation: pendingJob.generation, route: "speculative" });
				} finally {
					unlinkAbort();
				}
				if (inheritedFailure !== undefined) {
					speculativeJob = undefined;
					const failureKind = classifyRequiredCompactionFallbackFailure(inheritedFailure);
					if (
						failureKind !== undefined &&
						!feedbackSignal?.aborted &&
						pendingJob.snapshot.generation === speculativeGeneration &&
						pendingJob.snapshot.expectedRevision === ctx.getMessageRevision()
					) {
						const recovery = recoverRequiredCompaction(ctx, pendingJob.snapshot, failureKind, inheritedFailure);
						compaction = recovery.compaction;
						if (!compaction) {
							const result = { applied: false, reason: "failed" } as const;
							endCompactionFeedback(ctx, feedbackSignal, result, recovery.rejectionReason);
							return result;
						}
					} else if (
						failureKind === undefined &&
						isTransientSummarizationFailure(inheritedFailure, inheritedFailure.message)
					) {
						ctx.endCompaction?.({
							reason: "extension",
							signal: feedbackSignal,
							aborted: feedbackSignal?.aborted,
							errorMessage: formatCompactionFailure("compaction", inheritedFailure.message, {
								model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
							}),
						});
						state = breaker.recordFailure(state, Date.now(), { route: "extension" });
						return { applied: false, reason: "failed" };
					}
				}
				const result = await applyGeneratedCompaction(
					ctx,
					pendingJob.snapshot,
					() => speculativeGeneration,
					compaction,
					feedbackSignal,
				);
				if (result.applied) {
					speculativeJob = undefined;
					getLogger(ctx).debug("speculative_applied", {
						generation: pendingJob.generation,
						origin: "speculative",
					});
					endCompactionFeedback(ctx, feedbackSignal, result);
					return result;
				}
				if (result.reason === "stale") {
					getLogger(ctx).debug("speculative_stale", { generation: pendingJob.generation });
				} else if (result.reason === "rejected") {
					feedbackSignal = ctx.beginCompaction?.({ reason: "extension" });
				}
				speculativeJob = undefined;
			}

			const generation = ++speculativeGeneration;
			const snapshot = await createSpeculativeCompactionSnapshot(ctx, {
				generation,
				customInstructions,
				origin: "core-route",
				tools: getSummarizationTools(),
				withoutImages: remoteRequestTooLarge,
			});
			if (!snapshot) {
				const result = { applied: false, reason: "unavailable" } as const;
				getLogger(ctx).debug("summary_failed", { reason: "unavailable" });
				endCompactionFeedback(ctx, feedbackSignal, result, remoteFallbackReason);
				return result;
			}
			let compaction: CompactionResult | undefined;
			try {
				compaction = await generateCompaction(ctx, snapshot, feedbackSignal, (progress) =>
					ctx.updateCompaction?.({
						reason: "extension",
						signal: feedbackSignal,
						...progress,
					}),
				);
			} catch (error) {
				const failureKind = classifyRequiredCompactionFallbackFailure(error);
				if (failureKind !== undefined && !feedbackSignal?.aborted) {
					const recovery = recoverRequiredCompaction(ctx, snapshot, failureKind, error);
					compaction = recovery.compaction;
					if (!compaction) {
						const result = { applied: false, reason: "failed" } as const;
						endCompactionFeedback(ctx, feedbackSignal, result, recovery.rejectionReason);
						return result;
					}
				} else {
					if (!(error instanceof SummaryGenerationError)) throw error;
					getLogger(ctx).debug("summary_failed", { reason: error.kind });
				}
			}
			const result = await applyGeneratedCompaction(
				ctx,
				snapshot,
				() => speculativeGeneration,
				compaction,
				feedbackSignal,
			);
			endCompactionFeedback(ctx, feedbackSignal, result, remoteFallbackReason);
			return result;
		} catch (error) {
			if (feedbackSignal?.aborted) {
				// An aborted blocking compaction is a cancellation, not a failure: no
				// red "Compaction failed" line, no breaker debit, no rethrow through
				// the before_agent_start handler (issue #886). The faux-route flavor
				// of this contract is pinned by blocking-compaction-review-hardening.
				getLogger(ctx).debug("blocking_aborted", { route: "blocking" });
				ctx.endCompaction?.({ reason: "extension", signal: feedbackSignal, aborted: true });
				return { applied: false, reason: "rejected" };
			}
			const message = error instanceof Error ? error.message : String(error);
			ctx.endCompaction?.({
				reason: "extension",
				signal: feedbackSignal,
				aborted: feedbackSignal?.aborted,
				errorMessage: formatCompactionFailure("compaction", message, {
					model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
				}),
			});
			const transient = isTransientSummarizationFailure(error, message);
			if (transient) {
				state = breaker.recordFailure(state, Date.now(), { route: "extension" });
				return { applied: false, reason: "failed" };
			}
			throw error;
		}
	}

	pi.on("session_before_compact", async (event: SessionBeforeCompactEvent, ctx) => {
		// A pre-aborted request (superseded admission or user cancel) must stand
		// down before touching warm-job ownership: core's own post-emit abort
		// checks turn it into a clean cancellation (issue #886).
		if (event.signal.aborted) return undefined;
		const claimedWarmJob = await claimWarmSummaryForCoreRoute(event, ctx);
		// The claim detaches the job without aborting it, so ownership must survive every
		// exit from this handler - including a throw - or the request it already paid for
		// keeps streaming for a result nobody will read.
		let warmJobConsumed = false;
		invalidateSpeculativeCompaction(ctx);
		const claimedGeneration = speculativeGeneration;
		try {
			if (!(await lanePolicy.ownsCompaction(ctx, event.reason))) {
				return {
					cancel: true,
					rejectionCause: "external-owner",
					reason: SDK_NATIVE_LANE_REJECTION_REASON,
				};
			}
			if (cap.shouldRejectByCap(state).cancel) {
				getLogger(ctx).debug("skip_cap", { reason: event.reason, count: state.acceptedAbsolute });
				return {
					cancel: true,
					rejectionCause: "per-turn-cap",
					reason: "absolute compaction cap reached for this session",
				};
			}
			const now = Date.now();
			if (breaker.isTripped(state, now) && !breaker.shouldBypass(state, { reason: event.reason })) {
				const remainingMs = state.trippedAt !== null ? Math.max(0, state.trippedAt + breaker.COOLDOWN_MS - now) : 0;
				getLogger(ctx).debug("skip_breaker", { reason: event.reason, remainingSec: Math.ceil(remainingMs / 1000) });
				return {
					cancel: true,
					rejectionCause: "circuit-breaker",
					reason: `compaction circuit breaker cooling down (${Math.ceil(remainingMs / 1000)}s left)`,
				};
			}

			await capturePendingMetadata(event.requestId, ctx);

			const model = ctx.model;
			if (!model) {
				return undefined;
			}
			let remoteCompaction: Awaited<ReturnType<typeof runOpenAiRemoteCompaction>>;
			let remoteRequestTooLarge = false;
			try {
				// Native remote compaction is tied to the active provider's replay origin.
				// A different summary model must use the bounded local summary route.
				remoteCompaction =
					(ctx.getCompactionModel?.() ?? model) !== model
						? undefined
						: await runOpenAiRemoteCompaction(
								ctx,
								event,
								(data) => {
									if (data.action === "remote_fallback" && data.requestTooLarge) remoteRequestTooLarge = true;
									reportRemoteCompactionTimeout(ctx, event.reason, event.signal, data);
									pi.events.emit(SENPI_COMPACTION_EVENT, data);
								},
								remoteCompactionDependencies,
							);
			} catch (error) {
				if (error instanceof AccountUsageLimitError) return { cancel: true, reason: error.message };
				// The remote route deliberately rethrows once its signal aborts; the
				// handler converts that into a silent stand-down so the abort is not
				// reported as an extension error with a stack (issue #886).
				if (!event.signal.aborted) throw error;
				getLogger(ctx).debug("remote_aborted", { route: "core-route", requestId: event.requestId });
				return undefined;
			}
			if (remoteCompaction) {
				getLogger(ctx).debug("core_route_generated", { route: "core-route", requestId: event.requestId });
				return { compaction: remoteCompaction };
			}

			let inheritedWarmFailure: Error | undefined;
			if (claimedWarmJob) {
				const unlinkAbort = linkAbortSignal(event.signal, claimedWarmJob.controller);
				let warmCompaction: CompactionResult | undefined;
				let warmFailure: Error | undefined;
				const finishWait = beginDeliveryOperation("warm_wait");
				try {
					warmCompaction = await claimedWarmJob.promise;
					warmFailure = await claimedWarmJob.failure;
				} finally {
					finishWait?.();
					unlinkAbort();
				}
				if (
					warmFailure === undefined &&
					warmCompaction &&
					!event.signal.aborted &&
					isWarmCutUsable(
						event,
						ctx,
						claimedWarmJob,
						event.branchEntries ?? (await ctx.sessionManager.getBranch()),
						warmCompaction,
					)
				) {
					getLogger(ctx).debug("warm_consumed", { generation: claimedWarmJob.generation, route: "core-route" });
					warmJobConsumed = true;
					return { compaction: withTokensBefore(warmCompaction, event.preparation.tokensBefore) };
				}
				if (
					warmFailure !== undefined &&
					requiresDeterministicCompactionFallback(event, ctx.getContextUsage()) &&
					classifyRequiredCompactionFallbackFailure(warmFailure) !== undefined &&
					!event.signal.aborted &&
					speculativeGeneration === claimedGeneration &&
					claimedWarmJob.snapshot.expectedRevision === ctx.getMessageRevision()
				) {
					inheritedWarmFailure = warmFailure;
				}
			}

			const snapshot = {
				generation: ++speculativeGeneration,
				expectedRevision: ctx.getMessageRevision(),
				model,
				contextWindow: ctx.getContextUsage()?.contextWindow ?? model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
				preparation: event.preparation,
				branchEntries: event.branchEntries,
				promptVariant: getPromptVariant(event),
				origin: "core-route" as const,
				customInstructions: event.customInstructions,
				systemPrompt: ctx.getSystemPrompt(),
				systemPromptStablePrefix: ctx.getSystemPromptStablePrefix?.(),
				tools: getSummarizationTools(),
				withoutImages: remoteRequestTooLarge,
			};
			let compaction: CompactionResult | undefined;
			try {
				if (inheritedWarmFailure) throw inheritedWarmFailure;
				compaction = await generateCompaction(ctx, snapshot, event.signal, (progress) =>
					ctx.updateCompaction?.({ reason: event.reason, signal: event.signal, ...progress }),
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const failureKind = classifyRequiredCompactionFallbackFailure(error);
				// A terminal provider failure (dead model, dead credential) has no cheaper
				// recovery on any compaction kind: without this, a soft-threshold pre_prompt
				// compaction cancelled instead, the session rejected it, and the pending
				// prompt failed with RequiredCompactionError while shouldCompact still said
				// compact (the "Compaction rejected: compaction generator failed" wedge).
				if (
					(requiresDeterministicCompactionFallback(event, ctx.getContextUsage()) ||
						failureKind === "unsafe-retained-content" ||
						failureKind === "summarization-provider-failure") &&
					failureKind !== undefined &&
					!event.signal.aborted
				) {
					const recovery = recoverRequiredCompaction(ctx, snapshot, failureKind, error);
					if (recovery.compaction) return { compaction: recovery.compaction };
					pendingMetadata.delete(event.requestId);
					return {
						cancel: true,
						reason: recovery.rejectionReason,
					};
				}
				pendingMetadata.delete(event.requestId);
				if (error instanceof SummaryGenerationError) {
					return { cancel: true, reason: stripTurnRetrySuppressionPrefix(error.message) };
				}
				return {
					cancel: true,
					// The bounded retries are spent, but the same request can succeed on the next
					// send: the cause tells the session not to latch admission on it (senpi#6760).
					...(isRetryableSummaryAttempt(error) ? { rejectionCause: "transient-failure" as const } : {}),
					reason: `compaction generator failed: ${stripTurnRetrySuppressionPrefix(message)}`,
				};
			}
			if (!compaction) {
				pendingMetadata.delete(event.requestId);
				if (event.signal.aborted) {
					return { cancel: true };
				}
				return { cancel: true, reason: "compaction generator returned no summary" };
			}

			return {
				compaction,
			};
		} finally {
			if (!warmJobConsumed) claimedWarmJob?.controller.abort();
		}
	});

	pi.on("model_select", (event, ctx) =>
		handleCompactionModelSelect({
			event,
			ctx,
			state,
			speculativeSnapshot: speculativeJob?.snapshot,
			laneOwnsCompaction: lanePolicy.disablesSenpiCompaction(ctx),
			breakerTripped: breaker.isTripped(state, Date.now()),
			invalidate: () => invalidateSpeculativeCompaction(ctx),
			start: () => startSpeculativeCompaction(ctx, PROACTIVE_COMPACTION_INSTRUCTIONS),
		}),
	);

	pi.on("session_compact", async (event: SessionCompactEvent, ctx) => {
		const compactEvent = event;
		invalidateSpeculativeCompaction(ctx);
		warmRegenerations = 0;
		if (compactEvent.accepted) {
			contextReduction.reset();
			persistAcceptedMetadata(compactEvent.requestId);
			const branchEntries = await ctx.sessionManager.getBranch();
			const firstKeptIndex = branchEntries.findIndex(
				(entry) => entry.id === compactEvent.compactionEntry.firstKeptEntryId,
			);
			const keptEntries = firstKeptIndex === -1 ? [] : branchEntries.slice(firstKeptIndex);
			state = cap.incrementAccepted(state);
			state = breaker.recordSuccess(state);
			const details = compactEvent.compactionEntry.details as
				| { structuralYield?: { savedTokens: number; savingsRatio: number } }
				| undefined;
			const sy = details?.structuralYield;
			if (sy && typeof sy.savedTokens === "number" && typeof sy.savingsRatio === "number") {
				state = {
					...state,
					lastYield: { savedTokens: sy.savedTokens, tokensBefore: compactEvent.compactionEntry.tokensBefore },
				};
				if (
					isIneffectiveCompaction({
						tokensBefore: compactEvent.compactionEntry.tokensBefore,
						savedTokens: sy.savedTokens,
						savingsRatio: sy.savingsRatio,
					})
				) {
					state = cap.incrementIneffective(state);
					getLogger(ctx).debug("ineffective_counted", {
						tokensBefore: compactEvent.compactionEntry.tokensBefore,
						savedTokens: sy.savedTokens,
						savingsRatio: sy.savingsRatio,
					});
				}
			}
			resetOnSessionCompact(degradationState);
			await todoBridge.restoreTodosIfMissing(pi, ctx);
			const usage = ctx.getContextUsage();
			const settings = ctx.getCompactionSettings();
			if (settings.restorationEnabled ?? true) {
				restoration.preparePendingPayload(restorationState, {
					accepted: true,
					reason: compactEvent.reason,
					compactionEntryId: compactEvent.compactionEntry.id,
					contextWindow: usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
					usageTokens: usage?.tokens ?? null,
					reserveTokens: policy.resolveEffectiveReserveTokens(
						usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
						settings,
					),
					settings,
					keptMessages: keptEntries.flatMap((entry) => {
						if (entry.type !== "message") return [];
						return [entry.message];
					}),
				});
			}
			return;
		}
		if (compactEvent.rejectionCause === "external-owner") return;
		if (await lanePolicy.ownsCompaction(ctx, compactEvent.reason)) {
			state = breaker.recordFailure(state, Date.now(), { route: compactEvent.reason });
		}
	});

	const onBeforeAgentStart: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult> = async (
		event,
		ctx,
	) => {
		// A preview composes a prompt no turn follows: no compaction or restoration.
		if (event.preview === true) return undefined;
		sessionIdleSinceAgentEnd = false;
		idleLegacyPending = undefined;
		idleCacheState = undefined;
		cancelIdleWarmupRetry();
		const message = checkpointState.attachRestorationDirective(
			restorationDirectiveState,
			await recentCheckpoint(ctx),
			restoration.consumePendingPayload(restorationState),
		);

		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
		const settings = ctx.getCompactionSettings();
		const pendingPromptTokens = estimatePendingPromptTokens(event);
		const usageWithPendingPrompt = usage ? withAdditionalTokens(usage, pendingPromptTokens) : undefined;
		// The SDK owns this lane's context entirely, so even the hard-limit valve stands down;
		// the circuit breaker never blocks that valve for senpi-owned lanes.
		const laneOwnsCompaction = lanePolicy.disablesSenpiCompaction(ctx);
		const breakerCoolingDown = breaker.isTripped(state, Date.now()) || laneOwnsCompaction;
		if (!laneOwnsCompaction) await replaceRewrittenWarmJob(ctx);
		const { reserveTokens, thresholdTokens, leadTokens } = resolveCompactionGeometry({
			contextWindow,
			settings,
			lastYield: state.lastYield ?? undefined,
		});
		if (
			!laneOwnsCompaction &&
			usage &&
			policy.isAtHardLimit(usage, contextWindow, reserveTokens, pendingPromptTokens)
		) {
			getLogger(ctx).debug("hard_limit_trigger", {
				contextWindow,
				tokens: usage.tokens ?? 0,
				threshold: settings.reserveTokens,
			});
			await applyBlockingCompaction(ctx, EMERGENCY_COMPACTION_INSTRUCTIONS);
		} else if (
			!breakerCoolingDown &&
			usageWithPendingPrompt &&
			(settings.strategy === "append-only"
				? policy.shouldTriggerAppendOnly({
						tokens: usageWithPendingPrompt.tokens,
						pendingInputTokens: 0,
						contextWindow,
						reserveTokens,
						cacheTtlMs: 0,
						lastCacheTouchMs: undefined,
						nowMs: Date.now(),
						idleAfterMs: settings.idleCompactionAfterMs,
						idleMinTokens: settings.idleCompactionMinTokens,
						activeTurn: false,
						manual: false,
					}) === "ceiling"
				: policy.shouldTriggerCompaction(
						usageWithPendingPrompt,
						contextWindow,
						settings,
						state.lastYield ?? undefined,
					))
		) {
			getLogger(ctx).debug("threshold_trigger", {
				contextWindow,
				tokens: usageWithPendingPrompt.tokens ?? 0,
				threshold: settings.reserveTokens,
			});
			if (
				!shouldDeferGraceBand({
					tokens: usageWithPendingPrompt.tokens ?? 0,
					thresholdTokens,
					leadTokens,
					contextWindow,
					reserveTokens,
					compactionInFlight: speculativeJob !== undefined && !speculativeJob.completed,
					graceBandEnabled: settings.graceBandEnabled,
				})
			) {
				await applyBlockingCompaction(ctx, PROACTIVE_COMPACTION_INSTRUCTIONS);
			} else {
				getLogger(ctx).debug("grace_deferred", {
					tokens: usageWithPendingPrompt.tokens ?? 0,
					threshold: thresholdTokens,
				});
			}
		} else if (
			!breakerCoolingDown &&
			!isOpenAiRemoteCompactionModel(ctx.model) &&
			usageWithPendingPrompt &&
			policy.shouldStartSpeculativeCompaction(
				usageWithPendingPrompt,
				contextWindow,
				settings,
				state.lastYield ?? undefined,
				leadTokens,
			)
		) {
			// The speculative start below logs "speculative_started" itself; logging
			// "emergency_prune" here mislabeled proactive speculation as pruning and
			// corrupted the counter the incident analysis relies on.
			await startSpeculativeCompaction(ctx, PROACTIVE_COMPACTION_INSTRUCTIONS);
		}

		if (!message) return undefined;
		return { message };
	};
	pi.on("before_agent_start", onBeforeAgentStart, { previewSafe: true, policySafe: true });

	const contextReduction = registerContextReductionLifecycle(pi, {
		emergencyPruneLatch,
		emergencyInstructions: EMERGENCY_COMPACTION_INSTRUCTIONS,
		getTools: getSummarizationTools,
		getPolicy: (ctx) => ({
			lastYield: state.lastYield ?? undefined,
			breakerTripped: breaker.isTripped(state, Date.now()),
			laneOwnsCompaction: lanePolicy.disablesSenpiCompaction(ctx),
			appendOnlyTranscript: lanePolicy.hasAppendOnlyTranscript(ctx),
		}),
		logEmergencyPrune: (ctx, fields) => getLogger(ctx).debug("emergency_prune", fields),
		logBreakerFallback: (ctx, tokens) =>
			getLogger(ctx).debug("breaker_deterministic_fallback", { route: "context-event", tokens }),
	});

	pi.on("before_provider_request", async (event, ctx) => {
		const model = event.model ?? ctx.model;
		if (!isOpenAiRemoteCompactionModel(model)) return undefined;
		const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model, { sessionId: ctx.sessionManager.getSessionId() });
		if (!auth.ok) return undefined;
		const effectiveModel =
			auth.upstreamModelId || auth.baseUrl
				? {
						...model,
						...(auth.upstreamModelId ? { id: auth.upstreamModelId } : {}),
						...(auth.baseUrl ? { baseUrl: auth.baseUrl } : {}),
					}
				: model;
		const headers = createOpenAiRemoteCompactionHeaders(
			effectiveModel,
			{ ...auth, headers: event.headers ?? auth.headers },
			ctx.sessionManager.getSessionId(),
		);
		if (!headers) return undefined;
		const origin = openAiRemoteCompactionOrigin(effectiveModel, headers);
		return rewriteOpenAiPayloadWithRemoteCompaction(
			event.payload,
			{ model: effectiveModel, branchEntries: await ctx.sessionManager.getBranch(), origin },
			(data) => pi.events.emit(SENPI_COMPACTION_EVENT, data),
		);
	});

	pi.on("turn_end", async (event, ctx) => {
		try {
			if (lanePolicy.disablesSenpiCompaction(ctx)) return;
			handleTurnEnd(degradationState);
			if (degradationState.recoveryTriggeredThisCycle) return;
			if (state.lastYield && state.lastYield.savedTokens <= 0) {
				// The recovery runs on after turn_end; reading its branch here starts its admission within this turn_end.
				const branch = await ctx.sessionManager.getBranch();
				void applyBlockingCompaction(ctx, RECOVERY_INSTRUCTIONS, branch).catch(() => {});
			} else if (event.outcome === "completed" && event.toolResults.length > 0) {
				await startSpeculativeCompactionDuringRun(ctx);
			}
		} finally {
			state = resetTurnCounter(state, "");
		}
	});

	let idleContext: ExtensionContext | undefined;
	type IdleTurnOutcome = Pick<AgentEndEvent, "willRetry" | "aborted">;
	let idleLegacyPending: { outcome: IdleTurnOutcome; revision: number; settled: boolean } | undefined;
	let idleCacheState: IdleCacheState | undefined;

	async function precompactAfterWarmups(request: IdlePrecompactRequest): Promise<"applied" | "attempted" | undefined> {
		const ctx = idleContext;
		if (!ctx || request.signal.aborted || isContextRetired(ctx)) return;
		const eligible = () =>
			!request.signal.aborted &&
			ctx.getMessageRevision() === request.revision &&
			usesIdleCacheWarming(ctx) &&
			ctx.isIdle() &&
			!ctx.hasPendingMessages() &&
			!lanePolicy.disablesSenpiCompaction(ctx) &&
			ctx.getCompactionSettings().enabled &&
			ctx.getCompactionSettings().idleCompactionEnabled !== false &&
			!breaker.isTripped(state, Date.now()) &&
			(ctx.getContextUsage()?.tokens ?? 0) >= IDLE_COMPACTION_MIN_TOKENS;
		if (
			!eligible() ||
			isAutomaticCompactionBlocked(await ctx.sessionManager.getBranch(), ctx.model, ctx.getCompactionSettings()) ||
			!eligible()
		)
			return;
		// A during-run candidate can omit the tail added at settlement. The idle path prepares
		// exactly the revision whose cache was just read.
		if (speculativeJob?.snapshot.cacheIdle) return;
		if (speculativeJob) invalidateSpeculativeCompaction(ctx);

		const generation = ++speculativeGeneration;
		const snapshot = await createSpeculativeCompactionSnapshot(ctx, {
			generation,
			customInstructions: idle.IDLE_COMPACTION_INSTRUCTIONS,
			origin: "speculative",
			tools: getSummarizationTools(),
		});
		if (
			!snapshot ||
			snapshot.preparation.requiresSeparateRequest ||
			snapshot.expectedRevision !== request.revision ||
			speculativeJob ||
			generation !== speculativeGeneration ||
			!eligible()
		)
			return;

		// Skip paying for a summary when even a 0-token summary would still be ineffective
		// (e.g. two huge messages on a 1M window where keepRecentTokens leaves 0 replaceable tokens).
		const upperBoundYield = computeStructuralYield({
			previousSummary: snapshot.preparation.previousSummary ?? "",
			messagesToSummarize: snapshot.preparation.messagesToSummarize,
			turnPrefixMessages: snapshot.preparation.turnPrefixMessages,
			summary: "",
			tokensBefore: snapshot.preparation.tokensBefore,
		});
		if (isIneffectiveCompaction(upperBoundYield)) return;

		const controller = new AbortController();
		const unlink = linkAbortSignal(request.signal, controller);
		const job = launchSpeculativeJob(ctx, { ...snapshot, cacheIdle: request }, controller);
		const release = () => {
			if (speculativeJob === job) speculativeJob = undefined;
		};
		controller.signal.addEventListener("abort", release, { once: true });
		try {
			const compaction = await job.promise;
			const yieldEstimate = (
				compaction?.details as { structuralYield?: Parameters<typeof isIneffectiveCompaction>[0] } | undefined
			)?.structuralYield;
			if (
				!compaction ||
				!yieldEstimate ||
				isIneffectiveCompaction(yieldEstimate) ||
				speculativeJob !== job ||
				!eligible()
			)
				return "attempted";

			ctx.ui.notify("Compacting this conversation in 10 seconds. Type anything to keep it as it is.", "info");
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					controller.signal.removeEventListener("abort", done);
					resolve();
				};
				const timer = setTimeout(done, 10_000);
				timer.unref?.();
				if (controller.signal.aborted) done();
				else controller.signal.addEventListener("abort", done, { once: true });
			});
			// The offer stays on the screen, so its end is said as well.
			const kept = (): "attempted" => {
				if (!isContextRetired(ctx)) ctx.ui.notify("Kept as it is.", "info");
				return "attempted";
			};
			if (controller.signal.aborted || speculativeJob !== job || !eligible()) return kept();
			const result = await ctx.applyCompaction(
				{
					...compaction,
					details: { ...(compaction.details as object), idleCacheWarmups: request.warmupCount },
				},
				{
					reason: "extension",
					expectedRevision: request.revision,
					idleSwap: true,
					signal: controller.signal,
				},
			);
			return result.applied ? "applied" : kept();
		} finally {
			unlink();
			controller.signal.removeEventListener("abort", release);
			release();
		}
	}

	pi.events?.on?.(IDLE_PRECOMPACT_EVENT, (event) => {
		const request = event as IdlePrecompactRequest;
		void precompactAfterWarmups(request).then(
			(outcome) => request.onDone(outcome ?? "skipped"),
			() => request.onDone("attempted"),
		);
	});

	function offerLegacyIdle(): void {
		const pending = idleLegacyPending;
		const ctx = idleContext;
		if (
			!pending?.settled ||
			!ctx ||
			(idleCacheState?.state === "warming" && idleCacheState.revision === pending.revision)
		)
			return;
		idleLegacyPending = undefined;
		if (
			isContextRetired(ctx) ||
			ctx.getMessageRevision() !== pending.revision ||
			!ctx.isIdle() ||
			ctx.hasPendingMessages()
		)
			return;
		void runLegacyIdle(pending.outcome, ctx, pending.revision).catch(() => {});
	}

	pi.events?.on?.(IDLE_CACHE_STATE_EVENT, (event) => {
		idleCacheState = event as IdleCacheState;
		if (idleCacheState.state === "fallback") offerLegacyIdle();
	});

	pi.on("agent_settled", (_event, ctx) => {
		// A summary kept across turns can finish while the run is active (senpi#5481).
		const job = speculativeJob;
		if (job?.completed && job.result && sessionIdleSinceAgentEnd) {
			void tryIdleApply(ctx, job, job.result).catch(() => {});
		}
		if (!idleLegacyPending) return;
		idleLegacyPending.settled = true;
		offerLegacyIdle();
	});

	pi.on("agent_end", async (event, ctx) => {
		idleContext = ctx;
		state = resetTurnCounter(state, "");
		if (usesIdleCacheWarming(ctx)) {
			idleLegacyPending = {
				outcome: { willRetry: event.willRetry, aborted: event.aborted },
				revision: ctx.getMessageRevision(),
				settled: false,
			};
			return;
		}
		await runLegacyIdle(event, ctx);
	});

	async function runLegacyIdle(
		event: IdleTurnOutcome,
		ctx: ExtensionContext,
		expectedRevision?: number,
	): Promise<void> {
		if (lanePolicy.disablesSenpiCompaction(ctx)) return;
		const targetRevision = expectedRevision ?? ctx.getMessageRevision();
		const requireIdle = expectedRevision !== undefined;
		const stillCurrent = () =>
			!isContextRetired(ctx) &&
			ctx.getMessageRevision() === targetRevision &&
			(!requireIdle || (ctx.isIdle() && !ctx.hasPendingMessages()));
		if (!stillCurrent()) return;
		const usage = ctx.getContextUsage();
		const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
		const settings = ctx.getCompactionSettings();
		const decision = {
			willRetry: event.willRetry ?? false,
			aborted: event.aborted === true,
			settings,
			usage,
			contextWindow,
			breakerTripped: breaker.isTripped(state, Date.now()),
			lastYield: state.lastYield ?? undefined,
			mode: ctx.mode,
		};
		if (idle.shouldRunIdleCompaction(decision)) {
			getLogger(ctx).debug("idle_trigger", { contextWindow, tokens: usage?.tokens ?? 0 });
			idleWarmupAttempt = 0;
			sessionIdleSinceAgentEnd = true;
			await replaceRewrittenWarmJob(ctx);
			if (!sessionIdleSinceAgentEnd || !stillCurrent()) return;
			const finished = speculativeJob?.completed && speculativeJob.result ? speculativeJob : undefined;
			const fit = finished ? (await assessWarmJob(ctx, finished)).fit : undefined;
			if (!sessionIdleSinceAgentEnd || !stillCurrent()) return;
			if (finished && speculativeJob !== finished) return;
			if (finished && fit && !fit.fits) {
				await regenerateWarmCandidate(ctx, finished, idle.IDLE_COMPACTION_INSTRUCTIONS);
			} else {
				await startSpeculativeCompaction(
					ctx,
					idle.IDLE_COMPACTION_INSTRUCTIONS,
					() => sessionIdleSinceAgentEnd && stillCurrent(),
				);
			}
			if (!sessionIdleSinceAgentEnd || !stillCurrent()) return;
			armIdleWarmupRetry(ctx);
			armIdleApply(ctx);
		} else {
			// A sub-threshold OpenAI warm-up cannot be consumed by the remote
			// compaction route. Once threshold admission succeeds remotely, it would
			// only abort and discard this paid local summary. Above threshold we keep
			// the existing local idle apply, which can finish before the next prompt;
			// if remote compaction later falls back, blocking local generation remains
			// unchanged.
			if (isOpenAiRemoteCompactionModel(ctx.model) || !idle.shouldWarmAtIdle(decision)) return;
			const job = speculativeJob;
			// A job that settles during the read has no fit for this turn. Keep the state we assessed.
			const status = job && {
				armedAtTokens: job.armedAtTokens,
				completed: job.completed,
				completedAt: job.completedAt,
				hasResult: job.result !== undefined,
			};
			const assessment = job ? await assessWarmJob(ctx, job) : undefined;
			if (!stillCurrent() || speculativeJob !== job) return;
			const fit = assessment?.fit;
			const warmAction = resolveIdleWarmAction(
				decision,
				status && assessment && { ...status, anchorValid: assessment.anchorValid },
				fit,
				Date.now(),
			);
			if (warmAction === "none") return;
			if (warmAction === "reuse") {
				if (job && fit && reusedLoggedGeneration !== job.generation) {
					reusedLoggedGeneration = job.generation;
					getLogger(ctx).debug("speculative_reused", {
						generation: job.generation,
						tokens: fit.projectedTokens,
						threshold: fit.budgetTokens,
					});
				}
				return;
			}
			idleWarmupAttempt = 0;
			if (!stillCurrent()) return;
			sessionIdleSinceAgentEnd = true;
			if (warmAction === "regenerate" && job) {
				await regenerateWarmCandidate(ctx, job, idle.IDLE_COMPACTION_INSTRUCTIONS);
			} else {
				if (warmAction === "replace") {
					if (job && assessment && !assessment.anchorValid) {
						getLogger(ctx).debug("speculative_regenerated", {
							generation: job.generation,
							reason: "anchor-invalid",
						});
					}
					invalidateSpeculativeCompaction(ctx);
					warmRegenerations = 0;
				}
				await startSpeculativeCompaction(
					ctx,
					idle.IDLE_COMPACTION_INSTRUCTIONS,
					() => sessionIdleSinceAgentEnd && stillCurrent(),
				);
			}
			if (!sessionIdleSinceAgentEnd || !stillCurrent()) return;
			armIdleWarmupRetry(ctx);
			armIdleApply(ctx);
		}
	}

	pi.on("message_end", async (event, ctx) => {
		for (const entry of collectCompactBoundaryEntries(event.message)) {
			pi.appendEntry(ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE, entry);
		}
		if (isAbortedAssistantMessage(event)) {
			invalidateSpeculativeCompaction(ctx);
		}
		if (isMonitorableMessageEvent(event) && !lanePolicy.disablesSenpiCompaction(ctx)) {
			await handleMessageEnd(degradationState, event, {
				applyCompaction: async (options) => {
					return await applyBlockingCompaction(ctx, options.customInstructions);
				},
				notify: (message) => ctx.ui.notify(message, "warning"),
			});
		}
	});

	pi.on("tool_call", (event) => {
		restoration.trackToolCall(restorationState, event);
	});

	// The reload path retires this extension generation right after this event
	// (`AgentSession.reload()` invalidates the old runner), so stand the idle
	// warm-up watcher down here rather than leaving a timer armed against a
	// context that is about to start throwing on every read.
	pi.on("session_shutdown", () => {
		idleContext = undefined;
		sessionIdleSinceAgentEnd = false;
		idleLegacyPending = undefined;
		idleCacheState = undefined;
		cancelIdleWarmupRetry();
		idleWarmupAttempt = 0;
		speculativeJob?.controller.abort();
		speculativeJob = undefined;
	});
}
