import assert from "node:assert/strict";
import { TerminalSession } from "@earendil-works/pi-pty";
import type { CaseProcesses, CaseShell, ProcessHost } from "./case-processes.ts";
import type { ConformanceCase } from "./cases.ts";
import type { CaseResult } from "./run-case.ts";

export async function runInTerminal(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	c: ConformanceCase,
	host: ProcessHost,
	processes: CaseProcesses,
): Promise<CaseResult> {
	const pipe = c.id === "W11",
		interrupt = c.id === "W10",
		batch = c.id === "W17";
	const session = new TerminalSession(
		{ command, args: ["-c", c.script], cwd, env, timeoutMs: processes.remaining() },
		{ env: { ...env, SENPI_PTY_FORCE_PIPE: pipe ? "1" : "0" } },
	);
	let text = "",
		sent = false,
		killed = false;
	let shell: CaseShell | undefined;
	let before: ReturnType<CaseProcesses["tree"]> = [];
	const failure = Promise.withResolvers<never>();
	session.onData((chunk) => {
		text += chunk.toString();
		try {
			if (interrupt && !sent && text.includes("127.0.0.1")) {
				sent = true;
				assert(shell);
				before = processes.tree(shell);
				assert(before.some((row) => /^ping\.exe$/i.test(row.name)));
				assert(session.write("\x03").ok);
			} else if (!interrupt && !batch && !sent && text.includes("ready")) {
				sent = true;
				if (!pipe) assert(session.resize(100, 30).ok);
				assert(session.write(pipe ? "x\r\n" : "x\r").ok);
			}
			if (pipe && !killed && text.includes("got:x")) {
				killed = true;
				assert(shell);
				before = processes.tree(shell);
				assert(before.length > 0);
				assert(session.kill().ok);
			}
		} catch (error) {
			failure.reject(error);
		}
	});
	const startedAt = host.now();
	session.start();
	const { pid } = session;
	if (!pid) {
		session.kill("SIGKILL");
		throw new Error(`the ${session.backend} terminal reported no pid`);
	}
	let ended = false;
	session.onExit(() => {
		ended = true;
	});
	shell = processes.add({ pid, startedAt, exited: () => ended, kill: () => session.kill("SIGKILL") });
	assert.equal(session.backend, pipe ? "pipe-fallback" : "native");
	const exit = await Promise.race([session.waitExit(), failure.promise]);
	assert(!exit.error && !exit.timedOut && (sent || batch), `terminal ended with ${JSON.stringify(exit)}: ${text}`);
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
	if (pipe || interrupt) processes.assertGone(before);
	return { stdout: Buffer.from(text), stderr: Buffer.alloc(0), exit: exit.exitCode };
}
