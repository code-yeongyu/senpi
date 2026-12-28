import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, MOVED_WORKTREE, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9517: a quoted string is only a guess at a path. One that is too long to look up as a whole must not
// refuse the call, but the folder it starts in and the paths inside it are still checked. macOS takes paths up to 1024
// bytes and Linux up to 4096, so the longer texts fail without the fix on both.
const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");
const longText = (sentence: string, bytes: number): string => sentence.repeat(Math.ceil(bytes / sentence.length));

describe.skipIf(process.platform === "win32")("moved-path-guard and long quoted text (#9517)", () => {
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
		const command = (text: string) => runTool(harness, "bash", { command: text });
		return { layout, project, command, run: (text: string) => command(`: "${text}"`) };
	}

	it.each([
		["with a slash", "", "see docs/notes.md and "],
		["that starts with a slash", "", "/review docs/notes.md and "],
		["with a .. between slashes", "", "see docs/../src/notes.md and "],
		["that is a data URL", "data:image/jpeg;base64,", "/9j/4AAQSkZJRgABAQ"],
		["whose first name is Korean and longer than a path", `${"\uac00".repeat(700)}/`, "docs and "],
	])("allows text %s", async (_name, start, sentence) => {
		const { run } = await setup();

		const results = [await run(start + longText(sentence, 1100)), await run(start + longText(sentence, 4200))];

		expect(results.map(({ outcome }) => outcome)).toEqual(["ok", "ok"]);
	});

	it("refuses text that holds the old path of a moved folder", async () => {
		const { layout, run } = await setup();
		const text = longText("see docs/notes.md and ", 4200);

		const result = await run(`${text}${layout.oldWorktree}/a.txt ${text}`);

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});

	it.each([
		["still there", false],
		["gone", true],
	])("refuses text that starts in the old folder through a link, with that folder %s", async (_name, gone) => {
		const { layout, project, run } = await setup();
		symlinkSync(layout.oldRoot, join(project, "out"));
		if (gone) rmSync(join(layout.oldRoot, "worktrees"), { recursive: true });

		const result = await run(`out/${MOVED_WORKTREE}/${longText("see docs/notes.md and ", 4200)}`);

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});

	// The first fits a macOS path and the second a Linux one, until the name of the breadcrumb file comes after it.
	it.each([1010, 4082])("allows a text of %i bytes, just below the limit", async (bytes) => {
		const { run } = await setup();

		expect((await run(longText("/ab/cd", bytes).slice(0, bytes))).outcome).toBe("ok");
	});

	// The guard checks 16 paths at once, so the fillers put the second path in a later batch than the long text.
	it("refuses the old path after a long text that goes up to the old folder again and again", async () => {
		const { layout, command } = await setup();
		const fillers = Array.from({ length: 15 }, (_, index) => `"/none/${index}"`).join(" ");
		const text = `${layout.oldRoot}${longText("/worktrees/..", 4200)}/dummy`;

		const result = await command(`: "${text}" ${fillers}; cat ${layout.oldWorktree}/a.txt`);

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});

	it.each([
		["again and again", longText("/../worktrees", 4200)],
		["from a folder the command may make first", "/new/../../worktrees"],
	])("refuses a path that leaves a link into the old folder %s", async (_name, middle) => {
		const { layout, project, run } = await setup();
		symlinkSync(join(layout.oldRoot, "worktrees"), join(project, "out"));

		const result = await run(`out${middle}${MOVED_WORKTREE.replace("worktrees", "")}/a.txt`);

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(layout.newWorktree);
	});

	// APFS takes names of up to 255 UTF-16 units, whatever their bytes and wherever the folder lies.
	describe.runIf(process.platform === "darwin")("with a long Korean name in a deep folder", () => {
		it.each([200, 254, 255, 500])("tells a name no file can have from one it can, %i bytes deep", async (bytes) => {
			const { project, command } = await setup();
			let folder = project;
			for (let left = bytes - Buffer.byteLength(folder); left > 0; left = bytes - Buffer.byteLength(folder))
				folder += `/${"d".repeat(left > 200 ? 100 : left - 1)}`;
			mkdirSync(folder, { recursive: true });
			const run = async (characters: number) =>
				(await command(`cd "${folder}" && : "${"\uac00".repeat(characters)}/${"ab/".repeat(200)}"`)).outcome;

			const outcomes = [];
			for (const characters of [256, 257, 275, 283, 330, 1400]) outcomes.push(await run(characters));

			expect(Buffer.byteLength(folder)).toBe(bytes);
			expect(outcomes).toEqual(outcomes.map(() => "ok"));
			// 500 bytes deep a name of 255 characters makes the path too long, but the folder can hold it.
			expect(await run(255)).toBe(bytes === 500 ? "blocked" : "ok");
		});
	});
});
