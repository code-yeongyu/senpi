import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { chmod, open, readFile, rename, rm, stat } from "node:fs/promises";

/** A log sink that failed waits this long before it tries the file again, so it recovers instead of staying off. */
export const LOG_SINK_RETRY_MS = 5_000;

const ROTATION_LOCK_STALE_MS = 10_000;
/** A lock this old is cleared even when its recorded pid is alive: that pid may have been reused. */
const ROTATION_LOCK_ABANDONED_MS = 10 * 60_000;

const rotations = new Map<string, Promise<void>>();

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

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
	try {
		const match = /^(\d+):(\S+)$/.exec((await readFile(lockPath, "utf8")).trim());
		return match === null ? undefined : { pid: Number(match[1]), nonce: match[2] };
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

/**
 * Clears a stale rotation lock only once its owner is gone (senpi#2981): a stale lock whose owner still runs belongs
 * to a paused holder, and clearing it would let two processes rotate together. The owner is read again before the
 * removal, so a fresh lock taken meanwhile survives. An ownerless lock (an older release) falls back to staleness.
 */
async function clearStaleLock(lockPath: string): Promise<void> {
	let ageMs: number;
	try {
		ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return;
		throw error;
	}
	if (ageMs <= ROTATION_LOCK_STALE_MS) return;
	const owner = await readLockOwner(lockPath);
	if (owner !== undefined) {
		if (ageMs <= ROTATION_LOCK_ABANDONED_MS && isProcessAlive(owner.pid)) return;
		const current = await readLockOwner(lockPath);
		if (current?.pid !== owner.pid || current.nonce !== owner.nonce) return;
	}
	await rm(lockPath, { force: true });
}

async function rotateLog(filePath: string, incomingBytes: number, maxBytes: number): Promise<void> {
	const lockPath = `${filePath}.rotate-lock`;
	const nonce = randomUUID();
	let lock: Awaited<ReturnType<typeof open>>;
	try {
		lock = await open(lockPath, "wx", 0o600);
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
		await clearStaleLock(lockPath);
		return;
	}
	try {
		await lock.writeFile(`${process.pid}:${nonce}`);
		await lock.close();
		const size = await sizeOf(filePath);
		if (size === undefined || size + incomingBytes <= maxBytes) return;
		try {
			await rename(filePath, `${filePath}.1`);
		} catch (error) {
			if (errorCode(error) === "ENOENT") return;
			throw error;
		}
		await chmod(`${filePath}.1`, 0o600);
	} finally {
		await lock.close().catch(() => undefined);
		// Only our own lock: another process may have taken a fresh one if ours was cleared while we held it.
		if ((await readLockOwner(lockPath))?.nonce === nonce) await rm(lockPath, { force: true });
	}
}

/**
 * Schedules a rotation of `filePath` to `filePath.1` once appending `incomingBytes` would pass `maxBytes`. The append
 * itself stays synchronous and lock-free: every append opens the file by path, so a line written while the rotation
 * renames lands in `.1` or in the fresh file, never lost (senpi#2981). Several processes append to one log (engine host,
 * CLI, desktop host), so the rotation takes an exclusive lock that records its owner (`<pid>:<nonce>`) and re-checks
 * the size while holding it (senpi#2976). One rotation per file runs at a time in a process; a failed one is reported
 * as a process warning and the next append over the cap tries again.
 */
export function rotateLogIfNeeded(filePath: string, incomingBytes: number, maxBytes: number): void {
	if (rotations.has(filePath) || !exceedsCap(filePath, incomingBytes, maxBytes)) return;
	const rotation = rotateLog(filePath, incomingBytes, maxBytes)
		.catch((error: unknown) => {
			process.emitWarning(
				`log rotation of ${filePath} failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		})
		.finally(() => rotations.delete(filePath));
	rotations.set(filePath, rotation);
}

/** Resolves once every rotation this process scheduled has finished. */
export async function settledLogRotations(): Promise<void> {
	await Promise.all([...rotations.values()]);
}
