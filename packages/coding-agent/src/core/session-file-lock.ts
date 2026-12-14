import { mkdir, realpath, rmdir, stat, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { lockStoreSync } from "./file-lock.ts";
import { FILE_STORAGE_LOCK_OPTIONS } from "./lockfile-policy.ts";

// Ordinary synchronous O_APPEND and asynchronous header adoption may overlap (#3904).
// Anything that can remove, cut, replace or publish the file needs BOTH lanes, in this
// order, for the entire read/validate/commit operation. Never wait on a busy event loop.
export function lockTranscript(path: string, exclusive: boolean): () => void {
	let release: ReturnType<typeof lockStoreSync>;
	let target = path;
	try {
		release = lockStoreSync(path, { ...FILE_STORAGE_LOCK_OPTIONS, realpath: true });
		if (!release.target) {
			release();
			throw new Error("Session lock did not report its resolved target");
		}
		target = release.target;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
		// A new file has no realpath. Creating its sibling lock resolves the
		// parent directory, including any directory aliases, in the filesystem.
		release = lockStoreSync(path, FILE_STORAGE_LOCK_OPTIONS);
	}
	if (!exclusive) return release;
	try {
		const releaseAdoption = lockStoreSync(`${target}.adoption`, FILE_STORAGE_LOCK_OPTIONS);
		return () => {
			try {
				releaseAdoption();
			} finally {
				release();
			}
		};
	} catch (error) {
		release();
		throw error;
	}
}

// Same mkdir exclusion and heartbeat interval as synchronous store locks. Async callers
// never remove another owner's directory, even if the owner appears to be stale.
async function acquire(path: string) {
	const dir = `${path}.lock`;
	try {
		await mkdir(dir, { mode: 0o700 });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "EEXIST") {
			throw Object.assign(new Error("Session file is busy", { cause: error }), { code: "ELOCKED" });
		}
		throw error;
	}
	const owner = await stat(dir, { bigint: true });
	const held = async () => {
		const current = await stat(dir, { bigint: true });
		if (owner.dev !== current.dev || owner.ino !== current.ino || owner.birthtimeNs !== current.birthtimeNs) {
			throw new Error("Session write lock changed owners");
		}
	};
	let released = false;
	let lost: unknown;
	const timer = setInterval(() => {
		void held()
			.then(async () => {
				if (released) return;
				const now = new Date();
				await utimes(dir, now, now);
			})
			.catch((error: unknown) => {
				lost = error;
			});
	}, FILE_STORAGE_LOCK_OPTIONS.update);
	timer.unref();
	return {
		assertHeld: async () => {
			if (lost) throw lost;
			await held();
		},
		release: async () => {
			released = true;
			clearInterval(timer);
			await held();
			await rmdir(dir);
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
	mode: "exclusive" | "adopt",
	run: (assertHeld: () => Promise<void>, target: string) => Promise<T>,
): Promise<T> {
	const target = await canonical(path);
	const writer = mode === "exclusive" ? await acquire(target) : undefined;
	try {
		const adoption = await acquire(`${target}.adoption`);
		try {
			const assertHeld = async () => {
				await writer?.assertHeld();
				await adoption.assertHeld();
			};
			await assertHeld();
			return await run(assertHeld, target);
		} finally {
			await adoption.release();
		}
	} finally {
		await writer?.release();
	}
}
