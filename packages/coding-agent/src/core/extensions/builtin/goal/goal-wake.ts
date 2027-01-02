import { foldAtLoad, type HistoryReducer } from "../../../session-history-reduce.ts";
import type { ReadonlySessionManager, SessionEntry } from "../../../session-manager.ts";
import type { DelayedContinuationKind } from "./monitor-continuation-types.ts";

export const GOAL_WAKE_MODE_ENTRY_TYPE = "goal-wake-mode";
export const GOAL_WAKE_USAGE = "Usage: /goal-wake [lanes|default|status]";

/**
 * `lanes` parks the periodic Goal monitor while a notifying child lane is live. `default` keeps the
 * configured backstop behavior. The mode is stored per session; a fork or a new session never
 * inherits it.
 */
export type GoalWakeMode = "default" | "lanes";

export interface GoalWakeModeEntryData {
	readonly version: 1;
	readonly mode: GoalWakeMode;
	/** Entries copied into a fork carry the parent's id, so the fork reads `default`. */
	readonly sessionId: string;
}

export type ParsedGoalWakeCommand =
	| { readonly kind: "show" }
	| { readonly kind: "set"; readonly mode: GoalWakeMode }
	| { readonly kind: "help" };

/** Extra words are rejected instead of becoming an objective: this command must never mutate a goal. */
export function parseGoalWakeCommand(rawArgs: string): ParsedGoalWakeCommand {
	const trimmed = rawArgs.trim().toLowerCase();
	if (trimmed === "" || trimmed === "status") return { kind: "show" };
	if (trimmed === "lanes") return { kind: "set", mode: "lanes" };
	if (trimmed === "default") return { kind: "set", mode: "default" };
	return { kind: "help" };
}

export function goalWakeModeEntryData(mode: GoalWakeMode, sessionId: string): GoalWakeModeEntryData {
	return { version: 1, mode, sessionId };
}

function isGoalWakeModeEntryData(value: unknown): value is GoalWakeModeEntryData {
	if (typeof value !== "object" || value === null) return false;
	const version = Reflect.get(value, "version");
	const mode = Reflect.get(value, "mode");
	const sessionId = Reflect.get(value, "sessionId");
	return version === 1 && (mode === "default" || mode === "lanes") && typeof sessionId === "string";
}

/**
 * Whole-history fold, so the setting belongs to the session rather than one branch: a branch switch
 * or compaction cannot drop it. The map keeps the last mode each owning session recorded; a fork's
 * copied parent entry stays under the parent's id and is never read for the fork.
 */
const goalWakeModes: HistoryReducer<Map<string, GoalWakeMode>> = {
	initial: () => new Map(),
	add: (modes, entry) => {
		if (entry.type !== "custom" || entry.customType !== GOAL_WAKE_MODE_ENTRY_TYPE) return modes;
		const data = entry.data;
		if (!isGoalWakeModeEntryData(data)) return modes;
		modes.set(data.sessionId, data.mode);
		return modes;
	},
};

foldAtLoad(goalWakeModes);

export async function readGoalWakeMode(sessionManager: ReadonlySessionManager): Promise<GoalWakeMode> {
	const sessionId = sessionManager.getSessionId();
	if (typeof sessionManager.reduceHistory === "function") {
		const modes = await sessionManager.reduceHistory(goalWakeModes);
		return modes.get(sessionId) ?? "default";
	}
	if (typeof sessionManager.getEntries === "function") {
		return readGoalWakeModeFromEntries(await sessionManager.getEntries({ withoutImages: true }), sessionId);
	}
	return readGoalWakeModeFromEntries(await sessionManager.getBranch(undefined, { withoutImages: true }), sessionId);
}

function readGoalWakeModeFromEntries(entries: readonly SessionEntry[], sessionId: string): GoalWakeMode {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry?.type !== "custom" || entry.customType !== GOAL_WAKE_MODE_ENTRY_TYPE) continue;
		const data = entry.data;
		if (!isGoalWakeModeEntryData(data) || data.sessionId !== sessionId) continue;
		return data.mode;
	}
	return "default";
}

export interface GoalWakeState {
	readonly mode: GoalWakeMode;
	readonly goalActive: boolean;
	readonly childCount: number;
	readonly wakeSourceCount: number;
	readonly questionPending: boolean;
	readonly scheduled: DelayedContinuationKind | undefined;
	readonly effective: boolean;
	readonly parked: boolean;
}

function laneCountLabel(count: number): string {
	return count === 1 ? "1 child lane" : `${count} child lanes`;
}

function describeTimer(state: GoalWakeState): string {
	if (state.parked) return "parked by /goal-wake lanes";
	if (state.scheduled === undefined) return "not armed";
	return `armed (${state.scheduled})`;
}

/** Concise operator status. It names the cache cost without claiming the producer's counts are a health check. */
export function formatGoalWakeStatus(state: GoalWakeState): string {
	const lines = [`Goal wake mode: ${state.mode}`];
	if (!state.goalActive) {
		lines.push("Effective: no active goal; the mode applies to this session's next goal.");
	} else if (state.effective) {
		lines.push(`Effective: periodic Goal monitor turns paused while ${laneCountLabel(state.childCount)} live.`);
	} else if (state.mode === "lanes" && state.questionPending) {
		lines.push("Effective: default scheduling while a question is pending; its deadline is kept.");
	} else if (state.mode === "lanes") {
		lines.push("Effective: default scheduling; no live child lanes.");
	} else {
		lines.push("Effective: default scheduling.");
	}
	lines.push(
		state.wakeSourceCount === 0
			? "Live: no wake sources."
			: `Live: ${laneCountLabel(state.childCount)}, ${state.wakeSourceCount} wake source${state.wakeSourceCount === 1 ? "" : "s"}.`,
	);
	lines.push(`Monitor timer: ${describeTimer(state)}.`);
	if (state.effective) {
		lines.push("Deliveries, questions, provider recovery, pause and Stop are unchanged; prompt cache may expire.");
	}
	return lines.join("\n");
}
