import { annotateShellTrust } from "../../../../engine-trust/shell-trust.ts";
import type { ExtensionContext } from "../../types.ts";
import type { TerminalBackgroundAgeEvent } from "../monitor-state-event.ts";
import { withTerminalContext } from "./context-lifetime.ts";
import { sanitizeTerminalOutput } from "./output-format.ts";
import type { NotifyMode } from "./settings.ts";
import type { TerminalExitView } from "./tools/context.ts";
import { describeExitInFull } from "./tools/spawn.ts";

/** Modes that never wake the agent: one-shot, non-interactive runs. */
export const NON_INTERACTIVE_MODES = new Set(["print", "json"]);
export const TERMINAL_NOTIFICATION_CUSTOM_TYPE = "senpi-terminal:notification";

export interface TerminalNotifierDeps {
	/** Deliver a model-visible notification without rendering synthetic user input. */
	readonly sendMessage: (
		message: { customType: string; content: string; display: boolean; details?: unknown },
		options: { triggerTurn: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	) => void;
	readonly getContext: () => ExtensionContext | undefined;
	readonly getMode: () => NotifyMode;
	/** On a hand (`pi.isLoopRemote()`), the loop that receives a notice applies the session guards, not this side. */
	readonly loopRemote?: () => boolean;
}

/** Max chars of sanitized final output embedded in a completion notification. */
export const NOTICE_TAIL_MAX_CHARS = 2000;

export interface TerminalNotificationDelivery {
	readonly send: (
		content: string,
		options?: {
			/** Hold the notice for the next turn a person starts. */
			readonly nextTurn?: boolean;
			/** `false` records the notice in the history now, so any later turn carries it, and starts no turn for it. */
			readonly startTurn?: boolean;
			readonly details?: unknown;
		},
	) => void;
}

/** Shared terminal-notification guard and notify-mode mapping. */
export function getTerminalNotificationDelivery(
	deps: TerminalNotifierDeps,
	customType = TERMINAL_NOTIFICATION_CUSTOM_TYPE,
): TerminalNotificationDelivery | undefined {
	const mode = deps.getMode();
	if (mode === "off") return undefined;
	if (deps.loopRemote?.() !== true) {
		const ctx = deps.getContext();
		if (!ctx || NON_INTERACTIVE_MODES.has(ctx.mode) || !ctx.model) return undefined;
	}
	return {
		send: (content, options) =>
			deps.sendMessage(
				{
					customType,
					content,
					display: false,
					...(options?.details === undefined ? {} : { details: options.details }),
				},
				options?.nextTurn === true
					? { triggerTurn: false, deliverAs: "nextTurn" }
					: options?.startTurn === false
						? { triggerTurn: false }
						: { triggerTurn: true, deliverAs: mode === "wake" ? "steer" : "followUp" },
			),
	};
}

function minutes(count: number): string {
	return `${count} minute${count === 1 ? "" : "s"}`;
}

function killCall(id: string): string {
	return `kill_bash({ bash_id: "${id}" })`;
}

/** One plain sentence (or two) for the TUI and the model: which session, how old, and how it stops. */
export function describeBackgroundAge(event: TerminalBackgroundAgeEvent): string {
	const label =
		event.command === undefined || event.command === event.description
			? event.description
			: `${event.description}: ${event.command}`;
	const session = `Background terminal session ${event.id} (${label})`;
	if (event.kind === "reaped") {
		const warning = event.programsWarning === undefined ? "" : ` ${event.programsWarning}`;
		return `${session} was stopped automatically after ${minutes(event.autoReapMinutes ?? event.ageMinutes)} (auto-reap).${warning}`;
	}
	if (event.kind === "reap_failed") {
		return `${session} is still running: auto-reap at ${minutes(event.autoReapMinutes ?? event.ageMinutes)} failed (${event.reason ?? "unknown reason"}) and will not retry; stop it with ${killCall(event.id)} if it is no longer needed.`;
	}
	const reap =
		event.autoReapMinutes === null
			? "Nothing stops it automatically"
			: `Auto-reap stops it at ${minutes(event.autoReapMinutes)}`;
	return `${session} has been running for ${minutes(event.ageMinutes)}. ${reap}; stop it now with ${killCall(event.id)} if it is no longer needed.`;
}

function buildNotice(id: string, runtime: TerminalExitView, trustText: string | undefined): string {
	const reaped = runtime.autoReapedAfterMinutes;
	const reapText =
		reaped === undefined
			? ""
			: ` It was stopped automatically after ${minutes(reaped)} (auto-reap: the auto_reap_minutes parameter or the terminal.backgroundAutoReapMinutes setting).`;
	const warningText = runtime.programsWarning === undefined ? "" : ` ${runtime.programsWarning}`;
	const status = describeExitInFull(runtime);
	const tail = sanitizeTerminalOutput(runtime.fullOutput()).trimEnd();
	let tailSection = "";
	if (tail.length > 0) {
		const truncated = tail.length > NOTICE_TAIL_MAX_CHARS;
		const shown = truncated ? tail.slice(tail.length - NOTICE_TAIL_MAX_CHARS) : tail;
		const note = truncated
			? `\n[Final output truncated to the last ${NOTICE_TAIL_MAX_CHARS} chars; the full history is still peekable.]`
			: "";
		tailSection = `\nFinal output:\n${shown}${note}`;
	}
	const trustSection = trustText === undefined ? "" : `\n${trustText}`;
	const interrupted = runtime.stoppedByInterrupt;
	const ended =
		interrupted === undefined
			? `finished: ${status}.`
			: interrupted.turnId === undefined
				? `was stopped by a background stop (${status}).`
				: `was stopped when turn ${interrupted.turnId} was interrupted (${status}).`;
	return `<system-reminder>Background terminal session ${id} ${ended}${reapText}${warningText}${tailSection}${trustSection}</system-reminder>`;
}

/**
 * Notifies an interactive agent once when a background session completes.
 *
 * Guards (todo 23): never wakes in one-shot `-p`/`--print`/`--mode json` runs; never wakes
 * without an active model (would spin an auth-less turn); `notify:"off"` suppresses entirely;
 * each session id fires at most once. `wake` steers immediately; `next-turn` queues a follow-up.
 */
export class TerminalNotifier {
	private readonly notified = new Set<string>();
	private readonly deps: TerminalNotifierDeps;
	private retired = false;

