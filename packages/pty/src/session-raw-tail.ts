import { Buffer } from "node:buffer";

/**
 * The last `limit` bytes a session produced, and a count of all of them.
 *
 * The storage holds up to a quarter more than `limit`, so the kept bytes move once per quarter instead of on
 * every chunk (senpi#9579). It grows with the output, because a caller may set any limit.
 */
export class RawOutputTail {
	private readonly limit: number;
	private readonly maxCapacity: number;
	private storage = Buffer.alloc(0);
	private used = 0;
	private byteCount = 0;

	constructor(limit: number) {
		this.limit = limit;
		this.maxCapacity = limit + Math.ceil(limit / 4);
	}

	get bytes(): Buffer {
		return Buffer.from(this.storage.subarray(Math.max(0, this.used - this.limit), this.used));
	}

	get totalBytes(): number {
		return this.byteCount;
	}

	append(chunk: Buffer): void {
		this.byteCount += chunk.byteLength;
		const added = chunk.subarray(Math.max(0, chunk.byteLength - this.limit));
		if (this.used + added.byteLength > this.storage.byteLength) this.makeRoom(added.byteLength);
		this.storage.set(added, this.used);
		this.used += added.byteLength;
	}

	private makeRoom(addedBytes: number): void {
		const kept = Math.min(this.used, this.limit - addedBytes);
		const previous = this.storage;
		if (previous.byteLength < this.maxCapacity) {
			this.storage = Buffer.alloc(Math.min(this.maxCapacity, 2 * (kept + addedBytes)));
		}
		previous.copy(this.storage, 0, this.used - kept, this.used);
		this.used = kept;
	}
}
