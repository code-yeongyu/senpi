import { bundledShellBlockedHint } from "@earendil-works/pi-agent-core/node";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BUNDLED_BASH, BUNDLED_DIR, bundledShellIn } from "../../../agent/test/harness/shell-resolve-model.ts";
import { executeBashWithOperations } from "../../src/core/bash-executor.ts";
import type { TerminalToolContext } from "../../src/core/extensions/builtin/terminal/tools/context.ts";
import { spawnCommandSession } from "../../src/core/extensions/builtin/terminal/tools/spawn.ts";
import { createLocalBashOperations } from "../../src/core/tools/bash.ts";
import type { ToolMachine } from "../../src/core/tools/machine.ts";
import * as bundledShell from "../../src/utils/bundled-shell.ts";

// senpi#9395: what the product attaches to bash (redirect mapping, launch options, the no-shell error) also holds for
// the bundled Windows shell.
const platform = Object.getOwnPropertyDescriptor(process, "platform");
// Any existing file serves as an installed bash; only its path reaches the request.
const INSTALLED_BASH = process.execPath;
const HINT = bundledShellBlockedHint(join(BUNDLED_DIR, "bash.exe"));

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
	vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
	vi.spyOn(bundledShell, "locateBundledWindowsShell").mockResolvedValue(bundledShellIn("ok"));
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

function recordingMachine() {
	const exec = vi.fn(async (_request: Record<string, unknown>) => ({ exitCode: 0, timedOut: false }));
	const ops = { info: { host: () => ({ os: "win32" }) }, process: { exec } };
	return { exec, machine: { ops, context: () => ({}) } as unknown as ToolMachine };
}

async function execRequest(shellPath?: string) {
	const { exec, machine } = recordingMachine();
	await createLocalBashOperations({ shellPath, machine }).exec("echo x >nul 2>nul", process.cwd(), {
		onData: () => {},
		timeout: 7,
		env: { KEPT: "1" },
	});
	// onOutput is a closure made for each call; every other field must match.
	const { shell, onOutput, ...rest } = exec.mock.calls[0]?.[0] ?? {};
	return { shell, rest };
}

function terminal(shellPath?: string) {
	const create = vi.fn(async (_shell: string, _options: Record<string, unknown>) => ({
		id: "bash_1",
		runtime: { session: { pid: undefined } },
	}));
	const context = {
		manager: { create },
		cwd: process.cwd(),
		shellPath,
		getEnv: () => ({ KEPT: "1" }),
		redactSecretsInOutput: true,
	} as unknown as TerminalToolContext;
	return { create, context };
}

async function sessionOptions(shellPath?: string) {
	const { create, context } = terminal(shellPath);
	await spawnCommandSession(context, { command: "echo x >nul 2>nul", cols: 80, rows: 24, timeoutMs: 7000 });
	const { command, onTreeKillFallback, ...rest } = create.mock.calls[0]?.[1] ?? {};
	return { command, rest };
}

it("maps nul redirects and launches the bash tool as Git Bash does", async () => {
	const [own, git] = [await execRequest(), await execRequest(INSTALLED_BASH)];
	expect(own.shell).toMatchObject({
		path: BUNDLED_BASH,
		commandTransport: { env: "SENPI_SHELL_COMMAND" },
		env: { SENPI_SHELL_ANSWER: "inherit" },
	});
	expect(own.rest).toEqual(git.rest);
	expect(own.rest).toMatchObject({ command: "echo x >/dev/null 2>/dev/null", timeoutMs: 7000, env: { KEPT: "1" } });
});

it("starts a terminal session with the options Git Bash gets", async () => {
	const [own, git] = [await sessionOptions(), await sessionOptions(INSTALLED_BASH)];
	expect(own.command).toBe(BUNDLED_BASH);
	const env = {
		KEPT: "1",
		SENPI_SHELL_COMMAND: "echo x >/dev/null 2>/dev/null",
		SENPI_SHELL_ANSWER: "inherit",
	};
	expect({ ...own.rest, args: [] }).toEqual({ ...git.rest, args: [], env: expect.objectContaining(env) });
	expect(own.rest).toMatchObject({ redactSecretsInOutput: true });
});

it("types the command of a terminal session into the WSL launcher (senpi#9159)", async () => {
	const wsl = "C:\\Windows\\System32\\bash.exe";
	const exists = fs.existsSync;
	vi.spyOn(fs, "existsSync").mockImplementation((path) => path === wsl || exists(path));
	syncBuiltinESMExports();
	const { create, context } = terminal(wsl);
	const write = vi.fn();
	create.mockResolvedValue({ id: "bash_1", runtime: { session: { pid: undefined, write } } } as never);
	await spawnCommandSession(context, { command: "echo x", cols: 80, rows: 24 });
	expect(create.mock.calls[0]?.[1]).toMatchObject({ command: wsl, args: ["-s"] });
	expect(write.mock.calls).toEqual([["echo x\n"]]);
});

it("explains a refused start from the bash tool, a `!` command and a terminal session, and starts nothing", async () => {
	vi.mocked(bundledShell.locateBundledWindowsShell).mockResolvedValue(bundledShellIn("corrupt"));
	const { exec, machine } = recordingMachine();
	const operations = createLocalBashOperations({ machine });
	const { create, context } = terminal();
	const outcomes = await Promise.allSettled([
		operations.exec("echo x", process.cwd(), { onData: () => {} }),
		executeBashWithOperations("echo x", process.cwd(), operations),
		spawnCommandSession(context, { command: "echo x", cols: 80, rows: 24 }),
	]);
	const messages = outcomes.map((outcome) => (outcome.status === "rejected" ? String(outcome.reason.message) : "ran"));
	expect(messages.map((message) => message.endsWith(HINT))).toEqual([true, true, true]);
	expect(exec).not.toHaveBeenCalled();
	expect(create).not.toHaveBeenCalled();
});
