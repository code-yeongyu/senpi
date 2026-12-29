import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { messageEdited } from "./message-facts.ts";
import type { SessionEntryPager } from "./session-entry-file.ts";
import { transformJson } from "./session-resident-json.ts";
import { ResidentSizeAccounting, type ResidentStoreSize } from "./session-resident-store-size.ts";
import { measureResidentStringMetrics, type ResidentStringMetrics } from "./string-token-weight.ts";

const RESIDENT_STRING_MIN_BYTES = 32 * 1024;
const DEFAULT_RESIDENT_STRING_BUDGET_BYTES = 64 * 1024 * 1024;
export const RESIDENT_STRING_PREFIX = "\u0000senpi-resident-string:v1:";
/** Marks a token id as a page of the opened file (senpi#3968); the store's own ids are SHA-256 hex and never hold it. */
export const PAGE_ID_MARK = "@";
const PAGED_BODY_READ_ERROR =
	"A paged session body can only be read through an awaited SessionManager read (senpi#3968)";
/** No owner tokenizes a shorter string, so `restore` does not hash it. */
const RESTORABLE_STRING_MIN_LENGTH = 1024;
// The exact bytes `_writeBlob`'s `JSON.stringify({ v: 1, text })` puts around the text.
const BLOB_ENVELOPE_HEAD = '{"v":1,"text":"';
const BLOB_ENVELOPE_TAIL = '"}';
// What a JSON string literal never holds raw: a quote, a backslash, or a U+0000-U+001F control character.
const JSON_STRING_SPECIAL = /["\\\u0000-\u001f]/;
// On Bun (JavaScriptCore) scanning a multi-MB body for those characters costs about a third of JSON.parse;
// on Node (V8) JSON.parse is faster than the scan, so Node always parses.
const SCAN_BLOB_ENVELOPE = process.versions.bun !== undefined;

/**
 * The text of a blob envelope, or undefined when the envelope holds none. On Bun, an envelope in the exact shape
 * `_writeBlob` writes whose body has nothing JSON would escape decodes to that body as is: JSON.parse would
 * return the identical string, so the image blobs that dominate hydration skip a full parse and copy.
 * Anything else (escaped text, another shape, damage) goes through JSON.parse, which throws on damage.
 */
function blobEnvelopeText(raw: string): string | undefined {
	if (
		SCAN_BLOB_ENVELOPE &&
		raw.length >= BLOB_ENVELOPE_HEAD.length + BLOB_ENVELOPE_TAIL.length &&
		raw.startsWith(BLOB_ENVELOPE_HEAD) &&
		raw.endsWith(BLOB_ENVELOPE_TAIL)
	) {
		const body = raw.slice(BLOB_ENVELOPE_HEAD.length, raw.length - BLOB_ENVELOPE_TAIL.length);
		if (!JSON_STRING_SPECIAL.test(body)) return body;
	}
	const parsed = JSON.parse(raw) as { text?: unknown };
	return typeof parsed.text === "string" ? parsed.text : undefined;
}

export interface ResidentStoreStats {
	blobCount: number;
	blobBytes: number;
	evictedCount?: number;
	evictedBytes?: number;
	/** Lines the opened file's load indexed (senpi#3968, senpi#7775); their entries' content stays on disk. */
	pagedCount?: number;
}

export interface ResidentStringStoreOptions {
	// Eviction only runs when a recoverable backing directory is configured;
	// without one, dropping a string would leave consumers holding unreadable
	// sentinel tokens, so strings stay resident beyond the budget instead.
	maxBytes?: number;
	blobsDir?: () => string | undefined;
}

type Container = Record<string, unknown>;

interface StringFrame {
	source: Container;
	result: Container;
	keys: string[];
	index: number;
	parentKey: string;
}

function stringFrame(source: Container, parentKey: string): StringFrame {
	return { source, result: source, keys: Object.keys(source), index: 0, parentKey };
}

/** Walk in key order without using the call stack, even for deeply nested tool results. */
function walkStrings(value: unknown, mode: "copy" | "hydrate", transform: (text: string) => string): unknown {
	// The wrapper gives a root string or a replaced root container the same write path as a child.
	const root = stringFrame({ value }, "");
	const stack = [root];
	const seen = new Map<object, Container>();
	function replace(frame: StringFrame, key: string, next: unknown): void {
		if (mode === "copy" && frame.result === frame.source) {
			frame.result = Array.isArray(frame.source) ? ([...frame.source] as unknown as Container) : { ...frame.source };
		}
		frame.result[key] = next;
	}
	for (let frame = stack.at(-1); frame; frame = stack.at(-1)) {
		const key = frame.keys[frame.index++];
		if (key === undefined) {
			stack.pop();
			const parent = stack.at(-1);
			if (parent && frame.result !== frame.source) {
				seen.set(frame.source, frame.result);
				replace(parent, frame.parentKey, frame.result);
			}
			continue;
		}
		const current = frame.source[key];
		if (typeof current === "string") {
			const next = transform(current);
			if (next !== current) replace(frame, key, next);
			continue;
		}
		if (typeof current !== "object" || current === null) continue;
		const known = seen.get(current);
		if (known !== undefined) {
			if (known !== current) replace(frame, key, known);
			continue;
		}
		if (mode === "copy" && !Array.isArray(current)) {
			const prototype: unknown = Object.getPrototypeOf(current);
			if (prototype !== Object.prototype && prototype !== null) continue;
		}
		// Back edges keep the original. Later aliases share the completed copy.
		const child = current as Container;
		seen.set(child, child);
		stack.push(stringFrame(child, key));
	}
	return root.result.value;
}

export class ResidentStringStore {
	private readonly tokenFree = new WeakSet<object>();
	// Keyed by content hash: the id IS the reverse index, so the same text always
	// resolves to the same token and the same blob file, across store instances
	// sharing a backing directory and across eviction/spill cycles.
	private strings = new Map<string, string>();
	/** Precomputed token-estimation metrics of each tokenized string for zero-IO estimation (senpi#9309). */
	private readonly tokenMetrics = new Map<string, ResidentStringMetrics>();
	private readonly accounting = new ResidentSizeAccounting();
	private readonly maxBytes: number;
	private blobsDir?: () => string | undefined;
	// The opened file's pages (senpi#3968), for the stats: their tokens are read back only by an awaited session read.
	private pages: SessionEntryPager | undefined;
	// Bumped by clear() and stopSpills(): an asynchronous spill started before it stops instead of writing into the
	// next backing or into a directory its owner removed.
	private generation = 0;
	private spillSequence = 0;
	// Spills still writing: an owner removing the blob directory waits for them, or one lands in it afterwards.
	private readonly spills = new Set<Promise<void>>();

	constructor(options: ResidentStringStoreOptions = {}) {
		this.maxBytes = options.maxBytes ?? DEFAULT_RESIDENT_STRING_BUDGET_BYTES;
		this.blobsDir = options.blobsDir;
	}

	configure(options: { blobsDir?: () => string | undefined }): void {
		this.blobsDir = options.blobsDir;
	}

	/** Reports the pages of the entries a paged load returned; a new load or `clear()` replaces it. */
	adoptPages(pages: SessionEntryPager | undefined): void {
		this.pages = pages;
	}

	/** Ends every spill in flight at its next step; strings it has not written yet stay resident. */
	stopSpills(): void {
		this.generation++;
	}

	/** Resolves once no spill is writing any more. Never rejects. */
	async whenSpillsSettled(): Promise<void> {
		while (this.spills.size > 0) await Promise.all(this.spills);
	}

	clear(): void {
		this.generation++;
		this.pages = undefined;
		this.strings.clear();
		this.tokenMetrics.clear();
		this.accounting.reset();
		const dir = this.blobsDir?.();
		if (dir) {
			try {
				rmSync(dir, { force: true, recursive: true });
			} catch {}
		}
	}

	/**
	 * Unlike clear(), the blob backing itself survives: consumers of entries that
	 * were spilled keep hydrating from it instead of falling back to a full JSONL
	 * reload. Used where the store is emptied in place (post-compaction mirror
	 * trim) rather than across a session switch.
	 */
	spillResident(): void {
		const dir = this.blobsDir?.();
		if (!dir) {
			return;
		}
		for (const [id, text] of this.strings) {
			if (this._writeBlob(id, text)) {
				this.strings.delete(id);
				this.accounting.removed(text);
			}
		}
	}

	/**
	 * Spills the strings `ids` names (the ones `externalizeCopy` recorded) without blocking the session path
	 * (senpi#3993): each blob is written asynchronously, and a string leaves memory only once its blob is on disk, so
	 * until then its token still resolves from memory. A failed write or a `clear()` meanwhile ends the spill and the
	 * rest stays resident, as a failed eviction leaves it. Never rejects.
	 */
	spillResidentAsync(ids: ReadonlySet<string>): Promise<void> {
		const spill = this._spill(ids).finally(() => this.spills.delete(spill));
		this.spills.add(spill);
		return spill;
	}

	/** Spills in-memory resident strings down to `targetBytes` without blocking (senpi#9309). */
	spillAllResidentAsync(targetBytes = 0): Promise<void> {
		if (targetBytes <= 0) return this.spillResidentAsync(new Set(this.strings.keys()));
		let remaining = 0;
		for (const value of this.strings.values()) remaining += value.length * 2;
		if (remaining <= targetBytes) return Promise.resolve();
		const ids = new Set<string>();
		for (const [id, value] of this.strings) {
			ids.add(id);
			remaining -= value.length * 2;
			if (remaining <= targetBytes) break;
		}
		return ids.size > 0 ? this.spillResidentAsync(ids) : Promise.resolve();
	}

	/** Precomputed token metrics for a resident token, or undefined for plain/unknown strings (senpi#9309). */
	stringMetrics(text: string): ResidentStringMetrics | undefined {
		if (!text.startsWith(RESIDENT_STRING_PREFIX)) return undefined;
		return this.tokenMetrics.get(text.slice(RESIDENT_STRING_PREFIX.length));
	}

	private async _spill(ids: ReadonlySet<string>): Promise<void> {
		const dir = this.blobsDir?.();
		if (!dir || ids.size === 0) return;
		const generation = this.generation;
		try {
			await mkdir(dir, { recursive: true });
		} catch {
			return;
		}
		for (const id of ids) {
			if (this.generation !== generation) return;
			const text = this.strings.get(id);
			if (text === undefined) continue;
			if (!(await this._writeBlobAsync(dir, id, text)) || this.generation !== generation) return;
			// Read again or written meanwhile: the string may have left memory another way.
			if (this.strings.get(id) !== text) continue;
			this.strings.delete(id);
			this.accounting.removed(text);
			this.accounting.evicted(text);
		}
	}

	stats(): ResidentStoreStats {
		const pagedCount = this.pages?.count ?? 0;
		return {
			blobCount: this.strings.size,
			...this.accounting.stats(),
			...(pagedCount > 0 ? { pagedCount } : {}),
		};
	}

	/** Strings held in memory and their summed size, kept as strings come and go (no serialization). */
	size(): ResidentStoreSize {
		return {
			entries: this.strings.size,
			approxBytes: this.accounting.residentBytes,
			utf8Bytes: this.accounting.residentUtf8Bytes,
		};
	}

	externalize<T>(value: T): T {
		let tokenized = false;
		const externalized = transformJson(value, (text) => {
			const stored = this.externalizeString(text);
			if (stored.startsWith(RESIDENT_STRING_PREFIX)) tokenized = true;
			return stored;
		});
		if (!tokenized && typeof externalized === "object" && externalized !== null) this.tokenFree.add(externalized);
		return externalized;
	}

	/**
	 * An externalized value without resident tokens is already the store's own JSON-normalized copy,
	 * so it is returned as is; copying every entry on every read made each context build copy the
	 * whole session. Readers must not mutate what they get, as `getEntries()` already documents.
	 *
	 * A page token (senpi#3968) is never read here: it goes to `onMissing` like a lost blob, and without one it throws,
	 * so no synchronous reader can serialize a token in place of the body it stands for.
	 */
	materialize<T>(value: T, onMissing?: (id: string) => string | undefined): T {
		if (typeof value === "object" && value !== null && this.tokenFree.has(value)) return value;
		return transformJson(value, (text) => this.materializeString(text, onMissing));
	}

	/**
	 * `materialize` without a synchronous read: strings that aren't in memory are read from their blobs first. A string can
	 * leave memory while a blob is read, so it looks again until every string is at hand or known to be lost.
	 */
	async materializeAsync<T>(value: T, onMissing: (id: string) => string | undefined): Promise<T> {
		if (typeof value === "object" && value !== null && this.tokenFree.has(value)) return value;
		const read = new Map<string, string | undefined>();
		const absent = (): string[] => {
			const ids: string[] = [];
			walkStrings(value, "copy", (text) => {
				const id = text.startsWith(RESIDENT_STRING_PREFIX) ? text.slice(RESIDENT_STRING_PREFIX.length) : undefined;
				if (id !== undefined && !id.startsWith(PAGE_ID_MARK) && !this.strings.has(id) && !read.has(id))
					ids.push(id);
				return text;
			});
			return ids;
		};
		for (let ids = absent(); ids.length > 0; ids = absent()) {
			for (const id of ids) read.set(id, await this._readBlobAsync(id));
		}
		return transformJson(value, (text) => {
			if (!text.startsWith(RESIDENT_STRING_PREFIX)) return text;
			const id = text.slice(RESIDENT_STRING_PREFIX.length);
			return this._residentString(id) ?? read.get(id) ?? onMissing(id) ?? text;
		});
	}

	/**
	 * Whether `externalize` returned this value without any resident token: it is then the store's
	 * JSON-normalized copy and `materialize` returns it as is.
	 */
	isTokenFree(value: object): boolean {
		return this.tokenFree.has(value);
	}

	/** Records `value` as token-free, so `materialize` returns it as is (senpi#2537). */
	adoptTokenFree(value: object): void {
		this.tokenFree.add(value);
	}

	/** `value` holds resident tokens again, so `materialize` hydrates it instead of returning it as is. */
	forgetTokenFree(value: object): void {
		this.tokenFree.delete(value);
	}

	resolvedBlobsDir(): string | undefined {
		return this.blobsDir?.();
	}

	/**
	 * A copy of `value` whose strings of at least `minLength` UTF-16 units are resident tokens, built without writing
	 * into any array or object of `value`: the containers on the way to a tokenized string are new, every other subtree
	 * is shared, and `value` itself comes back when nothing qualifies, so a holder of a shared object never sees a token
	 * (a tool card renders the result array its message holds). Only arrays and plain objects
	 * are copied; any other object is kept whole. `materializeInPlace` hydrates the copy. `tokenIds` collects the id
	 * of every string tokenized, for `spillResident`.
	 */
	externalizeCopy<T>(value: T, minLength: number = RESIDENT_STRING_MIN_BYTES, tokenIds?: Set<string>): T {
		return walkStrings(value, "copy", (text) => this.residentToken(text, minLength, tokenIds)) as T;
	}

	/**
	 * Hydrate resident tokens reachable from `messages` in place, such as the copies `externalizeCopy` made, and declare
	 * each message that got a string back as edited. Returns the ids whose string is neither in memory nor in the blob
	 * directory: their tokens stay in the message, which must then not reach a consumer. Another process that opens the
	 * session removes the directory under a live one (senpi#1631).
	 */
	materializeInPlace(
		messages: readonly object[],
		onEdited: (message: object) => void = messageEdited,
	): ReadonlySet<string> {
		const missing = new Set<string>();
		this._hydrateInPlace(
			messages,
			(text) =>
				this.materializeString(text, (id) => {
					if (id.startsWith(PAGE_ID_MARK)) throw new Error(PAGED_BODY_READ_ERROR);
					missing.add(id);
					return undefined;
				}),
			onEdited,
		);
		return missing;
	}

	/** `materializeInPlace` for strings that are back in memory: it reads no blob. Returns the ids still missing. */
	hydrateFromMemory(
		messages: readonly object[],
		onEdited: (message: object) => void = messageEdited,
	): ReadonlySet<string> {
		const missing = new Set<string>();
		this._hydrateInPlace(
			messages,
			(text) => {
				if (!text.startsWith(RESIDENT_STRING_PREFIX)) return text;
				const id = text.slice(RESIDENT_STRING_PREFIX.length);
				const resident = this.strings.get(id);
				if (resident === undefined) missing.add(id);
				return resident ?? text;
			},
			onEdited,
		);
		return missing;
	}

	private _hydrateInPlace(
		messages: readonly object[],
		hydrate: (text: string) => string,
		onEdited: (message: object) => void,
	): void {
		for (const message of messages) {
			walkStrings(message, "hydrate", (text) => {
				const hydrated = hydrate(text);
				if (hydrated !== text) onEdited(message);
				return hydrated;
			});
		}
	}

	/** A copy of `value` with `replacement` in place of every token; `value` itself when it holds none. */
	replaceTokens<T>(value: T, replacement: string): T {
		return walkStrings(value, "copy", (text) => (text.startsWith(RESIDENT_STRING_PREFIX) ? replacement : text)) as T;
	}

	/** Holds every string of `value` that `wanted` names in memory again, and takes its id out of `wanted`. */
	restore(value: object, wanted: Set<string>): void {
		walkStrings(value, "hydrate", (text) => {
			if (text.length < RESTORABLE_STRING_MIN_LENGTH || wanted.size === 0) return text;
			const id = createHash("sha256").update(text, "utf8").digest("hex");
			if (wanted.delete(id)) this.residentToken(text, 0);
			return text;
		});
	}

	private externalizeString(text: string): string {
		const token = this.residentToken(text, RESIDENT_STRING_MIN_BYTES);
		if (token !== text) this._enforceBudget();
		return token;
	}

	/**
	 * `text`'s resident token, with `text` held in memory under it, or `text` itself when it is shorter than `minLength`
	 * or already a token. It does no IO, so the budget is the caller's: `externalizeString` enforces it, and an idle
	 * release spills what it tokenized with `spillResidentAsync`.
	 */
	private residentToken(text: string, minLength: number, tokenIds?: Set<string>): string {
		if (text.length < minLength || text.startsWith(RESIDENT_STRING_PREFIX)) {
			return text;
		}

		const id = createHash("sha256").update(text, "utf8").digest("hex");
		if (!this.tokenMetrics.has(id)) this.tokenMetrics.set(id, measureResidentStringMetrics(text));
		tokenIds?.add(id);
		if (this.strings.has(id)) {
			// Map insertion order is the eviction order; a re-externalize refreshes recency.
			this.strings.delete(id);
		} else {
			this.accounting.added(text);
		}
		this.strings.set(id, text);
		return `${RESIDENT_STRING_PREFIX}${id}`;
	}

	private materializeString(text: string, onMissing?: (id: string) => string | undefined): string {
		if (!text.startsWith(RESIDENT_STRING_PREFIX)) {
			return text;
		}

		const id = text.slice(RESIDENT_STRING_PREFIX.length);
		if (id.startsWith(PAGE_ID_MARK)) {
			if (onMissing) return onMissing(id) ?? text;
			throw new Error(PAGED_BODY_READ_ERROR);
		}
		const resident = this._residentString(id);
		if (resident !== undefined) return resident;
		// Hydration is transient on purpose: the string must not re-enter the
		// resident cache, or one bulk read would refill the entire budget. The
		// caller's JSONL recovery remains the authority for a missing blob.
		const hydrated = this._readBlob(id);
		if (hydrated !== undefined) {
			return hydrated;
		}
		return onMissing?.(id) ?? text;
	}

	private _residentString(id: string): string | undefined {
		const resident = this.strings.get(id);
		if (resident !== undefined) {
			// Map insertion order is the eviction order; a read refreshes recency.
			this.strings.delete(id);
			this.strings.set(id, resident);
		}
		return resident;
	}

	private _enforceBudget(): void {
		while (this.accounting.residentBytes > this.maxBytes && this.strings.size > 0) {
			const [oldestId, oldest] = this.strings.entries().next().value as [string, string];
			if (!this._writeBlob(oldestId, oldest)) {
				return;
			}
			this.strings.delete(oldestId);
			this.accounting.removed(oldest);
		}
	}

	private _writeBlob(id: string, text: string): boolean {
		const dir = this.blobsDir?.();
		if (!dir) {
			return false;
		}
		const final = join(dir, `${id}.blob`);
		const temp = `${final}.tmp`;
		try {
			mkdirSync(dir, { recursive: true });
			// The id is the content hash, so an existing blob already holds these exact
			// bytes: skip the rewrite but still report the eviction, because the string
			// is leaving memory either way.
			if (!existsSync(final)) {
				// Blobs are JSON envelopes so a truncated or mangled file fails the read
				// below and falls back to JSONL recovery instead of hydrating garbage.
				writeFileSync(temp, JSON.stringify({ v: 1, text }), "utf8");
				renameSync(temp, final);
			}
		} catch {
			try {
				rmSync(temp, { force: true });
			} catch {}
			return false;
		}
		this.accounting.evicted(text);
		return true;
	}

	/** `_writeBlob` without blocking: the same envelope, a temp name of its own, and an existing blob left alone. */
	private async _writeBlobAsync(dir: string, id: string, text: string): Promise<boolean> {
		const final = join(dir, `${id}.blob`);
		if (
			await stat(final).then(
				() => true,
				() => false,
			)
		) {
			return true;
		}
		const temp = `${final}.${process.pid}-${++this.spillSequence}.tmp`;
		try {
			await writeFile(temp, JSON.stringify({ v: 1, text }), "utf8");
			await rename(temp, final);
			return true;
		} catch {
			await rm(temp, { force: true }).catch(() => undefined);
			return false;
		}
	}

	/** `_readBlob` without blocking. */
	private async _readBlobAsync(id: string): Promise<string | undefined> {
		const dir = this.blobsDir?.();
		if (!dir) return undefined;
		const file = join(dir, `${id}.blob`);
		try {
			const parsed = JSON.parse(await readFile(file, "utf8")) as { text?: unknown };
			if (typeof parsed.text === "string") return parsed.text;
		} catch {}
		await rm(file, { force: true }).catch(() => undefined);
		return undefined;
	}

	private _readBlob(id: string): string | undefined {
		const dir = this.blobsDir?.();
		if (!dir) {
			return undefined;
		}
		const file = join(dir, `${id}.blob`);
		try {
			const text = blobEnvelopeText(readFileSync(file, "utf8"));
			if (text !== undefined) {
				return text;
			}
		} catch {}
		// The blob is missing or unusable. Drop whatever is there so the next eviction
		// of this content writes a readable blob instead of skipping over a broken one.
		try {
			rmSync(file, { force: true });
		} catch {}
		return undefined;
	}
}
