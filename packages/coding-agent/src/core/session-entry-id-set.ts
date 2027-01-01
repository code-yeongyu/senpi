/**
 * A set of ids a long session accumulates by the hundred thousand (senpi#7775, senpi#7784), kept as sorted 53-bit
 * hashes (8 bytes each) instead of strings: the ids a session's file holds but its mirror does not, and the delivery
 * tickets whose custody closed. A hash collision only makes an id count as present, with odds of about one in 2^53 per
 * id held: a fresh entry id then counts as taken (the generator draws another), a label target as present, and an
 * unknown ticket as closed (either refuses the send).
 */

import type { EventLoopSlicer } from "./event-loop-slicer.ts";

const FNV_PRIME = 0x01000193;

function hash53(id: string): number {
	let high = 0x811c9dc5;
	let low = 0x050c5d1f;
	for (let index = 0; index < id.length; index++) {
		const code = id.charCodeAt(index);
		high = Math.imul(high ^ code, FNV_PRIME);
		low = Math.imul(low ^ code, FNV_PRIME);
	}
	return (high >>> 0) * 2 ** 21 + ((low >>> 0) >>> 11);
}

export class EntryIdSet {
	private hashes = new Float64Array(0);

	has(id: string): boolean {
		const [found] = this.find(hash53(id));
		return found;
	}

	add(id: string): void {
		const hash = hash53(id);
		const [found, at] = this.find(hash);
		if (found) return;
		const grown = new Float64Array(this.hashes.length + 1);
		grown.set(this.hashes.subarray(0, at));
		grown[at] = hash;
		grown.set(this.hashes.subarray(at), at + 1);
		this.hashes = grown;
	}

	delete(id: string): void {
		const [found, at] = this.find(hash53(id));
		if (!found) return;
		const shrunk = new Float64Array(this.hashes.length - 1);
		shrunk.set(this.hashes.subarray(0, at));
		shrunk.set(this.hashes.subarray(at + 1), at);
		this.hashes = shrunk;
	}

	*addAll(ids: readonly string[], slicer?: EventLoopSlicer): Generator<void> {
		if (ids.length === 0) return;
		const merged = new Float64Array(this.hashes.length + ids.length);
		merged.set(this.hashes);
		for (let i = 0; i < ids.length; i++) {
			if (slicer?.indexDue) yield;
			merged[this.hashes.length + i] = hash53(ids[i]);
		}
		this.hashes = slicer ? yield* sortInSlices(merged, slicer) : merged.sort();
	}

	copy(): EntryIdSet {
		const copied = new EntryIdSet();
		copied.hashes = this.hashes.slice();
		return copied;
	}

	/** Whether an id was added in bulk more than once (`addAll` keeps both). */
	hasRepeats(): boolean {
		return this.hashes.some((hash, index) => index > 0 && hash === this.hashes[index - 1]);
	}

	clear(): void {
		this.hashes = new Float64Array(0);
	}

	/** Whether `hash` is held, and the index it sits at or would be inserted at. */
	private find(hash: number): readonly [boolean, number] {
		let low = 0;
		let high = this.hashes.length - 1;
		while (low <= high) {
			const middle = (low + high) >>> 1;
			const value = this.hashes[middle] ?? 0;
			if (value === hash) return [true, middle];
			if (value < hash) low = middle + 1;
			else high = middle - 1;
		}
		return [false, low];
	}
}

/** A native sort cannot yield. Sort bounded runs, then merge them under the same budget as hashing. */
function* sortInSlices(
	hashes: Float64Array<ArrayBuffer>,
	slicer: EventLoopSlicer,
): Generator<void, Float64Array<ArrayBuffer>> {
	const run = 16_384;
	for (let i = 0; i < hashes.length; i += run) {
		if (slicer.due) yield;
		hashes.subarray(i, i + run).sort();
	}
	if (hashes.length <= run) return hashes;
	let scratch = new Float64Array(hashes.length);
	for (let width = run; width < hashes.length; width *= 2) {
		for (let start = 0; start < hashes.length; start += 2 * width) {
			const middle = Math.min(start + width, hashes.length);
			const end = Math.min(middle + width, hashes.length);
			let left = start;
			let right = middle;
			for (let i = start; i < end; i++) {
				if (slicer.indexDue) yield;
				scratch[i] =
					right === end || (left < middle && hashes[left] <= hashes[right]) ? hashes[left++] : hashes[right++];
			}
		}
		[hashes, scratch] = [scratch, hashes];
	}
	return hashes;
}
