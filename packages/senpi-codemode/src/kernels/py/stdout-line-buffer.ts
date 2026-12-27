import { StringDecoder } from "node:string_decoder";

/** Incrementally decodes stdout and emits complete newline-delimited frames. */
export class PythonStdoutLineBuffer {
	#chunks: string[] = [];
	#decoder = new StringDecoder("utf8");

	push(chunk: string | Uint8Array): readonly string[] {
		const text = typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
		if (text.length === 0) return [];
		const lines: string[] = [];
		let start = 0;
		while (start < text.length) {
			const newline = text.indexOf("\n", start);
			if (newline < 0) break;
			this.#chunks.push(text.slice(start, newline + 1));
			lines.push(this.#chunks.join(""));
			this.#chunks = [];
			start = newline + 1;
		}
		if (start < text.length) this.#chunks.push(text.slice(start));
		return lines;
	}

	reset(): void {
		this.#chunks = [];
		this.#decoder.end();
		this.#decoder = new StringDecoder("utf8");
	}
}
