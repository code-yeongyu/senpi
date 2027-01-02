import { mkdirSync, readFileSync } from "node:fs";
import { readFile, readlink, realpath, rename, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { lockStoreSync } from "./file-lock.ts";
import { writeAtomic } from "./session-sidecar-store.ts";
import { resolvePath } from "../utils/paths.ts";
import { stripBom } from "../utils/text.ts";
import { learnMainCheckoutKey } from "./linked-worktree-checkout.ts";
import { fsErrorCode } from "./tools/fs-error-code.ts";
import { projectTrustKey, recordTrustStoreWrites } from "./trust-store-write-log.ts";
import { holdTrustStoreLockInRealm, inTrustStoreWriteTurn } from "./trust-store-writers.ts";

export { hasTrustRequiringProjectResources, projectAgentsSkillDirs } from "./trust-requiring-resources.ts";

export type ProjectTrustDecision = boolean | null;

export interface ProjectTrustStoreEntry {
	path: string;
	decision: boolean;
}

/** The nearest entry at or above a folder; `decision: null` is an explicit "no decision, none inherited" entry. */
export interface ProjectTrustNearestEntry {
	path: string;
	decision: ProjectTrustDecision;
}

export interface ProjectTrustUpdate {
	path: string;
	/** `null` removes the folder's entry; `"no_inherit"` saves an explicit `null` for it (see `findNearestTrustEntry`). */
	decision: ProjectTrustDecision | "no_inherit";
}

export interface ProjectTrustOption {
	label: string;
	trusted: boolean;
	updates: ProjectTrustUpdate[];
	savedPath?: string;
}

type TrustFile = Record<string, boolean | null | undefined>;

/**
 * The nearest entry at or above `cwd`. An explicit `null` saved for a folder (`set_project_trust`'s `no_inherit`) is an
 * entry as well: it holds no decision, and the walk stops there, so neither a folder above it nor, for a linked
 * worktree, the main checkout decides for it. Readers older than that skip a `null` and keep walking: they inherit as
 * before, and never fail on it.
 */
function findNearestTrustEntry(
	data: Readonly<TrustFile>,
	cwd: string,
	mainCheckoutOf?: (key: string) => string | undefined,
): ProjectTrustNearestEntry | null {
	const key = projectTrustKey(cwd);
	return nearestTrustEntryAt(data, key) ?? inherited(data, mainCheckoutOf?.(key));
}

/** `findNearestTrustEntry` from a folder already keyed as the store keys it (`projectTrustKey`). */
function nearestTrustEntryAt(data: Readonly<TrustFile>, key: string): ProjectTrustNearestEntry | null {
	let currentDir = key;
	while (true) {
		const value = data[currentDir];
		if (value === true || value === false || value === null) {
			return { path: currentDir, decision: value };
		}

		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) {
			return null;
		}
		currentDir = parentDir;
	}
}

/** What a linked worktree without an entry of its own takes from its main checkout. */
function inherited(data: Readonly<TrustFile>, mainKey: string | undefined): ProjectTrustNearestEntry | null {
	return mainKey === undefined ? null : nearestTrustEntryAt(data, mainKey);
}

export function getProjectTrustParentPath(cwd: string): string | undefined {
	const trustPath = projectTrustKey(cwd);
	const parentDir = dirname(trustPath);
	return parentDir === trustPath ? undefined : parentDir;
}

