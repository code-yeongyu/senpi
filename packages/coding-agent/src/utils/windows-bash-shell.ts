import {
	type BundledShellResult,
	explicitWindowsShell,
	gitBashCandidates,
	mayHaveWslDistribution,
	noBashShellMessage,
} from "@earendil-works/pi-agent-core/node";
import { locateBundledWindowsShell } from "./bundled-shell.ts";
import type { ShellCaller, ShellConfig } from "./shell.ts";

/** `SENPI_WINDOWS_SHELL` names a shell that cannot be given, so nothing may run instead. */
export class BundledShellUnavailableError extends Error {
	readonly name = "BundledShellUnavailableError";
}

function isLegacyWslBashPath(path: string): boolean {
	const normalized = path.replace(/\//g, "\\").toLowerCase();
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

export function getBashShellConfig(shell: string): ShellConfig {
	return isLegacyWslBashPath(shell)
		? { shell, args: ["-s"], commandTransport: "stdin", kind: "bash" }
		: { shell, args: ["-c"], kind: "bash" };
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
	const path = gitBashSearched.find(exists) ?? findOnPath("bash.exe");
	const installed = path ? getBashShellConfig(path) : undefined;
	// Only the WSL launcher reads its command from stdin. It is installed without a distribution too (senpi#9497).
	if (installed && installed.commandTransport !== "stdin") return installed;
	// A config command written for the platform shell would change meaning under bash, so it moves only when asked to.
	const bundled: BundledShellResult = caller === "config" ? { kind: "missing", searched: [] } : locateBundled();
	if (installed && (bundled.kind !== "found" || mayHaveWslDistribution())) return installed;
	if (bundled.kind === "found") return getBashShellConfig(bundled.bash);
	throw new Error(noBashShellMessage({ gitBashSearched, bundled }));
}
