import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { ExecutionError, err, ok, type Result } from "../types.ts";
import {
	asksForSystemShell,
	type BashShellConfig,
	type BundledShellResult,
	chooseBashMatch,
	explicitWindowsShell,
	getBashShellConfig,
	getBundledShellConfig,
	gitBashCandidates,
	mayHaveWslDistribution,
	noBashShellMessage,
	readWindowsShellMode,
	SYSTEM_SHELL,
	shellLookupEnv,
	wslLauncherFailureHint,
} from "./windows-bash.ts";

type RunCommand = (
	command: string,
	args: string[],
	timeoutMs: number,
) => Promise<{ stdout: string; status: number | null }>;

async function defaultPathExists(path: string): Promise<boolean> {
	try {
		await access(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function findBashOnPath(pathExists: typeof defaultPathExists, runCommand: RunCommand): Promise<string | null> {
	const windows = process.platform === "win32";
	const result = windows ? await runCommand("where", ["bash.exe"], 5000) : await runCommand("which", ["bash"], 5000);
	if (result.status !== 0 || !result.stdout) return null;
	const matches = result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (!windows) return matches[0] && (await pathExists(matches[0])) ? matches[0] : null;
	const existing: string[] = [];
	for (const match of matches) {
		if (await pathExists(match)) existing.push(match);
	}
	return chooseBashMatch(existing);
}

/** Finds the bundled Windows shell. The package that depends on the shell packages supplies it with their pin. */
export type BundledShellLocator = () => BundledShellResult | Promise<BundledShellResult>;

const noBundledShell: BundledShellLocator = () => ({ kind: "missing", searched: [] });

export function getShellEnv(
	baseEnv?: NodeJS.ProcessEnv,
	extraEnv?: Record<string, string>,
	inheritEnv = true,
): NodeJS.ProcessEnv {
	if (!inheritEnv) return { ...extraEnv };
	return {
		...process.env,
		...baseEnv,
		...extraEnv,
	};
}

export async function getShellConfig(
	runCommand: RunCommand,
	customShellPath?: string,
	pathExists = defaultPathExists,
	locateBundled = noBundledShell,
): Promise<Result<BashShellConfig, ExecutionError>> {
	if (customShellPath && customShellPath !== SYSTEM_SHELL) {
		if (await pathExists(customShellPath)) {
			return ok(getBashShellConfig(customShellPath));
		}
		return err(new ExecutionError("shell_unavailable", `Custom shell path not found: ${customShellPath}`));
	}
	if (process.platform === "win32") {
		const env = shellLookupEnv(customShellPath, process.env);
		const explicit = await explicitWindowsShell(env, locateBundled);
		if (explicit) {
			return "bash" in explicit
				? ok(getBundledShellConfig(explicit.bash))
				: err(new ExecutionError("shell_unavailable", explicit.failure));
		}
		// omp's order: its own shell runs, and a bash of this machine is the way out when that shell cannot (senpi#10005).
		const first = readWindowsShellMode(env) === "auto" ? await locateBundled() : undefined;
		if (first?.kind === "found") return ok(getBundledShellConfig(first.bash));
		const candidates = gitBashCandidates(env);
		for (const candidate of candidates) {
			if (await pathExists(candidate)) {
				return ok(getBashShellConfig(candidate));
			}
		}
		const bashOnPath = await findBashOnPath(pathExists, runCommand);
		const installed = bashOnPath ? getBashShellConfig(bashOnPath) : undefined;
		// Only the WSL launcher reads its command from stdin. It is installed without a distribution too (senpi#9497).
		if (installed && installed.commandTransport !== "stdin") return ok(installed);
		const bundled = first ?? (await locateBundled());
		// A WSL launcher known to have no distribution counts as no shell, so a corrupt bundle reaches its recovery message.
		if (installed && mayHaveWslDistribution()) {
			return ok(bundled.kind === "found" ? { ...installed, failureHint: wslLauncherFailureHint() } : installed);
		}
		if (bundled.kind === "found") return ok(getBundledShellConfig(bundled.bash));
		return err(new ExecutionError("shell_unavailable", noBashShellMessage({ gitBashSearched: candidates, bundled })));
	}

	const own = asksForSystemShell(customShellPath, process.env) ? undefined : await locateBundled();
	if (own?.kind === "found") return ok(getBundledShellConfig(own.bash));
	if (await pathExists("/bin/bash")) {
		return ok(getBashShellConfig("/bin/bash"));
	}
	const bashOnPath = await findBashOnPath(pathExists, runCommand);
	if (bashOnPath) {
		return ok(getBashShellConfig(bashOnPath));
	}
	return ok({ shell: "sh", args: ["-c"] });
}
