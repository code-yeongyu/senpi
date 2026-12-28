/**
 * Parses a session line from its bytes with long `data` payloads (base64 images) kept out of the decoded text. One
 * character above U+00FF anywhere in a line makes the engine store the line, and every string parsed from it, with two
 * bytes per character, so a Korean caption doubled the memory of the image beside it. Payloads are cut out before the
 * text is decoded and put back as one-byte strings, or left out when the reader asked for no images.
 */
import { randomBytes } from "node:crypto";
import { isAscii } from "node:buffer";
import { parseSessionEntryLine } from "./session-entry-file.ts";
import type { FileEntry } from "./session-manager.ts";

/** A quote inside a JSON string is always escaped, so these bytes only ever open a `data` field. */
const DATA_FIELD = Buffer.from('"data":"');
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MIN_PAYLOAD_BYTES = 32 * 1024;
const PLACEHOLDER = `senpi-payload-${randomBytes(12).toString("hex")}:`;

export interface SessionLineReadOptions {
	/** Leaves long image payloads in the file: the image part keeps its place and type, with an empty `data`. */
	readonly withoutImages?: boolean;
}

/** The raw bytes of each long `data` value that decodes to itself: ASCII, no escape, no hole a crash left. */
function payloadsOf(line: Buffer): (readonly [start: number, end: number])[] {
	const payloads: (readonly [number, number])[] = [];
	if (line.length < MIN_PAYLOAD_BYTES) return payloads;
	for (let at = line.indexOf(DATA_FIELD); at !== -1;) {
		const start = at + DATA_FIELD.length;
		const end = line.indexOf(QUOTE, start);
		if (end === -1) break;
		const value = line.subarray(start, end);
		if (value.length >= MIN_PAYLOAD_BYTES && isAscii(value) && !value.includes(BACKSLASH) && !value.includes(0))
			payloads.push([start, end]);
		at = line.indexOf(DATA_FIELD, end);
	}
	return payloads;
}

/** Puts the payloads back into a parsed entry, without the call stack: an entry nests as deep as a tool's result. */
function restorePayloads(entry: object, payload: (index: number) => string, withoutImages: boolean): void {
	const pending: object[] = [entry];
	for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
		for (const [key, value] of Object.entries(node)) {
			if (typeof value === "object" && value !== null) pending.push(value);
			else if (key === "data" && typeof value === "string" && value.startsWith(PLACEHOLDER)) {
				const omitted = withoutImages && Reflect.get(node, "type") === "image";
				Reflect.set(node, key, omitted ? "" : payload(Number(value.slice(PLACEHOLDER.length))));
			}
		}
	}
}

/** The entry `line` holds, as `parseSessionEntryLine` reads it from the decoded text. */
export function parseSessionEntryBytes(line: Buffer, options: SessionLineReadOptions = {}): FileEntry | null {
	const payloads = payloadsOf(line);
	if (payloads.length === 0) return parseSessionEntryLine(line.toString("utf8"));
	const pieces: string[] = [];
	let from = 0;
	for (const [index, [start, end]] of payloads.entries()) {
		pieces.push(line.toString("utf8", from, start), PLACEHOLDER, String(index));
		from = end;
	}
	pieces.push(line.toString("utf8", from));
	const entry = parseSessionEntryLine(pieces.join(""));
	if (entry === null) return null;
	const payload = (index: number): string => {
		const [start, end] = payloads[index] ?? [0, 0];
		return line.toString("latin1", start, end);
	};
	restorePayloads(entry, payload, options.withoutImages === true);
	return entry;
}
