import { mkdirSync, symlinkSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import movedPathGuardExtension from "../../../src/core/extensions/builtin/moved-path-guard/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createMovedLayout, stallHelperWhen } from "../moved-path-guard-fixtures.ts";

// One guard check in a process that has trusted no breadcrumb yet. One real lookup is disturbed: the open of the folder's
// breadcrumb, or the realpath of the target. "slow" delays it by 0.7 s, "hang" never answers, anything else is the code
// it fails with.
const [scenario, lookup, disturbance = "none"] = process.argv.slice(2);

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
if (scenario === "link") symlinkSync(layout.oldRoot, join(project, "old-data"));
const target = {
	moved: join(layout.oldWorktree, "a.txt"),
	link: join(project, "old-data", "worktrees", "app", "w1", "a.txt"),
	ordinary: join(project, "plain", "a.txt"),
}[String(scenario)];
if (target === undefined) throw new Error(`unknown scenario ${scenario}`);
const disturbed =
	lookup === "target"
		? target
		: join(scenario === "ordinary" ? join(project, "plain") : layout.oldRoot, "omo-desktop-moved.json");

async function disturb(path: unknown): Promise<void> {
	if (String(path) !== disturbed || disturbance === "none") return;
	if (disturbance === "slow") await new Promise((resolve) => setTimeout(resolve, 700));
	else if (disturbance === "hang") await new Promise(() => {});
	else throw Object.assign(new Error(disturbance), { code: disturbance });
}
const { open, realpath } = fsPromises;
fsPromises.open = async (...args: Parameters<typeof open>) => {
	await disturb(args[0]);
	return open(...args);
};
fsPromises.realpath = (async (...args: Parameters<typeof realpath>) => {
	await disturb(args[0]);
	return realpath(...args);
}) as typeof realpath;
syncBuiltinESMExports();

// A pending hang holds no handle, so something else has to keep the process alive until the guard decides.
const alive = setInterval(() => {}, 1000);
const restoreHelper = stallHelperWhen(
	(op, path) => disturbance === "hang" && path === disturbed && op === (lookup === "target" ? "canonical" : "read"),
);
const startedAt = performance.now();
const result = await handler({ toolName: "bash", input: { command: `touch ${target}` } }, { cwd: layout.home });
restoreHelper();
clearInterval(alive);
process.stdout.write(
	JSON.stringify({
		blocked: result?.block === true,
		reason: result?.reason ?? "",
		ms: Math.round(performance.now() - startedAt),
		target,
		newLocation: join(layout.newWorktree, "a.txt"),
	}),
);
layout.cleanup();
