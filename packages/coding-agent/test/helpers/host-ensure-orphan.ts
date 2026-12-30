import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, watch } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import type { EndpointScratch } from "./rpc-host-endpoint-scratch.ts";
import { hostArgs, hostEnv } from "./rpc-host-endpoint-scratch.ts";

export const orphanEnsureFixture = join(import.meta.dirname, "..", "fixtures", "host-ensure-orphan-ensure.ts");
export const orphanHookPreload = join(import.meta.dirname, "..", "fixtures", "host-ensure-orphan-hook.cjs");

export interface RunningEnsure {
	readonly child: ChildProcess;
	readonly lines: string[];
	readonly waitFor: (pattern: RegExp, timeoutMs?: number) => Promise<string>;
	readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
	readonly stderr: () => string;
}

export function startEnsure(
	qa: EndpointScratch,
	mode: string,
	options: {
		readonly hook?: string;
		readonly extraProcessEnv?: Record<string, string>;
		readonly stdio?: readonly unknown[];
	} = {},
): RunningEnsure {
	const payload = {
		agentDir: qa.agentDir,
		socket: qa.legacy,
		mode,
		env: hostEnv(qa),
		hostArgs: hostArgs(),
	};
	const env: NodeJS.ProcessEnv = { ...process.env, ...options.extraProcessEnv };
	if (options.hook) {
		env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --require ${orphanHookPreload}`.trim();
		env.HOST_ENSURE_ORPHAN_HOOK = options.hook;
	}
	const child = spawn(process.execPath, [orphanEnsureFixture, JSON.stringify(payload)], {
		stdio: (options.stdio ?? ["ignore", "pipe", "pipe"]) as never,
		env,
	});
	const lines: string[] = [];
	let pending = "";
	let stderrText = "";
	child.stdout?.on("data", (chunk: Buffer) => {
		pending += chunk.toString("utf8");
		for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
			lines.push(pending.slice(0, newline));
			pending = pending.slice(newline + 1);
		}
	});
	child.stderr?.on("data", (chunk: Buffer) => {
		stderrText += chunk.toString("utf8");
	});
	const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.once("exit", (code, signal) => resolve({ code, signal }));
	});
	const waitFor = (pattern: RegExp, timeoutMs = 30_000) =>
		new Promise<string>((resolve, reject) => {
			let checked = 0;
			const finish = (line: string) => {
				clearTimeout(timer);
				child.stdout?.off("data", onData);
				child.off("exit", onExit);
				resolve(line);
			};
			const onExit = () => {
				if (check()) return;
				clearTimeout(timer);
				child.stdout?.off("data", onData);
				reject(
					new Error(
						`ensure exited before ${pattern}; lines=${JSON.stringify(lines)} stderr=${stderrText.slice(-500)}`,
					),
				);
			};
			const check = () => {
				for (; checked < lines.length; checked += 1) {
					const line = lines[checked];
					if (line !== undefined && pattern.test(line)) {
						finish(line);
						return true;
					}
				}
				return false;
			};
			const timer = setTimeout(() => {
				child.stdout?.off("data", onData);
				child.off("exit", onExit);
				reject(
					new Error(
						`timeout waiting for ${pattern}; lines=${JSON.stringify(lines)} stderr=${stderrText.slice(-500)}`,
					),
				);
			}, timeoutMs);
			const onData = () => {
				check();
			};
			if (check()) return;
			child.stdout?.on("data", onData);
			child.once("exit", onExit);
		});
	return { child, lines, waitFor, exited, stderr: () => stderrText };
}

export function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
	const tail = spawn("tail", ["--pid=" + pid, "-f", "/dev/null"], { stdio: "ignore" });
	return new Promise((resolve) => {
		const timer = setTimeout(() => tail.kill("SIGKILL"), timeoutMs);
		tail.once("exit", () => {
			clearTimeout(timer);
			let alive = true;
			try {
				process.kill(pid, 0);
			} catch {
				alive = false;
			}
			resolve(!alive);
		});
	});
}

export function socketAnswers(socketPath: string, timeoutMs: number): Promise<boolean> {
	return new Promise((resolve) => {
		let done = false;
		let busy = false;
		let watcher: ReturnType<typeof watch> | undefined;
		const finish = (value: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			watcher?.close();
			resolve(value);
		};
		const tryOnce = () => {
			if (done || busy || !existsSync(socketPath)) return;
			busy = true;
			const socket = createConnection(socketPath);
			let buffer = "";
			socket.once("connect", () => socket.write('{"id":"orphan","type":"get_protocol_info"}\n'));
			socket.on("data", (chunk) => {
				buffer += chunk.toString("utf8");
				const end = buffer.indexOf("\n");
				if (end === -1) return;
				try {
					if (JSON.parse(buffer.slice(0, end)).success === true) finish(true);
				} catch {}
				socket.destroy();
			});
			socket.once("error", () => {
				busy = false;
				socket.destroy();
			});
			socket.once("close", () => {
				busy = false;
			});
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		try {
			watcher = watch(dirname(socketPath), tryOnce);
			watcher.once("error", () => {});
		} catch {}
		tryOnce();
	});
}
