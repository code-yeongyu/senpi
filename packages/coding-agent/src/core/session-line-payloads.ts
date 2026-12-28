/**
 * Parses a session line from its bytes with long `data` payloads (base64 images) kept out of the decoded text. One
 * character above U+00FF anywhere in a line makes the engine store the line, and every string parsed from it, with two
 * bytes per character, so a Korean caption doubled the memory of the image beside it. Payloads are cut out before the
 * text is decoded and put back as one-byte strings: at once, or left out when the reader asked for no images, or on
 * first use when the line is only loaded to be indexed.
 */
import { isAscii } from "node:buffer";
import { randomBytes } from "node:crypto";
import { parseSessionEntryLine } from "./session-entry-file.ts";
import type { FileEntry } from "./session-manager.ts";

/** A quote inside a JSON string is always escaped, so these bytes only ever open a `data` field. */
const DATA_FIELD = Buffer.from('"data":"');
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MIN_PAYLOAD_BYTES = 32 * 1024;
const PLACEHOLDER = `senpi-payload-${randomBytes(12).toString("hex")}:`;

/** How much of an image that stays in the file its reader still gets: enough of its start to tell its size. */
const OMITTED_IMAGE_HEAD_CHARS = 16 * 1024;
const OMITTED_IMAGE_HEAD = Symbol.for("senpi.omittedImageHead");

/**
 * The first characters of the base64 of an image that a `withoutImages` read left in the file, or undefined for a
 * part that was not read that way. It is under a symbol: it follows the part through a spread and is in no serialized
 * form of it.
 */
export function omittedImageHead(part: object): string | undefined {
	const head: unknown = Reflect.get(part, OMITTED_IMAGE_HEAD);
	return typeof head === "string" ? head : undefined;
}

export interface SessionLineReadOptions {
	/** Leaves long image payloads in the file: the image part keeps its place and type, with an empty `data`. */
	readonly withoutImages?: boolean;
}

type PayloadRange = readonly [start: number, end: number];

/**
 * The raw bytes of each long `data` value that decodes to itself: ASCII, no escape, no hole a crash left. A line cut
 * inside such a value (the next quote then belongs to whatever was appended after it) does not parse around it, and is
 * parsed whole instead (`parseLineAroundPayloads`).
 */
export function longPayloads(line: Buffer): PayloadRange[] {
	const payloads: PayloadRange[] = [];
	if (line.length < MIN_PAYLOAD_BYTES) return payloads;
	for (let at = line.indexOf(DATA_FIELD); at !== -1;) {
		const start = at + DATA_FIELD.length;
		const end = line.indexOf(QUOTE, start);
		if (end === -1) break;
		const value = line.subarray(start, end);
		// A quote after a backslash is inside a key that ends in `"data`: it does not open a `data` field.
		const opensField = at === 0 || line[at - 1] !== BACKSLASH;
		if (
			opensField &&
			value.length >= MIN_PAYLOAD_BYTES &&
			isAscii(value) &&
			!value.includes(BACKSLASH) &&
			!value.includes(0)
		)
			payloads.push([start, end]);
		at = line.indexOf(DATA_FIELD, end);
	}
	return payloads;
}

/** Visits every placeholder a parsed line holds, without the call stack: an entry nests as deep as a tool's result. */
function eachPlaceholder(root: object, visit: (node: object, key: string, index: number) => void): void {
	const pending: object[] = [root];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		for (const [key, value] of Object.entries(node)) {
			if (typeof value === "object" && value !== null) pending.push(value);
			else if (key === "data" && typeof value === "string" && value.startsWith(PLACEHOLDER))
				visit(node, key, Number(value.slice(PLACEHOLDER.length)));
		}
	}
}

/** The payloads of a line that was parsed around them. The line's bytes stay in memory while a payload is deferred. */
export class LinePayloads {
	private readonly line: Buffer;
	private readonly ranges: readonly PayloadRange[];

	constructor(line: Buffer, ranges: readonly PayloadRange[]) {
		this.line = line;
		this.ranges = ranges;
	}

	private text(index: number): string {
		const [start, end] = this.ranges[index] ?? [0, 0];
		return this.line.toString("latin1", start, end);
	}

	/**
	 * Puts every payload `target` still names back as its string. For `withoutImages` an image's is left empty, and
	 * the image part gets the head of it (`omittedImageHead`).
	 */
	restore(target: object, withoutImages = false): void {
		eachPlaceholder(target, (node, key, index) => {
			const omitted = withoutImages && Reflect.get(node, "type") === "image";
			Reflect.set(node, key, omitted ? "" : this.text(index));
			if (!omitted) return;
			const [start, end] = this.ranges[index] ?? [0, 0];
			const head = this.line.toString("latin1", start, Math.min(end, start + OMITTED_IMAGE_HEAD_CHARS));
			Object.defineProperty(node, OMITTED_IMAGE_HEAD, { value: head, enumerable: true, configurable: true });
		});
	}

	/**
	 * Puts every payload `target` still names back as a value that is read from the line on first use. A load that
	 * only indexes the entry never builds the megabytes of its images; whoever reads the field gets the same string.
	 */
	defer(target: object): void {
		eachPlaceholder(target, (node, key, index) => {
			// Dropped once read, so the line's bytes go with the last of its payloads.
			let source: LinePayloads | undefined = this;
			let value: string | undefined;
			Object.defineProperty(node, key, {
				enumerable: true,
				configurable: true,
				get: () => {
					if (source !== undefined) {
						value = source.text(index);
						source = undefined;
					}
					return value;
				},
				set: (next: unknown) => {
					Object.defineProperty(node, key, { value: next, writable: true, enumerable: true, configurable: true });
				},
			});
		});
	}
}

/**
 * The entry of a line with long payloads, parsed from the text around them: the payloads are still placeholders, for
 * `LinePayloads` to put back. Undefined when that text is no JSON object, so the caller parses the whole line as it
 * always was, with its recovery of a torn line.
 */
export function parseLineAroundPayloads(
	line: Buffer,
	ranges: readonly PayloadRange[],
	decode: (bytes: Buffer) => string,
): { readonly entry: FileEntry; readonly text: string; readonly payloads: LinePayloads } | undefined {
	const pieces: string[] = [];
	let from = 0;
	for (const [index, [start, end]] of ranges.entries()) {
		pieces.push(decode(line.subarray(from, start)), PLACEHOLDER, String(index));
		from = end;
	}
	pieces.push(decode(line.subarray(from)));
	const text = pieces.join("");
	let entry: unknown;
	try {
		entry = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (typeof entry !== "object" || entry === null) return undefined;
	// A payload is put back where the entry holds its placeholder under a `data` key. Whatever the bytes looked like,
	// a line whose entry does not hold every one of them there is parsed whole, so no placeholder can be left behind.
	let held = 0;
	eachPlaceholder(entry, () => {
		held++;
	});
	if (held !== ranges.length) return undefined;
	return { entry: entry as FileEntry, text, payloads: new LinePayloads(line, ranges) };
}

/** The entry `line` holds, as `parseSessionEntryLine` reads it from the decoded text. */
export function parseSessionEntryBytes(line: Buffer, options: SessionLineReadOptions = {}): FileEntry | null {
	const ranges = longPayloads(line);
	const parsed =
		ranges.length > 0 ? parseLineAroundPayloads(line, ranges, (bytes) => bytes.toString("utf8")) : undefined;
	if (parsed === undefined) return parseSessionEntryLine(line.toString("utf8"));
	parsed.payloads.restore(parsed.entry, options.withoutImages === true);
	return parsed.entry;
}
