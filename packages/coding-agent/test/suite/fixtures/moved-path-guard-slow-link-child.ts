import { mkdirSync, symlinkSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import movedPathGuardExtension from "../../../src/core/extensions/builtin/moved-path-guard/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createMovedLayout } from "../moved-path-guard-fixtures.ts";

// One guard check in a fresh process. The first `slowLookups` attempts to resolve the target take longer than a lookup
// step may; every attempt then really happens.
const SLOW_MS = 700;
const [scenario, slowLookups] = [process.argv[2], Number(process.argv[3])];

type Handler = (event: unknown, ctx: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>;
let handler: Handler | undefined;
movedPathGuardExtension({
	registerFilesystemPolicy() {},
	on(_event: string, registered: Handler) {
		handler = registered;
	},
} as unknown as ExtensionAPI);
if (!handler) throw new Error("the guard registered no tool_call handler");

const layout = createMovedLayout();
const project = join(layout.home, "code");
mkdirSync(join(project, "plain"), { recursive: true });
symlinkSync(layout.oldRoot, join(project, "old-data"));
symlinkSync(join(project, "plain"), join(project, "other"));
const target =
	scenario === "link-to-moved"
		? join(project, "old-data", "worktrees", "app", "w1", "a.txt")
		: scenario === "link-elsewhere"
			? join(project, "other", "a.txt")
			: scenario === "system-link"
				? "/tmp/senpi-9430/a.txt"
				: join(project, "plain", "a.txt");

let lookups = 0;
const realRealpath = fsPromises.realpath;
fsPromises.realpath = (async (...args: Parameters<typeof realRealpath>) => {
	if (String(args[0]) === target && ++lookups <= slowLookups)
		await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
	return realRealpath(...args);
}) as typeof realRealpath;
syncBuiltinESMExports();

const startedAt = performance.now();
const result = await handler({ toolName: "bash", input: { command: `touch ${target}` } }, { cwd: layout.home });
process.stdout.write(
	JSON.stringify({
		blocked: result?.block === true,
		reason: result?.reason ?? "",
		lookups,
		ms: Math.round(performance.now() - startedAt),
		newWorktree: layout.newWorktree,
	}),
);
layout.cleanup();
