/**
 * Which parked sessions a host reopens by itself, asked without a host (senpi#9728). A killed host leaves its retained
 * sessions in `handover-parked/`, and the next host on the socket reopens those with work to resume. Until that host
 * starts, nothing runs behind the directory, so `host gc` asks here before it removes one.
 *
 * Reading only: a corrupt record is the restore's to drop, never gc's.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
import { sessionIdFromFile } from "../../core/foreign-session-holders.ts";
import { readSessionRetirement } from "../../core/session-retirement.ts";
import { type HandoverParkedEntry, handoverParkedDir, isHandoverParkedEntry } from "./host-handover-parked.ts";
import { parkClassifier } from "./host-handover-resume-fact.ts";

/**
 * How long a dead endpoint is kept for its parked work: 7 days after the record or its session file last changed. A
 * record is written when the session opens, so its own time alone would drop work a host killed a minute ago had been
 * on for a week. Past the horizon the transcript stays; only the automatic pick-up ends (senpi#7564).
 */
export const PARKED_WORK_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;

const ENDED_TASK_STATUSES: ReadonlySet<string> = new Set([
	"completed",
	"cancelled",
	"error",
	"failed",
	"lost",
	"interrupted",
]);

/** The status of a park whose task is over, which no host reopens; `undefined` for any other. */
export function endedTaskStatus(entry: HandoverParkedEntry): string | undefined {
	const status =
		entry.contextOverlay && Object.hasOwn(entry.contextOverlay, "task_status")
			? entry.contextOverlay.task_status
			: entry.sessionContext?.task_status;
	return typeof status === "string" && ENDED_TASK_STATUSES.has(status) ? status : undefined;
}

/** A park the restore reopens by itself: the session was loaded when its host ended (senpi#7020, senpi#7426). */
export function servedWhenHostEnded(entry: HandoverParkedEntry): boolean {
	return entry.live === true;
}

const isMissing = (error: unknown): boolean =>
	error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");

/** The file's modification time, or `undefined` when there is no such file. */
async function changedAt(path: string): Promise<number | undefined> {
	try {
		return (await stat(path)).mtimeMs;
	} catch (error: unknown) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

/**
 * Whether a park of `daemonDir` has work a next host would resume. What cannot be read counts as work, within the same
 * horizon as long as its record's own time can be read.
 */
export async function holdsParkedWork(daemonDir: string, now: number = Date.now()): Promise<boolean> {
	const dir = handoverParkedDir(daemonDir);
	let names: string[];
	try {
		names = (await readdir(dir)).filter((name) => name.endsWith(".json"));
	} catch (error: unknown) {
		return !isMissing(error);
	}
	// `<agentDir>/rpc-host-daemon/<endpoint>`
	const agentDir = dirname(dirname(daemonDir));
	const classify = parkClassifier(agentDir);
	for (const name of names) if (await isWork(join(dir, name), agentDir, classify, now)) return true;
	return false;
}

async function isWork(
	file: string,
	agentDir: string,
	classify: ReturnType<typeof parkClassifier>,
	now: number,
): Promise<boolean> {
	const oldest = now - PARKED_WORK_HORIZON_MS;
	let changed: number | undefined;
	try {
		const recordedAt = await changedAt(file);
		if (recordedAt === undefined) return false;
		changed = recordedAt;
		const entry = parse(await readFile(file, "utf8"));
		if (entry === undefined) return recordedAt >= oldest;
		if (!servedWhenHostEnded(entry) || endedTaskStatus(entry) !== undefined) return false;
		// The restore counts a file behind an unmounted automount as gone; looking at it here would mount it.
		if (automountTriggerPathSync(entry.sessionPath) !== undefined) return false;
		const writtenAt = await changedAt(entry.sessionPath);
		if (writtenAt === undefined) return false;
		changed = Math.max(recordedAt, writtenAt);
		if (changed < oldest) return false;
		const id = (await sessionIdFromFile(entry.sessionPath)) ?? entry.durableSessionId;
		if (id !== undefined && (await readSessionRetirement(agentDir, id))) return false;
		return (await classify(entry.sessionPath, id)).kind !== "no_work";
	} catch {
		return changed === undefined || changed >= oldest;
	}
}

/** The entry, or `undefined` for one this version cannot read: another version may. */
function parse(text: string): HandoverParkedEntry | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		return isHandoverParkedEntry(parsed) ? parsed : undefined;
	} catch (error: unknown) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}
