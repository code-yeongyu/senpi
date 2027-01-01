import type { ExtensionContext } from "../../types.ts";
import { formatGoalElapsedSeconds, goalStatusLabel } from "./format.ts";
import type { GoalWakeState } from "./goal-wake.ts";
import type { Goal } from "./types.ts";
import { goalDisplayStatus } from "./types.ts";

export const STATUS_KEY = "goal";
const GOAL_WAKE_STATUS_KEY = "goal-wake";

/** Tracks whether this generation actually displayed the goal-wake footer. */
export interface GoalWakeFooterState {
	shown: boolean;
}

function goalWakeStatusText(state: GoalWakeState): string | undefined {
	if (state.mode === "default") return undefined;
	if (!state.goalActive) return "Goal wake: lanes";
	if (state.childCount === 0) return "Goal wake: lanes (no lanes)";
	if (state.questionPending) return "Goal wake: lanes (question)";
	return `Goal wake: lanes (${state.childCount} waiting)`;
}

export function updateGoalWakeUi(ctx: ExtensionContext, state: GoalWakeState, footer: GoalWakeFooterState): void {
	const text = goalWakeStatusText(state);
	// Default mode never touched the footer before an explicit lanes opt-in. Clearing an
	// unshown key still emits a host status event on every default session start.
	if (text === undefined && !footer.shown) return;
	if (!ctx.hasUI) {
		footer.shown = false;
		return;
	}
	ctx.ui.setStatus(GOAL_WAKE_STATUS_KEY, text);
	footer.shown = text !== undefined;
}

/** Clear a footer this generation actually showed on a mode reset, session switch or shutdown. */
export function clearGoalWakeUi(ctx: ExtensionContext, footer: GoalWakeFooterState): void {
	if (!footer.shown) return;
	if (!ctx.hasUI) {
		footer.shown = false;
		return;
	}
	ctx.ui.setStatus(GOAL_WAKE_STATUS_KEY, undefined);
	footer.shown = false;
}

const OBJECTIVE_PREVIEW_MAX_LENGTH = 32;

export function truncateGoalObjective(objective: string, maxLength = OBJECTIVE_PREVIEW_MAX_LENGTH): string {
	const normalized = objective.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, Math.max(0, maxLength - 1)).trimEnd()}\u2026`;
}

export function updateGoalUi(ctx: ExtensionContext, goal: Goal | null, liveElapsedSeconds?: number): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(STATUS_KEY, goal === null ? undefined : goalStatusText(goal, liveElapsedSeconds));
}

export function goalStatusText(goal: Goal, liveElapsedSeconds?: number): string {
	switch (goalDisplayStatus(goal)) {
		case "active": {
			if (liveElapsedSeconds !== undefined) {
				return `Pursuing goal (${formatGoalElapsedSeconds(liveElapsedSeconds)})`;
			}
			return goal.timeUsedSeconds > 0
				? `Pursuing goal (${formatGoalElapsedSeconds(goal.timeUsedSeconds)})`
				: "Pursuing goal";
		}
		case "paused":
			return goal.continuationStoppedAt === undefined
				? "Goal paused (/goal resume)"
				: `Goal ${goalStatusLabel("paused", goal.continuationStoppedAt)}`;
		case "blocked":
			return goal.blockedReason ? `Goal blocked: ${goal.blockedReason}` : "Goal blocked";
		case "complete": {
			const elapsed = goal.timeUsedSeconds > 0 ? ` (${formatGoalElapsedSeconds(goal.timeUsedSeconds)})` : "";
			return `${truncateGoalObjective(goal.objective)} \u00b7 Goal achieved${elapsed}`;
		}
	}
}
