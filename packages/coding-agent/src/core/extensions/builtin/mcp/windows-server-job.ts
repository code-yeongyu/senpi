import { type WindowsProcessRow, windowsTreeKillPlan } from "@earendil-works/pi-agent-core/node";
import { type Kernel32Job, loadKernel32Job, WindowsJob } from "../../../../modes/rpc/tool-child/windows-job.ts";
import { isProcessAlive, type WindowsProcessTable, windowsProcessTable } from "./windows-process-table.ts";
import { type McpErrorLogger, safeDelay, safeInterval } from "./wrap.ts";

// senpi#10269: an MCP server is often `cmd /c npx -y <server>`, and the program that serves is a grandchild. The SDK
// knows and ends only the root, and Windows keeps nothing that leads from a dead root to what it started.

export interface WindowsJobHost {
	readonly kernel: Kernel32Job;
	readonly processes: WindowsProcessTable;
}

export interface StartedWindowsServer {
	/** The root started between these two, as FILETIMEs. */
	readonly startedAfter: bigint;
	readonly startedBefore: bigint;
	/** Without a job: the root had ended by then. From there on its pid can be somebody else's. */
	endedBefore?: bigint;
	readonly job: WindowsJob | undefined;
	readonly watch?: ReturnType<typeof setInterval>;
}

export interface TrackOptions {
	readonly host?: WindowsJobHost;
	readonly now?: () => number;
	readonly isAlive?: (pid: number) => boolean;
}

const servers = new Map<number, StartedWindowsServer>();
const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
/** The root started before the hook that reports it ran. */
const START_REPORT_SLACK_MS = 5_000;
/** `Date.now()` can be behind the start time Windows notes for a process that has only just started. */
const CLOCK_LAG_MS = 1_000;
const ROOT_WATCH_MS = 250;

let defaultHost: WindowsJobHost | null | undefined;

/** Without `bun:ffi`, under Node for example, there is no job. */
function windowsJobHost(): WindowsJobHost | undefined {
	if (defaultHost === undefined) {
		const kernel = loadKernel32Job();
		const processes = windowsProcessTable();
		defaultHost = kernel !== undefined && processes !== undefined ? { kernel, processes } : null;
	}
	return defaultHost ?? undefined;
}

/**
 * Puts a server that has just started into a job of its own, which ends with this process as well. Joining is not
 * retroactive: what the root started before is looked up and added until nobody new turns up. A process whose parent
 * ended in that moment can still be missed.
 */
export function trackWindowsServer(
	rootPid: number,
	logger: McpErrorLogger,
	{ host = windowsJobHost(), now = Date.now, isAlive = isProcessAlive }: TrackOptions = {},
): void {
	takeWindowsServer(rootPid)?.job?.close();
	const started = {
		startedAfter: fileTime(now() - START_REPORT_SLACK_MS),
		startedBefore: fileTime(now() + CLOCK_LAG_MS),
	};
	const job = host === undefined ? undefined : containServer(rootPid, logger, host);
	if (job !== undefined) {
		servers.set(rootPid, { ...started, job });
		return;
	}
	const noteEnd = (): void => {
		if (isAlive(rootPid)) return;
		server.endedBefore = fileTime(now() + CLOCK_LAG_MS);
		clearInterval(watch);
	};
	const watch = safeInterval("mcp.windowsServerRoot", ROOT_WATCH_MS, noteEnd, { logger });
	const server: StartedWindowsServer = { ...started, job, watch };
	servers.set(rootPid, server);
}

export function hasWindowsServerJob(rootPid: number): boolean {
	return servers.get(rootPid)?.job !== undefined;
}

function fileTime(unixMs: number): bigint {
	return BigInt(unixMs) * 10_000n + FILETIME_UNIX_EPOCH;
}

function containServer(rootPid: number, logger: McpErrorLogger, host: WindowsJobHost): WindowsJob | undefined {
	let job: WindowsJob | undefined;
	try {
		job = WindowsJob.create(host.kernel, undefined, { keepsChildren: true });
		if (job.assign(rootPid) === "assigned") {
			adoptDescendants(job, rootPid, host.processes, logger);
			return job;
		}
	} catch (error) {
		// A closed job would end the server that is in it, so one that holds the root stays.
		if (job?.memberPids().includes(rootPid)) {
			logger.error("what this MCP server had started before it joined its Windows job may outlive it", {
				error: errorText(error),
			});
			return job;
		}
		logger.error("no Windows job for this MCP server; its processes are looked up when it stops", {
			error: errorText(error),
		});
	}
	job?.close();
	return undefined;
}

function adoptDescendants(
	job: WindowsJob,
	rootPid: number,
	processes: WindowsProcessTable,
	logger: McpErrorLogger,
): void {
	const family = new Set([rootPid]);
	const strangers = new Set<number>();
	for (let grew = true; grew;) {
		grew = false;
		for (const { pid, parentPid } of processes.list()) {
			if (!family.has(parentPid) || family.has(pid) || strangers.has(pid)) continue;
			// A parent's pid can be one that was used before: its own children are never older than it. What a stranger
			// started is a stranger as well, so the walk does not go on behind one.
			if (!processes.startedAfter(pid, parentPid)) {
				strangers.add(pid);
				continue;
			}
			family.add(pid);
			grew = true;
			try {
				job.assign(pid);
			} catch (error) {
				logger.error("a process of this MCP server could not join its Windows job and may outlive it", {
					pid,
					error: errorText(error),
				});
			}
		}
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The record of a server that stops now. Its job must be ended by the caller. */
export function takeWindowsServer(rootPid: number): StartedWindowsServer | undefined {
	const server = servers.get(rootPid);
	servers.delete(rootPid);
	clearInterval(server?.watch);
	return server;
}

/**
 * The running processes of a server: its root and what descends from it. Windows keeps a dead parent's pid in its
 * children and gives that pid out again, so a root that is gone stands in for the walk only. A process that got its
 * pid since is left alone together with its own children, also when it has ended as well.
 */
export function windowsServerPids(
	rows: readonly WindowsProcessRow[],
	rootPid: number,
	server: StartedWindowsServer | undefined,
	selfPid: number = process.pid,
): readonly number[] {
	const holder = rows.find((row) => row.pid === rootPid);
	if (
		server === undefined ||
		(server.endedBefore === undefined && holder !== undefined && holder.createdAt <= server.startedBefore)
	)
		return windowsTreeKillPlan(rows, rootPid, selfPid).kill;
	const startedByRoot = (row: WindowsProcessRow): boolean =>
		(server.endedBefore === undefined || row.createdAt < server.endedBefore) &&
		(holder === undefined || row.createdAt < holder.createdAt);
	const walked = [
		{ pid: rootPid, parentPid: 0, createdAt: server.startedAfter, name: "" },
		...rows.filter((row) => row.pid !== rootPid && (row.parentPid !== rootPid || startedByRoot(row))),
	];
	return windowsTreeKillPlan(walked, rootPid, selfPid).kill.filter((pid) => pid !== rootPid);
}

/** Ends every process in the job and waits for it. Returns the pids that are still there. */
export async function endWindowsServerJob(job: WindowsJob, waitMs: number): Promise<number[]> {
	const deadline = Date.now() + waitMs;
	job.terminate();
	let left = job.memberPids();
	while (left.length > 0 && Date.now() < deadline) {
		await safeDelay(10);
		left = job.memberPids();
	}
	job.close();
	return left;
}
