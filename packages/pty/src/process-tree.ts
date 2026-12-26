import { type ChildProcess, spawn } from "node:child_process";
import process from "node:process";
import {
	windowsProcessCreatedAtAsync,
	windowsProcessRowsAsync,
	windowsSystemTool,
} from "../runtime/windows-process-tree.mjs";
import type { TerminalSessionHandle, TerminalSessionSignal } from "./session-types.ts";

const PROTECTED_IMAGES = new Set([
	"system",
	"smss.exe",
	"csrss.exe",
	"wininit.exe",
	"winlogon.exe",
	"services.exe",
	"lsass.exe",
	"lsaiso.exe",
	"svchost.exe",
]);
const MAX_END_ROUNDS = 16;

/** How often a stop path re-checks whether a process group still has members; no event reports it. */
const GROUP_POLL_MS = 25;
/** How often an armed leftover record checks on its own whether its group is gone (see LeftoverProcessGroup). */
const LEFTOVER_PROBE_MS = 1000;

/**
 * Terminate the child, preferring its whole process group on POSIX. The
 * detached child is its own group leader and grandchildren inherit the stdio
 * pipes, so leaving them alive keeps 'close' from ever firing (the POSIX twin
 * of the Windows descendant cleanup below). Every path that stops a child must
 * go through here: when the group signal is unavailable (Windows, no pid) or
 * the group is already gone, it still falls back to a direct kill, so the
 * child is never left running.
 */
export function terminateChildTree(
	child: Pick<ChildProcess, "pid" | "kill">,
	signal: NodeJS.Signals,
): "group" | "direct" | "none" {
	const pid = child.pid;
	// A child that never started has no pid; on Node < 24.22 / 26.10 its kill() signals our own process group.
	if (pid === undefined) return "none";
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return "group";
		} catch {
			// Group already gone — fall through to the direct kill.
		}
	}
	child.kill(signal);
	return "direct";
}

/**
 * On Windows child.kill() TerminateProcess-es only the direct child, leaving
 * grandchildren (e.g. `sleep` under `bash.exe -c`) alive and holding the stdout
 * pipe open — so 'close' never fires and waitExit() hangs teardown. Enumerate asynchronously and
 * select by creation time: a recycled parent PID alone does not establish descent.
 */
/**
 * The root's creation time, kept only when the handle was still open when it was read (so the PID was not reused);
 * otherwise a rejection with the reason, which only a stop reads.
 */
export function recordWindowsRootIdentity(
	child: Pick<ChildProcess, "exitCode" | "signalCode">,
	pid: number,
): Promise<bigint> {
	const identity = windowsProcessCreatedAtAsync(pid).then((createdAt) => {
		if (child.exitCode === null && child.signalCode === null) return createdAt;
		throw new Error("the shell ended before its start time was read");
	});
	identity.catch(() => {});
	return identity;
}

export interface WindowsTreeStop {
	/** What the stop is doing now, for a caller that stops waiting. */
	readonly step: string;
	/**
	 * Undefined when the listing was read and every descendant it proved was handed to taskkill (or there was none);
	 * otherwise the step that failed and why: programs may still be running then (senpi#9454, senpi#9474).
	 */
	readonly failure: Promise<string | undefined>;
}

export function terminateWindowsTree(
	child: Pick<ChildProcess, "exitCode" | "signalCode" | "kill">,
	pid: number,
	signal: NodeJS.Signals,
	rootIdentity: Promise<bigint>,
): WindowsTreeStop {
	const progress = { step: "reading the shell's start time" };
	const failure = endWindowsTree(child, pid, signal, rootIdentity, progress).then(
		() => undefined,
		(error: unknown) => `${progress.step} failed: ${error instanceof Error ? error.message : String(error)}`,
	);
	return {
		get step() {
			return progress.step;
		},
		failure,
	};
}

