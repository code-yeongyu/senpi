// Linux `oom_score_adj` for what an eval cell starts, as packages/pty/src/oom-score.ts gives it to the commands of a
// terminal: the maximum, so when memory runs out the kernel ends a runaway program, and what it starts, before the
// session. Plain JS (with oom-score.d.mts) because the worker entries install it before interpose.js captures the
// launchers. It imports nothing, and its `writeFileSync` is the original one, which no cell permission judges.
const CELL_PROCESS_OOM_SCORE_ADJ = "1000";
const { writeFileSync } = process.getBuiltinModule("node:fs");

/** A no-op off Linux or without a pid, and never throws. A program forked before the write keeps the inherited value. */
export function preferAsOomVictim(pid) {
	if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return;
	try {
		writeFileSync(`/proc/${pid}/oom_score_adj`, CELL_PROCESS_OOM_SCORE_ADJ);
	} catch {
		// Already gone (ENOENT/ESRCH) or a locked-down /proc (EACCES): the spawn must not fail over a best-effort score.
	}
}

/**
 * Marks every asynchronous child of this realm at its spawn. A worker cell runs inside the session's process, so its
 * children inherit the session's score. `Bun.$` and the synchronous launchers show no pid while their program runs.
 */
export function installChildOomScore() {
	if (process.platform !== "linux") return;
	const { prototype } = process.getBuiltinModule("node:child_process").ChildProcess;
	const { spawn } = prototype;
	prototype.spawn = function (...args) {
		const result = spawn.apply(this, args);
		preferAsOomVictim(this.pid);
		return result;
	};
	const bun = globalThis.Bun;
	if (bun === undefined) return;
	const bunSpawn = bun.spawn;
	bun.spawn = function (...args) {
		const child = bunSpawn.apply(this, args);
		preferAsOomVictim(child.pid);
		return child;
	};
}
