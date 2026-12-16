import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { ownProcessStartedAtMs, sameProcessStart } from "./extensions/builtin/terminal/process-identity.ts";

/**
 * Who holds a transcript lock (senpi#8824): the identity session holders and reclaim locks already use, so a reused pid
 * is never mistaken for the writer. It lives beside the lock directory (`<lock>.holder`), not inside it, so the lock's
 * own owner checks, which compare the directory's identity and mtime, are unaffected.
 */
export interface TranscriptLockHolder {
	readonly pid: number;
	readonly bootAtMs: number;
	readonly processStartedAtMs: number;
}

/** Two boot instants this far apart belong to different boots; the uptime fallback drifts only by rounding. */
const BOOT_TOLERANCE_MS = 120_000;

function bootAtMs(): number {
	return Math.round((Date.now() - uptime() * 1000) / 1000) * 1000;
}

export function ownTranscriptLockHolder(): TranscriptLockHolder {
	return { pid: process.pid, bootAtMs: bootAtMs(), processStartedAtMs: ownProcessStartedAtMs() };
}

function holderPath(lockDir: string): string {
	return `${lockDir}.holder`;
}

function errorCode(error: unknown): unknown {
	return error instanceof Error && "code" in error ? error.code : undefined;
}

/** The start instant of `pid` where the kernel exposes it without spawning (Linux `/proc`); undefined elsewhere. */
export function readProcessStartMsSync(pid: number): number | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const startTicks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
		const bootSeconds = Number(/^btime (\d+)/m.exec(readFileSync("/proc/stat", "utf8"))?.[1]);
		if (!Number.isFinite(startTicks) || !Number.isFinite(bootSeconds)) return undefined;
		return Math.round((bootSeconds + startTicks / 100) * 1000);
	} catch {
		return undefined;
	}
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return errorCode(error) === "EPERM";
	}
}

function parseHolder(raw: string): TranscriptLockHolder | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const { pid, bootAtMs: boot, processStartedAtMs } = parsed as Record<string, unknown>;
		if (typeof pid !== "number" || typeof boot !== "number" || typeof processStartedAtMs !== "number")
			return undefined;
		return { pid, bootAtMs: boot, processStartedAtMs };
	} catch {
		return undefined;
	}
}

/**
 * Whether the recorded owner is provably gone: another boot, a dead pid, or a live pid that started at another
 * instant (a reused pid). A live owner whose start cannot be read keeps the lock, paused or not: age never decides.
 */
export function holderIsDead(holder: TranscriptLockHolder): boolean {
	if (Math.abs(holder.bootAtMs - bootAtMs()) > BOOT_TOLERANCE_MS) return true;
	if (holder.pid === process.pid) return !sameProcessStart(holder.processStartedAtMs, ownProcessStartedAtMs());
	if (!pidAlive(holder.pid)) return true;
	const observed = readProcessStartMsSync(holder.pid);
	return observed !== undefined && !sameProcessStart(holder.processStartedAtMs, observed);
}

export function recordTranscriptLockHolder(lockDir: string): string {
	const raw = JSON.stringify(ownTranscriptLockHolder());
	writeFileSync(holderPath(lockDir), raw, { mode: 0o600 });
	return raw;
}

/** Drop the holder record after release, unless another process has taken the lock and written its own since. */
export function clearTranscriptLockHolder(lockDir: string, raw: string): void {
	try {
		if (readFileSync(holderPath(lockDir), "utf8") === raw) unlinkSync(holderPath(lockDir));
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
}

function readHolderText(lockDir: string): string | undefined {
	try {
		return readFileSync(holderPath(lockDir), "utf8");
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Remove a lock whose owner is provably gone, so the caller can take it. Contenders race safely: the one that renames
 * the holder record away owns the reclaim, and a record that changed in between is put back. A lock with no record
 * (an older engine's, or one whose owner died before writing it) is reclaimed only when it predates this boot.
 */
export function reclaimDeadTranscriptLock(lockDir: string): boolean {
	const raw = readHolderText(lockDir);
	if (raw === undefined) return reclaimOwnerless(lockDir);
	const holder = parseHolder(raw);
	if (holder === undefined || !holderIsDead(holder)) return false;
	const aside = `${holderPath(lockDir)}.${process.pid}.${randomUUID().slice(0, 8)}.reclaim`;
	try {
		renameSync(holderPath(lockDir), aside);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
	const ours = readFileSync(aside, "utf8") === raw;
	if (ours) removeLockDir(lockDir);
	else restoreHolder(lockDir, aside);
	unlinkSync(aside);
	return ours;
}

function restoreHolder(lockDir: string, aside: string): void {
	try {
		linkSync(aside, holderPath(lockDir));
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	}
}

function reclaimOwnerless(lockDir: string): boolean {
	const seen = statSync(lockDir, { throwIfNoEntry: false });
	if (seen === undefined || seen.mtimeMs >= bootAtMs() - BOOT_TOLERANCE_MS) return false;
	const current = statSync(lockDir, { throwIfNoEntry: false });
	if (current === undefined || current.ino !== seen.ino) return false;
	removeLockDir(lockDir);
	return true;
}

function removeLockDir(lockDir: string): void {
	try {
		rmdirSync(lockDir);
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
}
