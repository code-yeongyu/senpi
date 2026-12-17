import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { releaseLock, releaseLockSync, takeLock, takeLockSync } from "./lock-owner.ts";

// One lock per canonical transcript, `<transcript>.lock`: a file holding its owner's record, published whole and
// removed whole, so a holder killed at any instant never leaves a lock that names no one (senpi#8824, lock-owner.ts).
// A paused process may resume between backing up a tail and truncating it, so age never ends a lock; it is reclaimed
// only once its recorded owner is provably gone.

// All published writes use the same canonical lock, including the entire short-write loop.
export function lockTranscript(path: string): () => void {
	const lock = `${canonicalSync(path)}.lock`;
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
