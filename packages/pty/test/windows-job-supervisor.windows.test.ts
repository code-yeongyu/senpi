import childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPipeFallbackSession, type PipeFallbackSession } from "../src/pipe-fallback.ts";

// senpi#9474 / #9480: real Windows checks of the job supervisor. They skip off Windows; the model and the fake-OS
// traces run everywhere else.
const sessions: PipeFallbackSession[] = [];

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} did not finish in ${ms} ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

function pingCount(): number {
	const result = childProcess.spawnSync("tasklist.exe", ["/FI", "IMAGENAME eq PING.EXE", "/FO", "CSV", "/NH"], {
		encoding: "utf8",
		windowsHide: true,
	});
	if (result.status !== 0) throw new Error(`tasklist.exe failed: ${result.stderr}`);
	return (result.stdout.match(/PING\.EXE/gi) ?? []).length;
}

async function waitFor(check: () => boolean, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	return check();
}

function clearPing(): void {
	childProcess.spawnSync("taskkill.exe", ["/F", "/IM", "PING.EXE"], { stdio: "ignore", windowsHide: true });
}

function shell(): string {
	return process.env.ComSpec ?? "cmd.exe";
}

function start(
	command: string,
	args: readonly string[],
	extra: { env?: Record<string, string>; timeoutMs?: number; cwd?: string } = {},
) {
	const session = createPipeFallbackSession({
		command,
		args,
		env: extra.env,
		...(extra.cwd === undefined ? {} : { cwd: extra.cwd }),
		...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
	});
	sessions.push(session);
	return session;
}

function firstOutput(session: PipeFallbackSession): Promise<string> {
	return new Promise((resolve, reject) => {
		let text = "";
		const timer = setTimeout(() => reject(new Error("no output within 10 s")), 10_000);
		const stop = session.onData((chunk) => {
			text += chunk.toString("utf8");
			if (text.trim().length === 0) return;
			clearTimeout(timer);
			stop();
			resolve(text);
		});
	});
}

