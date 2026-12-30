import { describe, expect, it } from "vitest";
import {
	parsePermissionFlag,
	parsePermissionPresetFlag,
} from "../../src/core/extensions/builtin/permission-system/cli.ts";
import type { Rule } from "../../src/core/extensions/builtin/permission-system/types.ts";

function createRule(permission: string, pattern: string, action: Rule["action"]): Rule {
	return { permission, pattern, action };
}

describe("permission-system cli", () => {
	describe("parsePermissionFlag", () => {
		it("parses simple tool=action format", () => {
			// given
			const value = "bash=allow";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("bash", "*", "allow")]);
		});

		it("parses multiple rules separated by comma", () => {
			// given
			const value = "bash=allow,edit=deny";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("bash", "*", "allow"), createRule("edit", "*", "deny")]);
		});

		it("parses tool:pattern=action format", () => {
			// given
			const value = "bash:git *=allow";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("bash", "git *", "allow")]);
		});

		it("parses wildcard permission", () => {
			// given
			const value = "*=allow";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("*", "*", "allow")]);
		});

		it("parses mixed formats", () => {
			// given
			const value = "bash=allow,edit:src/*=deny,write=ask";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([
				createRule("bash", "*", "allow"),
				createRule("edit", "src/*", "deny"),
				{ permission: "edit", pattern: "*", action: "ask", writtenPermission: "write" },
			]);
		});

		it("trims whitespace around entries", () => {
			// given
			const value = "bash = allow , edit = deny";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("bash", "*", "allow"), createRule("edit", "*", "deny")]);
		});

		it("returns empty array for empty string", () => {
			// given
			const value = "";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([]);
		});

		it("skips invalid entries", () => {
			// given
			const value = "bash=allow,invalid,edit=deny";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("bash", "*", "allow"), createRule("edit", "*", "deny")]);
		});

		it("handles all action types", () => {
			// given
			const value = "bash=allow,edit=deny,write=ask";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([
				createRule("bash", "*", "allow"),
				createRule("edit", "*", "deny"),
				{ ...createRule("edit", "*", "ask"), writtenPermission: "write" },
			]);
		});

		it("keeps last-match order for repeated same-class rules on the command line", () => {
			const result = parsePermissionFlag("bash=deny,bash=allow");

			expect(result).toEqual([createRule("bash", "*", "deny"), createRule("bash", "*", "allow")]);
		});

		it("does not expand ~ patterns from the command line", () => {
			const result = parsePermissionFlag("read:~/secret=deny");

			expect(result).toEqual([createRule("read", "~/secret", "deny")]);
		});

		it("preserves pattern with spaces when using colon format", () => {
			// given
			const value = "bash:rm -rf *=deny";

			// when
			const result = parsePermissionFlag(value);

			// then
			expect(result).toEqual([createRule("bash", "rm -rf *", "deny")]);
		});
	});

	describe("parsePermissionPresetFlag", () => {
		it("accepts built-in permission preset names", () => {
			// when/then
			expect(parsePermissionPresetFlag("full-access")).toBe("full-access");
			expect(parsePermissionPresetFlag("workspace")).toBe("workspace");
			expect(parsePermissionPresetFlag("accept-edits")).toBe("accept-edits");
			expect(parsePermissionPresetFlag("read-only")).toBe("read-only");
			expect(parsePermissionPresetFlag("ask")).toBe("ask");
		});

		it("trims valid preset names", () => {
			// when
			const result = parsePermissionPresetFlag(" workspace ");

			// then
			expect(result).toBe("workspace");
		});

		it("rejects unknown preset names", () => {
			// when
			const result = parsePermissionPresetFlag("dangerous");

			// then
			expect(result).toBeUndefined();
		});
	});
});
