/**
 * A session that runs on in the background (`run_in_background`, or a foreground command that auto-detached) is
 * announced to the host and, only when opted into (senpi#6201), stopped at a configured age. The reap runs here, where
 * the session's process group lives (this process, or the tool child), through `manager.stop`: the same TERM-then-KILL
 * stop `kill_bash` uses. Its one timer is unref'd and cleared when the session exits; with no opt-in none is armed.
 * A reap counts only when that stop resolved and the session really exited; a stop that rejects or leaves the session
 * running is reported once (`onBackgroundReapFailed`) and never retried, and the session keeps running. A reap that ended
 * the shell but maybe not its programs counts, and the exit report carries that warning.
 */
import { getAgentDir } from "../../../../../config.ts";
import { createSessionLogger } from "../../../../session-log.ts";
import type { TerminalRuntimeSession } from "../runtime-session.ts";
import { KILLED_SESSION_EXIT_GRACE_MS } from "../shared.ts";
import {
	looksForPrograms,
	settledSession,
	type StoppedSession,
	stoppedSession,
	type TerminalStopResult,
} from "../stop-result.ts";
import type { TerminalExitView, TerminalToolContext } from "./context.ts";

const MINUTE_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;

/** The call's `auto_reap_minutes` wins over the setting; a whole number of minutes >= 1 reaps, 0 or less turns it off. */
function resolveAutoReapMinutes(requested: number | undefined, configured: number | undefined): number | undefined {
	const value = requested ?? configured;
	if (value === undefined || !Number.isFinite(value)) return undefined;
	const minutes = Math.trunc(value);
	return minutes >= 1 ? minutes : undefined;
}

export interface BackgroundSessionStart {
	readonly description: string;
	readonly command: string;
	readonly startedAtMs: number;
	readonly autoReapMinutes: number | undefined;
}

export function backgroundStart(
	input: { readonly command: string; readonly description?: string; readonly auto_reap_minutes?: number },
	configuredMinutes: number | undefined,
	startedAtMs: number,
): BackgroundSessionStart {
	return {
		description: input.description ?? input.command,
		command: input.command,
		startedAtMs,
		autoReapMinutes: resolveAutoReapMinutes(input.auto_reap_minutes, configuredMinutes),
	};
}

function exitView(
	runtime: TerminalRuntimeSession,
	outcome: StoppedSession,
	reapedAfterMinutes: number | undefined,
): TerminalExitView {
	return {
		exitResult: runtime.exitResult,
		...(reapedAfterMinutes === undefined ? {} : { autoReapedAfterMinutes: reapedAfterMinutes }),
		programsWarning: outcome.kind === "ended" ? undefined : outcome.warning,
		fullOutput: () => runtime.fullOutput(),
	};
}

/** Why a reap's stop did not end the session; undefined when it did. */
function reapFailure(id: string, stopped: TerminalStopResult): string | undefined {
	switch (stopped.kind) {
		case "ended":
		case "programs_may_remain":
			return undefined;
		case "not_found":
			return `the terminal manager has no session ${id} to stop`;
		case "still_running":
			return "the session was still running after the stop (TERM, then KILL)";
	}
}

export function trackBackgroundSession(
	ctx: TerminalToolContext,
	id: string,
	runtime: TerminalRuntimeSession,
	start: BackgroundSessionStart,
): void {
	ctx.onBackgroundStart?.(id, start.description, start.startedAtMs, start.command, start.autoReapMinutes);
	const minutes = start.autoReapMinutes;
	let reapedAfterMinutes: number | undefined;
	/** The one reap attempt; the session's exit report waits for it, since the stop's own exit fires before it resolves. */
	let reaping: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const reap = async (age: number): Promise<void> => {
		const failure = await ctx.manager.stop(id).then(
			(stopped) => reapFailure(id, stopped),
			(error: unknown) => (error instanceof Error ? error.message : String(error)),
		);
		if (failure === undefined) {
			reapedAfterMinutes = age;
			return;
		}
		const logger = ctx.sessionLogger ?? createSessionLogger(getAgentDir());
		logger.warn("bash_auto_reap_failed", { bash_id: id, autoReapMinutes: age, error: failure });
		if (!runtime.exited) ctx.onBackgroundReapFailed?.(id, age, failure);
	};
	const arm = (deadlineMs: number): void => {
		timer = setTimeout(
			() => {
				timer = undefined;
				if (runtime.exited || minutes === undefined) return;
				if (Date.now() < deadlineMs) {
					arm(deadlineMs);
					return;
				}
				// Recorded before the stop starts: the exit it causes can fire from inside `stop` itself.
				reaping = Promise.resolve().then(() => reap(minutes));
			},
			Math.min(Math.max(0, deadlineMs - Date.now()), MAX_TIMER_MS),
		);
		timer.unref?.();
	};
	if (minutes !== undefined && !runtime.exited) arm(start.startedAtMs + minutes * MINUTE_MS);
	if (minutes === undefined && !ctx.onBackgroundExit) return;
	runtime.session.onExit(() => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		const report = (outcome: StoppedSession): void =>
			ctx.onBackgroundExit?.(id, exitView(runtime, outcome, reapedAfterMinutes));
		if (reaping !== undefined) void reaping.then(() => report(stoppedSession(runtime)));
		// A stop (a kill or the command's own timeout) can end the shell before it knows about the programs. A session
		// that ended by itself was not stopped, so there is nothing to wait for or to warn about.
		else if (runtime.exitResult?.cancelled && looksForPrograms(runtime))
			void settledSession(runtime, KILLED_SESSION_EXIT_GRACE_MS).then(report);
		else report(stoppedSession(runtime));
	});
}
