import { constants } from "node:fs";
import { readFileSync, statSync } from "node:fs";
import { access } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ExecutionError, err, ok, type Result } from "../types.ts";
import {
	gitBashCandidates,
	locateBundledShell,
	noBashShellMessage,
	readWindowsShellMode,
	type BundledShellResult,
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

type BundledShellLocator = () => BundledShellResult;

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
	locateBundled: BundledShellLocator = locateBundledShellSync,
): Promise<Result<ShellConfig, ExecutionError>> {
	if (customShellPath) {
		if (await pathExists(customShellPath)) {
			return ok(getBashShellConfig(customShellPath));
		}
		return err(new ExecutionError("shell_unavailable", `Custom shell path not found: ${customShellPath}`));
	}
	if (process.platform === "win32") {
		const gitBashOverride = process.env.SENPI_GIT_BASH_PATH;
		if (gitBashOverride) {
			if (await pathExists(gitBashOverride)) return ok(getBashShellConfig(gitBashOverride));
			return err(
				new ExecutionError(
					"shell_unavailable",
					`SENPI_GIT_BASH_PATH points to a missing shell: ${gitBashOverride}`,
				),
			);
		}
		const candidates = gitBashCandidates(process.env);
		const mode = readWindowsShellMode(process.env);
		if (mode === "bundled") {
			const bundled = locateBundled();
			if (bundled.kind === "found") return ok(getBashShellConfig(bundled.bash));
			return err(
				new ExecutionError(
					"shell_unavailable",
					bundled.kind === "missing" && bundled.searched.length > 0
						? `Bundled shell requested via SENPI_WINDOWS_SHELL=bundled, but it is unavailable.\nSearched bundled shell in:\n${bundled.searched.map((path) => `  ${path}`).join("\n")}`
						: bundled.kind === "invalid"
							? `Bundled shell requested via SENPI_WINDOWS_SHELL=bundled, but it is invalid at ${bundled.dir}: ${bundled.reason}`
							: "Bundled shell requested via SENPI_WINDOWS_SHELL=bundled, but it is unavailable for this build or host.",
				),
			);
		}
		for (const candidate of candidates) {
			if (await pathExists(candidate)) {
				return ok(getBashShellConfig(candidate));
			}
		}
		const bashOnPath = await findBashOnPath(pathExists, runCommand);
		if (bashOnPath) {
			return ok(getBashShellConfig(bashOnPath));
		}
		const bundled = locateBundled();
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

function locateBundledShellSync(): BundledShellResult {
	return locateBundledShell({
		platform: process.platform,
		arch: process.arch,
		execPath: process.execPath,
		expected: null,
		readText(path) {
			try {
				return readFileSync(path, "utf8");
			} catch {
				return undefined;
			}
		},
		fileSize(path) {
			try {
				return statSync(path).size;
			} catch {
				return undefined;
			}
		},
		packageDir(name) {
			try {
				return dirname(fileURLToPath(import.meta.resolve(`${name}/package.json`)));
			} catch {
				try {
					return dirname(fileURLToPath(import.meta.resolve(name)));
				} catch {
					return undefined;
				}
			}
		},
	});
}
