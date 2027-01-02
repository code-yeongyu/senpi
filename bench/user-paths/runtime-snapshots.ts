// omo copies its runtime into a snapshot per agent directory on the install volume and keeps it. The driver
// removes the snapshots of a finished sample together with its sandbox, so free disk does not fall as a path runs.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { property } from "./json.ts";

/** The snapshot registry of the install at `omoRoot`: `<root>/.senpi-runtime-<uid>/snapshots`. */
export function snapshotRoot(omoRoot: string): string {
	return join(omoRoot, `.senpi-runtime-${process.getuid?.() ?? 0}`, "snapshots");
}

/** Removes the runtime snapshots whose runtime-snapshot.json names `agentDir` as its shared home. */
export function removeRuntimeSnapshots(omoRoot: string, agentDir: string): void {
	const root = snapshotRoot(omoRoot);
	if (!existsSync(root)) return;
	for (const entry of readdirSync(root)) {
		const dir = join(root, entry);
		let manifest: unknown;
		try {
			manifest = JSON.parse(readFileSync(join(dir, "runtime-snapshot.json"), "utf8"));
		} catch {
			continue;
		}
		if (property(manifest, "sharedHome") !== agentDir) continue;
		rmSync(dir, { recursive: true, force: true });
	}
}
