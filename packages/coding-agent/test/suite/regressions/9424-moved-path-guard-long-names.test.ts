import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, MOVED_WORKTREE, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9424: text such as base64 can look like a path with a name no file system holds. That is an answer,
// but the folder before the name still has to be checked, and a path that is too long as a whole is no answer. These
// run against the real file system, because each one counts a name's length in its own way.
const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");
const BASE64_NAME = "QUJD".repeat(75);
const KOREAN_NAME = "\uac00".repeat(100);

describe.skipIf(process.platform === "win32")("moved-path-guard and names no file can have (#9424)", () => {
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
		mkdirSync(project);
		mkdirSync(layout.oldWorktree, { recursive: true });
		const harness = await createHarness({
			cwd: project,
			extensionFactories: [guard.factory],
			initialActiveToolNames: ["bash"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { layout, project, run: (path: string) => runTool(harness, "bash", { command: `: ${path}` }) };
	}

	it("allows a 300-byte base64 name in an ordinary folder", async () => {
		const { project, run } = await setup();

		expect((await run(join(project, BASE64_NAME))).outcome).toBe("ok");
		expect((await run(join(project, BASE64_NAME, "x", BASE64_NAME))).outcome).toBe("ok");
		// So long that the path is too long as well: the name alone already rules it out.
		expect((await run(join(project, BASE64_NAME.repeat(40)))).outcome).toBe("ok");
	});

	it("refuses the same name behind a link into the old folder", async () => {
		const { layout, project, run } = await setup();
		symlinkSync(layout.oldWorktree, join(project, "out"));

		const result = await run(join(project, "out", BASE64_NAME));

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});

	it("allows text with a slash whose first part is a file, unless that file is in the old folder", async () => {
		const { layout, project, run } = await setup();
		writeFileSync(join(project, "README.md"), "");
		writeFileSync(join(layout.oldWorktree, "README.md"), "");
		symlinkSync(layout.oldWorktree, join(project, "out"));

		expect((await run("README.md/CHANGELOG.md")).outcome).toBe("ok");
		expect((await run(join(project, "README.md", "a", "b"))).outcome).toBe("ok");
		const result = await run(join(project, "out", "README.md", "CHANGELOG.md"));

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});

	it("refuses a path that is too long as a whole", async () => {
		const { project, run } = await setup();

		const result = await run(join(project, ...Array.from({ length: 3000 }, () => "ab")));

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain("ENAMETOOLONG");
	});

	// 300 bytes but 100 characters: APFS holds this name, so it can be a real link.
	it.runIf(process.platform === "darwin")("refuses a link with a long Korean name into the old folder", async () => {
		const { layout, project, run } = await setup();
		symlinkSync(join(layout.oldRoot, "worktrees"), join(project, KOREAN_NAME));

		const result = await run(join(project, KOREAN_NAME, MOVED_WORKTREE.replace("worktrees/", ""), "a.txt"));

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});
});
