import { execFile } from "node:child_process";
import * as shared from "./windows-tree-kill-shared.mjs";

export { windowsTreeKillArgs, windowsTreeKillPids } from "./windows-tree-kill-shared.mjs";

const run: shared.RunWindowsTool = (file, args, options, done) => execFile(file, [...args], options, done);

// Loaded only when something went wrong, so starting a kernel never pays for the host barrel (as in webview-host.ts).
async function logProblem(reason: string): Promise<void> {
	try {
		const { createSessionLogger, getAgentDir } = await import("@code-yeongyu/senpi");
		createSessionLogger(getAgentDir()).warn("codemode_windows_tree_kill_problem", { reason });
	} catch (error) {
		// The kill itself is over, so a log that cannot be reached must not fail it.
		console.error(`[senpi-codemode] ${reason} (session log unavailable: ${String(error)})`);
	}
}

export function listWindowsRows(): Promise<shared.WindowsProcessRow[]> {
	return shared.listWindowsRows(run);
}

/** Host side of the tree kill: a problem goes to the session log, because the kernel that ran the program is gone. */
export async function killWindowsTree(
	pid: number,
	listing?: Promise<readonly shared.WindowsProcessRow[]>,
): Promise<void> {
	const problems: string[] = [];
	const report = (message: string) => problems.push(message);
	await shared.killWindowsTree(pid, { run, report, ...(listing === undefined ? {} : { listing }) });
	for (const problem of problems) await logProblem(problem);
}
