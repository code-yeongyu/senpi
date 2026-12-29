import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { JavaScriptKernel } from "../src/kernels/js/context-manager.ts";
import { spawnSubprocess } from "../src/kernels/shared/subprocess-process.ts";
import { NO_CELL_DEADLINE, parseJavaScriptResult, runJavaScriptCell } from "./eval/js-kernel-harness.ts";
import { hasPython3, liveKernel, runCell } from "./py-kernel/fixtures.ts";

// Platform contract: when memory runs out on Linux, what a cell started goes before the session that started it.
const linux = process.platform === "linux";
const bunAvailable = spawnSync("bun", ["--version"], { encoding: "utf8" }).status === 0;
const python = linux && (await hasPython3());
const kernelModule = fileURLToPath(new URL("../src/kernels/js/context-manager.ts", import.meta.url));
const scoreOf = (pid: number) => Number(readFileSync(`/proc/${pid}/oom_score_adj`, "utf8"));

describe.runIf(linux)("the OOM killer's first victim", () => {
	it.runIf(python)("is the Python kernel and what its cells start, not the session", async () => {
		const session = scoreOf(process.pid);
		const kernel = await liveKernel({});
		onTestFinished(() => kernel.close());

		const run = await runCell(
			kernel,
			"import subprocess\nread = ['cat', '/proc/self/oom_score_adj']\n[int(open(read[1]).read()), int(subprocess.run(read, capture_output=True).stdout)]",
		);

		expect(run).toMatchObject({ ok: true, valueRepr: "[1000, 1000]" });
		expect(scoreOf(process.pid)).toBe(session);
	});

	it("is a Ruby, Julia or process kernel", async () => {
		const child = spawnSubprocess(undefined, { command: "sleep", args: ["30"], cwd: tmpdir(), env: process.env });
		onTestFinished(() => void child.kill("SIGKILL"));
		expect(scoreOf(child.pid ?? 0)).toBe(1000);
	});

	describe("is what a JavaScript cell starts, detached or not", () => {
		const cell = [
			'const { exec, execFile, spawn } = await import("node:child_process"); const { readFileSync } = await import("node:fs");',
			'const kids = [spawn("sleep", ["30"]), spawn("sleep", ["30"], { detached: true }), exec("exec sleep 30"), execFile("sleep", ["30"])];',
			'if (globalThis.Bun) kids.push(Bun.spawn(["sleep", "30"]), Bun.spawn(["sleep", "30"], { detached: true }));',
			'const score = (pid) => Number(readFileSync("/proc/" + pid + "/oom_score_adj", "utf8"));',
			"const scores = { kids: kids.map((kid) => score(kid.pid)), session: score(process.pid) };",
			'for (const kid of kids) kid.kill("SIGKILL");',
			"return JSON.stringify(scores);",
		].join("\n");

		it("in a session on Node, and the write asks no permission of the cell", async () => {
			const calls: { readonly tool: string }[] = [];
			const kernel = new JavaScriptKernel({
				sessionId: "oom-score",
				cwd: tmpdir(),
				parallelPoolWidth: 1,
				permissions: {
					state: () => ({ active: true, epoch: 1, rules: [{ permission: "write", pattern: "*", layer: "user" }] }),
					decide: (_token, call) => {
						calls.push(call);
						return { action: "pass" };
					},
				},
			});
			onTestFinished(() => kernel.close());

			const run = await runJavaScriptCell(kernel, cell, NO_CELL_DEADLINE);

			expect(JSON.parse(String(parseJavaScriptResult(run.result)))).toEqual({
				kids: [1000, 1000, 1000, 1000],
				session: scoreOf(process.pid),
			});
			expect(calls.filter((call) => call.tool === "write")).toEqual([]);
		});

		it.runIf(bunAvailable)("in a session on Bun", async () => {
			const driver = [
				`import { JavaScriptKernel } from ${JSON.stringify(kernelModule)};`,
				'const kernel = new JavaScriptKernel({ sessionId: "oom-score", cwd: process.cwd(), parallelPoolWidth: 1 });',
				`const run = await kernel.run({ cellId: "oom-score", code: ${JSON.stringify(cell)}, timeoutMs: 0, onMessage: () => {} });`,
				"await kernel.close();",
				"console.log(JSON.stringify(run));",
			].join("\n");
			const run = spawnSync("bun", ["-e", driver], { encoding: "utf8", cwd: tmpdir() });

			expect(run.stderr).toBe("");
			expect(JSON.parse(String(parseJavaScriptResult(JSON.parse(run.stdout))))).toEqual({
				kids: [1000, 1000, 1000, 1000, 1000, 1000],
				session: scoreOf(process.pid),
			});
		});
	});
});
