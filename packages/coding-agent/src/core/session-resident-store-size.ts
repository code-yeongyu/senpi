import { Buffer } from "buffer";

/** What a resident store holds in memory right now: entry count, representation bytes and their UTF-8 length. */
export interface ResidentStoreSize {
	readonly entries: number;
	/** JavaScriptCore representation bytes of the held strings (`stringRepresentationBytes`): what the budget counts. */
	readonly approxBytes: number;
	/** The same strings' UTF-8 length, which `approxBytes` reported before it counted representation bytes. */
	readonly utf8Bytes: number;
}

/** A UTF-16 code unit above U+00FF: JavaScriptCore keeps a string holding one at two bytes per unit. */
const WIDE_CODE_UNIT = /[\u0100-\uffff]/;

/**
 * Bytes JavaScriptCore spends on a string's characters: one per UTF-16 code unit when every unit is at most U+00FF
 * (an 8-bit string), two per unit otherwise (a 16-bit string). A mostly ASCII log holding one arrow takes twice its
 * UTF-8 length.
 */
export function stringRepresentationBytes(text: string): number {
	return WIDE_CODE_UNIT.test(text) ? text.length * 2 : text.length;
}

export interface StringFigures {
	readonly utf16Units: number;
	readonly representationBytes: number;
}

/**
 * Sums the strings reachable from `value` through arrays and plain objects, as they are: nothing is materialized, so
 * a resident token counts as the token. Each object is walked once; a string held twice counts twice.
 */
export function measureStrings(value: unknown): StringFigures {
	let utf16Units = 0;
	let representationBytes = 0;
	const seen = new Set<object>();
	const pending: unknown[] = [value];
	while (pending.length > 0) {
		const current = pending.pop();
		if (typeof current === "string") {
			utf16Units += current.length;
			representationBytes += stringRepresentationBytes(current);
			continue;
		}
		if (typeof current !== "object" || current === null || seen.has(current)) continue;
		seen.add(current);
		if (Array.isArray(current)) {
			pending.push(...current);
			continue;
		}
		const prototype: unknown = Object.getPrototypeOf(current);
		if (prototype === Object.prototype || prototype === null) pending.push(...Object.values(current));
	}
	return { utf16Units, representationBytes };
}

/** Incremental byte accounting of a resident string store: updated per string, never by re-serializing. */
export class ResidentSizeAccounting {
	private bytes = 0;
	private utf8 = 0;
	private evictedCount = 0;
	private evictedBytes = 0;

	get residentBytes(): number {
		return this.bytes;
	}

	get residentUtf8Bytes(): number {
		return this.utf8;
	}

	added(text: string): void {
		this.bytes += stringRepresentationBytes(text);
		this.utf8 += Buffer.byteLength(text, "utf8");
	}

	removed(text: string): void {
		this.bytes -= stringRepresentationBytes(text);
		this.utf8 -= Buffer.byteLength(text, "utf8");
	}

	/** A string left memory for its blob file. */
	evicted(text: string): void {
		this.evictedCount++;
		this.evictedBytes += stringRepresentationBytes(text);
	}

	reset(): void {
		this.bytes = 0;
		this.utf8 = 0;
		this.evictedCount = 0;
		this.evictedBytes = 0;
	}

	stats(): { blobBytes: number; evictedCount: number; evictedBytes: number } {
		return { blobBytes: this.bytes, evictedCount: this.evictedCount, evictedBytes: this.evictedBytes };
	}
}
