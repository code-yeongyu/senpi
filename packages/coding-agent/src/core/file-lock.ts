/**
 * The entry point for proper-lockfile locks, async and sync (test/proper-lockfile-reference-guard.test.ts
 * rejects any other proper-lockfile reference under packages/<name>/src except listed vendored
 * self-contained files, whose every lock call passes its own onCompromised).
 *
 * proper-lockfile 4.1.2 refreshes a held lock from a timer: it `stat`s the lock directory, then
 * `utimes` it. Only the `utimes` callback checks `lock.released`. An unlock that lands while the
 * `stat` is in flight therefore gets a late ENOENT for its own, already-removed lock directory,
 * and the dependency reports that as a compromise. The default `onCompromised` throws from a
 * timer callback, which is an uncaught exception that kills the process.
 *
 * `lockWithLossHandling` always passes an `onCompromised` that never throws:
 * - after `release()` it is a no-op (the release race above; nothing is wrong);
 * - while the lock is held it marks the lock lost, logs one structured entry, and calls `onLost`.
 *   A holder that lost a live lock must stop: a long-lived owner passes an `onLost` that stops it,
 *   and every write under the lock calls `assertHeld()` right before its write or rename, so it
 *   fails with a typed `FileLockLostError` instead of overwriting the new owner's state.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { basename, resolve } from "node:path";
import { hasFunctions, realmRegistry, realmRegistryLookup } from "@earendil-works/pi-realm-registry";
import lockfile from "proper-lockfile";
import { appendDebugLogEntry } from "./hidden-stdout-log.ts";

export type FileLockOptions = Omit<lockfile.LockOptions, "onCompromised"> & {
	/** Called once, while the lock is still held, when the lock is reported compromised. Must not throw. */
	onLost?: (error: Error) => void;
};

export interface HeldFileLock {
	/** Releases the lock. A lost lock is already gone, so releasing it is a no-op. */
	release(): Promise<void>;
	/** True once the lock was reported compromised while held. */
	lost(): boolean;
	/** Throws FileLockLostError when the lock was lost; call right before the commit step. */
	assertHeld(): void;
}

export class FileLockLostError extends Error {
	readonly code = "ELOCKLOST";
	readonly path: string;

	constructor(path: string, cause: Error) {
		super(
			`File lock on ${basename(path)} was lost before the write committed: the lock was removed or reclaimed by another process. The write was skipped.`,
			{ cause },
		);
		this.name = "FileLockLostError";
		this.path = path;
	}
}

/** Logs never carry absolute paths: a lock is named by its basename plus a short hash of its full path. */
function lockLogFields(path: string): { lock: string; lockId: string } {
	return { lock: basename(path), lockId: createHash("sha256").update(path).digest("hex").slice(0, 12) };
}

function logLockEvent(header: string, fields: Record<string, unknown>): void {
	try {
		appendDebugLogEntry(header, JSON.stringify(fields));
	} catch {
		// The debug log is best effort; this runs on a heartbeat timer, so nothing here may throw.
	}
}

type LockFs = typeof nodeFs;

/**
 * The lock library removes a lock directory by path, on release and on a stale takeover alike, and never checks that
 * the directory is still the one this holder created (senpi#6428). A holder that lost its lock without learning it (its
 * refresh stalled past the stale bound and another caller took the lock over) would delete the NEW holder's lock, so a
 * third caller could take it while the second is still writing. Each holder therefore writes a random owner token to
 * `<lock dir>.owner` right after acquiring, and its removal of the lock directory goes ahead only while that token is
 * still its own; otherwise it removes nothing and reports the lock as lost. The token lives BESIDE the directory so the
 * library's stale takeover (and plain lockSync users) can still remove an empty directory. Before the lock is held (the
 * library's own takeover of another holder's dead lock) the directory is removed as before, after its stale token. The
 * exit-time removal (rmdirSync) is checked the same way. What remains is the few microseconds between reading the
 * token and removing the directory, against up to one refresh interval before.
 */
