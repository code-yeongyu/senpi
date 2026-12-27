import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	classifyPreCommitScope,
	isDocsOnlyPath,
	parseNullSeparatedPaths,
	validateStagedFragments,
} from "./pre-commit-scope.mjs";

describe("pre-commit scope classifier (senpi#8893)", () => {
	it("classifies changelog fragments and standalone documentation as docs-only", () => {
		assert.equal(classifyPreCommitScope(["changes/unreleased/8893.md"]), "docs-only");
		assert.equal(
			classifyPreCommitScope([
				"changes/unreleased/8893.md",
				"README.md",
				"docs/architecture.md",
				"packages/coding-agent/docs/rpc.md",
				"packages/coding-agent/src/modes/interactive/changes.md",
				"packages/ai/AGENTS.md",
				".github/PULL_REQUEST_TEMPLATE.md",
			]),
			"docs-only",
		);
	});

	it("falls back to full for any source, script, config, or bundled markdown path", () => {
		assert.equal(classifyPreCommitScope(["packages/coding-agent/src/main.ts"]), "full");
		assert.equal(
			classifyPreCommitScope(["changes/unreleased/8893.md", "packages/coding-agent/src/main.ts"]),
			"full",
		);
		assert.equal(classifyPreCommitScope(["scripts/pre-commit-scope.mjs"]), "full");
		assert.equal(classifyPreCommitScope(["package.json"]), "full");
		assert.equal(classifyPreCommitScope([".husky/pre-commit"]), "full");
		// Embedded skill markdown inside src/ can be bundled with `{ with: { type: "file" } }`.
		assert.equal(
			classifyPreCommitScope(["packages/coding-agent/src/core/extensions/builtin/imagegen/skill/SKILL.md"]),
			"full",
		);
		// Invalid fragment filenames must not bypass full checks.
		assert.equal(classifyPreCommitScope(["changes/unreleased/not-a-number.md"]), "full");
	});

	it("falls back to full on empty or non-array inputs and handles paths containing spaces safely", () => {
		assert.equal(classifyPreCommitScope([]), "full");
		assert.equal(classifyPreCommitScope(null), "full");
		assert.equal(isDocsOnlyPath("../README.md"), false);
		assert.equal(isDocsOnlyPath("/README.md"), false);
		const parsed = parseNullSeparatedPaths(
			"docs/my guide.md\0packages/coding-agent/src/has space.ts\0changes/unreleased/9001.md\0",
		);
		assert.deepEqual(parsed, [
			"docs/my guide.md",
			"packages/coding-agent/src/has space.ts",
			"changes/unreleased/9001.md",
		]);
		assert.equal(classifyPreCommitScope(parsed), "full");
		assert.equal(classifyPreCommitScope(parseNullSeparatedPaths("docs/my guide.md\0")), "docs-only");
	});

	it("validates staged changelog fragments on the fast path", () => {
		const valid = [
			"<!-- changes-log: packages/coding-agent/CHANGELOG.md -->",
			"### Fixed",
			"- Fast pre-commit path for docs-only commits ([#8893](https://github.com/code-yeongyu/senpi/pull/8893))",
		].join("\n");
		assert.deepEqual(
			validateStagedFragments(["changes/unreleased/8893.md"], () => valid),
			[],
		);
		const invalid = validateStagedFragments(["changes/unreleased/8893.md"], () => "missing header\n");
		assert.equal(invalid.length, 1);
		assert.match(invalid[0], /changes\/unreleased\/8893\.md/);
		const badName = validateStagedFragments(["changes/unreleased/slug.md"], () => valid);
		assert.equal(badName.length, 1);
		assert.match(badName[0], /pr-number/);
	});
});
