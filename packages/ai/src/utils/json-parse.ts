import * as partialJsonModule from "partial-json";

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

function isControlCharacter(char: string): boolean {
	const codePoint = char.codePointAt(0);
	return codePoint !== undefined && codePoint >= 0x00 && codePoint <= 0x1f;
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
		const result = partialJsonModule.parse(partialJson);
		return (result ?? {}) as T;
	} catch {
		try {
			const result = partialJsonModule.parse(repairJson(partialJson));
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

type ObjectFrame = {
	kind: "object";
	obj: Record<string, unknown>;
	phase: "expectKeyOrClose" | "expectKey" | "afterKey" | "expectValue" | "afterValue";
	key: string;
	activeChildKey?: string;
};

type ArrayFrame = {
	kind: "array";
	arr: unknown[];
	phase: "expectValueOrClose" | "expectValue" | "afterValue";
};

type ContainerFrame = ObjectFrame | ArrayFrame;

type StringToken = {
	kind: "string";
	forKey: boolean;
	value: string;
	escape: "none" | "slash" | "unicode";
	hex: string;
};

type PrimitiveToken = {
	kind: "primitive";
	raw: string;
};

type ActiveToken = StringToken | PrimitiveToken;

export type StreamingJsonStats = {
	readonly scannedChars: number;
	readonly fallbackCalls: number;
	readonly fallbackChars: number;
};

const HEX_DIGIT_RE = /^[0-9a-fA-F]$/;
const COMPLETE_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const PARTIAL_EXP_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?[eE][+-]?$/;

function isWhitespaceCode(code: number): boolean {
	return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function setObjectProperty(obj: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
	} else {
		obj[key] = value;
	}
}

function cloneObjectShallow(source: Record<string, unknown>): Record<string, unknown> {
	if (!Object.hasOwn(source, "__proto__")) {
		return { ...source };
	}
	const copy: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		setObjectProperty(copy, key, source[key]);
	}
	return copy;
}

function decodeCompletedPrimitive(raw: string): { ok: true; value: unknown } | { ok: false } {
	if (raw === "true") return { ok: true, value: true };
	if (raw === "false") return { ok: true, value: false };
	if (raw === "null") return { ok: true, value: null };
	if (COMPLETE_NUMBER_RE.test(raw)) {
		const num = Number(raw);
		if (Number.isFinite(num)) return { ok: true, value: num };
	}
	return { ok: false };
}

function decodePartialPrimitive(raw: string): { hasValue: true; value: unknown } | { hasValue: false } {
	if (raw.length === 0) return { hasValue: false };
	if ("true".startsWith(raw)) return { hasValue: true, value: true };
	if ("false".startsWith(raw)) return { hasValue: true, value: false };
	if ("null".startsWith(raw)) return { hasValue: true, value: null };
	if (COMPLETE_NUMBER_RE.test(raw)) {
		const num = Number(raw);
		if (Number.isFinite(num)) return { hasValue: true, value: num };
	}
	if (PARTIAL_EXP_NUMBER_RE.test(raw)) {
		const num = Number(raw.replace(/[eE][+-]?$/, ""));
		if (Number.isFinite(num)) return { hasValue: true, value: num };
	}
	return { hasValue: false };
}

function isPrimitiveStartCode(code: number): boolean {
	// t, f, n, -, 0-9
	return code === 0x74 || code === 0x66 || code === 0x6e || code === 0x2d || (code >= 0x30 && code <= 0x39);
}

function isPrimitiveCharCode(code: number): boolean {
	// a-z, A-Z, 0-9, +, -, .
	return (
		(code >= 0x30 && code <= 0x39) ||
		(code >= 0x61 && code <= 0x7a) ||
		(code >= 0x41 && code <= 0x5a) ||
		code === 0x2b ||
		code === 0x2d ||
		code === 0x2e
	);
}

function isDelimiterCode(code: number): boolean {
	return isWhitespaceCode(code) || code === 0x2c || code === CLOSE_BRACE || code === CLOSE_BRACKET;
}

/**
 * Incrementally parses streamed JSON tool-call arguments in O(N) total time across deltas.
 *
 * Handles general JSON objects and arrays — multiple keys, arbitrarily nested structures,
 * all JSON string escapes (including `\n`, `\"`, `\\`, `\uXXXX` split across delta
 * boundaries), raw control characters, numbers, booleans, and `null` — scanning each
 * incoming character once without reparsing the accumulated prefix. Only genuinely malformed
 * syntax falls back to `parseStreamingJson`.
 */
export class StreamingJsonAccumulator<T = Record<string, unknown>> {
	#raw = "";
	#stack: ContainerFrame[] = [];
	#token?: ActiveToken;
	#root: unknown = undefined;
	#hasRoot = false;
	#done = false;
	#fallback = false;
	#dirty = false;
	#scannedChars = 0;
	#fallbackCalls = 0;
	#fallbackChars = 0;
	#value = {} as T;

	constructor(initial?: string) {
		if (initial) this.replace(initial);
	}

	get raw(): string {
		return this.#raw;
	}

	get stats(): StreamingJsonStats {
		return {
			scannedChars: this.#scannedChars,
			fallbackCalls: this.#fallbackCalls,
			fallbackChars: this.#fallbackChars,
		};
	}

	append(delta: string): T {
		if (!delta) return this.#value;
		this.#raw += delta;
		if (this.#fallback) {
			return this.#runFallback();
		}

		this.#dirty = false;
		if (!this.#consumeDelta(delta)) {
			this.#fallback = true;
			return this.#runFallback();
		}

		if (this.#dirty) {
			this.#value = this.#buildSnapshot() as T;
		}
		return this.#value;
	}

	replace(raw: string): T {
		this.#raw = "";
		this.#stack = [];
		this.#token = undefined;
		this.#root = undefined;
		this.#hasRoot = false;
		this.#done = false;
		this.#fallback = false;
		this.#dirty = false;
		this.#scannedChars = 0;
		this.#fallbackCalls = 0;
		this.#fallbackChars = 0;
		this.#value = {} as T;
		return raw ? this.append(raw) : this.#value;
	}

	#runFallback(): T {
		this.#fallbackCalls += 1;
		this.#fallbackChars += this.#raw.length;
		this.#scannedChars += this.#raw.length;
		this.#value = parseStreamingJson<T>(this.#raw);
		return this.#value;
	}

	#attachCompletedValue(value: unknown): boolean {
		const top = this.#stack[this.#stack.length - 1];
		if (top === undefined) {
			this.#root = value;
			this.#hasRoot = true;
			this.#done = true;
			this.#dirty = true;
			return true;
		}
		if (top.kind === "object") {
			if (top.phase !== "expectValue") return false;
			setObjectProperty(top.obj, top.key, value);
			top.key = "";
			top.phase = "afterValue";
			this.#dirty = true;
			return true;
		}
		if (top.phase !== "expectValueOrClose" && top.phase !== "expectValue") return false;
		top.arr.push(value);
		top.phase = "afterValue";
		this.#dirty = true;
		return true;
	}

	#openContainer(frame: ContainerFrame): boolean {
		const container = frame.kind === "object" ? frame.obj : frame.arr;
		const top = this.#stack[this.#stack.length - 1];
		if (top === undefined) {
			if (this.#hasRoot || this.#done) return false;
			this.#root = container;
			this.#hasRoot = true;
			this.#stack.push(frame);
			this.#dirty = true;
			return true;
		}
		if (top.kind === "object") {
			if (top.phase !== "expectValue") return false;
			const childKey = top.key;
			setObjectProperty(top.obj, childKey, container);
			top.activeChildKey = childKey;
			top.key = "";
			top.phase = "afterValue";
			this.#stack.push(frame);
			this.#dirty = true;
			return true;
		}
		if (top.phase !== "expectValueOrClose" && top.phase !== "expectValue") return false;
		top.arr.push(container);
		top.phase = "afterValue";
		this.#stack.push(frame);
		this.#dirty = true;
		return true;
	}

	#closeContainer(kind: "object" | "array"): boolean {
		const top = this.#stack[this.#stack.length - 1];
		if (top === undefined || top.kind !== kind) return false;
		if (top.kind === "object") {
			if (top.phase !== "expectKeyOrClose" && top.phase !== "afterValue") return false;
		} else {
			if (top.phase !== "expectValueOrClose" && top.phase !== "afterValue") return false;
		}
		this.#stack.pop();
		const parent = this.#stack[this.#stack.length - 1];
		if (parent !== undefined && parent.kind === "object") {
			parent.activeChildKey = undefined;
		}
		if (this.#stack.length === 0) {
			this.#done = true;
		}
		this.#dirty = true;
		return true;
	}

	#consumeDelta(delta: string): boolean {
		let index = 0;
		const length = delta.length;

		while (index < length) {
			const token = this.#token;
			if (token !== undefined) {
				if (token.kind === "string") {
					if (token.escape === "none") {
						const start = index;
						while (index < length) {
							const code = delta.charCodeAt(index);
							if (code === QUOTE || code === BACKSLASH) break;
							index += 1;
						}
						if (index > start) {
							token.value += delta.slice(start, index);
							this.#scannedChars += index - start;
							if (!token.forKey) this.#dirty = true;
						}
						if (index >= length) break;
						const code = delta.charCodeAt(index);
						index += 1;
						this.#scannedChars += 1;
						if (code === BACKSLASH) {
							token.escape = "slash";
							continue;
						}
						// Closing quote
						this.#token = undefined;
						if (token.forKey) {
							const top = this.#stack[this.#stack.length - 1];
							if (top === undefined || top.kind !== "object") return false;
							top.key = token.value;
							top.phase = "afterKey";
						} else if (!this.#attachCompletedValue(token.value)) {
							return false;
						}
						continue;
					}

					if (token.escape === "slash") {
						const ch = delta[index];
						index += 1;
						this.#scannedChars += 1;
						if (ch === "u") {
							token.escape = "unicode";
							token.hex = "";
							continue;
						}
						token.escape = "none";
						switch (ch) {
							case '"':
								token.value += '"';
								break;
							case "\\":
								token.value += "\\";
								break;
							case "/":
								token.value += "/";
								break;
							case "b":
								token.value += "\b";
								break;
							case "f":
								token.value += "\f";
								break;
							case "n":
								token.value += "\n";
								break;
							case "r":
								token.value += "\r";
								break;
							case "t":
								token.value += "\t";
								break;
							default:
								token.value += `\\${ch}`;
								break;
						}
						if (!token.forKey) this.#dirty = true;
						continue;
					}

					// escape === "unicode"
					const ch = delta[index];
					if (HEX_DIGIT_RE.test(ch)) {
						token.hex += ch;
						index += 1;
						this.#scannedChars += 1;
						if (token.hex.length === 4) {
							token.value += String.fromCharCode(Number.parseInt(token.hex, 16));
							token.hex = "";
							token.escape = "none";
							if (!token.forKey) this.#dirty = true;
						}
						continue;
					}
					// Invalid \u escape: emit literal \u + accumulated hex (matching repairJson), re-process ch
					token.value += `\\u${token.hex}`;
					token.hex = "";
					token.escape = "none";
					if (!token.forKey) this.#dirty = true;
					continue;
				}

				// Primitive token (number, true, false, null)
				const start = index;
				while (index < length && isPrimitiveCharCode(delta.charCodeAt(index))) {
					index += 1;
				}
				if (index > start) {
					token.raw += delta.slice(start, index);
					this.#scannedChars += index - start;
					this.#dirty = true;
				}
				if (index >= length) break;
				const nextCode = delta.charCodeAt(index);
				if (!isDelimiterCode(nextCode)) return false;
				const decoded = decodeCompletedPrimitive(token.raw);
				if (!decoded.ok) return false;
				this.#token = undefined;
				if (!this.#attachCompletedValue(decoded.value)) return false;
				continue;
			}

			// Outside tokens: skip whitespace
			const code = delta.charCodeAt(index);
			if (isWhitespaceCode(code)) {
				index += 1;
				this.#scannedChars += 1;
				continue;
			}

			if (this.#done) {
				// Non-whitespace after top-level value completed -> fallback to parseStreamingJson
				return false;
			}

			const top = this.#stack[this.#stack.length - 1];
			if (top === undefined) {
				if (code === OPEN_BRACE) {
					index += 1;
					this.#scannedChars += 1;
					if (!this.#openContainer({ kind: "object", obj: {}, phase: "expectKeyOrClose", key: "" })) return false;
					continue;
				}
				if (code === OPEN_BRACKET) {
					index += 1;
					this.#scannedChars += 1;
					if (!this.#openContainer({ kind: "array", arr: [], phase: "expectValueOrClose" })) return false;
					continue;
				}
				if (code === QUOTE) {
					index += 1;
					this.#scannedChars += 1;
					this.#token = { kind: "string", forKey: false, value: "", escape: "none", hex: "" };
					this.#dirty = true;
					continue;
				}
				if (isPrimitiveStartCode(code)) {
					this.#token = { kind: "primitive", raw: "" };
					continue;
				}
				return false;
			}

			if (top.kind === "object") {
				if (top.phase === "expectKeyOrClose") {
					if (code === CLOSE_BRACE) {
						index += 1;
						this.#scannedChars += 1;
						if (!this.#closeContainer("object")) return false;
						continue;
					}
					if (code === QUOTE) {
						index += 1;
						this.#scannedChars += 1;
						this.#token = { kind: "string", forKey: true, value: "", escape: "none", hex: "" };
						continue;
					}
					return false;
				}
				if (top.phase === "expectKey") {
					if (code === QUOTE) {
						index += 1;
						this.#scannedChars += 1;
						this.#token = { kind: "string", forKey: true, value: "", escape: "none", hex: "" };
						continue;
					}
					return false;
				}
				if (top.phase === "afterKey") {
					if (code === 0x3a /* ':' */) {
						index += 1;
						this.#scannedChars += 1;
						top.phase = "expectValue";
						continue;
					}
					return false;
				}
				if (top.phase === "afterValue") {
					if (code === 0x2c /* ',' */) {
						index += 1;
						this.#scannedChars += 1;
						top.phase = "expectKey";
						continue;
					}
					if (code === CLOSE_BRACE) {
						index += 1;
						this.#scannedChars += 1;
						if (!this.#closeContainer("object")) return false;
						continue;
					}
					return false;
				}
				// top.phase === "expectValue"
				if (
					!this.#startValue(code, () => {
						index += 1;
						this.#scannedChars += 1;
					})
				) {
					return false;
				}
				continue;
			}

			// top.kind === "array"
			if (top.phase === "expectValueOrClose" && code === CLOSE_BRACKET) {
				index += 1;
				this.#scannedChars += 1;
				if (!this.#closeContainer("array")) return false;
				continue;
			}
			if (top.phase === "afterValue") {
				if (code === 0x2c /* ',' */) {
					index += 1;
					this.#scannedChars += 1;
					top.phase = "expectValue";
					continue;
				}
				if (code === CLOSE_BRACKET) {
					index += 1;
					this.#scannedChars += 1;
					if (!this.#closeContainer("array")) return false;
					continue;
				}
				return false;
			}
			if (
				!this.#startValue(code, () => {
					index += 1;
					this.#scannedChars += 1;
				})
			) {
				return false;
			}
		}

		return true;
	}

	#startValue(code: number, advance: () => void): boolean {
		if (code === QUOTE) {
			advance();
			this.#token = { kind: "string", forKey: false, value: "", escape: "none", hex: "" };
			this.#dirty = true;
			return true;
		}
		if (code === OPEN_BRACE) {
			advance();
			return this.#openContainer({ kind: "object", obj: {}, phase: "expectKeyOrClose", key: "" });
		}
		if (code === OPEN_BRACKET) {
			advance();
			return this.#openContainer({ kind: "array", arr: [], phase: "expectValueOrClose" });
		}
		if (isPrimitiveStartCode(code)) {
			this.#token = { kind: "primitive", raw: "" };
			return true;
		}
		return false;
	}

	#buildSnapshot(): unknown {
		let leafHasValue = false;
		let leafValue: unknown = undefined;
		const token = this.#token;
		if (token !== undefined) {
			if (token.kind === "string" && !token.forKey) {
				leafHasValue = true;
				leafValue = token.value;
			} else if (token.kind === "primitive") {
				const decoded = decodePartialPrimitive(token.raw);
				if (decoded.hasValue) {
					leafHasValue = true;
					leafValue = decoded.value;
				}
			}
		}

		if (this.#stack.length === 0) {
			if (this.#hasRoot) {
				if (Array.isArray(this.#root)) return [...this.#root];
				if (typeof this.#root === "object" && this.#root !== null) {
					return cloneObjectShallow(this.#root as Record<string, unknown>);
				}
				return this.#root;
			}
			return leafHasValue ? leafValue : {};
		}

		// Clone only the active root-to-leaf path so previously published snapshots remain immutable in O(depth).
		const clones: Array<Record<string, unknown> | unknown[]> = this.#stack.map((frame) =>
			frame.kind === "object" ? cloneObjectShallow(frame.obj) : [...frame.arr],
		);

		for (let depth = this.#stack.length - 1; depth > 0; depth -= 1) {
			const parentFrame = this.#stack[depth - 1];
			const parentClone = clones[depth - 1];
			const childClone = clones[depth];
			if (parentFrame.kind === "object" && !Array.isArray(parentClone)) {
				if (parentFrame.activeChildKey !== undefined) {
					setObjectProperty(parentClone, parentFrame.activeChildKey, childClone);
				}
			} else if (parentFrame.kind === "array" && Array.isArray(parentClone) && parentClone.length > 0) {
				parentClone[parentClone.length - 1] = childClone;
			}
		}

		if (leafHasValue) {
			const topFrame = this.#stack[this.#stack.length - 1];
			const topClone = clones[clones.length - 1];
			if (topFrame.kind === "object" && topFrame.phase === "expectValue" && !Array.isArray(topClone)) {
				setObjectProperty(topClone, topFrame.key, leafValue);
			} else if (topFrame.kind === "array" && Array.isArray(topClone)) {
				topClone.push(leafValue);
			}
		}

		return clones[0];
	}
}
