/**
 * Host budget for extension event handlers (senpi#3650). Past `warnMs` the host reports a handler as stalled; at
 * `timeoutMs`, or when the turn deadline releases the turn it belongs to, the host stops waiting on it and moves on
 * (the handler keeps running detached). A value of 0 disables that limit.
 */
export interface ExtensionHandlerBudget {
	readonly warnMs: number;
	readonly timeoutMs: number;
}

export type ExtensionHandlerStallStage = "warn" | "timeout" | "released" | "late_failure";

export interface ExtensionHandlerStall {
	readonly extensionPath: string;
	readonly event: string;
	readonly stage: ExtensionHandlerStallStage;
	readonly elapsedMs: number;
	readonly timeoutMs: number;
	readonly error?: string;
}

/**
 * Why the host stopped waiting on a handler: its hard cap ran out, the turn was stopped (deadline or Esc), or a person's
 * next input moved on from a settled run whose notification-only handler was still running (omo#11419).
 */
export type HandlerStopVerdict = "timed_out" | "released" | "yielded";

export type BudgetedHandlerOutcome<T> =
	| { readonly kind: "settled"; readonly value: T }
	| { readonly kind: "failed"; readonly error: unknown }
	| { readonly kind: "timed_out" }
	| { readonly kind: "released" }
	| { readonly kind: "yielded" };

interface HeldWait {
	readonly scope: number;
	/** Whether the host already reported the handler as still running past its warning. */
	readonly stalled: () => boolean;
	readonly extensionPath?: string;
	/** The start this handler prepares, by the signal that ends it (senpi#9479). */
	readonly owner?: AbortSignal;
}

/** Waits on running handlers, tagged with the turn that owns them so a deadline releases only its own turn's waits. */
export class HeldHandlerWaits {
	private readonly waits = new Map<(verdict: HandlerStopVerdict) => void, HeldWait>();

	hold(
		scope: number,
		release: (verdict: HandlerStopVerdict) => void,
		stalled: () => boolean = () => false,
		handler: Pick<HeldWait, "extensionPath" | "owner"> = {},
	): () => void {
		this.waits.set(release, { scope, stalled, ...handler });
		return () => this.waits.delete(release);
	}

	release(scope: number, verdict: HandlerStopVerdict = "released"): number {
		return this.releaseWhere((wait) => wait.scope === scope, verdict);
	}

	/** Moves on from the handlers already reported as stalled; one that is only slow keeps its wait (senpi#9470). */
	releaseStalled(verdict: HandlerStopVerdict): number {
		return this.releaseWhere((wait) => wait.stalled(), verdict);
	}

	releaseOwned(owner: AbortSignal, verdict: HandlerStopVerdict = "released"): number {
		return this.releaseWhere((wait) => wait.owner === owner, verdict);
	}

	/** The extension whose handler prepares `owner`'s start, and whether it was reported as stalled. */
	holderOf(owner: AbortSignal): { readonly extensionPath: string | undefined; readonly stalled: boolean } | undefined {
		const wait = [...this.waits.values()].find((each) => each.owner === owner);
		return wait && { extensionPath: wait.extensionPath, stalled: wait.stalled() };
	}

	private releaseWhere(matches: (wait: HeldWait) => boolean, verdict: HandlerStopVerdict): number {
		const owned = [...this.waits].filter(([, wait]) => matches(wait)).map(([release]) => release);
		for (const release of owned) {
			this.waits.delete(release);
			release(verdict);
		}
		return owned.length;
	}
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Only an object or a function can be a thenable: `await` resumes on any other value before a timer can fire. */
const mayBeThenable = (value: unknown): boolean =>
	(typeof value === "object" && value !== null) || typeof value === "function";

interface WatchOptions {
	readonly extensionPath: string;
	readonly event: string;
	readonly budget: ExtensionHandlerBudget;
	readonly onStall?: (stall: ExtensionHandlerStall) => void;
	readonly now: () => number;
}

/**
 * One running handler: its turn's held wait from its start, its warn and hard-cap timers once armed. The methods live
 * on the prototype, so a watch allocates no closure besides the held wait's release.
 */
class HandlerWatch {
	readonly startedAt: number;
	private readonly options: WatchOptions;
	private readonly stop: (verdict: HandlerStopVerdict) => void;
	private readonly unhold: (() => void) | undefined;
	private stopped = false;
	private warned = false;
	private warnTimer: ReturnType<typeof setTimeout> | undefined;
	private capTimer: ReturnType<typeof setTimeout> | undefined;
	/** How far into its budget the handler was when its timers started. */
	private armedAtMs = 0;

