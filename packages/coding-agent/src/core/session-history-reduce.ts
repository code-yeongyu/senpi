import type { EventLoopSlicer } from "./event-loop-slicer.ts";
import type { SessionEntry } from "./session-manager.ts";

/**
 * A fold over a session's whole history, in append order (senpi#2537).
 *
 * Per-turn readers that only need "the latest X" or "everything since the last Y" used to call `getEntries()`.
 * On a compacted session that builds and keeps a full-history view of the file, and a stream that never settles
 * idle never released it. A reducer instead keeps only its own state: the history is read once per session load,
 * and every later call folds just the entries appended since.
 *
 * The reducer must be a stable (module-level) object, because its state is memoized per reducer. `add` may update
 * the state in place; callers must treat the returned state as read-only. A reducer must not rely on `parentId`: an
 * entry kept across a compaction can arrive with its link to the trimmed part rewritten, as `getEntries()` shows it.
 */
export interface HistoryReducer<S> {
	readonly initial: () => S;
	readonly add: (state: S, entry: SessionEntry) => S;
	/** The fold keeps no picture, so a read for it alone leaves their payloads on disk (`ReadOptions.withoutImages`). */
	readonly withoutImages?: true;
}

export interface HistorySource {
	/** Changes whenever the history is replaced (new session, file load, reload); never on append or mirror trim. */
	readonly generation: () => number;
	/** Entries in the whole history, including any a trim left only on disk. */
	readonly count: () => number;
	/** The entries appended after the first `count`, or undefined when the mirror cannot supply them without IO. */
	readonly appendedSince: (count: number) => readonly SessionEntry[] | undefined;
	/**
	 * All entries in a reduction's scope, one at a time, without caching the history (senpi#2537).
	 * By default this is the first `count` entries in append order. A branch is resolved over the
	 * same snapshot. A bounded selection already names its entries in the order to replay them.
	 */
	readonly readAll: (
		count: number,
		signal: AbortSignal | undefined,
		scope?: { readonly branch: string } | { readonly entries: readonly SessionEntry[] },
		withoutImages?: boolean,
	) => AsyncIterable<SessionEntry>;
}

/** A history the reader primed its reducers on (senpi#3968): `peekHistory` answers them without IO. */
export interface PrimedHistory {
	peekHistory<S>(reducer: HistoryReducer<S>): S | undefined;
}

/**
 * The state of a reducer the caller primed with an awaited `reduceHistory` when it opened the session. Throws when it was
 * not: a synchronous reader never answers from a fold it did not run.
 */
export function primedHistory<S>(history: PrimedHistory, reducer: HistoryReducer<S>): S {
	const state = history.peekHistory(reducer);
	if (state === undefined) {
		throw new Error(
			"A session history reducer was read before it was primed with an awaited reduceHistory (senpi#3968)",
		);
	}
	return state;
}

/** One reducer folding a history as it is loaded, then handed to the session's reductions. */
interface LoadFold {
	add(entry: SessionEntry, reference: SessionEntry, line: string | undefined): void;
	selectBranch?(path: readonly SessionEntry[], slicer?: EventLoopSlicer): Generator<void>;
	seed(reductions: HistoryReductions, generation: number, count: number): void;
}

const loadFoldFactories: (() => LoadFold)[] = [];
const registeredFolds: HistoryReducer<unknown>[] = [];

export interface LoadReducer<S> extends HistoryReducer<S> {
	/**
	 * A necessary condition on the JSON text of the line, if available. A long base64 `data` payload is not part of that
	 * text. Never retain the line.
	 */
	readonly mayMatchLine?: (line: string) => boolean;
}

function loadFold<S>(reducer: LoadReducer<S>): LoadFold {
	let state = reducer.initial();
	return {
		add: (entry, _reference, line) => {
			if (line !== undefined && reducer.mayMatchLine && !reducer.mayMatchLine(line)) return;
			state = reducer.add(state, entry);
		},
		seed: (reductions, generation, count) => reductions.seed(reducer, generation, count, state),
	};
}

/**
 * Registers reducers the session reads synchronously (`peekHistory`), to be folded while a session file loads (senpi#3968):
 * the load sees every entry with its bodies once, so they answer right after an open without a read of their own.
 */
export function foldAtLoad<T extends unknown[]>(...reducers: { readonly [K in keyof T]: LoadReducer<T[K]> }): void {
	for (const reducer of reducers) {
		loadFoldFactories.push(() => loadFold(reducer));
		registeredFolds.push(reducer);
	}
}

/**
 * Keep only the page references needed to reconstruct a bounded suffix. Its reducer still sees real
 * bodies on the first awaited read. Opening a file alone must not pin even one large reply.
 */
