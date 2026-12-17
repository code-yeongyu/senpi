import { randomUUID } from "node:crypto";
import {
	closeSync,
	fchmodSync,
	fsyncSync,
	openSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { captureAndCloseFileIdentity } from "./session-file-identity.ts";
import type { FileIdentity } from "./session-transcript-journal.ts";

type CaptureIdentity = (identity: Promise<FileIdentity | undefined>) => void;

/** Directory fsync is not a supported operation here; the rename itself already happened. */
const UNSUPPORTED_DIRECTORY_SYNC = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);

/** The temp file cannot be created because the directory refuses new entries. */
const DIRECTORY_NOT_WRITABLE = new Set(["EACCES", "EPERM", "EROFS"]);

type ReplaceTarget = {
	readonly path: string;
	readonly mode: number | undefined;
	readonly size?: number;
};

function errnoCode(error: unknown): string | undefined {
	return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/** A symlinked session file keeps its link: the replacement lands on the file it points at. */
function resolveTarget(filePath: string): ReplaceTarget {
	try {
		const path = realpathSync(filePath);
		const stat = statSync(path);
		return { path, mode: stat.mode & 0o7777, size: stat.size };
	} catch (error) {
		if (errnoCode(error) === "ENOENT") return { path: filePath, mode: undefined };
		throw error;
	}
}

export class SessionStagingError extends Error {
	readonly code: string;

	constructor(code: string, cause: unknown) {
		super("Cannot stage a session rewrite. Reopen after restoring directory write access.", { cause });
		this.name = "SessionStagingError";
		this.code = code;
	}
}

function openTemp(tempPath: string): number {
	try {
		return openSync(tempPath, "wx");
	} catch (error) {
		const code = errnoCode(error);
		if (code !== undefined && DIRECTORY_NOT_WRITABLE.has(code)) throw new SessionStagingError(code, error);
		throw error;
	}
}

function writeDurably(
	fd: number,
	chunks: Iterable<string | Uint8Array>,
	mode: number | undefined,
	path: string,
	capture?: CaptureIdentity,
): void {
	try {
		if (mode !== undefined) fchmodSync(fd, mode);
		for (const chunk of chunks) {
			writeFileSync(fd, chunk);
		}
		fsyncSync(fd);
	} finally {
		if (capture) capture(captureAndCloseFileIdentity(fd, path));
		else closeSync(fd);
	}
}

export function syncDirectory(directory: string): void {
	if (process.platform === "win32") return;
	const fd = openSync(directory, "r");
	try {
		fsyncSync(fd);
	} catch (error) {
		const code = errnoCode(error);
		if (code === undefined || !UNSUPPORTED_DIRECTORY_SYNC.has(code)) throw error;
	} finally {
		closeSync(fd);
	}
}

/**
 * Replaces `filePath` with the concatenated `chunks` so that no failure can leave a
 * partial file behind: the content goes to a temp file in the same directory, is
 * fsynced, and is renamed over the target (on Windows libuv renames with
 * MOVEFILE_REPLACE_EXISTING), then the directory entry is fsynced where supported.
 * A failure before the rename leaves the original byte-identical, removes the temp
 * file, and rethrows; if the temp file cannot be removed either, both errors surface.
 * If the directory refuses staging, the caller can defer migration. Never truncate the original.
 */
export function replaceFileAtomically(
	filePath: string,
	chunks: Iterable<string | Uint8Array>,
	capture?: CaptureIdentity,
	expectedSize?: number,
): void {
	let identity: Promise<FileIdentity | undefined> | undefined;
	const captured: CaptureIdentity | undefined = capture
		? (value) => {
				identity = value;
			}
		: undefined;
	const target = resolveTarget(filePath);
	if (expectedSize !== undefined) {
		if ((target.size ?? 0) !== expectedSize) throw new Error("Session changed before replacement; reopen it");
		if (target.mode !== undefined && (target.mode & 0o222) === 0) throw new SessionStagingError("EACCES", undefined);
	}
	const tempPath = join(dirname(target.path), `.${basename(target.path)}.${randomUUID()}.tmp`);
	const tempFd = openTemp(tempPath);
	try {
		writeDurably(tempFd, chunks, target.mode, filePath, captured);
		renameSync(tempPath, target.path);
	} catch (error) {
		try {
			rmSync(tempPath, { force: true });
		} catch (cleanupError) {
			throw new AggregateError(
				[error, cleanupError],
				"session file rewrite failed and its temporary file could not be removed",
			);
		}
		throw error;
	}
	if (identity) capture?.(identity);
	try {
		syncDirectory(dirname(target.path));
	} catch (cause) {
		throw Object.assign(new Error("Session replacement committed but directory sync failed", { cause }), {
			committed: true,
		});
	}
}
