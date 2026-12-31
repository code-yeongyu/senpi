import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";
import { getShellConfig } from "../../src/harness/env/shell-config.ts";
import {
	bundledShellBlockedHint,
	chooseBashMatch,
	getBashShellConfig,
	isWslLauncherPath,
	mayHaveWslDistribution,
	wslLauncherFailureHint,
} from "../../src/harness/env/windows-bash.ts";
import {
	BUNDLED_BASH,
	BUNDLED_DIR,
	brokenWslAnswers,
	bundledShellIn,
	mayAskWsl,
	modelAnswers,
	type WhereMatchFacts,
	whereMatchAnswers,
} from "./shell-resolve-model.ts";
import { createTempDir } from "./session-test-utils.ts";

vi.mock("../../src/harness/env/windows-bash.ts", { spy: true });

const platform = Object.getOwnPropertyDescriptor(process, "platform");
const arch = Object.getOwnPropertyDescriptor(process, "arch");
const WSL_LAUNCHER = "C:\\Windows\\System32\\bash.exe";
const STORE_ALIAS = "C:\\Users\\Jane\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
const MSYS = "C:\\msys64\\usr\\bin\\bash.exe";
const GIT = "C:\\Program Files\\Git\\bin\\bash.exe";
const wherePaths = (facts: WhereMatchFacts) =>
	facts.pathMore === "real"
		? [WSL_LAUNCHER, MSYS]
		: facts.pathMore === "alias"
			? [WSL_LAUNCHER, STORE_ALIAS]
			: [WSL_LAUNCHER, STORE_ALIAS, MSYS];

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
	manifest: { target: "win32-x64" as const, files: {} as never },
});

/** WSL reads its command from stdin, Git Bash and MSYS2 from the environment (senpi#9822), every other shell from argv. */
const transportOf = (answer: string | undefined) =>
	answer === "wsl-bash" ? "stdin" : answer === "git-bash" || answer === "path-bash" ? "env" : undefined;

it("answers as the shell-resolve model for all 1296 machines (senpi#9395)", async () => {
	const git = "C:\\Program Files\\Git\\bin\\bash.exe";
	const launcher = "C:\\Windows\\System32\\bash.exe";
	const onPath = { real: "C:\\msys\\bash.exe", wsl: launcher, "wsl-empty": launcher, "wsl-broken": launcher };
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
		const chosen = result.ok ? result.value.commandTransport : undefined;
		const transport = typeof chosen === "object" ? "env" : chosen;
		const line = result.ok ? "" : (/^ {2}1\. .*$/m.exec(result.error.message)?.[0] ?? "");
		const first = options.find(([, text]) => line.includes(text))?.[0] ?? "none";
		if (
			answer !== expected ||
			first !== firstOption ||
			transport !== transportOf(answer) ||
			asked > (mayAskWsl(facts, "harness") ? 1 : 0)
		)
			wrong.push({ ...facts, expected, answer, transport, firstOption, first, asked });
	}
	expect(machines).toHaveLength(1296);
	expect(wrong).toEqual([]);
});

it("answers as the shell-resolve model for several where matches, including the Store alias", async () => {
	const machines = whereMatchAnswers("harness");
	const names = new Map([
		[WSL_LAUNCHER, "wsl-bash"],
		[STORE_ALIAS, "wsl-bash"],
		[MSYS, "path-bash"],
		[BUNDLED_BASH, "bundled"],
		[GIT, "git-bash"],
	]);
	const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
	const wrong = [];
	for (const { facts, expected, firstOption } of machines) {
		const paths = wherePaths(facts);
		const present = new Set([...paths, ...(facts.gitBash === "yes" ? [GIT] : [])]);
		mayHaveDistribution.mockReset().mockReturnValue(facts.pathBash !== "wsl-empty");
		vi.stubEnv("SENPI_WINDOWS_SHELL", facts.mode);
		vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
		const result = await getShellConfig(
			async (command, args) =>
				command === "where" && args[0] === "bash.exe"
					? { stdout: `${paths.join("\r\n")}\r\n`, status: 0 }
					: { stdout: "", status: 1 },
			undefined,
			async (path) => present.has(path),
			() => bundledShellIn(facts.bundled),
		);
		const answer = result.ok ? names.get(result.value.shell) : "error";
		const asked = mayHaveDistribution.mock.calls.length;
		const chosen = result.ok ? result.value.commandTransport : undefined;
		const transport = typeof chosen === "object" ? "env" : chosen;
		const line = result.ok ? "" : (/^ {2}1\. .*$/m.exec(result.error.message)?.[0] ?? "");
		const first = line.includes("optional dependencies")
			? "reinstall"
			: line.includes("git-scm.com")
				? "git"
				: "none";
		if (
			answer !== expected ||
			first !== firstOption ||
			transport !== transportOf(answer) ||
			asked > (mayAskWsl(facts, "harness") ? 1 : 0)
		)
			wrong.push({ ...facts, expected, answer, transport, firstOption, first, asked });
	}
	expect(machines).toHaveLength(108);
	expect(wrong).toEqual([]);
});

