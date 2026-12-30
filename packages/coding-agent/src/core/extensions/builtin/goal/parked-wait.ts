import type { SessionEntry } from "../../../session-manager.ts";
import { GOAL_CACHE_WARMUP_ENTRY_TYPE, type GoalCacheWarmMetrics } from "./cache-warm.ts";
import type { ResumptionChannelCounts } from "./monitor-continuation-types.ts";

/** Records a wait that no cache-warm card stands for: kept across a turn, or without a timer under `/goal-wake lanes`. */
export const GOAL_WAIT_PARKED_ENTRY_TYPE = "goal-wait-parked";

export interface ParkedGoalTimer {
	readonly iteration: number;
	readonly delayMs: number;
	readonly dueAtMs: number;
	readonly cache?: GoalCacheWarmMetrics;
	readonly quiet?: true;
}

export interface ParkedGoalWait {
	/** Absent while `/goal-wake lanes` parks the re-check. */
	readonly timer?: ParkedGoalTimer;
	/** What the goal waited for, by source; empty on entries written before sources were recorded. */
	readonly wakeSources: ResumptionChannelCounts;
	/** Notices about those channels the model has already read. */
	readonly toldNotices: readonly string[];
}

export type GoalWaitParkedEntryData = Partial<ParkedGoalTimer> & {
	readonly goalId: string;
	readonly wakeSources: ResumptionChannelCounts;
	readonly toldNotices: readonly string[];
};

/**
 * Finds the wait a retired extension generation or an ended host left parked for `goalId`, so the next one goes on with
 * that same wait instead of starting a new one. The branch tail is authoritative: any message after the last wait entry
 * means a turn ran since, so nothing is parked any more.
 */
export function findParkedGoalWait(entries: readonly SessionEntry[], goalId: string): ParkedGoalWait | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry === undefined) continue;
		if (entry.type === "message" || entry.type === "custom_message") return undefined;
		if (entry.type !== "custom") continue;
		if (entry.customType === GOAL_CACHE_WARMUP_ENTRY_TYPE) {
			const wait = parseParkedWait(entry.data, goalId);
			return wait?.timer !== undefined && Reflect.get(Object(entry.data), "phase") === "scheduled"
				? wait
				: undefined;
		}
		if (entry.customType === GOAL_WAIT_PARKED_ENTRY_TYPE) return parseParkedWait(entry.data, goalId);
	}
	return undefined;
}

function parseParkedWait(data: unknown, goalId: string): ParkedGoalWait | undefined {
	if (typeof data !== "object" || data === null || Reflect.get(data, "goalId") !== goalId) return undefined;
	const timer = parseTimer(data);
	return {
		...(timer !== undefined ? { timer } : {}),
		wakeSources: parseCounts(Reflect.get(data, "wakeSources")),
		toldNotices: parseStrings(Reflect.get(data, "toldNotices")),
	};
}

function parseTimer(data: object): ParkedGoalTimer | undefined {
	const iteration = Reflect.get(data, "iteration");
	const delayMs = Reflect.get(data, "delayMs");
	const dueAtMs = Reflect.get(data, "dueAtMs");
	if (typeof iteration !== "number" || !Number.isInteger(iteration) || iteration < 1) return undefined;
	if (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs <= 0) return undefined;
	if (typeof dueAtMs !== "number" || !Number.isFinite(dueAtMs)) return undefined;
	const cache = parseCache(Reflect.get(data, "cache"));
	return {
		iteration,
		delayMs,
		dueAtMs,
		...(cache !== undefined ? { cache } : {}),
		...(Reflect.get(data, "quiet") === true ? { quiet: true } : {}),
	};
}

function parseCounts(value: unknown): ResumptionChannelCounts {
	if (typeof value !== "object" || value === null) return {};
	return Object.fromEntries(
		Object.entries(value).filter((entry): entry is [string, number] => Number.isInteger(entry[1]) && entry[1] > 0),
	);
}

function parseStrings(value: unknown): readonly string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function parseCache(value: unknown): GoalCacheWarmMetrics | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const cachedTokens = Reflect.get(value, "cachedTokens");
	if (typeof cachedTokens !== "number" || !Number.isFinite(cachedTokens)) return undefined;
	const ttlSeconds = Reflect.get(value, "ttlSeconds");
	const estimatedSavedUsd = Reflect.get(value, "estimatedSavedUsd");
	const cacheLifetime = Reflect.get(value, "cacheLifetime");
	return {
		cachedTokens,
		...(cacheLifetime === "best-effort" ? { cacheLifetime } : {}),
		...(typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds) ? { ttlSeconds } : {}),
		...(typeof estimatedSavedUsd === "number" && Number.isFinite(estimatedSavedUsd) ? { estimatedSavedUsd } : {}),
	};
}
