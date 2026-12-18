/**
 * Cooperative time slicing for work that walks a whole transcript on a shared event loop.
 * Work checks `due` between items and awaits `yield()` once its slice is spent, so sockets,
 * timers and other sessions run between slices (senpi#3518).
 */
const DEFAULT_SLICE_BUDGET_MS = 8;

export interface EventLoopSlicerOptions {
	budgetMs?: number;
	/** Milliseconds; a clock that advances per call makes slicing deterministic in tests. */
	clock?: () => number;
}

export class EventLoopSlicer {
	private readonly budgetMs: number;
	private readonly clock: () => number;
	private sliceStart: number;
	private indexSteps = 0;

	constructor(options: EventLoopSlicerOptions = {}) {
		this.budgetMs = options.budgetMs ?? DEFAULT_SLICE_BUDGET_MS;
		this.clock = options.clock ?? (() => performance.now());
		this.sliceStart = this.clock();
	}

	get due(): boolean {
		return this.clock() - this.sliceStart >= this.budgetMs;
	}

	/** Check the clock once per small batch of structural operations. Parsing and reducer calls check it directly. */
	get indexDue(): boolean {
		if (++this.indexSteps < 128) return false;
		this.indexSteps = 0;
		return this.due;
	}

	/** Resume a transcript walk only after the loop has handled other ready work. */
	async run<T>(work: Generator<void, T>): Promise<T> {
		let step = work.next();
		while (!step.done) {
			await this.yield();
			step = work.next();
		}
		return step.value;
	}

	/** `setImmediate` rather than a microtask: only a macrotask lets pending I/O callbacks run. */
	async yield(): Promise<void> {
		await new Promise<void>((resolve) => setImmediate(resolve));
		this.sliceStart = this.clock();
	}
}

/** The synchronous reader runs the same walks without a slicer or a promise. */
export function runSync<T>(work: Generator<void, T>): T {
	let step = work.next();
	while (!step.done) step = work.next();
	return step.value;
}

export async function mapInSlices<T, R>(
	items: readonly T[],
	transform: (item: T) => R,
	slicer: EventLoopSlicer,
): Promise<R[]> {
	const mapped: R[] = [];
	for (const item of items) {
		mapped.push(transform(item));
		if (slicer.due) await slicer.yield();
	}
	return mapped;
}
