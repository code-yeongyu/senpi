/**
 * The ensure lock of one endpoint: the one lock every operation that changes WHO serves a socket takes
 * first - `ensureHost` (start, reuse, upgrade), `handoffHost` (a forced handoff) and `host gc` (removal) -
 * so none of them ever acts on a state another one is halfway through changing.
 *
 * It is keyed by the socket's transport address rather than by any agent directory, so two
 * installations targeting one endpoint exclude each other, and on POSIX by the canonical spelling of
 * that address, so two spellings of one socket exclude each other too.
 *
 * It is two locks, always taken in this order:
 *
 * 1. `<tmpdir>/senpi-rpc-host-locks-<uid>/<hash>.lock`, the only one an engine from before the second lock takes;
 * 2. `<socket>.ensure.lock` beside the socket. Processes can have different temp directories (a service with its own
 *    `/tmp`, a TMPDIR per job), but whoever may change a socket sees the directory it is in.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, link, lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { canonicalEndpointPath } from "./host-daemon-paths.ts";
import { acquireOwnershipSafeLock } from "./ownership-safe-lock.ts";
import { resolveSocketTransportAddress } from "./socket-transport.ts";

/** Per-connection acquisition budget. Each busy retry yields to the event loop. */
const LOCK_BUSY_WAIT_MS = 100;

/**
 * The directory every endpoint lock lives in: one per OS user. A single shared directory in the shared temp dir was
 * created by whichever user started an engine first, and every other user of the computer could then not start one.
 */
function hostLockDirectory(uid: number | undefined): string {
	return join(tmpdir(), `senpi-rpc-host-locks-${uid ?? 0}`);
}

/** The endpoint lock every ensure of `socket` serializes on, without its `.lock` suffix. */
export function hostEnsureLockTarget(socket: string, uid: number | undefined = process.getuid?.()): string {
	// senpi#6738: the OS temp directory is shared by every user of the machine, and the first user's root
	// directory is not writable by a second one, so the same socket's ensure lock deadlocked across users
	// (EACCES). The root is per user; the socket name inside it is unchanged, so existing single-user
	// installs keep their lock files' names.
	return join(hostLockDirectory(uid), createSocketLockName(socket));
}

class HostLockDirUnsafeError extends Error {
	readonly code = "host_lock_dir_unsafe";
	constructor(directory: string) {
		super(`host_lock_dir_unsafe: ${directory} is not a private directory of this user`);
	}
}

class HostLockFileUnsafeError extends Error {
	readonly code = "host_lock_file_unsafe";
	constructor(file: string) {
		super(`host_lock_file_unsafe: ${file} is not a regular file of this user; remove it`);
	}
}

/**
 * Creates the lock directory 0700, or proves an existing one is a real directory of this user: opened without following
 * a symlink and checked through that handle, so nothing planted at the predictable name is ever used or changed.
 * Anything else is refused with `host_lock_dir_unsafe` instead of an unexplained start failure.
 */
export async function prepareHostLockDirectory(): Promise<void> {
	const directory = hostLockDirectory(process.getuid?.());
	if (process.platform === "win32") {
		await mkdir(directory, { recursive: true });
		return;
	}
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(() => {
		throw new HostLockDirUnsafeError(directory);
	});
	try {
		const stat = await handle.stat();
		if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw new HostLockDirUnsafeError(directory);
		if ((stat.mode & 0o077) !== 0) await handle.chmod(0o700);
	} finally {
		await handle.close();
	}
}

/** `createDirectory`: the caller is about to start a host here, so the socket's directory is made when it is missing. */
export async function acquireHostEnsureLock(
	socket: string,
	waitMs: number,
	options: { readonly createDirectory?: boolean } = {},
): Promise<() => Promise<void>> {
	const deadline = Date.now() + waitMs;
	const lockTarget = hostEnsureLockTarget(socket);
	await prepareHostLockDirectory();
	await writeFile(lockTarget, "", { flag: "a", mode: 0o600 });
	const releaseTemp = await acquireOwnershipSafeLock(`${lockTarget}.lock`, hostEnsureLockOptions(waitMs));
	try {
		const releaseSocket = await acquireSocketSideLock(socket, deadline, options.createDirectory ?? false);
		return async () => {
			try {
				await releaseSocket?.();
			} finally {
				await releaseTemp();
			}
		};
	} catch (error) {
		await releaseTemp();
		throw error;
	}
}

/** The lock file beside a POSIX path `socket`; an exit that cannot take the lock removes it with the socket. */
export function socketSideLockPath(socket: string): string {
	return `${canonicalEndpointPath(socket)}.ensure.lock`;
}

