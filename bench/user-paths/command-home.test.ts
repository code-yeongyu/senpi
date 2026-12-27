import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PathSession, Sample } from "./path.ts";
import { path as cliVersion } from "./paths/cli-version.ts";

const VERSION = 'echo "omo 1.0.0 (engine: senpi 1.0.0)"\n';

function fakeOmo(dir: string): void {
	const bin = join(dir, "packages/omo-native/bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "omo.js"), VERSION);
}

describe("a path that runs an omo command", () => {
	test("takes the omo checkout from the session target, not from the driver's command line", async () => {
		const dir = mkdtempSync(join(tmpdir(), "command-target-"));
		try {
			fakeOmo(dir);
			const sample: Sample = {
				cwd: dir,
				open: () => {
					throw new Error("not used");
				},
				seedSession: () => {
					throw new Error("not used");
				},
				seedLargeSession: () => {
					throw new Error("not used");
				},
				cellRuns: () => [],
				dropPageCache: () => {},
			};
			const session: PathSession = {
				target: { omoRoot: dir, mode: "timing" },
				sample: async (_options, body) => {
					await body(sample);
				},
			};
			await cliVersion.run(session);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
