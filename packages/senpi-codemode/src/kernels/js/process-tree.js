import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { killWindowsTree, listWindowsRows } from "./windows-tree-kill.js";
import { signalUnjudged as signal, spawnAsEngine } from "./worker-kill-guard.js";

// Plain JS (with process-tree.d.ts) because the worker runtime imports it and
// worker files cannot import TypeScript; the host imports the same module so a
// process tree is retired by one procedure wherever its owner is lost.

const PS_MAX_BUFFER = 16 * 1024 * 1024;
const EXIT_POLL_MS = 25;
// A hung `ps` must not hold a cell's retirement; empty output then means nothing is signalled.
const PS_LOOKUP_TIMEOUT_MS = 2_000;
const ZOMBIE_CHECK_INTERVAL_MS = 250;
// Elapsed time, taken before a cell can replace it: a grace period must end when it is over, whatever the wall clock says.
const elapsedMs = performance.now.bind(performance);
let cleanupExecFile = execFile;
let readProc = createProcReader({ readdir, readFileSync });
let initializedCleanup = false;

/**
 * The two reads of /proc a cleanup needs; a sandbox without /proc lists no process. Under permissions `io` is the engine's unchecked file access, so this names
 * the paths itself: `>>> 0` turns any argument into a pid, whatever a cell did to the globals.
 */
export function createProcReader(io) {
	return Object.freeze({
		pids: async () => (await io.readdir("/proc").catch(() => [])).filter((entry) => /^\d+$/u.test(entry)).map(Number),
		stat: (pid) => io.readFileSync(`/proc/${pid >>> 0}/stat`, "utf8"),
	});
}

export function initializeProcessCleanup(original, procReader) {
	if (initializedCleanup) throw new Error("Process cleanup already initialized");
	initializedCleanup = true;
	cleanupExecFile = original;
	readProc = procReader;
}

export function isProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		signal(pid, 0);
		return true;
	} catch (error) {
		return isRecord(error) && error.code === "EPERM";
	}
}

export function signalProcess(pid, signalName) {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		signal(pid, signalName);
		return true;
	} catch {
		return false;
	}
}

// Linux answers from /proc: a minimal image has no `ps`, and a missing one would read as "no children".
function readLinuxRow(pid) {
	try {
		const stat = readProc.stat(pid);
		// The command name may hold spaces and parentheses: the fields start after its last ")".
		const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { pid, ppid: Number(ppid), pgid: Number(pgid), state };
	} catch {
		return undefined; // It exited before this read.
	}
}

/** The whole process table, or the rows of `pids` that still exist. */
async function readProcessRows(pids, psOptions) {
	if (process.platform === "linux") {
		return (pids ?? (await readProc.pids())).flatMap((pid) => readLinuxRow(pid) ?? []);
	}
	const columns = "pid=,ppid=,pgid=,stat=";
	const stdout = await ps(pids === undefined ? ["-axo", columns] : ["-o", columns, "-p", pids.join(",")], psOptions);
	return stdout.split("\n").flatMap((line) => {
		const [pid, ppid, pgid, state] = line.trim().split(/\s+/u);
		return state === undefined ? [] : { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), state };
	});
}

/**
 * Parent-to-children map of every visible process. Windows callers kill the checked tree from
 * `windows-tree-kill.js` instead.
 */
export async function readProcessTable() {
	if (process.platform === "win32") return new Map();
	const children = new Map();
	for (const { pid, ppid } of await readProcessRows()) {
		const siblings = children.get(ppid);
		if (siblings) siblings.push(pid);
		else children.set(ppid, [pid]);
	}
	return children;
}

export function collectDescendants(table, roots) {
	const seen = new Set(roots);
	const queue = [...roots];
	const descendants = [];
	while (queue.length > 0) {
		const parent = queue.shift();
		for (const child of table.get(parent) ?? []) {
			if (seen.has(child)) continue;
			seen.add(child);
			descendants.push(child);
			queue.push(child);
		}
	}
	return descendants;
}

