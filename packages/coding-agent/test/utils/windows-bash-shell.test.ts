import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getShellConfig } from "../../src/utils/shell.ts";

vi.mock("node:fs", async (original) => {
	const fs = await original<typeof import("node:fs")>();
	return { ...fs, existsSync: (path: string) => path === "C:\\Windows\\System32\\bash.exe" || fs.existsSync(path) };
});
const where = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (original) => ({
	...(await original<typeof import("node:child_process")>()),
	spawnSync: where,
}));
const platform = Object.getOwnPropertyDescriptor(process, "platform");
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
	where.mockReturnValue({ status: 0, stdout: `${onPath}\r\n` });
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	where.mockReset();
	rmSync(root, { recursive: true, force: true });
});
it("Git Bash under ProgramFiles wins", () => {
	create(first);
	create(second);
	expect(getShellConfig()).toEqual({ shell: first, args: ["-c"], kind: "bash" });
});
it("ProgramFiles(x86) is second", () => {
	create(second);
	expect(getShellConfig().shell).toBe(second);
});
it("uses PATH after both Git Bash locations", () => {
	expect(getShellConfig().shell).toBe(onPath);
});
it("sends commands to System32 bash over stdin", () => {
	const shell = "C:\\Windows\\System32\\bash.exe";
	where.mockReturnValue({ status: 0, stdout: shell });
	expect(getShellConfig()).toEqual({ shell, args: ["-s"], commandTransport: "stdin", kind: "bash" });
});
it("shellPath wins over SENPI_GIT_BASH_PATH and neither missing path falls through", () => {
	create(first);
	vi.stubEnv("SENPI_GIT_BASH_PATH", create(second));
	expect(getShellConfig(onPath).shell).toBe(onPath);
	expect(getShellConfig().shell).toBe(second);
	const missing = join(root, "missing");
	expect(() => getShellConfig(missing)).toThrow(`Custom shell path not found: ${missing}`);
	vi.stubEnv("SENPI_GIT_BASH_PATH", missing);
	expect(() => getShellConfig()).toThrow(`SENPI_GIT_BASH_PATH points to a missing shell: ${missing}`);
});
it("no bash throws the current message", () => {
	where.mockReturnValue({ status: 1, stdout: "" });
	expect(() => getShellConfig()).toThrow(
		new Error(
			`No bash shell found. Options:\n  1. Install Git for Windows: https://git-scm.com/download/win\n  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n  3. Set shellPath in settings.json\n\nSearched Git Bash in:\n  ${first}\n  ${second}`,
		),
	);
});
