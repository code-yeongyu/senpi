import { spawnSync } from "node:child_process";

/**
 * Whether a suite that needs a real supervised host must skip here, logging why. A supervisor proves its host child's
 * identity through `ps` (procps), so a box without it fails every host start with `spawn ps ENOENT` before the
 * behaviour under test is reached; such a suite skips and says so instead of reporting failures it never exercised.
 */
export function skipWithoutSupervisedHost(suite: string): boolean {
	const reason =
		process.platform === "win32"
			? "win32 has no SIGUSR1 and no renameable socket"
			: spawnSync("ps", ["-A", "-o", "pid="], { stdio: "ignore" }).status !== 0
				? "`ps` (procps) is not installed, and a supervised host proves its child's identity through it"
				: undefined;
	if (reason !== undefined) console.warn(`SKIPPED ${suite}: ${reason}`);
	return reason !== undefined;
}
