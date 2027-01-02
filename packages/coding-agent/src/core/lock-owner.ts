/**
 * Who holds a transcript lock, and when that holder is provably gone (senpi#8824).
 *
 * A transcript lock is one file, `<transcript>.lock`, holding its owner's record: a random token, its pid and its
 * process start instant. The record is written to a private temporary file first and published with `link`, which
 * fails when any lock (file or directory) is there, so a lock never exists without its record, and release removes the
 * whole lock in one unlink. A holder killed at any instant therefore leaves either no lock or a lock that names it.
 * (Taking the lock as a directory and writing the record beside it afterwards, or removing the record before the
 * directory, left an owner-less lock whenever the kill landed between the two steps, and nothing could reclaim it.)
 *
 * A contender that finds the lock taken reclaims it only when the recorded owner is gone: no running process wears its
 * pid, or the process wearing it started at another instant (the pid was reused). A live owner keeps its lock however
 * long it is paused, and so does an owner whose start instant cannot be read. A lock without a readable record (a
 * directory left by an older build, with or without a record beside it, or a file written where hard links are missing)
 * is kept unless it predates this boot, when nothing that could hold it is left.
 *
 * A reclaim moves the judged lock aside and removes it only while it is still the lock that was judged; anything else
 * is put back. The protocol is written once as a sequence of steps, run synchronously by the session store and
 * asynchronously by the transcript writer.
 */
import { randomBytes } from "node:crypto";
import { basename, dirname, join } from "node:path";
import type * as fs from "node:fs";
import {
	BOOT_INSTANT_TOLERANCE_MS,
	ownProcessStartedAtMs,
	sameProcessStart,
} from "./extensions/builtin/terminal/process-identity.ts";
import { ask, type LockIdentity, runAsync, runSync, type Steps } from "./lock-steps.ts";
interface LockOwner {
	readonly pid: number;
	readonly processStartedAtMs: number;
}

/** The record a holder publishes as its lock. The token keeps two acquisitions by one process distinct. */
export function lockOwnerRecord(): string {
	return JSON.stringify({
		token: randomBytes(16).toString("hex"),
		pid: process.pid,
		processStartedAtMs: ownProcessStartedAtMs(),
	});
}

function parseOwner(raw: string): LockOwner | undefined {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || !("pid" in parsed) || !("processStartedAtMs" in parsed)) {
			return undefined;
		}
		const { pid, processStartedAtMs } = parsed;
		return Number.isInteger(pid) && typeof pid === "number" && pid > 0 && typeof processStartedAtMs === "number"
			? { pid, processStartedAtMs }
			: undefined;
	} catch {
		return undefined;
	}
}

function* ownerGone(owner: LockOwner): Steps<boolean> {
	// Our own pid: held by this very process, or left by an earlier one that wore the same pid.
	if (owner.pid === process.pid) return !sameProcessStart(owner.processStartedAtMs, ownProcessStartedAtMs());
	const started = yield* ask<number | null | undefined>({ kind: "start", pid: owner.pid });
	if (started === null) return true;
	return started !== undefined && !sameProcessStart(owner.processStartedAtMs, started);
}

function* predatesBoot(dir: LockIdentity): Steps<boolean> {
	return dir.mtimeMs < (yield* ask<number>({ kind: "boot" })) - BOOT_INSTANT_TOLERANCE_MS;
}

