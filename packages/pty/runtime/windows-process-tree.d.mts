import type { execFile, spawnSync } from "node:child_process";

export function windowsSystemTool(name: "powershell.exe" | "taskkill.exe"): string;
export function windowsProcessCreatedAtAsync(pid: number, run?: typeof execFile): Promise<bigint | undefined>;
export function windowsTreeKillArgs(rootPid: number, run?: typeof spawnSync, selfPid?: number): string[];
export function windowsTreeKillArgs(
	rootPid: number,
	run: typeof spawnSync | undefined,
	selfPid: number | undefined,
	rootCreatedAt: bigint,
): string[] | undefined;
export function windowsTreeKillArgsAsync(rootPid: number, run?: typeof execFile, selfPid?: number): Promise<string[]>;
export function windowsTreeKillArgsAsync(
	rootPid: number,
	run: typeof execFile | undefined,
	selfPid: number | undefined,
	rootCreatedAt: bigint,
): Promise<string[] | undefined>;
