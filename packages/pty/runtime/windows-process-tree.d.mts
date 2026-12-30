import type { execFile, spawnSync } from "node:child_process";

export const WINDOWS_STOP_LOOKUP_MS: number;
export function windowsSystemTool(name: "cscript.exe" | "powershell.exe" | "taskkill.exe"): string;
export function windowsProcessCreatedAtAsync(pid: number, run?: typeof execFile): Promise<bigint>;
export interface WindowsProcessListingRow {
	readonly pid: number;
	readonly parentPid: number;
	readonly createdAt: bigint;
	readonly sessionId: number | undefined;
	readonly name: string;
}
export function windowsProcessRowsAsync(run?: typeof execFile): Promise<WindowsProcessListingRow[]>;
export function windowsTreeKillArgs(
	rootPid: number,
	run?: typeof spawnSync,
	selfPid?: number,
	rootCreatedAt?: bigint,
): string[];
export function windowsTreeKillArgsAsync(
	rootPid: number,
	run?: typeof execFile,
	selfPid?: number,
	rootCreatedAt?: bigint,
): Promise<string[]>;
