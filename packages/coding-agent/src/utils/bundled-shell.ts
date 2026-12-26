import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import {
	type BundledShellInstall,
	type BundledShellResult,
	locateBundledShell,
} from "@earendil-works/pi-agent-core/node";
import { isBunBinary } from "../bun-global-launcher.ts";
import { BUNDLED_SHELL_PIN } from "./bundled-shell-pin.generated.ts";

type StartAnswer = { ok: true } | { ok: false; code: string };
type SpawnProbe = (
	file: string,
	args: string[],
	options: { timeout: number; windowsHide: boolean; stdio: "ignore" },
) => { error?: NodeJS.ErrnoException };

/**
 * Asks the operating system once per path whether it lets an executable start: antivirus software or Smart App Control
 * can refuse an unsigned one. A slow first start is not a refusal.
 */
export function createStartProbe(spawn: SpawnProbe): (bashPath: string) => StartAnswer {
	const allowed = new Set<string>();
	return (bashPath) => {
		if (allowed.has(bashPath)) return { ok: true };
		const { error } = spawn(bashPath, ["-c", "exit 0"], { timeout: 10_000, windowsHide: true, stdio: "ignore" });
		// A refusal is checked again on the next command: security software can allow the file while senpi runs.
		// A good answer is kept for the process.
		if (error && error.code !== "ETIMEDOUT") return { ok: false, code: error.code ?? error.message };
		allowed.add(bashPath);
		return { ok: true };
	};
}

const canStart = createStartProbe((file, args, options) => spawnSync(file, args, options));

/** The optional shell package is a dependency of this package, so it is resolved from here. */
function shellPackageDir(name: string): string | undefined {
	try {
		return dirname(createRequire(import.meta.url).resolve(`${name}/package.json`));
	} catch {
		// Not installed: npm skips it on other platforms and when optional dependencies are omitted.
		return undefined;
	}
}

/**
 * omo's compiled binary unpacks its runtime, the shell included, at start; senpi's own comes in an archive. omo sets
 * `OMO_NATIVE` for its npm install too, so the variable counts only in a compiled binary.
 */
function shellInstall(): BundledShellInstall {
	if (!isBunBinary) return "npm";
	return process.env.OMO_NATIVE === "1" ? "unpacking" : "archive";
}

/** The one place every caller learns whether this Windows host has a usable bundled shell. */
export function locateBundledWindowsShell(): BundledShellResult {
	return locateBundledShell({
		platform: process.platform,
		arch: process.arch,
		execPath: process.execPath,
		install: shellInstall(),
		expected: BUNDLED_SHELL_PIN,
		packageDir: shellPackageDir,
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
		canStart,
	});
}

/**
 * Session log fields for a shell failure message. Its last line holds the cause and the way out; the log cuts a field
 * at 200 characters, so a long path in the cause must not push the way out off the line.
 */
export function shellFailureLogFields(message: string): { cause: string; action?: string } {
	const line = message.slice(message.lastIndexOf("\n") + 1);
	const split = line.lastIndexOf("; ");
	return split < 0 ? { cause: line } : { cause: line.slice(0, split), action: line.slice(split + 2) };
}
