import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

export const WINDOWS_SHELL_MODE_ENV = "SENPI_WINDOWS_SHELL";
/**
 * `auto` takes a real bash of the machine, then the bundled shell, then the WSL launcher; `installed` takes the launcher
 * before the bundled shell; `bundled` takes nothing but the bundled one.
 */
export type WindowsShellMode = "auto" | "installed" | "bundled";
export function readWindowsShellMode(env: NodeJS.ProcessEnv): WindowsShellMode {
	const mode = env[WINDOWS_SHELL_MODE_ENV];
	if (!mode || mode === "auto") return "auto";
	if (mode === "bundled" || mode === "installed") return mode;
	throw new Error(`${WINDOWS_SHELL_MODE_ENV} must be auto, installed or bundled`);
}

/** The `shellPath` value that asks for a shell of this machine instead of the one senpi brings (senpi#10005). */
export const SYSTEM_SHELL = "system";

/** The environment a shell look-up goes by: on Windows `SYSTEM_SHELL` means `SENPI_WINDOWS_SHELL=installed`. */
export function shellLookupEnv(shellPath: string | undefined, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return shellPath === SYSTEM_SHELL ? { ...env, [WINDOWS_SHELL_MODE_ENV]: "installed" } : env;
}

export function gitBashCandidates(env: NodeJS.ProcessEnv): string[] {
	const paths: string[] = [];
	for (const root of [env.ProgramFiles, env["ProgramFiles(x86)"]]) {
		if (root) paths.push(`${root}\\Git\\bin\\bash.exe`);
	}
	return paths;
}

/** How a command reaches its shell: as the last argument (default), on stdin, or in the named environment variable. */
export type CommandTransport = "argv" | "stdin" | { readonly env: string };

export interface BashShellConfig {
	shell: string;
	args: string[];
	commandTransport?: CommandTransport;
	/** What this shell needs in its environment. */
	env?: Record<string, string>;
	/** The way out named when this shell is the WSL launcher and it fails, beside a usable bundled shell. */
	failureHint?: string;
}

/** The way out named when the WSL launcher itself fails and a usable bundled shell can replace it. */
export function wslLauncherFailureHint(): string {
	return `The WSL launcher failed. Set ${WINDOWS_SHELL_MODE_ENV}=bundled to use the bundled shell.`;
}

/**
 * Whether a failed WSL command was the launcher itself failing rather than the command it ran. A Linux command exits
 * with 0-255, so an exit code outside that range came from Windows or WSL. WSL prints its own diagnostics with
 * `Wsl/Service/...` or `Error code: Wsl/` (sometimes as UTF-16, so NUL bytes are stripped first). A command that prints
 * that exact signature is indistinguishable and is reported as the launcher: a deliberate heuristic, not a security
 * boundary.
 */
