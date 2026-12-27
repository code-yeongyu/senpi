import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	isScannableSkillDirectory,
	isSkillSource,
} from "../src/core/extensions/builtin/config-reload/skill-watch-scope.ts";

describe("config reload skill watch scope", () => {
	let root: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "senpi-skill-watch-scope-"));
		for (const file of ["demo/SKILL.md", "group/inner/SKILL.md", "notes.md"]) {
			mkdirSync(dirname(join(root, file)), { recursive: true });
			writeFileSync(join(root, file), "---\nname: x\n---\n");
		}
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it.each([
		["demo/SKILL.md", true],
		["group/inner/SKILL.md", true],
		["notes.md", true],
		[".gitignore", true],
		["group/.ignore", true],
		["demo/.fdignore", true],
		["group/.GitIgnore", true],
		["demo/run.log", false],
		["demo/notes.md", false],
		["demo/logs/SKILL.md", false],
		["group/notes.md", false],
		["state.json", false],
		[".hidden.md", false],
		[".cache/SKILL.md", false],
		["node_modules/pkg/SKILL.md", false],
	])("reads %s as a skill source: %s", (path, expected) => {
		expect(isSkillSource(root, path.replaceAll("/", sep))).toBe(expected);
	});

	it.each([
		["", true],
		["demo", true],
		["group/inner", true],
		["demo/logs", false],
		["group/inner/references", false],
		[".git", false],
		["node_modules", false],
	])("searches the directory '%s': %s", (path, expected) => {
		expect(isScannableSkillDirectory(root, path.replaceAll("/", sep))).toBe(expected);
	});

	it("stops at the root when the root is a skill itself", () => {
		writeFileSync(join(root, "SKILL.md"), "---\nname: root\n---\n");

		expect(isSkillSource(root, "SKILL.md")).toBe(true);
		expect(isSkillSource(root, "notes.md")).toBe(false);
		expect(isScannableSkillDirectory(root, "demo")).toBe(false);
	});
});
