/**
 * Who holds a lock directory, and when that holder is provably gone (senpi#8824).
 *
 * Every holder writes an owner record beside its lock directory (`<lock>.owner`) right after creating it: a random
 * token, its pid and its process start instant. A contender that finds the lock taken reclaims it only when the
 * recorded owner is gone: no running process wears its pid, or the process wearing it started at another instant (the
 * pid was reused). A live owner keeps its lock however long it is paused, and so does an owner whose start instant
 * cannot be read. A lock without a readable record (an older build, or a holder between its mkdir and its record) is
 * kept unless the directory predates this boot, when nothing that could hold it is left.
 *
 * A reclaim first moves the record aside, so only one contender acts on it, then moves the directory aside and removes
 * it only while it is still the directory that was judged. The protocol is written once as a sequence of steps, run
 * synchronously by the store-lock policy and asynchronously by the transcript writer lock.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { uptime } from "node:os";
import {
	BOOT_INSTANT_TOLERANCE_MS,
	ownProcessStartedAtMs,
	processBootAtMs,
	sameProcessStart,
} from "./extensions/builtin/terminal/process-identity.ts";
import { isLockError } from "./lockfile-policy.ts";
import {
	processIsLive,
	processStartTimeMs,
	readDarwinProcess,
	readProcessIdentity,
} from "../utils/process-identity.ts";

interface LockOwner {
	readonly pid: number;
	readonly processStartedAtMs: number;
}

interface DirIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly mtimeMs: number;
}

/** The record a holder writes to `<lock>.owner`. The token keeps two acquisitions by one process distinct. */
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

/**
 * One filesystem or process-table question. `start` answers with the start instant of the running process wearing a
 * pid, `null` when none runs (gone or exited unreaped), or `undefined` when the platform cannot say.
 */
type Step =
	| { readonly kind: "stat"; readonly path: string }
	| { readonly kind: "read"; readonly path: string }
	| { readonly kind: "rename"; readonly from: string; readonly to: string }
	| { readonly kind: "rmdir"; readonly path: string }
	| { readonly kind: "unlink"; readonly path: string }
	| { readonly kind: "start"; readonly pid: number }
	| { readonly kind: "boot" };

type Steps<T> = Generator<Step, T, unknown>;

function* ask<T>(step: Step): Steps<T> {
	return (yield step) as T;
}

function* ownerGone(owner: LockOwner): Steps<boolean> {
	// Our own pid: held by this very process, or left by an earlier one that wore the same pid.
	if (owner.pid === process.pid) return !sameProcessStart(owner.processStartedAtMs, ownProcessStartedAtMs());
	const started = yield* ask<number | null | undefined>({ kind: "start", pid: owner.pid });
	if (started === null) return true;
	return started !== undefined && !sameProcessStart(owner.processStartedAtMs, started);
}

function* predatesBoot(dir: DirIdentity): Steps<boolean> {
	return dir.mtimeMs < (yield* ask<number>({ kind: "boot" })) - BOOT_INSTANT_TOLERANCE_MS;
}

function* reclaim(lock: string): Steps<boolean> {
	const record = `${lock}.owner`;
	const judged = yield* ask<DirIdentity | undefined>({ kind: "stat", path: lock });
	if (judged === undefined) return true;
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
		const moved = yield* ask<DirIdentity | undefined>({ kind: "stat", path: lock + aside });
		if (moved?.dev === judged.dev && moved.ino === judged.ino) yield* ask({ kind: "rmdir", path: lock + aside });
		else yield* ask({ kind: "rename", from: lock + aside, to: lock });
	}
	if (raw !== undefined) yield* ask({ kind: "unlink", path: record + aside });
	return true;
}

function missing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function identity(stats: fs.BigIntStats): DirIdentity {
	return { dev: stats.dev, ino: stats.ino, mtimeMs: Number(stats.mtimeMs) };
}

function startSync(pid: number): number | null | undefined {
	if (!processIsLive(pid)) return null;
	if (process.platform === "linux") {
		let stat: string;
		try {
			stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		} catch {
			return processIsLive(pid) ? undefined : null;
		}
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		if (fields[0] === "Z") return null;
		const bootSeconds = /^btime (\d+)$/m.exec(fs.readFileSync("/proc/stat", "utf8"))?.[1];
		const ticks = Number(fields[19]);
		// Start ticks count USER_HZ (100) from boot, as in the asynchronous probe.
		return bootSeconds === undefined || !Number.isFinite(ticks) ? undefined : Number(bootSeconds) * 1000 + ticks * 10;
	}
	if (process.platform === "darwin") {
		const info = readDarwinProcess(pid);
		if (info === undefined) return undefined;
		return info.zombie ? null : processStartTimeMs(`${info.osStart} UTC`);
	}
	return undefined;
}

function performSync(step: Step): unknown {
	switch (step.kind) {
		case "stat": {
			const stats = fs.statSync(step.path, { bigint: true, throwIfNoEntry: false });
			return stats && identity(stats);
		}
		case "read":
			try {
				return fs.readFileSync(step.path, "utf8");
			} catch (error) {
				if (missing(error)) return undefined;
				throw error;
			}
		case "rename":
			try {
				fs.renameSync(step.from, step.to);
				return true;
			} catch (error) {
				if (missing(error)) return false;
				throw error;
			}
		case "rmdir":
			return fs.rmdirSync(step.path);
		case "unlink":
			return fs.rmSync(step.path, { force: true });
		case "start":
			return startSync(step.pid);
		case "boot":
			return Date.now() - uptime() * 1000;
	}
}

async function performAsync(step: Step): Promise<unknown> {
	switch (step.kind) {
		case "stat":
			return fsp.stat(step.path, { bigint: true }).then(identity, (error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			});
		case "read":
			return fsp.readFile(step.path, "utf8").catch((error: unknown) => {
				if (missing(error)) return undefined;
				throw error;
			});
		case "rename":
			return fsp.rename(step.from, step.to).then(
				() => true,
				(error: unknown) => {
					if (missing(error)) return false;
					throw error;
				},
			);
		case "rmdir":
			return fsp.rmdir(step.path);
		case "unlink":
			return fsp.rm(step.path, { force: true });
		case "start": {
			const seen = await readProcessIdentity(step.pid);
			if (seen.kind === "absent") return null;
			return seen.kind === "present" ? processStartTimeMs(seen.identity) : undefined;
		}
		case "boot":
			return processBootAtMs();
	}
}

/** Reclaims `lock` if its owner is provably gone; true when the caller should try to take it again. */
export function reclaimAbandonedLockSync(lock: string): boolean {
	const steps = reclaim(lock);
	let next = steps.next();
	while (!next.done) next = steps.next(performSync(next.value));
	return next.value;
}

export async function reclaimAbandonedLock(lock: string): Promise<boolean> {
	const steps = reclaim(lock);
	let next = steps.next();
	while (!next.done) next = steps.next(await performAsync(next.value));
	return next.value;
}

/** `reclaimAbandoned`: a contended lock whose recorded owner is provably gone is reclaimed and taken (senpi#8824). */
export type ReclaimOption = { readonly reclaimAbandoned?: boolean };

export function acquireReclaiming<T>(lockDir: () => string, reclaim: boolean | undefined, acquire: () => T): T {
	try {
		return acquire();
	} catch (error) {
		if (reclaim !== true || !isLockError(error) || !reclaimAbandonedLockSync(lockDir())) throw error;
		return acquire();
	}
}

export function removeOwnerToken(dir: string, unlink: typeof fs.unlinkSync): void {
	try {
		unlink(`${dir}.owner`);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
}
