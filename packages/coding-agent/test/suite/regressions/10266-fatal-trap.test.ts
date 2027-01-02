import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cwd = fileURLToPath(new URL("../../../", import.meta.url));

// #10266: Every case needs a fresh module cache. A previous importer can mask a missing filter.
it.each(["file-lock", "process-crash-record", "extensions/builtin/mcp/env-grants-store"])(
	"%s leaves synchronous traps to the OS",
	(name) => {
		const child = spawnSync(
			"bun",
			[
				"-e",
				`import { mkdtempSync, rmSync } from "node:fs";
				import { tmpdir } from "node:os";
				import { join } from "node:path";
				const dir = mkdtempSync(join(tmpdir(), "trap-"));
				try {
					const mod = await import("./src/core/${name}.ts");
					await mod.revoke?.(join(dir, "grants.json"), "a".repeat(64));
					const dispose = mod.installProcessLifetimeMarker?.(dir, "interactive");
					console.log(JSON.stringify(["SIGTRAP", "SIGSYS", "SIGTERM"].map(s => process.listenerCount(s))));
					dispose?.();
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}`,
			],
			{ cwd, encoding: "utf8" },
		);
		expect(child.status, child.stderr).toBe(0);
		expect(JSON.parse(child.stdout)).toEqual([0, 0, 1]);
	},
);
