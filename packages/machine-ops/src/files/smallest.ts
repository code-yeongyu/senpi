/**
 * The `limit` smallest strings of a stream, by code unit order, holding at most `limit` of them at any time (a bounded
 * max-heap): what a sorted, limited listing needs so its answer does not depend on the order the stream came in.
 */
export interface Smallest {
	offer(value: string): void;
	/** How many values were offered. */
	readonly seen: number;
	/** How many values are held now; never more than the limit. */
	readonly held: number;
	/** The held values, ascending. */
	result(): string[];
}

export function createSmallest(limit: number): Smallest {
	const heap: string[] = [];
	let seen = 0;
	const swap = (a: number, b: number) => {
		[heap[a], heap[b]] = [heap[b] as string, heap[a] as string];
	};
	const up = (start: number) => {
		for (let i = start; i > 0;) {
			const parent = (i - 1) >> 1;
			if ((heap[parent] as string) >= (heap[i] as string)) return;
			swap(i, parent);
			i = parent;
		}
	};
	const down = () => {
		for (let i = 0; ;) {
			const left = 2 * i + 1;
			const right = left + 1;
			let largest = i;
			if (left < heap.length && (heap[left] as string) > (heap[largest] as string)) largest = left;
			if (right < heap.length && (heap[right] as string) > (heap[largest] as string)) largest = right;
			if (largest === i) return;
			swap(i, largest);
			i = largest;
		}
	};
	return {
		offer(value) {
			seen += 1;
			if (limit <= 0) return;
			if (heap.length < limit) {
				heap.push(value);
				up(heap.length - 1);
			} else if (value < (heap[0] as string)) {
				heap[0] = value;
				down();
			}
		},
		get seen() {
			return seen;
		},
		get held() {
			return heap.length;
		},
		result: () => [...heap].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
	};
}
