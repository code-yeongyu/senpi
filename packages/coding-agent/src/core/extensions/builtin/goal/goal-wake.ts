import { foldAtLoad, type HistoryReducer } from "../../../session-history-reduce.ts";
import type { ReadonlySessionManager, SessionEntry } from "../../../session-manager.ts";
import { formatWakeDuration } from "./cache-warm.ts";
import type { DelayedContinuationKind } from "./monitor-continuation-types.ts";

export const GOAL_WAKE_MODE_ENTRY_TYPE = "goal-wake-mode";
export const GOAL_WAKE_USAGE =
	"Usage: /goal-wake [status|timing] | /goal-wake lanes [minutes] | /goal-wake default [minutes] | /goal-wake <minutes> | /goal-wake timing <minutes> | /goal-wake reset (minutes: 1-60, optional m suffix)";
const GOAL_WAKE_MIN_BACKSTOP_SECONDS = 60;
const GOAL_WAKE_MAX_BACKSTOP_SECONDS = 3600;
export const PROMPT_CACHE_EXPIRY_WARNING =
	"Prompt cache may expire before the next periodic check, so the next resume can cost more.";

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
	/**
	 * Optional per-session backstop interval in seconds. An omitted field only updates the mode;
	 * `null` clears a previously recorded interval; a number is clamped to 60..3600.
	 */
	readonly backstopSeconds?: number | null;
}

/** The effective per-session preference folded from the history. */
export interface GoalWakePreference {
	readonly mode: GoalWakeMode;
	/** Session-scoped backstop override in seconds, or `undefined` for the configured/default cadence. */
	readonly backstopSeconds: number | undefined;
}

export type ParsedGoalWakeCommand =
	| { readonly kind: "show" }
	| { readonly kind: "set"; readonly mode?: GoalWakeMode; readonly minutes?: number }
	| { readonly kind: "reset" }
	| { readonly kind: "help" };

/**
 * A plain integer of 1..60 minutes, with an optional `m` suffix. Decimals, zero, values above 60
 * and any other token are rejected so the parser can answer with usage help and never mutate.
 */
function parseGoalWakeMinutes(token: string): number | undefined {
	if (!/^[0-9]+m?$/.test(token)) return undefined;
	const minutes = Number(token.endsWith("m") ? token.slice(0, -1) : token);
	return Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 ? minutes : undefined;
}

/**
 * Extra words are rejected instead of becoming an objective: this command must never mutate a goal.
 * `<minutes>` and `timing <minutes>` set the interval only; `lanes`/`default` set the mode and
 * optionally the interval; `reset` clears the interval only; bare `timing`, `status` and empty show.
 */
export function parseGoalWakeCommand(rawArgs: string): ParsedGoalWakeCommand {
	const trimmed = rawArgs.trim().toLowerCase();
	if (trimmed === "" || trimmed === "status" || trimmed === "timing") return { kind: "show" };
	const [first = "", second, ...extra] = trimmed.split(/\s+/);
	if (second === undefined) {
		if (first === "lanes") return { kind: "set", mode: "lanes" };
		if (first === "default") return { kind: "set", mode: "default" };
		if (first === "reset") return { kind: "reset" };
		const minutes = parseGoalWakeMinutes(first);
		if (minutes !== undefined) return { kind: "set", minutes };
		return { kind: "help" };
	}
	if (extra.length > 0) return { kind: "help" };
	const minutes = parseGoalWakeMinutes(second);
	if (minutes === undefined) return { kind: "help" };
	if (first === "timing") return { kind: "set", minutes };
	if (first === "lanes" || first === "default") return { kind: "set", mode: first, minutes };
	return { kind: "help" };
}

/** Finite positive persisted values clamp to 60..3600 seconds; anything else is ignored. */
export function normalizeGoalWakeBackstopSeconds(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
	const rounded = Math.round(value);
	return Math.min(GOAL_WAKE_MAX_BACKSTOP_SECONDS, Math.max(GOAL_WAKE_MIN_BACKSTOP_SECONDS, rounded));
}

export function goalWakeModeEntryData(
	mode: GoalWakeMode,
	sessionId: string,
	backstopSeconds?: number | null,
): GoalWakeModeEntryData {
	if (backstopSeconds === undefined) return { version: 1, mode, sessionId };
	if (backstopSeconds === null) return { version: 1, mode, sessionId, backstopSeconds: null };
	const normalized = normalizeGoalWakeBackstopSeconds(backstopSeconds);
	return normalized === undefined
		? { version: 1, mode, sessionId }
		: { version: 1, mode, sessionId, backstopSeconds: normalized };
}

