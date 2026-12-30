/**
 * Turn starts that wait on an extension's `input` or `before_agent_start` handler (senpi#9479). An interrupt ends them
 * at once, and a peer's delivery ends one whose handler was reported as stalled. An ended start never runs without its
 * handler: its sender gets an error, and nothing of it reaches the transcript.
 */

/** A start other input can join; what joined runs once the start ended without a turn. */
export interface JoinableStart {
	started?: boolean;
	joined?: boolean;
}

export type StartEnder = "interrupt" | "peer_delivery";

export interface HeldStart {
	readonly stage: "input" | "before_agent_start";
	readonly cancel: AbortController;
	readonly claim: JoinableStart | undefined;
	/** Lets the deliveries go that this input held back. */
	readonly endInputHold?: () => void;
	readonly since: number;
}

export class HeldStartEndedError extends Error {
	constructor(by: StartEnder) {
		super(
			by === "interrupt"
				? "The message was not sent: it was interrupted while an extension was still handling it."
				: "The message was not sent: an extension did not finish handling it, and another message was waiting.",
		);
		this.name = "AbortError";
	}
}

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

	/**
	 * `stalledExtension` names the extension whose handler was reported as stalled; a peer ends no other start.
	 * `runJoined`: false leaves the input that joined in the queue.
	 */
	end(
		by: StartEnder,
		runJoined: boolean,
		stalledExtension: (owner: AbortSignal) => string | undefined,
	): EndedHeldStarts {
		const ended: { start: HeldStart; extensionPath: string | undefined }[] = [];
		let runsJoined = false;
		for (const start of [...this.starts]) {
			const extensionPath = stalledExtension(start.cancel.signal);
			if (by === "peer_delivery" && extensionPath === undefined) continue;
			this.starts.delete(start);
			if (start.claim?.joined === true) {
				if (runJoined) runsJoined = true;
				else start.claim.joined = false;
			}
			start.cancel.abort(new HeldStartEndedError(by));
			start.endInputHold?.();
			ended.push({ start, extensionPath });
		}
		return { ended, runsJoined };
	}
}
