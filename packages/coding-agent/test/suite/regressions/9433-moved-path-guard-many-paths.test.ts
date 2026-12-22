import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, MOVED_WORKTREE, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9433: a symlink into an old data folder counts at every position of a call, also past the number of
// paths the guard resolves one by one.
const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");

describe.skipIf(process.platform === "win32")("moved-path-guard and calls that name many paths (#9433)", () => {
	const layouts: MovedLayout[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	async function setup() {
		if (!guard) throw new Error("moved-path-guard is not registered");
		const layout = createMovedLayout();
		layouts.push(layout);
		const project = join(layout.home, "code");
		mkdirSync(join(project, "real"), { recursive: true });
		symlinkSync(layout.oldRoot, join(project, "old-data"));
		symlinkSync(join(project, "real"), join(project, "linked"));
		const harness = await createHarness({
			cwd: project,
			extensionFactories: [guard.factory],
			initialActiveToolNames: ["bash"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const files = (folder: string, count: number) =>
			Array.from({ length: count }, (_, index) => join(project, folder, `f${index}`));
		return { layout, harness, files, viaLink: join(project, "old-data", MOVED_WORKTREE, "a.txt") };
	}

	it.each([66, 140, 1000])("refuses a symlink into an old data folder as path %i of a call", async (position) => {
		const { layout, harness, files, viaLink } = await setup();
		const paths = [...files("real", position - 1), viaLink];

		const result = await runTool(harness, "bash", { command: `: ${paths.join(" ")}` });

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(join(layout.newWorktree, "a.txt"));
	});

	it("allows a call with many paths through a symlink that leads elsewhere", async () => {
		const { harness, files } = await setup();

		const result = await runTool(harness, "bash", { command: `: ${files("linked", 300).join(" ")}` });

		expect(result.outcome).toBe("ok");
	});
});