export function wslLauncherFailed(exitCode: number | null, output: string): boolean {
	if (exitCode === 0) return false;
	const text = output.replace(/\0/g, "");
	if (/Wsl\/Service\/|Error code:\s*Wsl\//i.test(text)) return true;
	return exitCode !== null && (exitCode < 0 || exitCode > 255);
}

/**
 * Whether `path` is a bash.exe that starts WSL: Windows' launcher (`System32` or `Sysnative`) or the Store WSL app
 * execution alias (`Microsoft\WindowsApps`). The alias runs the same legacy bash entry point (`BashMain` in WSL's
 * `WslClient.cpp`), where `-s` reads the command from stdin, so it gets the same command transport.
 */
export function isWslLauncherPath(path: string): boolean {
	const normalized = path.replace(/\//g, "\\").toLowerCase();
	return (
		/^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized) ||
		normalized.endsWith("\\microsoft\\windowsapps\\bash.exe")
	);
}

/**
 * The bash.exe a Windows PATH lookup runs. `where` can list several matches: the WSL launcher first, then the Store
 * alias (another launcher) and a real bash later on PATH. The first match that is not a WSL launcher wins; with only
 * launchers, the first one is the fallback.
 */
export function chooseBashMatch(matches: readonly string[]): string | null {
	let launcher: string | null = null;
	for (const match of matches) {
		if (isWslLauncherPath(match)) {
			launcher ??= match;
			continue;
		}
		return match;
	}
	return launcher;
}

const COMMAND_ENV = "SENPI_SHELL_COMMAND";
// The variable is gone before the command runs, so no program sees it. The `unset` shares the first line of the command,
// which keeps line numbers as they are under `bash -c`. A caller that forgets the variable gets an error.
const RUN_COMMAND_FROM_ENV = `eval "unset SENPI_SHELL_COMMAND; \${SENPI_SHELL_COMMAND?senpi: the command was not passed in SENPI_SHELL_COMMAND}"`;

/**
 * Whether `shell` is a bash or sh built on Cygwin (Git Bash, MSYS2). Its runtime parses the command line again: a quoted
 * argument is cut near 8 KB without an error, and \\ becomes \ (senpi#9822). A bash below WindowsApps may start WSL,
 * which does not get the Windows environment.
 */
function isCygwinShell(shell: string): boolean {
	const path = shell.replace(/\//g, "\\").toLowerCase();
	return (
		process.platform === "win32" && /(?:^|\\)(?:bash|sh)(?:\.exe)?$/.test(path) && !path.includes("\\windowsapps\\")
	);
}

export function getBashShellConfig(shell: string): BashShellConfig {
	if (isWslLauncherPath(shell)) return { shell, args: ["-s"], commandTransport: "stdin" };
	if (isCygwinShell(shell))
		return { shell, args: ["-c", RUN_COMMAND_FROM_ENV], commandTransport: { env: COMMAND_ENV } };
	return { shell, args: ["-c"] };
}

/** A command line is at most 32,767 characters on Windows; the environment has no such limit (senpi#10142). */
export function getBundledShellConfig(shell: string): BashShellConfig {
	// It stays for loops and pipes a command left with `&`, and answers whoever takes the answer before it ends: on Windows
	// the job helper of packages/pty, elsewhere packages/machine-ops. Nobody else understands `inherit`, and then only
	// programs run on (senpi#10133).
	const env = { SENPI_SHELL_ANSWER: "inherit" };
	return { shell, args: ["-c", RUN_COMMAND_FROM_ENV], commandTransport: { env: COMMAND_ENV }, env };
}

/** What to start `config`'s shell with so that it runs `command`: the arguments, and what else carries the command. */
export function shellInvocation(
	{ args, commandTransport = "argv", env }: Pick<BashShellConfig, "args" | "commandTransport" | "env">,
	command: string,
): { args: string[]; env?: Record<string, string>; stdin?: string } {
	const own = env === undefined ? {} : { env };
	if (commandTransport === "argv") return { args: [...args, command], ...own };
	if (commandTransport === "stdin") return { args: [...args], stdin: command, ...own };
	return { args: [...args], env: { ...env, [commandTransport.env]: command } };
}

type Host = "win32-x64" | "win32-arm64";
export function bundledShellHost(platform: string, arch: string): Host | undefined {
	if (platform !== "win32" || (arch !== "x64" && arch !== "arm64")) return undefined;
	return `win32-${arch}`;
}

const executables = ["bash.exe", "sh.exe", "tools/timeout.exe"] as const;
type Files = Record<(typeof executables)[number], { size: number; sha256?: string }>;
type Awaitable<T> = T | Promise<T>;
export interface BundledShellOptions {
	platform: string;
	arch: string;
	execPath: string;
	/** How the running program was installed. */
	install: BundledShellInstall;
	packageDir?: (name: string) => string | undefined;
	readText: (path: string) => Awaitable<string | undefined>;
	/** Return stat.size for existing paths (including directories), undefined for missing paths. */
	fileSize: (path: string) => Awaitable<number | undefined>;
	/** The first of `files` in `dir` whose content is not the pinned one, undefined when none is known to differ. */
	damagedFile?: (dir: string, files: Files) => Awaitable<string | undefined>;
	canStart?: (bashPath: string) => Awaitable<{ ok: true } | { ok: false; code: string }>;
	expected: { version: string; artifacts: Partial<Record<Host, { files: Files }>> } | null;
}
/**
 * How the shell gets onto the machine: as an npm package, beside a binary that unpacks it at start, or beside a
 * binary from a release archive, which nothing unpacks again.
 */
export type BundledShellInstall = "npm" | "unpacking" | "archive";
export type BundledShellFailure =
	/** No bundled shell is available for this build or host. */
	| { kind: "missing"; searched: [] }
	| { kind: "missing"; searched: [string, ...string[]]; install: BundledShellInstall }
	| { kind: "invalid"; dir: string; reason: string; install: BundledShellInstall; blocked?: true };
type Manifest = { target: Host; files: Files };
export type BundledShellResult =
	| BundledShellFailure
	| { kind: "found"; dir: string; bash: string; sh: string; manifest: Manifest };

async function inspect(
	dir: string,
	install: BundledShellInstall,
	host: Host,
	{ readText, fileSize, expected, damagedFile, canStart }: BundledShellOptions,
): Promise<BundledShellResult> {
	const invalid = (reason: string): BundledShellFailure => ({ kind: "invalid", dir, reason, install });
	if (!expected) return { kind: "missing", searched: [] };
	let manifest: Manifest;
	try {
		manifest = JSON.parse((await readText(join(dir, "manifest.json"))) ?? "");
	} catch {
		return invalid("Missing, unreadable or malformed manifest.json");
	}
	if (manifest?.target !== host) return invalid(`manifest.json target ${manifest?.target} does not match ${host}`);
	for (const name of executables) {
		const actual = await fileSize(join(dir, name));
		if (actual === undefined) return invalid(`Missing ${name}; antivirus software may have quarantined the file`);
		const recorded = manifest.files?.[name]?.size;
		if (actual !== recorded) return invalid(`${name}: ${actual} bytes, manifest.json expects ${recorded}`);
		const pinned = expected.artifacts[host]?.files[name]?.size;
		if (actual !== pinned) return invalid(`${name}: ${actual} bytes, pin ${expected.version} expects ${pinned}`);
	}
	const pinnedFiles = expected.artifacts[host]?.files;
	const damaged = pinnedFiles && (await damagedFile?.(dir, pinnedFiles));
	if (damaged !== undefined)
		return invalid(`${damaged}: its content was changed or damaged and does not match pin ${expected.version}`);
	const bash = join(dir, "bash.exe");
	const probe = await canStart?.(bash);
	if (probe && !probe.ok)
		return { kind: "invalid", dir, reason: `refused to start (${probe.code})`, install, blocked: true };
	return { kind: "found", dir, bash, sh: join(dir, "sh.exe"), manifest };
}

/** Asynchronous throughout: the check of a new shell reads ~76 MB and starts a program, and a host serves many sessions. */
export async function locateBundledShell(options: BundledShellOptions): Promise<BundledShellResult> {
	const host = bundledShellHost(options.platform, options.arch);
	if (!host || !options.expected) return { kind: "missing", searched: [] };
	const beside = join(dirname(options.execPath), "native", "shell", host);
	if ((await options.fileSize(beside)) !== undefined) return inspect(beside, options.install, host, options);
	const name = `@code-yeongyu/senpi-shell-${host}`;
	const pkg = options.packageDir?.(name);
	if (pkg && (await options.fileSize(pkg)) !== undefined) return inspect(pkg, "npm", host, options);
	return { kind: "missing", searched: [beside, pkg ?? name], install: options.install };
}

/**
 * The answer to `SENPI_WINDOWS_SHELL=bundled`: the bundled shell, or why it cannot be given. Undefined in the other modes,
 * which only order the shells. This choice never falls through to another shell, so an unknown value is a failure too.
 */
export async function explicitWindowsShell(
	env: NodeJS.ProcessEnv,
	locateBundled: () => Awaitable<BundledShellResult>,
): Promise<{ bash: string } | { failure: string } | undefined> {
	try {
		if (readWindowsShellMode(env) !== "bundled") return undefined;
	} catch (error) {
		return { failure: error instanceof Error ? error.message : String(error) };
	}
	const bundled = await locateBundled();
	if (bundled.kind === "found") return { bash: bundled.bash };
	return {
		failure:
			`${WINDOWS_SHELL_MODE_ENV}=bundled allows only the bundled shell; unset it to use another one.\n` +
			noBashShellMessage({ gitBashSearched: gitBashCandidates(env), bundled }),
	};
}

export function bundledShellBlockedHint(path: string): string {
	return `Your antivirus software or Smart App Control may have blocked ${path}; install Git for Windows or set shellPath to avoid the bundled shell.`;
}

const BLOCKED_BASH = "bash.exe in your antivirus or security software if it was quarantined or blocked";
const OTHER_BASH = "or use Git for Windows, a bash on PATH or shellPath.";

/**
 * The way out of a missing or broken bundled shell: `option` in the numbered list, `action` at the end of the last line.
 * The session log splits that line at its last "; " and cuts each part at 200 characters, so an action has no "; " and
 * leaves the folder, which can be long, to the cause.
 */
const RECOVERY: Record<BundledShellInstall, { option: (dir: string) => string; action: string }> = {
	npm: {
		option: () => "Reinstall with optional dependencies to get the bundled shell",
		action: "reinstall with optional dependencies to restore it.",
	},
	unpacking: {
		option: (dir) => `Allow ${BLOCKED_BASH}, delete ${dir}, and restart to unpack it again`,
		action: `allow ${BLOCKED_BASH}, delete that folder and restart to unpack it again, ${OTHER_BASH}`,
	},
	archive: {
		option: () => `Allow ${BLOCKED_BASH} and extract the release archive again`,
		action: `allow ${BLOCKED_BASH} and extract the release archive again, ${OTHER_BASH}`,
	},
};

export function noBashShellMessage({
	gitBashSearched,
	bundled,
}: {
	gitBashSearched: readonly string[];
	bundled: BundledShellFailure;
}): string {
	const choices = [
		"Install Git for Windows: https://git-scm.com/download/win",
		"Add your bash to PATH (Cygwin, MSYS2, etc.)",
		"Set shellPath in settings.json",
	];
	// A shell that is present but unusable was probably blocked, and a reinstalled one would be blocked again.
	if (bundled.kind === "missing" && "install" in bundled)
		choices.unshift(RECOVERY[bundled.install].option(bundled.searched[0]));
	const options =
		`No bash shell found. Options:\n${choices.map((choice, index) => `  ${index + 1}. ${choice}\n`).join("")}\n` +
		`Searched Git Bash in:\n${gitBashSearched.map((p) => `  ${p}`).join("\n")}\n`;
	if (!("install" in bundled)) return `${options}Bundled shell is not available for this build or host.`;
	const detail =
		bundled.kind === "invalid"
			? `invalid at ${bundled.dir}: ${bundled.reason}`
			: bundled.install === "npm"
				? `missing (searched ${bundled.searched.join(", ")}; omitting optional dependencies leaves it out)`
				: `missing at ${bundled.searched[0]}`;
	return (
		options +
		`Bundled shell ${detail}; ${RECOVERY[bundled.install].action}` +
		(bundled.kind === "invalid" && bundled.blocked
			? `\n${bundledShellBlockedHint(join(bundled.dir, "bash.exe"))}`
			: "")
	);
}

const CURRENT_VERSION = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion";

/** The `reg query` listing of one key: its values and the full names of its direct subkeys. Undefined if unreadable. */
type ReadKey = (key: string) => string | undefined;

function readRegistryKey(key: string): string | undefined {
	const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
	const { status, stdout } = spawnSync(reg, ["query", key], { encoding: "utf8", timeout: 5000, windowsHide: true });
	return status === 0 ? stdout : undefined;
}

/**
 * Whether the WSL launcher can have a distribution to run. WSL runs the one that `DefaultDistribution` names in the
 * user's `Lxss` key and refuses every command without it (`_GetDefaultDistro` in microsoft/WSL). Reading that starts
 * neither WSL nor its virtual machine. reg.exe exits 1 for a missing key and for a registry it may not read alike, so
 * only a listing that was read and lacks the entry means no; anything unclear keeps a WSL that may work.
 */
export function createWslDistributionCheck(readKey: ReadKey): () => boolean {
	let answer: boolean | undefined;
	const check = () => {
		const parent = readKey(CURRENT_VERSION);
		if (parent === undefined) return true;
		if (!/^HKEY_CURRENT_USER\\.*\\Lxss\r?$/im.test(parent)) return false;
		const lxss = readKey(`${CURRENT_VERSION}\\Lxss`);
		return lxss === undefined || /^ +DefaultDistribution /im.test(lxss);
	};
	return () => (answer ??= check());
}

export const mayHaveWslDistribution = createWslDistributionCheck(readRegistryKey);
