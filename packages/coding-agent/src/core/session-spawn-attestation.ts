/**
 * Which session spawned a process, attested by the process that spawned it (senpi#6972).
 *
 * Every session of a shared rpc host runs its tool commands as children of ONE host process, so the kernel ancestry
 * of a caller proves the host, not the session, and the caller's `PI_SESSION_ID` is whatever its last `exec` said.
 * The spawner therefore records each child it starts for a session in `<agentDir>/session-spawns/<pid>.json`:
 * the child's pid and kernel start time, the session id, and the spawner's own pid and start time. The runtime reaps a
 * child on its own, so the identity read is issued as soon as the spawner learns the pid: in the core shell's spawn
 * callback, right after the PTY session is created, right after a codemode kernel process is spawned (the js process
 * worker, the python transport, the shared subprocess kernel), and, in the widest window, only once a worker kernel
 * reports a child through its cross-thread status event (`WorkerChildren`). A child that exits and is reaped before
 * that read is never recorded (it fails closed); recording a different process would take a full pid wrap inside
 * that window.
 *
 * `resolvePidSession` answers "which session owns pid P" from the kernel alone: it walks P's ppid chain to the nearest
 * ancestor with a record and believes that record only when the ancestor's start time, its parent and that parent's
 * start time all match. An environment is never read. Anything outside a recorded child's tree (a daemon re-parented
 * to init, a child an in-process runtime spawned directly) is `attested: false`.
 *
 * A record that still holds a live process is never replaced, and a release removes only the record it wrote, so one
 * session's record cannot be overwritten or deleted through another session's spawn or a recycled pid.
 *
 * The record lands a few event-loop turns after the spawn. The terminal's PTY commands wait for it behind a go-line
 * (`terminal/tools/spawn.ts`, senpi#7061); other spawners do not gate on it. Same-uid processes can write
 * the agent directory, as they can every other record under it, so this proves against a forged environment and a
 * recycled pid, not against deliberate tampering with the store.
 */
