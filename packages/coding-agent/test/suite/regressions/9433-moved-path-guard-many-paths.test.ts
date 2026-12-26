import { mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, MOVED_WORKTREE, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9433: a symlink into an old data folder counts at every position of a call: every path is checked,
// and a call that holds more than can be scanned is refused as a whole.
const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");

const unknownTool: ExtensionFactory = (pi) =>
	pi.registerTool({
		name: "third_party_upload",
		label: "upload",
		description: "Uploads values.",
		parameters: Type.Object({ values: Type.Array(Type.String()) }),
		execute: async () => ({ content: [{ type: "text", text: "uploaded" }], details: {} }),
	});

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
			extensionFactories: [guard.factory, unknownTool],
			initialActiveToolNames: ["bash", "third_party_upload"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		const files = (folder: string, count: number) =>
			Array.from({ length: count }, (_, index) => join(project, folder, `f${index}`));
		return { layout, harness, files, viaLink: join(project, "old-data", MOVED_WORKTREE, "a.txt") };
	}

	it.each([67, 140, 1000])("refuses a symlink into an old data folder as path %i of a call", async (position) => {
		const { layout, harness, files, viaLink } = await setup();
		const paths = [...files("real", position - 1), viaLink];

		const result = await runTool(harness, "bash", { command: `: ${paths.join(" ")}` });

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(join(layout.newWorktree, "a.txt"));
	});

	it.each(["dangling", "chain"])(
		"refuses a write through a %s link to a file the old folder does not hold yet",
		async (name) => {
			const { layout, harness, files } = await setup();
			const project = dirname(dirname(files("real", 1)[0] ?? ""));
			symlinkSync(join(layout.oldRoot, MOVED_WORKTREE, "new.txt"), join(project, "dangling"));
			symlinkSync(join(project, "dangling"), join(project, "chain"));

			const result = await runTool(harness, "bash", { command: `: ${join(project, name)}` });

			expect(result.outcome).toBe("blocked");
			expect(result.text).toContain(join(layout.newWorktree, "new.txt"));
		},
	);

	it("refuses a call of an unclassified tool with more text values than are scanned", async () => {
		const { harness } = await setup();
		const values = (count: number) => Array.from({ length: count }, (_, index) => `value ${index}`);

		expect((await runTool(harness, "third_party_upload", { values: values(4096) })).outcome).toBe("ok");
		const result = await runTool(harness, "third_party_upload", { values: values(4097) });

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain("more than 4096 text values");
	});

	it("allows a call with many paths through a symlink that leads elsewhere", async () => {
		const { harness, files } = await setup();

		const result = await runTool(harness, "bash", { command: `: ${files("linked", 287).join(" ")}` });

		expect(result.outcome).toBe("ok");
	});
});
