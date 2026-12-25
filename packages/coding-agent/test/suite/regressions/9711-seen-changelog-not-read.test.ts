// senpi#9711: every start read and parsed the whole changelog (1.7 MB) before it compared versions, although nothing in
// it can be newer than the version already seen.
import fs, { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getChangelogPath, VERSION } from "../../../src/config.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";

interface ChangelogReader {
	getChangelogForDisplay(this: {
		session: { state: { messages: unknown[] } };
		settingsManager: SettingsManager;
		reportInstallTelemetry: (version: string) => void;
	}): string | undefined;
}

let packageDir: string;
let reads: string[];

beforeEach(() => {
	packageDir = mkdtempSync(join(tmpdir(), "senpi-9711-changelog-"));
	vi.stubEnv("PI_PACKAGE_DIR", packageDir);
	writeFileSync(
		join(packageDir, "CHANGELOG.md"),
		`# Changelog\n\n## [${VERSION}]\n\n- Newest\n\n## [2026.1.2]\n\n- Middle\n\n## [2026.1.1]\n\n- Oldest\n`,
	);
	// The real read, recorded for every module that imports it by name.
	reads = [];
	const readFileSync = fs.readFileSync;
	vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof readFileSync>) => {
		reads.push(String(args[0]));
		return readFileSync(...args);
	}) as typeof readFileSync);
	syncBuiltinESMExports();
});
afterEach(() => {
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	vi.unstubAllEnvs();
	rmSync(packageDir, { recursive: true, force: true });
});

function startWithSeen(version: string): {
	shown: string | undefined;
	seen: string | undefined;
	changelogReads: number;
} {
	const settingsManager = SettingsManager.inMemory();
	settingsManager.setChangelogSeen("engine", version);
	const shown = (InteractiveMode.prototype as unknown as ChangelogReader).getChangelogForDisplay.call({
		session: { state: { messages: [] } },
		settingsManager,
		reportInstallTelemetry: () => {},
	});
	const changelogReads = reads.filter((path) => path === getChangelogPath()).length;
	return { shown, seen: settingsManager.getChangelogSeen("engine"), changelogReads };
}

it("does not read the changelog when the running version was already seen", () => {
	expect(startWithSeen(VERSION)).toEqual({ shown: undefined, seen: VERSION, changelogReads: 0 });
});

it("still shows every entry newer than the version last seen, once", () => {
	const { shown, seen, changelogReads } = startWithSeen("2026.1.1");
	expect(changelogReads).toBe(1);
	expect(shown).toContain("- Newest");
	expect(shown).toContain("- Middle");
	expect(shown).not.toContain("- Oldest");
	expect(seen).toBe(VERSION);
});
