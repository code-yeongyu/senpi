import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { withoutSystemLinks } from "../../../src/core/extensions/builtin/moved-path-guard/resolve-location.ts";

// code-yeongyu/senpi#9430: a symlink whose target could not be resolved may lead into a folder that moved.
const fixture = fileURLToPath(new URL("../fixtures/moved-path-guard-slow-link-child.ts", import.meta.url));
const agentDir = mkdtempSync(join(tmpdir(), "senpi-guard-symlink-"));
afterAll(() => rmSync(agentDir, { recursive: true, force: true }));

function firstCall(scenario: "link-to-moved" | "link-elsewhere" | "system-link" | "no-link", slowLookups: number) {
	const child = spawnSync(process.execPath, ["--import", "tsx", fixture, scenario, String(slowLookups)], {
		encoding: "utf8",
		env: { ...process.env, SENPI_CODING_AGENT_DIR: agentDir },
		timeout: 20_000,
	});
	expect(child.status, child.stderr).toBe(0);
	return JSON.parse(child.stdout) as { blocked: boolean; reason: string; lookups: number; newWorktree: string };
}

describe.skipIf(process.platform === "win32")("moved-path-guard and symlinks it could not resolve (#9430)", () => {
	it("resolves the link again and names the new location when the first lookup is slow", () => {
		const result = firstCall("link-to-moved", 1);

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain(join(result.newWorktree, "a.txt"));
	});

	it("refuses with the reason when the link stays unresolved", () => {
		const result = firstCall("link-to-moved", 100);

		expect(result.blocked).toBe(true);
		expect(result.reason).toContain("could not be resolved");
	});

	it("allows a link that leads elsewhere once it resolves", () => {
		expect(firstCall("link-elsewhere", 1).blocked).toBe(false);
	});

	it("knows where macOS's own links lead without a lookup", () => {
		expect(withoutSystemLinks("/tmp/a", "darwin")).toBe("/private/tmp/a");
		expect(withoutSystemLinks("/var", "darwin")).toBe("/private/var");
		expect(withoutSystemLinks("/etc/hosts", "darwin")).toBe("/private/etc/hosts");
		expect(withoutSystemLinks("/tmpfiles/a", "darwin")).toBe("/tmpfiles/a");
		expect(withoutSystemLinks("/tmp/a", "posix")).toBe("/tmp/a");
	});

	it("allows /tmp while its lookup stays slow, also on macOS where it is a link", () => {
		expect(firstCall("system-link", 100).blocked).toBe(false);
	});

	it("allows a path without a link and does not resolve it again", () => {
		expect(firstCall("no-link", 100)).toMatchObject({ blocked: false, lookups: 1 });
	});
});
