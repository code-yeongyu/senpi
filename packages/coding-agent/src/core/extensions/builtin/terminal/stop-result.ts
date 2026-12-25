import type { TerminalRuntimeSession } from "./runtime-session.ts";
import { KILLED_SESSION_EXIT_GRACE_MS } from "./shared.ts";

/**
 * What is known about a session after it was stopped. `warning` is the sentence every report of that stop shows, so a
 * caller switches on `kind` and says it instead of calling the stop a success (senpi#9454).
 */
export type StoppedSession =
	| { readonly kind: "ended" }
	/** There was nothing to stop: its shell could not be started, or senpi cannot tell whether it was. */
	| { readonly kind: "start_error"; readonly message: string }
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
	if (runtime.programsMayRemain === undefined) {
		const error = runtime.exitResult?.error;
		return error === undefined ? { kind: "ended" } : { kind: "start_error", message: error.message };
	}
	return {
		kind: "programs_may_remain",
		warning: `Programs it started may still be running: its shell (process id ${runtime.session.pid}) ${shell}, but senpi could not look for the programs that shell started, or could not end them (${runtime.programsMayRemain}). The command was: ${runtime.requestedCommand}`,
	};
}

/** Whether what a stop found out about the session's programs still has to be waited for (Windows pipe fallback only). */
export function looksForPrograms(runtime: TerminalRuntimeSession): boolean {
	return runtime.session.stopLookupMs !== undefined;
}

/** What a report of a stop has to say about what is left of the session; undefined when nothing is. */
export function stopWarning(stopped: TerminalStopResult): string | undefined {
	switch (stopped.kind) {
		case "ended":
		case "start_error":
		case "not_found":
			return undefined;
		case "programs_may_remain":
		case "still_running":
			return stopped.warning;
	}
}

/** A stop can end the shell before it knows about its programs. A session that ended by itself was not stopped. */
function stopStillLooks(runtime: TerminalRuntimeSession): boolean {
	return runtime.exitResult?.cancelled === true && looksForPrograms(runtime);
}

/** For a stop that did not go through the manager (a timeout, an abort): waits up to `graceMs` for what it found out. */
export async function settledSession(runtime: TerminalRuntimeSession, graceMs: number): Promise<StoppedSession> {
	if (stopStillLooks(runtime)) await runtime.session.settlePrograms(graceMs);
	return stoppedSession(runtime);
}

/** For an exit listener: reports how the session ended, at once unless its stop still looks for its programs. */
export function whenStopKnown(runtime: TerminalRuntimeSession, report: (outcome: StoppedSession) => void): void {
	if (stopStillLooks(runtime)) void settledSession(runtime, KILLED_SESSION_EXIT_GRACE_MS).then(report);
	else report(stoppedSession(runtime));
}
