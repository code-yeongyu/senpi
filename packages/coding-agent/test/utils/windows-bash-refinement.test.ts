import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	BUNDLED_BASH,
	BUNDLED_DIR,
	brokenWslAnswers,
	bundledShellIn,
	type MachineFacts,
	mayAskWsl,
	type ModelCaller,
	modelAnswers,
	type WhereMatchFacts,
	whereMatchAnswers,
} from "../../../agent/test/harness/shell-resolve-model.ts";
import {
	bundledShellBlockedHint,
	mayHaveWslDistribution,
	wslLauncherFailureHint,
} from "../../../agent/src/harness/env/windows-bash.ts";
import { runConfigCommand } from "../../src/core/resolve-config-command.ts";
import * as bundledShell from "../../src/utils/bundled-shell.ts";
import { getShellConfig } from "../../src/utils/shell.ts";

vi.mock("../../../agent/src/harness/env/windows-bash.ts", { spy: true });

// senpi#9395: the bash tool and `!` config commands resolve the shell exactly as specs/tla/shell-resolve.tla.ts says.
const SETTINGS = "D:\\settings\\bash.exe";
const OVERRIDE = "D:\\override\\bash.exe";
const GIT = "C:\\Program Files\\Git\\bin\\bash.exe";
const WSL = "C:\\Windows\\System32\\bash.exe";
const WINDOWS_APPS = "C:\\Users\\Jane\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
const ON_PATH = { real: "C:\\msys\\bash.exe", wsl: WSL, "wsl-empty": WSL, "wsl-broken": WSL };
const NAMES = new Map([
	[SETTINGS, "custom"],
	[OVERRIDE, "override"],
	[GIT, "git-bash"],
	[ON_PATH.real, "path-bash"],
	[WSL, "wsl-bash"],
	[WINDOWS_APPS, "wsl-bash"],
	[BUNDLED_BASH, "bundled"],
	["/bin/bash", "system"],
]);
const wherePaths = (facts: WhereMatchFacts) =>
	facts.pathMore === "real"
		? [WSL, ON_PATH.real]
		: facts.pathMore === "alias"
			? [WSL, WINDOWS_APPS]
			: [WSL, WINDOWS_APPS, ON_PATH.real];

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let bundled: MachineFacts["bundled"];
let present: Set<string>;
let onPath: string | undefined;
let started: string[];

beforeEach(() => {
	vi.spyOn(bundledShell, "locateBundledWindowsShell").mockImplementation(async () => bundledShellIn(bundled));
	vi.stubEnv("ProgramFiles", "C:\\Program Files");
	vi.stubEnv("ProgramFiles(x86)", undefined);
	const exists = fs.existsSync;
	vi.spyOn(fs, "existsSync").mockImplementation((path) =>
		typeof path === "string" && NAMES.has(path) ? present.has(path) : exists(path),
	);
	vi.spyOn(childProcess, "spawnSync").mockImplementation(() => {
		const stdout = onPath ? `${onPath}\r\n` : "";
		return { pid: 1, status: onPath ? 0 : 1, stdout, stderr: "", signal: null, output: [null, stdout, ""] };
	});
	const spawn = (file: string, _args: readonly string[], options: { shell?: boolean }) => {
		started.push(options.shell ? "platform" : (NAMES.get(file) ?? file));
		const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: new PassThrough() });
		child.stdout.end("value");
		child.stdout.on("end", () => child.emit("close", 0));
		return child as unknown as childProcess.ChildProcess;
	};
	vi.spyOn(childProcess, "spawn").mockImplementation(spawn as typeof childProcess.spawn);
	syncBuiltinESMExports();
});

afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
});

function become(facts: MachineFacts): void {
	Object.defineProperty(process, "platform", {
		configurable: true,
		value: facts.platform === "win32" ? "win32" : "linux",
	});
	vi.stubEnv("SENPI_WINDOWS_SHELL", facts.mode);
	vi.stubEnv("SENPI_GIT_BASH_PATH", facts.override === "unset" ? undefined : OVERRIDE);
	bundled = facts.bundled;
	onPath = facts.pathBash === "none" ? undefined : ON_PATH[facts.pathBash];
	present = new Set([
		"/bin/bash",
		...(facts.custom === "ok" ? [SETTINGS] : []),
		...(facts.override === "ok" ? [OVERRIDE] : []),
		...(facts.gitBash === "yes" ? [GIT] : []),
		...(onPath ? [onPath] : []),
	]);
	started = [];
}

async function toolAnswer(facts: MachineFacts): Promise<string | undefined> {
	try {
		return NAMES.get((await getShellConfig(facts.custom === "unset" ? undefined : SETTINGS)).shell);
	} catch {
		return "error";
	}
}

/** What a config command ran through; a command that started nothing and has no value is the model's error. */
async function configAnswer(): Promise<string | undefined> {
	const value = await runConfigCommand("!helper");
	return started.length === 0 && value === undefined ? "error" : started.join();
}

