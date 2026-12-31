import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, readFile, stat, writeFile } from "node:fs/promises";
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
type StartOutcome = { exitCode: number | null } | { refused: string };

function start(file: string, args: string[], verbatim = false): Promise<StartOutcome> {
	return new Promise((resolve) => {
		const refuse = (error: NodeJS.ErrnoException) => resolve({ refused: error.code ?? error.message });
		try {
			const child = spawn(file, args, {
				timeout: 10_000,
				windowsHide: true,
				windowsVerbatimArguments: verbatim,
				stdio: "ignore",
			});
			child.once("error", refuse);
			child.once("exit", (exitCode) => resolve({ exitCode }));
		} catch (error) {
			// Node throws a code it does not expect from a start, such as the UNKNOWN of Smart App Control.
			if (!(error instanceof Error)) throw error;
			refuse(error);
		}
	});
}

function startThroughSystem(bashPath: string): Promise<StartOutcome> {
	if (process.platform !== "win32") return start("/bin/sh", ["-c", 'exec "$0" -c "exit 0"', bashPath]);
	const cmd = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe");
	return start(cmd, ["/d", "/s", "/c", `""${bashPath}" -c "exit 0""`], true);
}

/**
 * Asks the operating system once per path whether it lets an executable start: antivirus software or Smart App Control
 * can refuse an unsigned one. A slow first start is not a refusal.
 *
 * The system holds the caller of a start until security software has looked at the file, and `spawn` calls it on this
 * thread. The system's own shell makes that first start and waits in our place. It hides the cause of a refusal, so only
 * a start that failed there is made once more from here.
 */
export function createStartProbe(): (bashPath: string) => Promise<StartAnswer> {
	const allowed = new Set<string>();
	return async (bashPath) => {
		if (allowed.has(bashPath)) return { ok: true };
		const first = await startThroughSystem(bashPath);
		// No exit code: ended at the deadline, which is slow and not refused.
		if (!("exitCode" in first) || (first.exitCode !== 0 && first.exitCode !== null)) {
			const again = await start(bashPath, ["-c", "exit 0"]);
			// A refusal is checked again on the next command: security software can allow the file while senpi runs.
			// A good answer is kept for the process.
			if ("refused" in again) return { ok: false, code: again.refused };
		}
		allowed.add(bashPath);
		return { ok: true };
	};
}

const canStart = createStartProbe();

async function sha256Of(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(chunk);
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
	return async (dir, files) => {
		const pinned = Object.entries(files).flatMap(([name, { sha256 }]) =>
			sha256 === undefined ? [] : [{ name, path: join(dir, name), sha256 }],
		);
		if (pinned.length === 0) return undefined;
		const record = join(dir, ".senpi-verified");
		try {
			const lines = pinned.map(async ({ name, path, sha256 }) => {
				const { size, mtimeMs, ctimeMs } = await stat(path);
				return `${name} ${sha256} ${size} ${mtimeMs} ${ctimeMs}\n`;
			});
			const state = (await Promise.all(lines)).join("");
			const known = answers.get(dir);
			if (known?.state === state) return known.damaged;
			const isVerified = (await orUndefined(readFile(record, "utf8"))) === state;
			const damaged = isVerified ? undefined : await firstDamaged(pinned);
			answers.set(dir, { state, damaged });
			if (!isVerified && damaged === undefined) await keepRecord(record, state);
			return damaged;
		} catch (error) {
			if (!(error instanceof Error && "code" in error)) throw error;
			// Security software can refuse the read. The start probe then says so, and the next command asks again.
			return undefined;
		}
	};
}

async function firstDamaged(pinned: readonly { name: string; path: string; sha256: string }[]) {
	for (const { name, path, sha256 } of pinned) if ((await sha256Of(path)) !== sha256) return name;
	return undefined;
}

/** What `read` gives, undefined when the system does not give it. */
const orUndefined = <T>(read: Promise<T>): Promise<T | undefined> => read.catch(() => undefined);

async function keepRecord(record: string, state: string): Promise<void> {
	try {
		await writeFile(record, state);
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
async function shellInstall(): Promise<BundledShellInstall> {
	if (!isBunBinary) return "npm";
	return access(join(dirname(process.execPath), ".provisioned")).then(
		() => "unpacking",
		() => "archive",
	);
}

async function locate(): Promise<BundledShellResult> {
	return locateBundledShell({
		platform: process.platform,
		arch: process.arch,
		execPath: process.execPath,
		install: await shellInstall(),
		expected: BUNDLED_SHELL_PIN,
		packageDir: shellPackageDir,
		readText: (path) => orUndefined(readFile(path, "utf8")),
		fileSize: async (path) => (await orUndefined(stat(path)))?.size,
		damagedFile,
		canStart,
	});
}

let running: Promise<BundledShellResult> | undefined;

/**
 * The one place every caller learns whether this host has a usable bundled shell. Commands that ask at the same
 * time share one look, so the files of a new shell are read once.
 */
export function locateHostBundledShell(): Promise<BundledShellResult> {
	running ??= locate().finally(() => {
		running = undefined;
	});
	return running;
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
