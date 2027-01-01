import { execFile } from "node:child_process";
import * as shared from "./windows-tree-kill-shared.mjs";
import { spawnAsEngine } from "./worker-kill-guard.js";

export { windowsTreeKillArgs, windowsTreeKillPids } from "./windows-tree-kill-shared.mjs";

// Worker side of the tree kill: its programs are the engine's own, never tracked or refused as a cell's.
let cleanupExecFile = execFile;
let initializedCleanup = false;

export function initializeWindowsCleanup(original) {
	if (initializedCleanup) throw new Error("Windows cleanup already initialized");
	initializedCleanup = true;
	cleanupExecFile = original;
}

const run = (...args) => spawnAsEngine(() => cleanupExecFile(...args));

export function listWindowsRows() {
	return shared.listWindowsRows(run);
}

export function killWindowsTree(pid, options) {
	return shared.killWindowsTree(pid, { ...options, run });
}
