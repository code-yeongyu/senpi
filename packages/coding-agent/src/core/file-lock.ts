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
import { createHash } from "node:crypto";
import * as nodeFs from "node:fs";
import { basename, resolve } from "node:path";
import { hasFunctions, realmRegistry, realmRegistryLookup } from "@earendil-works/pi-realm-registry";
import lockfile from "proper-lockfile";
import { appendDebugLogEntry } from "./hidden-stdout-log.ts";
import { acquireReclaiming, lockOwnerRecord, type ReclaimOption, removeOwnerToken } from "./lock-owner.ts";
import { sessionLockFs } from "./session-lock-fs.ts";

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
		const token = lockOwnerRecord();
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
type StoreRelease = (() => void) & { readonly target?: string };

export function lockSyncOwnerChecked(path: string, options: lockfile.LockOptions & ReclaimOption = {}): StoreRelease {
	const { reclaimAbandoned, ...lockOptions } = options;
	let ownerToken: string | undefined;
	const baseFs = (lockOptions as { fs?: LockFs }).fs ?? nodeFs;
	// Resolve once, before acquisition. The owner token and dependent locks must
	// use the same resource even when the caller opened through a symlink.
	const target = lockOptions.realpath === false ? resolve(path) : baseFs.realpathSync(path);
	const lockDir = lockOptions.lockfilePath ?? `${target}.lock`;
	const release = acquireReclaiming(
		() => lockDir,
		reclaimAbandoned,
		() =>
			lockfile.lockSync(target, {
				...lockOptions,
				realpath: false,
				fs: ownerCheckedFs(
					baseFs,
					() => ownerToken,
					(dir) =>
						logLockEvent("file lock found taken over at release", {
							event: "file_lock_lost_at_release",
							...lockLogFields(dir),
						}),
				),
			}),
	);
	try {
		const token = lockOwnerRecord();
		nodeFs.writeFileSync(`${lockDir}.owner`, token, { mode: 0o600 });
		ownerToken = token;
	} catch {
		// No token: release falls back to the library's plain removal, never worse than before.
	}
	return Object.assign(release, { target });
}

type StoreOptions = lockfile.LockOptions & ReclaimOption & { realpath: boolean };
type StoreLock = (path: string, options: StoreOptions) => StoreRelease;
interface SessionStoreLocks {
	run<T>(task: () => Promise<T>): Promise<T>;
	current(): StoreLock | undefined;
}

const SESSION_STORE_LOCKS = "@code-yeongyu/senpi/session-store-locks/v1";

function isSessionStoreLocks(value: unknown): value is SessionStoreLocks {
	return hasFunctions(value, ["run", "current"]);
}

// A plugin's store can live in another copy of the engine. Share the command's
// lock policy across all copies on this loop.
function createSessionStoreLocks(): SessionStoreLocks {
	const scope = new AsyncLocalStorage<StoreLock>();
	return {
		current: () => scope.getStore(),
		run: async (task) => scope.run(lockSessionStore, task),
	};
}

export function withSessionStoreLocks<T>(task: () => Promise<T>): Promise<T> {
	return realmRegistry(SESSION_STORE_LOCKS, createSessionStoreLocks, isSessionStoreLocks).run(task);
}

export function lockStoreSync(path: string, options: StoreOptions): StoreRelease {
	const acquire = realmRegistryLookup(SESSION_STORE_LOCKS, isSessionStoreLocks)?.current() ?? lockSyncOwnerChecked;
	return acquire(path, options);
}

function lockSessionStore(path: string, options: StoreOptions): StoreRelease {
	const { reclaimAbandoned, ...lockOptions } = options;
	// The library keys its heartbeat and release by the resource, even with an
	// explicit lockfilePath. Trust and hook state share a parent, but not a lock.
	const dir = lockOptions.lockfilePath ? resolve(lockOptions.lockfilePath) : `${resolve(path)}.lock`;
	const adapter = sessionLockFs(nodeFs);
	const release = acquireReclaiming(
		() => (lockOptions.realpath ? `${nodeFs.realpathSync(path)}.lock` : dir),
		reclaimAbandoned,
		() =>
			lockOptions.realpath
				? lockfile.lockSync(path, { ...lockOptions, fs: adapter.fs })
				: lockfile.lockSync(dir, { ...lockOptions, lockfilePath: dir, fs: adapter.fs }),
	);
	const lockedDir = adapter.acquired();
	if (lockOptions.realpath && !lockedDir?.endsWith(".lock")) {
		release();
		throw new Error("Cannot establish canonical session lock identity");
	}
	// Other store locks stay sidecar-free; a reclaimable lock records who holds it.
	if (reclaimAbandoned) {
		try {
			nodeFs.writeFileSync(`${lockedDir ?? dir}.owner`, lockOwnerRecord(), { mode: 0o600 });
		} catch {
			// No record: the lock is still held, and a contender keeps it like any owner-less lock.
		}
	}
	if (!lockOptions.realpath || !lockedDir) return release;
	return Object.assign(release, { target: lockedDir.slice(0, -".lock".length) });
}