async function endWindowsTree(
	child: Pick<ChildProcess, "exitCode" | "signalCode" | "kill"> & { once?: ChildProcess["once"] },
	pid: number,
	signal: NodeJS.Signals,
	rootIdentity: Promise<bigint>,
	progress: { step: string },
): Promise<void> {
	const direct = () => {
		if (ended) return;
		ended = true;
		if (child.exitCode === null && child.signalCode === null) child.kill(signal);
	};
	let ended = false;
	// A forced stop reaches the owned shell before any lookup. A normal stop first reads the shell's identity while
	// its handle is still open, then ends the shell, so a dead shell starts nothing new that a later listing could miss.
	if (signal === "SIGKILL") direct();
	try {
		const createdAt = await rootIdentity;
		direct();
		if (child.exitCode === null && child.signalCode === null && child.once !== undefined) {
			await new Promise<void>((resolve) => child.once?.("exit", () => resolve()));
		}
		const known = new Map<number, bigint>([[pid, createdAt]]);
		let previousFailure: { readonly pids: readonly number[]; readonly code: number | null } | undefined;
		for (let round = 0; round < MAX_END_ROUNDS; round++) {
			progress.step = "listing the running programs";
			const rows = await windowsProcessRowsAsync();
			const byPid = new Map(rows.map((row) => [row.pid, row]));
			for (let grew = true; grew;) {
				grew = false;
				for (const row of rows) {
					const parentCreatedAt = known.get(row.parentPid);
					if (known.has(row.pid) || parentCreatedAt === undefined) continue;
					if (row.createdAt === 0n || row.createdAt < parentCreatedAt) continue;
					const parentRow = byPid.get(row.parentPid);
					if (
						parentRow !== undefined &&
						parentRow.createdAt !== parentCreatedAt &&
						row.createdAt >= parentRow.createdAt
					)
						continue;
					known.set(row.pid, row.createdAt);
					grew = true;
				}
			}
			const ancestors = ownAncestorPids(rows, process.pid);
			const mine = rows.filter(
				(row) => row.pid !== pid && known.get(row.pid) === row.createdAt && row.createdAt !== 0n,
			);
			if (previousFailure !== undefined) {
				const remaining = mine.filter((row) => previousFailure?.pids.includes(row.pid));
				if (remaining.length > 0) {
					throw new Error(
						`taskkill.exe exited with code ${previousFailure.code ?? "unknown"} and the programs are still running: ${remaining.map((row) => `${row.name} (${row.pid})`).join(", ")}`,
					);
				}
				previousFailure = undefined;
			}
			if (mine.length === 0) {
				const ownSession = byPid.get(process.pid)?.sessionId;
				const candidates = rows.filter((row) => {
					if (row.pid === process.pid || row.pid === pid) return false;
					if (known.get(row.pid) === row.createdAt) return false;
					if (row.createdAt === 0n || row.createdAt <= createdAt) return false;
					if (ownSession === undefined || row.sessionId !== ownSession) return false;
					if (ancestors.has(row.pid) || PROTECTED_IMAGES.has(row.name.toLowerCase())) return false;
					const parentRow = byPid.get(row.parentPid);
					const parentGone = parentRow === undefined;
					const parentReplaced = parentRow !== undefined && parentRow.createdAt > row.createdAt;
					return parentGone || parentReplaced;
				});
				if (candidates.length > 0) {
					const named = candidates
						.slice(0, 3)
						.map((row) => `${row.name} (${row.pid})`)
						.join(", ");
					const more = candidates.length > 3 ? `, and ${candidates.length - 3} more` : "";
					throw new Error(
						`${candidates.length} unattributed process(es) younger than the shell in senpi's Windows session may still be running: ${named}${more}`,
					);
				}
				return;
			}
			const refused = mine.filter((row) => ancestors.has(row.pid) || PROTECTED_IMAGES.has(row.name.toLowerCase()));
			if (refused.length > 0) {
				throw new Error(
					`the list includes a process senpi must not end: ${refused.map((row) => `${row.name} (${row.pid})`).join(", ")}`,
				);
			}
			progress.step = "starting taskkill.exe";
			const pids = mine.map((row) => row.pid);
			const code = await endWithTaskkill(pids);
			previousFailure = code === 0 ? undefined : { pids, code };
		}
		throw new Error(`the process list did not settle after ${MAX_END_ROUNDS} rounds`);
	} finally {
		direct();
	}
}

function ownAncestorPids(
	rows: readonly { readonly pid: number; readonly parentPid: number; readonly createdAt: bigint }[],
	selfPid: number,
): Set<number> {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const ancestors = new Set<number>([selfPid]);
	for (let current = byPid.get(selfPid); current !== undefined;) {
		const parent = byPid.get(current.parentPid);
		if (parent === undefined || ancestors.has(parent.pid) || parent.createdAt > current.createdAt) break;
		ancestors.add(parent.pid);
		current = parent;
	}
	return ancestors;
}

