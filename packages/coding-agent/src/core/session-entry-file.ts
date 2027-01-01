/**
 * Reading a session JSONL file into entries, shared by the synchronous loader and the
 * time-sliced one a multi-session host uses, so both parse byte-for-byte the same way.
 *
 * A host runs every session on one event loop: parsing a 231 MB transcript in one go held
 * every other session's requests for seconds (senpi#3518). `loadEntriesFromFileAsync` reads
 * with asynchronous I/O and hands the loop back whenever its slice budget is spent.
 */
import { isUtf8 } from "node:buffer";
import { closeSync, existsSync, fstatSync, ftruncateSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { normalizePath } from "../utils/paths.ts";
import { EventLoopSlicer } from "./event-loop-slicer.ts";
import {
	captureAndCloseFileIdentity,
	captureFileIdentity,
	LoadedBaseHash,
	loadedFileIdentities,
} from "./session-file-identity.ts";
import { type LinePayloads, longPayloads, parseLineAroundPayloads } from "./session-line-payloads.ts";
import type { FileEntry } from "./session-manager.ts";
import { entryAfterTornPrefix } from "./session-torn-line.ts";
import { backupTornBytes, type SessionRecovery, type SessionRecoveryCause } from "./session-write-recovery.ts";

export const SESSION_READ_BUFFER_SIZE = 1024 * 1024;

export function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// A malformed line is skipped, except for a whole entry another writer appended after a torn fragment.
		return entryAfterTornPrefix<FileEntry>(line)?.entry ?? null;
	}
}

/**
 * Keeps a just-parsed entry resident in its content-free form, indexed by its line's byte range and read back
 * asynchronously when a reader awaits it (senpi#3968, senpi#7775). A load hands it every parsed line in file order.
 */
export interface SessionEntryPager {
	/**
	 * `line` is the text the entry was parsed from. An entry parsed around long payloads comes with `payloads`: its
	 * `data` fields still hold placeholders, and whatever is kept of it must have them put back.
	 */
	page(entry: FileEntry, offset: number, length: number, line: string, payloads?: LinePayloads): FileEntry;
	/** How many lines the load indexed. */
	readonly count: number;
}

/** The pager a load ran its entries through, keyed by the entries it returned (like the file identities). */
export const loadedPages = new WeakMap<readonly FileEntry[], SessionEntryPager>();
/** Actual bytes consumed by the loader, including lines the parser rejected. */
export const loadedFileSizes = new WeakMap<readonly FileEntry[], number>();

/**
 * The byte range of each line a `SessionLineSplitter` returns for the same chunks. A newline byte never sits inside a
 * UTF-8 sequence and always decodes to one "\n", so raw newlines mark the decoded lines exactly.
 */
export class LineByteRanges {
	private start = 0;
	private seen = 0;

	/** Start and length of every line `chunk` completes, flattened in order. */
	push(chunk: Buffer): number[] {
		const bounds: number[] = [];
		for (let at = chunk.indexOf(10); at !== -1; at = chunk.indexOf(10, at + 1)) {
			const end = this.seen + at;
			bounds.push(this.start, end - this.start);
			this.start = end + 1;
		}
		this.seen += chunk.length;
		return bounds;
	}

	/** The final line's range, after the last newline. */
	finish(): [number, number] {
		return [this.start, this.seen - this.start];
	}
}

export class SessionLineSplitter {
	private readonly decoder = new StringDecoder("utf8");
	private pending = "";

	push(chunk: Buffer): string[] {
		// The unfinished prefix has no newline. Searching the concatenation would flatten and rescan it on every read.
		const text = this.decoder.write(chunk);
		const first = text.indexOf("\n");
		if (first === -1) {
			this.pending += text;
			return [];
		}
		const lines = [this.pending + text.slice(0, first)];
		let start = first + 1;
		for (let end = text.indexOf("\n", start); end !== -1; end = text.indexOf("\n", start)) {
			lines.push(text.slice(start, end));
			start = end + 1;
		}
		this.pending = text.slice(start);
		return lines;
	}

