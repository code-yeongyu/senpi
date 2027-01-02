import { Buffer } from "node:buffer";

/**
 * The decoded output a terminal session keeps for delta reads and `view:"log"`: the last `limit` chars, and a
 * count of the chars dropped before them. `retain` lowers the limit once the output is delivered.
 *
 * Cutting copies all of the kept text, so `append` cuts once per quarter limit instead of on every PTY chunk
 * (senpi#9579). Every read cuts first: a reader never sees more than `limit` chars.
 */
export class SessionOutputBuffer {
	#limit: number;
	#text = "";
	#dropped = 0;

	constructor(limit: number) {
		this.#limit = limit;
	}

	/** Chars appended so far, the dropped ones included. */
	get total(): number {
		return this.#dropped + this.#text.length;
	}

	get dropped(): number {
		this.trim();
		return this.#dropped;
	}

	get text(): string {
		this.trim();
		return this.#text;
	}

	append(text: string): void {
		this.#text += text;
		if (this.#text.length > this.#limit + this.#limit / 4) this.trim();
	}

	trim(): void {
		const overflow = this.#text.length - this.#limit;
		if (overflow <= 0) return;
		this.#text = detachedCopy(this.#text.slice(overflow));
		this.#dropped += overflow;
	}

	/** Permanently lower the kept limit, counting everything cut from the front as dropped. */
	retain(limit: number): void {
		if (limit >= this.#limit) return;
		this.#limit = limit;
		this.trim();
	}
}

/**
 * A slice keeps the whole string it was cut from alive. Both round trips are lossless, lone surrogates included;
 * latin1 keeps text that fits it at one byte per char.
 */
function detachedCopy(slice: string): string {
	const encoding = /[\u0100-\uffff]/.test(slice) ? "utf16le" : "latin1";
	return Buffer.from(slice, encoding).toString(encoding);
}
