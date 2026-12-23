import { gaugeGlyphs } from "../../../../utils/gauge.ts";
import type { ResumptionChannelCounts } from "./monitor-continuation-types.ts";

export type GoalWaitKind = "monitor" | "userGrace" | "providerRetry";

export interface GoalWaitLabelInput {
	readonly kind: GoalWaitKind;
	readonly remainingMs: number;
	readonly totalMs: number;
	readonly channelCounts: ResumptionChannelCounts;
}

/** Sources with their own line on screen: the footer's `watching` status and the rows below the prompt. */
const SHOWN_ELSEWHERE: readonly string[] = ["terminal-monitors", "goal-monitor", "senpi-task", "omo-dag"];
const SOURCE_ORDER = ["senpi-codemode", "terminal-background-sessions"] as const;

function elapsedRatioOf(remainingMs: number, totalMs: number): number {
	if (totalMs <= 0) return 1;
	return (totalMs - Math.max(0, remainingMs)) / totalMs;
}

function sourceSortIndex(source: string): number {
	const index = SOURCE_ORDER.indexOf(source as (typeof SOURCE_ORDER)[number]);
	return index < 0 ? SOURCE_ORDER.length : index;
}

function formatSourceCount(source: string, count: number): string {
	switch (source) {
		case "senpi-codemode":
			return count === 1 ? "1 eval" : `${count} evals`;
		case "terminal-background-sessions":
			return count === 1 ? "1 bash" : `${count} bash sessions`;
		default: {
			const label = source.replaceAll("-", " ");
			return count === 1 ? `1 ${label}` : `${count} ${label} channels`;
		}
	}
}

/** The live work that no other part of the screen shows, e.g. `1 bash`. */
export function hiddenWork(channelCounts: ResumptionChannelCounts): string[] {
	return Object.entries(channelCounts)
		.filter(([source, count]) => count > 0 && !SHOWN_ELSEWHERE.includes(source))
		.sort(([left], [right]) => sourceSortIndex(left) - sourceSortIndex(right) || left.localeCompare(right))
		.map(([source, count]) => formatSourceCount(source, count));
}

/** Minutes and seconds, e.g. `3:01` or `48:02`; only the seconds are padded. */
function formatCountdown(ms: number): string {
	const seconds = Math.round(Math.max(0, ms) / 1000);
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function formatGoalWaitLabel(input: GoalWaitLabelInput): string {
	const bar = gaugeGlyphs(elapsedRatioOf(input.remainingMs, input.totalMs));
	const remaining = formatCountdown(input.remainingMs);
	switch (input.kind) {
		case "monitor":
			return [`${bar} goal continues in ${remaining}`, ...hiddenWork(input.channelCounts)].join(" \u00b7 ");
		case "providerRetry":
			return `${bar} provider unavailable \u00b7 goal retries in ${remaining}`;
		case "userGrace":
			return `${bar} goal resumes in ${remaining}`;
	}
}
