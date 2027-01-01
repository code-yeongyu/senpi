import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeRuntimeSnapshots, snapshotRoot } from "./runtime-snapshots.ts";

describe("removeRuntimeSnapshots", () => {
	test("removes only the snapshots whose shared home is the finished sample's", () => {
		const omoRoot = mkdtempSync(join(tmpdir(), "snapshots-test-"));
		try {
			const root = snapshotRoot(omoRoot);
			for (const [name, sharedHome] of [
				["build-mine", "/tmp/user-path-mine/agent"],
				["build-other", "/tmp/user-path-other/agent"],
			] as const) {
				mkdirSync(join(root, name), { recursive: true });
				writeFileSync(join(root, name, "runtime-snapshot.json"), JSON.stringify({ sharedHome }));
			}
			removeRuntimeSnapshots(omoRoot, "/tmp/user-path-mine/agent");
			expect(existsSync(join(root, "build-mine"))).toBe(false);
			expect(existsSync(join(root, "build-other"))).toBe(true);
		} finally {
			rmSync(omoRoot, { recursive: true, force: true });
		}
	});
});
