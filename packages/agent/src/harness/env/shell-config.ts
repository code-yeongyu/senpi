import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { ExecutionError, err, ok, type Result } from "../types.ts";
import {
	type BundledShellResult,
	explicitWindowsShell,
	gitBashCandidates,
	mayHaveWslDistribution,
	noBashShellMessage,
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
	const result =
		process.platform === "win32"
			? await runCommand("where", ["bash.exe"], 5000)
			: await runCommand("which", ["bash"], 5000);
	if (result.status !== 0 || !result.stdout) return null;
	const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
	return firstMatch && (await pathExists(firstMatch)) ? firstMatch : null;
}

interface ShellConfig {
	shell: string;
	args: string[];
	commandTransport?: "argv" | "stdin";
}

/** Finds the bundled Windows shell. The package that depends on the shell packages supplies it with their pin. */
export type BundledShellLocator = () => BundledShellResult;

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

function isLegacyWslBashPath(path: string): boolean {
	const normalized = path.replace(/\//g, "\\").toLowerCase();
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

function getBashShellConfig(shell: string): ShellConfig {
	return isLegacyWslBashPath(shell) ? { shell, args: ["-s"], commandTransport: "stdin" } : { shell, args: ["-c"] };
}

export async function getShellConfig(
	runCommand: RunCommand,
	customShellPath?: string,
	pathExists = defaultPathExists,
	locateBundled = noBundledShell,
): Promise<Result<ShellConfig, ExecutionError>> {
	if (customShellPath) {
		if (await pathExists(customShellPath)) {
			return ok(getBashShellConfig(customShellPath));
		}
		return err(new ExecutionError("shell_unavailable", `Custom shell path not found: ${customShellPath}`));
	}
	if (process.platform === "win32") {
		const explicit = explicitWindowsShell(process.env, locateBundled);
		if (explicit) {
			return "bash" in explicit
				? ok(getBashShellConfig(explicit.bash))
				: err(new ExecutionError("shell_unavailable", explicit.failure));
		}
		const candidates = gitBashCandidates(process.env);
		for (const candidate of candidates) {
			if (await pathExists(candidate)) {
				return ok(getBashShellConfig(candidate));
			}
		}
		const bashOnPath = await findBashOnPath(pathExists, runCommand);
		const installed = bashOnPath ? getBashShellConfig(bashOnPath) : undefined;
		// Only the WSL launcher reads its command from stdin. It is installed without a distribution too (senpi#9497).
		if (installed && installed.commandTransport !== "stdin") return ok(installed);
		const bundled = locateBundled();
		if (installed && (bundled.kind !== "found" || mayHaveWslDistribution())) return ok(installed);
		if (bundled.kind === "found") return ok(getBashShellConfig(bundled.bash));
		return err(new ExecutionError("shell_unavailable", noBashShellMessage({ gitBashSearched: candidates, bundled })));
	}

	if (await pathExists("/bin/bash")) {
		return ok(getBashShellConfig("/bin/bash"));
	}
	const bashOnPath = await findBashOnPath(pathExists, runCommand);
	if (bashOnPath) {
		return ok(getBashShellConfig(bashOnPath));
	}
	return ok({ shell: "sh", args: ["-c"] });
}