import { link, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { observeSessionSpawn } from "./session-spawn-observer.ts";
import { getAgentDir } from "../config.ts";
import { stripAnsi } from "../utils/ansi.ts";
import { processIsLive } from "../utils/process-identity.ts";
import { exactStartOf } from "../utils/process-start-identity.ts";
import { type KernelProcessIdentity, readKernelProcessIdentity } from "./kernel-process-identity.ts";

export const SESSION_SPAWNS_DIR = "session-spawns";
const RECORD_VERSION = 1;
/** Deeper than any tool's process tree; bounds a walk over a corrupted table. */
const MAX_ANCESTRY_DEPTH = 64;

/** A command a foreground call waits for. The shell leads its own process group, so its pid names the group. */
interface ForegroundCommand {
	readonly command: string;
	readonly hostExactStart?: string;
}

export interface SessionSpawnRecord {
	readonly version: typeof RECORD_VERSION;
	readonly pid: number;
	readonly startedAtMs: number;
	/** The boot `startedAtMs` is relative to; null where it is a wall-clock stamp (darwin). */
	readonly bootId: string | null;
	readonly sessionId: string;
	readonly hostPid: number;
	readonly hostStartedAtMs: number;
	readonly foreground?: ForegroundCommand;
	readonly exactStart?: string;
}

export type PidSession =
	| {
			readonly attested: true;
			readonly pid: number;
			readonly sessionId: string;
			/** The recorded child on `pid`'s ancestry (`pid` itself when it is that child). */
			readonly attestedPid: number;
			/** The process that spawned `attestedPid` and wrote its record. */
			readonly hostPid: number;
			/** `pid` up to `attestedPid`, child first. */
			readonly chain: readonly number[];
	  }
	| {
			readonly attested: false;
			readonly pid: number;
			readonly reason: "process_not_found" | "no_attested_ancestor";
	  };

export interface SessionSpawnAttestation {
	/** Settles once the record is written; false when the child could not be identified (already gone). */
	readonly recorded: Promise<boolean>;
	/** Removes the record; call it once the child exited. */
	release(): Promise<void>;
}

export interface SessionSpawnStoreOptions {
	/** The record directory. Default: `<agentDir>/session-spawns`. */
	readonly dir?: string;
}

export function sessionSpawnsDir(agentDir: string = getAgentDir()): string {
	return join(agentDir, SESSION_SPAWNS_DIR);
}

let ownIdentity: Promise<KernelProcessIdentity | undefined> | undefined;

/** Records that `pid`, a child this process just spawned, runs for `sessionId`. Never throws. */
export function attestSessionSpawn(
	sessionId: string,
	pid: number,
	options: SessionSpawnStoreOptions & { readonly foreground?: { readonly command: string } } = {},
): SessionSpawnAttestation {
	const identity = readKernelProcessIdentity(pid);
	let path: string | undefined;
	const written = (async () => {
		const dir = options.dir ?? sessionSpawnsDir();
		path = join(dir, `${pid}.json`);
		return await writeRecord(dir, path, sessionId, pid, await identity, options.foreground);
	})().catch(() => undefined);
	// Capture the opening now. The kernel read, write and exit can each finish in a different async scope.
	const launch = observeSessionSpawn(sessionId, pid);
	return {
		recorded: written.then((record) => {
			launch?.identified(record);
			return record !== undefined;
		}),
		async release() {
			// The owner already observed exit. Don't report a live root while the record is still being written.
			launch?.exited();
			const mine = await written;
			if (mine === undefined || path === undefined) return;
			const current = await readRecord(path);
			if (current !== undefined && sameRecord(current, mine)) await unlink(path).catch(() => undefined);
		},
	};
}

async function writeRecord(
	dir: string,
	path: string,
	sessionId: string,
	pid: number,
	child: KernelProcessIdentity | undefined,
	foreground?: { readonly command: string },
): Promise<SessionSpawnRecord | undefined> {
	const host = await (ownIdentity ??= readKernelProcessIdentity(process.pid));
	if (child === undefined || host === undefined || child.ppid !== process.pid) return undefined;
	const record: SessionSpawnRecord = {
		version: RECORD_VERSION,
		pid,
		startedAtMs: child.startedAtMs,
		bootId: child.bootId ?? null,
		sessionId,
		hostPid: process.pid,
		hostStartedAtMs: host.startedAtMs,
		...(foreground && {
			exactStart: await exactStartOf(pid),
			foreground: { command: foreground.command.slice(0, 200), hostExactStart: await exactStartOf(process.pid) },
		}),
	};
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, JSON.stringify(record), { mode: 0o600 });
	try {
		// link() publishes only where no record exists; an existing one is replaced only when it no longer holds.
		try {
			await link(temp, path);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
			const existing = await readRecord(path);
			if (existing !== undefined && (await recordHolds(existing, pid, child))) {
				return sameRecord(existing, record) ? record : undefined;
			}
			await rename(temp, path);
			return record;
		}
	} finally {
		await unlink(temp).catch(() => undefined);
	}
	return record;
}

function sameRecord(a: SessionSpawnRecord, b: SessionSpawnRecord): boolean {
	return (
		a.pid === b.pid &&
		a.exactStart === b.exactStart &&
		a.startedAtMs === b.startedAtMs &&
		a.bootId === b.bootId &&
		a.sessionId === b.sessionId &&
		a.hostPid === b.hostPid &&
		a.hostStartedAtMs === b.hostStartedAtMs
	);
}

/**
 * Foreground commands of `sessionId` whose engine is gone while they run on. Unlike `resolvePidSession` this needs proof
 * of the child alone, by the kernel's exact start. A process that cannot be read is neither named nor forgotten.
 */
async function survivingForegroundCommands(
	sessionId: string,
	dir: string,
): Promise<Array<{ pid: number; command: string }>> {
	const survivors = [];
	for (const name of await readdir(dir).catch(() => [])) {
		if (!/^\d+\.json$/.test(name)) continue;
		const path = join(dir, name);
		const record = await readRecord(path);
		if (record?.sessionId !== sessionId || name !== `${record.pid}.json`) continue;
		const { pid, hostPid, exactStart, foreground } = record;
		if (exactStart === undefined || foreground?.hostExactStart === undefined) continue;
		if ((await recordedProcess(hostPid, foreground.hostExactStart)) !== "gone") continue;
		const command = await recordedProcess(pid, exactStart);
		if (command === "running") survivors.push({ pid, command: foreground.command });
		// Nobody else is left to remove the record of a command that ended after its engine.
		else if (command === "gone") await unlink(path).catch(() => undefined);
	}
	return survivors;
}

