import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

// code-yeongyu/senpi#9424, #9430: a path that could not be checked to the end is refused. Each case runs in its own
// process, because a breadcrumb trusted by an earlier call would hide the gap.
const fixture = fileURLToPath(new URL("../fixtures/moved-path-guard-first-call-child.ts", import.meta.url));
const agentDir = mkdtempSync(join(tmpdir(), "senpi-guard-unknown-"));
afterAll(() => rmSync(agentDir, { recursive: true, force: true }));

interface FirstCall {
	blocked: boolean;
	reason: string;
	ms: number;
	target: string;
	newLocation: string;
}

function firstCall(scenario: "moved" | "link" | "ordinary", lookup: "breadcrumb" | "target", disturbance: string) {
	const child = spawnSync(process.execPath, ["--import", "tsx", fixture, scenario, lookup, disturbance], {
		encoding: "utf8",
		env: { ...process.env, SENPI_CODING_AGENT_DIR: agentDir },
		timeout: 20_000,
	});
	expect(child.status, child.stderr).toBe(0);
	return JSON.parse(child.stdout) as FirstCall;
}

describe.skipIf(process.platform === "win32")("moved-path-guard refuses what it could not check (#9424)", () => {
	it.each([
		["the breadcrumb read", "moved", "breadcrumb"],
		["the lookup of a symlink into the old folder", "link", "target"],
	] as const)("waits for %s when it takes 0.7 s and names the new location", (_name, scenario, lookup) => {
		const result = firstCall(scenario, lookup, "slow");

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(result.newLocation);
	});

	it.each([
		["moved", "breadcrumb"],
		["link", "target"],
		["ordinary", "target"],
	] as const)("refuses a %s path whose %s lookup never answers, within the call's deadline", (scenario, lookup) => {
		const result = firstCall(scenario, lookup, "hang");

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(result.target);
		expect(result.reason).toContain("did not finish within 2 seconds");
		// Time is the behavior here: the deadline is 2 s, and a second one would make it 4.
		expect(result.ms).toBeLessThan(3500);
	});

	it.each(["EACCES", "EMFILE", "EIO", "ELOOP", "ESOMETHINGNEW"])("refuses on %s and names path and error", (code) => {
		const result = firstCall("moved", "breadcrumb", code);

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(result.target);
		expect(result.reason).toContain(code);
	});

	it("allows an ordinary path after a slow lookup", () => {
		expect(firstCall("ordinary", "target", "slow").blocked).toBe(false);
	});
});
