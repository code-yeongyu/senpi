import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { builtinExtensions } from "../../src/core/extensions/builtin/index.ts";
import { flushGuardLog, guardLogPath } from "../../src/core/extensions/builtin/moved-path-guard/guard-log.ts";
import { createHarness, type Harness } from "./harness.ts";
import { createMovedLayout, type MovedLayout, runTool, stallHelperWhen } from "./moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#2898 third review M-a and senpi#9424: a call with a path whose lookup never answers is refused. A
// path spelled with SLOW never finishes canonicalizing here, standing in for a wedged mount; the guard's own deadline,
// not filesystem speed, decides when it gives up.

const slowStarts = vi.hoisted(() => ({ count: 0, release: [] as Array<(error: Error) => void> }));

vi.mock("../../src/core/tools/filesystem-policy.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/core/tools/filesystem-policy.ts")>();
	return {
		...actual,
		resolveFilesystemPath: (path: string) => {
			if (!path.includes("SLOW")) return actual.resolveFilesystemPath(path);
			slowStarts.count++;
			return new Promise<string>((_resolve, reject) => slowStarts.release.push(reject));
		},
	};
});

const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");

async function guardLogEvents(): Promise<Array<Record<string, unknown>>> {
	await flushGuardLog();
	const text = await readFile(guardLogPath(), "utf8").catch(() => "");
	return text
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("moved-path-guard call deadline (#2898, #9424)", () => {
	const layouts: MovedLayout[] = [];
	const harnesses: Harness[] = [];
	let restoreHelper: () => void;

	afterEach(() => {
		restoreHelper();
		// The guard keeps a lookup that never ends in mind, as it must; the next test starts without one.
		for (const release of slowStarts.release.splice(0)) release(new Error("the mount answered"));
		vi.unstubAllEnvs();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	async function setup() {
		restoreHelper = stallHelperWhen((op, path) => op === "canonical" && path.includes("SLOW"));
		if (!guard) throw new Error("moved-path-guard is not registered");
		const layout = createMovedLayout();
		layouts.push(layout);
		const harness = await createHarness({
			cwd: layout.home,
			extensionFactories: [guard.factory],
			initialActiveToolNames: ["bash"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { layout, harness };
	}

	it("refuses a path whose lookup never answers, names it, and logs the deadline", async () => {
		const { layout, harness } = await setup();

		const result = await runTool(harness, "bash", { command: `touch ${layout.oldWorktree}/SLOWdir/a.txt` });

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(join(layout.oldWorktree, "SLOWdir", "a.txt"));
		expect(result.text).toContain("did not finish within 2 seconds");
		expect(await guardLogEvents()).toContainEqual(
			expect.objectContaining({ event: "call_bound_reached", bound: "deadline" }),
		);
	});

	it("refuses the whole call when one of its paths never answers, without calling a re-used worktree moved", async () => {
		const { layout, harness } = await setup();
		vi.stubEnv("HOME", layout.home);
		mkdirSync(join(layout.oldWorktree, "src"), { recursive: true });
		writeFileSync(join(layout.oldWorktree, ".git"), "gitdir: /elsewhere/.git/worktrees/w1\n");
		const files = Array.from({ length: 20 }, (_, index) => join(layout.oldWorktree, "src", `f${index}.ts`)).join(" ");
		const slow = join(layout.home, "elsewhere", "SLOW");

		const result = await runTool(harness, "bash", { command: `cd ${layout.oldWorktree} && touch ${files} ${slow}` });

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain(slow);
		expect(result.text).not.toContain(layout.newRoot);
	});

	// Third review L-c: once the call deadline passes, the probe loop starts no further filesystem work.
	it("starts no filesystem step after the call deadline", async () => {
		const { layout, harness } = await setup();
		const slow = Array.from({ length: 40 }, (_, index) => join(layout.home, "elsewhere", `SLOW${index}`)).join(" ");
		slowStarts.count = 0;

		expect(await runTool(harness, "bash", { command: `touch ${slow}` })).toMatchObject({ outcome: "blocked" });

		// One batch was waiting when the deadline passed; the paths after it were never looked up.
		expect(slowStarts.count).toBeGreaterThan(0);
		expect(slowStarts.count).toBeLessThan(40);
	});

	// The re-used decision holds whatever spelling names the worktree, even after a timed-out lookup made the guard
	// remember the breadcrumb under a non-canonical spelling (a symlinked home, macOS /var vs /private/var).
	it("allows a re-used worktree named through another spelling of the home", async () => {
		const { layout, harness } = await setup();
		mkdirSync(join(layout.oldWorktree, "src"), { recursive: true });
		writeFileSync(join(layout.oldWorktree, ".git"), "gitdir: /elsewhere/.git/worktrees/w1\n");
		const alias = `${layout.home}-alias`;
		symlinkSync(layout.home, alias);
		const aliasRoot = join(alias, ".t3");
		try {
			const slow = await runTool(harness, "bash", {
				command: `touch ${join(aliasRoot, "userdata", "omo-sessions", "SLOW")}`,
			});
			const files = Array.from({ length: 70 }, (_, index) =>
				join(aliasRoot, "worktrees", "app", "w1", `f${index}.ts`),
			);
			const reused = await runTool(harness, "bash", { command: `touch ${files.join(" ")}` });

			expect(slow.outcome).toBe("blocked");
			expect(reused.outcome).toBe("ok");
		} finally {
			rmSync(alias, { force: true });
		}
	});

	it("applies the rule to a path outside the old data folders too", async () => {
		const { layout, harness } = await setup();

		const result = await runTool(harness, "bash", { command: `touch ${layout.home}/elsewhere/SLOW/a.txt; echo ran` });

		expect(result.outcome).toBe("blocked");
		expect(result.text).not.toContain("ran\n");
	});
});
