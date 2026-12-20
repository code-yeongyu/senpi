import type { FileHandle } from "node:fs/promises";
import { openToolFile } from "@code-yeongyu/senpi-machine-ops";
import type { Candidate } from "./enumerate.ts";
import type { RgEvent } from "./json-rows.ts";
import type { RgRun } from "./process.ts";

const CHUNK_BYTES = 65536;
const FD_BATCH = 200;

/** Whether the file holds a NUL anywhere, including past rg's first search buffer; read in bounded chunks. */
export async function containsNul(path: string): Promise<boolean> {
	const file = await openToolFile(path);
	try {
		const buffer = Buffer.alloc(CHUNK_BYTES);
		for (let position = 0; ;) {
			const { bytesRead } = await file.read(buffer, 0, CHUNK_BYTES, position);
			if (!bytesRead) return false;
			if (buffer.subarray(0, bytesRead).includes(0)) return true;
			position += bytesRead;
		}
	} finally {
		await file.close();
	}
}

/** Only a descriptor already checked by openToolFile may supply content. Passing
 * the original names to rg would let it reopen a different object after admission. */
export async function matchPinnedFiles(
	run: RgRun,
	candidates: Candidate[],
	args: string[],
	cwd: string,
	onEvent: (event: RgEvent) => void,
) {
	for (let start = 0; start < candidates.length; start += FD_BATCH) {
		const batch = candidates.slice(start, start + FD_BATCH);
		const files: FileHandle[] = [];
		try {
			for (const candidate of batch) files.push(await openToolFile(candidate.absolute));
			if (process.platform === "win32") {
				for (const [i, file] of files.entries())
					await run(
						args,
						cwd,
						(e) => onEvent({ ...e, data: { ...e.data, path: { text: batch[i].absolute } } }),
						await file.readFile(),
					);
			} else {
				const paths = batch.map((_, i) => `/dev/fd/${i + 3}`);
				await run(
					[...args, ...paths],
					cwd,
					(e) => {
						if (e.type === "summary") return onEvent(e);
						const i = paths.indexOf(e.data.path?.text ?? "");
						if (i < 0) throw new Error("unexpected file in descriptor-only grep output");
						onEvent({ ...e, data: { ...e.data, path: { text: batch[i].absolute } } });
					},
					undefined,
					files.map((file) => file.fd),
				);
			}
		} finally {
			await Promise.all(files.map((file) => file.close()));
		}
	}
}
