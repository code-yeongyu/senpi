import type { execFile, spawnSync } from "node:child_process";

export const WINDOWS_STOP_LOOKUP_MS: number;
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