export function foldWindowAtLoad<S>(
	reducer: HistoryReducer<S>,
	limit: number,
	select: (entry: SessionEntry) => "keep" | "skip" | "reset",
): void {
	loadFoldFactories.push(() => {
		const window: SessionEntry[] = [];
		return {
			add(entry, reference) {
				const action = select(entry);
				if (action === "reset") window.length = 0;
				if (action !== "keep") return;
				if (window.length === limit) window.shift();
				window.push(reference);
			},
			seed: (reductions, generation, count) => reductions.seedWindow(reducer, generation, count, window),
		};
	});
}

/**
 * Keep small facts only for entries that affect the reducer. The loader already walks the original
 * leaf path to plan the compaction window. Replay those facts in path order before it relinks the
 * mirror, then discard them. A branch that could not be resolved takes the normal reader path.
 */
export function foldBranchAtLoad<S, T>(spec: {
	readonly initial: () => S;
	readonly project: (entry: SessionEntry) => T | undefined;
	readonly apply: (state: S, fact: T) => S;
}): HistoryReducer<S> {
	const reducer: HistoryReducer<S> = {
		initial: spec.initial,
		add(state, entry) {
			const fact = spec.project(entry);
			return fact === undefined ? state : spec.apply(state, fact);
		},
	};
	loadFoldFactories.push(() => {
		const facts = new Map<string, T>();
		let tip: string | undefined;
		let state = spec.initial();
		return {
			add(entry) {
				const fact = spec.project(entry);
				if (fact !== undefined) facts.set(entry.id, fact);
			},
			*selectBranch(path, slicer) {
				tip = path[0]?.id;
				if (!facts.size) return;
				for (let i = path.length - 1; i >= 0; i--) {
					if (slicer?.indexDue) yield;
					const entry = path[i];
					if (!entry) continue;
					const fact = facts.get(entry.id);
					if (fact !== undefined) {
						state = spec.apply(state, fact);
						if (slicer?.due) yield;
					}
				}
				facts.clear();
			},
			seed(reductions, generation, count) {
				if (tip !== undefined) reductions.seedBranch(reducer, generation, count, tip, state);
			},
		};
	});
	return reducer;
}

/** The registered folds for one load; `seed` hands their states to the loaded session's reductions. */
export class LoadFolds {
	private readonly folds = loadFoldFactories.map((create) => create());

	add(entry: SessionEntry, reference = entry, line?: string): void {
		for (let i = this.folds.length - 1; i >= 0; i--) {
			try {
				this.folds[i]?.add(entry, reference, line);
			} catch {
				// Only this reducer needs to start over at its first awaited read.
				this.folds.splice(i, 1);
			}
		}
	}

	/** The original path, leaf first, before a compaction trims or relinks it. */
	*selectBranch(path: readonly SessionEntry[], slicer?: EventLoopSlicer): Generator<void> {
		for (const fold of this.folds) {
			if (fold.selectBranch) yield* fold.selectBranch(path, slicer);
		}
	}

	seed(reductions: HistoryReductions, generation: number, count: number): void {
		for (const fold of this.folds) fold.seed(reductions, generation, count);
		this.folds.length = 0;
	}
}

interface Reduction {
	readonly generation: number;
	readonly count: number;
	readonly state: unknown;
}

interface InFlightFold {
	readonly generation: number;
	readonly controller: AbortController;
	waiters: number;
	readonly promise: Promise<void>;
}

/** A fold whose last waiter aborted still runs until its read notices; a new caller starts its own (senpi#9978). */
function joinable(flight: InFlightFold, generation: number): boolean {
	return flight.generation === generation && !flight.controller.signal.aborted;
}

export class HistoryReductions {
	private readonly source: HistorySource;
	private reductions = new WeakMap<object, Reduction>();
	private readonly windows = new WeakMap<
		object,
		{ generation: number; count: number; entries: readonly SessionEntry[] }
	>();
	private readonly branches = new WeakMap<object, Reduction & { tip: string }>();
	private readonly inFlight = new WeakMap<object, InFlightFold>();
	private readonly inFlightBranches = new WeakMap<object, Map<string, InFlightFold>>();

	constructor(source: HistorySource) {
		this.source = source;
	}