export function getProjectTrustOptions(cwd: string, options?: { includeSessionOnly?: boolean }): ProjectTrustOption[] {
	const trustPath = projectTrustKey(cwd);
	const trustOptions: ProjectTrustOption[] = [
		{ label: "Trust", trusted: true, updates: [{ path: trustPath, decision: true }], savedPath: trustPath },
	];
	const parentPath = getProjectTrustParentPath(cwd);
	if (parentPath !== undefined) {
		trustOptions.push({
			label: `Trust parent folder (${parentPath})`,
			trusted: true,
			updates: [
				{ path: parentPath, decision: true },
				{ path: trustPath, decision: null },
			],
			savedPath: parentPath,
		});
	}
	if (options?.includeSessionOnly) {
		trustOptions.push({ label: "Trust (this session only)", trusted: true, updates: [] });
	}
	trustOptions.push({
		label: "Do not trust",
		trusted: false,
		updates: [{ path: trustPath, decision: false }],
		savedPath: trustPath,
	});
	if (options?.includeSessionOnly) {
		trustOptions.push({ label: "Do not trust (this session only)", trusted: false, updates: [] });
	}
	return trustOptions;
}

/**
 * `set_project_trust`'s `no_inherit`: no decision for the folder, and none inherited from a folder above it or, for a
 * linked worktree, from its main checkout, so the folder is decided as if nothing were saved (a session that may
 * ask asks, any other opens it untrusted). `/trust` never offers it.
 */
export function getProjectTrustNoInheritOption(cwd: string): ProjectTrustOption {
	const trustPath = projectTrustKey(cwd);
	return {
		label: "No decision, and none inherited",
		trusted: false,
		updates: [{ path: trustPath, decision: "no_inherit" }],
		savedPath: trustPath,
	};
}

function readTrustFile(path: string): string | undefined {
	try {
		return readFileSync(path, "utf-8");
	} catch (error) {
		return absentAsUndefined(error);
	}
}

const MAX_CACHED_TRUST_CHARS = 256 * 1024;
let lastDecoded: { readonly path: string; readonly text: string; readonly data: Readonly<TrustFile> } | undefined;

// RPC constructs a new store per observation. Share only the last validated table across readers.
// Every lookup still reads the file and resolves the current workspace, which may be a retargeted link.
function decodeTrustFile(path: string, text: string): Readonly<TrustFile> {
	if (lastDecoded?.path === path && lastDecoded.text === text) return lastDecoded.data;
	const data = parseTrustFile(path, text);
	lastDecoded = text.length <= MAX_CACHED_TRUST_CHARS ? { path, text, data } : undefined;
	return data;
}

