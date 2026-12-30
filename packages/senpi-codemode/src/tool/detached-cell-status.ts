import { SENPI_CODEMODE_WAKE_SOURCE, type WakeSourceState } from "../extension/wake-source-state.ts";
import type { EvalDetachedCellStatusEntry } from "./detached-cell-manager.ts";
import { queuedBehindCell } from "./detached-cell-snapshot.ts";
import type { ManagedCell } from "./managed-cell.ts";

export interface LiveDetachedCell {
	/** The preflight check found a possible file write. */
	readonly mayWrite?: boolean;
	readonly cellId: string;
	readonly startedAtMs: number;
	readonly input: { readonly language: EvalDetachedCellStatusEntry["language"]; readonly summary?: string };
}

export function detachedStatusEntries(liveCells: readonly ManagedCell[]): EvalDetachedCellStatusEntry[] {
	return liveCells.map((cell) => ({
		cellId: cell.cellId,
		language: cell.input.language,
		startedAtMs: cell.runStartedAtMs ?? cell.startedAtMs,
		...(cell.state === "queued" ? { queuedBehind: queuedBehindCell(cell) } : {}),
		...(cell.input.summary === undefined ? {} : { summary: cell.input.summary }),
	}));
}

export function detachedWakeSourceState(liveCells: readonly LiveDetachedCell[]): WakeSourceState {
	return {
		source: SENPI_CODEMODE_WAKE_SOURCE,
		activeCount: liveCells.length,
		items: liveCells.map((cell) => ({
			id: cell.cellId,
			description:
				cell.input.summary === undefined || cell.input.summary.length === 0 ? cell.cellId : cell.input.summary,
			startedAtMs: cell.startedAtMs,
			mayWrite: cell.mayWrite === true,
		})),
	};
}
