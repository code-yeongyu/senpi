import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	BUNDLED_BASH,
	bundledShellIn,
	type MachineFacts,
	mayAskWsl,
	type ModelCaller,
	modelAnswers,
} from "../../../agent/test/harness/shell-resolve-model.ts";
import { mayHaveWslDistribution } from "../../../agent/src/harness/env/windows-bash.ts";
import { runConfigCommand } from "../../src/core/resolve-config-command.ts";
import * as bundledShell from "../../src/utils/bundled-shell.ts";
import { getShellConfig } from "../../src/utils/shell.ts";

vi.mock("../../../agent/src/harness/env/windows-bash.ts", { spy: true });

// senpi#9395: the bash tool and `!` config commands resolve the shell exactly as specs/tla/shell-resolve.tla.ts says.
const SETTINGS = "D:\\settings\\bash.exe";
const OVERRIDE = "D:\\override\\bash.exe";
const GIT = "C:\\Program Files\\Git\\bin\\bash.exe";
const WSL = "C:\\Windows\\System32\\bash.exe";
const ON_PATH = { real: "C:\\msys\\bash.exe", wsl: WSL, "wsl-empty": WSL };
const NAMES = new Map([
	[SETTINGS, "custom"],
	[OVERRIDE, "override"],
	[GIT, "git-bash"],
	[ON_PATH.real, "path-bash"],
	[WSL, "wsl-bash"],
	[BUNDLED_BASH, "bundled"],
	["/bin/bash", "system"],
]);

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let bundled: MachineFacts["bundled"];
let present: Set<string>;
let onPath: string | undefined;
let started: string[];

beforeEach(() => {
	vi.spyOn(bundledShell, "locateBundledWindowsShell").mockImplementation(() => bundledShellIn(bundled));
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

function toolAnswer(facts: MachineFacts): string | undefined {
	try {
		return NAMES.get(getShellConfig(facts.custom === "unset" ? undefined : SETTINGS).shell);
	} catch {
		return "error";
	}
}

/** What a config command ran through; a command that started nothing and has no value is the model's error. */
async function configAnswer(): Promise<string | undefined> {
	const value = await runConfigCommand("!helper");
	return started.length === 0 && value === undefined ? "error" : started.join();
}

it.each<[ModelCaller, (facts: MachineFacts) => string | undefined | Promise<string | undefined>]>([
	["tool", toolAnswer],
	["config", configAnswer],
])("caller %s answers as the model for all 864 machines", async (caller, answerOn) => {
	const machines = modelAnswers(caller);
	const wrong = [];
	const mayHaveDistribution = vi.mocked(mayHaveWslDistribution);
	for (const { facts, expected } of machines) {
		become(facts);
		mayHaveDistribution.mockReset().mockReturnValue(facts.pathBash !== "wsl-empty");
		const answer = await answerOn(facts);
		const asked = mayHaveDistribution.mock.calls.length;
		if (answer !== expected || asked > (caller === "tool" && mayAskWsl(facts) ? 1 : 0))
			wrong.push({ ...facts, expected, answer, asked });
	}
	expect(machines).toHaveLength(864);
	expect(wrong).toEqual([]);
});
