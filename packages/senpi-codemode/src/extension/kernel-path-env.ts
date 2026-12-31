import { existsSync } from "node:fs";
import { win32 } from "node:path";
import {
	bundledShellBlockedHint,
	createSessionLogger,
	explicitWindowsShell,
	type ExtensionContext,
	locateBundledWindowsShell,
	readWindowsShellMode,
	SettingsManager,
	shellFailureLogFields,
	shellLookupEnv,
	SYSTEM_SHELL,
	withBundledBunCommands,
} from "@code-yeongyu/senpi";

type BundledShell = Awaited<ReturnType<typeof locateBundledWindowsShell>>;
type BundledShellLocator = () => BundledShell | Promise<BundledShell>;

export interface KernelPathEnvOptions {
	readonly platform?: NodeJS.Platform;
	readonly env?: NodeJS.ProcessEnv;
	/** Reads the `shellPath` setting the bash tool uses; called only on win32, the one platform that needs it. */
	readonly readShellPath?: () => string | undefined;
	readonly isFile?: (path: string) => boolean;
	readonly withBundledBun?: (env: NodeJS.ProcessEnv) => NodeJS.ProcessEnv;
	readonly locateBundled?: BundledShellLocator;
	/** Whose session log names a bundled shell the operating system refuses to start. */
	readonly agentDir?: string;
}

/**
 * The `shellPath` the session's bash tool reads: this session's agent dir, and project settings only when the project
 * is trusted, so eval and bash resolve the same shell.
 */
export function sessionShellPath(
	ctx: Pick<ExtensionContext, "cwd" | "agentDir" | "isProjectTrusted">,
): string | undefined {
	return SettingsManager.create(ctx.cwd, ctx.agentDir, {
		projectTrusted: ctx.isProjectTrusted(),
	}).getShellPath();
}

/** Names the bash tool's shell to the Python kernel on win32, so `%%bash` and a bare `bash`/`sh` run exactly it. */
export const KERNEL_BASH_ENV = "SENPI_KERNEL_BASH";

/**
 * Shell environment for every kernel child: the bundled `bun` directory the bash tool's PATH has (omo#9362), when the
 * inherited PATH lacks it. On win32 it also names the bash the bash tool runs (`KERNEL_BASH_ENV`, empty when there is
 * none) and puts that bash's directory first on PATH when it is the Git install, a configured path or the bundled shell.
 * Throws when `SENPI_WINDOWS_SHELL` asks for a shell that cannot be given: no kernel may start with another one.
 */
export async function kernelShellEnv(options: KernelPathEnvOptions = {}): Promise<Record<string, string>> {
	const base = options.env ?? process.env;
	const withBun = (options.withBundledBun ?? withBundledBunCommands)(base);
	const isFile = options.isFile ?? existsSync;
	const win32Host = (options.platform ?? process.platform) === "win32";
	const bash = win32Host ? await resolveKernelBash(base, isFile, options) : undefined;
	const env = withBashFirst(withBun, bash, isFile);
	const pathKey = pathKeyOf(env);
	const value = env[pathKey];
	return {
		...(env === base || value === undefined ? {} : { [pathKey]: value }),
		// Always set on win32, empty when there is no bash, so a value the host inherited never reaches the kernel.
		...(win32Host ? { [KERNEL_BASH_ENV]: bash?.path ?? "" } : {}),
	};
}

interface KernelBash {
	readonly path: string;
	/** A bash found on PATH never goes first on PATH; the Git install, a configured path and the bundled shell may. */
	readonly promotable: boolean;
}

