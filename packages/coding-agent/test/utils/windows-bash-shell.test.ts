import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getShellConfig } from "../../src/utils/shell.ts";
import { resolveWindowsBashShell } from "../../src/utils/windows-bash-shell.ts";

const wsl = "C:\\Windows\\System32\\bash.exe";
let match: string;
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const arch = Object.getOwnPropertyDescriptor(process, "arch");
let root: string;
let first: string;
let second: string;
let onPath: string;
function create(path: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, "");
	return path;
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "windows-bash-"));
	first = join(root, "primary") + "\\Git\\bin\\bash.exe";
	second = join(root, "secondary") + "\\Git\\bin\\bash.exe";
	onPath = create(join(root, "bash.exe"));
	vi.stubEnv("ProgramFiles", join(root, "primary"));
	vi.stubEnv("ProgramFiles(x86)", join(root, "secondary"));
	vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
	match = onPath;
	const exists = fs.existsSync;
	vi.spyOn(fs, "existsSync").mockImplementation((path) => path === wsl || exists(path));
	vi.spyOn(childProcess, "spawnSync").mockImplementation((command, args) => {
		const found = command === "where" && Array.isArray(args) && args[0] === "bash.exe" && match;
		const stdout = found ? `${match}\r\n` : "";
		return { pid: 1, status: found ? 0 : 1, stdout, stderr: "", signal: null, output: [null, stdout, ""] };
	});
	syncBuiltinESMExports();
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	// No shell is built for ia32, so no case depends on what this machine has installed.
	Object.defineProperty(process, "arch", { configurable: true, value: "ia32" });
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	if (arch) Object.defineProperty(process, "arch", arch);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(root, { recursive: true, force: true });
});
it("Git Bash under ProgramFiles wins", async () => {
	create(first);
	create(second);
	expect(await getShellConfig()).toMatchObject({
		shell: first,
		commandTransport: { env: "SENPI_SHELL_COMMAND" },
		kind: "bash",
	});
});
it("ProgramFiles(x86) is second", async () => {
	create(second);
	expect((await getShellConfig()).shell).toBe(second);
});
it("uses PATH after both Git Bash locations", async () => {
	expect((await getShellConfig()).shell).toBe(onPath);
});
it("sends commands to System32 bash over stdin", async () => {
	match = wsl;
	expect(await getShellConfig()).toEqual({ shell: wsl, args: ["-s"], commandTransport: "stdin", kind: "bash" });
});
it("shellPath wins over SENPI_GIT_BASH_PATH and neither missing path falls through", async () => {
	create(first);
	vi.stubEnv("SENPI_GIT_BASH_PATH", create(second));
	expect((await getShellConfig(onPath)).shell).toBe(onPath);
	expect((await getShellConfig()).shell).toBe(second);
	const missing = join(root, "missing");
	await expect(getShellConfig(missing)).rejects.toThrow(`Custom shell path not found: ${missing}`);
	vi.stubEnv("SENPI_GIT_BASH_PATH", missing);
	await expect(getShellConfig()).rejects.toThrow(`SENPI_GIT_BASH_PATH points to a missing shell: ${missing}`);
});
it("off Windows takes /bin/bash, then bash on PATH, then sh", async () => {
	Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
	create(first);
	vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
	let system = true;
	vi.mocked(fs.existsSync).mockImplementation((path) => path === "/bin/bash" && system);
	vi.mocked(childProcess.spawnSync).mockImplementation((command, args) => {
		const stdout = command === "which" && Array.isArray(args) && args[0] === "bash" ? match : "";
		return { pid: 1, status: stdout ? 0 : 1, stdout, stderr: "", signal: null, output: [null, stdout, ""] };
	});
	syncBuiltinESMExports();
	expect(await getShellConfig()).toEqual({ shell: "/bin/bash", args: ["-c"], kind: "bash" });
	system = false;
	expect(await getShellConfig()).toEqual({ shell: onPath, args: ["-c"], kind: "bash" });
	match = "";
	expect(await getShellConfig()).toEqual({ shell: "sh", args: ["-c"] });
});
it("no bash throws the current message", async () => {
	match = "";
	await expect(getShellConfig()).rejects.toThrow(/No bash shell found[\s\S]*Bundled shell is not available/);
});

it("forced bundled wins over Git Bash and PATH", async () => {
	create(first);
	vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
	const bundled = join(root, "bundled", "bash.exe");
	expect(
		await resolveWindowsBashShell(
			process.env,
			(path) => path === first,
			() => onPath,
			"tool",
			async () => ({
				kind: "found",
				dir: dirname(bundled),
				bash: bundled,
				sh: join(dirname(bundled), "sh.exe"),
				manifest: { target: "win32-x64", files: {} as never },
			}),
		),
	).toMatchObject({ shell: bundled, commandTransport: { env: "SENPI_SHELL_COMMAND" }, kind: "bash" });
});

it("forced bundled reports searched paths when absent", async () => {
	vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
	await expect(
		resolveWindowsBashShell(
			process.env,
			() => false,
			() => onPath,
			"tool",
			async () => ({ kind: "missing", searched: ["beside", "package"], install: "npm" }),
		),
	).rejects.toThrow(/SENPI_WINDOWS_SHELL=bundled[\s\S]*beside[\s\S]*package/);
});

it("takes the bundled shell after a real bash of the machine and before the WSL launcher (senpi#10133)", async () => {
	const bundled = join(root, "bundled", "bash.exe");
	const locate = async () =>
		({
			kind: "found",
			dir: dirname(bundled),
			bash: bundled,
			sh: join(dirname(bundled), "sh.exe"),
			manifest: { target: "win32-x64", files: {} as never },
		}) as const;
	const resolve = async (git: boolean, path: string | null) =>
		(
			await resolveWindowsBashShell(
				process.env,
				(candidate) => git && candidate === first,
				() => path,
				"tool",
				locate,
			)
		).shell;
	const launcher = "C:\\Windows\\System32\\bash.exe";
	expect(await resolve(true, onPath)).toBe(first);
	expect(await resolve(false, onPath)).toBe(onPath);
	expect(await resolve(false, null)).toBe(bundled);
	expect(await resolve(false, launcher)).toBe(bundled);
	vi.stubEnv("SENPI_WINDOWS_SHELL", "installed");
	expect(await resolve(true, onPath)).toBe(first);
	expect(await resolve(false, null)).toBe(bundled);
});
