import type { execFile, spawnSync } from "node:child_process";

/** The longest a stop with a recorded root identity looks for the programs: the identity plus the listing. */
export const WINDOWS_TREE_LOOKUP_LIMIT_MS: number;
export function windowsSystemTool(name: "powershell.exe" | "taskkill.exe"): string;
export function windowsProcessCreatedAtAsync(pid: number, run?: typeof execFile): Promise<bigint>;
export function windowsTreeKillArgs(
	rootPid: number,
	run?: typeof spawnSync,
	selfPid?: number,
	rootCreatedAt?: bigint,
	limitMs?: number,
): string[];
export function windowsTreeKillArgsAsync(
	rootPid: number,
	run?: typeof execFile,
	selfPid?: number,
	rootCreatedAt?: bigint,
): Promise<string[]>;
