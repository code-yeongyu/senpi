import fs, { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reapOrphanedBindAliases } from "../../../src/modes/rpc/host-bind-alias-reaper.ts";
import { reapOrphanedInternalHostDirs } from "../../../src/modes/rpc/host-internal-dir-reaper.ts";
import * as aliases from "../../../src/modes/rpc/host-socket-bind.ts";
import * as lifecycle from "../../../src/modes/rpc/host-lifecycle-scratch.ts";
import { INTERNAL_HOST_DIR_PREFIX } from "../../../src/modes/rpc/host-lifecycle-scratch.ts";

let root: string;
const sweep = () => Promise.all([reapOrphanedInternalHostDirs(), reapOrphanedBindAliases()]);
const scans = () => vi.mocked(fs.readdir).mock.calls.filter(([path]) => path === root);
const listenerReads = () => vi.mocked(fs.readFile).mock.calls.filter(([path]) => path === "/proc/net/unix").length;
const old = { pid: 2_147_483_000, processStartTime: "Thu Jan  1 00:00:00 1970", createdAt: 1 };

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "scratch-sweep-"));
	vi.spyOn(lifecycle, "internalHostDirRoots").mockReturnValue([root]);
	vi.spyOn(aliases, "bindAliasRoots").mockReturnValue([root]);
	vi.spyOn(fs, "readdir");
	vi.spyOn(fs, "readFile");
	syncBuiltinESMExports();
});
afterEach(async () => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	await rm(root, { recursive: true, force: true });
});

it("shares only an in-flight root scan between overlapping cleanups and retries missing roots", async () => {
	await rm(root, { recursive: true });
	await Promise.all([sweep(), sweep(), sweep()]);
	expect(scans()).toHaveLength(1);
	await mkdir(root);
	const dir = join(root, INTERNAL_HOST_DIR_PREFIX + "new");
	await mkdir(dir);
	await writeFile(join(dir, ".owner"), JSON.stringify(old));
	await sweep();
	expect(scans()).toHaveLength(2);
	await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("skips the listener table unless a dead, old and otherwise empty hop could be removed", async () => {
	const dir = join(root, INTERNAL_HOST_DIR_PREFIX + "active");
	const owner = join(dir, ".owner");
	await mkdir(dir);
	await writeFile(owner, JSON.stringify({ ...old, createdAt: Date.now() }));
	await sweep();
	expect(listenerReads()).toBe(0);
	await writeFile(owner, JSON.stringify(old));
	const second = join(root, INTERNAL_HOST_DIR_PREFIX + "other");
	await mkdir(second);
	await writeFile(join(second, ".owner"), JSON.stringify(old));
	await sweep();
	expect(listenerReads()).toBe(process.platform === "linux" ? 1 : 0);
	expect(await readdir(root)).toEqual([]);
});

it("ignores matching file and symlink names even when their target looks like a dead hop", async () => {
	const target = join(root, "target");
	await mkdir(target);
	await writeFile(join(target, ".owner"), JSON.stringify(old));
	const link = join(root, INTERNAL_HOST_DIR_PREFIX + "link");
	await symlink(target, link, "dir");
	await writeFile(join(root, INTERNAL_HOST_DIR_PREFIX + "file"), "unrelated");
	await sweep();
	expect((await lstat(link)).isSymbolicLink()).toBe(true);
	expect(await readdir(target)).toEqual([".owner"]);
	expect(listenerReads()).toBe(0);
});
