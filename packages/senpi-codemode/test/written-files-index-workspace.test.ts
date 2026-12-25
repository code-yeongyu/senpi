import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	cellFixture,
	cleanupFixtures,
	git,
	indexSnapshot,
	initRepo,
	put,
	reportedPaths,
	runCell,
	tempRoot,
} from "./written-files-index-fixtures.ts";

afterEach(() => {
	cleanupFixtures();
});

// senpi#9700: the same files as before are reported for each workspace shape.
describe("written files with a private index", () => {
	it("lists and hooks written files in the second cell of a fresh clone and a fresh worktree", async () => {
		const root = tempRoot();
		const origin = initRepo(root, { "src/a.ts": "export const a = 1;\n" });
		const clone = join(root, "clone");
		execFileSync("git", ["clone", "--quiet", "--shared", origin, clone]);
		git(origin, "worktree", "add", "--quiet", join(root, "wt"), "HEAD");

		for (const [name, cwd] of [
			["clone", clone],
			["worktree", join(root, "wt")],
		] as const) {
			const index = resolve(
				cwd,
				execFileSync("git", ["-C", cwd, "rev-parse", "--git-path", "index"], { encoding: "utf8" }).trim(),
			);
			const before = indexSnapshot(index);
			const artifactsDir = join(root, `artifacts-${name}`);
			const fixture = cellFixture(cwd, artifactsDir);

			expect(await runCell(fixture, () => {})).toBeUndefined();
			const files = await runCell(fixture, () => {
				put(cwd, "src/a.ts", "export const a = 2;\n");
				put(cwd, "src/new.ts", "export const created = 3;\n");
			});

			expect(files).toEqual(["src/a.ts", "src/new.ts"]);
			expect(reportedPaths(fixture)).toEqual([join(cwd, "src", "a.ts"), join(cwd, "src", "new.ts")]);
			expect(indexSnapshot(index)).toEqual(before);
			expect(existsSync(`${index}.lock`)).toBe(false);
			expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
		}
	});

	it("reports the committed and modified files after a branch switch inside a cell", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "a.ts": "export const a = 1;\n" });
		git(repo, "checkout", "--quiet", "-b", "other");
		put(repo, "a.ts", "export const a = 2;\n");
		put(repo, "b.ts", "export const b = 3;\n");
		git(repo, "add", "--all");
		git(repo, "commit", "--quiet", "--message", "other branch");
		git(repo, "checkout", "--quiet", "main");
		const artifactsDir = join(root, "artifacts");
		const fixture = cellFixture(repo, artifactsDir);

		const files = await runCell(fixture, () => {
			git(repo, "checkout", "--quiet", "other");
		});

		expect(files).toEqual(["a.ts", "b.ts"]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("lists a file written in a linked worktree without touching its index", async () => {
		const root = tempRoot();
		const origin = initRepo(root, { "src/a.ts": "export const a = 1;\n" });
		const worktree = join(root, "wt");
		git(origin, "worktree", "add", "--quiet", worktree, "HEAD");
		const index = resolve(
			worktree,
			execFileSync("git", ["-C", worktree, "rev-parse", "--git-path", "index"], { encoding: "utf8" }).trim(),
		);
		const before = indexSnapshot(index);
		const artifactsDir = join(root, "artifacts");
		const fixture = cellFixture(worktree, artifactsDir);

		const files = await runCell(fixture, () => {
			put(worktree, "src/a.ts", "export const a = 2;\n");
		});

		expect(files).toEqual(["src/a.ts"]);
		expect(indexSnapshot(index)).toEqual(before);
		expect(existsSync(`${index}.lock`)).toBe(false);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("lists only the files inside a subfolder workspace", async () => {
		const root = tempRoot();
		const repo = initRepo(root, {
			"pkg/src/a.ts": "export const a = 1;\n",
			"other/b.ts": "export const b = 1;\n",
		});
		const workspace = join(repo, "pkg");
		const artifactsDir = join(root, "artifacts");
		const fixture = cellFixture(workspace, artifactsDir);

		const files = await runCell(fixture, () => {
			put(workspace, "src/a.ts", "export const a = 2;\n");
			put(workspace, "src/new.ts", "export const created = 3;\n");
			put(repo, "other/b.ts", "export const b = 2;\n");
			put(repo, "other/outside.ts", "export const outside = 4;\n");
		});

		expect(files).toEqual(["src/a.ts", "src/new.ts"]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("leaves out excluded folders when the whole repository is walked without a pathspec", async () => {
		const root = tempRoot();
		const repo = initRepo(root, {
			"src/base.ts": "export const base = 1;\n",
			"vendor/old.ts": "export const old = 1;\n",
		});
		const artifactsDir = join(root, "artifacts");
		const fixture = cellFixture(repo, artifactsDir, { exclude: ["vendor"], pathLimit: 2 });

		const files = await runCell(fixture, () => {
			put(repo, "src/new.ts", "export const created = 2;\n");
			put(repo, "vendor/one.ts", "export const one = 1;\n");
			put(repo, "vendor/two.ts", "export const two = 2;\n");
			put(repo, "vendor/three.ts", "export const three = 3;\n");
			git(repo, "add", "vendor");
			git(repo, "commit", "--quiet", "--message", "vendor files");
		});

		expect(files).toEqual(["src/new.ts"]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("keeps reporting the right files when the user's index changes between and during cells", async () => {
		const root = tempRoot();
		const repo = initRepo(root, {
			"a.ts": "export const a = 1;\n",
			"b.ts": "export const b = 1;\n",
		});
		const artifactsDir = join(root, "artifacts");
		const fixture = cellFixture(repo, artifactsDir);

		expect(await runCell(fixture, () => put(repo, "a.ts", "export const a = 2;\n"))).toEqual(["a.ts"]);
		git(repo, "add", "a.ts");
		expect(await runCell(fixture, () => put(repo, "b.ts", "export const b = 2;\n"))).toEqual(["b.ts"]);
		expect(
			await runCell(fixture, () => {
				put(repo, "c.ts", "export const c = 1;\n");
				git(repo, "add", "c.ts");
			}),
		).toEqual(["c.ts"]);
		expect(
			await runCell(fixture, () => {
				put(repo, "a.ts", "export const a = 3;\n");
				git(repo, "add", "a.ts");
			}),
		).toEqual(["a.ts"]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});
});