function* reclaimFile(lock: string, judged: LockIdentity): Steps<boolean> {
	const raw = yield* ask<string | undefined>({ kind: "read", path: lock });
	if (raw === undefined) return true;
	const owner = parseOwner(raw);
	const gone = owner === undefined ? yield* predatesBoot(judged) : yield* ownerGone(owner);
	if (!gone) return false;
	const aside = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}.reclaim`;
	if (!(yield* ask<boolean>({ kind: "rename", from: lock, to: aside }))) return true;
	try {
		const moved = yield* ask<LockIdentity | undefined>({ kind: "stat", path: aside });
		// Another contender reclaimed and retook it between the judgment and the move: put that holder's lock back.
		if (moved?.dev !== judged.dev || moved.ino !== judged.ino) yield* ask({ kind: "link", from: aside, to: lock });
	} finally {
		yield* ask({ kind: "unlink", path: aside });
	}
	return true;
}

/** A directory lock an older build took, with its owner record (if any) beside it. */
function* reclaimDirectory(lock: string, judged: LockIdentity): Steps<boolean> {
	const record = `${lock}.owner`;
	const raw = yield* ask<string | undefined>({ kind: "read", path: record });
	const owner = raw === undefined ? undefined : parseOwner(raw);
	const gone = owner === undefined ? yield* predatesBoot(judged) : yield* ownerGone(owner);
	if (!gone) return false;
	const aside = `.${process.pid}.${randomBytes(4).toString("hex")}.reclaim`;
	if (raw !== undefined) {
		if (!(yield* ask<boolean>({ kind: "rename", from: record, to: record + aside }))) return true;
		if ((yield* ask<string | undefined>({ kind: "read", path: record + aside })) !== raw) {
			yield* ask({ kind: "rename", from: record + aside, to: record });
			return true;
		}
	}
	if (yield* ask<boolean>({ kind: "rename", from: lock, to: lock + aside })) {
		const moved = yield* ask<LockIdentity | undefined>({ kind: "stat", path: lock + aside });
		if (moved?.dev === judged.dev && moved.ino === judged.ino) yield* ask({ kind: "rmdir", path: lock + aside });
		else yield* ask({ kind: "rename", from: lock + aside, to: lock });
	}
	if (raw !== undefined) yield* ask({ kind: "unlink", path: record + aside });
	return true;
}

/** Reclaims `lock` if its owner is provably gone; true when the caller should try to take it again. */
function* reclaim(lock: string): Steps<boolean> {
	const judged = yield* ask<LockIdentity | undefined>({ kind: "stat", path: lock });
	if (judged === undefined) return true;
	return judged.file ? yield* reclaimFile(lock, judged) : yield* reclaimDirectory(lock, judged);
}

/** Publishes this process's record as `lock`: the record, or undefined when a lock is already there. */
function* publish(lock: string): Steps<string | undefined> {
	const record = lockOwnerRecord();
	const temp = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		yield* ask({ kind: "create", path: temp, content: record });
		const linked = yield* ask<"linked" | "exists" | "unsupported">({ kind: "link", from: temp, to: lock });
		if (linked === "linked") return record;
		if (linked === "exists") return undefined;
		// A filesystem without hard links: an exclusive create, which a kill mid-write leaves without a readable record.
		return (yield* ask<boolean>({ kind: "create", path: lock, content: record })) ? record : undefined;
	} finally {
		try {
			yield* ask({ kind: "unlink", path: temp });
		} catch {
			// The record may be published by now, and only the caller can release it. The sweep takes the file later.
		}
	}
}

const ORPHAN_TEMP_SUFFIX = /^\.(\d+)\.[0-9a-f]+\.(?:tmp|reclaim)$/;

/**
 * Removes orphan `<lock>.<pid>.<hex>.tmp` and `.reclaim` siblings left behind by
 * crashed or interrupted lock contenders whose process is provably gone (senpi#9306). A `.reclaim` is a directory
 * while (or, after a kill, because) a contender retires the directory lock of an older build (senpi#9457).
 */
function* sweepOrphanLockTemps(lock: string): Steps<void> {
	const dir = dirname(lock);
	const prefix = basename(lock);
	const names = yield* ask<string[]>({ kind: "readdir", path: dir });
	for (const name of names) {
		if (!name.startsWith(prefix)) continue;
		const match = ORPHAN_TEMP_SUFFIX.exec(name.slice(prefix.length));
		if (!match) continue;
		try {
			yield* sweepOrphan(join(dir, name), Number(match[1]));
		} catch {
			// One leftover that cannot be read or removed must not keep the ones after it.
		}
	}
}

function* sweepOrphan(candidate: string, pid: number): Steps<void> {
	const info = yield* ask<LockIdentity | undefined>({ kind: "stat", path: candidate });
	if (info === undefined) return;
	const raw = info.file ? yield* ask<string | undefined>({ kind: "read", path: candidate }) : "";
	if (raw === undefined) return;
	const owner = parseOwner(raw);
	let gone = false;
	if (owner !== undefined) {
		gone = yield* ownerGone(owner);
	} else {
		if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
			gone = (yield* ask<number | null | undefined>({ kind: "start", pid })) === null;
		}
		// A directory keeps the time of the old lock it was, which says nothing about the process that moved it aside.
		if (!gone && info.file) gone = yield* predatesBoot(info);
	}
	if (gone) yield* ask({ kind: info.file ? "unlink" : "rmdir", path: candidate });
}

function* take(lock: string): Steps<string> {
	const taken = (yield* publish(lock)) ?? ((yield* reclaim(lock)) ? yield* publish(lock) : undefined);
	if (taken === undefined) throw Object.assign(new Error("Session file is busy"), { code: "ELOCKED" });
	try {
		yield* sweepOrphanLockTemps(lock);
	} catch {
		// The lock is held from here on, so its record must reach the caller: without it nobody could release the lock,
		// and the session would stay busy until this process ends. What could not be swept only takes up space.
	}
	return taken;
}

/** Removes `lock` only while it still holds `record`: a lock that changed hands is left to its holder. */
function* release(lock: string, record: string): Steps<void> {
	if ((yield* ask<string | undefined>({ kind: "read", path: lock })) === record)
		yield* ask({ kind: "unlink", path: lock });
}

/** Takes `lock` for this process, reclaiming it from a provably gone owner; throws ELOCKED while it is held. */
export function takeLockSync(lock: string): string {
	return runSync(take(lock));
}

export function takeLock(lock: string): Promise<string> {
	return runAsync(take(lock));
}

/** Releases a lock taken with `record`. */
export function releaseLockSync(lock: string, record: string): void {
	runSync(release(lock, record));
}

export function releaseLock(lock: string, record: string): Promise<void> {
	return runAsync(release(lock, record));
}

export function removeOwnerToken(dir: string, unlink: typeof fs.unlinkSync): void {
	try {
		unlink(`${dir}.owner`);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
}
