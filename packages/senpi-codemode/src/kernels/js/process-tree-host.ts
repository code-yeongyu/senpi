import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { killWindowsTree, listWindowsRows } from "./windows-tree-kill-host.ts";

// Host-side twin of worker-runtime's `process-tree.js`. The worker file must stay plain
// JavaScript (a Node worker thread spawned from a `.js` entry has no TypeScript loader), and
// `check-ts-relative-imports` forbids a `.ts` file from importing a `.js` one, so the host
// keeps its own copy the way `worker-core.js` mirrors `reserved.ts` constants. Keep the two in
// sync when either changes.

export interface TerminateProcessTreesOptions {
	readonly graceMs: number;
	readonly killWaitMs?: number;
	// When set, only roots the process table still lists as direct children of this pid are signalled, so a
	// reused pid belonging to another process is never killed.
	readonly ownerPid?: number;
}

const PS_MAX_BUFFER = 16 * 1024 * 1024;
const EXIT_POLL_MS = 25;
const ZOMBIE_CHECK_INTERVAL_MS = 250;
// Quick enough, and a machine with thousands of processes does not run this one out of descriptors.
const PROC_READS_AT_ONCE = 32;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null;
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isRecord(error) && error.code === "EPERM";
	}
}

function signalProcess(pid: number, signal: NodeJS.Signals): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

// `ps -p` exits non-zero when any listed pid is gone but still prints the rest.
function ps(args: readonly string[]): Promise<string> {
	return new Promise((resolve) => {
		execFile("ps", [...args], { maxBuffer: PS_MAX_BUFFER, windowsHide: true }, (_error, output) =>
			resolve(typeof output === "string" ? output : String(output ?? "")),
		);
	});
}

interface ProcessRow {
	readonly pid: number;
	readonly ppid: number;
	readonly state: string;
}

// Linux answers from /proc: a minimal image has no `ps`, and a missing one would read as "no children".
async function readLinuxRow(pid: number): Promise<ProcessRow | undefined> {
	try {
		const stat = await readFile(`/proc/${pid}/stat`, "utf8");
		// The command name may hold spaces and parentheses: the fields start after its last ")".
		const [state = "", ppid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { pid, ppid: Number(ppid), state };
	} catch {
		return undefined; // It exited before this read.
	}
}

// Without a listing (a sandbox has no /proc) the roots themselves can still be ended.
async function listLinuxPids(): Promise<number[]> {
	const entries = await readdir("/proc").catch((): string[] => []);
	return entries.filter((entry) => /^\d+$/u.test(entry)).map(Number);
}

/** The whole process table, or the rows of `pids` that still exist. */
async function readProcessRows(pids?: readonly number[]): Promise<ProcessRow[]> {
	if (process.platform === "linux") {
		// This twin runs in the engine, whose sessions share one thread: nothing here may block.
		const listed = pids ?? (await listLinuxPids());
		const rows: ProcessRow[] = [];
		for (let next = 0; next < listed.length; next += PROC_READS_AT_ONCE) {
			const batch = await Promise.all(listed.slice(next, next + PROC_READS_AT_ONCE).map(readLinuxRow));
			rows.push(...batch.filter((row) => row !== undefined));
		}
		return rows;
	}
	const stdout = await ps(
		pids === undefined ? ["-axo", "pid=,ppid=,stat="] : ["-o", "pid=,ppid=,stat=", "-p", pids.join(",")],
	);
	return stdout.split("\n").flatMap((line) => {
		const [pid, ppid, state] = line.trim().split(/\s+/u);
		return state === undefined ? [] : { pid: Number(pid), ppid: Number(ppid), state };
	});
}

async function readProcessTable(): Promise<Map<number, number[]>> {
	const children = new Map<number, number[]>();
	for (const { pid, ppid } of await readProcessRows()) {
		const siblings = children.get(ppid);
		if (siblings) siblings.push(pid);
		else children.set(ppid, [pid]);
	}
	return children;
}

function collectDescendants(table: ReadonlyMap<number, readonly number[]>, roots: readonly number[]): number[] {
	const seen = new Set<number>(roots);
	const queue = [...roots];
	const descendants: number[] = [];
	while (queue.length > 0) {
		const parent = queue.shift();
		if (parent === undefined) break;
		for (const child of table.get(parent) ?? []) {
			if (seen.has(child)) continue;
			seen.add(child);
			descendants.push(child);
			queue.push(child);
		}
	}
	return descendants;
}

function ownedRoots(
	table: ReadonlyMap<number, readonly number[]>,
	parentPid: number,
	roots: readonly number[],
): number[] {
	const owned = new Set(table.get(parentPid) ?? []);
	return roots.filter((pid) => owned.has(pid));
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retire whole process trees: snapshot the descendants first (a parent that dies before the
 * snapshot would reparent them to init), SIGTERM everything, wait `graceMs` for the pids to
 * disappear, then SIGKILL whatever is left. On Windows the checked tree is killed by pid (`windows-tree-kill.js`).
 */
export async function terminateProcessTrees(
	roots: readonly number[],
	options: TerminateProcessTreesOptions,
): Promise<void> {
	const liveRoots = roots.filter(isProcessAlive);
	if (liveRoots.length === 0) return;
	if (process.platform === "win32") {
		const listing = listWindowsRows();
		for (const pid of liveRoots) await killWindowsTree(pid, listing);
		return;
	}
	const table = await readProcessTable();
	const owned = options.ownerPid === undefined ? liveRoots : ownedRoots(table, options.ownerPid, liveRoots);
	if (owned.length === 0) return;
	const targets = [...owned, ...collectDescendants(table, owned)];
	for (const pid of targets) signalProcess(pid, "SIGTERM");
	const survivors = await waitForExit(targets, options.graceMs);
	if (survivors.length === 0) return;
	for (const pid of survivors) signalProcess(pid, "SIGKILL");
	await waitForExit(survivors, options.killWaitMs ?? options.graceMs);
}

// `kill(pid, 0)` still succeeds for a zombie, and a child whose owning worker is blocked or
// gone is never reaped, so liveness also consults the process state.
async function waitForExit(pids: readonly number[], graceMs: number): Promise<number[]> {
	const deadline = performance.now() + graceMs;
	let remaining = await withoutZombies(pids.filter(isProcessAlive));
	let nextZombieCheck = performance.now() + ZOMBIE_CHECK_INTERVAL_MS;
	while (remaining.length > 0 && performance.now() < deadline) {
		await sleep(EXIT_POLL_MS);
		remaining = remaining.filter(isProcessAlive);
		if (remaining.length > 0 && performance.now() >= nextZombieCheck) {
			remaining = await withoutZombies(remaining);
			nextZombieCheck = performance.now() + ZOMBIE_CHECK_INTERVAL_MS;
		}
	}
	return remaining;
}

async function withoutZombies(pids: number[]): Promise<number[]> {
	if (pids.length === 0 || process.platform === "win32") return pids;
	const rows = await readProcessRows(pids);
	const zombies = new Set(rows.filter((row) => row.state.startsWith("Z")).map((row) => row.pid));
	return pids.filter((pid) => !zombies.has(pid));
}
