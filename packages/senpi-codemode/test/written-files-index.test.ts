import { chmodSync, existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { diffArgs, statusArgs } from "../src/written-files/scan-command.ts";
import {
	cleanupFixtures,
	git,
	indexSnapshot,
	initRepo,
	put,
	scannerFor,
	tempRoot,
} from "./written-files-index-fixtures.ts";

afterEach(() => {
	cleanupFixtures();
});

const SAME_SECOND = new Date(1_700_000_000_000);
const LATER = new Date(SAME_SECOND.getTime() + 60_000);
const FIVE_FILES = ["f0.ts", "f1.ts", "f2.ts", "f3.ts", "f4.ts"] as const;

function makeRacy(repo: string, when: Date): void {
	for (const file of FIVE_FILES) utimesSync(join(repo, file), when, when);
	git(repo, "update-index", "--refresh");
	utimesSync(join(repo, ".git", "index"), when, when);
}

function fiveFileRepo(root: string): string {
	const repo = initRepo(root, {
		"f0.ts": "export const value0 = 0;\n",
		"f1.ts": "export const value1 = 1;\n",
		"f2.ts": "export const value2 = 2;\n",
		"f3.ts": "export const value3 = 3;\n",
		"f4.ts": "export const value4 = 4;\n",
	});
	git(repo, "config", "core.trustctime", "false");
	return repo;
}

function unreadable(repo: string): void {
	for (const file of FIVE_FILES) chmodSync(join(repo, file), 0o000);
}

// senpi#9700: a settled scan reuses what git learned instead of re-hashing the whole checkout.
describe("written-files private index", () => {
	it("does not read file contents on a later scan of a racily clean checkout", async () => {
		const root = tempRoot();
		const repo = initRepo(root, {
			"f0.ts": "export const value0 = 0;\n",
			"f1.ts": "export const value1 = 1;\n",
			"f2.ts": "export const value2 = 2;\n",
			"f3.ts": "export const value3 = 3;\n",
			"f4.ts": "export const value4 = 4;\n",
		});
		// ctime changes whenever the test changes a file's mode; git trusts mtime and size here, so whether a scan
		// still reads the files becomes observable by making them unreadable.
		git(repo, "config", "core.trustctime", "false");
		for (let index = 0; index < 5; index++) utimesSync(join(repo, `f${index}.ts`), SAME_SECOND, SAME_SECOND);
		git(repo, "update-index", "--refresh");
		utimesSync(join(repo, ".git", "index"), SAME_SECOND, SAME_SECOND);

		const artifactsDir = join(root, "artifacts");
		const scanner = scannerFor(repo, artifactsDir);
		const first = await scanner.scan();
		expect(first.kind).toBe("files");
		if (first.kind === "files") expect([...first.files.keys()]).toEqual([]);

		for (let index = 0; index < 5; index++) chmodSync(join(repo, `f${index}.ts`), 0o000);
		const second = await scanner.scan();

		expect(second.kind).toBe("files");
		if (second.kind === "files") expect([...second.files.keys()]).toEqual([]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("clears a leftover lock between two scans so the refreshed copy keeps working", async () => {
		const root = tempRoot();
		const repo = fiveFileRepo(root);
		makeRacy(repo, SAME_SECOND);
		const artifactsDir = join(root, "artifacts");
		const lockPath = join(artifactsDir, "written-files-scan", "index.lock");
		const scanner = scannerFor(repo, artifactsDir);
		expect((await scanner.scan()).kind).toBe("files");

		writeFileSync(lockPath, "");
		makeRacy(repo, LATER);
		expect((await scanner.scan()).kind).toBe("files");
		unreadable(repo);
		const third = await scanner.scan();

		expect(third.kind).toBe("files");
		if (third.kind === "files") expect([...third.files.keys()]).toEqual([]);
		expect(existsSync(lockPath)).toBe(false);
	});

	it("clears a leftover lock before the first scan of a resumed session", async () => {
		const root = tempRoot();
		const repo = fiveFileRepo(root);
		makeRacy(repo, SAME_SECOND);
		const artifactsDir = join(root, "artifacts");
		const lockPath = join(artifactsDir, "written-files-scan", "index.lock");
		const firstSession = scannerFor(repo, artifactsDir);
		expect((await firstSession.scan()).kind).toBe("files");
		firstSession.close();

		writeFileSync(lockPath, "");
		makeRacy(repo, LATER);
		const resumed = scannerFor(repo, artifactsDir);
		expect((await resumed.scan()).kind).toBe("files");
		unreadable(repo);
		const second = await resumed.scan();

		expect(second.kind).toBe("files");
		if (second.kind === "files") expect([...second.files.keys()]).toEqual([]);
		expect(existsSync(lockPath)).toBe(false);
	});

	it("keeps a same-size edit in the index's own second visible after copying the index", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "f.ts": "aaaa\n" });
		git(repo, "config", "core.trustctime", "false");
		utimesSync(join(repo, "f.ts"), SAME_SECOND, SAME_SECOND);
		git(repo, "update-index", "--refresh");
		utimesSync(join(repo, ".git", "index"), SAME_SECOND, SAME_SECOND);
		writeFileSync(join(repo, "f.ts"), "bbbb\n");
		utimesSync(join(repo, "f.ts"), SAME_SECOND, SAME_SECOND);

		const artifactsDir = join(root, "artifacts");
		const scanner = scannerFor(repo, artifactsDir);
		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect([...scan.files.keys()]).toEqual(["f.ts"]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("leaves the user's index bytes and mtime untouched with no lock beside it", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "src/a.ts": "export const a = 1;\n" });
		const artifactsDir = join(root, "artifacts");
		const before = indexSnapshot(join(repo, ".git", "index"));
		const scanner = scannerFor(repo, artifactsDir);

		expect((await scanner.scan()).kind).toBe("files");
		put(repo, "src/new.ts", "export const created = 2;\n");
		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect([...scan.files.keys()]).toEqual(["src/new.ts"]);
		expect(indexSnapshot(join(repo, ".git", "index"))).toEqual(before);
		expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
	});

	it("works with a split index and an fsmonitor extension without touching the user's index files", async () => {
		const root = tempRoot();
		const repo = initRepo(root, {
			"src/a.ts": "export const a = 1;\n",
			"src/b.ts": "export const b = 2;\n",
		});
		git(repo, "config", "core.splitIndex", "true");
		git(repo, "update-index", "--split-index");
		git(repo, "config", "core.fsmonitor", "true");
		git(repo, "status", "--porcelain");
		const index = join(repo, ".git", "index");
		const before = indexSnapshot(index);
		const sharedIndexFiles = () =>
			readdirSync(join(repo, ".git"))
				.filter((name) => name.startsWith("sharedindex."))
				.map((name) => ({ name, hash: indexSnapshot(join(repo, ".git", name)).hash }));
		const sharedBefore = sharedIndexFiles();
		expect(sharedBefore.length).toBeGreaterThan(0);
		const listingBefore = git(repo, "ls-files", "--stage").trim();

		const artifactsDir = join(root, "artifacts");
		const scanner = scannerFor(repo, artifactsDir);
		put(repo, "src/a.ts", "export const a = 3;\n");
		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect([...scan.files.keys()]).toEqual(["src/a.ts"]);
		expect(existsSync(join(artifactsDir, "written-files-scan", "index"))).toBe(true);
		expect(indexSnapshot(index)).toEqual(before);
		expect(sharedIndexFiles()).toEqual(sharedBefore);
		expect(existsSync(`${index}.lock`)).toBe(false);
		expect(git(repo, "ls-files", "--stage").trim()).toBe(listingBefore);
	});

	it("does not create a shared index in a repository configured to split its index", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "src/a.ts": "export const a = 1;\n" });
		git(repo, "config", "core.splitIndex", "true");
		const sharedIndexes = () => readdirSync(join(repo, ".git")).filter((name) => name.startsWith("sharedindex."));
		expect(sharedIndexes()).toEqual([]);
		const scanner = scannerFor(repo, join(root, "artifacts"));
		put(repo, "src/a.ts", "export const a = 2;\n");

		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect([...scan.files.keys()]).toEqual(["src/a.ts"]);
		expect(sharedIndexes()).toEqual([]);
	});

	it("does not start a configured fsmonitor hook", async () => {
		const root = tempRoot();
		const repo = initRepo(root, { "src/a.ts": "export const a = 1;\n" });
		const marker = join(root, "fsmonitor-ran");
		const hook = join(root, "fsmonitor-hook.sh");
		writeFileSync(hook, ["#!/bin/sh", `echo ran > '${marker}'`, "printf '%s\\0' token", ""].join("\n"));
		chmodSync(hook, 0o755);
		git(repo, "config", "core.fsmonitor", hook);
		const scanner = scannerFor(repo, join(root, "artifacts"));
		put(repo, "src/a.ts", "export const a = 2;\n");

		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect([...scan.files.keys()]).toEqual(["src/a.ts"]);
		expect(existsSync(marker)).toBe(false);
	});

	it("drops the status pathspec at the repository root only without exclusions and keeps it in a subfolder", () => {
		const root = statusArgs("", [], true);
		const rootWithExclude = statusArgs("", ["vendor"], true);
		const subfolder = statusArgs("pkg/", ["vendor"], true);

		expect(root).not.toContain("--");
		expect(rootWithExclude).toContain("--");
		expect(rootWithExclude).toContain(":(exclude,literal)vendor");
		expect(statusArgs("", [], false)).toContain("--");
		expect(subfolder).toContain("--");
		expect(subfolder).toContain(":(exclude,literal)vendor");
		expect(diffArgs("", [], true, "a", "b")).not.toContain("--");
		expect(diffArgs("", ["vendor"], true, "a", "b")).toContain(":(exclude,literal)vendor");
	});
});
