/**
 * senpi#3135: a launch spec owned by root is trusted like one owned by the current uid, so a
 * system-wide install (deb, AppImage, rpm, Homebrew) can start the shared host. A file anyone can
 * rewrite, or one owned by another non-root uid, is still refused, and win32 still has no owner proof.
 *
 * The rows fix both the owner `stat` reports and the current uid. A real root-owned file proves
 * nothing when the suite runs as root (a container), because it is then the current uid's own file.
 */
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadHostLaunchSpec } from "../../../src/modes/rpc/host-launch-spec.ts";

const reportedOwners = vi.hoisted(() => new Map<string, number>());

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: async (path: string) => {
			const stats = await actual.stat(path);
			return Object.assign(stats, { uid: reportedOwners.get(path) ?? stats.uid });
		},
	};
});

const ROOT_UID = 0;
const CURRENT_UID = 501;
const OTHER_UID = 502;
const LOADED = { hostArgs: ["--session-runtime", "in-process"] };

const roots: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	reportedOwners.clear();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("launch spec owner proof", () => {
	beforeEach(() => {
		vi.spyOn(process, "getuid").mockReturnValue(CURRENT_UID);
	});

	it.each([
		{ spec: "a root-owned spec nobody else can write", owner: ROOT_UID, mode: 0o644 },
		{ spec: "a spec owned by the current uid", owner: CURRENT_UID, mode: 0o600 },
	])("trusts $spec", async ({ owner, mode }) => {
		await expect(loadHostLaunchSpec(await specOwnedBy(owner, mode))).resolves.toMatchObject(LOADED);
	});

	it.each([
		{ spec: "a root-owned spec its group can write", owner: ROOT_UID, mode: 0o664 },
		{ spec: "a root-owned spec anyone can write", owner: ROOT_UID, mode: 0o646 },
		{ spec: "a spec owned by another non-root uid", owner: OTHER_UID, mode: 0o644 },
	])("refuses $spec", async ({ owner, mode }) => {
		await expect(loadHostLaunchSpec(await specOwnedBy(owner, mode))).rejects.toMatchObject({
			reason: "launch_spec_insecure",
		});
	});
});

it("still applies no owner proof on win32", async () => {
	await expect(loadHostLaunchSpec(await specOwnedBy(OTHER_UID, 0o666), "win32")).resolves.toMatchObject(LOADED);
});

async function specOwnedBy(owner: number, mode: number): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "hs3135-"));
	roots.push(root);
	const path = join(root, "launch.json");
	const document = { spec_version: 1, core: { session_runtime: "in-process", multi_session: true, extensions: [] } };
	await writeFile(path, `${JSON.stringify(document)}\n`);
	await chmod(path, mode);
	reportedOwners.set(path, owner);
	return path;
}
