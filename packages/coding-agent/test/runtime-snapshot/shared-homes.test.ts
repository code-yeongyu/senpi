import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { prepareRuntimeSnapshot } from "../../src/runtime-snapshot/enter.ts";
import * as location from "../../src/runtime-snapshot/location.ts";
import { RUNTIME_SNAPSHOT_MARKER } from "../../src/runtime-snapshot/marker.ts";
import { UNUSED_SNAPSHOT_GRACE_MS } from "../../src/runtime-snapshot/registry.ts";
import { createFakeInstall } from "./fake-install.ts";

it("preserves another home's idle snapshot until the home is removed (#9254)", async () => {
	const install = createFakeInstall();
	const a = install.agentDir;
	const b = join(install.root, "second-agent");
	mkdirSync(a);
	mkdirSync(b);
	// Supply a shared volume even on single-device CI. Both launches use real builds, locks and claims.
	const registry = vi.spyOn(location, "runtimeRegistry").mockReturnValue(join(install.root, "shared"));
	const launch = async (home: string) => {
		const result = await prepareRuntimeSnapshot(install.entryPath, install.packageDir, home);
		if (result.kind !== "hand-off") throw new Error("snapshot launch failed");
		return result.snapshotDir;
	};
	try {
		const idle = await launch(b);
		rmSync(join(idle, "claims", String(process.pid)));
		const old = new Date(Date.now() - 2 * UNUSED_SNAPSHOT_GRACE_MS);
		utimesSync(join(idle, RUNTIME_SNAPSHOT_MARKER), old, old);
		const active = await launch(a);
		expect(active).not.toBe(idle);
		expect(existsSync(idle)).toBe(true);
		expect(readFileSync(join(idle, "dist/bundle/cli.js"))).toEqual(readFileSync(install.entryPath));
		rmSync(b, { recursive: true });
		expect(await launch(a)).toBe(active);
		expect(existsSync(idle)).toBe(false);
	} finally {
		registry.mockRestore();
		install.cleanup();
	}
});
