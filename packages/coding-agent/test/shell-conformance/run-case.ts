import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
	listWindowsProcessRowsSync,
	windowsTreeKillArgs,
	windowsTreeKillPlan,
} from "@earendil-works/pi-agent-core/node";
import { TerminalSession } from "@earendil-works/pi-pty";
import { commandForShell } from "../../src/core/tools/windows-nul-redirect.ts";
import type { ConformanceCase } from "./cases.ts";

export type CaseResult = { stdout: Buffer; stderr: Buffer; exit: number | null };
const deadline = 15_000;
const unc = String.raw`\\localhost\C$\Windows`;
function snapshot() {
	const rows = listWindowsProcessRowsSync(4000);
	assert(rows, "Windows process listing failed");
	return rows;
}
function tree(pid: number) {
	const rows = snapshot();
	const plan = windowsTreeKillPlan(rows, pid, process.pid);
	assert.deepEqual(plan.refused, []);
	return rows.filter((row) => plan.kill.includes(row.pid));
}
function gone(before: ReturnType<typeof tree>) {
	const rows = snapshot();
	assert.deepEqual(
		rows.filter((row) => before.some((old) => old.pid === row.pid && old.createdAt === row.createdAt)),
		[],
	);
}
function terminate(pid: number) {
	const args = windowsTreeKillArgs(pid, snapshot());
	if (args.length) execFileSync("taskkill.exe", args, { timeout: 4000 });
}
async function terminal(command: string, cwd: string, env: NodeJS.ProcessEnv, c: ConformanceCase) {
	const pipe = c.id === "W11",
		interrupt = c.id === "W10",
		batch = c.id === "W17";
	const session = new TerminalSession(
		{ command, args: ["-c", c.script], cwd, env, timeoutMs: deadline },
		{ env: { ...env, SENPI_PTY_FORCE_PIPE: pipe ? "1" : "0" } },
	);
	let text = "",
		sent = false,
		killed = false;
	let before: ReturnType<typeof tree> = [];
	const failure = Promise.withResolvers<never>();
	session.onData((chunk) => {
		text += chunk.toString();
		try {
			if (interrupt && !sent && text.includes("127.0.0.1")) {
				sent = true;
				assert(session.pid);
				before = tree(session.pid);
				assert(before.some((row) => /^ping\.exe$/i.test(row.name)));
				assert(session.write("\x03").ok);
			} else if (!interrupt && !batch && !sent && text.includes("ready")) {
				sent = true;
				if (!pipe) assert(session.resize(100, 30).ok);
				assert(session.write(pipe ? "x\r\n" : "x\r").ok);
			}
			if (pipe && !killed && text.includes("got:x")) {
				killed = true;
				assert(session.pid);
				before = tree(session.pid);
				assert(before.length > 0);
				assert(session.kill().ok);
			}
		} catch (error) {
			failure.reject(error);
		}
	});
	session.start();
	try {
		assert.equal(session.backend, pipe ? "pipe-fallback" : "native");
		const exit = await Promise.race([session.waitExit(), failure.promise]);
		assert(!exit.error && !exit.timedOut && (sent || batch), text);
		if (batch) {
			assert.equal(exit.exitCode, 0);
			assert.equal(/rc=(\d+)/.exec(text)?.[1], "0", text);
		} else if (interrupt) {
			assert(exit.exitCode !== null && exit.exitCode !== 0);
		} else {
			assert(text.indexOf("got:x") > text.indexOf("ready"), text);
			if (pipe) assert(killed);
			else assert.equal(exit.exitCode, 0);
		}
		if (pipe || interrupt) gone(before);
		return { stdout: Buffer.from(text), stderr: Buffer.alloc(0), exit: exit.exitCode };
	} finally {
		session.kill("SIGKILL");
	}
}
async function execute(command: string, cwd: string, env: NodeJS.ProcessEnv, c: ConformanceCase): Promise<CaseResult> {
	const file = join(cwd, "case.sh");
	const script =
		c.id === "W06"
			? commandForShell(
					c.script,
					() => "win32",
					() => ({ kind: "bash" }),
				)
			: c.script;
	if (c.transport === "file") await writeFile(file, `${script}\r\n`);
	const args = c.transport === "argv" ? ["-c", script] : c.transport === "stdin" ? ["-s"] : [file];
	const child = spawn(command, args, { cwd, env, stdio: "pipe" });
	const stdout: Buffer[] = [],
		stderr: Buffer[] = [];
	child.stdout.on("data", (chunk) => stdout.push(chunk));
	child.stderr.on("data", (chunk) => stderr.push(chunk));
	return new Promise((accept, reject) => {
		const timer = setTimeout(() => {
			const timeout = new Error(`${c.id} exceeded 15s deadline`);
			try {
				if (process.platform === "win32" && child.pid) terminate(child.pid);
			} catch (error) {
				reject(new AggregateError([timeout, error], "Shell timed out and tree cleanup failed"));
			} finally {
				reject(timeout);
				child.kill("SIGKILL");
			}
		}, deadline);
		child.once("error", reject);
		child.once("close", (exit) => {
			clearTimeout(timer);
			accept({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exit });
		});
		child.stdin.on("error", reject);
		child.stdin.end(c.transport === "stdin" ? `${script}\n` : undefined);
		if (c.id === "W08")
			child.once("spawn", () => {
				try {
					assert(child.pid);
					const pid = child.pid;
					const end = Date.now() + 9000;
					let before = tree(pid);
					while (before.filter((row) => /^ping\.exe$/i.test(row.name)).length < 2 && Date.now() < end)
						before = tree(pid);
					assert.equal(before.filter((row) => /^ping\.exe$/i.test(row.name)).length, 2);
					child.once("exit", () => {
						try {
							gone(before);
						} catch (error) {
							reject(error);
						}
					});
					terminate(pid);
				} catch (error) {
					reject(error);
					child.kill("SIGKILL");
				}
			});
	});
}
export async function runCase(command: string, c: ConformanceCase): Promise<CaseResult> {
	const cwd = await mkdtemp(join(tmpdir(), "senpi-shell-"));
	const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C.UTF-8", BASH_ENV: undefined, MSYS2_ARG_CONV_EXCL: "*" };
	try {
		if (env.SENPI_SHELL_CONFORMANCE_LEG === "git-free" && env.SENPI_SHELL_CONFORMANCE_PATH) {
			for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
			env.PATH = env.SENPI_SHELL_CONFORMANCE_PATH;
		}
		if (c.id === "C11") {
			env.BASH_ENV = join(cwd, "env.sh").replaceAll("\\", "/");
			await writeFile(env.BASH_ENV, "from_env(){ echo sourced; }\n");
		}
		if (c.id === "W04") {
			await writeFile(join(cwd, "args.cmd"), `@"${process.execPath}" "%~dp0args.cjs" %*\r\n`);
			await writeFile(join(cwd, "args.cjs"), "for (const arg of process.argv.slice(2)) console.log(arg);\n");
		}
		if (c.id === "W05" || c.id === "W07") {
			env.HOME = "C:/Windows";
		}
		if (c.id === "W05" && existsSync(unc)) {
			const result = await execute(command, unc, env, { ...c, script: "pwd" });
			assert.equal(result.exit, 0);
			assert.equal(result.stdout.toString().trim().replaceAll("\\", "/"), "//localhost/C$/Windows");
		}
		if (c.id === "W07") {
			const path = env.PATH ?? env.Path;
			for (const key of Object.keys(env))
				if (["PATH", "HOME", "TMP", "TMPDIR", "TEMP"].includes(key.toUpperCase())) delete env[key];
			env.Path = path;
			env.USERPROFILE = "C:/Windows";
			env.TEMP = cwd;
		}
		if (c.id === "W13") await writeFile(join(cwd, "help.cmd"), "@timeout /?\r\n");
		if (c.id === "W17")
			await writeFile(join(cwd, "wait.cmd"), "@echo off\r\ntimeout 1 >nul\r\necho rc=%errorlevel%\r\n");
		if (c.id === "W15") {
			await mkdir(join(cwd, "bin"));
			await writeFile(join(cwd, "s.sh"), "echo script\n");
			await writeFile(join(cwd, "bin", "via-path.sh"), 'echo "$0:$*"\n');
			await writeFile(join(cwd, "x.sh"), "#!/bin/bash\necho lf\n");
			await writeFile(join(cwd, "crlf.sh"), "#!/bin/bash\r\necho crlf\n");
			env.ABS_SCRIPT = join(cwd, "s.sh").replaceAll("\\", "/");
			env.PATH = `${join(cwd, "bin")};${env.PATH ?? env.Path}`;
		}
		if (["W09", "W10", "W11", "W17"].includes(c.id)) return await terminal(command, cwd, env, c);
		const result = await execute(command, cwd, env, c);
		if (c.id === "W07") {
			const lines = result.stdout.toString().trimEnd().split(/\r?\n/);
			const file = lines.pop();
			assert(file && existsSync(file));
			assert.equal(dirname(resolve(file)), cwd);
			result.stdout = Buffer.from(`${lines.join("\n")}\n`);
		}
		if (c.id === "W15")
			result.stdout = Buffer.from(result.stdout.toString().replaceAll(cwd.replaceAll("\\", "/"), "<cwd>"));
		return result;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}
