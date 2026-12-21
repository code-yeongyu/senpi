import { writeSync } from "node:fs";
import { flushStartupCompileCache } from "../compile-cache.ts";

/**
 * Writes one complete synchronous stdout payload after flushing any Bun compile cache, so a caller
 * reading the line never waits on a post-output compile-cache flush at process exit (#9252), and a
 * non-blocking pipe on fd 1 never truncates across partial writes (omo#14896).
 */
export function writeStdoutSync(text: string): void {
	flushStartupCompileCache();
	const line = Buffer.from(text);
	let written = 0;
	while (written < line.length) {
		try {
			written += writeSync(1, line, written);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
		}
	}
}

/** One synchronous JSON line for machine-first host CLI commands. */
export function emit(payload: Record<string, unknown>): void {
	writeStdoutSync(`${JSON.stringify(payload)}\n`);
}