	constructor(deps: TerminalNotifierDeps) {
		this.deps = deps;
	}

	/** Without `startTurn` the notice waits for the next turn a person starts. */
	notifyCompletion(id: string, runtime: TerminalExitView, startTurn = true): void {
		if (this.retired || this.notified.has(id)) return;
		withTerminalContext(
			() => this.deliverCompletion(id, runtime, startTurn),
			() => this.retire(),
		);
	}

	/** A still-running session's age notice (senpi#6201), delivered like a completion notice unless `startTurn` is false. */
	notifyAge(event: TerminalBackgroundAgeEvent, startTurn: boolean): void {
		if (this.retired || this.notified.has(event.id)) return;
		withTerminalContext(
			() =>
				getTerminalNotificationDelivery(this.deps)?.send(
					`<system-reminder>${describeBackgroundAge(event)}</system-reminder>`,
					{ startTurn, details: { backgroundAge: event } },
				),
			() => this.retire(),
		);
	}

	/** Starts the turn that carries age notices already in the history, without repeating them. */
	wakeForRecordedAges(ids: readonly string[]): void {
		if (this.retired) return;
		withTerminalContext(
			() =>
				getTerminalNotificationDelivery(this.deps)?.send(
					`<system-reminder>Still running in the background: ${ids.join(", ")} (see the notice above). No monitor or goal timer is left to wake this session.</system-reminder>`,
				),
			() => this.retire(),
		);
	}

	/**
	 * What a command aborted with its turn may have left running. The agent answers that call itself, before bash can, so
	 * the next turn reads it here; it starts no turn, because the person just stopped one.
	 */
	notifyAborted(id: string, warning: string): void {
		if (this.retired) return;
		withTerminalContext(
			() =>
				getTerminalNotificationDelivery(this.deps)?.send(
					`<system-reminder>The bash command in terminal session ${id} was aborted. ${warning}</system-reminder>`,
					{ nextTurn: true },
				),
			() => this.retire(),
		);
	}

	private retire(): void {
		this.retired = true;
		this.notified.clear();
	}

	private deliverCompletion(id: string, runtime: TerminalExitView, startTurn: boolean): void {
		const delivery = getTerminalNotificationDelivery(this.deps);
		if (!delivery) return;

		this.notified.add(id);
		const annotation = annotateShellTrust({
			exitCode: runtime.exitResult?.exitCode ?? null,
			output: runtime.fullOutput(),
		});
		delivery.send(buildNotice(id, runtime, annotation?.text), {
			...(startTurn && runtime.stoppedByInterrupt === undefined ? {} : { nextTurn: true }),
			...(annotation === undefined ? {} : { details: { trust: annotation.trust } }),
		});
	}
}
