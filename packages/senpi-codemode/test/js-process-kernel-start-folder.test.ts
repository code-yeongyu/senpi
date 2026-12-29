import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { JavaScriptKernel } from "../src/kernels/js/context-manager.ts";
import {
	resolveJavaScriptProcessCommand,
	resolveJsProcessEntryUrl,
	spawnProcessWorker,
} from "../src/kernels/js/process-worker.ts";
import { spawnSubprocess } from "../src/kernels/shared/subprocess-process.ts";
import { NO_CELL_DEADLINE, parseJavaScriptResult, runJavaScriptCell } from "./eval/js-kernel-harness.ts";
import { kernels } from "./js-process-fixtures.ts";

const folders: string[] = [];
afterEach(() => {
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function sessionFolder(): string {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), "kernel-folder-")));
	folders.push(folder);
	writeFileSync(join(folder, "file.txt"), "text");
	return folder;
}

it("starts beside the kernel's own program", async () => {
	const entry = resolveJsProcessEntryUrl();
	const started: (string | undefined)[] = [];
	const worker = spawnProcessWorker(entry, {
		cwd: sessionFolder(),
		parallelPoolWidth: 1,
		spawn: (command, args, options) => {
			started.push(options.cwd);
			return spawnSubprocess(undefined, { command, args, cwd: options.cwd ?? "", env: options.env ?? {} });
		},
	});
	await worker.terminate();

	expect(started).toEqual([dirname(fileURLToPath(entry))]);
});

it.each(["bun", "node"])("runs its cells in the session's folder under %s", async (runtime) => {
	const folder = sessionFolder();
	const kernel = new JavaScriptKernel({
		sessionId: `start-folder-${crypto.randomUUID()}`,
		cwd: folder,
		parallelPoolWidth: 2,
		isolation: "process",
		processExecPath: resolveJavaScriptProcessCommand(undefined, process.platform, runtime, ""),
	});
	kernels.add(kernel);

	const cell = await runJavaScriptCell(
		kernel,
		'const fs = await import("node:fs"); return { cwd: process.cwd(), text: fs.readFileSync("file.txt", "utf8") };',
		NO_CELL_DEADLINE,
	);

	expect(parseJavaScriptResult(cell.result)).toEqual({ cwd: folder, text: "text" });
});
