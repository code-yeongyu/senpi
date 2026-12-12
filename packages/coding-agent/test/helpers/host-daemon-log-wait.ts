/**
 * Waiting on what a host generation LOGS to its daemon log: the line a supervisor or host writes when it has made a
 * decision is the event a case waits for, never elapsed time.
 */
import { watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createHostDaemonPaths } from "../../src/modes/rpc/host-daemon-paths.ts";

/** The daemon log every generation of this endpoint, supervisor and host child alike, writes its stderr to. */
export function daemonLogOf(qa: { readonly socket: string; readonly agentDir: string }): string {
	return createHostDaemonPaths({ socket: qa.socket, agentDir: qa.agentDir }).stderrLog;
}

export async function logMatches(file: string, pattern: RegExp): Promise<number> {
	const text = await readFile(file, "utf8").catch(() => "");
	return text.match(pattern)?.length ?? 0;
}

/** Resolves once `file` holds at least `count` matches of `pattern` (a global regex): the host has handled what it logs. */
export async function waitForLog(file: string, pattern: RegExp, count: number, timeoutMs = 20_000): Promise<void> {
	const watcher = watch(dirname(file), { persistent: false });
	try {
		const deadline = Date.now() + timeoutMs;
		while ((await logMatches(file, pattern)) < count) {
			const left = deadline - Date.now();
			if (left <= 0) throw new Error(`${file} never logged ${count}x ${pattern}`);
			await new Promise<void>((resolve) => {
				// The watch can miss an append on some filesystems; the bounded re-read covers it.
				const timer = setTimeout(resolve, Math.min(left, 500));
				watcher.once("change", () => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	} finally {
		watcher.close();
	}
}
