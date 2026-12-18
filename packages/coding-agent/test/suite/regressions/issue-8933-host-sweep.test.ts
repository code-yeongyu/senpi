import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { reapOrphanedBindAliases } from "../../../src/modes/rpc/host-bind-alias-reaper.ts";
import { reapOrphanedInternalHostDirs } from "../../../src/modes/rpc/host-internal-dir-reaper.ts";
import { INTERNAL_HOST_DIR_PREFIX } from "../../../src/modes/rpc/host-lifecycle-scratch.ts";

const scratch = vi.hoisted(() => ({ root: "" }));
vi.mock("../../../src/modes/rpc/host-lifecycle-scratch.ts", async (original) => ({
	...(await original<typeof import("../../../src/modes/rpc/host-lifecycle-scratch.ts")>()),
	internalHostDirRoots: () => [scratch.root],
}));
vi.mock("../../../src/modes/rpc/host-socket-bind.ts", async (original) => ({
	...(await original<typeof import("../../../src/modes/rpc/host-socket-bind.ts")>()),
	bindAliasRoots: () => [scratch.root],
}));
vi.mock("node:fs/promises", async (original) => {
	const api = await original<typeof import("node:fs/promises")>();
	return { ...api, readdir: vi.fn(api.readdir), readFile: vi.fn(api.readFile) };
});

const sweep = () => Promise.all([reapOrphanedInternalHostDirs(), reapOrphanedBindAliases()]);
const scans = () => vi.mocked(readdir).mock.calls.filter(([path]) => path === scratch.root);
const listenerReads = () => vi.mocked(readFile).mock.calls.filter(([path]) => path === "/proc/net/unix").length;
const old = { pid: 2_147_483_000, processStartTime: "Thu Jan  1 00:00:00 1970", createdAt: 1 };

beforeEach(async () => {
	scratch.root = await mkdtemp(join(tmpdir(), "scratch-sweep-"));
	vi.clearAllMocks();
});
afterEach(async () => {
	await rm(scratch.root, { recursive: true, force: true });
});

it("shares only an in-flight root scan between overlapping cleanups and retries missing roots", async () => {
	await rm(scratch.root, { recursive: true });
	await Promise.all([sweep(), sweep(), sweep()]);
	expect(scans()).toHaveLength(1);
	await mkdir(scratch.root);
	const dir = join(scratch.root, INTERNAL_HOST_DIR_PREFIX + "new");
	await mkdir(dir);
	await writeFile(join(dir, ".owner"), JSON.stringify(old));
	await sweep();
	expect(scans()).toHaveLength(2);
	await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("skips the listener table unless a dead, old and otherwise empty hop could be removed", async () => {
	const dir = join(scratch.root, INTERNAL_HOST_DIR_PREFIX + "active");
	const owner = join(dir, ".owner");
	await mkdir(dir);
	await writeFile(owner, JSON.stringify({ ...old, createdAt: Date.now() }));
	await sweep();
	expect(listenerReads()).toBe(0);
	await writeFile(owner, JSON.stringify(old));
	const second = join(scratch.root, INTERNAL_HOST_DIR_PREFIX + "other");
	await mkdir(second);
	await writeFile(join(second, ".owner"), JSON.stringify(old));
	await sweep();
	expect(listenerReads()).toBe(process.platform === "linux" ? 1 : 0);
	expect(await readdir(scratch.root)).toEqual([]);
});

it("ignores matching file and symlink names even when their target looks like a dead hop", async () => {
	const target = join(scratch.root, "target");
	await mkdir(target);
	await writeFile(join(target, ".owner"), JSON.stringify(old));
	const link = join(scratch.root, INTERNAL_HOST_DIR_PREFIX + "link");
	await symlink(target, link, "dir");
	await writeFile(join(scratch.root, INTERNAL_HOST_DIR_PREFIX + "file"), "unrelated");
	await sweep();
	expect((await lstat(link)).isSymbolicLink()).toBe(true);
	expect(await readdir(target)).toEqual([".owner"]);
	expect(listenerReads()).toBe(0);
});
