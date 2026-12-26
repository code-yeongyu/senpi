import childProcess from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// senpi#9474: a Windows host that starts one command and awaits waitExit() must stay alive until the exit result is
// set, even when the supervisor's own exit is handled before the last control-pipe event arrives.
const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("Windows job session in a real host process", () => {
	it("keeps the host alive until the session settles, then lets the host exit on its own", async () => {
		const directory = mkdtempSync(join(tmpdir(), "senpi-job-host-"));
		directories.push(directory);
		const source = pathToFileURL(fileURLToPath(new URL("../src/pipe-fallback.ts", import.meta.url))).href;
		const host = join(directory, "host.mjs");
		writeFileSync(
			host,
			[
				`import childProcess from "node:child_process";`,
				`import { EventEmitter } from "node:events";`,
				`import { syncBuiltinESMExports } from "node:module";`,
				`import { Duplex } from "node:stream";`,
				`import { createPipeFallbackSession } from ${JSON.stringify(source)};`,
				`Object.defineProperty(process, "platform", { configurable: true, value: "win32" });`,
				`class KeepAlive {`,
				`\tconstructor(count) {`,
				`\t\tthis.remaining = count;`,
				`\t\tthis.timer = setInterval(() => {}, 60_000);`,
				`\t}`,
				`\trelease() {`,
				`\t\tthis.remaining -= 1;`,
				`\t\tif (this.remaining <= 0) this.timer.unref();`,
				`\t}`,
				`}`,
				`const supervisorKeep = new KeepAlive(3);`,
				`const socketKeep = new KeepAlive(1);`,
				`class FakeStream extends EventEmitter {`,
				`\tunref() {`,
				`\t\tsupervisorKeep.release();`,
				`\t}`,
				`}`,
				`class FakeSupervisor extends EventEmitter {`,
				`\tpid = 4242;`,
				`\tstdin = null;`,
				`\tstdout = new FakeStream();`,
				`\tstderr = new FakeStream();`,
				`\texitCode = null;`,
				`\tsignalCode = null;`,
				`\tunref() {`,
				`\t\tsupervisorKeep.release();`,
				`\t}`,
				`\tkill() {`,
				`\t\treturn true;`,
				`\t}`,
				`}`,
				`class ControlDuplex extends Duplex {`,
				`\t_read() {}`,
				`\t_write(_chunk, _encoding, done) {`,
				`\t\tdone();`,
				`\t}`,
				`\tunref() {`,
				`\t\tsocketKeep.release();`,
				`\t}`,
				`\tsend(event) {`,
				`\t\tthis.push(Buffer.from(JSON.stringify(event) + "\\n", "utf8"));`,
				`\t}`,
				`\tfinish() {`,
				`\t\tthis.push(null);`,
				`\t}`,
				`}`,
				`const supervisor = new FakeSupervisor();`,
				`childProcess.spawn = () => supervisor;`,
				`syncBuiltinESMExports();`,
				`const control = new ControlDuplex();`,
				`const session = createPipeFallbackSession({`,
				`\tcommand: "C:\\\\shell\\\\bash.exe",`,
				`\targs: ["-c", "echo hi"],`,
				`\twindowsJobSupervisor: { kind: "bun", path: "C:\\\\Bun\\\\bun.exe" },`,
				`\topenWindowsJobControl: (pipeName) => ({`,
				`\t\tpath: pipeName,`,
				`\t\tconnected: Promise.resolve(control),`,
				`\t\tclose() {},`,
				`\t}),`,
				`});`,
				`await new Promise((resolve) => setImmediate(resolve));`,
				`control.send({ event: "started", pid: 900 });`,
				`await new Promise((resolve) => setImmediate(resolve));`,
				`// The supervisor's exit is handled before the pipe carries its last events.`,
				`supervisor.emit("exit", 1, null);`,
				`setTimeout(() => {`,
				`\tcontrol.send({ event: "exit", code: 7 });`,
				`\tcontrol.send({ event: "emptied" });`,
				`\tcontrol.finish();`,
				`}, 0).unref?.();`,
				`const exit = await session.waitExit();`,
				`process.stdout.write("SETTLED " + JSON.stringify(exit) + "\\n");`,
			].join("\n"),
		);
		const child = childProcess.spawn(process.execPath, [host], {
			cwd: directory,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		const code = await new Promise<number | null>((resolve, reject) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`the host did not exit within 10 s; stdout=${stdout} stderr=${stderr}`));
			}, 10_000);
			child.once("exit", (exitCode) => {
				clearTimeout(timer);
				resolve(exitCode);
			});
			child.once("error", (error) => {
				clearTimeout(timer);
				reject(error);
			});
		});

		expect(stderr).not.toContain("unsettled top-level await");
		expect(stdout).toContain('SETTLED {"exitCode":7');
		expect(code).toBe(0);
	});
});
