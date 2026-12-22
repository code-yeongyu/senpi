import {
	type BundledShellResult,
	explicitWindowsShell,
	getBashShellConfig as getBashInvocation,
	gitBashCandidates,
	noBashShellMessage,
} from "@earendil-works/pi-agent-core/node";
import { locateBundledWindowsShell } from "./bundled-shell.ts";
import type { ShellCaller, ShellConfig } from "./shell.ts";

/** `SENPI_WINDOWS_SHELL` names a shell that cannot be given, so nothing may run instead. */
export class BundledShellUnavailableError extends Error {
	readonly name = "BundledShellUnavailableError";
}

export function getBashShellConfig(shell: string): ShellConfig {
	return { ...getBashInvocation(shell), kind: "bash" };
}

export function resolveWindowsBashShell(
	env: NodeJS.ProcessEnv,
	exists: (path: string) => boolean,
	findOnPath: (name: string) => string | null,
	caller: ShellCaller,
	locateBundled: () => BundledShellResult = locateBundledWindowsShell,
): ShellConfig {
	const explicit = explicitWindowsShell(env, locateBundled);
	if (explicit) {
		if ("failure" in explicit) throw new BundledShellUnavailableError(explicit.failure);
		return getBashShellConfig(explicit.bash);
	}
	const gitBashSearched = gitBashCandidates(env);
	const installed = gitBashSearched.find(exists) ?? findOnPath("bash.exe");
	if (installed) return getBashShellConfig(installed);
	// A config command written for the platform shell would change meaning under bash, so it moves only when asked to.
	const bundled: BundledShellResult = caller === "config" ? { kind: "missing", searched: [] } : locateBundled();
	if (bundled.kind === "found") return getBashShellConfig(bundled.bash);
	throw new Error(noBashShellMessage({ gitBashSearched, bundled }));
}