function ownerCheckedFs(
	base: LockFs,
	ownToken: () => string | undefined,
	onForeign: (lockDir: string) => void,
): LockFs {
	// The token file is ours, so a caller-supplied fs that lacks a method falls back to node:fs for it.
	const tokenFs = {
		readFile: base.readFile ?? nodeFs.readFile,
		unlink: base.unlink ?? nodeFs.unlink,
		readFileSync: base.readFileSync ?? nodeFs.readFileSync,
		unlinkSync: base.unlinkSync ?? nodeFs.unlinkSync,
	};
	// Before this holder owns the lock (the library's takeover of a stale lock, or its cleanup of a failed acquire),
	// removal stays plain, but the previous holder's token goes first: a stale holder that releases while this
	// takeover is still between mkdir and the new token must find no token, not its own.
	const verdict = (
		token: string,
		current: string | undefined,
		readError: NodeJS.ErrnoException | null,
	): "own" | "foreign" =>
		readError?.code === "ENOENT" || (readError === null && current !== token) ? "foreign" : "own";
	const rmdir = (lockDir: string, callback: (error: NodeJS.ErrnoException | null) => void): void => {
		const token = ownToken();
		if (token === undefined) {
			tokenFs.unlink(`${lockDir}.owner`, () => base.rmdir(lockDir, callback));
			return;
		}
		tokenFs.readFile(`${lockDir}.owner`, "utf8", (readError, current) => {
			// Only a missing token or someone else's means the lock changed hands; any other read error keeps the
			// pre-fix behavior (remove the directory) instead of leaving a dead lock behind for retries:0 callers.
			if (verdict(token, current, readError) === "foreign") {
				onForeign(lockDir);
				callback(null);
				return;
			}
			tokenFs.unlink(`${lockDir}.owner`, () => base.rmdir(lockDir, callback));
		});
	};
	// The library also removes every lock it believes it holds when the process exits, synchronously.
	const rmdirSync = (lockDir: string): void => {
		const token = ownToken();
		if (token !== undefined) {
			let current: string | undefined;
			let readError: NodeJS.ErrnoException | null = null;
			try {
				current = tokenFs.readFileSync(`${lockDir}.owner`, "utf8");
			} catch (error) {
				readError = error as NodeJS.ErrnoException;
			}
			if (verdict(token, current, readError) === "foreign") {
				onForeign(lockDir);
				return;
			}
		}
		removeOwnerToken(lockDir, tokenFs.unlinkSync);
		base.rmdirSync(lockDir);
	};
	// A plain object, never a prototype write: under Bun the node:fs module namespace is frozen, and an object built on
	// it with Object.create cannot take an own rmdir (TypeError, readonly property). A spread would drop inherited methods.
	// Every method the caller's fs offers, own or inherited (for...in), copied onto a fresh object.
	const copy: Record<string, unknown> = {};
	for (const key in base) copy[key] = (base as unknown as Record<string, unknown>)[key];
	return Object.assign(copy, { rmdir, rmdirSync }) as unknown as LockFs;
}

