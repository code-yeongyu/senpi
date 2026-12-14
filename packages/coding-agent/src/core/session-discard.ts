import { open, unlink } from "node:fs/promises";
import { unavailable, withTranscriptLock } from "./session-file-lock.ts";
import type { FileEntry } from "./session-manager.ts";

/** Compare the actual transcript under the same exclusive lock used to publish and repair it. */
export async function discardUnchangedTranscript(
	path: string,
	entries: readonly FileEntry[],
	stillOwned: () => boolean,
): Promise<boolean> {
	const expected = Buffer.from(entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
	try {
		return await withTranscriptLock(path, "exclusive", async (assertHeld, target) => {
			const file = await open(target, "r");
			try {
				if ((await file.stat()).size !== expected.length) return false;
				if (!(await file.readFile()).equals(expected)) return false;
			} finally {
				await file.close();
			}
			await assertHeld();
			if (!stillOwned()) return false;
			await unlink(path);
			return true;
		});
	} catch (error) {
		if (unavailable(error) || (error instanceof Error && "code" in error && error.code === "ENOENT")) return false;
		throw error;
	}
}
