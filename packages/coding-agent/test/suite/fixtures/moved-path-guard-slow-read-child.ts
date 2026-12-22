import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import movedPathGuardExtension from "../../../src/core/extensions/builtin/moved-path-guard/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createMovedLayout } from "../moved-path-guard-fixtures.ts";

// One guard check in a process that has trusted no breadcrumb yet. The first `slowReads` opens of one breadcrumb file
// take longer than a lookup step may, or fail with `failure` as they do when the process is out of file descriptors;
// every other open really happens.
const SLOW_MS = 700;
const [scenario, slowReads, failure] = [process.argv[2], Number(process.argv[3]), process.argv[4]];

type Handler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
let handler: Handler | undefined;
movedPathGuardExtension({
	registerFilesystemPolicy() {},
	on(_event: string, registered: Handler) {
		handler = registered;
	},
} as unknown as ExtensionAPI);
if (!handler) throw new Error("the guard registered no tool_call handler");

const layout = createMovedLayout({ breadcrumb: scenario !== "never-moved" });
const project = join(layout.home, "code");
const target =
	scenario === "unrelated"
		? join(project, "a.txt")
		: scenario === "never-moved"
			? join(layout.oldRoot, "notes", "a.txt")
			: join(layout.oldWorktree, "a.txt");
const slowFile = join(scenario === "unrelated" ? project : layout.oldRoot, "omo-desktop-moved.json");

let opens = 0;
const realOpen = fsPromises.open;
fsPromises.open = async (...args: Parameters<typeof realOpen>) => {
	if (String(args[0]) === slowFile && ++opens <= slowReads) {
		if (failure) throw Object.assign(new Error(failure), { code: failure });
		await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
	}
	return realOpen(...args);
};
syncBuiltinESMExports();

const result = await handler({ toolName: "bash", input: { command: `touch ${target}` } }, { cwd: layout.home });
process.stdout.write(
	JSON.stringify({
		blocked: result?.block === true,
		reason: result?.reason ?? "",
		opens,
		newWorktree: layout.newWorktree,
	}),
);
layout.cleanup();
