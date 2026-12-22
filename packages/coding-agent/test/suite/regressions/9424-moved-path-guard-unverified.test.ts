import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// code-yeongyu/senpi#9424: a lookup step that times out is unknown, never "not moved". Each case runs in its own process,
// because a breadcrumb trusted by an earlier call would hide the gap.
const fixture = fileURLToPath(new URL("../fixtures/moved-path-guard-slow-read-child.ts", import.meta.url));
const agentDir = mkdtempSync(join(tmpdir(), "senpi-guard-unverified-"));
afterAll(() => rmSync(agentDir, { recursive: true, force: true }));

function firstCall(scenario: "moved" | "never-moved" | "unrelated", slowReads: number) {
	const child = spawnSync(process.execPath, ["--import", "tsx", fixture, scenario, String(slowReads)], {
		encoding: "utf8",
		env: { ...process.env, SENPI_CODING_AGENT_DIR: agentDir },
		timeout: 60_000,
	});
	expect(child.status, child.stderr).toBe(0);
	return JSON.parse(child.stdout) as { blocked: boolean; reason: string; opens: number; newWorktree: string };
}

describe("moved-path-guard refuses what it could not verify (#9424)", () => {
	it("checks again and names the new location when the first breadcrumb read is slow", () => {
		const result = firstCall("moved", 1);

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(join(result.newWorktree, "a.txt"));
	}, 90_000);

	it("refuses with the reason when the breadcrumb read stays slow", () => {
		const result = firstCall("moved", 100);

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain("Could not check");
	}, 90_000);

	it("allows an old data folder that was never moved after one slow read", () => {
		expect(firstCall("never-moved", 1).blocked).toBe(false);
	}, 90_000);

	it("neither refuses nor checks again a path outside the old data folders", () => {
		expect(firstCall("unrelated", 100)).toMatchObject({ blocked: false, opens: 1 });
	}, 90_000);
});
