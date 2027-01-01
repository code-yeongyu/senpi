/**
 * Reading the holder records of one session: which processes hold it right now. A record of a dead or
 * reused pid is reclaimed on the way, and so is one whose pid is alive but unprovable once the caller
 * has positive evidence that its host generation ended (senpi#3658).
 */
import { readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import {
	breakStaleLock,
	errorCode,
	type LockProbes,
	publishExclusive,
	readLeaseText,
	readLockHolder,
	reclaimLockState,
	unlinkIfPresent,
} from "./extensions/builtin/terminal/lease-file.ts";
import type { SessionHolder } from "./session-hold-errors.ts";
import { exactStartOf } from "../utils/process-start-identity.ts";

const HOLDER_RECORD = /^(\d+\.json)(\.asked)?$/;

/** Where a take-over moves the record at `path` while it asks the process (`provesHolder`). It still names a holder there. */
export const askedRecord = (path: string): string => `${path}.asked`;

export function parseCwd(raw: string): string | undefined {
	const parsed: unknown = JSON.parse(raw);
	if (typeof parsed !== "object" || parsed === null || !("cwd" in parsed)) return undefined;
	return typeof parsed.cwd === "string" ? parsed.cwd : undefined;
}

/** The host generation a holder record names, as written by `holdSessionFile`. */
export interface HolderGeneration {
	readonly host_instance?: string;
	readonly host_daemon_dir?: string;
}

export interface SessionHolderProbes extends LockProbes {
	/**
	 * Positive evidence that the holder's host generation has ended. Asked only about a holder whose pid
	 * is alive but whose start time cannot be compared, so a reused pid is not mistaken for it forever.
	 */
	readonly holderEnded?: (generation: HolderGeneration) => Promise<boolean>;
	/** Report a held record whose owner start time cannot be read with `unproven: true` (an interactive take-over refuses those). */
	readonly markUnproven?: boolean;
}

async function fenced(fenceSession: (() => Promise<void>) | undefined): Promise<boolean> {
	if (fenceSession === undefined) return false;
	return fenceSession().then(
		() => true,
		() => false,
	);
}

function holderGeneration(parsed: unknown): HolderGeneration {
	if (typeof parsed !== "object" || parsed === null) return {};
	return {
		...("host_instance" in parsed && typeof parsed.host_instance === "string"
			? { host_instance: parsed.host_instance }
			: {}),
		...("host_daemon_dir" in parsed && typeof parsed.host_daemon_dir === "string"
			? { host_daemon_dir: parsed.host_daemon_dir }
			: {}),
	};
}

/** Compares the start stamp in the record at `path` with the process now wearing `pid`; undefined for a record without one. */
export async function provesByStamp(path: string, pid: number): Promise<boolean | undefined> {
	const raw = await readLeaseText(path);
	if (raw === undefined) return false;
	const recorded = readLockHolder(raw);
	if (recorded?.pid !== pid) return false;
	return recorded.exactStart === undefined ? undefined : recorded.exactStart === (await exactStartOf(pid));
}

const PUT_BACK_WAIT_MS = 5_000;
const PUT_BACK_POLL_MS = 50;

/**
 * Whether `pid` provably holds the session whose records are in `dir`, for a caller about to signal it (senpi#9857).
 * The kernel's start stamp in its record proves it. A record without one (an older build, Windows, Node on macOS) is
 * moved aside instead: a process that holds the session publishes it again (`session-holder-republish.ts`), and one that
 * only wears the pid does not. The caller holds the session's start claim meanwhile, so no other start gets in.
 */
export async function provesHolder(dir: string, pid: number, waitMs = PUT_BACK_WAIT_MS): Promise<boolean> {
	const path = join(dir, `${pid}.json`);
	const aside = askedRecord(path);
	// A take-over that was killed while it asked left the record aside.
	await putBack(aside, path);
	const stamped = await provesByStamp(path, pid);
	if (stamped !== undefined) return stamped;
	await rename(path, aside);
	try {
		for (const deadline = performance.now() + waitMs; performance.now() < deadline;) {
			if ((await readLeaseText(path)) !== undefined) return true;
			await new Promise((resolve) => setTimeout(resolve, PUT_BACK_POLL_MS));
		}
		return false;
	} finally {
		// Nobody answered: the record stays as it was, for the next reader to judge.
		await putBack(aside, path);
	}
}

async function putBack(aside: string, path: string): Promise<void> {
	const record = await readLeaseText(aside);
	if (record === undefined) return;
	await publishExclusive(path, record).catch((error: unknown) => {
		if (errorCode(error) !== "EEXIST") throw error;
	});
	await unlinkIfPresent(aside);
}

/** The record of one holder and where it is now: a take-over may move it aside, or back, between two reads. */
async function locateRecord(path: string, probes: LockProbes) {
	for (const at of [path, askedRecord(path)]) {
		const before = await readLeaseText(at);
		const state = await reclaimLockState(at, probes);
		if (state.state !== "free") return { at, before, state };
	}
	return { at: path, before: await readLeaseText(path), state: await reclaimLockState(path, probes) };
}

// A record changed or removed between the identity probe and its read is evaluated again, never reported
// without the endpoint it carried (a holder without host_instance is taken for a standalone terminal).
const HOLDER_READ_ATTEMPTS = 3;

/**
 * `fenceSession` advances the session file's write fence (senpi#3652). A holder released on `holderEnded` may only be
 * frozen, so it is released only after the fence moved: if it resumes, its writes are refused. Without a fence, or when
 * it cannot be written, the holder stands.
 */
export async function liveHolders(
	dir: string,
	probes: SessionHolderProbes = {},
	fenceSession?: () => Promise<void>,
): Promise<SessionHolder[]> {
	const holders: SessionHolder[] = [];
	const records = new Set((await readdir(dir)).flatMap((name) => HOLDER_RECORD.exec(name)?.[1] ?? []));
	for (const name of records) {
		const basePath = join(dir, name);
		let lastHeld: { readonly pid: number; readonly unproven?: true } | undefined;
		for (let attempt = 0; attempt < HOLDER_READ_ATTEMPTS; attempt += 1) {
			const located = await locateRecord(basePath, probes);
			if (located.state.state === "stale") {
				await breakStaleLock(located.at, located.state.raw);
				lastHeld = undefined;
				break;
			}
			if (located.state.state !== "held") {
				lastHeld = undefined;
				break;
			}
			// Being written right now, or unreadable: what an earlier read said about the holder stands.
			if (located.state.holder === undefined) continue;
			lastHeld = {
				pid: located.state.holder.pid,
				...(probes.markUnproven === true && located.state.unproven === true ? { unproven: true as const } : {}),
			};
			const raw = await readLeaseText(located.at);
			// A record absent from its own path may sit at the `.asked` spelling while a take-over probes its
			// process (senpi#9857), or be gone: locateRecord checks both again before saying the holder is gone.
			if (raw === undefined) continue;
			if (raw !== located.before) continue;
			const parsed: unknown = JSON.parse(raw);
			if (
				located.state.unproven === true &&
				(await probes.holderEnded?.(holderGeneration(parsed))) === true &&
				(await fenced(fenceSession))
			) {
				await breakStaleLock(located.at, raw);
				lastHeld = undefined;
				break;
			}
			const endpoint =
				typeof parsed === "object" &&
				parsed !== null &&
				"host_instance" in parsed &&
				typeof parsed.host_instance === "string"
					? {
							host_instance: parsed.host_instance,
							...("host_socket" in parsed && typeof parsed.host_socket === "string"
								? { host_socket: parsed.host_socket }
								: {}),
						}
					: {};
			holders.push({
				pid: located.state.holder.pid,
				cwd: parseCwd(raw),
				...endpoint,
				...(probes.markUnproven === true && located.state.unproven === true ? { unproven: true as const } : {}),
			});
			lastHeld = undefined;
			break;
		}
		// A record that kept changing for every attempt is still a live holder: report it as main did,
		// with its pid and without the endpoint labels we could not confirm.
		if (lastHeld !== undefined)
			holders.push({
				pid: lastHeld.pid,
				cwd: undefined,
				...(lastHeld.unproven === true ? { unproven: true as const } : {}),
			});
	}
	return holders;
}
