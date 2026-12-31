/**
 * Turn starts that wait on an extension's `input` or `before_agent_start` handler (senpi#9479). An interrupt ends them
 * at once, and a peer's delivery ends one whose handler was reported as stalled. An ended start never runs without its
 * handler: its sender gets an error, and nothing of it reaches the transcript. After a Stop the input waits for resume.
 */

/** A start other input can join; what joined runs once the start ended without a turn. */
export interface JoinableStart {
	started?: boolean;
	joined?: boolean;
}

/** A person's Stop keeps the input for `/resume`; the others refuse it to its sender. */
export type StartEnder = "interrupt" | "stop" | "peer_delivery";

export interface HeldStart {
	readonly stage: "input" | "before_agent_start";
	readonly cancel: AbortController;
	readonly claim?: JoinableStart | undefined;
	/** At once, not when the ended start unwinds: whoever ends it reads the session's state right after. */
	readonly onEnded?: () => void;
	readonly since: number;
}

export class HeldStartEndedError extends Error {
	readonly by: StartEnder;

	constructor(by: StartEnder) {
		super(
			by === "peer_delivery"
				? "The message was not sent: an extension did not finish handling it, and another message was waiting."
				: "The message was not sent: it was interrupted while an extension was still handling it.",
		);
		this.name = "AbortError";
		this.by = by;
	}
}

/** Whether a Stop ended the start of `signal`: its input is kept, not refused (senpi#3811). */
export const endedByStop = (signal: AbortSignal): boolean =>
	signal.reason instanceof HeldStartEndedError && signal.reason.by === "stop";

export interface EndedHeldStarts {
	readonly ended: readonly { readonly start: HeldStart; readonly extensionPath: string | undefined }[];
	/** Input that joined one of them runs now. */
	readonly runsJoined: boolean;
}

export class HeldStarts {
	private readonly starts = new Set<HeldStart>();

	/** Registers a start for as long as its handlers run; the returned function takes it out again. */
	hold(start: Omit<HeldStart, "since">): () => void {
		const held = { ...start, since: Date.now() };
		this.starts.add(held);
		return () => this.starts.delete(held);
	}

	/** A peer ends only a start whose handler was reported as stalled. `runJoined`: false leaves what joined in the queue. */
	end(
		by: StartEnder,
		runJoined: boolean,
		holderOf: (
			owner: AbortSignal,
		) => { readonly extensionPath: string | undefined; readonly stalled: boolean } | undefined,
	): EndedHeldStarts {
		const ended: { start: HeldStart; extensionPath: string | undefined }[] = [];
		let runsJoined = false;
		for (const start of [...this.starts]) {
			const holder = holderOf(start.cancel.signal);
			if (by === "peer_delivery" && holder?.stalled !== true) continue;
			this.starts.delete(start);
			if (start.claim?.joined === true) {
				if (runJoined) runsJoined = true;
				else start.claim.joined = false;
			}
			start.cancel.abort(new HeldStartEndedError(by));
			start.onEnded?.();
			ended.push({ start, extensionPath: holder?.extensionPath });
		}
		return { ended, runsJoined };
	}
}