export async function lockWithLossHandling(path: string, options: FileLockOptions = {}): Promise<HeldFileLock> {
	const { onLost, ...lockOptions } = options;
	let released = false;
	let lostError: Error | undefined;
	let ownerToken: string | undefined;
	// The library's own default is graceful-fs (its retry-on-EMFILE wrapper). Passing an fs replaces that default, so
	// the lock calls (mkdir, stat, utimes, rmdir: one each per acquire, refresh or release) now use node:fs directly.
	const baseFs = (lockOptions as { fs?: LockFs }).fs ?? nodeFs;
	const releaseLock = await lockfile.lock(path, {
		...lockOptions,
		fs: ownerCheckedFs(
			baseFs,
			() => ownerToken,
			(lockDir) => {
				// Found at release: the holder learns it lost the lock, and the new holder's lock stays.
				if (lostError !== undefined) return;
				lostError = Object.assign(new Error("file lock was taken over by another holder before release"), {
					code: "ECOMPROMISED",
				});
				logLockEvent("file lock found taken over at release", {
					event: "file_lock_lost_at_release",
					...lockLogFields(lockDir),
				});
			},
		),
		onCompromised: (error: Error) => {
			if (released || lostError !== undefined) return;
			lostError = error;
			const fields = lockLogFields(lockOptions.lockfilePath ?? `${path}.lock`);
			logLockEvent("file lock lost while held", {
				event: "file_lock_lost",
				...fields,
				code: (error as NodeJS.ErrnoException).code,
			});
			try {
				onLost?.(error);
			} catch (callbackError) {
				logLockEvent("file lock onLost callback threw", {
					event: "file_lock_on_lost_threw",
					...fields,
					name: callbackError instanceof Error ? callbackError.name : typeof callbackError,
					code: (callbackError as NodeJS.ErrnoException | undefined)?.code,
				});
			}
		},
	});
	try {
		// The same directory the library locked: an explicit lockfilePath as given, else <file>.lock where the file is
		// canonicalised exactly as the library decides (its default is realpath: true, overridden by any explicit value).
		// Async: this runs on the session path, whose synchronous fs calls are frozen (no-sync-in-session-path).
		const canonical = { realpath: true, ...lockOptions }.realpath;
		const lockDir =
			lockOptions.lockfilePath ?? `${canonical ? await nodeFs.promises.realpath(path) : resolve(path)}.lock`;
		const token = randomBytes(16).toString("hex");
		await nodeFs.promises.writeFile(`${lockDir}.owner`, token, { mode: 0o600 });
		ownerToken = token;
	} catch {
		// No token: release falls back to the library's plain removal, never worse than before.
	}
	return {
		release: async () => {
			if (released) return;
			released = true;
			if (lostError !== undefined) return;
			await releaseLock();
		},
		lost: () => lostError !== undefined,
		assertHeld: () => {
			if (lostError !== undefined) throw new FileLockLostError(path, lostError);
		},
	};
}

/**
 * The synchronous lock for callers that cannot await (auth storage, settings and the two trust stores), with the same
 * owner-checked removal as lockWithLossHandling (senpi#6431). A sync holder cannot refresh, so another caller takes
 * its lock over only when the holder's whole process stalls past the stale bound inside its critical section (the
 * machine suspends); on release that holder then leaves the new holder's lock in place instead of removing it by path.
 * proper-lockfile's sync adapter runs every fs call through the `Sync` variant, so the owner check is `rmdirSync`.
 */
export function lockSyncOwnerChecked(path: string, options: lockfile.LockOptions = {}): () => void {
	let ownerToken: string | undefined;
	const baseFs = (options as { fs?: LockFs }).fs ?? nodeFs;
	const release = lockfile.lockSync(path, {
		...options,
		fs: ownerCheckedFs(
			baseFs,
			() => ownerToken,
			(lockDir) =>
				logLockEvent("file lock found taken over at release", {
					event: "file_lock_lost_at_release",
					...lockLogFields(lockDir),
				}),
		),
	});
	try {
		// The same directory the library locked, canonicalised as lockWithLossHandling does.
		const canonical = { realpath: true, ...options }.realpath;
		const lockDir = options.lockfilePath ?? `${canonical ? nodeFs.realpathSync(path) : resolve(path)}.lock`;
		const token = randomBytes(16).toString("hex");
		nodeFs.writeFileSync(`${lockDir}.owner`, token, { mode: 0o600 });
		ownerToken = token;
	} catch {
		// No token: release falls back to the library's plain removal, never worse than before.
	}
	return release;
}

function removeOwnerToken(dir: string, unlink: typeof nodeFs.unlinkSync): void {
	try {
		unlink(`${dir}.owner`);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}
}

type StoreOptions = lockfile.LockOptions & { realpath: false };
type StoreLock = (path: string, options: StoreOptions) => () => void;
type FinishRelease = (current: nodeFs.BigIntStats | undefined) => boolean;
interface SessionStoreLocks {
	run<T>(task: () => Promise<T>): Promise<T>;
	current(): StoreLock | undefined;
}

const SESSION_STORE_LOCKS = "@code-yeongyu/senpi/session-store-locks/v1";

function isSessionStoreLocks(value: unknown): value is SessionStoreLocks {
	return hasFunctions(value, ["run", "current"]);
}