	private awaitInFlight(flight: InFlightFold, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		flight.waiters++;
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const release = (): void => {
				if (settled) return;
				settled = true;
				flight.waiters--;
				signal?.removeEventListener("abort", onAbort);
			};
			const onAbort = (): void => {
				if (settled) return;
				release();
				if (flight.waiters === 0) flight.controller.abort(signal?.reason);
				reject(signal?.reason);
			};
			if (signal !== undefined) {
				if (signal.aborted) {
					onAbort();
					return;
				}
				signal.addEventListener("abort", onAbort, { once: true });
			}
			flight.promise.then(
				() => {
					if (settled) return;
					release();
					resolve();
				},
				(error) => {
					if (settled) return;
					release();
					reject(error);
				},
			);
		});
	}

	seedWindow<S>(
		reducer: HistoryReducer<S>,
		generation: number,
		count: number,
		entries: readonly SessionEntry[],
	): void {
		this.windows.set(reducer, { generation, count, entries });
	}

	seedBranch<S>(reducer: HistoryReducer<S>, generation: number, count: number, tip: string, state: S): void {
		this.branches.set(reducer, { generation, count, tip, state });
	}

	/** Only a verbatim chain of new entries can extend a branch the load folded. */
	async reduceBranch<S>(reducer: HistoryReducer<S>, tip: string, signal?: AbortSignal): Promise<S> {
		for (;;) {
			signal?.throwIfAborted();
			const previous = this.branches.get(reducer);
			const generation = this.source.generation();
			const count = this.source.count();
			if (previous?.generation === generation && previous.count <= count) {
				// The session is append-only within a generation, so the root-to-`tip` path cannot change on later appends.
				if (previous.tip === tip) return previous.state as S;
				const tail = this.source.appendedSince(previous.count);
				if (
					tail?.at(-1)?.id === tip &&
					tail.every((entry, i) => entry.parentId === (i === 0 ? previous.tip : tail[i - 1]?.id))
				) {
					let state = previous.state as S;
					for (const entry of tail) state = reducer.add(state, entry);
					this.seedBranch(reducer, generation, count, tip, state);
					return state;
				}
			}
			const existing = this.inFlightBranches.get(reducer)?.get(tip);
			if (existing !== undefined && joinable(existing, generation)) {
				await this.awaitInFlight(existing, signal);
				continue;
			}
			const controller = new AbortController();
			let result!: S;
			let byTip = this.inFlightBranches.get(reducer);
			if (byTip === undefined) {
				byTip = new Map();
				this.inFlightBranches.set(reducer, byTip);
			}
			const flight: InFlightFold = {
				generation,
				controller,
				waiters: 0,
				promise: (async () => {
					let state = reducer.initial();
					let matched = false;
					for await (const entry of this.source.readAll(
						count,
						controller.signal,
						{ branch: tip },
						reducer.withoutImages,
					)) {
						matched = true;
						state = reducer.add(state, entry);
					}
					result = state;
					if (matched && generation === this.source.generation()) {
						this.seedBranch(reducer, generation, count, tip, state);
					}
				})().finally(() => {
					const map = this.inFlightBranches.get(reducer);
					if (map?.get(tip) === flight) {
						map.delete(tip);
						if (map.size === 0) this.inFlightBranches.delete(reducer);
					}
				}),
			};
			flight.promise.catch(() => undefined);
			byTip.set(tip, flight);
			await this.awaitInFlight(flight, signal);
			return result;
		}
	}

	async reduce<S>(reducer: HistoryReducer<S>, signal?: AbortSignal): Promise<S> {
		for (;;) {
			signal?.throwIfAborted();
			const generation = this.source.generation();
			const count = this.source.count();
			const previous = this.reductions.get(reducer);
			if (previous !== undefined && previous.generation === generation && previous.count <= count) {
				// The state was produced by this reducer, so it has type S.
				const state = previous.state as S;
				if (previous.count === count) return state;
				const appended = this.source.appendedSince(previous.count);
				if (appended !== undefined)
					return this.store(reducer, generation, count, this.fold(reducer, state, appended));
			}
			const existing = this.inFlight.get(reducer);
			if (existing !== undefined && joinable(existing, generation)) {
				await this.awaitInFlight(existing, signal);
				continue;
			}
			const window = this.windows.get(reducer);
			const tail =
				window?.generation === generation && window.count <= count
					? this.source.appendedSince(window.count)
					: undefined;
			const scope = window && tail ? { entries: [...window.entries, ...tail] } : undefined;
			const controller = new AbortController();
			let result!: S;
			const flight: InFlightFold = {
				generation,
				controller,
				waiters: 0,
				promise: (async () => {
					const state = await this.foldAll(
						reducer,
						this.source.readAll(count, controller.signal, scope, reducer.withoutImages),
					);
					result = state;
					// A history replaced while the fold read keeps no memo: the next call folds the new one.
					if (generation === this.source.generation()) this.store(reducer, generation, count, state);
				})().finally(() => {
					if (this.inFlight.get(reducer) === flight) this.inFlight.delete(reducer);
				}),
			};
			flight.promise.catch(() => undefined);
			this.inFlight.set(reducer, flight);
			await this.awaitInFlight(flight, signal);
			return result;
		}
	}

	/**
	 * Folds every reducer `peek` cannot answer in one pass over the history (one read of each body for all of them), so a
	 * session that reads several folds synchronously primes them with a single read.
	 */
	async prime<T extends readonly unknown[]>(
		reducers: { readonly [K in keyof T]: HistoryReducer<T[K]> },
		signal?: AbortSignal,
	): Promise<void> {
		for (;;) {
			signal?.throwIfAborted();
			const cold = reducers.filter((reducer) => this.peek(reducer) === undefined);
			if (cold.length === 0) return;
			const generation = this.source.generation();
			const waiting = new Set<InFlightFold>();
			for (const reducer of cold) {
				const existing = this.inFlight.get(reducer);
				if (existing !== undefined && joinable(existing, generation)) waiting.add(existing);
			}
			if (waiting.size > 0) {
				await Promise.all([...waiting].map((flight) => this.awaitInFlight(flight, signal)));
				continue;
			}
			const count = this.source.count();
			const controller = new AbortController();
			const flight: InFlightFold = {
				generation,
				controller,
				waiters: 0,
				promise: (async () => {
					const states = cold.map((reducer) => reducer.initial());
					try {
						for await (const entry of this.source.readAll(count, controller.signal)) {
							for (const [index, reducer] of cold.entries()) states[index] = reducer.add(states[index], entry);
						}
					} catch (error) {
						for (const reducer of cold) this.reductions.delete(reducer);
						throw error;
					}
					if (generation !== this.source.generation()) return;
					for (const [index, reducer] of cold.entries()) this.store(reducer, generation, count, states[index]);
				})().finally(() => {
					for (const reducer of cold) {
						if (this.inFlight.get(reducer) === flight) this.inFlight.delete(reducer);
					}
				}),
			};
			flight.promise.catch(() => undefined);
			for (const reducer of cold) this.inFlight.set(reducer, flight);
			await this.awaitInFlight(flight, signal);
			return;
		}
	}

	/**
	 * The reducer's state when it is known without IO: a fold an awaited `reduce` memoized for this history, extended by
	 * the entries appended since, or a fold of a history held whole in memory. Undefined when the history must be read
	 * from the file (a paged session never folded by `reduce`, or a string gone from memory).
	 */
	peek<S>(reducer: HistoryReducer<S>): S | undefined {
		const generation = this.source.generation();
		const count = this.source.count();
		const previous = this.reductions.get(reducer);
		if (previous === undefined || previous.generation !== generation || previous.count > count) {
			const whole = this.source.appendedSince(0);
			return whole === undefined
				? undefined
				: this.store(reducer, generation, count, this.fold(reducer, reducer.initial(), whole));
		}
		// The state was produced by this reducer, so it has type S.
		const state = previous.state as S;
		if (previous.count === count) return state;
		const appended = this.source.appendedSince(previous.count);
		return appended === undefined
			? undefined
			: this.store(reducer, generation, count, this.fold(reducer, state, appended));
	}

	/** A fold that throws may have updated the memoized state in place, so the memo goes and the next call starts over. */
	private fold<S>(reducer: HistoryReducer<S>, initial: S, entries: Iterable<SessionEntry>): S {
		try {
			let state = initial;
			for (const entry of entries) state = reducer.add(state, entry);
			return state;
		} catch (error) {
			this.reductions.delete(reducer);
			throw error;
		}
	}

	private async foldAll<S>(reducer: HistoryReducer<S>, entries: AsyncIterable<SessionEntry>): Promise<S> {
		try {
			let state = reducer.initial();
			for await (const entry of entries) state = reducer.add(state, entry);
			return state;
		} catch (error) {
			this.reductions.delete(reducer);
			throw error;
		}
	}

	/**
	 * Brings every registered synchronous fold (`foldAtLoad`) up to date while the whole history is still in memory, so a
	 * mirror trim does not leave them answerable only by a read (senpi#3968). A reducer that throws is folded again by its
	 * first awaited read.
	 */
	keepRegisteredFolds(): void {
		for (const reducer of registeredFolds) {
			try {
				this.peek(reducer);
			} catch {
				// peek dropped its memo; the reducer starts over on its next read.
			}
		}
	}

	/** Takes a fold the session computed while its history loaded, as if `reduce` had folded it. */
	seed<S>(reducer: HistoryReducer<S>, generation: number, count: number, state: S): void {
		this.store(reducer, generation, count, state);
	}

	private store<S>(reducer: HistoryReducer<S>, generation: number, count: number, state: S): S {
		this.reductions.set(reducer, { generation, count, state });
		return state;
	}
}
