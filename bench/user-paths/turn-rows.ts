import type { Summary } from "./report.ts";

export interface TurnMetric {
	readonly turn: number;
	readonly metric: string;
	readonly summary: Summary;
}

/** The per-turn metrics (turn1Ms, turn2Ms, ...) of a variant in turn order; empty when it has none. */
export function turnMetrics(metrics: Readonly<Record<string, Summary>>): readonly TurnMetric[] {
	const turns: TurnMetric[] = [];
	for (const [metric, summary] of Object.entries(metrics)) {
		const match = /^turn(\d+)Ms$/.exec(metric);
		if (match !== null) turns.push({ turn: Number(match[1]), metric, summary });
	}
	return turns.sort((a, b) => a.turn - b.turn);
}

/** The timed metrics a row is judged on: wallMs for an ordinary row, else each turn. */
export function timedMetrics(metrics: Readonly<Record<string, Summary>>): readonly string[] {
	const turns = turnMetrics(metrics);
	return turns.length > 0 ? turns.map((turn) => turn.metric) : metrics.wallMs === undefined ? [] : ["wallMs"];
}
