import { createHash, type Hash } from "node:crypto";
import { close, fstat } from "node:fs";
import type { FileEntry } from "./session-manager.ts";
import type { FileIdentity } from "./session-transcript-journal.ts";

/** Capture the owning descriptor, never a later file at its pathname. The caller keeps it open until this settles. */
export function captureFileIdentity(fd: number, path: string): Promise<FileIdentity | undefined> {
	return new Promise((resolve) => {
		fstat(fd, { bigint: true }, (error, stat) => {
			resolve(error ? undefined : { path, dev: String(stat.dev), ino: String(stat.ino) });
		});
	});
}

/** Transfer a synchronous writer/reader's descriptor to the once-per-lifecycle asynchronous capture. */
export async function captureAndCloseFileIdentity(fd: number, path: string): Promise<FileIdentity | undefined> {
	const identity = await captureFileIdentity(fd, path);
	return new Promise((resolve) => close(fd, (error) => resolve(error ? undefined : identity)));
}

/** A loader's entries and identity must come from the same descriptor, including discovery preloads. */
export const loadedFileIdentities = new WeakMap<object, Promise<FileIdentity | undefined>>();

/** The content fingerprint's own domain (RULING-72 (1)): never a catalog domain (RULING-57 (1)). */
const BASE_CONTENT_DOMAIN = "senpi-recovery-base/1/sha256";

/**
 * A base's content fingerprint (RULING-72): SHA-256 over the domain tag, NUL, then each counted entry line (UTF-8, as
 * read; skipped blank and malformed lines excluded) and LF, fed one line at a time in the pass that reads the file.
 */
export class BaseContentHash {
	private readonly hash: Hash = createHash("sha256").update(`${BASE_CONTENT_DOMAIN}\u0000`);

	line(text: string | Buffer): void {
		this.hash.update(text).update("\n");
	}

	digest(): string {
		return this.hash.digest("hex");
	}
}

/** The content fingerprint of the lines a capturing load read, or a rewrite wrote, keyed like `loadedFileIdentities`. */
export const loadedContentFingerprints = new WeakMap<object, string>();

/** One entry's part of `idFingerprint`, whatever the parsed line holds; the recovery base scan hashes the same. */
export const fingerprintLine = (entry: FileEntry): string => `${entry.type}\u0000${entry.id}\n`;

interface EntryFingerprint {
	readonly count: number;
	readonly idFingerprint: string;
	readonly history: number;
}

class EntryHash {
	private readonly hash = createHash("sha256");
	private history = 0;
	private pending = "";

	add(entry: FileEntry): void {
		// Amortize short hash updates. Only join complete LF-terminated records, so UTF-8 encoding stays identical.
		this.pending += fingerprintLine(entry);
		if (this.pending.length >= 1024) {
			this.hash.update(this.pending);
			this.pending = "";
		}
		if (entry.type !== "session") this.history++;
	}

	finish(count: number): EntryFingerprint {
		return { count, idFingerprint: this.hash.update(this.pending).digest("hex"), history: this.history };
	}
}

const loadedEntryFingerprints = new WeakMap<readonly FileEntry[], EntryFingerprint>();

/** Feed the original line and the entry retained by the loader in the same read slice. */
export class LoadedBaseHash {
	private readonly content = new BaseContentHash();
	private ids: EntryHash | undefined = new EntryHash();

	add(line: string | Buffer, entry: FileEntry): void {
		this.content.line(line);
		// Opaque JSON can contain objects that throw on string conversion. Leave those to the original capture point.
		if (typeof entry.type === "object" || typeof entry.id === "object") this.ids = undefined;
		else this.ids?.add(entry);
	}

	finish(entries: readonly FileEntry[]): void {
		loadedContentFingerprints.set(entries, this.content.digest());
		if (this.ids) loadedEntryFingerprints.set(entries, this.ids.finish(entries.length));
	}
}

/** A writer can reuse a loaded array. Only the original descriptor capture names the rows read into it. */
export function captureTranscriptBase(
	entries: readonly FileEntry[],
	identity?: Promise<FileIdentity | undefined>,
): EntryFingerprint {
	if (identity && loadedFileIdentities.get(entries) === identity) {
		const loaded = loadedEntryFingerprints.get(entries);
		if (loaded?.count === entries.length) return loaded;
	}
	const ids = new EntryHash();
	for (const entry of entries) ids.add(entry);
	return ids.finish(entries.length);
}
