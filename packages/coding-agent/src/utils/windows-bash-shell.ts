import { gitBashCandidates } from "@earendil-works/pi-agent-core/node";
import type { ShellConfig } from "./shell.ts";

function isLegacyWslBashPath(path: string): boolean {
	const normalized = path.replace(/\//g, "\\").toLowerCase();
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

export function getBashShellConfig(shell: string): ShellConfig {
	return isLegacyWslBashPath(shell)
		? { shell, args: ["-s"], commandTransport: "stdin", kind: "bash" }
		: { shell, args: ["-c"], kind: "bash" };
}

export function resolveWindowsBashShell({
	env,
	exists,
	findOnPath,
}: {
	env: NodeJS.ProcessEnv;
	exists: (path: string) => boolean;
	findOnPath: (name: string) => string | null;
}): ShellConfig {
	const paths = gitBashCandidates(env);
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

	throw new Error(
		`No bash shell found. Options:\n` +
			`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
			`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
			"  3. Set shellPath in settings.json\n\n" +
			`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}`,
	);
}
