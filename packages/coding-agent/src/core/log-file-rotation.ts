import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, link, open, readFile, rename, rm, stat } from "node:fs/promises";

/** A log sink that failed waits this long before it tries the file again, so it recovers instead of staying off. */
export const LOG_SINK_RETRY_MS = 5_000;

const ROTATION_LOCK_STALE_MS = 10_000;
/** A lock this old is cleared even when its recorded pid is alive: that pid may have been reused. */
const ROTATION_LOCK_ABANDONED_MS = 10 * 60_000;
const ROTATION_MUTATION_GUARD_SUFFIX = ".rotate-mutation-guard";

const rotations = new Map<string, Promise<void>>();

type LockState = "missing" | "present" | "cleared";

function errorCode(error: unknown): string | undefined {
	return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
		? error.code
		: undefined;
}

function exceedsCap(filePath: string, incomingBytes: number, maxBytes: number): boolean {
	try {
		return statSync(filePath).size + incomingBytes > maxBytes;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

async function sizeOf(filePath: string): Promise<number | undefined> {
	try {
		return (await stat(filePath)).size;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

interface LockOwner {
	readonly pid: number;
	readonly nonce: string;
}

function parseLockOwner(contents: string): LockOwner | undefined {
	const match = /^(\d+):(\S+)$/.exec(contents);
	return match === null ? undefined : { pid: Number(match[1]), nonce: match[2] };
}

async function readLock(lockPath: string): Promise<string | undefined> {
	try {
		return (await readFile(lockPath, "utf8")).trim();
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

async function restoreTombstone(tombstone: string, lockPath: string): Promise<void> {
	try {
		await link(tombstone, lockPath);
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	} finally {
		await rm(tombstone, { force: true });
	}
}

/** Removes the exact quarantined lock, or restores it without overwriting a replacement. */
async function quarantineLock(lockPath: string, expected: string): Promise<boolean> {
	const tombstone = lockPath + ".stale-" + process.pid + "-" + randomUUID();
	try {
		await rename(lockPath, tombstone);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
	const actual = await readLock(tombstone);
	if (actual !== expected) {
		await restoreTombstone(tombstone, lockPath);
		return false;
	}
	await rm(tombstone, { force: true });
	return true;
}

export interface RotateLogOptions {
	/** Deterministic seam invoked right between stale-lock inspection and quarantine removal. */
	readonly beforeQuarantine?: (lockPath: string) => Promise<void> | void;
}

/** Clears one stale lock while the caller holds the cross-process mutation guard. */
async function clearStaleLock(
	lockPath: string,
	beforeQuarantine?: (lockPath: string) => Promise<void> | void,
): Promise<LockState> {
	let ageMs: number;
	try {
		ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return "missing";
		throw error;
	}
	if (ageMs <= ROTATION_LOCK_STALE_MS) return "present";
	const contents = await readLock(lockPath);
	const owner = contents === undefined ? undefined : parseLockOwner(contents);
	if (owner !== undefined && ageMs <= ROTATION_LOCK_ABANDONED_MS && isProcessAlive(owner.pid)) return "present";
	if (beforeQuarantine !== undefined) await beforeQuarantine(lockPath);
	const removed = await quarantineLock(lockPath, contents ?? "");
	return removed ? "cleared" : "present";
}

async function publishLock(lockPath: string, owner: string): Promise<boolean> {
	const temporary = lockPath + ".tmp-" + process.pid + "-" + randomUUID();
	const file = await open(temporary, "wx", 0o600);
	try {
		await file.writeFile(owner);
		await file.close();
		try {
			await link(temporary, lockPath);
			return true;
		} catch (error) {
			if (errorCode(error) === "EEXIST") return false;
			throw error;
		}
	} finally {
		await file.close().catch(() => undefined);
		await rm(temporary, { force: true });
	}
}

async function releaseLock(lockPath: string, owner: string): Promise<void> {
	const current = await readLock(lockPath);
	if (current === owner) await quarantineLock(lockPath, owner);
}

async function withMutationGuard(lockPath: string, action: () => Promise<void>): Promise<void> {
	const guardPath = lockPath + ROTATION_MUTATION_GUARD_SUFFIX;
	const owner = process.pid + ":" + randomUUID();
	for (;;) {
		let guard: Awaited<ReturnType<typeof open>>;
		try {
			guard = await open(guardPath, "wx", 0o600);
		} catch (error) {
			if (errorCode(error) !== "EEXIST") throw error;
			if ((await clearStaleLock(guardPath)) === "cleared") continue;
			return;
		}
		try {
			await guard.writeFile(owner);
			await action();
		} finally {
			await guard.close();
			await releaseLock(guardPath, owner);
		}
		return;
	}
}

async function rotateLog(
	filePath: string,
	incomingBytes: number,
	maxBytes: number,
	options?: RotateLogOptions,
): Promise<void> {
	const lockPath = filePath + ".rotate-lock";
	await withMutationGuard(lockPath, async () => {
		if ((await clearStaleLock(lockPath, options?.beforeQuarantine)) !== "missing") return;
		const owner = process.pid + ":" + randomUUID();
		if (!(await publishLock(lockPath, owner))) return;
		try {
			const size = await sizeOf(filePath);
			if (size === undefined || size + incomingBytes <= maxBytes) return;
			try {
				await rename(filePath, filePath + ".1");
			} catch (error) {
				if (errorCode(error) === "ENOENT") return;
				throw error;
			}
			await chmod(filePath + ".1", 0o600);
		} finally {
			await releaseLock(lockPath, owner);
		}
	});
}

/** Schedules rotation once appending incomingBytes would pass maxBytes. Appends stay synchronous and lock-free.
 * Acquire, stale-lock quarantine, rotation, and release all run under one exclusive mutation guard (senpi#9288).
 */
export function rotateLogIfNeeded(
	filePath: string,
	incomingBytes: number,
	maxBytes: number,
	options?: RotateLogOptions,
): void {
	if (rotations.has(filePath) || !exceedsCap(filePath, incomingBytes, maxBytes)) return;
	const rotation = rotateLog(filePath, incomingBytes, maxBytes, options)
		.catch((error: unknown) => {
			process.emitWarning(
				"log rotation of " + filePath + " failed: " + (error instanceof Error ? error.message : String(error)),
			);
		})
		.finally(() => rotations.delete(filePath));
	rotations.set(filePath, rotation);
}

/** Resolves once every rotation this process scheduled has finished. */
export async function settledLogRotations(): Promise<void> {
	await Promise.all([...rotations.values()]);
}
