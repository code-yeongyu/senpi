import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { getShellConfig } from "../../src/harness/env/shell-config.ts";
import { bundledShellBlockedHint, mayHaveWslDistribution } from "../../src/harness/env/windows-bash.ts";
import { BUNDLED_BASH, BUNDLED_DIR, bundledShellIn, mayAskWsl, modelAnswers } from "./shell-resolve-model.ts";
import { createTempDir } from "./session-test-utils.ts";

vi.mock("../../src/harness/env/windows-bash.ts", { spy: true });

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

it("answers as the shell-resolve model for all 864 machines (senpi#9395)", async () => {
	const git = "C:\\Program Files\\Git\\bin\\bash.exe";
	const launcher = "C:\\Windows\\System32\\bash.exe";
	const onPath = { real: "C:\\msys\\bash.exe", wsl: launcher, "wsl-empty": launcher };
	const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
	const names = new Map([
		["settings", "custom"],
		["override", "override"],
		[git, "git-bash"],
		[onPath.real, "path-bash"],
		[onPath.wsl, "wsl-bash"],
		[BUNDLED_BASH, "bundled"],
		["/bin/bash", "system"],
	]);
	const options = [
		["reinstall", "optional dependencies"],
		["git", "git-scm.com"],
	] as const;
	const machines = modelAnswers("harness");
	const wrong = [];
	for (const { facts, expected, firstOption } of machines) {
		mayHaveDistribution.mockReset().mockReturnValue(facts.pathBash !== "wsl-empty");
		Object.defineProperty(process, "platform", {
			configurable: true,
			value: facts.platform === "win32" ? "win32" : "linux",
		});
		vi.stubEnv("SENPI_WINDOWS_SHELL", facts.mode);
		vi.stubEnv("SENPI_GIT_BASH_PATH", facts.override === "unset" ? undefined : "override");
		const present = new Set([
			"/bin/bash",
			...Object.values(onPath),
			...(facts.custom === "ok" ? ["settings"] : []),
			...(facts.override === "ok" ? ["override"] : []),
			...(facts.gitBash === "yes" ? [git] : []),
		]);
		const match = facts.pathBash === "none" ? undefined : onPath[facts.pathBash];
		const result = await getShellConfig(
			async () => (match ? { stdout: `${match}\r\n`, status: 0 } : { stdout: "", status: 1 }),
			facts.custom === "unset" ? undefined : "settings",
			async (path) => present.has(path),
			() => bundledShellIn(facts.bundled),
		);
		const answer = result.ok ? names.get(result.value.shell) : "error";
		const asked = mayHaveDistribution.mock.calls.length;
		// The WSL launcher takes its command on stdin; every other shell takes it as an argument.
		const transport = result.ok ? result.value.commandTransport : undefined;
		const line = result.ok ? "" : (/^ {2}1\. .*$/m.exec(result.error.message)?.[0] ?? "");
		const first = options.find(([, text]) => line.includes(text))?.[0] ?? "none";
		if (
			answer !== expected ||
			first !== firstOption ||
			transport !== (answer === "wsl-bash" ? "stdin" : undefined) ||
			asked > (mayAskWsl(facts) ? 1 : 0)
		)
			wrong.push({ ...facts, expected, answer, transport, firstOption, first, asked });
	}
	expect(machines).toHaveLength(864);
	expect(wrong).toEqual([]);
});

it("off Windows takes /bin/bash, then bash on PATH, then sh", async () => {
	Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
	const onPath = "/opt/bin/bash";
	const which = async (command: string, args: string[]) =>
		command === "which" && args[0] === "bash" ? { stdout: `${onPath}\n`, status: 0 } : { stdout: "", status: 1 };
	expect(shell(await getShellConfig(which, undefined, async () => true))).toBe("/bin/bash");
	expect(shell(await getShellConfig(which, undefined, async (path) => path === onPath))).toBe(onPath);
	expect(shell(await getShellConfig(runCommand, undefined, async () => false))).toBe("sh");
});

it("ends a refused bundled start with the documented hint", async () => {
	for (const mode of ["auto", "bundled"]) {
		vi.stubEnv("SENPI_WINDOWS_SHELL", mode);
		const result = await getShellConfig(
			runCommand,
			undefined,
			async () => false,
			() => bundledShellIn("corrupt"),
		);
		if (result.ok) throw new Error("expected error");
		expect(result.error.code).toBe("shell_unavailable");
		expect(result.error.message.endsWith(bundledShellBlockedHint(join(BUNDLED_DIR, "bash.exe")))).toBe(true);
	}
});

it("reaches the shell lookup through the NodeExecutionEnv option", async () => {
	vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
	const env = new NodeExecutionEnv({ cwd: process.cwd(), locateBundled: () => bundledShellIn("corrupt") });
	const result = await env.exec("echo x", undefined, BACKGROUND_CONTEXT);
	expect(result).toMatchObject({
		ok: false,
		error: { code: "shell_unavailable", message: expect.stringContaining(BUNDLED_DIR) },
	});
});

it.skipIf(platform?.value === "win32")("sends the command of a WSL launcher through stdin", async () => {
	// Off Windows the launcher's path is an ordinary file name, found from the working directory and through PATH.
	const dir = createTempDir();
	const wsl = "C:\\Windows\\System32\\bash.exe";
	writeFileSync(join(dir, wsl), '#!/bin/sh\n[ "$*" = -s ] && [ "$(cat)" = "echo x" ]\n', { mode: 0o755 });
	const cwd = process.cwd();
	vi.stubEnv("PATH", `${dir}:${process.env.PATH ?? ""}`);
	Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
	try {
		process.chdir(dir);
		const result = await new NodeExecutionEnv({ cwd: dir, shellPath: wsl }).exec(
			"echo x",
			undefined,
			BACKGROUND_CONTEXT,
		);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
	} finally {
		process.chdir(cwd);
	}
});

it("returns an unknown SENPI_WINDOWS_SHELL value as shell_unavailable instead of throwing", async () => {
	vi.stubEnv("SENPI_WINDOWS_SHELL", "Bundled");
	const result = await getShellConfig(runCommand, undefined, async () => true);
	expect(result).toMatchObject({
		ok: false,
		error: { code: "shell_unavailable", message: expect.stringMatching(/SENPI_WINDOWS_SHELL.*auto.*bundled/) },
	});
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
		() => ({ kind: "missing", searched: ["beside", "package"], install: "npm" }),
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
		() => ({ kind: "missing", searched: ["beside", "package"], install: "npm" }),
	);
	expect(result.ok).toBe(false);
	if (result.ok) throw new Error("expected error");
	expect(result.error.message).toMatch(/Program Files[\s\S]*beside[\s\S]*package[\s\S]*reinstall/);
});