	constructor(options: WatchOptions, stop: (verdict: HandlerStopVerdict) => void, held?: HeldHandlerSlot) {
		this.options = options;
		this.stop = stop;
		this.startedAt = options.now();
		this.unhold = held?.waits.hold(
			held.scope(),
			(verdict) => this.end(verdict),
			() => this.warned,
			{ extensionPath: options.extensionPath, ...(held.owner === undefined ? {} : { owner: held.owner }) },
		);
	}

	/** Starts the warn and hard-cap timers `elapsedMs` into the handler's budget; a stopped watch starts none. */
	arm(elapsedMs: number): void {
		if (this.stopped) return;
		this.armedAtMs = elapsedMs;
		const { budget } = this.options;
		if (budget.warnMs > 0) this.warnTimer = setTimeout(() => this.warn(), Math.max(0, budget.warnMs - elapsedMs));
		if (budget.timeoutMs > 0)
			this.capTimer = setTimeout(() => this.end("timed_out"), Math.max(0, budget.timeoutMs - elapsedMs));
	}

	/**
	 * Runs the stages that came due while the handler's result was pending, before that result is applied. Their timers
	 * start once the handler returns, after any timer it scheduled while it ran, so such a timer firing at the same moment
	 * would come first; armed before the handler (senpi#3650), the stage came first, and a result at the cap stays skipped.
	 */
	expireDue(): void {
		if (this.stopped) return;
		const { budget, now } = this.options;
		const elapsedMs = now() - this.startedAt;
		if (this.warnTimer !== undefined && this.armedAtMs < budget.warnMs && budget.warnMs <= elapsedMs) this.warn();
		if (this.capTimer !== undefined && this.armedAtMs < budget.timeoutMs && budget.timeoutMs <= elapsedMs)
			this.end("timed_out");
	}

	disarm(): void {
		this.stopped = true;
		this.clear();
	}

	private end(verdict: HandlerStopVerdict): void {
		if (this.stopped) return;
		this.stopped = true;
		this.clear();
		this.stall(verdict === "timed_out" ? "timeout" : "released");
		this.stop(verdict);
	}

	private warn(): void {
		clearTimeout(this.warnTimer);
		this.warnTimer = undefined;
		this.warned = true;
		this.stall("warn");
	}

	private clear(): void {
		clearTimeout(this.warnTimer);
		clearTimeout(this.capTimer);
		this.unhold?.();
	}

	private stall(stage: ExtensionHandlerStallStage): void {
		const { extensionPath, event, budget, now } = this.options;
		this.options.onStall?.({
			extensionPath,
			event,
			stage,
			elapsedMs: now() - this.startedAt,
			timeoutMs: budget.timeoutMs,
		});
	}
}

export interface HeldHandlerSlot {
	readonly waits: HeldHandlerWaits;
	readonly scope: () => number;
	readonly owner?: AbortSignal;
}

export interface BudgetedHandlerRun<T> {
	readonly extensionPath: string;
	readonly event: string;
	readonly budget: ExtensionHandlerBudget;
	readonly run: (signal: AbortSignal) => Promise<T> | T;
	readonly onStall?: (stall: ExtensionHandlerStall) => void;
	readonly now?: () => number;
}

/** One handler under the budget, with an abort signal it can observe (the `session_shutdown` path). */
export async function runBudgetedHandler<T>(options: BudgetedHandlerRun<T>): Promise<BudgetedHandlerOutcome<T>> {
	const controller = new AbortController();
	// The handler outcome is captured before any race, so a late rejection after a timeout is already handled.
	let started: Promise<T>;
	try {
		started = Promise.resolve(options.run(controller.signal));
	} catch (error) {
		started = Promise.reject(error);
	}
	const settled = started.then(
		(value): BudgetedHandlerOutcome<T> => ({ kind: "settled", value }),
		(error: unknown): BudgetedHandlerOutcome<T> => ({ kind: "failed", error }),
	);
	if (options.budget.warnMs <= 0 && options.budget.timeoutMs <= 0) return settled;
	let watch: HandlerWatch | undefined;
	const outcome = await new Promise<BudgetedHandlerOutcome<T>>((resolve) => {
		watch = new HandlerWatch({ ...options, now: options.now ?? Date.now }, (verdict) => {
			controller.abort(new Error(`${options.event} handler ${verdict === "timed_out" ? "timed out" : "released"}`));
			resolve({ kind: verdict });
		});
		watch.arm(0);
		void settled.then(resolve);
	});
	watch?.disarm();
	return outcome;
}

export type HandlerCallOutcome =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: unknown };

