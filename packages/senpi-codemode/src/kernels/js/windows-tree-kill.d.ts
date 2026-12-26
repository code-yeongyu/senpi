import type { WindowsProcessRow } from "./windows-tree-kill-shared.mjs";

export { windowsTreeKillArgs, windowsTreeKillPids } from "./windows-tree-kill-shared.mjs";
export function listWindowsRows(): Promise<WindowsProcessRow[]>;
export function killWindowsTree(
	pid: number,
	options: {
		readonly report: (message: string) => void;
		readonly listing?: Promise<readonly WindowsProcessRow[]>;
	},
): Promise<void>;
