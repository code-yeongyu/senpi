import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
	type BundledShellInstall,
	type BundledShellOptions,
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

function sha256Of(path: string): string {
	const hash = createHash("sha256");
	const chunk = Buffer.allocUnsafe(1 << 20);
	const descriptor = openSync(path, "r");
	try {
		for (let size = readSync(descriptor, chunk); size > 0; size = readSync(descriptor, chunk))
			hash.update(chunk.subarray(0, size));
	} finally {
		closeSync(descriptor);
	}
	return hash.digest("hex");
}

/**
 * Compares the content of the shell files with the pin, once per install: reading ~76 MB takes 0.1 to 0.3 s. A good
 * answer is kept in `.senpi-verified` in the shell folder, so it goes when the folder goes, and it holds only for the
 * digests, sizes, modification and change times it names. The change time also moves when an installer puts back an old
 * modification time. Where the folder cannot be written, each process reads the files once. A bad answer is kept for the
 * process alone. omo's launcher compares sizes only (code-yeongyu/oh-my-openagent#17910) and relies on this check.
 */
export function createDamageCheck(): NonNullable<BundledShellOptions["damagedFile"]> {
	const answers = new Map<string, { state: string; damaged: string | undefined }>();
	return (dir, files) => {
		const pinned = Object.entries(files).flatMap(([name, { sha256 }]) =>
			sha256 === undefined ? [] : [{ name, path: join(dir, name), sha256 }],
		);
		if (pinned.length === 0) return undefined;
		const record = join(dir, ".senpi-verified");
		try {
			const state = pinned
				.map(({ name, path, sha256 }) => {
					const { size, mtimeMs, ctimeMs } = statSync(path);
					return `${name} ${sha256} ${size} ${mtimeMs} ${ctimeMs}\n`;
				})
				.join("");
			const known = answers.get(dir);
			if (known?.state === state) return known.damaged;
			const isVerified = existsSync(record) && readFileSync(record, "utf8") === state;
			const damaged = isVerified ? undefined : pinned.find(({ path, sha256 }) => sha256Of(path) !== sha256)?.name;
			answers.set(dir, { state, damaged });
			if (!isVerified && damaged === undefined) keepRecord(record, state);
			return damaged;
		} catch (error) {
			if (!(error instanceof Error && "code" in error)) throw error;
			// Security software can refuse the read. The start probe then says so, and the next command asks again.
			return undefined;
		}
	};
}

function keepRecord(record: string, state: string): void {
	try {
		writeFileSync(record, state);
	} catch (error) {
		if (!(error instanceof Error && "code" in error)) throw error;
		// A read-only install: the answer lasts for this process.
	}
}

const damagedFile = createDamageCheck();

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
 * omo's compiled binary unpacks its runtime, the shell included, at start; senpi's own comes in an archive. omo always
 * runs the engine from that runtime folder and marks it with `.provisioned`. Its `OMO_NATIVE` proves nothing: every
 * program started from an omo session inherits it (senpi#9560).
 */
function shellInstall(): BundledShellInstall {
	if (!isBunBinary) return "npm";
	return existsSync(join(dirname(process.execPath), ".provisioned")) ? "unpacking" : "archive";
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
		damagedFile,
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
