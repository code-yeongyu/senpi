/**
 * Reads the entries of a session file that a trimmed mirror no longer holds, one line at a time and never the whole file
 * (senpi#9978): backward from the mirror's window, or forward from the start. A page costs its own bytes, whatever the
 * size of the file. Every read is asynchronous, through one handle that `close()` releases.
 */
import { type FileHandle, open } from "node:fs/promises";
import { parseSessionEntryLine } from "./session-entry-file.ts";
import type { SessionEntry } from "./session-manager.ts";

const BLOCK_BYTES = 256 * 1024;
const NEWLINE = 10;

/** Where a line starts in the file, and where the next one does. */
export interface LineRange {
	readonly offset: number;
	readonly end: number;
}

interface FileLine extends LineRange {
	readonly bytes: Buffer;
}

export interface OlderEntry extends LineRange {
	readonly entry: SessionEntry;
}

function entryOf(line: FileLine): SessionEntry | undefined {
	const parsed = parseSessionEntryLine(line.bytes.toString("utf8"));
	return parsed === null || parsed.type === "session" ? undefined : parsed;
}

export class OlderSessionEntries {
	private readonly handle: FileHandle;

	private constructor(handle: FileHandle) {
		this.handle = handle;
	}

	static async open(path: string): Promise<OlderSessionEntries> {
		return new OlderSessionEntries(await open(path, "r"));
	}

	async size(): Promise<number> {
		return (await this.handle.stat()).size;
	}

	/** The last line before the offset `end` that holds the entry `id`; undefined when none does. */
	async find(id: string, end: number, signal: AbortSignal): Promise<LineRange | undefined> {
		// An id is written as JSON writes it, so a line without these bytes can't hold it and isn't parsed.
		const written = Buffer.from(JSON.stringify(id));
		for await (const line of this.linesBefore(end)) {
			signal.throwIfAborted();
			if (line.bytes.includes(written) && entryOf(line)?.id === id) return { offset: line.offset, end: line.end };
		}
		return undefined;
	}

	/** The entries before the offset `end` and not before the offset `start`, newest first. */
	async *before(end: number, start = 0): AsyncGenerator<OlderEntry, void, undefined> {
		for await (const line of this.linesBefore(end)) {
			if (line.offset < start) return;
			const entry = entryOf(line);
			if (entry !== undefined) yield { offset: line.offset, end: line.end, entry };
		}
	}

	/** The entries from the offset `start` up to the offset `end`, oldest first. */
	async *between(start: number, end: number): AsyncGenerator<OlderEntry, void, undefined> {
		for await (const line of this.linesBetween(start, end)) {
			const entry = entryOf(line);
			if (entry !== undefined) yield { offset: line.offset, end: line.end, entry };
		}
	}

	close(): Promise<void> {
		return this.handle.close();
	}

	private async block(offset: number, length: number): Promise<Buffer> {
		const buffer = Buffer.allocUnsafe(length);
		let filled = 0;
		while (filled < length) {
			const { bytesRead } = await this.handle.read(buffer, filled, length - filled, offset + filled);
			if (bytesRead === 0) break;
			filled += bytesRead;
		}
		return buffer.subarray(0, filled);
	}

	/** Lines are split on raw bytes: a newline byte never sits inside a UTF-8 sequence, so a cut character is rejoined. */
	private async *linesBefore(end: number): AsyncGenerator<FileLine, void, undefined> {
		let rest: Buffer[] = [];
		for (let at = end; at > 0;) {
			const length = Math.min(BLOCK_BYTES, at);
			at -= length;
			const block = await this.block(at, length);
			let lineEnd = block.length;
			while (lineEnd > 0) {
				const newline = block.lastIndexOf(NEWLINE, lineEnd - 1);
				if (newline === -1) break;
				const bytes = Buffer.concat([block.subarray(newline + 1, lineEnd), ...rest]);
				rest = [];
				lineEnd = newline;
				const offset = at + newline + 1;
				if (bytes.length > 0) yield { offset, end: offset + bytes.length + 1, bytes };
			}
			if (lineEnd > 0) rest = [block.subarray(0, lineEnd), ...rest];
		}
		const bytes = Buffer.concat(rest);
		if (bytes.length > 0) yield { offset: 0, end: bytes.length + 1, bytes };
	}

	private async *linesBetween(start: number, end: number): AsyncGenerator<FileLine, void, undefined> {
		let rest: Buffer[] = [];
		let offset = start;
		for (let at = start; at < end;) {
			const block = await this.block(at, Math.min(BLOCK_BYTES, end - at));
			if (block.length === 0) break;
			at += block.length;
			let lineStart = 0;
			for (let newline = block.indexOf(NEWLINE); newline !== -1; newline = block.indexOf(NEWLINE, lineStart)) {
				const bytes = Buffer.concat([...rest, block.subarray(lineStart, newline)]);
				rest = [];
				lineStart = newline + 1;
				const next = offset + bytes.length + 1;
				if (bytes.length > 0) yield { offset, end: next, bytes };
				offset = next;
			}
			if (lineStart < block.length) rest.push(block.subarray(lineStart));
		}
		const bytes = Buffer.concat(rest);
		if (bytes.length > 0) yield { offset, end: offset + bytes.length + 1, bytes };
	}
}
