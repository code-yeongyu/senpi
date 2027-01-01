import { JavaScriptKernel } from "../../src/kernels/js/context-manager.ts";

// The cell starts the application again. A leaked BUN_BE_BUN would print Bun's version instead.
if (process.argv[2] === "--version") {
	console.log("compiled-host");
} else {
	const judge = process.argv[2];
	if (judge !== undefined && !judge.startsWith("file:"))
		throw new Error("The kernel launched the application instead of Bun");
	const kernel = new JavaScriptKernel({
		sessionId: "compiled-host",
		cwd: process.cwd(),
		parallelPoolWidth: 1,
		isolation: "process",
		killGuard: {
			moduleUrl: judge ?? new URL("./src/core/kill-guard/index.ts", import.meta.url),
			agentPid: process.pid,
		},
	});
	try {
		const host = JSON.stringify(process.execPath);
		// senpi#9043: the command doesn't exist and has no target. Only a working judge refuses its argv.
		const result = await kernel.run({
			cellId: "compiled",
			code: `let refusal = null;
			try {
				process.getBuiltinModule("node:child_process").spawnSync("./absent/kill", ["-1"]);
			} catch (error) {
				refusal = error.code;
			}
			return {
				answer: 40 + 2,
				separate: process.pid !== ${process.pid},
				bundled: process.execPath === ${host},
				flag: process.env.BUN_BE_BUN ?? null,
				refusal,
				descendant: Bun.spawnSync([${host}, "--version"]).stdout.toString().trim(),
			}`,
			timeoutMs: 0,
		});
		if (!result.ok) throw new Error(result.error.message);
		console.log(result.valueRepr);
	} finally {
		await kernel.close();
	}
}