/** A killed process keeps its start stamp until it is reaped, so the stamp alone does not say that it runs. */
async function recordedProcess(pid: number, exactStart: string): Promise<"running" | "gone" | "unknown"> {
	const identity = await readKernelProcessIdentity(pid);
	if (identity === undefined) return processIsLive(pid) ? "unknown" : "gone";
	if (identity.zombie) return "gone";
	const observed = await exactStartOf(pid);
	if (observed === undefined) return "unknown";
	return observed === exactStart ? "running" : "gone";
}

/**
 * What the directive of an interrupted run says about its commands that outlived the engine. It is saved with the
 * directive, so it carries the time it was true: a pid can belong to another process later.
 */
export async function stillRunningNote(sessionId: string, dir: string): Promise<string> {
	const checkedAt = new Date().toISOString();
	return (await survivingForegroundCommands(sessionId, dir))
		.map(
			({ pid, command }) =>
				` Checked at ${checkedAt}: a bash command from before the interruption is STILL RUNNING (pid ${pid}): ` +
				`${JSON.stringify(stripAnsi(command)).replaceAll("<", "\\u003c")}. Do not start it a second time. ` +
				`Check the process again before you rely on this, and stop it only if authorized: kill -TERM -- -${pid}.`,
		)
		.join("");
}

/** Which session owns `pid`, from the kernel's ancestry and the spawners' records. Never throws. */
export async function resolvePidSession(pid: number, options: SessionSpawnStoreOptions = {}): Promise<PidSession> {
	const dir = options.dir ?? sessionSpawnsDir();
	const chain: number[] = [];
	let current = pid;
	let identity = await readKernelProcessIdentity(current);
	if (identity === undefined || identity.zombie) return { attested: false, pid, reason: "process_not_found" };
	while (identity !== undefined && chain.length < MAX_ANCESTRY_DEPTH) {
		chain.push(current);
		const record = await readRecord(join(dir, `${current}.json`));
		if (record !== undefined && (await recordHolds(record, current, identity))) {
			return {
				attested: true,
				pid,
				sessionId: record.sessionId,
				attestedPid: current,
				hostPid: record.hostPid,
				chain,
			};
		}
		if (identity.ppid <= 1) break;
		current = identity.ppid;
		identity = await readKernelProcessIdentity(current);
	}
	return { attested: false, pid, reason: "no_attested_ancestor" };
}

async function recordHolds(record: SessionSpawnRecord, pid: number, identity: KernelProcessIdentity): Promise<boolean> {
	if (
		record.pid !== pid ||
		record.startedAtMs !== identity.startedAtMs ||
		record.bootId !== (identity.bootId ?? null) ||
		record.hostPid !== identity.ppid
	) {
		return false;
	}
	const host = await readKernelProcessIdentity(record.hostPid);
	return host !== undefined && !host.zombie && host.startedAtMs === record.hostStartedAtMs;
}

async function readRecord(path: string): Promise<SessionSpawnRecord | undefined> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch {
		return undefined;
	}
	return isSessionSpawnRecord(parsed) ? parsed : undefined;
}

const isOptionalString = (value: unknown): boolean => value === undefined || typeof value === "string";

function isForegroundCommand(value: unknown): value is ForegroundCommand {
	if (typeof value !== "object" || value === null) return false;
	const { command, hostExactStart } = value as Record<string, unknown>;
	return typeof command === "string" && isOptionalString(hostExactStart);
}

function isSessionSpawnRecord(value: unknown): value is SessionSpawnRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return (
		record.version === RECORD_VERSION &&
		typeof record.sessionId === "string" &&
		record.sessionId.length > 0 &&
		(record.bootId === null || typeof record.bootId === "string") &&
		["pid", "startedAtMs", "hostPid", "hostStartedAtMs"].every((key) => Number.isFinite(record[key])) &&
		isOptionalString(record.exactStart) &&
		(record.foreground === undefined || isForegroundCommand(record.foreground))
	);
}
