import { JavaScriptKernel } from "../../src/kernels/js/context-manager.ts";

// The cell starts the application again. A leaked BUN_BE_BUN would print Bun's version instead.
if (process.argv[2] === "--version") {
	console.log("compiled-host");
} else {
	if (process.argv[2] !== undefined) throw new Error("The kernel launched the application instead of Bun");
	const kernel = new JavaScriptKernel({
		sessionId: "compiled-host",
		cwd: process.cwd(),
		parallelPoolWidth: 1,
		isolation: "process",
	});
	try {
		const host = JSON.stringify(process.execPath);
		const result = await kernel.run({
			cellId: "compiled",
			code: `return {
				answer: 40 + 2,
				separate: process.pid !== ${process.pid},
				bundled: process.execPath === ${host},
				flag: process.env.BUN_BE_BUN ?? null,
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
