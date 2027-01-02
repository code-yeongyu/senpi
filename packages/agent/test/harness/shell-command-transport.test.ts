import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBashShellConfig, getBundledShellConfig, shellInvocation } from "../../src/harness/env/windows-bash.ts";

const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";
const platform = Object.getOwnPropertyDescriptor(process, "platform");

/** Hands `command` to the real bash of this machine in the way chosen for Git Bash on Windows. */
function runLikeGitBash(command: string, extraEnv: Record<string, string> = {}) {
	const { args, env, stdin } = shellInvocation(getBashShellConfig(GIT_BASH), command);
	const { stdout, stderr, status } = spawnSync("bash", args, {
		encoding: "utf8",
		env: { PATH: process.env.PATH, ...extraEnv, ...env },
		input: stdin ?? "",
	});
	return { stdout, stderr, status, args };
}

// senpi#9822: Git Bash parses its command line again. It cuts a quoted argument near 8 KB and turns \\ into \.
describe("a command for Git Bash on Windows", () => {
	beforeEach(() => Object.defineProperty(process, "platform", { configurable: true, value: "win32" }));
	afterEach(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
	});

	it.each([
		[
			"a long comment before the last line",
			`printf 'START\\n'; # ${"a".repeat(8_300)}\nprintf 'DONE\\n'`,
			"START\nDONE\n",
		],
		["a long heredoc", `cat <<'EOF' | wc -c | tr -d ' '\n${"plain words here\n".repeat(530)}EOF`, "9010\n"],
		["doubled backslashes", String.raw`printf '%s\n' 'a\\b'`, "a\\\\b\n"],
		["100 KB", `# ${"x".repeat(100_000)}\nprintf ok`, "ok"],
		["a leading dash", "-n 2>/dev/null; printf after", "after"],
	])("arrives whole: %s", (_name, command, expected) => {
		const { stdout, args } = runLikeGitBash(command);
		expect(stdout).toBe(expected);
		// Nothing of the command may be on the command line.
		expect(args.join(" ").length).toBeLessThan(300);
	});

	it("is not visible to the programs it starts, and keeps its line numbers and exit code", () => {
		const run = runLikeGitBash(
			'env | grep -c SENPI_SHELL_COMMAND; printf "%s\\n" "$LINENO"\nprintf "%s\\n" "$LINENO"\nexit 7',
		);
		expect(run).toMatchObject({ stdout: "0\n1\n2\n", status: 7 });
	});

	it("fails when the command was not passed", () => {
		const { args } = shellInvocation(getBashShellConfig(GIT_BASH), "printf ran");
		const { stdout, stderr, status } = spawnSync("bash", args, { encoding: "utf8", env: { PATH: process.env.PATH } });
		expect(stdout).toBe("");
		expect(stderr).toContain("SENPI_SHELL_COMMAND");
		expect(status).not.toBe(0);
	});

	it.each([
		["Git's sh.exe", "C:\\Program Files\\Git\\bin\\sh.exe", "env"],
		["the WSL launcher", "C:\\Windows\\System32\\bash.exe", "stdin"],
		["the Store alias of WSL", "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", "stdin"],
		[
			"another program in WindowsApps, which may start WSL",
			"C:\\Program Files\\WindowsApps\\Ubuntu\\bash.exe",
			"argv",
		],
		["another shell", "C:\\tools\\zsh.exe", "argv"],
	])("goes to %s as before or through the environment", (_name, shell, expected) => {
		const { args, env, stdin } = shellInvocation(getBashShellConfig(shell), "echo hi");
		expect(env ? "env" : stdin === undefined ? "argv" : "stdin").toBe(expected);
		expect(args.includes("echo hi")).toBe(expected === "argv");
	});

	it("goes to the bundled shell through the environment: a Windows command line is limited (senpi#10142)", () => {
		const { args, env, stdin } = shellInvocation(getBundledShellConfig("C:\\s\\bash.exe"), "echo hi");
		expect(env).toEqual({ SENPI_SHELL_COMMAND: "echo hi", SENPI_SHELL_ANSWER: "inherit" });
		expect([args.join(" ").includes("echo hi"), stdin]).toEqual([false, undefined]);
	});
});

it("goes to bash as an argument on other platforms", () => {
	expect(shellInvocation(getBashShellConfig("/bin/bash"), "echo hi")).toEqual({ args: ["-c", "echo hi"] });
});