	finish(): string {
		return this.pending + this.decoder.end();
	}
}

/** One line of a file as bytes: a view of the memory it was read into. */
interface LineBytes {
	readonly bytes: Buffer;
	readonly offset: number;
	/** Whether `bytes` stays as it is. A line in the reused read buffer is valid until the next read. */
	readonly owned: boolean;
}

/**
 * Room for a line that does not fit the read buffer: most screenshots' lines fit, and a longer one doubles it. Each of
 * these buffers is filled once and then waits for the collector, so they are no larger than they have to be.
 */
const LONG_LINE_BUFFER_SIZE = 4 * 1024 * 1024;

/**
 * Reads a session file as its lines without decoding them: the lines `SessionLineSplitter` returns for the same
 * bytes, with the offsets `LineByteRanges` counts. A loader decodes a line only around its long payloads, so megabytes
 * of base64 are not turned into text just to be indexed.
 *
 * The reader owns the memory the file is read into. Short lines pass through one reused buffer. A line that outgrows
 * it continues in a long-line buffer that is filled once and never reused, so a screenshot's line is read into place:
 * it is neither collected in pieces nor joined.
 */
export class SessionLineBytes {
	private readonly short = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);
	private buffer = this.short;
	/** The unfinished line is `buffer[start, end)`, and starts at `offset` in the file. */
	private start = 0;
	private end = 0;
	private offset = 0;

	/** Where the next read goes. */
	target(): { readonly buffer: Buffer; readonly offset: number; readonly length: number } {
		if (this.end === this.buffer.length) this.makeRoom();
		const length = Math.min(SESSION_READ_BUFFER_SIZE, this.buffer.length - this.end);
		return { buffer: this.buffer, offset: this.end, length };
	}

	/** The lines the last read completed, after it put `bytesRead` bytes at `target()`. */
	push(bytesRead: number): LineBytes[] {
		const lines: LineBytes[] = [];
		const read = this.buffer.subarray(0, this.end + bytesRead);
		for (let at = read.indexOf(10, this.end); at !== -1; at = read.indexOf(10, this.start)) {
			lines.push(this.line(at));
			this.offset += at + 1 - this.start;
			this.start = at + 1;
		}
		this.end = read.length;
		return lines;
	}

	/** The final line, after the last newline. */
	finish(): LineBytes {
		return this.line(this.end);
	}

	private line(end: number): LineBytes {
		return { bytes: this.buffer.subarray(this.start, end), offset: this.offset, owned: this.buffer !== this.short };
	}

	/** The buffer is full: the unfinished line moves to the start of one with room for more of it. */
	private makeRoom(): void {
		const pending = this.buffer.subarray(this.start, this.end);
		const next =
			pending.length <= this.short.length / 2
				? this.short
				: Buffer.allocUnsafe(Math.max(LONG_LINE_BUFFER_SIZE, 2 * pending.length));
		// Within the short buffer this moves bytes towards its start, which `copy` does in place.
		pending.copy(next);
		this.buffer = next;
		this.start = 0;
		this.end = pending.length;
	}
}

/** Decodes one line, or a part of one that starts and ends at ASCII, as the stream decoder decodes it in place. */
function lineDecoder(): (bytes: Buffer) => string {
	const decoder = new StringDecoder("utf8");
	return (bytes) => decoder.write(bytes) + decoder.end();
}

/** A parsed line becomes an entry; a capturing load fingerprints its stored id and original line (RULING-72). */
function countEntry(
	entries: FileEntry[],
	line: LineBytes,
	decode: (bytes: Buffer) => string,
	base: LoadedBaseHash | undefined,
	pager?: SessionEntryPager,
): void {
	const { bytes, offset } = line;
	const ranges = longPayloads(bytes);
	// Payloads read later are read from the line's bytes, which then have to outlive this read.
	const around =
		ranges.length > 0 ? parseLineAroundPayloads(line.owned ? bytes : Buffer.from(bytes), ranges, decode) : undefined;
	const text = around ? around.text : decode(bytes);
	const entry = around ? around.entry : parseSessionEntryLine(text);
	if (!entry) return;
	if (!pager) around?.payloads.restore(entry);
	const stored = pager ? pager.page(entry, offset, bytes.length, text, around?.payloads) : entry;
	entries.push(stored);
	if (!base) return;
	// Valid UTF-8 is byte-identical to its decoded text. A malformed line is fingerprinted as that text, with its
	// replacement characters.
	base.add(isUtf8(bytes) ? bytes : decode(bytes), stored);
}

