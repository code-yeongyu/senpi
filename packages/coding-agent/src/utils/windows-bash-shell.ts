import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	gitBashCandidates,
	locateBundledShell,
	noBashShellMessage,
	readWindowsShellMode,
	type BundledShellResult,
} from "@earendil-works/pi-agent-core/node";
import type { ShellConfig } from "./shell.ts";
import { BUNDLED_SHELL_PIN } from "./bundled-shell-pin.generated.ts";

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
	locateBundled: () => BundledShellResult = () => bundledShellAtStartup,
): ShellConfig {
	const paths = gitBashCandidates(env);
	const mode = readWindowsShellMode(env);
	if (mode === "bundled") {
		return bundledShellConfigOrThrow(locateBundled(), paths, false, true);
	}
	for (const path of paths) {
		if (exists(path)) {
			return getBashShellConfig(path);
		}
	}

	// 3. Fallback: search bash.exe on PATH (Cygwin, MSYS2, WSL, etc.)
	const bashOnPath = findOnPath("bash.exe");
	if (bashOnPath) {
		return getBashShellConfig(bashOnPath);
	}
	return bundledShellConfigOrThrow(locateBundled(), paths, true);
}

function bundledShellConfigOrThrow(
	result: BundledShellResult,
	gitBashSearched: readonly string[],
	fallback = false,
	forced = false,
): ShellConfig {
	if (result.kind === "found") return getBashShellConfig(result.bash);
	if (fallback || (result.kind === "invalid" && !forced)) {
		throw new Error(noBashShellMessage({ gitBashSearched, bundled: result }));
	}
	throw new Error(
		`Bundled shell requested via SENPI_WINDOWS_SHELL=bundled, but it is unavailable.\n` +
			(result.kind === "missing" && result.searched.length > 0
				? `Searched bundled shell in:\n${result.searched.map((path) => `  ${path}`).join("\n")}`
				: result.kind === "invalid"
					? `Invalid bundled shell at ${result.dir}: ${result.reason}`
					: "This build or host does not include a bundled shell."),
	);
}

function locateBundledShellSync(): BundledShellResult {
	return locateBundledShell({
		platform: process.platform,
		arch: process.arch,
		execPath: process.execPath,
		expected: BUNDLED_SHELL_PIN,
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
const bundledShellAtStartup: BundledShellResult =
	process.platform === "win32" ? locateBundledShellSync() : { kind: "missing", searched: [] };
