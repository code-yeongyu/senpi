/**
 * Post-compaction degradation monitor.
 *
 * Watches the first POST_COMPACTION_MONITOR_COUNT assistant turns after a
 * compaction completes and triggers a single recovery compaction if the
 * model emits POST_COMPACTION_NO_TEXT_THRESHOLD consecutive assistant
 * messages with no text content (only step-start/step-finish parts).
 *
 * Algorithm ported from omo's preemptive-compaction-degradation-monitor:
 * `/Users/yeongyu/local-workspaces/omo/src/hooks/preemptive-compaction-degradation-monitor.ts`
 *
 * Pi extension surface differences vs omo:
 * - Recovery dispatch: speculative generation plus `ctx.applyCompaction(...)`
 *   instead of omo's `client.session.summarize(...)`. The "RECOVERY:" prefix
 *   in customInstructions is the disambiguator; CompactionReason stays
 *   "extension" (no new variant in v1).
 * - Notification: `ctx.notify(message)` instead of omo's
 *   `client.tui.showToast(...)`.
 *
 * Charge every attempt before dispatch, including unavailable recovery:
 * one per accepted compaction cycle and at most three per session.
 */

const POST_COMPACTION_MONITOR_COUNT = 5;
const POST_COMPACTION_NO_TEXT_THRESHOLD = 3;
const MAX_RECOVERY_ATTEMPTS = 3;

export const RECOVERY_INSTRUCTIONS = "RECOVERY: prior compaction caused degraded responses; rebuild context";
const RECOVERY_NOTIFICATION = "Detected repeated no-text assistant responses; retried compaction recovery.";

export interface DegradationMonitorState {
	postCompactionTurnsRemaining: number;
	noTextCounter: number;
	recoveryTriggeredThisCycle: boolean;
	recoveryAttempts: number;
}

export interface DegradationMonitorContext {
	applyCompaction: (options: { customInstructions: string }) => Promise<{ applied: boolean; reason: string }>;
	notify: (message: string) => void;
}

interface MonitoredMessageContentPart {
	type: string;
	text?: string;
}

interface MonitoredMessageEvent {
	message: {
		role: string;
		stopReason?: string;
		content: MonitoredMessageContentPart[];
	};
}

export function createDegradationMonitorState(): DegradationMonitorState {
	return {
		postCompactionTurnsRemaining: 0,
		noTextCounter: 0,
		recoveryTriggeredThisCycle: false,
		recoveryAttempts: 0,
	};
}

/**
 * Reset the per-cycle monitor fields when a fresh compaction completes.
 * Opens a new POST_COMPACTION_MONITOR_COUNT-turn window and clears the
 * cycle-trigger gate. recoveryAttempts is preserved across cycles so the
 * MAX_RECOVERY_ATTEMPTS ceiling remains a session-wide guard.
 */
export function resetOnSessionCompact(state: DegradationMonitorState): void {
	state.postCompactionTurnsRemaining = POST_COMPACTION_MONITOR_COUNT;
	state.noTextCounter = 0;
	state.recoveryTriggeredThisCycle = false;
}

function isEmptyCompletion({ message }: MonitoredMessageEvent): boolean {
	// Native tool turns are progress. Errors, truncation and cancellation have
	// their own recovery owners and must not trigger a competing compaction.
	return (
		message.role === "assistant" &&
		(message.stopReason === undefined || message.stopReason === "stop") &&
		!message.content.some((part) => part.type === "text" && part.text?.length)
	);
}

export async function handleMessageEnd(
	state: DegradationMonitorState,
	event: MonitoredMessageEvent,
	context: DegradationMonitorContext,
): Promise<void> {
	if (state.postCompactionTurnsRemaining <= 0) {
		return;
	}

	if (!isEmptyCompletion(event)) {
		state.noTextCounter = 0;
		return;
	}

	state.noTextCounter += 1;

	if (state.noTextCounter < POST_COMPACTION_NO_TEXT_THRESHOLD) {
		return;
	}

	if (state.recoveryTriggeredThisCycle) {
		return;
	}

	if (state.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS) {
		return;
	}

	state.recoveryTriggeredThisCycle = true;
	state.recoveryAttempts += 1;
	state.noTextCounter = 0;

	const result = await context.applyCompaction({ customInstructions: RECOVERY_INSTRUCTIONS });
	if (result.applied) {
		context.notify(RECOVERY_NOTIFICATION);
	} else if (result.reason === "unavailable") {
		context.notify(
			"Compaction unavailable after three empty replies. Check the tool results before trying /compact or switching models.",
		);
	}
}

export function handleTurnEnd(state: DegradationMonitorState): void {
	if (state.postCompactionTurnsRemaining > 0) {
		state.postCompactionTurnsRemaining -= 1;
	}
}
