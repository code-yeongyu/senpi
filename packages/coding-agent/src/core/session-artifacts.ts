import { rm } from "node:fs/promises";

/**
 * The directory beside a session file that holds senpi-codemode's eval logs and managed environments
 * (`resolveSessionArtifactsDir` in `packages/senpi-codemode/src/output/output-meta.ts`) and the memory
 * reports. The naming must match codemode's, so removing a session also removes its output (senpi#3508).
 */
export function sessionArtifactsDir(sessionFile: string): string {
	return `${sessionFile.endsWith(".jsonl") ? sessionFile.slice(0, -".jsonl".length) : sessionFile}-artifacts`;
}

/** Removes a session's artifacts directory; returns the leftover directory and the reason when it cannot. */
export async function removeSessionArtifacts(sessionFile: string): Promise<string | undefined> {
	const dir = sessionArtifactsDir(sessionFile);
	try {
		await rm(dir, { recursive: true, force: true });
		return undefined;
	} catch (cause) {
		return `${dir}: ${cause instanceof Error ? cause.message : String(cause)}`;
	}
}