// The bash tool's win32 order (`getShellConfig`): the `shellPath` setting, then `SENPI_GIT_BASH_PATH`, then the bundled
// shell, the Git for Windows install and bash.exe on PATH; `SENPI_WINDOWS_SHELL=installed` puts the bundled shell last.
// Its PATH step runs `where bash.exe` synchronously for up to 5 s, and the WSL launcher it usually finds first is no use
// here (senpi#3990), so the kernel scans PATH itself and skips the launcher. A configured path that is missing names
// nothing; the bash tool reports it.
// Only absolute paths count: a relative PATH entry or configured path is the kernel's working directory, a project the
// agent works in, whose own bash.exe must never run for a bare `bash`. The install and PATH steps probe only local
// drive paths, so a UNC or device entry never makes runtime creation wait on the network.
async function resolveKernelBash(
	env: NodeJS.ProcessEnv,
	isFile: (path: string) => boolean,
	{ readShellPath, locateBundled = locateBundledWindowsShell, agentDir }: KernelPathEnvOptions,
): Promise<KernelBash | undefined> {
	const systemRoot = env.SystemRoot ?? env.windir;
	const usable = (candidate: string) => !isWslLauncher(candidate, systemRoot) && isFile(candidate);
	const shellPath = readShellPath?.();
	const configured = (shellPath === SYSTEM_SHELL ? undefined : shellPath) || env.SENPI_GIT_BASH_PATH;
	if (configured)
		return win32.isAbsolute(configured) && isBashLike(configured) && usable(configured)
			? { path: configured, promotable: true }
			: undefined;
	const lookup = shellLookupEnv(shellPath, env);
	const explicit = await explicitWindowsShell(lookup, locateBundled);
	if (explicit) {
		if ("failure" in explicit) throw new Error(explicit.failure);
		return { path: explicit.bash, promotable: true };
	}
	const fromBundle = async (): Promise<KernelBash | undefined> => {
		const bundled = await locateBundled();
		if (bundled.kind === "found") return { path: bundled.bash, promotable: true };
		if (bundled.kind === "invalid" && bundled.blocked) {
			const hint = bundledShellBlockedHint(win32.join(bundled.dir, "bash.exe"));
			createSessionLogger(agentDir).warn("bundled_shell_blocked", shellFailureLogFields(hint));
		}
		return undefined;
	};
	const bundledFirst = readWindowsShellMode(lookup) === "auto";
	if (bundledFirst) {
		const bundled = await fromBundle();
		if (bundled !== undefined) return bundled;
	}
	const bashIn = (dirs: readonly (string | undefined)[]) =>
		dirs
			.flatMap((dir) => (dir !== undefined && isLocalDrivePath(dir) ? [win32.join(dir, "bash.exe")] : []))
			.find(usable);
	const install = bashIn(
		[env.ProgramFiles, env["ProgramFiles(x86)"]].map((dir) => dir && win32.join(dir, "Git", "bin")),
	);
	if (install !== undefined) return { path: install, promotable: true };
	const onPath = bashIn(pathEntries(env));
	if (onPath !== undefined) return { path: onPath, promotable: false };
	return bundledFirst ? undefined : await fromBundle();
}

// A bare `bash` in a cell resolves through the kernel's PATH, where a default Git for Windows install
// lists only Git\cmd, so System32\bash.exe (the WSL launcher) won and booted WSL (omo#10894). The kernel
// gets the directory of the bash the bash tool runs, so `bash` and `sh` resolve to that one first. Only a
// directory of shells qualifies: a usr\bin with coreutils would shadow System32's find/sort/timeout
// for every kernel child, so any other bash leaves PATH alone.
function withBashFirst(
	env: NodeJS.ProcessEnv,
	bash: KernelBash | undefined,
	isFile: (path: string) => boolean,
): NodeJS.ProcessEnv {
	if (bash?.promotable !== true) return env;
	const dir = win32.dirname(bash.path);
	if (!isSafeShellBinDir(dir, isFile)) return env;
	const pathKey = pathKeyOf(env);
	const rest = pathEntries(env).filter((entry) => sameDir(entry, dir) === false);
	return { ...env, [pathKey]: [dir, ...rest].join(win32.delimiter) };
}

const SHELLS = ["bash.exe", "sh.exe"] as const;
const SYSTEM32_TOOLS = ["find.exe", "sort.exe", "timeout.exe"] as const;

function isSafeShellBinDir(dir: string, isFile: (path: string) => boolean): boolean {
	const file = (name: string) => isFile(win32.join(dir, name));
	return SHELLS.every(file) && !SYSTEM32_TOOLS.some(file);
}

// The bash tool runs a configured cmd.exe or PowerShell as that shell; only bash-family shells take `-c` here.
function isBashLike(path: string): boolean {
	return !/(?:^|[\\/])(?:cmd|powershell|pwsh)(?:\.exe)?$/i.test(path);
}

// The WSL launcher is <SystemRoot>\System32\bash.exe (or Sysnative for a 32-bit process), whatever the Windows
// directory is called; C:\Windows covers an environment without SystemRoot. The Store puts a second one on PATH.
function isWslLauncher(path: string, systemRoot: string | undefined): boolean {
	const file = comparable(path);
	if (file.endsWith(comparable(String.raw`\Microsoft\WindowsApps\bash.exe`))) return true;
	return [systemRoot, String.raw`C:\Windows`].some(
		(root) =>
			root !== undefined &&
			["system32", "sysnative"].some((dir) => file === comparable(win32.join(root, dir, "bash.exe"))),
	);
}

// `C:\...` only: a UNC (`\\server\share`) or device (`\\?\`, `\\.\`) path may sit on the network, and a rooted or
// drive-relative path depends on the current drive or directory.
function isLocalDrivePath(path: string): boolean {
	return /^[a-z]:[\\/]/i.test(path);
}

function pathEntries(env: NodeJS.ProcessEnv): string[] {
	return (env[pathKeyOf(env)] ?? "").split(win32.delimiter).filter((entry) => entry !== "");
}

function sameDir(a: string, b: string): boolean {
	return comparable(a) === comparable(b);
}

function comparable(path: string): string {
	return win32.normalize(path).replace(/\\+$/, "").toLowerCase();
}

function pathKeyOf(env: NodeJS.ProcessEnv): string {
	return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}
