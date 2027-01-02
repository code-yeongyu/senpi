export interface WindowsProcessRow {
	readonly pid: number;
	readonly parentPid: number;
	readonly createdAt: bigint;
	readonly name: string;
}

/** `node:child_process` `execFile`, or the engine's own copy of it inside a worker. */
export type RunWindowsTool = (
	file: string,
	args: readonly string[],
	options: { readonly timeout: number; readonly maxBuffer: number; readonly windowsHide: boolean },
	done: (error: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export function listWindowsRows(run: RunWindowsTool): Promise<WindowsProcessRow[]>;
export function windowsTreeKillPids(rows: readonly WindowsProcessRow[], rootPid: number, selfPid: number): number[];
export function windowsTreeKillArgs(
	rootPid: number,
	rows: readonly WindowsProcessRow[] | undefined,
	selfPid?: number,
): string[];
export function killWindowsTree(
	pid: number,
	options: {
		readonly run: RunWindowsTool;
		readonly report: (message: string) => void;
		readonly listing?: Promise<readonly WindowsProcessRow[]>;
		readonly selfPid?: number;
	},
): Promise<void>;