it("answers shellPath system as the model answers the installed mode, whatever the variable says (senpi#10005)", async () => {
	const machines = modelAnswers("tool").filter(({ facts }) => facts.mode === "installed" && facts.custom === "unset");
	const wrong = [];
	for (const { facts, expected } of machines) {
		for (const mode of ["auto", "bundled"] as const) {
			become({ ...facts, mode });
			vi.mocked(mayHaveWslDistribution).mockReturnValue(facts.pathBash !== "wsl-empty");
			let answer: string | undefined;
			try {
				answer = NAMES.get((await getShellConfig("system")).shell);
			} catch {
				answer = "error";
			}
			if (answer !== expected) wrong.push({ ...facts, mode, expected, answer });
		}
	}
	expect(machines.length).toBeGreaterThan(0);
	expect(wrong).toEqual([]);
});

it.each<[ModelCaller, (facts: MachineFacts) => Promise<string | undefined>]>([
	["tool", toolAnswer],
	["config", configAnswer],
])("caller %s answers as the model for all 1296 machines", async (caller, answerOn) => {
	const machines = modelAnswers(caller);
	const wrong = [];
	const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
	for (const { facts, expected } of machines) {
		become(facts);
		mayHaveDistribution.mockReset().mockReturnValue(facts.pathBash !== "wsl-empty");
		const answer = await answerOn(facts);
		const asked = mayHaveDistribution.mock.calls.length;
		if (answer !== expected || asked > (mayAskWsl(facts, caller) ? 1 : 0))
			wrong.push({ ...facts, expected, answer, asked });
	}
	expect(machines).toHaveLength(1296);
	expect(wrong).toEqual([]);
});

it.each<ModelCaller>(["tool", "config"])(
	"caller %s answers as the model for several where matches, including the Store alias",
	async (caller) => {
		const machines = whereMatchAnswers(caller);
		const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
		const wrong = [];
		for (const { facts, expected, firstOption } of machines) {
			const paths = wherePaths(facts);
			const presentPaths = new Set([...paths, ...(facts.gitBash === "yes" ? [GIT] : [])]);
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			vi.stubEnv("SENPI_WINDOWS_SHELL", facts.mode);
			vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
			bundled = facts.bundled;
			vi.mocked(fs.existsSync).mockImplementation((path) => presentPaths.has(String(path)));
			vi.mocked(childProcess.spawnSync).mockImplementation(() => {
				const stdout = `${paths.join("\r\n")}\r\n`;
				return { pid: 1, status: 0, stdout, stderr: "", signal: null, output: [null, stdout, ""] } as never;
			});
			mayHaveDistribution.mockReset().mockReturnValue(facts.pathBash !== "wsl-empty");
			let shell: Awaited<ReturnType<typeof getShellConfig>> | undefined;
			let error: string | undefined;
			try {
				shell = await getShellConfig(undefined, caller === "config" ? { caller: "config" } : undefined);
			} catch (caught) {
				error = caught instanceof Error ? caught.message : String(caught);
			}
			const answer = shell ? NAMES.get(shell.shell) : "error";
			const line = error ? (/^ {2}1\. .*$/m.exec(error)?.[0] ?? "") : "";
			const first = line.includes("optional dependencies")
				? "reinstall"
				: line.includes("git-scm.com")
					? "git"
					: "none";
			const asked = mayHaveDistribution.mock.calls.length;
			const chosen = shell?.commandTransport;
			const transport = typeof chosen === "object" ? "env" : chosen;
			// WSL reads its command from stdin, Git Bash, MSYS2 (senpi#9822) and the bundled shell (senpi#10142) from the environment.
			const expectedTransport =
				answer === "wsl-bash"
					? "stdin"
					: answer === "git-bash" || answer === "path-bash" || answer === "bundled"
						? "env"
						: undefined;
			if (
				answer !== expected ||
				first !== firstOption ||
				transport !== expectedTransport ||
				asked > (mayAskWsl(facts, caller) ? 1 : 0)
			)
				wrong.push({ ...facts, expected, answer, first, firstOption, transport, asked });
		}
		expect(machines).toHaveLength(108);
		expect(wrong).toEqual([]);
	},
);

// Finding 4: a WSL launcher known to have no distribution counts as no shell, so the recovery message is shown.
it("a known-empty WSL launcher hides no recovery message behind a corrupt bundle", async () => {
	become({
		platform: "win32",
		custom: "unset",
		override: "unset",
		gitBash: "no",
		pathBash: "wsl-empty",
		bundled: "corrupt",
		mode: "auto",
	});
	vi.mocked(mayHaveWslDistribution).mockReturnValue(false);
	await expect(getShellConfig()).rejects.toThrow(bundledShellBlockedHint(join(BUNDLED_DIR, "bash.exe")));
});