function acceptSessionEntries(entries: FileEntry[]): FileEntry[] {
	if (entries.length === 0) return entries;
	const header = entries[0];
	if (header?.type !== "session" || typeof header.id !== "string") {
		const rejected: FileEntry[] = [];
		loadedFileSizes.set(rejected, loadedFileSizes.get(entries) ?? 0);
		return rejected;
	}
	return entries;
}

/** Exported for testing */
export function loadEntriesFromFile(filePath: string, captureIdentity = false, pager?: SessionEntryPager): FileEntry[] {
	return notePages(acceptSessionEntries(readRawEntriesFromFile(filePath, captureIdentity, pager)), pager);
}

function notePages(entries: FileEntry[], pager: SessionEntryPager | undefined): FileEntry[] {
	if (pager && entries.length > 0) loadedPages.set(entries, pager);
	return entries;
}

/** What `forkFrom` found in its source: the entries, whether the file had a header, and why it cannot be forked. */
export type ForkSource =
	| { readonly kind: "session"; readonly entries: FileEntry[] }
	| { readonly kind: "headerless"; readonly entries: FileEntry[] }
	| { readonly kind: "empty" }
	| { readonly kind: "not-a-session" };

const isSessionShapedEntry = (entry: FileEntry): boolean => {
	const candidate = entry as { type?: unknown; id?: unknown; parentId?: unknown };
	return (
		typeof candidate.type === "string" &&
		candidate.type !== "session" &&
		typeof candidate.id === "string" &&
		(candidate.parentId === null || typeof candidate.parentId === "string")
	);
};

/**
 * Read the source of a fork. A file whose line-1 header was lost but whose every other line is a session
 * entry (`type`, `id`, `parentId`) is still a whole conversation, and a fork writes its own new header anyway,
 * so it is forked rather than refused (omo#10375). Anything else that is not a headed session is reported as
 * what it is: no parsable line at all is empty, parsable lines of another shape are not a session.
 */
export function readForkSource(filePath: string): ForkSource {
	const raw = readRawEntriesFromFile(filePath);
	if (raw.length === 0) return { kind: "empty" };
	const accepted = acceptSessionEntries(raw);
	if (accepted.length > 0) return { kind: "session", entries: accepted };
	if (raw.every(isSessionShapedEntry)) return { kind: "headerless", entries: raw };
	return { kind: "not-a-session" };
}

function readRawEntriesFromFile(filePath: string, captureIdentity = false, pager?: SessionEntryPager): FileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const entries: FileEntry[] = [];
	const splitter = new SessionLineBytes();
	const decode = lineDecoder();
	const base = captureIdentity ? new LoadedBaseHash() : undefined;
	const fd = openSync(resolvedFilePath, "r");
	let size = 0;
	try {
		while (true) {
			const target = splitter.target();
			const bytesRead = readSync(fd, target.buffer, target.offset, target.length, null);
			if (bytesRead === 0) break;
			size += bytesRead;
			for (const line of splitter.push(bytesRead)) countEntry(entries, line, decode, base, pager);
		}
		countEntry(entries, splitter.finish(), decode, base, pager);
	} finally {
		if (captureIdentity) loadedFileIdentities.set(entries, captureAndCloseFileIdentity(fd, resolvedFilePath));
		else closeSync(fd);
	}
	loadedFileSizes.set(entries, size);
	base?.finish(entries);
	return entries;
}

/**
 * `loadEntriesFromFile` without holding the event loop: the same entries, read with
 * asynchronous I/O and parsed in slices that yield once `slicer`'s budget is spent.
 */
