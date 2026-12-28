import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, watch } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { processIsRunning } from "../../src/utils/process-identity.ts";
import { getMessageText } from "./harness.ts";

it.skipIf(process.platform === "win32")(
	"warns the first model request after SIGKILL without stopping the command",
	async () => {
		const cwd = mkdtempSync(join(tmpdir(), "terminal-crash-"));
		const ready = join(cwd, "ready");
		const watcher = watch(cwd);
		const started = Promise.withResolvers<void>();
		watcher.on("change", () => {
			if (existsSync(ready)) started.resolve();
		});
		const run = (...args: string[]) => {
			const cli = resolve(import.meta.dirname, "../../src/cli.ts");
			const provider = join(import.meta.dirname, "terminal-crash-provider.ts");
			const child = spawn(
				"bun",
				[
					cli,
					"-e",
					provider,
					"--provider",
					"crash-test",
					"--model",
					"offline",
					"--tools",
					"bash",
					"--permission-preset",
					"full-access",
					...args,
					"-p",
					"continue",
				],
				{
					cwd,
					env: { PATH: process.env.PATH, HOME: cwd, SENPI_CODING_AGENT_DIR: join(cwd, "agent"), PI_OFFLINE: "1" },
					timeout: 30_000,
					killSignal: "SIGKILL",
				},
			);
			child.stdin.end();
			child.stdout.resume();
			child.stderr.pipe(process.stderr, { end: false });
			return child;
		};
		const engine = run();
		const exit = once(engine, "exit");
		let pid: number | undefined;
		try {
			await Promise.race([
				started.promise,
				exit.then(() => {
					throw new Error("CLI exited before bash started");
				}),
			]);
			pid = Number(readFileSync(ready, "utf8"));
			expect(pid).toBeGreaterThan(1);
			engine.kill("SIGKILL");
			expect(await exit).toEqual([null, "SIGKILL"]);
			expect(processIsRunning(pid)).toBe(true);
			expect(await once(run("--continue"), "exit")).toEqual([0, null]);
			expect(processIsRunning(pid)).toBe(true);
			const messages: unknown[] = JSON.parse(readFileSync(join(cwd, "request"), "utf8"));
			const notice = messages.map(getMessageText).find((text) => text.includes("Interrupted tool calls"));
			expect(notice).toContain("STILL RUNNING");
			expect(notice).toContain(`pid ${pid}`);
			expect(notice).toContain(`group ${pid}`);
			expect(notice).toContain("mv started ready");
			expect(notice).not.toContain("xxxxxxxxend");
			expect(notice).toContain(`kill -TERM -- -${pid}`);
		} finally {
			watcher.close();
			if (engine.exitCode === null && engine.signalCode === null) engine.kill("SIGKILL");
			if (pid !== undefined && pid > 1 && processIsRunning(pid)) process.kill(-pid, "SIGKILL");
			rmSync(cwd, { recursive: true, force: true });
		}
	},
	70_000,
);
