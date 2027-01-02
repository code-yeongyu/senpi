import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, openSync, realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { windowsTreeKillArgs } from "@earendil-works/pi-agent-core/node";
import { commandForShell } from "../../src/core/tools/windows-nul-redirect.ts";
import { CaseProcesses, deadlineMs, type ProcessHost, systemHost } from "./case-processes.ts";
import type { ConformanceCase } from "./cases.ts";
import { prepareCase } from "./prepare-case.ts";
import { runInBackground } from "./run-in-background.ts";
import { runInTerminal } from "./run-in-terminal.ts";

export type CaseResult = { stdout: Buffer; stderr: Buffer; exit: number | null };
const unc = String.raw`\\localhost\C$\Windows`;

function systemFindLineCount(file: string): string {
	const stdin = openSync(file, "r");
	try {
		const find = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "find.exe");
		return execFileSync(find, ["/c", "/v", ""], { stdio: [stdin, "pipe", "pipe"], timeout: 4000 })
			.toString()
			.trim();
	} finally {
		closeSync(stdin);
	}
}

async function execute(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	c: ConformanceCase,
	host: ProcessHost,
	processes: CaseProcesses,
): Promise<CaseResult> {
	const file = join(cwd, "case.sh");
	const script =
		c.id === "W06"
			? await commandForShell(
					c.script,
					() => "win32",
					() => ({ kind: "bash" }),
				)
			: c.script;
	if (c.transport === "file") await writeFile(file, `${script}\r\n`);
	const args = c.transport === "argv" ? ["-c", script] : c.transport === "stdin" ? ["-s"] : [file];
	const { promise, resolve, reject } = Promise.withResolvers<CaseResult>();
	const cancelDeadline = host.after(processes.remaining(), () =>
		reject(new Error(`did not end by the ${deadlineMs} ms case deadline`)),
	);
	const posix = host.platform !== "win32";
	const startedAt = host.now();
	// On POSIX the shell leads its own process group, so ending the case reaches what it started.
	const child = host.spawn(command, args, { cwd, env, stdio: "pipe", detached: posix });
	const stdout: Buffer[] = [],
		stderr: Buffer[] = [];
	child.stdout.on("data", (chunk) => stdout.push(chunk));
	child.stderr.on("data", (chunk) => stderr.push(chunk));
	child.once("error", reject);
	child.once("close", (exit) => resolve({ stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), exit }));
	child.stdin.on("error", reject);
	child.stdin.end(c.transport === "stdin" ? `${script}\n` : undefined);
	const { pid } = child;
	if (pid) {
		const shell = processes.add({
			pid,
			startedAt,
			exited: () => child.exitCode !== null || child.signalCode !== null,
			kill: () => (posix ? killGroup(pid) : child.kill("SIGKILL")),
		});
		if (c.id === "W08")
			child.once("spawn", () => {
				try {
					const { rows, tree } = processes.waitFor(shell, "ping.exe", 2);
					child.once("exit", () => {
						try {
							processes.assertGone(tree);
						} catch (error) {
							reject(error);
						}
					});
					processes.kill(windowsTreeKillArgs(pid, rows));
				} catch (error) {
					reject(error);
				}
			});
	}
	return promise.finally(cancelDeadline);
}

function killGroup(pid: number) {
	try {
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

async function judge(
	command: string,
	cwd: string,
	c: ConformanceCase,
	host: ProcessHost,
	processes: CaseProcesses,
): Promise<CaseResult> {
	const env = await prepareCase(cwd, c);
	if (c.id === "W05" && existsSync(unc)) {
		const result = await execute(command, unc, env, { ...c, script: "pwd" }, host, processes);
		assert.equal(result.exit, 0);
		assert.equal(result.stdout.toString().trim().replaceAll("\\", "/"), "//localhost/C$/Windows");
	}
	if (c.background) return runInBackground(command, cwd, env, c.script, processes);
	if (["W09", "W10", "W11", "W17"].includes(c.id)) return runInTerminal(command, cwd, env, c, host, processes);
	if (c.id === "W12") {
		const runs = await Promise.all(Array.from({ length: 8 }, () => execute(command, cwd, env, c, host, processes)));
		return {
			stdout: Buffer.concat(runs.map((run) => run.stdout)),
			stderr: Buffer.concat(runs.map((run) => run.stderr)),
			exit: runs.find((run) => run.exit !== 0)?.exit ?? 0,
		};
	}
	const result = await execute(command, cwd, env, c, host, processes);
	if (c.id === "W03") {
		const direct = systemFindLineCount(join(cwd, "lf.txt"));
		const compared = result.stdout
			.toString()
			.replace(/^lf:(\d+)/m, (_, count) =>
				count === direct ? "lf:as find.exe" : `lf:${count}, find.exe: ${direct}`,
			);
		result.stdout = Buffer.from(compared);
	}
	if (c.id === "W07") {
		const lines = result.stdout.toString().trimEnd().split(/\r?\n/);
		const file = lines.pop();
		assert(file && existsSync(file));
		// TEMP can hold an 8.3 name (RUNNER~1) that the shell expands, so both sides are compared in canonical form.
		assert.equal(realpathSync.native(dirname(file)), realpathSync.native(cwd));
		result.stdout = Buffer.from(`${lines.join("\n")}\n`);
	}
	if (c.id === "W15")
		result.stdout = Buffer.from(result.stdout.toString().replaceAll(cwd.replaceAll("\\", "/"), "<cwd>"));
	return result;
}

/** Refines specs/tla/shell-conformance-case.tla.ts: the first error is the verdict and cleanup errors are added to it. */
export async function runCase(
	command: string,
	c: ConformanceCase,
	host: ProcessHost = systemHost,
): Promise<CaseResult> {
	const startedAt = host.now();
	const processes = new CaseProcesses(host, startedAt);
	const cwd = await mkdtemp(join(tmpdir(), "senpi-shell-"));
	const failures: { step: string; after: number; error: unknown }[] = [];
	const attempt = async <T>(step: string, action: () => T | Promise<T>): Promise<T | undefined> => {
		try {
			return await action();
		} catch (error) {
			failures.push({ step, after: host.now() - startedAt, error });
			if (failures.length === 1) await attempt("ending its processes", () => processes.end());
			return undefined;
		}
	};
	const result = await attempt("the case", () => judge(command, cwd, c, host, processes));
	await attempt("removing its directory", () => rm(cwd, { recursive: true, force: true }));
	if (result && failures.length === 0) return result;
	const lines = failures.map(({ step, after, error }) => `${step} failed after ${after} ms: ${error}`);
	throw new Error([`${c.id}: ${lines.join("\nthen ")}`, processes.report()].join("\n"), { cause: failures[0]?.error });
}
