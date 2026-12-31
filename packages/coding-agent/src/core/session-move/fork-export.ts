/**
 * Exports a fork of a session for another device (senpi#7457): a move bundle that holds the conversation so far under a
 * new session id. The original is only read, open or not: no lock, no entry and no file beside it, also when the export
 * fails. The receiver imports the bundle as it imports a moved session.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CLIENT_ADMISSION_ENTRY } from "../client-message-identity.ts";
import { PENDING_INPUT_TRANSITION } from "../pending-input-store.ts";
import {
	type CompactionEntry,
	type FileEntry,
	loadEntriesFromFileAsync,
	type SessionEntry,
	type SessionHeader,
} from "../session-manager.ts";
import { recordedRepositoryIdentity } from "../session-rebind.ts";
import { serializeByKey, writeAtomic } from "../session-sidecar-store.ts";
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
	/** The folder that says which session a kept fork came from, and since when it is kept. */
	readonly recordsDir: string;
}

/**
 * Work that waits or runs belongs to the original: queued input would be sent on both devices, and an approval mode is
 * given for one session. The receipts of a client's messages name the original's id, and hold the text of the waiting
 * ones. An active goal and an extension's state are files under the original's id and are not bundled.
 */
const staysWithTheOriginal = (entry: FileEntry): boolean =>
	entry.type === "custom" &&
	(entry.customType === PENDING_INPUT_TRANSITION ||
		entry.customType === CLIENT_ADMISSION_ENTRY ||
		entry.customType === "permission_mode");

/** A receiver answers within minutes. One that never does leaves a whole conversation here, so it goes after a week. */
const FORK_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

interface ForkRecord {
	readonly sessionFile: string;
	readonly forkSessionId: string;
	readonly exportedAt: string;
}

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
		await rm(recordFile(options), { force: true });
	});
}

/**
 * Removes the forks nobody finished within a week, and what a host that died while writing one left. A damaged record
 * keeps nothing else from going, and goes itself once its file is a week old; the bundle beside it then stays, since
 * nothing says any more that it is a fork's.
 */
export async function discardOldForks(outgoing: string, recordsDir: string, now = Date.now()): Promise<void> {
	for (const name of (await namesIn(recordsDir)).filter((name) => !name.startsWith("."))) {
		const bundleDir = join(outgoing, basename(name, ".json"));
		await serializeByKey(forkKey(bundleDir), async () => {
			const file = join(recordsDir, name);
			if (!(await pathExists(file))) return;
			const record = await readRecord(file);
			const since = record === undefined ? (await stat(file)).mtimeMs : Date.parse(record.exportedAt);
			if (now - since < FORK_KEPT_MS) return;
			for (const left of await namesIn(outgoing))
				if (left.startsWith(`${basename(bundleDir)}${PARTIAL}`))
					await rm(join(outgoing, left), { recursive: true });
			const kept = (await pathExists(bundleDir)) ? await readManifest(bundleDir) : undefined;
			if (kept !== undefined && kept.sessionId === record?.forkSessionId) await rm(bundleDir, { recursive: true });
			await rm(join(recordsDir, name), { force: true });
		});
	}
}

const PARTIAL = ".partial-";
const recordFile = (of: Pick<ExportSessionForkOptions, "recordsDir" | "moveId">): string =>
	join(of.recordsDir, `${of.moveId}.json`);

async function namesIn(folder: string): Promise<string[]> {
	return (await pathExists(folder)) ? readdir(folder) : [];
}

/** Nothing for a record that is missing or damaged: it only helps to tidy up, so it must never stop an export. */
async function readRecord(file: string): Promise<ForkRecord | undefined> {
	if (!(await pathExists(file))) return undefined;
	try {
		const value: unknown = JSON.parse(await readFile(file, "utf8"));
		return isForkRecord(value) ? value : undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function isForkRecord(value: unknown): value is ForkRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		"sessionFile" in value &&
		typeof value.sessionFile === "string" &&
		"forkSessionId" in value &&
		typeof value.forkSessionId === "string" &&
		"exportedAt" in value &&
		typeof value.exportedAt === "string" &&
		Number.isFinite(Date.parse(value.exportedAt))
	);
}

const forkKey = (bundleDir: string): string => `session-fork:${bundleDir}`;

async function keptFork(
	options: Omit<ExportSessionForkOptions, "sessionFile"> & { readonly sessionFile?: string },
): Promise<MoveManifest | undefined> {
	if (!(await pathExists(options.bundleDir))) return undefined;
	const kept = await readManifest(options.bundleDir);
	if (kept.moveId !== options.moveId) throw new MoveMismatchError(options.moveId, kept.moveId, "the kept bundle");
	if (kept.sessionId !== options.forkSessionId)
		throw new MoveMismatchError(options.moveId, `${kept.moveId} (session ${kept.sessionId})`, "the kept bundle");
	const from = (await readRecord(recordFile(options)))?.sessionFile;
	if (options.sessionFile !== undefined && from !== undefined && from !== options.sessionFile)
		throw new MoveMismatchError(options.moveId, `${kept.moveId} (from ${from})`, "the kept bundle");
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
	const record: ForkRecord = { sessionFile, forkSessionId, exportedAt: timestamp };
	await mkdir(options.recordsDir, { recursive: true });
	await writeAtomic(recordFile(options), JSON.stringify(record), "fork");
	const staging = `${bundleDir}${PARTIAL}${process.pid}`;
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