describe.skipIf(process.platform !== "win32")("Windows job supervisor (real)", () => {
	afterEach(() => {
		for (const session of sessions.splice(0)) {
			try {
				session.kill("SIGKILL");
			} catch {}
		}
		clearPing();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	it("owns a stop in a Job Object and starts no lookup, even with a lookup that never answers", async () => {
		const lookups: string[] = [];
		const exec = vi.spyOn(childProcess, "execFile").mockImplementation(((
			file: string,
			_args: readonly string[],
			_options: unknown,
			_done: unknown,
		) => {
			lookups.push(file);
			return {} as childProcess.ChildProcess;
		}) as unknown as typeof childProcess.execFile);
		syncBuiltinESMExports();

		const session = start(shell(), ["/d", "/s", "/c", "ping -n 300 127.0.0.1"]);
		await within(firstOutput(session), 10_000, "the shell's first output");
		expect(session.windowsJobOwnership).toEqual({ kind: "job" });
		expect(session.stopLookupMs).toBeUndefined();
		expect(pingCount()).toBeGreaterThan(0);
		const stopStart = Date.now();

		session.kill("SIGTERM");
		const exit = await within(session.waitExit(), 4_000, "the stop");
		expect(exit.error).toBeUndefined();
		expect(Date.now() - stopStart).toBeLessThan(4_000);
		expect(lookups).toEqual([]);
		expect(exec).not.toHaveBeenCalled();
		expect(await waitFor(() => pingCount() === 0)).toBe(true);
	});

	it("kills a forced stop's tree, leaving no PING.EXE", async () => {
		const session = start(shell(), ["/d", "/s", "/c", "ping -n 300 127.0.0.1"]);
		await within(firstOutput(session), 10_000, "the shell's first output");
		expect(pingCount()).toBeGreaterThan(0);

		session.kill("SIGKILL");
		const exit = await within(session.waitExit(), 4_000, "the forced stop");
		expect(exit.error).toBeUndefined();
		expect(await waitFor(() => pingCount() === 0)).toBe(true);
	});

	it("keeps what a shell that exits by itself started until a stop, then ends it with the job", async () => {
		const session = start(shell(), ["/d", "/s", "/c", "start /b ping -n 300 127.0.0.1 >nul & exit 0"]);
		const exit = await within(session.waitExit(), 10_000, "the shell's own exit");
		expect(exit.exitCode).toBe(0);
		expect(await waitFor(() => pingCount() > 0, 5_000)).toBe(true);
		expect(session.leftoverAlive()).toBe(true);
		expect(await session.waitLeftoverGone(30)).toBe(false);

		session.kill("SIGTERM");
		expect(await within(session.waitLeftoverGone(5_000), 6_000, "the leftover job")).toBe(true);
		expect(await waitFor(() => pingCount() === 0)).toBe(true);
	});

	it("ends the output with the shell, while a program that does not hold it stays in the job", async () => {
		const spawned = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		const leave =
			"require('child_process').spawn('ping', ['-n', '300', '127.0.0.1'], { stdio: 'ignore', detached: true }).unref()";
		const session = start(process.execPath, ["-e", `${leave}; console.log('last')`]);
		let output = "";
		session.onData((chunk) => (output += chunk.toString("utf8")));
		const exit = await within(session.waitExit(), 10_000, "the shell's exit");
		expect(exit.exitCode).toBe(0);
		expect(output.trim()).toBe("last");
		const supervisor = spawned.mock.results[0]?.value as childProcess.ChildProcess;
		expect([supervisor.stdout?.readableEnded, supervisor.stderr?.readableEnded]).toEqual([true, true]);
		expect(session.leftoverAlive()).toBe(true);
	});

	it("ends a leftover when the real host process quits", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-job-quit-"));
		let child: childProcess.ChildProcess | undefined;
		try {
			const pipeFallback = new URL("../src/pipe-fallback.ts", import.meta.url).href;
			const host = join(directory, "host.mjs");
			writeFileSync(
				host,
				[
					`import { createPipeFallbackSession } from ${JSON.stringify(pipeFallback)};`,
					`const session = createPipeFallbackSession({`,
					`\tcommand: process.env.ComSpec ?? "cmd.exe",`,
					`\targs: ["/d", "/s", "/c", "ping -n 300 127.0.0.1"],`,
					`});`,
					`process.stdin.resume();`,
					`process.stdin.once("data", () => process.exit(0));`,
					`let announced = false;`,
					`session.onData((chunk) => {`,
					`\tif (announced || chunk.toString("utf8").trim().length === 0) return;`,
					`\tannounced = true;`,
					`\tprocess.stdout.write("READY\\n");`,
					`});`,
				].join("\n"),
			);
			child = childProcess.spawn(process.execPath, [host], {
				cwd: directory,
				env: { ...process.env, TMPDIR: directory },
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
			let ready = "";
			let stderr = "";
			child.stdout?.on("data", (chunk: Buffer) => {
				ready += chunk.toString("utf8");
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
			});
			const exited = new Promise<number | null>((resolve) => child?.once("exit", (code) => resolve(code)));
			await within(
				new Promise<void>((resolve, reject) => {
					const timer = setInterval(() => {
						if (ready.includes("READY")) {
							clearInterval(timer);
							resolve();
						}
					}, 50);
					exited.then(() => {
						if (!ready.includes("READY")) {
							clearInterval(timer);
							reject(new Error(`host exited before READY: ${stderr}`));
						}
					});
				}),
				15_000,
				"the host's READY",
			);
			expect(await waitFor(() => pingCount() > 0, 5_000)).toBe(true);
			child.stdin?.end("quit\n");
			expect(await within(exited, 5_000, "the host's exit")).toBe(0);
			expect(await waitFor(() => pingCount() === 0, 5_000)).toBe(true);
		} finally {
			if (child !== undefined && child.exitCode === null) child.kill("SIGKILL");
			clearPing();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("settles a normal command promptly with no leftover", async () => {
		const session = start(shell(), ["/d", "/s", "/c", "echo hi"]);
		const output = await within(firstOutput(session), 10_000, "the command's output");
		expect(output).toContain("hi");
		const exit = await within(session.waitExit(), 4_000, "the command's exit");
		expect(exit.exitCode).toBe(0);
		expect(await within(session.waitLeftoverGone(4_000), 5_000, "the job to empty")).toBe(true);
		expect(session.leftoverAlive()).toBe(false);
	});

	it("quotes argv exactly as Node does, including quotes, trailing backslashes and empty arguments", async () => {
		const awkward = ["a b", "", 'q"uote', "C:\\path\\", "C:\\a b\\", "한글", "-x"];
		const code = "process.stdout.write(JSON.stringify(process.argv.slice(1)))";
		const session = start(process.execPath, ["-e", code, ...awkward]);
		let stdout = "";
		session.onData((chunk) => {
			stdout += chunk.toString("utf8");
		});
		const exit = await within(session.waitExit(), 10_000, "the argv echo");
		expect(exit.error).toBeUndefined();
		expect(JSON.parse(stdout)).toEqual(awkward);
	});

	it("passes the user's environment to the shell without the supervisor's own flags", async () => {
		const env = {
			BUN_OPTIONS: "--smol",
			NODE_OPTIONS: "--no-warnings",
			BUN_BE_BUN: "0",
			JOB_TEST_SECRET: "user-value",
		};
		const session = start(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { env });
		let stdout = "";
		session.onData((chunk) => {
			stdout += chunk.toString("utf8");
		});
		await within(session.waitExit(), 10_000, "the environment echo");
		const seen = JSON.parse(stdout) as Record<string, string>;
		expect(seen.BUN_OPTIONS).toBe("--smol");
		expect(seen.NODE_OPTIONS).toBe("--no-warnings");
		expect(seen.BUN_BE_BUN).toBe("0");
		expect(seen.JOB_TEST_SECRET).toBe("user-value");
		expect(seen.SENPI_JOB_SECRET).toBeUndefined();
	});

	it("runs a shell given as a relative path against its cwd, with spaces and its exit code", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-job-relative-"));
		try {
			const cwd = join(directory, "dir with space");
			mkdirSync(cwd);
			const command = relative(cwd, process.execPath);
			expect(isAbsolute(command)).toBe(false);
			const session = start(command, ["-e", "process.stdout.write('relative shell'); process.exit(3)"], { cwd });
			let output = "";
			session.onData((chunk) => {
				output += chunk.toString("utf8");
			});
			const exit = await within(session.waitExit(), 10_000, "the relative shell");
			expect(exit.error).toBeUndefined();
			expect(exit.exitCode).toBe(3);
			expect(output).toContain("relative shell");
			expect(session.windowsJobOwnership).toEqual({ kind: "job" });
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("runs a bare cmd.exe found on the child's Path with its output and exit code", async () => {
		const session = start("cmd.exe", ["/d", "/s", "/c", "echo bare-cmd & exit /b 4"]);
		let output = "";
		session.onData((chunk) => {
			output += chunk.toString("utf8");
		});
		const exit = await within(session.waitExit(), 10_000, "the bare command");
		expect(exit.error).toBeUndefined();
		expect(exit.exitCode).toBe(4);
		expect(output).toContain("bare-cmd");
		expect(session.windowsJobOwnership).toEqual({ kind: "job" });
	});

	it("resolves a relative cwd against the host's folder", async () => {
		const cwd = "test";
		const absoluteCwd = join(process.cwd(), cwd);
		expect(existsSync(absoluteCwd)).toBe(true);
		const session = start(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd });
		let output = "";
		session.onData((chunk) => {
			output += chunk.toString("utf8");
		});
		const exit = await within(session.waitExit(), 10_000, "the relative cwd shell");
		expect(exit.error).toBeUndefined();
		expect(exit.exitCode).toBe(0);
		expect(output.trim().toLowerCase()).toBe(absoluteCwd.toLowerCase());
	});

	it("refuses a batch file without running it, like a direct start", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-job-batch-"));
		try {
			const marker = join(directory, "ran.txt");
			const batch = join(directory, "run.bat");
			writeFileSync(batch, `@echo ran> "${marker}"\r\n`);
			const session = start(batch, []);
			const exit = await within(session.waitExit(), 10_000, "the batch refusal");
			const direct = createPipeFallbackSession({ command: batch, windowsJobSupervisor: null });
			sessions.push(direct);
			const directExit = await within(direct.waitExit(), 10_000, "the direct batch refusal");
			expect(exit.error?.code).toBe("spawn_error");
			expect(exit.error?.message).toBe(directExit.error?.message);
			expect(exit.error?.message).toContain("spawn EINVAL");
			expect(existsSync(marker)).toBe(false);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("reports a missing command like a direct start", async () => {
		const command = "senpi-job-missing-command-xyz";
		const session = start(command, []);
		const exit = await within(session.waitExit(), 10_000, "the missing shell");
		const direct = createPipeFallbackSession({ command, windowsJobSupervisor: null });
		sessions.push(direct);
		const directExit = await within(direct.waitExit(), 10_000, "the direct missing shell");
		expect(exit.error?.code).toBe("spawn_error");
		expect(directExit.error?.code).toBe("spawn_error");
		expect(exit.error?.message).toBe(directExit.error?.message);
		expect(exit.error?.message).toContain(`spawn ${command} ENOENT`);
	});

	it("falls back to the shell when the supervisor cannot run", async () => {
		const session = start(shell(), ["/d", "/s", "/c", "echo fallback"], {
			env: {},
		});
		sessions.pop();
		const missing = createPipeFallbackSession({
			command: shell(),
			args: ["/d", "/s", "/c", "echo fallback"],
			windowsJobSupervisor: { kind: "bun", path: "C:\\nonexistent\\bun-for-test.exe" },
		});
		sessions.push(missing);
		await missing.whenStarted();
		expect(missing.windowsJobOwnership).toMatchObject({ kind: "fallback" });
		let output = "";
		missing.onData((chunk) => {
			output += chunk.toString("utf8");
		});
		await within(missing.waitExit(), 10_000, "the fallback shell");
		expect(output).toContain("fallback");
		expect(session.windowsJobOwnership).toEqual({ kind: "job" });
	});
});
