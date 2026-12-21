import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_DIR_NAME, ENV_HOME, getBrandHomeDir, hasRelocatedBrandHome, resolveAgentDir } from "../src/config.ts";
import { websearchConfigPaths } from "../src/core/extensions/builtin/websearch/websearch/config.ts";
import { targetsRealUserAgentDir } from "../src/from-source-config-guard.ts";

// oh-my-openagent#17049: an app that bundles the brand relocates its whole brand home with <ENV_PREFIX>_HOME, so its
// copy never reads or writes the user's own `~/<CONFIG_DIR_NAME>`.
const HOME = "/home/qa-user";
const roots: string[] = [];
const previous = process.env[ENV_HOME];

afterEach(() => {
	if (previous === undefined) delete process.env[ENV_HOME];
	else process.env[ENV_HOME] = previous;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function relocate(): string {
	const root = mkdtempSync(join(tmpdir(), "brand-home-env-"));
	roots.push(root);
	const brandHome = join(root, "app-home");
	process.env[ENV_HOME] = brandHome;
	return brandHome;
}

describe("brand home relocation", () => {
	it("#given no relocation #then the brand home is <home>/<config dir> and nothing counts as relocated", () => {
		delete process.env[ENV_HOME];
		expect(getBrandHomeDir(HOME)).toBe(join(HOME, CONFIG_DIR_NAME));
		expect(getBrandHomeDir(HOME, { [ENV_HOME]: "   " })).toBe(join(HOME, CONFIG_DIR_NAME));
		expect(hasRelocatedBrandHome()).toBe(false);
	});

	it("#given <ENV_PREFIX>_HOME #then the agent dir default and the user websearch file move into it", () => {
		const brandHome = relocate();
		const cwd = join(tmpdir(), "brand-home-env-cwd-without-project");
		expect(getBrandHomeDir(HOME)).toBe(resolve(brandHome));
		expect(hasRelocatedBrandHome()).toBe(true);
		expect(resolveAgentDir(cwd, HOME)).toBe(join(brandHome, "agent"));
		const paths = websearchConfigPaths(cwd, HOME, false);
		expect(paths).toContain(join(brandHome, "websearch.json"));
		expect(paths).not.toContain(join(HOME, CONFIG_DIR_NAME, "websearch.json"));
	});

	it("#given <ENV_PREFIX>_HOME #then only the relocated agent dir counts as the real one, never the user's", () => {
		const brandHome = relocate();
		expect(targetsRealUserAgentDir(join(brandHome, "agent"), "", HOME)).toBe(true);
		expect(targetsRealUserAgentDir(join(HOME, CONFIG_DIR_NAME, "agent"), "", HOME)).toBe(false);
	});
});
