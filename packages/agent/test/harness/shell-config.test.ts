import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getShellConfig } from "../../src/harness/env/shell-config.ts";

const platform = Object.getOwnPropertyDescriptor(process, "platform");
const arch = Object.getOwnPropertyDescriptor(process, "arch");

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	Object.defineProperty(process, "arch", { configurable: true, value: "x64" });
	vi.stubEnv("ProgramFiles", "C:\\Program Files");
	vi.stubEnv("ProgramFiles(x86)", "C:\\Program Files (x86)");
	vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
	vi.stubEnv("SENPI_WINDOWS_SHELL", undefined);
});

afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	if (arch) Object.defineProperty(process, "arch", arch);
	vi.unstubAllEnvs();
});

const runCommand = async (): Promise<{ stdout: string; status: number | null }> => ({ stdout: "", status: 1 });
function shell(result: Awaited<ReturnType<typeof getShellConfig>>): string {
	if (!result.ok) throw result.error;
	return result.value.shell;
}
const found = (bash: string) => ({
	kind: "found" as const,
	dir: "bundled",
	bash,
	sh: "bundled/sh.exe",
	manifest: { target: "win32-x64" as const, files: {} as never },
});

it("preserves shellPath and SENPI_GIT_BASH_PATH precedence", async () => {
	const exists = async (path: string) => path === "settings" || path === "override";
	const settings = await getShellConfig(runCommand, "settings", exists, () => found("bundled"));
	expect(settings.ok && settings.value).toEqual({
		shell: "settings",
		args: ["-c"],
	});
	vi.stubEnv("SENPI_GIT_BASH_PATH", "override");
	expect(shell(await getShellConfig(runCommand, undefined, exists, () => found("bundled")))).toBe("override");
});

it("forced bundled wins and reports a missing bundled shell", async () => {
	vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
	const bundled = await getShellConfig(
		runCommand,
		undefined,
		async () => true,
		() => found("bundled/bash.exe"),
	);
	expect(bundled.ok && bundled.value).toEqual({
		shell: "bundled/bash.exe",
		args: ["-c"],
	});
	const missing = await getShellConfig(
		runCommand,
		undefined,
		async () => false,
		() => ({ kind: "missing", searched: ["beside", "package"] }),
	);
	expect(missing.ok).toBe(false);
	if (missing.ok) throw new Error("expected error");
	expect(missing.error.message).toMatch(/SENPI_WINDOWS_SHELL=bundled[\s\S]*beside[\s\S]*package/);
});

it("auto mode keeps Git Bash and PATH ahead of bundled, then falls back to bundled", async () => {
	const git = "C:\\Program Files\\Git\\bin\\bash.exe";
	const pathBash = "C:\\msys\\bash.exe";
	const bundled = () => found("bundled/bash.exe");
	const runPath = async () => ({ stdout: `${pathBash}\r\n`, status: 0 });
	expect(shell(await getShellConfig(runPath, undefined, async (path) => path === git, bundled))).toBe(git);
	expect(shell(await getShellConfig(runPath, undefined, async (path) => path === pathBash, bundled))).toBe(pathBash);
	expect(shell(await getShellConfig(runCommand, undefined, async () => false, bundled))).toBe("bundled/bash.exe");
});

it("lists Git Bash and bundled paths when everything is unavailable", async () => {
	const result = await getShellConfig(
		runCommand,
		undefined,
		async () => false,
		() => ({ kind: "missing", searched: ["beside", "package"] }),
	);
	expect(result.ok).toBe(false);
	if (result.ok) throw new Error("expected error");
	expect(result.error.message).toMatch(/Program Files[\s\S]*beside[\s\S]*package[\s\S]*reinstall/);
});