export interface BudgetedSequence<R> {
	readonly event: string;
	readonly length: number;
	extensionPath(index: number): string;
	/** Calls handler `index`; returns its result or promise, unwrapped by the sequence with a plain `await`. */
	start(index: number): unknown;
	/** Applies a handler's outcome; may return a promise only when it has async host work of its own. */
	settle(index: number, outcome: HandlerCallOutcome): void | Promise<void>;
	skip(index: number, verdict: HandlerStopVerdict, budget: ExtensionHandlerBudget): void;
	/** Ends the walk early (for example a retired runner); the sequence then resolves with `finish()`. */
	halted?(): boolean;
	finish(): R;
}

export interface SequenceOptions {
	readonly budget: ExtensionHandlerBudget;
	readonly held?: HeldHandlerSlot;
	readonly onStall?: (stall: ExtensionHandlerStall) => void;
	readonly now?: () => number;
}

/**
 * Walks an emission's handlers under the budget. A handler that settles in time is awaited exactly as a direct
 * `await handler()` would be, so a timely emission keeps its microtask timing. A handler past its cap, or released
 * by the turn deadline, is skipped: the walk resumes at the next handler in a new run that settles the emission,
 * and the abandoned run stops when its handler ever returns. A failure after the host stopped waiting is reported.
 */
export function runBudgetedSequence<R>(sequence: BudgetedSequence<R>, options: SequenceOptions): Promise<R> {
	const now = options.now ?? Date.now;
	return new Promise<R>((resolve, reject) => {
		let generation = 0;
		const run = async (from: number, owner: number): Promise<void> => {
			for (let index = from; index < sequence.length; index += 1) {
				if (owner !== generation) return;
				if (sequence.halted?.()) break;
				const extensionPath = sequence.extensionPath(index);
				const watchOptions = {
					extensionPath,
					event: sequence.event,
					budget: options.budget,
					onStall: options.onStall,
					now,
				};
				const watch = new HandlerWatch(
					watchOptions,
					(verdict) => {
						if (owner !== generation) return;
						generation += 1;
						sequence.skip(index, verdict, options.budget);
						run(index + 1, generation).catch(reject);
					},
					options.held,
				);
				let outcome: HandlerCallOutcome;
				try {
					const started = sequence.start(index);
					// No timer fires while the handler runs synchronously, so its budget timers start only once it returns a
					// possible thenable, with the time it already ran taken off. The held wait was registered before it started.
					if (mayBeThenable(started)) watch.arm(now() - watch.startedAt);
					outcome = { ok: true, value: await started };
				} catch (error) {
					outcome = { ok: false, error };
				}
				// A warning or cap that came due while the result was pending still comes first, so the deadline is unchanged.
				watch.expireDue();
				watch.disarm();
				if (owner !== generation) {
					if (!outcome.ok) {
						options.onStall?.({
							extensionPath,
							event: sequence.event,
							stage: "late_failure",
							elapsedMs: now() - watch.startedAt,
							timeoutMs: options.budget.timeoutMs,
							error: describeError(outcome.error),
						});
					}
					return;
				}
				const settling = sequence.settle(index, outcome);
				if (settling !== undefined) await settling;
			}
			if (owner === generation) resolve(sequence.finish());
		};
		run(0, 0).catch(reject);
	});
}