function isGoalWakeModeEntryData(value: unknown): value is GoalWakeModeEntryData {
	if (typeof value !== "object" || value === null) return false;
	const version = Reflect.get(value, "version");
	const mode = Reflect.get(value, "mode");
	const sessionId = Reflect.get(value, "sessionId");
	return version === 1 && (mode === "default" || mode === "lanes") && typeof sessionId === "string";
}

function applyEntryToPreference(preference: GoalWakePreference, data: GoalWakeModeEntryData): GoalWakePreference {
	// The entry guard only proves the mode/session fields; a legacy or hand-edited interval value is
	// read defensively so an invalid value cannot break the mode or erase the last valid interval.
	const rawBackstop: unknown = Reflect.get(data, "backstopSeconds");
	let backstopSeconds = preference.backstopSeconds;
	if (rawBackstop === null) {
		backstopSeconds = undefined;
	} else if (rawBackstop !== undefined) {
		const normalized = normalizeGoalWakeBackstopSeconds(rawBackstop);
		if (normalized !== undefined) backstopSeconds = normalized;
	}
	return { mode: data.mode, backstopSeconds };
}

/**
 * Whole-history fold, so the setting belongs to the session rather than one branch: a branch switch
 * or compaction cannot drop it. The map keeps each owning session's last mode and last interval
 * independently: a mode-only entry leaves that session's interval alone, a reset clears only it, and
 * a fork's copied parent entries stay under the parent's id and are never read for the fork.
 */
const goalWakeModes: HistoryReducer<Map<string, GoalWakePreference>> = {
	initial: () => new Map(),
	add: (preferences, entry) => {
		if (entry.type !== "custom" || entry.customType !== GOAL_WAKE_MODE_ENTRY_TYPE) return preferences;
		const data = entry.data;
		if (!isGoalWakeModeEntryData(data)) return preferences;
		const previous = preferences.get(data.sessionId) ?? { mode: "default", backstopSeconds: undefined };
		preferences.set(data.sessionId, applyEntryToPreference(previous, data));
		return preferences;
	},
};

foldAtLoad(goalWakeModes);

export async function readGoalWakePreference(sessionManager: ReadonlySessionManager): Promise<GoalWakePreference> {
	const sessionId = sessionManager.getSessionId();
	if (typeof sessionManager.reduceHistory === "function") {
		const preferences = await sessionManager.reduceHistory(goalWakeModes);
		return preferences.get(sessionId) ?? { mode: "default", backstopSeconds: undefined };
	}
	if (typeof sessionManager.getEntries === "function") {
		return readGoalWakePreferenceFromEntries(await sessionManager.getEntries(), sessionId);
	}
	return readGoalWakePreferenceFromEntries(await sessionManager.getBranch(), sessionId);
}

function readGoalWakePreferenceFromEntries(entries: readonly SessionEntry[], sessionId: string): GoalWakePreference {
	let preference: GoalWakePreference = { mode: "default", backstopSeconds: undefined };
	for (const entry of entries) {
		if (entry?.type !== "custom" || entry.customType !== GOAL_WAKE_MODE_ENTRY_TYPE) continue;
		const data = entry.data;
		if (!isGoalWakeModeEntryData(data) || data.sessionId !== sessionId) continue;
		preference = applyEntryToPreference(preference, data);
	}
	return preference;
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
	/** Effective periodic backstop interval in seconds after the session override and cache fallback. */
	readonly backstopSeconds: number;
	/** `session` when `/goal-wake <minutes>` overrides the configured/default cadence. */
	readonly backstopSource: "session" | "configured/default";
	/** Host prompt-cache safe wait in seconds, when the active model exposes one. */
	readonly promptCacheSafeWaitSeconds: number | undefined;
}

/** True when a backstop interval outlasts the host's prompt-cache safe wait. */
export function exceedsPromptCacheSafeWait(backstopSeconds: number, safeWaitSeconds: number | undefined): boolean {
	return (
		typeof safeWaitSeconds === "number" &&
		Number.isFinite(safeWaitSeconds) &&
		safeWaitSeconds > 0 &&
		backstopSeconds > safeWaitSeconds
	);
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
	const lines = [
		`Goal wake mode: ${state.mode}`,
		`Backstop interval: ${formatWakeDuration(state.backstopSeconds * 1000)} (${state.backstopSource}).`,
	];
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
	} else if (exceedsPromptCacheSafeWait(state.backstopSeconds, state.promptCacheSafeWaitSeconds)) {
		lines.push(`Warning: the backstop interval exceeds the prompt-cache safe wait. ${PROMPT_CACHE_EXPIRY_WARNING}`);
	}
	return lines.join("\n");
}