it("off Windows takes the bundled shell, /bin/bash, then bash on PATH, then sh", async () => {
	Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
	const onPath = "/opt/bin/bash";
	const which = async (command: string, args: string[]) =>
		command === "which" && args[0] === "bash" ? { stdout: `${onPath}\n`, status: 0 } : { stdout: "", status: 1 };
	const any = async () => true;
	const bundled = () => found("bundled/bash");
	expect(shell(await getShellConfig(which, undefined, any, bundled))).toBe("bundled/bash");
	expect(shell(await getShellConfig(which, "system", any, bundled))).toBe("/bin/bash");
	vi.stubEnv("SENPI_SHELL", "system");
	expect(shell(await getShellConfig(which, undefined, any, bundled))).toBe("/bin/bash");
	vi.stubEnv("SENPI_SHELL", undefined);
	expect(shell(await getShellConfig(which, undefined, any))).toBe("/bin/bash");
	expect(shell(await getShellConfig(which, undefined, async (path) => path === onPath))).toBe(onPath);
	expect(shell(await getShellConfig(runCommand, undefined, async () => false))).toBe("sh");
});

it("ends a refused bundled start with the documented hint", async () => {
	for (const mode of ["auto", "installed", "bundled"]) {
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

it("takes the bundled shell after a real bash of the machine and before the WSL launcher (senpi#10133)", async () => {
	const git = "C:\\Program Files\\Git\\bin\\bash.exe";
	const pathBash = "C:\\msys\\bash.exe";
	const bundled = () => found("bundled/bash.exe");
	const runPath = async () => ({ stdout: `${pathBash}\r\n`, status: 0 });
	expect(shell(await getShellConfig(runPath, undefined, async (path) => path === git, bundled))).toBe(git);
	expect(shell(await getShellConfig(runPath, undefined, async (path) => path === pathBash, bundled))).toBe(pathBash);
	expect(shell(await getShellConfig(runCommand, undefined, async () => false, bundled))).toBe("bundled/bash.exe");
	const launcher = "C:\\Windows\\System32\\bash.exe";
	const runLauncher = async () => ({ stdout: `${launcher}\r\n`, status: 0 });
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	expect(shell(await getShellConfig(runLauncher, undefined, async (path) => path === launcher, bundled))).toBe(
		"bundled/bash.exe",
	);
	expect(shell(await getShellConfig(runLauncher, "system", async (path) => path === launcher, bundled))).toBe(
		launcher,
	);
});

// Finding 4: a WSL launcher known to have no distribution counts as no shell, so the recovery message is shown.
it("treats a WSL launcher known to have no distribution as no shell", async () => {
	const launcher = "C:\\Windows\\System32\\bash.exe";
	const whereLauncher = async (command: string, args: string[]) =>
		command === "where" && args[0] === "bash.exe"
			? { stdout: `${launcher}\r\n`, status: 0 }
			: { stdout: "", status: 1 };
	vi.mocked(mayHaveWslDistribution).mockReturnValue(false);
	const result = await getShellConfig(
		whereLauncher,
		undefined,
		async (path) => path === launcher,
		() => bundledShellIn("corrupt"),
	);
	if (result.ok) throw new Error("expected shell_unavailable");
	expect(result.error.code).toBe("shell_unavailable");
	expect(result.error.message.endsWith(bundledShellBlockedHint(join(BUNDLED_DIR, "bash.exe")))).toBe(true);
});

// Finding 9: `where` can list a real bash after the WSL launcher, and that one must be used.
it("takes the first where match that is not the WSL launcher", async () => {
	const launcher = "C:\\Windows\\System32\\bash.exe";
	const msys = "C:\\msys64\\usr\\bin\\bash.exe";
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	const result = await getShellConfig(
		async (command, args) =>
			command === "where" && args[0] === "bash.exe"
				? { stdout: `${launcher}\r\n${msys}\r\n`, status: 0 }
				: { stdout: "", status: 1 },
		undefined,
		async (path) => path === launcher || path === msys,
		() => bundledShellIn("absent"),
	);
	expect(result.ok && result.value.shell).toBe(msys);
});

it("answers as the model for a registered but broken WSL and names the bundled shell only when it fails beside a usable one", async () => {
	const machines = brokenWslAnswers("harness");
	const names = new Map([
		[WSL_LAUNCHER, "wsl-bash"],
		[MSYS, "path-bash"],
		[BUNDLED_BASH, "bundled"],
		[GIT, "git-bash"],
	]);
	const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
	const wrong = [];
	for (const { facts, expected, wayOut } of machines) {
		const present = new Set([WSL_LAUNCHER, ...(facts.gitBash === "yes" ? [GIT] : [])]);
		mayHaveDistribution.mockReset().mockReturnValue(true);
		vi.stubEnv("SENPI_WINDOWS_SHELL", facts.mode);
		vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
		const result = await getShellConfig(
			async (command, args) =>
				command === "where" && args[0] === "bash.exe"
					? { stdout: `${WSL_LAUNCHER}\r\n`, status: 0 }
					: { stdout: "", status: 1 },
			undefined,
			async (path) => present.has(path),
			() => bundledShellIn(facts.bundled),
		);
		const answer = result.ok ? names.get(result.value.shell) : "error";
		const hint = result.ok ? result.value.failureHint : undefined;
		const asked = mayHaveDistribution.mock.calls.length;
		if (
			answer !== expected ||
			(hint !== undefined) !== (wayOut === "bundled") ||
			(hint !== undefined && !hint.includes("SENPI_WINDOWS_SHELL=bundled")) ||
			asked > (mayAskWsl(facts, "harness") ? 1 : 0)
		)
			wrong.push({ ...facts, expected, answer, wayOut, hint, asked });
	}
	expect(machines).toHaveLength(18);
	expect(wrong).toEqual([]);
});

it("treats the Store WindowsApps bash.exe alias as a WSL launcher with stdin transport", () => {
	expect(isWslLauncherPath(STORE_ALIAS)).toBe(true);
	expect(getBashShellConfig(STORE_ALIAS)).toEqual({
		shell: STORE_ALIAS,
		args: ["-s"],
		commandTransport: "stdin",
	});
	expect(chooseBashMatch([WSL_LAUNCHER, STORE_ALIAS])).toBe(WSL_LAUNCHER);
	expect(chooseBashMatch([WSL_LAUNCHER, STORE_ALIAS, MSYS])).toBe(MSYS);
});

it("takes a real bash after the System32 launcher and the Store alias (finding 9)", async () => {
	const paths = [WSL_LAUNCHER, STORE_ALIAS, MSYS];
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	const result = await getShellConfig(
		async (command, args) =>
			command === "where" && args[0] === "bash.exe"
				? { stdout: `${paths.join("\r\n")}\r\n`, status: 0 }
				: { stdout: "", status: 1 },
		undefined,
		async (path) => paths.includes(path),
		() => bundledShellIn("absent"),
	);
	expect(result.ok && result.value.shell).toBe(MSYS);
});

it("keeps the first launcher when PATH lists only the two WSL launchers (finding 9)", async () => {
	vi.stubEnv("SENPI_WINDOWS_SHELL", "installed");
	const paths = [WSL_LAUNCHER, STORE_ALIAS];
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	const result = await getShellConfig(
		async (command, args) =>
			command === "where" && args[0] === "bash.exe"
				? { stdout: `${paths.join("\r\n")}\r\n`, status: 0 }
				: { stdout: "", status: 1 },
		undefined,
		async (path) => paths.includes(path),
		() => bundledShellIn("ok"),
	);
	expect(result.ok && result.value).toEqual({
		shell: WSL_LAUNCHER,
		args: ["-s"],
		commandTransport: "stdin",
		failureHint: wslLauncherFailureHint(),
	});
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
