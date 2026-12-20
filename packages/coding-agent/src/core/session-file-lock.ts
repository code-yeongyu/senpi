import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { releaseLock, releaseLockSync, takeLock, takeLockSync } from "./lock-owner.ts";

// One lock per canonical transcript, `<transcript>.lock`: a file holding its owner's record, published whole and
// removed whole, so a holder killed at any instant never leaves a lock that names no one (senpi#8824, lock-owner.ts).
// A paused process may resume between backing up a tail and truncating it, so age never ends a lock; it is reclaimed
// only once its recorded owner is provably gone.

// The locks asynchronous writers of this process hold or are taking on behalf of a named owner (the session manager
// that writes the transcript), each with the moment that writer lets go. A writer registers before it takes the lock
// and leaves after releasing it. Only the SAME owner may treat such a holder as its own: any other writer, a second
// manager through an alias or an adoption included, is refused with ELOCKED exactly as another process is.
interface OwnedWriter {
	readonly owner: object;
	readonly released: Promise<void>;
}
const asyncWriters = new Map<string, Set<OwnedWriter>>();

function heldBy(lock: string, owner: object): OwnedWriter[] {
	return [...(asyncWriters.get(lock) ?? [])].filter((writer) => writer.owner === owner);
}

/**
 * The transcript lock is held by an asynchronous writer of the same owner that is asking: a synchronous caller cannot
 * wait for it, but it may hand its write to run after that writer (oh-my-openagent#17070). Still `ELOCKED`, so every
 * caller that treats a busy lock as unavailable keeps doing so.
 */
export class TranscriptHeldInProcess extends Error {
	readonly code = "ELOCKED";
	constructor() {
		super("Session file is busy: this process is writing it");
	}
}

// All published writes use the same canonical lock, including the entire short-write loop. `owner` names the writer
// asking; it is told the lock is its own only while one of its own asynchronous writers holds it.
export function lockTranscript(path: string, owner?: object): () => void {
	const lock = `${canonicalSync(path)}.lock`;
	if (owner && heldBy(lock, owner).length > 0) throw new TranscriptHeldInProcess();
	const record = takeLockSync(lock);
	return () => releaseLockSync(lock, record);
}

// The same lock for the asynchronous writer, with no lease to refresh.
async function acquire(path: string) {
	const lock = `${path}.lock`;
	const record = await takeLock(lock);
	const owner = await stat(lock, { bigint: true }).catch(async (error: unknown) => {
		await releaseLock(lock, record);
		throw error;
	});
	const held = async () => {
		const current = await stat(lock, { bigint: true });
		if (owner.dev !== current.dev || owner.ino !== current.ino || owner.birthtimeNs !== current.birthtimeNs) {
			throw new Error("Session write lock changed owners");
		}
	};
	return {
		assertHeld: held,
		release: async () => {
			await held();
			await releaseLock(lock, record);
		},
	};
}

export function unavailable(error: unknown): boolean {
	return (
		error instanceof Error && "code" in error && ["ELOCKED", "EACCES", "EPERM", "EROFS"].includes(String(error.code))
	);
}

// A new file has no realpath: its lock resolves the parent directory, including any directory aliases.
function canonicalSync(path: string): string {
	try {
		return realpathSync(path);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		return join(realpathSync(dirname(path)), basename(path));
	}
}

async function canonical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		return join(await realpath(dirname(path)), basename(path));
	}
}

/**
 * `owner` registers this writer as that owner's, so the owner's synchronous appends queue behind it instead of
 * failing. `afterOwner` first waits until no other writer of the same owner holds or is taking the lock; a writer of
 * anyone else still makes this one fail with `ELOCKED`, as another process does.
 */
export async function withTranscriptLock<T>(
	path: string,
	run: (assertHeld: () => Promise<void>, target: string) => Promise<T>,
	options?: { readonly owner?: object; readonly afterOwner?: boolean },
): Promise<T> {
	const target = await canonical(path);
	const owner = options?.owner;
	if (!owner) return locked(target, run);
	const lock = `${target}.lock`;
	if (options.afterOwner) {
		for (let held = heldBy(lock, owner); held.length > 0; held = heldBy(lock, owner)) {
			await Promise.all(held.map((writer) => writer.released));
		}
	}
	// Registered synchronously after the last check: no other writer of this owner can be taking the lock now.
	let letGo = () => {};
	const entry: OwnedWriter = {
		owner,
		released: new Promise<void>((resolve) => {
			letGo = resolve;
		}),
	};
	const writers = asyncWriters.get(lock) ?? new Set<OwnedWriter>();
	writers.add(entry);
	asyncWriters.set(lock, writers);
	try {
		return await locked(target, run);
	} finally {
		writers.delete(entry);
		if (writers.size === 0 && asyncWriters.get(lock) === writers) asyncWriters.delete(lock);
		letGo();
	}
}

async function locked<T>(
	target: string,
	run: (assertHeld: () => Promise<void>, target: string) => Promise<T>,
): Promise<T> {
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
