/**
 * One check pass of a file watch: re-prove the target's identity (no symlink, the same inode, the
 * parent unchanged) without blocking on open(2), digest it, and decide whether the watched event
 * happened. The watch settles on a failed proof and fires (then completes) on its event. While
 * nothing moves, most passes are one lstat.
 */
import type { Stats } from "node:fs";
import { type FileHandle, lstat, open, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { realpathWithoutOpenAsync } from "../permission-system/path-facts.ts";
import type { FileMonitorRecord } from "./file-monitor-record.ts";
import { digestFileHandle } from "./monitor-file-digest.ts";

export interface FileCheckActions {
	/** Ends the watch with this summary. */
	settle(summary: string): void;
	/** The watched event happened: emit this line, then complete the watch. */
	fire(line: string): void;
}

/**
 * Full checks (2 s of them) that must find the same stat before the short one is trusted. Kernels stamp files with a
 * coarse clock: a write in the same tick as the last look can leave size, mtime and ctime as they were.
 */
const SAME_STAT_CHECKS = 8;
/** A full check at least every 30 s: for a replaced parent, and for writes a stat does not show (mmap, a cached network mount). */
const CHECKS_PER_PROOF = 120;

async function nothingMoved(record: FileMonitorRecord): Promise<boolean> {
	record.checksSinceProof += 1;
	if (record.pendingChange || record.sameStatChecks < SAME_STAT_CHECKS) return false;
	if (record.checksSinceProof >= CHECKS_PER_PROOF) return false;
	let target: Stats;
	try {
		// The path as it was asked for, so a parent that is a symlink is followed to where it points now.
		target = await lstat(record.path);
	} catch (error) {
		return !record.present && (error as NodeJS.ErrnoException)?.code === "ENOENT";
	}
	return record.present && !target.isSymbolicLink() && sameStat(record, target);
}

function sameStat(record: FileMonitorRecord, target: Stats | null): boolean {
	if (target === null) return !record.present;
	return (
		target.dev === record.device &&
		target.ino === record.inode &&
		target.size === record.size &&
		target.mtimeMs === record.mtimeMs &&
		target.ctimeMs === record.ctimeMs
	);
}

export async function checkFileOnce(record: FileMonitorRecord, actions: FileCheckActions): Promise<void> {
	if (record.settled || (await nothingMoved(record)) || record.settled) return;
	// An event of fs.watch during this check sets it back to 0, so it is counted up here and not at the end.
	record.sameStatChecks += 1;
	record.checksSinceProof = 0;
	let current: Awaited<ReturnType<typeof stat>> | null = null;
	let handle: FileHandle | undefined;
	try {
		const currentParent = await realpathWithoutOpenAsync(dirname(record.path));
		if (currentParent !== record.canonicalParent) {
			actions.settle(`watcher error: monitored parent changed: ${dirname(record.path)}`);
			return;
		}
		const target = await lstat(record.canonicalPath);
		if (target.isSymbolicLink()) throw new Error(`Cannot watch file: target identity changed: ${record.path}`);
		const resolvedTarget = await realpathWithoutOpenAsync(record.canonicalPath);
		if (resolvedTarget !== record.canonicalPath)
			throw new Error(`Cannot watch file: target identity changed: ${record.path}`);
		handle = await open(record.canonicalPath, "r");
		const opened = await handle.stat();
		if (!opened.isFile()) throw new Error(`Cannot watch file: target is not a regular file: ${record.path}`);
		if ((opened.dev !== record.device || opened.ino !== record.inode) && opened.nlink > 1)
			throw new Error(`Cannot watch file: target identity changed: ${record.path}`);
		current = opened;
		const rebound = await lstat(record.canonicalPath);
		if (rebound.isSymbolicLink()) throw new Error(`Cannot watch file: target identity changed: ${record.path}`);
		const reboundPath = await stat(record.canonicalPath);
		if (!reboundPath.isFile() || reboundPath.dev !== opened.dev || reboundPath.ino !== opened.ino)
			throw new Error(`Cannot watch file: target identity changed: ${record.path}`);
	} catch (error) {
		await handle?.close();
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			actions.settle(`watcher error: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
	}
	const present = current !== null;
	let digest = "";
	try {
		digest = present && handle ? await digestFileHandle(handle) : "";
		if (present && handle) {
			const afterDigest = await stat(record.canonicalPath);
			const opened = await handle.stat();
			if (afterDigest.dev !== opened.dev || afterDigest.ino !== opened.ino)
				throw new Error(`Cannot watch file: target identity changed: ${record.path}`);
		}
	} finally {
		await handle?.close();
	}
	const changed =
		record.event === "create"
			? !record.present && present
			: record.present &&
				present &&
				(current!.mtimeMs !== record.mtimeMs || current!.size !== record.size || digest !== record.digest);
	record.pendingChange ||= changed;
	if (!sameStat(record, current)) record.sameStatChecks = 0;
	if (current) {
		record.device = current.dev;
		record.inode = current.ino;
	}
	record.present = present;
	record.mtimeMs = current?.mtimeMs ?? 0;
	record.size = current?.size ?? 0;
	record.ctimeMs = current?.ctimeMs ?? 0;
	record.digest = digest;
	if (!record.pendingChange || record.paused || record.settled) return;
	record.pendingChange = false;
	if (record.settled) return;
	actions.fire(`${record.event} ${record.path}`);
}
