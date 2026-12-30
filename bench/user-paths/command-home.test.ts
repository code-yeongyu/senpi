import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PathSession, Sample } from "./path.ts";
import { path as cliVersion } from "./paths/cli-version.ts";

function fakeOmo(dir: string, line: string): void {
	const bin = join(dir, "packages/omo-native/bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "omo.js"), `echo ${JSON.stringify(line)}\n`);
}

async function runCliVersion(line: string): Promise<void> {
	const dir = mkdtempSync(join(tmpdir(), "command-target-"));
	try {
		fakeOmo(dir, line);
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
}

describe("a path that runs an omo command", () => {
	test("takes the omo checkout from the session target, not from the driver's command line", async () => {
		await runCliVersion("omo 1.0.0 (engine: senpi 1.0.0)");
	});

	test("accepts the full version line a published program prints, with its scheme", async () => {
		await runCliVersion("omo 5.1.193 (engine: senpi 2026.12.25-2; scheme nodef)");
	});
});
