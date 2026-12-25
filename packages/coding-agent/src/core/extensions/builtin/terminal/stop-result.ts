import type { TerminalRuntimeSession } from "./runtime-session.ts";

/**
 * What is known about a session after it was stopped. `warning` is the sentence every report of that stop shows, so a
 * caller switches on `kind` and says it instead of calling the stop a success (senpi#9454).
 */
export type StoppedSession =
	| { readonly kind: "ended" }
	/** Its shell ended, but senpi could not account for the programs it started (Windows pipe fallback only). */
	| { readonly kind: "programs_may_remain"; readonly warning: string }
	| { readonly kind: "still_running"; readonly warning: string };

export type TerminalStopResult = StoppedSession | { readonly kind: "not_found" };

/** Read once the stop is over. The model looks for the programs itself; senpi does not know which ones they are. */
export function stoppedSession(
	runtime: TerminalRuntimeSession,
	shell: "was ended" | "had already ended" = "was ended",
): StoppedSession {
	if (!runtime.exited)
		return {
			kind: "still_running",
			warning: `its shell (process id ${runtime.session.pid}) did not report an exit after a forced stop.`,
		};
	if (runtime.programsMayRemain === undefined) return { kind: "ended" };
	return {
		kind: "programs_may_remain",
		warning: `Programs it started may still be running: its shell (process id ${runtime.session.pid}) ${shell}, but senpi could not look for the programs that shell started, or could not end them (${runtime.programsMayRemain}). The command was: ${runtime.requestedCommand}`,
	};
}

/** Whether what a stop found out about the session's programs still has to be waited for (Windows pipe fallback only). */
export function looksForPrograms(runtime: TerminalRuntimeSession): boolean {
	return runtime.session.stopLookupMs !== undefined;
}

/** For a stop that did not go through the manager, such as a timeout: waits up to `graceMs` for what it found out. */
export async function settledSession(runtime: TerminalRuntimeSession, graceMs: number): Promise<StoppedSession> {
	if (runtime.exited && looksForPrograms(runtime)) await runtime.session.settlePrograms(graceMs);
	return stoppedSession(runtime);
}
