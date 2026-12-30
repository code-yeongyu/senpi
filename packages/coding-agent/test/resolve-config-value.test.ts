import childProcess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledShellIn } from "../../agent/test/harness/shell-resolve-model.ts";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
	clearConfigValueCache,
	resolveConfigValue,
	resolveConfigValueUncached,
} from "../src/core/resolve-config-value.ts";
import { getAgentDir } from "../src/config.ts";
import * as bundledShell from "../src/utils/bundled-shell.ts";
import * as shellModule from "../src/utils/shell.ts";

// senpi#9395: a Windows machine without bash, where only the bundled shell differs.
describe("config commands and the bundled Windows shell", () => {
	const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
	const logFile = join(getAgentDir(), "logs", "session.log");

	beforeEach(() => {
		rmSync(logFile, { force: true });
		for (const name of ["ProgramFiles", "ProgramFiles(x86)", "SENPI_GIT_BASH_PATH"]) vi.stubEnv(name, undefined);
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	});

	afterEach(() => {
		if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	/** Runs the command with the platform's own shell standing in for cmd.exe and records what was started. */
	async function resolveRecorded(command: string, state: "absent" | "ok" | "corrupt") {
		vi.spyOn(bundledShell, "locateBundledWindowsShell").mockResolvedValue(bundledShellIn(state));
		const spawn = childProcess.spawn;
		const started: unknown[] = [];
		vi.spyOn(childProcess, "spawnSync").mockReturnValue({
			pid: 1,
			status: 1,
			stdout: "",
			stderr: "",
			signal: null,
			output: [],
		});
		vi.spyOn(childProcess, "spawn").mockImplementation(((
			file: string,
			args: string[],
			options: { shell: boolean },
		) => {
			started.push([file, options.shell]);
			return spawn(file, args, { ...options, shell: "/bin/sh" } as childProcess.SpawnOptions);
		}) as typeof childProcess.spawn);
		syncBuiltinESMExports();
		const value = await resolveConfigValueUncached(command);
		const log = existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n") : [];
		return { value, started, log: log.map((line): Record<string, unknown> => JSON.parse(line)) };
	}

	test.each(["ok", "corrupt"] as const)(
		"auto mode keeps a command in the platform shell when the bundled shell is %s",
		async (state) => {
			vi.stubEnv("SENPI_WINDOWS_SHELL", undefined);
			expect(await resolveRecorded("!echo %USERNAME%", state)).toEqual({
				value: "%USERNAME%",
				started: [["echo %USERNAME%", true]],
				log: [],
			});
		},
	);

	test.each([
		["bundled", "absent", "Bundled shell missing", "reinstall with optional dependencies"],
		["bundled", "corrupt", "Smart App Control", "install Git for Windows or set shellPath"],
		["Bundled", "ok", "SENPI_WINDOWS_SHELL must be auto, installed or bundled", undefined],
	] as const)(
		"SENPI_WINDOWS_SHELL=%s with the bundled shell %s starts nothing and logs once",
		async (mode, state, cause, action) => {
			vi.stubEnv("SENPI_WINDOWS_SHELL", mode);
			const { value, started, log } = await resolveRecorded("!echo value", state);
			expect(value).toBeUndefined();
			expect(started).toEqual([]);
			expect(log).toEqual([
				expect.objectContaining({
					event: "config_command_shell_unavailable",
					cause: expect.stringContaining(cause),
					...(action === undefined ? {} : { action: expect.stringContaining(action) }),
				}),
			]);
		},
	);
});

describe("resolveConfigValue", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = join(tmpdir(), `pi-config-value-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(tempDir, { recursive: true });
		clearConfigValueCache();
	});

	afterEach(() => {
		if (existsSync(tempDir)) rmSync(tempDir, { recursive: true });
		clearConfigValueCache();
		vi.restoreAllMocks();
	});

	test("resolves literals, environment templates, and escapes", async () => {
		process.env.TEST_CONFIG_LEFT = "left";
		process.env.TEST_CONFIG_RIGHT = "right";
		try {
			expect(await resolveConfigValue("literal-key")).toBe("literal-key");
			expect(await resolveConfigValue("$TEST_CONFIG_LEFT")).toBe("left");
			expect(await resolveConfigValue("$" + "{TEST_CONFIG_LEFT}_$TEST_CONFIG_RIGHT")).toBe("left_right");
			expect(await resolveConfigValue("$$TEST_CONFIG_LEFT")).toBe("$TEST_CONFIG_LEFT");
			expect(await resolveConfigValue("$!literal-$TEST_CONFIG_RIGHT")).toBe("!literal-right");
		} finally {
			delete process.env.TEST_CONFIG_LEFT;
			delete process.env.TEST_CONFIG_RIGHT;
		}
	});

	test("uses credential-scoped environment before process.env", async () => {
		process.env.TEST_CONFIG_SCOPED = "process";
		try {
			expect(await resolveConfigValue("$TEST_CONFIG_SCOPED", { TEST_CONFIG_SCOPED: "credential" })).toBe(
				"credential",
			);
		} finally {
			delete process.env.TEST_CONFIG_SCOPED;
		}
	});

	test("executes shell commands and trims their output", async () => {
		expect(await resolveConfigValue("!echo '  spaced-key  '")).toBe("spaced-key");
		expect(await resolveConfigValue("!printf 'line1\\nline2'")).toBe("line1\nline2");
		expect(await resolveConfigValue("!echo 'hello world' | tr ' ' '-'")).toBe("hello-world");
	});

	test("resolves a command without holding the event loop", async () => {
		// Given a timer armed before a command that outlives it
		const order: string[] = [];
		const timer = new Promise<void>((resolveTimer) => {
			setTimeout(() => {
				order.push("timer");
				resolveTimer();
			}, 0);
		});
		// When the command is resolved
		const value = await resolveConfigValue("!sh -c 'sleep 0.3; echo slow-key'");
		order.push("command");
		await timer;
		// Then the loop ran the timer while the shell was still working
		expect(value).toBe("slow-key");
		expect(order).toEqual(["timer", "command"]);
	});

	test.each(["!exit 1", "!nonexistent-command-12345", "!printf ''"])(
		"returns undefined when command resolution fails: %s",
		async (command) => {
			expect(await resolveConfigValue(command)).toBeUndefined();
		},
	);

	test("caches successful and failed commands until explicitly cleared", async () => {
		const counterFile = join(tempDir, "counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const success = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;

		expect(await resolveConfigValue(success)).toBe("value");
		expect(await resolveConfigValue(success)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("1");

		clearConfigValueCache();
		expect(await resolveConfigValue(success)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("2");

		// A failed resolution retries the command (3 attempts) before caching the
		// failure; the second resolve hits the cache without executing again.
		const failure = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; exit 1'`;
		expect(await resolveConfigValue(failure)).toBeUndefined();
		expect(await resolveConfigValue(failure)).toBeUndefined();
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("5");
	});

	test("shares one execution between concurrent resolutions of the same command", async () => {
		// Given a command that records every execution
		const counterFile = join(tempDir, "concurrent-counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const command = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;
		// When two callers resolve it at the same time
		const [first, second] = await Promise.all([resolveConfigValue(command), resolveConfigValue(command)]);
		// Then both get the value from a single execution
		expect([first, second]).toEqual(["value", "value"]);
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("1");
	});

	test("does not cache environment values", async () => {
		process.env.TEST_CONFIG_DYNAMIC = "first";
		try {
			expect(await resolveConfigValue("$TEST_CONFIG_DYNAMIC")).toBe("first");
			process.env.TEST_CONFIG_DYNAMIC = "second";
			expect(await resolveConfigValue("$TEST_CONFIG_DYNAMIC")).toBe("second");
		} finally {
			delete process.env.TEST_CONFIG_DYNAMIC;
		}
	});

	test("uncached resolution executes a command on every call", async () => {
		const counterFile = join(tempDir, "uncached-counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const command = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; echo value'`;
		expect(await resolveConfigValueUncached(command)).toBe("value");
		expect(await resolveConfigValueUncached(command)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("2");
	});

	test("retries a transiently failing command until it succeeds", async () => {
		const counterFile = join(tempDir, "retry-counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		// Fails while the counter is below 3: attempts 1-2 fail, attempt 3 succeeds.
		const command = `!sh -c 'count=$(cat "${escapedPath}"); count=$((count + 1)); echo $count > "${escapedPath}"; [ $count -lt 3 ] && exit 1; echo value'`;
		expect(await resolveConfigValueUncached(command)).toBe("value");
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("3");
	});

	test("gives up retrying after a bounded number of attempts", async () => {
		const counterFile = join(tempDir, "giveup-counter");
		writeFileSync(counterFile, "0");
		const escapedPath = counterFile.replace(/\\/g, "/").replace(/"/g, '\\"');
		const command = `!sh -c 'count=$(cat "${escapedPath}"); echo $((count + 1)) > "${escapedPath}"; exit 1'`;
		expect(await resolveConfigValueUncached(command)).toBeUndefined();
		expect(readFileSync(counterFile, "utf-8").trim()).toBe("3");
	});

	test("uses stdin when the configured Windows shell requires it", async () => {
		if (process.platform === "win32") return;
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		vi.spyOn(shellModule, "getShellConfig").mockResolvedValue({
			shell: "/bin/bash",
			args: ["-s"],
			commandTransport: "stdin",
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			const expansion = "$" + "{name}";
			expect(await resolveConfigValueUncached(`!name='World'; echo "Hello, ${expansion}!"`)).toBe("Hello, World!");
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});
});
