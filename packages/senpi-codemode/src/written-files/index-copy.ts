import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { FileSignature } from "./scan-boundaries.ts";

export const INDEX_COPY_NAME = "index";
export const INDEX_STATE_NAME = "index-source.json";
export const COPY_STATE_VERSION = 1;

interface IndexFile {
	readonly signature: FileSignature;
	readonly atimeMs: number;
	readonly mtimeMs: number;
	readonly mtimeNs: bigint;
}

export interface StoredCopyState {
	readonly version: typeof COPY_STATE_VERSION;
	readonly sourceIndex: string;
	readonly signature: FileSignature;
	readonly refreshed: boolean;
}

export async function readIndexFile(path: string): Promise<IndexFile | undefined> {
	try {
		const stats = await stat(path, { bigint: true });
		if (!stats.isFile()) return undefined;
		return indexFileOf(stats);
	} catch {
		return undefined;
	}
}

export async function copyIndexPreservingTime(source: string, destination: string, known: IndexFile): Promise<void> {
	const directory = dirname(destination);
	const temporary = temporaryPath(directory, destination.slice(directory.length + 1));
	try {
		await copyFile(source, temporary);
		const atimeSeconds = known.atimeMs / 1000;
		const mtimeSeconds = known.mtimeMs / 1000;
		await utimes(temporary, atimeSeconds, mtimeSeconds);
		const copied = await stat(temporary, { bigint: true });
		// `utimes` takes seconds as a double; when it rounded up, lower the copy by one microsecond so it is never
		// newer than the source and git still sees its entries as written in the index's own second.
		if (copied.mtimeNs > known.mtimeNs) {
			await utimes(temporary, Math.max(0, atimeSeconds - 1e-6), Math.max(0, mtimeSeconds - 1e-6));
		}
		await rename(temporary, destination);
	} catch (error) {
		try {
			await unlink(temporary);
		} catch {
			// The temporary copy was never created.
		}
		throw error;
	}
}

/** Removes the lock a killed git process may have left beside the copy before the next write. */
export async function removeCopyLock(copyPath: string): Promise<void> {
	try {
		await unlink(`${copyPath}.lock`);
	} catch {
		return;
	}
}

export async function copySharedIndexes(sourceIndex: string, scratchDir: string): Promise<void> {
	const sourceDirectory = dirname(sourceIndex);
	const entries = await readdir(sourceDirectory, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.startsWith("sharedindex.")) continue;
		const source = join(sourceDirectory, entry.name);
		const file = await readIndexFile(source);
		if (file === undefined) continue;
		await copyIndexPreservingTime(source, join(scratchDir, entry.name), file);
	}
}

export async function readCopyState(path: string): Promise<StoredCopyState | undefined> {
	try {
		const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
		return isStoredState(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

export async function writeCopyState(path: string, scratchDir: string, state: StoredCopyState): Promise<void> {
	try {
		await mkdir(scratchDir, { recursive: true });
		const temporary = temporaryPath(scratchDir, INDEX_STATE_NAME);
		await writeFile(temporary, JSON.stringify(state), "utf8");
		await rename(temporary, path);
	} catch {
		return;
	}
}

function temporaryPath(directory: string, name: string): string {
	return join(directory, `.${name}.${process.pid}.${randomUUID()}.tmp`);
}

function indexFileOf(stats: BigIntStats): IndexFile {
	const mtimeMs = millisecondsOf(stats.mtimeNs);
	const ctimeMs = millisecondsOf(stats.ctimeNs);
	return {
		signature: {
			size: Number(stats.size),
			mtimeMs,
			ctimeMs,
			ino: Number(stats.ino),
			dev: Number(stats.dev),
		},
		atimeMs: millisecondsOf(stats.atimeNs),
		mtimeMs,
		mtimeNs: stats.mtimeNs,
	};
}

function millisecondsOf(nanoseconds: bigint): number {
	return Number(nanoseconds / 1_000_000n) + Number(nanoseconds % 1_000_000n) / 1_000_000;
}

function isStoredState(value: unknown): value is StoredCopyState {
	if (typeof value !== "object" || value === null) return false;
	if (Reflect.get(value, "version") !== COPY_STATE_VERSION) return false;
	if (typeof Reflect.get(value, "sourceIndex") !== "string") return false;
	if (typeof Reflect.get(value, "refreshed") !== "boolean") return false;
	const signature = Reflect.get(value, "signature");
	if (typeof signature !== "object" || signature === null) return false;
	for (const field of ["size", "mtimeMs", "ctimeMs", "ino", "dev"]) {
		const number = Reflect.get(signature, field);
		if (typeof number !== "number" || !Number.isFinite(number)) return false;
	}
	return true;
}