function parseTrustFile(path: string, text: string): TrustFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(text));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Failed to read trust store ${path}: ${message}`);
	}

	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error(`Invalid trust store ${path}: expected an object`);
	}

	const data: TrustFile = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (value !== true && value !== false && value !== null) {
			throw new Error(`Invalid trust store ${path}: value for ${JSON.stringify(key)} must be true, false, or null`);
		}
		data[key] = value;
	}
	return data;
}

// Renaming over trust.json itself would sever a user-managed symlink and leave its target trusted.
// On the first write a link can exist before its target does. A cycle rejects with ELOOP.
async function trustWriteTarget(path: string): Promise<string> {
	const target = await realpath(path).catch(absentAsUndefined);
	if (target !== undefined) return target;
	const link = await readlink(path).catch(absentAsUndefined);
	if (link === undefined) return path;
	if (link.endsWith("/") || link.endsWith(sep)) throw new Error("Trust store link targets a directory");
	// Resolve the parent on disk before joining the missing leaf. Normalizing ".." first
	// loses the parent of a directory link in either the agent path or the link itself.
	const pointed = isAbsolute(link) ? link : `${dirname(path)}${sep}${link}`;
	const parent = await realpath(dirname(pointed));
	return trustWriteTarget(join(parent, basename(pointed)));
}

function writeTrustFile(path: string, data: TrustFile): Promise<void> {
	const sorted: TrustFile = {};
	for (const key of Object.keys(data).sort()) {
		const value = data[key];
		if (value === true || value === false || value === null) {
			sorted[key] = value;
		}
	}
	// Readers can open either generation while a writer holds the lock. Publish only a complete snapshot.
	return writeAtomic(path, `${JSON.stringify(sorted, null, 2)}\n`, "trust");
}

function acquireTrustLockSync(path: string): () => void {
	// The agent directory can be the RPC key root. Create it privately even under a permissive umask.
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return lockStoreSync(dir, { realpath: false, lockfilePath: `${path}.lock` });
}

function absentAsUndefined(error: unknown): undefined {
	if (fsErrorCode(error) === "ENOENT") return undefined;
	throw error;
}

/** Serialize writers across copies and processes. A contending writer yields the loop between attempts. */
function withTrustFileWriteLock(path: string, write: () => Promise<void>): Promise<void> {
	return inTrustStoreWriteTurn(path, async () => {
		const maxAttempts = 10;
		for (let attempt = 1; ; attempt++) {
			let release: () => void;
			try {
				release = acquireTrustLockSync(path);
			} catch (error) {
				if (fsErrorCode(error) !== "ELOCKED" || attempt === maxAttempts) throw error;
				await delay(20);
				continue;
			}
			// Older engine copies still consult this registry before reading in the same process.
			const releaseHold = holdTrustStoreLockInRealm(path);
			try {
				return await write();
			} finally {
				releaseHold();
				release();
			}
		}
	});
}

export class ProjectTrustStore {
	private trustPath: string;
	/** Counts the writes made through `setMany`, by any process; bumped under the store lock. */
	private generationPath: string;

	constructor(agentDir: string) {
		this.trustPath = join(resolvePath(agentDir), "trust.json");
		this.generationPath = `${this.trustPath}.generation`;
	}

	/**
	 * Changes on every write made through `setMany` by an engine that has this generation file, in any process or
	 * engine copy: each such write bumps it under the store lock before it writes `trust.json`, so a value read
	 * before the write never equals one read after it. Any other writer (an older engine sharing the agent
	 * directory, another program editing `trust.json`) is observable through its file metadata. Include the
	 * file identity so a replacement with the same size and timestamp invalidates a pre-publication read.
	 */
	async revision(): Promise<string> {
		const stats = await stat(this.trustPath, { bigint: true }).catch(absentAsUndefined);
		return `${await this.readGeneration()}:${stats === undefined ? "absent" : `${stats.dev}:${stats.ino}:${stats.ctimeNs}:${stats.mtimeNs}:${stats.size}`}`;
	}

	private async readGeneration(): Promise<number> {
		const text = await readFile(this.generationPath, "utf-8").catch(absentAsUndefined);
		if (text === undefined) return 0;
		const generation = Number.parseInt(text, 10);
		return Number.isSafeInteger(generation) && generation >= 0 ? generation : 0;
	}

	/**
	 * The entry that decides for `key` (a `projectTrustKey`): the nearest one at or above it, else, in a linked worktree,
	 * its main checkout's. With the revision it was read at, read without blocking and without the store lock. A read is kept
	 * only when the revision did not move across it and the file parses, so a write in progress (by any process) is read
	 * again, never half done. Rejects when the store stays unreadable. `entry` is `null` when nothing is saved.
	 */
	async readNearestEntry(
		key: string,
	): Promise<{ readonly revision: string; readonly entry: ProjectTrustNearestEntry | null }> {
		const maxAttempts = 10;
		for (let attempt = 1; ; attempt++) {
			const before = await this.revision();
			const text = await readFile(this.trustPath, "utf-8").catch(absentAsUndefined);
			const revision = await this.revision();
			let failure: unknown = new Error(`Trust store ${this.trustPath} kept changing while it was read`);
			if (revision === before) {
				try {
					if (text === undefined) return { revision, entry: null };
					const data = decodeTrustFile(this.trustPath, text);
					return {
						revision,
						entry: nearestTrustEntryAt(data, key) ?? inherited(data, await learnMainCheckoutKey(key)),
					};
				} catch (error) {
					failure = error;
				}
			}
			if (attempt === maxAttempts) throw failure;
			await delay(20);
		}
	}

	get(cwd: string): ProjectTrustDecision {
		return this.getNearestEntry(cwd)?.decision ?? null;
	}

	/** The nearest saved decision at or above `cwd`; `null` also when the nearest entry holds no decision. */
	getEntry(cwd: string): ProjectTrustStoreEntry | null {
		const entry = this.getNearestEntry(cwd);
		return entry === null || entry.decision === null ? null : { path: entry.path, decision: entry.decision };
	}

	/** The nearest entry at or above `cwd`, else, given `mainCheckoutOf`, the one of the main checkout it names. */
	getNearestEntry(cwd: string, mainCheckoutOf?: (key: string) => string | undefined): ProjectTrustNearestEntry | null {
		const text = readTrustFile(this.trustPath);
		return text === undefined
			? null
			: findNearestTrustEntry(decodeTrustFile(this.trustPath, text), cwd, mainCheckoutOf);
	}

	async set(cwd: string, decision: ProjectTrustDecision): Promise<void> {
		await this.setMany([{ path: cwd, decision }]);
	}

	async setMany(decisions: ProjectTrustUpdate[]): Promise<void> {
		await withTrustFileWriteLock(this.trustPath, async () => {
			const target = await trustWriteTarget(this.trustPath);
			// Keep pending edits private even if publication fails.
			const text = readTrustFile(target);
			const data: TrustFile = text === undefined ? {} : parseTrustFile(target, text);
			for (const { path, decision } of decisions) {
				const key = projectTrustKey(path);
				if (decision === null) {
					delete data[key];
				} else {
					data[key] = decision === "no_inherit" ? null : decision;
				}
			}
			// Bumped first and replaced whole: a failed bump saves nothing, and a reader never sees a half-written count.
			const nextGeneration = `${this.generationPath}.next`;
			await writeFile(nextGeneration, `${(await this.readGeneration()) + 1}\n`, "utf-8");
			await rename(nextGeneration, this.generationPath);
			await writeTrustFile(target, data);
			recordTrustStoreWrites(decisions.map(({ path, decision }) => ({ key: projectTrustKey(path), decision })));
		});
	}
}

/**
 * What is saved for a folder: a decision, `"no_inherit"` for the explicit no-decision entry
 * (`set_project_trust`'s `no_inherit`), or `null` when nothing is saved. The two undecided values stay
 * apart because only `null` may be filled in by an answer the process kept without saving it.
 */
export type SavedProjectTrust = boolean | "no_inherit" | null;

export function savedTrustOf(entry: ProjectTrustNearestEntry | null): SavedProjectTrust {
	return entry === null ? null : (entry.decision ?? "no_inherit");
}

/**
 * What is saved for `cwd`: the store's own entry (the folder or the nearest folder above it), and only
 * when it has none and `cwd` is inside a linked git worktree, the main checkout's entry for the
 * matching folder. An entry saved for the worktree or above it always wins, including the explicit
 * no-decision entry, which leaves the folder undecided.
 */
export async function getSavedProjectTrustState(store: ProjectTrustStore, cwd: string): Promise<SavedProjectTrust> {
	const own = store.getNearestEntry(cwd);
	if (own !== null) return savedTrustOf(own);
	const mainKey = await learnMainCheckoutKey(cwd);
	return mainKey === undefined ? null : savedTrustOf(store.getNearestEntry(mainKey));
}

/** `getSavedProjectTrustState` for a folder already keyed (`projectTrustKey`), read without blocking. */
export async function readSavedProjectTrust(store: ProjectTrustStore, key: string): Promise<SavedProjectTrust> {
	return savedTrustOf((await store.readNearestEntry(key)).entry);
}

/** The saved decision for `cwd` (`getSavedProjectTrustState`), with both undecided values as `null`. */
export async function getSavedProjectTrust(store: ProjectTrustStore, cwd: string): Promise<ProjectTrustDecision> {
	const saved = await getSavedProjectTrustState(store, cwd);
	return saved === "no_inherit" ? null : saved;
}
