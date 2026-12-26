/**
 * senpi#3135: a launch spec owned by root is trusted like one owned by the current uid, so a
 * system-wide install (deb, AppImage, rpm, Homebrew) can start the shared host. A file anyone can
 * rewrite, or one owned by another non-root uid, is still refused, and win32 still has no owner proof.
 *
 * The owners are real; the rows choose the current uid, so they prove the same thing whoever runs the suite.
 */
import { chmod, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHostLaunchSpec } from "../../../src/modes/rpc/host-launch-spec.ts";

/** Owned by root and writable by nobody else on Linux and macOS; it is no launch spec, so loading it fails later, on its content. */
const ROOT_OWNED_FILE = "/etc/hosts";
const LOADED = { hostArgs: ["--session-runtime", "in-process"] };

const roots: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("launch spec owner proof", () => {
	it("does not refuse a root-owned file for its owner", async () => {
		expect(await stat(ROOT_OWNED_FILE)).toMatchObject({ uid: 0 });
		runAs(501);
		await expect(loadHostLaunchSpec(ROOT_OWNED_FILE)).rejects.toMatchObject({ reason: "launch_spec_invalid" });
	});

	it("trusts a spec owned by the current uid", async () => {
		await expect(loadHostLaunchSpec(await specWithMode(0o600))).resolves.toMatchObject(LOADED);
	});

	it.each([0o620, 0o602])("refuses a spec others can write (%o)", async (mode) => {
		await expect(loadHostLaunchSpec(await specWithMode(mode))).rejects.toMatchObject({
			reason: "launch_spec_insecure",
		});
	});

	// Run as root, the file below is root's own and therefore trusted.
	it.skipIf(process.getuid?.() === 0)("refuses a spec owned by another non-root uid", async () => {
		const path = await specWithMode(0o644);
		runAs((await stat(path)).uid + 1);
		await expect(loadHostLaunchSpec(path)).rejects.toMatchObject({ reason: "launch_spec_insecure" });
	});
});

it("still applies no owner proof on win32", async () => {
	await expect(loadHostLaunchSpec(await specWithMode(0o666), "win32")).resolves.toMatchObject(LOADED);
});

function runAs(uid: number): void {
	vi.spyOn(process, "getuid").mockReturnValue(uid);
}

async function specWithMode(mode: number): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "hs3135-"));
	roots.push(root);
	const path = join(root, "launch.json");
	const document = { spec_version: 1, core: { session_runtime: "in-process", multi_session: true, extensions: [] } };
	await writeFile(path, `${JSON.stringify(document)}\n`);
	await chmod(path, mode);
	return path;
}
