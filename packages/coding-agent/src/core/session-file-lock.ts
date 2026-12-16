import { realpathSync } from "node:fs";
import { mkdir, realpath, rmdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { lockStoreSync } from "./file-lock.ts";
import { FILE_STORAGE_LOCK_OPTIONS } from "./lockfile-policy.ts";
import {
	clearTranscriptLockHolder,
	reclaimDeadTranscriptLock,
	recordTranscriptLockHolder,
} from "./transcript-lock-owner.ts";

function lockedError(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ELOCKED";
}

/** The lock directory the sync path uses: beside the resolved file, or beside the unresolved path of a new file. */
function syncLockDir(path: string): string {
	try {
		return `${realpathSync(path)}.lock`;
	} catch {
		return `${resolve(path)}.lock`;
	}
}

// All published writes use the same canonical lock, including the entire short-write loop.
export function lockTranscript(path: string): () => void {
	// A paused process may resume between backing up a tail and truncating it.
	// Age cannot establish owner death, so the lock never times out; it is reclaimed
	// only when its recorded owner is provably gone (senpi#8824).
	const options = { ...FILE_STORAGE_LOCK_OPTIONS, stale: Number.POSITIVE_INFINITY };
	const take = (): ReturnType<typeof lockStoreSync> => {
		try {
			const release = lockStoreSync(path, { ...options, realpath: true });
			if (!release.target) {
				release();
				throw new Error("Session lock did not report its resolved target");
			}
			return release;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			// A new file has no realpath. Creating its sibling lock resolves the
			// parent directory, including any directory aliases, in the filesystem.
			return lockStoreSync(path, options);
		}
	};
	let release: ReturnType<typeof lockStoreSync>;
	try {
		release = take();
	} catch (error) {
		if (!lockedError(error) || !reclaimDeadTranscriptLock(syncLockDir(path))) throw error;
		release = take();
	}
	const lockDir = release.target ? `${release.target}.lock` : syncLockDir(path);
	const holder = recordTranscriptLockHolder(lockDir);
	return () => {
		release();
		clearTranscriptLockHolder(lockDir, holder);
	};
}

// Same mkdir exclusion as synchronous store locks, with no lease to refresh.
async function acquire(path: string) {
	const dir = `${path}.lock`;
	const take = async (): Promise<boolean> => {
		try {
			await mkdir(dir, { mode: 0o700 });
			return true;
		} catch (error) {
			if (error instanceof Error && "code" in error && error.code === "EEXIST") return false;
			throw error;
		}
	};
	if (!(await take()) && !(reclaimDeadTranscriptLock(dir) && (await take()))) {
		throw Object.assign(new Error("Session file is busy"), { code: "ELOCKED" });
	}
	const holder = recordTranscriptLockHolder(dir);
	const owner = await stat(dir, { bigint: true });
	const held = async () => {
		const current = await stat(dir, { bigint: true });
		if (owner.dev !== current.dev || owner.ino !== current.ino || owner.birthtimeNs !== current.birthtimeNs) {
			throw new Error("Session write lock changed owners");
		}
	};
	return {
		assertHeld: held,
		release: async () => {
			await held();
			await rmdir(dir);
			clearTranscriptLockHolder(dir, holder);
		},
	};
}

export function unavailable(error: unknown): boolean {
	return (
		error instanceof Error && "code" in error && ["ELOCKED", "EACCES", "EPERM", "EROFS"].includes(String(error.code))
	);
}

async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		return join(await realpath(dirname(path)), basename(path));
	}
}

export async function withTranscriptLock<T>(
	path: string,
	run: (assertHeld: () => Promise<void>, target: string) => Promise<T>,
): Promise<T> {
	const target = await canonical(path);
	const writer = await acquire(target);
	try {
		const assertHeld = async () => {
			await writer.assertHeld();
			const file = await stat(target).catch((error: unknown) => {
				if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
				throw error;
			});
			if (file && file.nlink !== 1) throw new Error("Cannot change a multiply linked session");
		};
		await assertHeld();
		return await run(assertHeld, target);
	} finally {
		await writer.release();
	}
}
