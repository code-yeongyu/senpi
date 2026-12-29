import { realpath } from "node:fs/promises";
import { getAgentDir } from "../config.ts";
import { knownTrustKeys, learnMainCheckoutKey } from "./linked-worktree-checkout.ts";
import { savedProjectTrusted } from "./project-executable-settings.ts";
import { type ProjectTrustNearestEntry, type SavedProjectTrust, savedTrustOf } from "./trust-manager.ts";
import { trustStoreWriteSequence, trustTouchedSince, writtenSince } from "./trust-store-write-log.ts";
import { resolvePath } from "../utils/paths.ts";

const sessionTrust = new Map<string, () => boolean>();
/** The person's yes for a folder: whether it was given over a saved `no_inherit`, and the store write it was last held against. */
interface RememberedTrust {
	readonly overNoInherit: boolean;
	readonly since: number;
}

const personTrustedFolders = new Map<string, RememberedTrust>();
let launchProjectTrustOverride: boolean | undefined;
let launchApprovalFolder: string | undefined;

/** The real path of each project folder a session was opened in, by the spelling it was opened under. */
const realFolders = new Map<string, string>();

/**
 * Resolves a project folder once for every later question about it, so that a link and the real path are one folder, as
 * in the trust store, and no question touches the disk; the main checkout a linked worktree inherits from is learned with
 * it. Whoever opens a session awaits this first. Returns the key.
 */
export async function learnProjectFolder(cwd: string): Promise<string> {
	const spelled = resolvePath(cwd);
	const real = await realpath(spelled).catch(() => spelled);
	realFolders.set(spelled, real);
	await learnMainCheckoutKey(real);
	return real;
}

function projectFolder(cwd: string): string {
	const spelled = resolvePath(cwd);
	return realFolders.get(spelled) ?? spelled;
}

function folderKey(cwd: string, agentDir: string): string {
	return `${projectFolder(cwd)}\0${resolvePath(agentDir)}`;
}

/**
 * What the process's `--approve` / `--no-approve` says about a folder: a refusal holds for every folder, an approval for
 * the folder the process was started in. Undefined when the flag decides nothing here.
 */
export function launchTrustFor(override: boolean | undefined, startFolder: string, cwd: string): boolean | undefined {
	if (override !== true) return override;
	return projectFolder(cwd) === projectFolder(startFolder) ? true : undefined;
}

/** The process's `--approve` / `--no-approve`, for readers that run outside any session. */
export function setLaunchProjectTrustOverride(value: boolean | undefined, folder?: string): void {
	launchProjectTrustOverride = value;
	launchApprovalFolder = value === true ? folder : undefined;
}

/** True in a process started with `--no-approve`: no saved decision counts in it. */
export function isLaunchTrustRefused(): boolean {
	return launchProjectTrustOverride === false;
}

export function isLaunchApprovedFolder(cwd: string): boolean {
	return launchApprovalFolder !== undefined && projectFolder(cwd) === projectFolder(launchApprovalFolder);
}

/**
 * Records that the person trusts a project folder: a saved yes the opener of a session read, also one a linked worktree
 * inherits from its main checkout, or an answer in the terminal dialog. `overNoInherit` marks "Trust, this session only"
 * given while `no_inherit` was already saved: only such a yes holds beside that entry.
 */
export function markPersonTrustedFolder(cwd: string, agentDir: string, overNoInherit = false): void {
	personTrustedFolders.set(folderKey(cwd, agentDir), { overNoInherit, since: trustStoreWriteSequence() });
}

export function clearPersonTrustedFolder(cwd: string, agentDir: string): void {
	personTrustedFolders.delete(folderKey(cwd, agentDir));
}

/**
 * Whether this process saved something since the yes it remembers that may decide against it: a reader then holds the yes
 * against the store once (`settlePersonTrust`). Reads nothing.
 */
export function isPersonTrustUnsettled(cwd: string, agentDir: string): boolean {
	const remembered = personTrustedFolders.get(folderKey(cwd, agentDir));
	return remembered !== undefined && trustTouchedSince(knownTrustKeys(projectFolder(cwd)), remembered.since);
}

/** The remembered yes while it is known to stand. */
function rememberedTrust(cwd: string, agentDir: string): RememberedTrust | undefined {
	return isPersonTrustUnsettled(cwd, agentDir) ? undefined : personTrustedFolders.get(folderKey(cwd, agentDir));
}

export function isPersonTrustedFolder(cwd: string, agentDir: string): boolean {
	return rememberedTrust(cwd, agentDir) !== undefined;
}

/** Whether what is `saved` for a folder stands against a yes this process remembers. */
function savedAgainst(saved: SavedProjectTrust | undefined, remembered: RememberedTrust | undefined): boolean {
	return saved === false || (saved === "no_inherit" && remembered?.overNoInherit !== true);
}

/**
 * The saved `entry` that decides for the folder was just read or written: a "Do not trust" or `no_inherit` ends the
 * remembered yes, unless the yes was given over that very `no_inherit`; else it stands from here on.
 */
export function settlePersonTrust(cwd: string, agentDir: string, entry: ProjectTrustNearestEntry | null): void {
	const key = folderKey(cwd, agentDir);
	const remembered = personTrustedFolders.get(key);
	if (remembered === undefined) return;
	const newer = entry !== null && entry.decision !== true && writtenSince(entry.path, remembered.since);
	if (newer || savedAgainst(savedTrustOf(entry), remembered)) personTrustedFolders.delete(key);
	else personTrustedFolders.set(key, { ...remembered, since: trustStoreWriteSequence() });
}

/**
 * The one answer to "did the person trust this folder?". This run's flag decides first; then what is `saved` for the
 * folder (`undefined`: not known); then the yes this process remembers. Only `--approve` stands over a saved
 * "Do not trust" or `no_inherit`. It changes nothing: `saved` may be what a session learned a while ago.
 */
export function personTrustsFolder(cwd: string, agentDir: string, saved: SavedProjectTrust | undefined): boolean {
	if (isLaunchTrustRefused()) return false;
	if (isLaunchApprovedFolder(cwd)) return true;
	const remembered = rememberedTrust(cwd, agentDir);
	return !savedAgainst(saved, remembered) && (saved === true || remembered !== undefined);
}

/** A session's decided-trust reader, looked up by session id; returns the unregister function. */
export function registerSessionProjectTrust(sessionId: string, read: () => boolean): () => void {
	sessionTrust.set(sessionId, read);
	return () => {
		if (sessionTrust.get(sessionId) === read) sessionTrust.delete(sessionId);
	};
}

export interface ProjectTrustLookup {
	readonly sessionId?: string | undefined;
	readonly cwd: string;
	readonly agentDir?: string | undefined;
}

/**
 * The decided project trust a reader of project content may act on: the session's own decision when the reader runs
 * for a known session; otherwise the launch flag, then the saved decision in that agent dir. Never trusted by default.
 */
export function projectTrustFor(lookup: ProjectTrustLookup): boolean {
	const read = lookup.sessionId === undefined ? undefined : sessionTrust.get(lookup.sessionId);
	if (read !== undefined) return read();
	if (isLaunchTrustRefused()) return false;
	return isLaunchApprovedFolder(lookup.cwd) || savedProjectTrusted(lookup.cwd, lookup.agentDir ?? getAgentDir());
}
