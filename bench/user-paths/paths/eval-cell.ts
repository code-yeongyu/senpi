import { callTurns, type ScriptedCall, timeCalls, turnEnds } from "../call-turn.ts";
import { BenchError } from "../errors.ts";
import type { CellRun, Measurement, PathDefinition, Sample } from "../path.ts";

/** Ten different cells: omo's loop guard adds a warning to a run of near-identical calls. */
const CELLS = [
	["7919 * 6", "47514"],
	['[..."user path"].length', "9"],
	["Math.max(12, 4051, 88)", "4051"],
	['parseInt("ff3", 16)', "4083"],
	["Date.UTC(1970, 0, 2)", "86400000"],
	['"bench".charCodeAt(0)', "98"],
	["[5, 6, 7].reduce((sum, n) => sum + n, 1000)", "1018"],
	["JSON.stringify({ cell: true }).length", "13"],
	['new Set("mississippi").size', "4"],
	["2 ** 20 - 1", "1048575"],
] as const;

const CALLS = CELLS.map(([code, result], index): ScriptedCall => ({
	call: { id: `cell-${index}`, name: "eval", args: { language: "js", summary: `Evaluate ${code}`, code } },
	result,
}));

function runOf(cells: readonly CellRun[], callId: string): number {
	const cell = cells.find((candidate) => candidate.callId === callId);
	if (cell === undefined) throw new BenchError(`omo recorded no run time for ${callId}`);
	return cell.wallMs;
}

async function runCells(sample: Sample): Promise<Measurement> {
	const omo = sample.open();
	const { from, roundTripMs } = await timeCalls(omo, CALLS);
	const cells = sample.cellRuns();
	const cellRunMs = CALLS.map(({ call }) => runOf(cells, call.id));
	const aroundCellMs = roundTripMs.map((ms, index) => ms - (cellRunMs[index] ?? 0));
	const measured = omo.measure(from, aroundCellMs, { roundTripMs, cellRunMs });
	await turnEnds(omo);
	return measured;
}

export const path: PathDefinition = {
	id: "eval-cell",
	rank: 9,
	ranked: "Eval cell",
	action:
		"Run one one-line JavaScript cell of a 10-cell turn: last byte of the answer with the cell sent until the fake server has received the request with its result (roundTripMs), minus the run time omo recorded for the cell (wallMs)",
	run: (session) => session.sample({ variant: "one-line-js", turns: callTurns(CALLS) }, runCells),
};
