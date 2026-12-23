import { existsSync } from "node:fs";
import { automountTriggerPath, automountTriggerPathSync } from "@code-yeongyu/senpi-machine-ops";
import { stat } from "node:fs/promises";

export interface SessionCwdIssue {
	sessionFile?: string;
	sessionCwd: string;
	fallbackCwd: string;
}

interface SessionCwdSource {
	getCwd(): string;
	getSessionFile(): string | undefined;
}

export function getMissingSessionCwdIssue(
	sessionManager: SessionCwdSource,
	fallbackCwd: string,
): SessionCwdIssue | undefined {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) {
		return undefined;
	}

	const sessionCwd = sessionManager.getCwd();
	if (!sessionCwd || (automountTriggerPathSync(sessionCwd) === undefined && existsSync(sessionCwd))) {
		return undefined;
	}

	return {
		sessionFile,
		sessionCwd,
		fallbackCwd,
	};
}

export function formatMissingSessionCwdError(issue: SessionCwdIssue): string {
	const sessionFile = issue.sessionFile ? `\nSession file: ${issue.sessionFile}` : "";
	return `Stored session working directory does not exist: ${issue.sessionCwd}${sessionFile}\nCurrent working directory: ${issue.fallbackCwd}`;
}

export function formatMissingSessionCwdPrompt(issue: SessionCwdIssue): string {
	return `cwd from session file does not exist\n${issue.sessionCwd}\n\ncontinue in current cwd\n${issue.fallbackCwd}`;
}

export class MissingSessionCwdError extends Error {
	readonly issue: SessionCwdIssue;

	constructor(issue: SessionCwdIssue) {
		super(formatMissingSessionCwdError(issue));
		this.name = "MissingSessionCwdError";
		this.issue = issue;
	}
}

/** A session cwd that exists but is not a folder (a file, a socket): its tools could not run there. */
export interface SessionCwdNotDirectoryIssue {
	sessionFile?: string;
	sessionCwd: string;
}

export class SessionCwdNotDirectoryError extends Error {
	readonly issue: SessionCwdNotDirectoryIssue;

	constructor(issue: SessionCwdNotDirectoryIssue) {
		const sessionFile = issue.sessionFile ? `\nSession file: ${issue.sessionFile}` : "";
		super(`Session working directory is not a directory: ${issue.sessionCwd}${sessionFile}`);
		this.name = "SessionCwdNotDirectoryError";
		this.issue = issue;
	}
}

/** Probe once, asynchronously. Unmounted automount paths must never reach stat (senpi#4565). */
export async function assertSessionCwdExists(sessionManager: SessionCwdSource, fallbackCwd: string): Promise<void> {
	const sessionCwd = sessionManager.getCwd();
	if (!sessionCwd) return;
	const sessionFile = sessionManager.getSessionFile();
	const stats =
		(await automountTriggerPath(sessionCwd)) === undefined
			? await stat(sessionCwd).catch(() => undefined)
			: undefined;
	if (!stats) {
		if (sessionFile) throw new MissingSessionCwdError({ sessionFile, sessionCwd, fallbackCwd });
		return;
	}
	if (!stats.isDirectory())
		throw new SessionCwdNotDirectoryError({ ...(sessionFile ? { sessionFile } : {}), sessionCwd });
}
