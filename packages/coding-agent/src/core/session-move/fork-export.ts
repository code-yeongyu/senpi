/**
 * Exports a fork of a session for another device (senpi#7457): a move bundle that holds the conversation so far under a
 * new session id. The original is only read, open or not: no lock, no entry and no file beside it, also when the export
 * fails. The receiver imports the bundle as it imports a moved session.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PENDING_INPUT_TRANSITION } from "../pending-input-store.ts";
import {
	type CompactionEntry,
	type FileEntry,
	loadEntriesFromFileAsync,
	type SessionEntry,
	type SessionHeader,
} from "../session-manager.ts";
import { recordedRepositoryIdentity } from "../session-rebind.ts";
import { serializeByKey } from "../session-sidecar-store.ts";
import { pathExists } from "../tools/path-utils.ts";
import {
	MANIFEST_FILE,
	MOVE_BUNDLE_FORMAT,
	type MoveManifest,
	readManifest,
	SESSION_BUNDLE_PATH,
	sha256File,
} from "./bundle.ts";
import { assertNewSessionId } from "./copy.ts";
import { MoveMismatchError } from "./finish.ts";
import type { MoveId } from "./ownership.ts";

export interface ExportSessionForkOptions {
	readonly sessionFile: string;
	readonly moveId: MoveId;
	/** The fork's session id, a plain id the source never had. */
	readonly forkSessionId: string;
	readonly bundleDir: string;
}

/**
 * Work that waits or runs belongs to the original: queued input would be sent on both devices, and an approval mode is
 * given for one session. An active goal and an extension's state are files under the original's id and are not bundled.
 */
const staysWithTheOriginal = (entry: FileEntry): boolean =>
	entry.type === "custom" && (entry.customType === PENDING_INPUT_TRANSITION || entry.customType === "permission_mode");

/**
 * Writes the fork's bundle and hands its folder to `read` before another export or a finish of this move may change it.
 * Asked again for the same move and id, it answers the bundle already written: the receiver lands one session per move.
 */
export function exportSessionForkAndRead<T>(
	options: ExportSessionForkOptions,
	read: (bundleDir: string) => Promise<T>,
): Promise<{ readonly manifest: MoveManifest; readonly read: T }> {
	return serializeByKey(forkKey(options.bundleDir), async () => {
		const manifest = (await keptFork(options)) ?? (await writeForkBundle(options));
		return { manifest, read: await read(options.bundleDir) };
	});
}

/** The receiver has answered: the bundle goes. The bundle of another move or session is refused and kept. */
export function discardSessionFork(options: Omit<ExportSessionForkOptions, "sessionFile">): Promise<void> {
	return serializeByKey(forkKey(options.bundleDir), async () => {
		if ((await keptFork(options)) !== undefined) await rm(options.bundleDir, { recursive: true, force: true });
	});
}

const forkKey = (bundleDir: string): string => `session-fork:${bundleDir}`;

async function keptFork(options: Omit<ExportSessionForkOptions, "sessionFile">): Promise<MoveManifest | undefined> {
	if (!(await pathExists(options.bundleDir))) return undefined;
	const kept = await readManifest(options.bundleDir);
	if (kept.moveId !== options.moveId) throw new MoveMismatchError(options.moveId, kept.moveId, "the kept bundle");
	if (kept.sessionId !== options.forkSessionId)
		throw new MoveMismatchError(options.moveId, `${kept.moveId} (session ${kept.sessionId})`, "the kept bundle");
	return kept;
}

async function writeForkBundle(options: ExportSessionForkOptions): Promise<MoveManifest> {
	const { sessionFile, moveId, forkSessionId, bundleDir } = options;
	const entries = await loadEntriesFromFileAsync(sessionFile);
	const header = entries.find((entry): entry is SessionHeader => entry.type === "session");
	if (header === undefined) throw new Error(`There is no session at ${sessionFile}.`);
	assertNewSessionId(entries, forkSessionId);
	const timestamp = new Date().toISOString();
	// The original's path means nothing on the other device, so the fork names no parent file.
	const { parentSession: _parentSession, ...kept } = header;
	const staging = `${bundleDir}.partial-${process.pid}`;
	await rm(staging, { recursive: true, force: true });
	try {
		const session = join(staging, SESSION_BUNDLE_PATH);
		await mkdir(dirname(session), { recursive: true });
		const lines = [{ ...kept, id: forkSessionId, timestamp }, ...conversation(entries)];
		await writeFile(session, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		const manifest: MoveManifest = {
			format: MOVE_BUNDLE_FORMAT,
			moveId,
			sessionId: forkSessionId,
			sessionFileName: `${timestamp.replace(/[:.]/g, "-")}_${forkSessionId}.jsonl`,
			sourceCwd: header.cwd,
			repository: recordedRepositoryIdentity(entries),
			session: { path: SESSION_BUNDLE_PATH, sha256: await sha256File(session) },
			sidecars: [],
			droppedUserMessages: [],
			payloads: [],
		};
		await writeFile(join(staging, MANIFEST_FILE), `${JSON.stringify(manifest, null, 1)}\n`);
		await rename(staging, bundleDir);
		return manifest;
	} catch (error) {
		await rm(staging, { recursive: true, force: true });
		throw error;
	}
}

/**
 * Every entry but the header and what stays with the original; an entry behind a left one follows the one before it, and
 * a compaction that kept the conversation from a left one on keeps it from the next one on its branch.
 *
 * A session opens where its last entry is. When that one stays behind, and the person had gone back to an earlier point
 * before it, the last entry left would open the branch they had gone from: a marker holds their place then.
 */
function conversation(entries: readonly FileEntry[]): FileEntry[] {
	const parentOfLeft = new Map<string, string | null>();
	const originals = new Map(
		entries.flatMap((entry) => (entry.type === "session" ? [] : [[entry.id, entry] as const])),
	);
	const firstKept = (compaction: CompactionEntry): string => {
		// Without any entry left between them the compaction kept nothing: it names itself, as the engine writes it.
		let next = compaction.id;
		for (let at = compaction.parentId; at !== null && at !== compaction.firstKeptEntryId;) {
			if (!parentOfLeft.has(at)) next = at;
			at = originals.get(at)?.parentId ?? null;
		}
		return next;
	};
	const kept: SessionEntry[] = [];
	for (const entry of entries) {
		if (entry.type === "session") continue;
		let parentId = entry.parentId;
		while (parentId !== null && parentOfLeft.has(parentId)) parentId = parentOfLeft.get(parentId) ?? null;
		if (staysWithTheOriginal(entry)) parentOfLeft.set(entry.id, parentId);
		else if (entry.type === "compaction" && parentOfLeft.has(entry.firstKeptEntryId))
			kept.push({ ...entry, parentId, firstKeptEntryId: firstKept(entry) });
		else kept.push(parentId === entry.parentId ? entry : { ...entry, parentId });
	}
	const last = entries.at(-1);
	const place = last === undefined || last.type === "session" ? undefined : parentOfLeft.get(last.id);
	if (place !== undefined && place !== (kept.at(-1)?.id ?? null)) {
		const marker = {
			customType: "session_fork",
			id: randomUUID(),
			parentId: place,
			timestamp: new Date().toISOString(),
		};
		kept.push({ type: "custom", ...marker });
	}
	return kept;
}
