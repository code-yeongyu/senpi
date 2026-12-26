import { Buffer } from "node:buffer";
import { DEFAULT_MAX_BYTES } from "./tools/truncate.ts";

/**
 * Retain enough normalized text for truncateTail's content and truncated flag. Every UTF-16
 * code unit costs at least one UTF-8 byte. Allow one unit for an optional trailing LF omitted
 * on overflow and one more to prove that even a partial leading line cannot fit.
 */
export class BashOutputTail {
	private readonly keep = DEFAULT_MAX_BYTES + 2;
	private previous = "";
	private pending = "";

	append(chunk: string): void {
		// Retire a batch only once its successor covers the entire window. An individual
		// read can be larger than the window or much smaller than the preceding read.
		const batch = chunk.length >= this.keep ? chunk : this.pending + chunk;
		if (batch.length < this.keep) {
			this.pending = batch;
			return;
		}
		this.pending = "";
		// Only a single oversized read can exceed two windows. Detach its suffix without
		// replacing a lone surrogate that the next chunk may complete.
		this.previous =
			batch.length > 2 * this.keep ? Buffer.from(batch.slice(-this.keep), "utf16le").toString("utf16le") : batch;
	}

	text(): string {
		return this.previous.slice(this.pending.length - this.keep) + this.pending;
	}
}
