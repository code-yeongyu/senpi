export interface ScalarEntry {
	readonly value: string;
	readonly startOffset: number;
	readonly width: number;
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff;
}

export class ScalarScanner {
	#offset = 0;
	#pendingHigh: string | undefined;

	push(delta: string): ScalarEntry[] {
		const entries: ScalarEntry[] = [];
		let input = delta;
		if (this.#pendingHigh !== undefined) {
			input = this.#pendingHigh + delta;
			this.#offset -= 1;
			this.#pendingHigh = undefined;
		}
		let i = 0;
		while (i < input.length) {
			const code = input.charCodeAt(i);
			if (isHighSurrogate(code)) {
				if (i + 1 >= input.length) {
					this.#pendingHigh = input[i];
					this.#offset += 1;
					break;
				}
				const next = input.charCodeAt(i + 1);
				if (isLowSurrogate(next)) {
					entries.push({ value: input.slice(i, i + 2), startOffset: this.#offset, width: 2 });
					this.#offset += 2;
					i += 2;
					continue;
				}
			}
			entries.push({ value: input.slice(i, i + 1), startOffset: this.#offset, width: 1 });
			this.#offset += 1;
			i += 1;
		}
		return entries;
	}

	hasPendingSurrogate(): boolean {
		return this.#pendingHigh !== undefined;
	}

	get offset(): number {
		return this.#offset;
	}
}

/** The newest `capacity` entries in a circular buffer allocated once, so a push never moves the older entries. */
export class FixedRing<T> {
	readonly #capacity: number;
	#slots: T[];
	/** Slot the next push writes; the newest entry sits in the slot before it. */
	#head = 0;
	#size = 0;

	constructor(capacity: number) {
		this.#capacity = capacity;
		this.#slots = new Array<T>(capacity);
	}

	push(entry: T): void {
		this.#slots[this.#head] = entry;
		this.#head = this.#head + 1 < this.#capacity ? this.#head + 1 : 0;
		if (this.#size < this.#capacity) this.#size += 1;
	}

	getBack(offset: number): T | undefined {
		const slot = this.slotBack(offset);
		return slot < 0 ? undefined : this.#slots[slot];
	}

	get size(): number {
		return this.#size;
	}

	toArray(): T[] {
		const entries: T[] = [];
		for (let back = this.#size - 1; back >= 0; back--) entries.push(this.#slots[this.slotBack(back)]);
		return entries;
	}

	clear(): void {
		this.#slots = new Array<T>(this.#capacity);
		this.#head = 0;
		this.#size = 0;
	}

	/** Slot of the entry `offset` places back from the newest, or -1 when the ring holds no such entry. */
	protected slotBack(offset: number): number {
		if (offset < 0 || offset >= this.#size) return -1;
		const slot = this.#head - 1 - offset;
		return slot < 0 ? slot + this.#capacity : slot;
	}
}

const NO_SCALAR = -1;

/**
 * A FixedRing of scanned scalars that also keeps every scalar's code point in a parallel Int32Array, so a hot loop
 * compares integers instead of strings. Equal code points mean equal values: a surrogate pair decodes above 0xFFFF,
 * and a single code unit, a lone surrogate included, decodes to itself.
 */
export class ScalarRing extends FixedRing<ScalarEntry> {
	readonly #codes: Int32Array;

	constructor(capacity: number) {
		super(capacity);
		this.#codes = new Int32Array(capacity);
	}

	override push(entry: ScalarEntry): void {
		super.push(entry);
		this.#codes[this.slotBack(0)] = entry.value.codePointAt(0) ?? NO_SCALAR;
	}

	/** Code point of the scalar `offset` places back from the newest, or -1 when the ring holds no such scalar. */
	codeBack(offset: number): number {
		const slot = this.slotBack(offset);
		return slot < 0 ? NO_SCALAR : this.#codes[slot];
	}
}

export function isAsciiWhitespace(code: number): boolean {
	return code === 32 || (code >= 9 && code <= 13);
}

export const CharCode = {
	Tab: 9,
	LineFeed: 10,
	VerticalTab: 11,
	FormFeed: 12,
	CarriageReturn: 13,
	Space: 32,
	LessThan: 60,
	LeftBracket: 91,
	Backslash: 92,
	RightBracket: 93,
	Underscore: 95,
	Pipe: 124,
} as const;
