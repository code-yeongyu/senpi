import { randomUUID } from "node:crypto";
import { link, open, rename, unlink } from "node:fs/promises";
import type { FileEntry } from "./session-manager.ts";

async function matches(path: string, expected: Buffer): Promise<boolean> {
	const file = await open(path, "r");
	try {
		if ((await file.stat()).size !== expected.length) return false;
		const actual = Buffer.alloc(expected.length);
		const { bytesRead } = await file.read(actual, 0, actual.length, 0);
		return bytesRead === expected.length && actual.equals(expected);
	} finally {
		await file.close();
	}
}

/** The creator's mirror cannot tell whether another process has started a conversation (senpi#8483). */
export async function discardUnchangedTranscript(
	path: string,
	entries: readonly FileEntry[],
	stillOwned: () => boolean,
): Promise<boolean> {
	const expected = Buffer.from(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	const staged = `${path}.discard-${randomUUID()}`;
	try {
		if (!(await matches(path, expected)) || !stillOwned()) return false;
		await rename(path, staged);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
		throw error;
	}
	// Check the file actually removed from the namespace. A competing append or replacement between
	// the first comparison and rename must survive. Link back without overwriting a new occupant.
	let disposable = false;
	try {
		disposable = (await matches(staged, expected)) && stillOwned();
	} finally {
		if (!disposable) await link(staged, path);
		await unlink(staged);
	}
	return disposable;
}
