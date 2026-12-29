import { writeFileSync } from "node:fs";

/**
 * Linux `oom_score_adj` for what an eval cell runs in a process of its own, as `packages/pty/src/oom-score.ts` gives it to
 * the commands of a terminal: the maximum, so when memory runs out the kernel ends a runaway cell or its programs, which
 * inherit the value, before the session that started them.
 */
const CELL_PROCESS_OOM_SCORE_ADJ = 1000;

/**
 * Marks `pid` as the preferred OOM victim on Linux; a no-op elsewhere or without a pid. Never throws. Best effort: the
 * write lands just after the spawn, so a program the process forked before it keeps the inherited value.
 */
export function preferAsOomVictim(pid: number | undefined): void {
	if (process.platform !== "linux" || pid === undefined) return;
	try {
		writeFileSync(`/proc/${pid}/oom_score_adj`, String(CELL_PROCESS_OOM_SCORE_ADJ));
	} catch {
		// Already gone (ENOENT/ESRCH) or a locked-down /proc (EACCES): the spawn must not fail over a best-effort score.
	}
}
