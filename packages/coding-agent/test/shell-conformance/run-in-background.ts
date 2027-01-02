import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getBashShellConfig, getBundledShellConfig } from "@earendil-works/pi-agent-core/node";
import { createLocalShellOperations } from "../../src/core/tools/bash.ts";
import type { CaseProcesses } from "./case-processes.ts";
import type { CaseResult } from "./run-case.ts";

const oracle = process.env.SENPI_SHELL_CONFORMANCE_ORACLE ?? (process.platform === "win32" ? undefined : "/bin/bash");
const onGo = (action: string) => `const { existsSync } = require("fs");
const timer = setInterval(() => { if (existsSync("go")) { clearInterval(timer); ${action} } }, 20);`;

/** Windows refuses to rename the working directory of a running program, so a rename succeeds once the last one ended. */
async function lastProgramEnded(cwd: string, processes: CaseProcesses): Promise<void> {
	for (;;) {
		try {
			await rename(cwd, `${cwd}-ended`);
			break;
		} catch (error) {
			if (processes.remaining() < 5_000) throw new Error("the background work did not end", { cause: error });
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}
	await rename(`${cwd}-ended`, cwd);
}

/**
 * Runs the command with senpi's bash tool, which is who has to hear a shell that stays for its background work. The work
 * waits for `go`, so `out` proves that it outlived the answer.
 */
export async function runInBackground(
	command: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	script: string,
	processes: CaseProcesses,
): Promise<CaseResult> {
	await writeFile(join(cwd, "late.cjs"), onGo('console.log("late");'));
	await writeFile(join(cwd, "copy.cjs"), onGo("process.stdin.pipe(process.stdout);"));
	await writeFile(join(cwd, "lines.cjs"), 'process.stdout.write("line\\n".repeat(20_000));');
	const config = command === oracle ? getBashShellConfig(command) : getBundledShellConfig(command);
	const stdout: Buffer[] = [];
	const { exitCode } = await createLocalShellOperations("bash", () => ({ ...config, kind: "bash" as const })).exec(
		script,
		cwd,
		{
			onData: (data) => stdout.push(data),
			env: { ...env, NODE: process.execPath.replaceAll("\\", "/") },
			timeout: processes.remaining() / 1_000,
		},
	);
	const out = join(cwd, "out");
	const size = () => (existsSync(out) ? readFileSync(out).length : 0);
	if (size() > 0) throw new Error("the background work did not wait for the answer");
	await writeFile(join(cwd, "go"), "");
	// The work reports nothing but its file, so its end is a whole file or the case deadline.
	const whole = script.includes("lines.cjs") ? 100_000 : "late\n".length;
	while (size() < whole && processes.remaining() > 5_000) await new Promise((resolve) => setTimeout(resolve, 25));
	await lastProgramEnded(cwd, processes);
	return { stdout: Buffer.concat([...stdout, readFileSync(out)]), stderr: Buffer.alloc(0), exit: exitCode };
}
