/** What can keep a session from starting a turn although no run is active. */
export type IdleHoldKind =
	| "prompt_start"
	| "kept_run"
	| "custom_message"
	| "user_message"
	| "model_change"
	| "original_check"
	| "compaction"
	| "continuation"
	| "extension_binding"
	| "reload"
	| "tree_navigation";

export interface IdleHoldReport {
	readonly kind: IdleHoldKind;
	/** The step the holder was waiting in, for a holder that names its steps. */
	readonly stage?: string;
	readonly ageMs: number;
}

export interface IdleHold {
	at(stage: string): void;
	/** Idempotent. */
	end(): void;
}

export interface IdleHoldWatchPort {
	readonly limitMs: number;
	readonly runActive: () => boolean;
	readonly report: (hold: IdleHoldReport) => void;
}

interface OpenHold {
	readonly kind: IdleHoldKind;
	readonly since: number;
	stage?: string;
	reported?: boolean;
}

/**
 * Names what still holds a session once no run is active (senpi#9470): such a session queues every input and looks
 * busy, and nothing else says why. Each holder is reported once, when it is `limitMs` old. A holder kept by a running
 * turn is expected, so the timer runs only while no run is active: a new hold and `runSettled` start it.
 */
export class IdleHoldWatch {
	private readonly open = new Set<OpenHold>();
	private readonly port: IdleHoldWatchPort;
	private timer: ReturnType<typeof setTimeout> | undefined;

	constructor(port: IdleHoldWatchPort) {
		this.port = port;
	}

	begin(kind: IdleHoldKind): IdleHold {
		const hold: OpenHold = { kind, since: Date.now() };
		this.open.add(hold);
		this.arm();
		return {
			at: (stage) => {
				hold.stage = stage;
			},
			end: () => {
				if (this.open.delete(hold) && this.open.size === 0) this.stop();
			},
		};
	}

	runSettled(): void {
		this.arm();
	}

	stop(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	private arm(): void {
		const { limitMs } = this.port;
		if (this.timer !== undefined || this.port.runActive()) return;
		const waiting = [...this.open].filter((hold) => hold.reported !== true);
		if (waiting.length === 0) return;
		const oldest = Math.min(...waiting.map((hold) => hold.since));
		this.timer = setTimeout(() => this.check(), Math.max(0, oldest + limitMs - Date.now()));
		this.timer.unref?.();
	}

	private check(): void {
		this.timer = undefined;
		if (this.port.runActive()) return;
		const now = Date.now();
		for (const hold of this.open) {
			const ageMs = now - hold.since;
			if (hold.reported === true || ageMs < this.port.limitMs) continue;
			hold.reported = true;
			this.port.report({ kind: hold.kind, ageMs, ...(hold.stage === undefined ? {} : { stage: hold.stage }) });
		}
		this.arm();
	}
}
