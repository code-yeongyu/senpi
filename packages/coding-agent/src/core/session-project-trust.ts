import { realpath } from "node:fs/promises";
import { getAgentDir } from "../config.ts";
import { savedProjectTrusted } from "./project-executable-settings.ts";
import { resolvePath } from "../utils/paths.ts";

const sessionTrust = new Map<string, () => boolean>();
const personTrustedFolders = new Set<string>();
let launchProjectTrustOverride: boolean | undefined;
let launchApprovalFolder: string | undefined;

/** The real path of each project folder a session was opened in, by the spelling it was opened under. */
const realFolders = new Map<string, string>();

/**
 * Resolves a project folder once for every later question about it, so that a link and the real path are one folder, as
 * in the trust store, and no question touches the disk. Whoever opens a session awaits this first. Returns the key.
 */
export async function learnProjectFolder(cwd: string): Promise<string> {
	const spelled = resolvePath(cwd);
	const real = await realpath(spelled).catch(() => spelled);
	realFolders.set(spelled, real);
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
 * inherits from its main checkout, or the terminal dialog's "Trust, this session only". Readers that build a settings
 * manager of their own find it here and read nothing.
 */
export function markPersonTrustedFolder(cwd: string, agentDir: string): void {
	personTrustedFolders.add(folderKey(cwd, agentDir));
}

export function clearPersonTrustedFolder(cwd: string, agentDir: string): void {
	personTrustedFolders.delete(folderKey(cwd, agentDir));
}

export function isPersonTrustedFolder(cwd: string, agentDir: string): boolean {
	return personTrustedFolders.has(folderKey(cwd, agentDir));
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
