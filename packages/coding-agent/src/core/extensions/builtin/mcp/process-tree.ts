import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { listWindowsProcessRows, type WindowsProcessRow, windowsSystemTool } from "@earendil-works/pi-agent-core/node";
import { isProcessAlive } from "./windows-process-table.ts";
import {
	endWindowsServerJob,
	hasWindowsServerJob,
	type StartedWindowsServer,
	takeWindowsServer,
	windowsServerPids,
} from "./windows-server-job.ts";
import { type McpErrorLogger, safeDelay } from "./wrap.ts";

export interface ProcessTreeDeps {
	readonly platform: NodeJS.Platform;
	execFile(
		file: string,
		args: readonly string[],
		options: { readonly timeout: number; readonly windowsHide?: boolean },
	): Promise<{ stdout: string }>;
	kill(pid: number, signal?: NodeJS.Signals | 0): void;
	isAlive(pid: number): boolean;
	/** Every process on a Windows host; rejects when there is no list. */
	listWindowsProcesses(timeoutMs: number): Promise<readonly WindowsProcessRow[]>;
}

const execFileAsync = promisify(execFile);
const TASKKILL_TIMEOUT_MS = 5_000;
/** The first listing on a fresh runner took 4.3 s on arm64 and 2.1 s on x64, every further one under 0.5 s. */
const WINDOWS_LISTING_TIMEOUT_MS = 15_000;
const FRESH_LISTING_WAIT_MS = 3_000;
/** An unanswered `pgrep` reads as "no children" and orphans them, so it gets time to start on a loaded machine. */
const PGREP_TIMEOUT_MS = 5_000;

const defaultDeps: ProcessTreeDeps = {
	platform: process.platform,
	execFile: (file, args, options) => execFileAsync(file, [...args], options),
	kill: (pid, signal) => {
		process.kill(pid, signal);
	},
	isAlive: isProcessAlive,
	listWindowsProcesses: listWindowsProcessRows,
};

export async function collectProcessTree(rootPid: number, deps: ProcessTreeDeps = defaultDeps): Promise<number[]> {
	if (!isSignalablePid(rootPid)) return [];
	const seen = new Set<number>();
	const queue = [rootPid];
	for (let index = 0; index < queue.length; index++) {
		const pid = queue[index];
		if (seen.has(pid)) continue;
		seen.add(pid);
		for (const childPid of await childPids(pid, deps)) {
			if (!seen.has(childPid)) queue.push(childPid);
		}
	}
	return [...seen];
}

/**
 * Ends a server's process tree: SIGTERM, then SIGKILL for what survives. `knownPids` carries descendants
 * collected while the root was alive, so ones orphaned by the root's own exit are still reaped. On Windows
 * there is no softer stage to send: the server's job ends at once, and without a job the processes it started.
 */
export async function reapProcessTree(
	rootPid: number,
	options: {
		readonly termWaitMs: number;
		readonly killWaitMs: number;
		readonly knownPids?: Iterable<number>;
		/** From `beginWindowsLookup`. */
		readonly lookup?: WindowsLookup;
		readonly logger?: McpErrorLogger;
	},
	deps: ProcessTreeDeps = defaultDeps,
): Promise<void> {
	// PID 1 and non-positive pids address init or whole process groups; a stdio child is never one of them.
	if (!isSignalablePid(rootPid)) return;
	if (deps.platform === "win32") {
		await reapWindowsTree(rootPid, options, deps);
		return;
	}
	const knownPids = new Set([...(options.knownPids ?? []), ...(await collectProcessTree(rootPid, deps))]);
	if (!someProcessAlive(knownPids, deps)) return;

	killPids(knownPids, "SIGTERM", deps);
	await waitForDead(knownPids, options.termWaitMs, deps);

	for (const pid of await collectProcessTree(rootPid, deps)) knownPids.add(pid);
	if (!someProcessAlive(knownPids, deps)) return;

	killPids(knownPids, "SIGKILL", deps);
	await waitForDead(knownPids, options.killWaitMs, deps);
}

/** What runs on a Windows host at some moment; undefined, with a line in the log, when there is no list. */
export type WindowsLookup = Promise<readonly WindowsProcessRow[] | undefined>;

/**
 * For a stop that first waits for the server: the lookup it may need begins with that wait. Undefined when it needs
 * none, because the server has a job or this is not Windows.
 */
export function beginWindowsLookup(
	rootPid: number,
	logger: McpErrorLogger,
	deps: ProcessTreeDeps = defaultDeps,
): WindowsLookup | undefined {
	if (deps.platform !== "win32" || hasWindowsServerJob(rootPid)) return undefined;
	return lookUp(logger, deps);
}

