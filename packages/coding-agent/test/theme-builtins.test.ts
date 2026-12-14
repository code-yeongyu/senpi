import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getThemesDir } from "../src/config.ts";
import { DEFAULT_THEME_NAME } from "../src/modes/interactive/theme/theme-controller.ts";
import { getAvailableThemes, getThemeByName, validateThemeJson } from "../src/modes/interactive/theme/theme.ts";

describe("built-in themes", () => {
	it("defaults to the system theme", () => {
		expect(DEFAULT_THEME_NAME).toBe("system");
	});

	it("lists the generated system and OpenCode themes", () => {
		const names = getAvailableThemes();
		expect(names).toContain("system");
		expect(names).toContain("opencode");
		expect(names).toContain("dracula");
		expect(names).toContain("dracula-light");
		expect(names).not.toContain("theme-schema");
	});

	it("loads every available theme", () => {
		for (const name of getAvailableThemes()) {
			if (name === "system") continue;
			expect(getThemeByName(name), name).toBeDefined();
		}
	});

	it("validates every theme JSON shipped in the themes directory", () => {
		const themesDir = getThemesDir();
		for (const file of readdirSync(themesDir)) {
			if (!file.endsWith(".json") || file === "theme-schema.json") continue;
			const json: unknown = JSON.parse(readFileSync(join(themesDir, file), "utf-8"));
			expect(() => validateThemeJson(file, json), file).not.toThrow();
		}
	});
});
