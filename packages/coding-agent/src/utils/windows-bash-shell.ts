import {
	type BundledShellResult,
	explicitWindowsShell,
	getBashShellConfig as getBashInvocation,
	getBundledShellConfig,
	gitBashCandidates,
	mayHaveWslDistribution,
	noBashShellMessage,
	readWindowsShellMode,
	wslLauncherFailureHint,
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

export async function resolveWindowsBashShell(
	env: NodeJS.ProcessEnv,
	exists: (path: string) => boolean,
	findOnPath: (name: string) => string | null,
	caller: ShellCaller,
	locateBundled: () => Promise<BundledShellResult> = locateBundledWindowsShell,
): Promise<ShellConfig> {
	const explicit = await explicitWindowsShell(env, locateBundled);
	if (explicit) {
		if ("failure" in explicit) throw new BundledShellUnavailableError(explicit.failure);
		return { ...getBundledShellConfig(explicit.bash), kind: "bash" };
	}
	// Until a program left with `&` survives its command in the bundled shell, a real bash of this machine comes first (senpi#10133).
	const gitBashSearched = gitBashCandidates(env);
	const path = gitBashSearched.find(exists) ?? findOnPath("bash.exe");
	const installed = path ? getBashShellConfig(path) : undefined;
	// Only the WSL launcher reads its command from stdin. It is installed without a distribution too (senpi#9497).
	if (installed && installed.commandTransport !== "stdin") return installed;
	// A config command written for the platform shell would change meaning under bash, so it moves only when asked to.
	const bundled: BundledShellResult = caller === "config" ? { kind: "missing", searched: [] } : await locateBundled();
	if (bundled.kind === "found" && readWindowsShellMode(env) === "auto")
		return { ...getBundledShellConfig(bundled.bash), kind: "bash" };
	// A WSL launcher known to have no distribution counts as no shell, so a corrupt bundle reaches its recovery message.
	if (installed && (caller === "config" || mayHaveWslDistribution())) {
		// The launcher is kept first, so its failure tells the user the way out when a usable bundle exists.
		return caller !== "config" && bundled.kind === "found"
			? { ...installed, failureHint: wslLauncherFailureHint() }
			: installed;
	}
	if (bundled.kind === "found") return { ...getBundledShellConfig(bundled.bash), kind: "bash" };
	throw new Error(noBashShellMessage({ gitBashSearched, bundled }));
}