/**
 * The lock beside the socket; `undefined` where there can be none: a named pipe, an abstract socket, a file system
 * without hard links, and a directory this process cannot write to, where it cannot replace the socket either.
 *
 * The file stays while the socket is there. The holder that leaves no socket behind removes it before it lets go. A
 * waiter may then hold the lock of the removed file: it holds the endpoint only when the file at the path is still the
 * one it saw before it waited.
 */
async function acquireSocketSideLock(
	socket: string,
	deadline: number,
	createDirectory: boolean,
): Promise<(() => Promise<void>) | undefined> {
	if (process.platform === "win32" || socket.startsWith("\0")) return undefined;
	const socketPath = canonicalEndpointPath(socket);
	const lockPath = socketSideLockPath(socket);
	if (createDirectory) await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
	if (!(await isWritable(dirname(lockPath)))) return undefined;
	for (;;) {
		const expected = await lockFileStat(lockPath);
		if (expected === undefined) {
			if (await publishLockFile(lockPath)) continue;
			return undefined;
		}
		const release = await acquireOwnershipSafeLock(
			lockPath,
			hostEnsureLockOptions(Math.max(0, deadline - Date.now())),
		);
		let held = false;
		try {
			held = (await lockFileStat(lockPath))?.identity === expected.identity;
		} finally {
			if (!held) await release();
		}
		if (!held) continue;
		return async () => {
			try {
				// A file without its database page still has a journal under this name, so it stays until it has one.
				if (expected.size > 0 && (await isGone(socketPath))) await rm(lockPath, { force: true });
			} finally {
				await release();
			}
		};
	}
}

/**
 * What SQLite writes for a new, empty database. Without it the first holder makes SQLite write this page through
 * `<lock>-journal`, a name that two files at one path would share.
 */
function emptyDatabase(): Buffer {
	const page = Buffer.alloc(4096);
	page.write("SQLite format 3\0", "latin1");
	page.set([0x10, 0, 1, 1, 0, 64, 32, 32], 16); // page size 4096, rollback journal, fixed payload fractions
	page[31] = 1; // one page
	page.set([0x0d, 0, 0, 0, 0, 0x10, 0], 100); // an empty table leaf whose cells start at the page's end
	return page;
}

/**
 * Puts a lock file at `lockPath` unless there is one; false on a file system without hard links. It is linked into
 * place and never opened there: POSIX drops every lock a process has on a file as soon as it closes any handle to it.
 */
async function publishLockFile(lockPath: string): Promise<boolean> {
	const staged = `${lockPath}.${process.pid}-${randomUUID()}`;
	try {
		await writeFile(staged, emptyDatabase(), { flag: "wx", mode: 0o600 });
		await link(staged, lockPath);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "";
		if (code === "EEXIST") return true;
		if (/^(?:EPERM|ENOSYS|ENOTSUP|EOPNOTSUPP)$/.test(code)) return false;
		throw error;
	} finally {
		await rm(staged, { force: true });
	}
}

/**
 * The file at `lockPath`, `undefined` when it is gone. Its times are part of its identity, because a file system may give
 * a later file the inode number of a removed one. In a shared directory anyone can plant the name first.
 */
async function lockFileStat(
	lockPath: string,
): Promise<{ readonly identity: string; readonly size: bigint } | undefined> {
	const stats = await lstat(lockPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
	if (!stats) return undefined;
	const uid = process.getuid?.();
	if (!stats.isFile() || (Number(stats.uid) !== uid && uid !== 0)) throw new HostLockFileUnsafeError(lockPath);
	return { identity: `${stats.dev}:${stats.ino}:${stats.birthtimeNs}:${stats.ctimeNs}`, size: stats.size };
}

const isWritable = (directory: string): Promise<boolean> =>
	access(directory, constants.W_OK).then(
		() => true,
		() => false,
	);

const isGone = (path: string): Promise<boolean> =>
	lstat(path).then(
		() => false,
		(error: NodeJS.ErrnoException) => error.code === "ENOENT",
	);

export function hostEnsureLockOptions(waitMs: number) {
	return {
		retries: { retries: Math.ceil(waitMs / LOCK_BUSY_WAIT_MS), minTimeout: 20, maxTimeout: LOCK_BUSY_WAIT_MS },
	} as const;
}

function createSocketLockName(socket: string): string {
	return createHash("sha256").update(socketLockAddress(socket), "utf8").digest("hex").slice(0, 32);
}

/**
 * One address per PHYSICAL socket: the canonical endpoint path (`/tmp` vs `/private/tmp`, a symlinked
 * agent directory), the identity the daemon directory is named by, so a gc holding one spelling's lock
 * can never unlink the socket an ensure through the other spelling just bound. Named pipes and abstract
 * sockets have no directory to resolve.
 */
function socketLockAddress(socket: string): string {
	if (process.platform === "win32" || socket.startsWith("\0")) {
		return resolveSocketTransportAddress(socket, process.platform);
	}
	return canonicalEndpointPath(socket);
}