// A plugin's store can live in another copy of the engine. All copies on this loop
// need the same pending releases so one never spins waiting for another.
function createSessionStoreLocks(): SessionStoreLocks {
	const pending = new Map<string, FinishRelease>();
	const scope = new AsyncLocalStorage<StoreLock>();
	return {
		current: () => scope.getStore(),
		async run(task) {
			const checks = new Set<Promise<void>>();
			const acquire: StoreLock = (path, options) => lockSessionStore(path, options, checks, pending);
			try {
				return await scope.run(acquire, task);
			} finally {
				if (checks.size) await Promise.all(checks);
			}
		},
	};
}

/** Wait for this command's pending owner checks before handing the result to the transport. */
export function withSessionStoreLocks<T>(task: () => Promise<T>): Promise<T> {
	return realmRegistry(SESSION_STORE_LOCKS, createSessionStoreLocks, isSessionStoreLocks).run(task);
}

export function lockStoreSync(path: string, options: StoreOptions): () => void {
	const acquire = realmRegistryLookup(SESSION_STORE_LOCKS, isSessionStoreLocks)?.current() ?? lockSyncOwnerChecked;
	return acquire(path, options);
}

// The library already stats the directory after mkdir to probe timestamp precision,
// and on EEXIST to decide whether a lock is stale. Pass those observations to the owner
// check instead of looking up the path again or publishing a synchronous sidecar.
function lockSessionStore(
	path: string,
	options: StoreOptions,
	checks: Set<Promise<void>>,
	pendingReleases: Map<string, FinishRelease>,
): () => void {
	const dir = options.lockfilePath ?? `${resolve(path)}.lock`;
	let owner: nodeFs.BigIntStats | undefined;
	let observed: nodeFs.BigIntStats | undefined;
	let remove = false;
	const fs = sessionLockFs(
		nodeFs.statSync,
		nodeFs.rmdirSync,
		(stat) => {
			observed = stat;
			if (owner === undefined && pendingReleases.get(dir)?.(stat)) {
				// This turn cannot wait on its own pending async check. The EEXIST probe
				// just confirmed ownership and finished that release. Retry exclusive mkdir.
				throw Object.assign(new Error("Previous store lock released"), { code: "ENOENT" });
			}
		},
		() => {
			if (owner !== undefined) return remove;
			// A stale takeover must invalidate the previous token before removing the
			// directory, or its old holder can remove this lock after we acquire it.
			removeOwnerToken(dir, nodeFs.unlinkSync);
			return true;
		},
	);
	const release = lockfile.lockSync(path, { ...options, fs });
	owner = observed;
	const finish: FinishRelease = (current) => {
		if (pendingReleases.get(dir) !== finish) return false;
		pendingReleases.delete(dir);
		remove =
			owner !== undefined &&
			current !== undefined &&
			owner.dev === current.dev &&
			owner.ino === current.ino &&
			owner.birthtimeNs === current.birthtimeNs &&
			owner.mtimeNs === current.mtimeNs;
		release();
		return remove;
	};
	return () => {
		pendingReleases.set(dir, finish);
		// Start after the current synchronous work, which may itself reacquire
		// the lock. Never act on an observation delayed across a suspension.
		const check = Promise.resolve()
			.then(async () => {
				for (let attempt = 0; attempt < 2 && pendingReleases.get(dir) === finish; attempt++) {
					const started = Date.now();
					const current = await nodeFs.promises.stat(dir, { bigint: true });
					// The lock library clamps stale to at least two seconds.
					if (Date.now() - started < 1_000) return current;
				}
				return undefined;
			})
			.then(finish, () => finish(undefined))
			.catch((error: unknown) => {
				process.emitWarning(`Could not release ${basename(dir)}: ${error instanceof Error ? error.name : "error"}`);
			})
			.then(() => {
				checks.delete(check);
			});
		checks.add(check);
	};
}

function sessionLockFs(
	stat: typeof nodeFs.statSync,
	rmdir: typeof nodeFs.rmdirSync,
	observe: (stats: nodeFs.BigIntStats) => void,
	canRemove: () => boolean,
) {
	return {
		...nodeFs,
		statSync(dir: string) {
			const stats = stat(dir, { bigint: true });
			observe(stats);
			return stats;
		},
		rmdirSync(dir: string) {
			if (canRemove()) rmdir(dir);
		},
	};
}