function lookUp(logger: McpErrorLogger | undefined, deps: ProcessTreeDeps): WindowsLookup {
	return deps.listWindowsProcesses(WINDOWS_LISTING_TIMEOUT_MS).catch((error: unknown) => {
		logger?.error("no list of processes; what this MCP server started may still run", { error: errorText(error) });
		return undefined;
	});
}

async function reapWindowsTree(
	rootPid: number,
	options: { readonly killWaitMs: number; readonly lookup?: WindowsLookup; readonly logger?: McpErrorLogger },
	deps: ProcessTreeDeps,
): Promise<void> {
	const server = takeWindowsServer(rootPid);
	let left: readonly number[];
	if (server?.job !== undefined) left = await endWindowsServerJob(server.job, options.killWaitMs);
	else if (server !== undefined || deps.isAlive(rootPid)) left = await endLookedUpTree(rootPid, server, options, deps);
	else return;
	if (left.length > 0) options.logger?.error("processes of a stopped MCP server still run", { pids: left });
}

async function endLookedUpTree(
	rootPid: number,
	server: StartedWindowsServer | undefined,
	options: { readonly killWaitMs: number; readonly lookup?: WindowsLookup; readonly logger?: McpErrorLogger },
	deps: ProcessTreeDeps,
): Promise<readonly number[]> {
	// A closing session gives its servers about 10 s. The list of now is best, the one from before the wait is next,
	// and without either a root that still runs is ended by /T at once rather than left with its tree.
	const fresh = lookUp(options.logger, deps);
	let rows = await Promise.race([fresh, delay(FRESH_LISTING_WAIT_MS).then(() => undefined)]);
	rows ??= await Promise.race([options.lookup, Promise.resolve(undefined)]);
	if (rows === undefined && !deps.isAlive(rootPid)) rows = await fresh;
	const pids = rows === undefined ? [rootPid] : windowsServerPids(rows, rootPid, server);
	if (!someProcessAlive(pids, deps)) return [];
	const args =
		rows === undefined
			? ["/F", "/T", "/PID", String(rootPid)]
			: ["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])];
	try {
		await deps.execFile(windowsSystemTool("taskkill.exe"), args, { timeout: TASKKILL_TIMEOUT_MS, windowsHide: true });
	} catch (error) {
		// Exit code 128: one of them was already gone. Whether the others ended is looked at below.
		if (!isTaskkillNotFound(error))
			options.logger?.error("taskkill failed for an MCP server", { error: errorText(error) });
	}
	await waitForDead(pids, options.killWaitMs, deps);
	const left = pids.filter((pid) => deps.isAlive(pid));
	for (const pid of left) {
		try {
			deps.kill(pid);
		} catch (error) {
			ignoreExpectedProcessRace(error);
		}
	}
	await waitForDead(left, options.killWaitMs, deps);
	return left.filter((pid) => deps.isAlive(pid));
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isTaskkillNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === 128;
}

export function delay(ms: number): Promise<void> {
	return safeDelay(ms);
}

async function childPids(parentPid: number, deps: ProcessTreeDeps): Promise<number[]> {
	if (!["darwin", "linux"].includes(deps.platform)) return [];
	try {
		const { stdout } = await deps.execFile("pgrep", ["-P", String(parentPid), "."], {
			timeout: PGREP_TIMEOUT_MS,
		});
		return stdout
			.split(/\s+/)
			.map(Number)
			.filter((pid) => isSignalablePid(pid));
	} catch (error) {
		ignoreExpectedProcessRace(error);
		return [];
	}
}

function isSignalablePid(pid: number): boolean {
	return Number.isInteger(pid) && pid > 1;
}

function killPids(pids: Iterable<number>, signal: "SIGTERM" | "SIGKILL", deps: ProcessTreeDeps): void {
	for (const pid of [...pids].reverse()) {
		// Defense in depth: never signal PID 1 (or a non-positive pid), even if a
		// broken or substituted discovery executable returns it. A legitimate MCP
		// child can never be PID 1.
		if (!isSignalablePid(pid)) continue;
		try {
			deps.kill(pid, signal);
		} catch (error) {
			ignoreExpectedProcessRace(error);
		}
	}
}

async function waitForDead(pids: Iterable<number>, timeoutMs: number, deps: ProcessTreeDeps): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!someProcessAlive(pids, deps)) return;
		await delay(25);
	}
}

function someProcessAlive(pids: Iterable<number>, deps: ProcessTreeDeps): boolean {
	for (const pid of pids) {
		if (deps.isAlive(pid)) return true;
	}
	return false;
}

function ignoreExpectedProcessRace(error: unknown): void {
	void error;
}