export async function loadEntriesFromFileAsync(
	filePath: string,
	slicer: EventLoopSlicer = new EventLoopSlicer(),
	captureIdentity = false,
	pager?: SessionEntryPager,
): Promise<FileEntry[]> {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const entries: FileEntry[] = [];
	const splitter = new SessionLineBytes();
	const decode = lineDecoder();
	const base = captureIdentity ? new LoadedBaseHash() : undefined;
	const handle = await open(resolvedFilePath, "r");
	let size = 0;
	try {
		while (true) {
			const target = splitter.target();
			const { bytesRead } = await handle.read(target.buffer, target.offset, target.length, null);
			if (bytesRead === 0) break;
			size += bytesRead;
			for (const line of splitter.push(bytesRead)) {
				countEntry(entries, line, decode, base, pager);
				if (slicer.due) await slicer.yield();
			}
		}
		countEntry(entries, splitter.finish(), decode, base, pager);
		base?.finish(entries);
	} finally {
		if (captureIdentity) {
			const identity = captureFileIdentity(handle.fd, resolvedFilePath);
			loadedFileIdentities.set(entries, identity);
			await identity;
		}
		await handle.close();
	}
	loadedFileSizes.set(entries, size);
	return notePages(acceptSessionEntries(entries), pager);
}

/** A torn final line was set aside, or could not be (the copy was refused) and must be set aside before the next append. */
export type FinalLineRepair =
	| { readonly kind: "set_aside"; readonly recovery: SessionRecovery }
	| { readonly kind: "deferred" };

/**
 * Make this process's appends start on a new line. A final line with no newline is either a whole entry written
 * without one (it parses: it is terminated and kept) or a line a crash tore part-way (it does not parse: it was
 * never committed, so it is copied to `<file>.torn-<time>` and the file is cut back to its last complete line,
 * senpi#3549, senpi#4295). Terminating a torn line instead would turn it into a complete, corrupt line that no reader
 * can tell from real corruption. Only the final segment is read, never the whole transcript; anything but a regular
 * file is left to the loader, as before.
 */
export function terminateFinalSessionLine(
	filePath: string,
	cause: SessionRecoveryCause = "unknown",
): FinalLineRepair | undefined {
	if (!existsSync(filePath) || !statSync(filePath).isFile()) return undefined;
	const fd = openSync(filePath, "r+");
	try {
		const { size, nlink } = fstatSync(fd);
		// Another name for the inode has its own sibling lock. Do not even terminate a
		// line under that uncertainty: the writer at the other name may still be active.
		if (nlink !== 1) return { kind: "deferred" };
		const segmentStart = finalSegmentStart(fd, size);
		if (segmentStart === size) return undefined;
		const segment = Buffer.alloc(size - segmentStart);
		readSync(fd, segment, 0, segment.length, segmentStart);
		if (parseSessionEntryLine(segment.toString("utf8")) !== null) {
			writeSync(fd, "\n", size);
			return undefined;
		}
		let recovery: SessionRecovery;
		try {
			recovery = backupTornBytes(filePath, segment, cause);
		} catch (error) {
			// Deferred, not dropped: a full disk can refuse the copy, so the file is left as it is and the writer
			// sets the tail aside before its first append, which fails with this error if the disk is still full.
			if (error instanceof Error) return { kind: "deferred" };
			throw error;
		}
		// Not synced on purpose: a lost truncate only brings back an uncommitted tail, and the next append syncs.
		ftruncateSync(fd, segmentStart);
		return { kind: "set_aside", recovery };
	} finally {
		closeSync(fd);
	}
}

/** The offset just after the file's last newline (0 when it has none); `size` when it ends in one. */
function finalSegmentStart(fd: number, size: number): number {
	const chunk = Buffer.alloc(Math.min(64 * 1024, size));
	let end = size;
	while (end > 0) {
		const start = Math.max(0, end - chunk.length);
		const read = readSync(fd, chunk, 0, end - start, start);
		const newline = chunk.subarray(0, read).lastIndexOf(10);
		if (newline >= 0) return start + newline + 1;
		end = start;
	}
	return 0;
}
