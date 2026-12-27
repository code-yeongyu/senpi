import type { Summary } from "./report.ts";

export interface TurnMetric {
	readonly turn: number;
	readonly metric: string;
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

/** The timed metrics a row is judged on: wallMs for an ordinary row, else each turn and its settle. */
export function timedMetrics(metrics: Readonly<Record<string, Summary>>): readonly string[] {
	const turns = turnMetrics(metrics);
	if (turns.length === 0) return metrics.wallMs === undefined ? [] : ["wallMs"];
	const settles = settleMetrics(metrics);
	const judged: string[] = [];
	const placed = new Set<number>();
	for (const turn of turns) {
		judged.push(turn.metric);
		const settle = settles.find((candidate) => candidate.turn === turn.turn);
		if (settle !== undefined) {
			judged.push(settle.metric);
			placed.add(turn.turn);
		}
	}
	for (const settle of settles) if (!placed.has(settle.turn)) judged.push(settle.metric);
	return judged;
}
