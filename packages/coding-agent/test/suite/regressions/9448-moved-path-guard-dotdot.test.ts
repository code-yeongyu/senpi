import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9448: `link/../x` lies beside the folder the link leads to, not beside the link. A real shell says
// where each command writes, and the guard has to refuse exactly what lands in the old folder.
const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");

describe.skipIf(process.platform === "win32")("moved-path-guard and a path that goes up again (#9448)", () => {
	const layouts: MovedLayout[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	it.each([
		["touch link/../x", "old"],
		["touch ./link/.././x", "old"],
		["touch second/../x", "old"],
		["touch dir/../link/../x", "old"],
		["touch deep/../../w1/x", "old"],
		["cd live && touch ../w1/x", "old"],
		["touch dir/../x", "project"],
		["touch link/../../../../../code/x", "project"],
	] as const)("%s writes into the %s folder and is judged by that", async (command, place) => {
		if (!guard) throw new Error("moved-path-guard is not registered");
		const layout = createMovedLayout();
		layouts.push(layout);
		const project = join(layout.home, "code");
		const beside = join(layout.oldRoot, "worktrees", "app", "live");
		for (const dir of [join(project, "dir"), join(layout.oldWorktree, "sub"), join(beside, "sub")])
			mkdirSync(dir, { recursive: true });
		symlinkSync(join(layout.oldWorktree, "sub"), join(project, "link"));
		symlinkSync("link", join(project, "second"));
		symlinkSync(beside, join(project, "live"));
		symlinkSync(join(beside, "sub"), join(project, "deep"));
		const harness = await createHarness({
			cwd: project,
			extensionFactories: [guard.factory],
			initialActiveToolNames: ["bash"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});

		const { outcome } = await runTool(harness, "bash", { command });
		rmSync(join(project, "x"), { force: true });
		rmSync(join(layout.oldWorktree, "x"), { force: true });
		spawnSync("bash", ["-c", command], { cwd: project });

		expect({ old: existsSync(join(layout.oldWorktree, "x")), project: existsSync(join(project, "x")) }).toEqual({
			old: place === "old",
			project: place === "project",
		});
		expect(outcome).toBe(place === "old" ? "blocked" : "ok");
	});
});