it.each<ModelCaller>(["tool", "config"])(
	"caller %s answers as the model for a registered but broken WSL and names the bundled shell only on failure",
	async (caller) => {
		const machines = brokenWslAnswers(caller);
		const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
		const wrong = [];
		for (const { facts, expected, wayOut } of machines) {
			const presentPaths = new Set([WSL, ...(facts.gitBash === "yes" ? [GIT] : [])]);
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			vi.stubEnv("SENPI_WINDOWS_SHELL", facts.mode);
			vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
			bundled = facts.bundled;
			vi.mocked(fs.existsSync).mockImplementation((path) => presentPaths.has(String(path)));
			vi.mocked(childProcess.spawnSync).mockImplementation(() => {
				const stdout = `${WSL}\r\n`;
				return { pid: 1, status: 0, stdout, stderr: "", signal: null, output: [null, stdout, ""] } as never;
			});
			mayHaveDistribution.mockReset().mockReturnValue(true);
			let shell: { shell: string; failureHint?: string } | undefined;
			try {
				shell = await getShellConfig(undefined, caller === "config" ? { caller: "config" } : undefined);
			} catch {
				shell = undefined;
			}
			const answer = shell ? NAMES.get(shell.shell) : "error";
			const hint = shell?.failureHint;
			const asked = mayHaveDistribution.mock.calls.length;
			if (
				answer !== expected ||
				(hint !== undefined) !== (wayOut === "bundled") ||
				(hint !== undefined && !hint.includes("SENPI_WINDOWS_SHELL=bundled")) ||
				asked > (mayAskWsl(facts, caller) ? 1 : 0)
			)
				wrong.push({ ...facts, expected, answer, wayOut, hint, asked });
		}
		expect(machines).toHaveLength(18);
		expect(wrong).toEqual([]);
	},
);

// Finding 9: `where` can list a real bash after the WSL launcher, and that one must be used.
it("takes the first PATH bash that is not the WSL launcher", async () => {
	become({
		platform: "win32",
		custom: "unset",
		override: "unset",
		gitBash: "no",
		pathBash: "real",
		bundled: "absent",
		mode: "auto",
	});
	present.add(WSL);
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	vi.mocked(childProcess.spawnSync).mockImplementation(() => {
		const stdout = `${WSL}\r\n${ON_PATH.real}\r\n`;
		return { pid: 1, status: 0, stdout, stderr: "", signal: null, output: [null, stdout, ""] } as never;
	});
	expect((await getShellConfig()).shell).toBe(ON_PATH.real);
});

it("takes a real bash after the System32 launcher and the Store alias (finding 9)", async () => {
	become({
		platform: "win32",
		custom: "unset",
		override: "unset",
		gitBash: "no",
		pathBash: "real",
		bundled: "absent",
		mode: "auto",
	});
	present.add(WSL);
	present.add(WINDOWS_APPS);
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	vi.mocked(childProcess.spawnSync).mockImplementation(() => {
		const stdout = `${WSL}\r\n${WINDOWS_APPS}\r\n${ON_PATH.real}\r\n`;
		return { pid: 1, status: 0, stdout, stderr: "", signal: null, output: [null, stdout, ""] } as never;
	});
	expect(await getShellConfig()).toMatchObject({
		shell: ON_PATH.real,
		commandTransport: { env: "SENPI_SHELL_COMMAND" },
		kind: "bash",
	});
});

it("keeps the first launcher when PATH lists only the two WSL launchers (finding 9)", async () => {
	become({
		platform: "win32",
		custom: "unset",
		override: "unset",
		gitBash: "no",
		pathBash: "wsl",
		bundled: "ok",
		mode: "installed",
	});
	present.add(WSL);
	present.add(WINDOWS_APPS);
	vi.mocked(mayHaveWslDistribution).mockReturnValue(true);
	vi.mocked(childProcess.spawnSync).mockImplementation(() => {
		const stdout = `${WSL}\r\n${WINDOWS_APPS}\r\n`;
		return { pid: 1, status: 0, stdout, stderr: "", signal: null, output: [null, stdout, ""] } as never;
	});
	expect(await getShellConfig()).toEqual({
		shell: WSL,
		args: ["-s"],
		commandTransport: "stdin",
		kind: "bash",
		failureHint: wslLauncherFailureHint(),
	});
});

it("sends commands to the Store WSL alias over stdin", async () => {
	become({
		platform: "win32",
		custom: "unset",
		override: "unset",
		gitBash: "no",
		pathBash: "none",
		bundled: "absent",
		mode: "auto",
	});
	present.add(WINDOWS_APPS);
	expect(await getShellConfig(WINDOWS_APPS)).toEqual({
		shell: WINDOWS_APPS,
		args: ["-s"],
		commandTransport: "stdin",
		kind: "bash",
	});
});
