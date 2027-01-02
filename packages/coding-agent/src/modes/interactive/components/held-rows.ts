/**
 * Every `HeldRows` of the engine copy that owns the terminal together holds at most this much: 2 bytes per UTF-16 code
 * unit of the rows and their keys plus 8 per line slot, the estimate the rendered-lines cache uses. Picture rows are
 * one-byte strings, so their real size is about half.
 */
const MAX_HELD_BYTES = 128 * 1024 * 1024;
const BYTES_PER_LINE_SLOT = 8;
let heldBytes = 0;

export function lineArrayBytes(lines: readonly string[]): number {
	let bytes = lines.length * BYTES_PER_LINE_SLOT;
	for (const line of lines) bytes += line.length * 2;
	return bytes;
}

/**
 * Rows that do not change while something next to them animates, held from frame to frame (senpi#10277). An LRU cache
 * smaller than what one frame draws misses on every row of it, so these are never evicted: rows past the limit are
 * refused, and the rows already held stay.
 */
export class HeldRows {
	#rows:
		| { readonly width: number; readonly key: string; readonly lines: readonly string[]; readonly bytes: number }
		| undefined;
	readonly #onChange: (lines: number, bytes: number) => void;

	/** `onChange` gets how many lines and line bytes were added, or with negative figures released. */
	constructor(onChange: (lines: number, bytes: number) => void = () => {}) {
		this.#onChange = onChange;
	}

	read(width: number, key: string): readonly string[] | undefined {
		return this.#rows?.width === width && this.#rows.key === key ? this.#rows.lines : undefined;
	}

	hold(width: number, key: string, lines: readonly string[]): boolean {
		this.release();
		const bytes = lineArrayBytes(lines);
		const charged = bytes + key.length * 2;
		if (heldBytes + charged > MAX_HELD_BYTES) return false;
		this.#rows = { width, key, lines: [...lines], bytes };
		heldBytes += charged;
		this.#onChange(lines.length, bytes);
		return true;
	}

	release(): void {
		const rows = this.#rows;
		if (rows === undefined) return;
		this.#rows = undefined;
		heldBytes -= rows.bytes + rows.key.length * 2;
		this.#onChange(-rows.lines.length, -rows.bytes);
	}
}