function endWithTaskkill(pids: readonly number[]): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const taskkill = spawn(
			windowsSystemTool("taskkill.exe"),
			["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])],
			{
				stdio: "ignore",
				windowsHide: true,
			},
		);
		let settled = false;
		taskkill.once("error", (error) => {
			if (settled) return;
			settled = true;
			reject(error);
		});
		taskkill.once("close", (code) => {
			if (settled) return;
			settled = true;
			resolve(code);
		});
	});
}

/** Whether process group `pgid` has a member. Only ESRCH means empty: EPERM still names a live group. */
function processGroupHasMembers(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
}

/**
 * The process group of a session that settled while processes the command started were still in it
 * (`cmd &`, a daemon, the children of a shell killed from outside). Settling does not kill them
 * (senpi#6201); this keeps them reachable from kill(), terminate() and registry teardown. It is keyed on
 * the group and remembered only when the group still had members at the settle.
 *
 * The id must never be signalled once it could name someone else's group. POSIX does not hand an id out as
 * a pid while a process group with that id exists, so it can only be reused after the group empties. An
 * armed record therefore probes on its own every `LEFTOVER_PROBE_MS` (unref'd: it never keeps the process
 * alive) and disarms for good the first time the group is seen empty, from the probe or from any stop
 * path, which also clears the probe. A stranger could only be hit if the pid space wrapped (99999 on macOS,
 * pid_max on Linux) and handed out exactly this id as a new group leader within one probe interval after
 * the last member exited: not a realistic window.
 */
export class LeftoverProcessGroup {
	#pgid: number | undefined;
	#probe: ReturnType<typeof setInterval> | undefined;
	readonly #hasMembers: (pgid: number) => boolean;
	readonly #probeIntervalMs: number;

	constructor(options: { readonly hasMembers?: (pgid: number) => boolean; readonly probeIntervalMs?: number } = {}) {
		this.#hasMembers = options.hasMembers ?? processGroupHasMembers;
		this.#probeIntervalMs = options.probeIntervalMs ?? LEFTOVER_PROBE_MS;
	}

	/** The group still remembered, without probing it; undefined once disarmed. */
	get armedGroup(): number | undefined {
		return this.#pgid;
	}

	/** Called once at the settle. */
	arm(pgid: number | undefined): void {
		if (pgid === undefined || !this.#hasMembers(pgid)) return;
		this.#pgid = pgid;
		this.#probe = setInterval(() => this.alive(), this.#probeIntervalMs);
		this.#probe.unref?.();
	}

	alive(): boolean {
		if (this.#pgid === undefined) return false;
		if (this.#hasMembers(this.#pgid)) return true;
		this.#disarm();
		return false;
	}

	#disarm(): void {
		this.#pgid = undefined;
		clearInterval(this.#probe);
		this.#probe = undefined;
	}

	/** Signal the group while it has members; the pgid signalled, or undefined when nothing is left. */
	signal(signal: NodeJS.Signals): number | undefined {
		const pgid = this.#pgid;
		if (pgid === undefined || !this.alive()) return undefined;
		try {
			process.kill(-pgid, signal);
			return pgid;
		} catch {
			// ESRCH: the last member went between the probe and the signal.
			return undefined;
		}
	}

	/** Wait up to `graceMs` for the group to empty; true once nothing is left. */
	async waitGone(graceMs: number): Promise<boolean> {
		const deadline = Date.now() + graceMs;
		while (this.alive()) {
			if (Date.now() >= deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
		}
		return true;
	}
}

/**
 * TERM, a bounded grace, then KILL for whatever a settled session left in its process group: the same
 * escalation a live session gets. A backend without a leftover group (native, Bun) makes this a no-op.
 */
export async function stopLeftoverGroup(
	handle: TerminalSessionHandle,
	signal: TerminalSessionSignal,
	graceMs: number,
	forcedGraceMs: number,
): Promise<void> {
	if (handle.leftoverAlive?.() !== true) return;
	handle.kill(signal);
	if ((await handle.waitLeftoverGone?.(graceMs)) !== false) return;
	handle.kill("SIGKILL");
	await handle.waitLeftoverGone?.(forcedGraceMs);
}
