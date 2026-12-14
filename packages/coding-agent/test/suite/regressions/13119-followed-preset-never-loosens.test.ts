import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { decideTarget } from "../../../src/core/extensions/builtin/permission-system/decide-target.ts";
import { loadPermissionSettings } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type {
	PermissionConfig,
	PermissionPresetName,
	Ruleset,
} from "../../../src/core/extensions/builtin/permission-system/types.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";

type Loaded = ReturnType<typeof loadPermissionSettings>;

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function load(options: {
	readonly globalPermission?: PermissionConfig;
	readonly preset: PermissionPresetName;
	readonly followed: boolean;
}): Loaded {
	const projectDir = mkdtempSync(join(tmpdir(), "senpi-13119-followed-"));
	dirs.push(projectDir);
	const agentDir = join(projectDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify(options.globalPermission === undefined ? {} : { permission: options.globalPermission }),
	);
	const settingsManager = SettingsManager.create(projectDir, agentDir);
	return loadPermissionSettings(settingsManager, [], projectDir, options.preset, agentDir, true, options.followed);
}

function decide(loaded: Loaded, command: string) {
	return decideTarget(
		{
			staticRuleset: loaded.staticRuleset,
			approved: [] as Ruleset,
			preset: loaded.preset,
			presetLayer: loaded.presetLayer,
			presetFollowed: loaded.presetFollowed,
			protectedStorePath: undefined,
			identityMatcher: () => undefined,
		},
		"bash",
		command,
		{},
	).action;
}

describe("a followed parent preset never loosens the child's own rules (omo#13119)", () => {
	it("keeps the child's allow over a followed preset that would ask", () => {
		const loaded = load({
			globalPermission: { bash: { "git status": "allow" } },
			preset: "ask",
			followed: true,
		});

		expect(decide(loaded, "git status")).toBe("allow");
	});

	it("keeps the child's deny over a followed preset that would allow it", () => {
		const loaded = load({
			globalPermission: { bash: { "rm -rf *": "deny" } },
			preset: "workspace",
			followed: true,
		});

		expect(decide(loaded, "rm -rf node_modules")).toBe("deny");
	});

	it("does not let a followed Full access collapse the child's ask", () => {
		const loaded = load({
			globalPermission: { bash: { "git push *": "ask" } },
			preset: "full-access",
			followed: true,
		});

		expect(decide(loaded, "git push origin main")).toBe("ask");
	});

	it("keeps the child's deny under a followed Full access", () => {
		const loaded = load({
			globalPermission: { bash: { "git push *": "deny" } },
			preset: "full-access",
			followed: true,
		});

		expect(decide(loaded, "git push origin main")).toBe("deny");
	});
});

describe("an operator's own preset keeps its precedence (omo#13119 control)", () => {
	it("still lets the operator's ask preset ask over the child's allow", () => {
		const loaded = load({
			globalPermission: { bash: { "git status": "allow" } },
			preset: "ask",
			followed: false,
		});

		expect(decide(loaded, "git status")).toBe("ask");
	});

	it("still lets the operator's Full access collapse the child's ask", () => {
		const loaded = load({
			globalPermission: { bash: { "git push *": "ask" } },
			preset: "full-access",
			followed: false,
		});

		expect(decide(loaded, "git push origin main")).toBe("allow");
	});
});