/** Roots the table still lists as direct children of `parentPid`; a reused pid belongs to someone else. */
export function ownedRoots(table, parentPid, roots) {
	const owned = new Set(table.get(parentPid) ?? []);
	return roots.filter((pid) => owned.has(pid));
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retire whole process trees: snapshot the descendants first (a parent that
 * dies before the snapshot would reparent them to init), SIGTERM everything,
 * wait `graceMs` for `settled` (or for the pids to disappear), then SIGKILL
 * whatever is left. On Windows the checked tree is killed by pid (`windows-tree-kill.js`).
 */
export async function terminateProcessTrees(roots, options) {
	const liveRoots = roots.filter(isProcessAlive);
	if (liveRoots.length === 0) return;
	if (process.platform === "win32") {
		const listing = listWindowsRows();
		for (const pid of liveRoots) await killWindowsTree(pid, { listing, report: options.report });
		return;
	}
	const table = await readProcessTable();
	const owned = options.ownerPid === undefined ? liveRoots : ownedRoots(table, options.ownerPid, liveRoots);
	if (owned.length === 0) return;
	const targets = [...owned, ...collectDescendants(table, owned)];
	for (const pid of targets) signalProcess(pid, "SIGTERM");
	const survivors = await waitForExit(targets, options.graceMs, options.settled);
	if (survivors.length === 0) return;
	for (const pid of survivors) signalProcess(pid, "SIGKILL");
	await waitForExit(survivors, options.killWaitMs ?? options.graceMs, options.settled);
}

/**
 * Retire whole process groups the worker created (POSIX): SIGTERM each group that still has members, wait `graceMs`,
 * then SIGKILL what is left. A group whose leader already exited is skipped while a live process holds the leader's
 * pid, since that pid was reused. The agent's own group is never signalled.
 */
export async function terminateProcessGroups(groups, options) {
	if (process.platform === "win32") return;
	const ours = (group) => groupHasMembers(group.pgid) && !(group.leaderExited && isProcessAlive(group.pgid));
	const candidates = groups.filter((group) => Number.isInteger(group.pgid) && group.pgid > 1 && ours(group));
	if (candidates.length === 0) return;
	// Without the agent's own group there is no way to rule it out, so nothing is signalled.
	const ownGroup = await processGroupOf(process.pid);
	if (ownGroup === undefined) return;
	const live = candidates.filter((group) => group.pgid !== ownGroup && ours(group));
	for (const group of live) signalGroup(group.pgid, "SIGTERM");
	const deadline = elapsedMs() + options.graceMs;
	let remaining = live;
	while (remaining.length > 0 && elapsedMs() < deadline) {
		await sleep(EXIT_POLL_MS);
		remaining = remaining.filter(ours);
	}
	for (const group of remaining) signalGroup(group.pgid, "SIGKILL");
}

function groupHasMembers(pgid) {
	try {
		signal(-pgid, 0);
		return true;
	} catch (error) {
		return isRecord(error) && error.code === "EPERM";
	}
}

function signalGroup(pgid, signalName) {
	try {
		signal(-pgid, signalName);
	} catch {
		// The group emptied between the check and the signal.
	}
}

async function processGroupOf(pid) {
	return (await readProcessRows([pid], { timeout: PS_LOOKUP_TIMEOUT_MS }))[0]?.pgid;
}

// `kill(pid, 0)` still succeeds for a zombie, and a child whose owning worker is
// blocked or gone is never reaped, so liveness also consults the process state.
async function waitForExit(pids, graceMs, settled) {
	const deadline = elapsedMs() + graceMs;
	let remaining = await withoutZombies(pids.filter(isProcessAlive));
	let nextZombieCheck = elapsedMs() + ZOMBIE_CHECK_INTERVAL_MS;
	while (remaining.length > 0 && elapsedMs() < deadline) {
		if (settled) {
			const outcome = await Promise.race([settled.then(() => "settled"), sleep(EXIT_POLL_MS).then(() => "tick")]);
			if (outcome === "settled") settled = undefined;
		} else {
			await sleep(EXIT_POLL_MS);
		}
		remaining = remaining.filter(isProcessAlive);
		if (remaining.length > 0 && elapsedMs() >= nextZombieCheck) {
			remaining = await withoutZombies(remaining);
			nextZombieCheck = elapsedMs() + ZOMBIE_CHECK_INTERVAL_MS;
		}
	}
	return remaining;
}

async function withoutZombies(pids) {
	if (pids.length === 0 || process.platform === "win32") return pids;
	const rows = await readProcessRows(pids);
	const zombies = new Set(rows.filter((row) => row.state.startsWith("Z")).map((row) => row.pid));
	return pids.filter((pid) => !zombies.has(pid));
}

// `ps -p` exits non-zero when any listed pid is gone but still prints the rest.
function ps(args, options = {}) {
	return new Promise((resolve) => {
		spawnAsEngine(() =>
			cleanupExecFile("ps", args, { maxBuffer: PS_MAX_BUFFER, windowsHide: true, ...options }, (_error, output) =>
				resolve(typeof output === "string" ? output : String(output ?? "")),
			),
		);
	});
}


function isRecord(value) {
	return typeof value === "object" && value !== null;
}
