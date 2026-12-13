import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { planCompile } from "./changes-fragments.mjs";
import { ensureUnreleasedSections } from "./release-changelog.mjs";

describe("hotfix changelog restoration before fragment compilation (senpi#8577)", () => {
	const dir = mkdtempSync(join(tmpdir(), "senpi-hotfix-8577-"));
	after(() => rmSync(dir, { recursive: true, force: true }));

	it("restores ## [Unreleased] on a tagged release changelog so fragments compile cleanly", () => {
		const logPath = join(dir, "CHANGELOG.md");
		const tagged = "# Changelog\n\n## [2026.12.11-2] - 2026-12-11\n\n### Fixed\n\n- Previous fix\n";
		writeFileSync(logPath, tagged);

		const fragments = [
			{
				path: "changes/unreleased/8577.md",
				content: "<!-- changes-log: packages/coding-agent/CHANGELOG.md -->\n### Fixed\n- Hotfix entry\n",
			},
		];
		const readLog = () => readFileSync(logPath, "utf8");

		assert.throws(() => planCompile(fragments, readLog), /no ## \[Unreleased\] section/);

		ensureUnreleasedSections(false, () => {}, () => {}, [logPath]);
		const { writes } = planCompile(fragments, readLog);
		const compiled = writes.get("packages/coding-agent/CHANGELOG.md");
		assert.ok(compiled, "expected compiled changelog output");
		assert.match(compiled, /## \[Unreleased\][\s\S]*### Fixed[\s\S]*- Hotfix entry[\s\S]*## \[2026\.12\.11-2\]/);

		writeFileSync(logPath, compiled);
		ensureUnreleasedSections(false, () => {}, () => {}, [logPath]);
		assert.equal(readFileSync(logPath, "utf8"), compiled);
	});
});
