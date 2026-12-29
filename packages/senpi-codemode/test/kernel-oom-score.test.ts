import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { spawnSubprocess } from "../src/kernels/shared/subprocess-process.ts";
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

	// The suite host is Node, where a worker has no Bun.spawn, so the real worker kernel runs in a Bun of its own.
	it.runIf(bunAvailable)("is what a JavaScript cell starts, detached or not", async () => {
		const dir = await mkdtemp(join(tmpdir(), "senpi-oom-score-"));
		onTestFinished(() => rm(dir, { recursive: true, force: true }));
		const report = join(dir, "report.json");
		const cell = [
			'const { spawn } = await import("node:child_process"); const { readFileSync } = await import("node:fs");',
			'const kids = [Bun.spawn(["sleep", "30"]), Bun.spawn(["sleep", "30"], { detached: true }), spawn("sleep", ["30"])];',
			'const score = (pid) => Number(readFileSync("/proc/" + pid + "/oom_score_adj", "utf8"));',
			// The host marks a child when it hears of it: wait for that, and give up well after it should have been.
			"for (let round = 0; round < 400 && kids.some((kid) => score(kid.pid) !== 1000); round += 1) await Bun.sleep(5);",
			`await Bun.write(${JSON.stringify(report)}, JSON.stringify({ kids: kids.map((kid) => score(kid.pid)), session: score(process.pid) }));`,
			'for (const kid of kids) kid.kill("SIGKILL");',
		].join("\n");
		const driver = [
			`import { JavaScriptKernel } from ${JSON.stringify(kernelModule)};`,
			'const kernel = new JavaScriptKernel({ sessionId: "oom-score", cwd: process.cwd(), parallelPoolWidth: 1 });',
			`await kernel.run({ cellId: "oom-score", code: ${JSON.stringify(cell)}, timeoutMs: 30_000, onMessage: () => {} });`,
			"await kernel.close();",
		].join("\n");
		const run = spawnSync("bun", ["-e", driver], { encoding: "utf8", cwd: dir });

		expect(run.stderr).toBe("");
		expect(JSON.parse(await readFile(report, "utf8"))).toEqual({
			kids: [1000, 1000, 1000],
			session: scoreOf(process.pid),
		});
	});
});
