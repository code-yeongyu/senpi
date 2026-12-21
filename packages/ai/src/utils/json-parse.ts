import { parse as partialParse } from "partial-json";

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

function isControlCharacter(char: string): boolean {
	const codePoint = char.codePointAt(0);
	return codePoint !== undefined && codePoint >= 0x00 && codePoint <= 0x1f;
}

function isJsonWhitespace(char: string): boolean {
	const code = char.charCodeAt(0);
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function escapeControlCharacter(char: string): string {
	switch (char) {
		case "\b":
			return "\\b";
		case "\f":
			return "\\f";
		case "\n":
			return "\\n";
		case "\r":
			return "\\r";
		case "\t":
			return "\\t";
		default:
			return `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0") ?? "0000"}`;
	}
}

/**
 * Repairs malformed JSON string literals by:
 * - escaping raw control characters inside strings
 * - doubling backslashes before invalid escape characters
 */
export function repairJson(json: string): string {
	let repaired = "";
	let inString = false;

	for (let index = 0; index < json.length; index++) {
		const char = json[index];

		if (!inString) {
			repaired += char;
			if (char === '"') {
				inString = true;
			}
			continue;
		}

		if (char === '"') {
			repaired += char;
			inString = false;
			continue;
		}

		if (char === "\\") {
			const nextChar = json[index + 1];
			if (nextChar === undefined) {
				repaired += "\\\\";
				continue;
			}

			if (nextChar === "u") {
				const unicodeDigits = json.slice(index + 2, index + 6);
				if (/^[0-9a-fA-F]{4}$/.test(unicodeDigits)) {
					repaired += `\\u${unicodeDigits}`;
					index += 5;
					continue;
				}
			}

			if (VALID_JSON_ESCAPES.has(nextChar)) {
				repaired += `\\${nextChar}`;
				index += 1;
				continue;
			}

			repaired += "\\\\";
			continue;
		}

		repaired += isControlCharacter(char) ? escapeControlCharacter(char) : char;
	}

	return repaired;
}

export function parseJsonWithRepair<T>(json: string): T {
	try {
		return JSON.parse(json) as T;
	} catch (error) {
		const repairedJson = repairJson(json);
		if (repairedJson !== json) {
			return JSON.parse(repairedJson) as T;
		}
		throw error;
	}
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const OPEN_BRACKET = 0x5b;
const CLOSE_BRACKET = 0x5d;

/**
 * True when `json` ends inside a string or leaves more `{`/`[` open than it closes outside strings. No complete JSON
 * text does either, and `repairJson` rewrites only string contents while keeping the same string boundaries, so
 * `JSON.parse` throws for the text and for its repair alike.
 */
function endsIncomplete(json: string): boolean {
	let depth = 0;
	for (let index = 0; index < json.length; index++) {
		const code = json.charCodeAt(index);
		if (code === QUOTE) {
			const end = closingQuote(json, index);
			if (end === -1) return true;
			index = end;
		} else if (code === OPEN_BRACE || code === OPEN_BRACKET) {
			depth++;
		} else if (code === CLOSE_BRACE || code === CLOSE_BRACKET) {
			depth--;
		}
	}
	return depth > 0;
}

/** The quote that closes the string opened at `open`, or -1. A quote after an odd run of backslashes is escaped. */
function closingQuote(json: string, open: number): number {
	let quote = json.indexOf('"', open + 1);
	while (quote !== -1) {
		let backslashes = 0;
		while (json.charCodeAt(quote - 1 - backslashes) === BACKSLASH) backslashes++;
		if (backslashes % 2 === 0) return quote;
		quote = json.indexOf('"', quote + 1);
	}
	return -1;
}

function parsePartialJson<T>(partialJson: string): T {
	try {
		const result = partialParse(partialJson);
		return (result ?? {}) as T;
	} catch {
		try {
			const result = partialParse(repairJson(partialJson));
			return (result ?? {}) as T;
		} catch {
			return {} as T;
		}
	}
}

/**
 * Attempts to parse potentially incomplete JSON during streaming.
 * Always returns a valid object, even if the JSON is incomplete.
 *
 * @param partialJson The partial JSON string from streaming
 * @returns Parsed object or empty object if parsing fails
 */
export function parseStreamingJson<T = Record<string, unknown>>(partialJson: string | undefined): T {
	if (!partialJson || partialJson.trim() === "") {
		return {} as T;
	}
	// Almost every streamed prefix is incomplete: skip the parse and repair attempts that could only throw.
	if (endsIncomplete(partialJson)) return parsePartialJson<T>(partialJson);

	try {
		return parseJsonWithRepair<T>(partialJson);
	} catch {
		return parsePartialJson<T>(partialJson);
	}
}

type PlainStringObjectState = {
	key: string;
	value: string;
	stage: "string" | "closed";
};

type PlainStringPrefixStage =
	| "leadingWhitespace"
	| "openBraceWhitespace"
	| "key"
	| "afterKeyWhitespace"
	| "afterColonWhitespace"
	| "string";

/**
 * Incrementally tracks the common Responses function-call shape `{ "key": "plain text" }`.
 *
 * The parser deliberately has a narrow fast path. Any escape, nested value, second property,
 * malformed prefix, or other unsupported syntax switches to `parseStreamingJson` so callers keep
 * exactly the previous partial-JSON semantics.
 */
export class StreamingJsonAccumulator<T = Record<string, unknown>> {
	#raw = "";
	#state?: PlainStringObjectState;
	#prefixStage: PlainStringPrefixStage = "leadingWhitespace";
	#prefixKey = "";
	#fallback = false;
	#value = {} as T;

	constructor(initial?: string) {
		if (initial) this.replace(initial);
	}

	get raw(): string {
		return this.#raw;
	}

	append(delta: string): T {
		if (!delta) return this.#value;
		this.#raw += delta;
		if (this.#fallback) {
			this.#value = parseStreamingJson<T>(this.#raw);
			return this.#value;
		}

		for (const char of delta) {
			if (!this.#consume(char)) {
				this.#fallback = true;
				this.#value = parseStreamingJson<T>(this.#raw);
				return this.#value;
			}
		}

		if (this.#state) this.#value = { [this.#state.key]: this.#state.value } as T;
		return this.#value;
	}

	replace(raw: string): T {
		this.#raw = "";
		this.#state = undefined;
		this.#prefixStage = "leadingWhitespace";
		this.#prefixKey = "";
		this.#fallback = false;
		this.#value = {} as T;
		return raw ? this.append(raw) : this.#value;
	}

	#consume(char: string): boolean {
		if (this.#state) {
			if (this.#state.stage === "string") {
				if (char === "\\" || isControlCharacter(char)) return false;
				if (char === '"') {
					this.#state.stage = "closed";
					return true;
				}
				this.#state.value += char;
				return true;
			}
			// Once the string closes, only the optional object terminator and whitespace are valid
			// for this narrow shape. A second property or any other token falls back.
			if (char === "}" || isJsonWhitespace(char)) return true;
			return false;
		}

		switch (this.#prefixStage) {
			case "leadingWhitespace":
				if (isJsonWhitespace(char)) return true;
				if (char !== "{") return false;
				this.#prefixStage = "openBraceWhitespace";
				return true;
			case "openBraceWhitespace":
				if (isJsonWhitespace(char)) return true;
				if (char !== '"') return false;
				this.#prefixStage = "key";
				return true;
			case "key":
				if (char === "\\" || isControlCharacter(char)) return false;
				if (char === '"') {
					this.#prefixStage = "afterKeyWhitespace";
					return true;
				}
				this.#prefixKey += char;
				return true;
			case "afterKeyWhitespace":
				if (isJsonWhitespace(char)) return true;
				if (char !== ":") return false;
				this.#prefixStage = "afterColonWhitespace";
				return true;
			case "afterColonWhitespace":
				if (/\s/.test(char)) return true;
				if (char !== '"') return false;
				this.#state = { key: this.#prefixKey, value: "", stage: "string" };
				this.#prefixStage = "string";
				return true;
			case "string":
				return false;
		}
	}
}
