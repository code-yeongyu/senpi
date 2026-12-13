import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { accountDirFor } from "./claude-cli-account-dir.ts";

/**
 * A re-login publishes its fresh slot before its connection test and keeps the account's previous dir as the target
 * a cancel or failure rolls back to, so until the re-login commits or rolls back, no slot references that dir. This
 * marker in the dir names the re-login's process: while that process lives, retiring duplicate dirs (senpi#5600) in
 * any process leaves the dir alone. A marker whose process is gone protects nothing, so a dir a crashed re-login left
 * behind is still retired.
 */
const MARKER = ".senpi-relogin-pending.json";

function markerPath(agentDir: string, dirId: string): string {
	return join(accountDirFor(agentDir, dirId), MARKER);
}

/**
 * Written before the re-login publishes the slot that stops referencing `dirId`. A slot can name a dir that was never
 * created (a legacy sign-in retired by `anthropic-legacy-sign-out` mints a fresh `dirId` without a dir): nothing on disk
 * can then be retired, so no marker is needed and the re-login goes on. Only that case is tolerated; any other failure
 * to write the marker fails the re-login, because the dir it protects exists.
 */
export async function markReloginPending(agentDir: string, dirId: string): Promise<void> {
	try {
		await writeFile(markerPath(agentDir, dirId), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || (await dirExists(accountDirFor(agentDir, dirId))))
			throw error;
	}
}

async function dirExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Removed only after the slot that references `dirId` again is written, or once the dir is no longer needed. */
export async function clearReloginPending(agentDir: string, dirId: string): Promise<void> {
	await rm(markerPath(agentDir, dirId), { force: true });
}

function processAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** True while a live re-login may still roll back to `dirId`; a marker that cannot be read keeps the dir too. */
export async function reloginPending(agentDir: string, dirId: string): Promise<boolean> {
	let pid: unknown;
	try {
		pid = (JSON.parse(await readFile(markerPath(agentDir, dirId), "utf8")) as { pid?: unknown }).pid;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	return typeof pid !== "number" || processAlive(pid);
}
