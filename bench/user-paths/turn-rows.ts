import type { Summary } from "./report.ts";

export const ORDINARY_SETTLE_METRIC = "settleOrdinaryMs";
/** Turns whose settle is averaged into the ordinary-turn row; turns 1 and 4 keep their own rows. */
export const ORDINARY_SETTLE_TURNS = [2, 3, 5, 6] as const;

export interface TurnMetric {
	readonly turn: number;
	readonly metric: string;
	readonly summary: Summary;
}

export interface SettleRowMetric {
	readonly metric: string;
	readonly label: string;
	readonly summary: Summary;
}

function numberedMetrics(metrics: Readonly<Record<string, Summary>>, pattern: RegExp): readonly TurnMetric[] {
	const found: TurnMetric[] = [];
	for (const [metric, summary] of Object.entries(metrics)) {
		const match = pattern.exec(metric);
		if (match !== null) found.push({ turn: Number(match[1]), metric, summary });
	}
	return found.sort((a, b) => a.turn - b.turn);
}

/** The per-turn metrics (turn1Ms, turn2Ms, ...) of a variant in turn order; empty when it has none. */
export function turnMetrics(metrics: Readonly<Record<string, Summary>>): readonly TurnMetric[] {
	return numberedMetrics(metrics, /^turn(\d+)Ms$/);
}

/** The per-turn settle metrics (settle1Ms, settle2Ms, ...): the end of the answer until omo is idle. */
export function settleMetrics(metrics: Readonly<Record<string, Summary>>): readonly TurnMetric[] {
	return numberedMetrics(metrics, /^settle(\d+)Ms$/);
}

/** The mean settle of the ordinary turns 2, 3, 5 and 6 of one session sample. */
export function ordinarySettleOf(settles: readonly number[]): number {
	let total = 0;
	for (const turn of ORDINARY_SETTLE_TURNS) {
		const value = settles[turn - 1];
		if (value === undefined) throw new Error(`missing settle for turn ${turn}`);
		total += value;
	}
	return total / ORDINARY_SETTLE_TURNS.length;
}

/** Settle rows judged on time: turn 1, turn 4 and the ordinary-turn mean (turns 2, 3, 5 and 6). */
export function judgedSettleRows(metrics: Readonly<Record<string, Summary>>): readonly SettleRowMetric[] {
	const rows = settleMetrics(metrics)
		.filter((settle) => settle.turn === 1 || settle.turn === 4)
		.map((settle): SettleRowMetric => ({
			metric: settle.metric,
			label: `turn ${settle.turn} settle`,
			summary: settle.summary,
		}));
	const ordinary = metrics[ORDINARY_SETTLE_METRIC];
	if (ordinary !== undefined) {
		rows.push({ metric: ORDINARY_SETTLE_METRIC, label: "settle, ordinary turn", summary: ordinary });
	}
	return rows;
}

/** The timed metrics a row is judged on: wallMs for an ordinary row, else each turn and the judged settles. */
export function timedMetrics(metrics: Readonly<Record<string, Summary>>): readonly string[] {
	const turns = turnMetrics(metrics);
	if (turns.length === 0) return metrics.wallMs === undefined ? [] : ["wallMs"];
	return [...turns.map((turn) => turn.metric), ...judgedSettleRows(metrics).map((row) => row.metric)];
}
