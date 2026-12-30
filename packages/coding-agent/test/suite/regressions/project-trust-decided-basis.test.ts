import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import type { LoadExtensionsResult } from "../../../src/core/extensions/types.ts";
import { projectTrustBasisOf } from "../../../src/core/project-trust.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { projectTrustFor, setLaunchProjectTrustOverride } from "../../../src/core/session-project-trust.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { resolveLooplessSettings } from "../../../src/modes/rpc/loopless-runtime-settings.ts";

const NO_EXTENSIONS = { extensions: [], errors: [] } as unknown as LoadExtensionsResult;

describe("project content is read only on a decided trust", () => {
	let home: string;
	let agentDir: string;
	let originalHome: string | undefined;

	beforeEach(() => {
		home = realpathSync(mkdtempSync(join(tmpdir(), "trust-decided-basis-")));
		agentDir = join(home, "agent");
		mkdirSync(agentDir, { recursive: true });
		originalHome = process.env.HOME;
		process.env.HOME = home;
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		rmSync(home, { recursive: true, force: true });
	});

	function folder(name: string, files: Record<string, string> = {}): string {
		const dir = join(home, "w", name);
		mkdirSync(dir, { recursive: true });
		for (const [relative, content] of Object.entries(files)) {
			const path = join(dir, relative.replaceAll("<cfg>", CONFIG_DIR_NAME));
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, content);
		}
		return dir;
	}

	async function open(cwd: string, args: string[] = []) {
		const startup = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
		const { settingsManager, reloadOptions } = await resolveLooplessSettings(
			{ parsed: parseArgs(args), cwd, agentDir, appMode: "rpc" },
			startup,
			{ cwd },
			[],
		);
		// As the resource loader does on its first load: ask the resolver, then apply its answer.
		const resolve = reloadOptions?.resolveProjectTrust;
		if (resolve !== undefined) settingsManager.setProjectTrusted(await resolve({ extensionsResult: NO_EXTENSIONS }));
		return settingsManager;
	}

	it("a jsonc-only folder with no decision reads none of its settings", async () => {
		const cwd = folder("jsonc", { "<cfg>/settings.jsonc": '{ // c\n "packages": ["../tools/x"] }\n' });
		const settings = await open(cwd);
		expect(settings.isProjectTrusted()).toBe(false);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
		expect(settings.getProjectSettings()).toEqual({});
	});

	it("a subfolder of a folder with settings reads none of them without a decision", async () => {
		const root = folder("parent", { "<cfg>/settings.json": '{"packages":["../../tools/x"]}\n' });
		const cwd = join(root, "sub");
		mkdirSync(cwd, { recursive: true });
		const settings = await open(cwd);
		expect(settings.isProjectTrusted()).toBe(false);
		expect(settings.getProjectSettings()).toEqual({});
	});

	it("a clean folder is vacuous: nothing is read and an engine settings write is refused", async () => {
		const cwd = folder("clean");
		const settings = await open(cwd);
		expect(settings.getProjectTrustBasis()).toBe("vacuous");
		expect(settings.isProjectTrusted()).toBe(false);
		await expect(settings.setProjectSetting("packages", ["../tools/x"])).rejects.toThrow(/not trusted/);
		expect(existsSync(join(cwd, CONFIG_DIR_NAME, "settings.json"))).toBe(false);
	});

	it("a 'do not trust' saved after a clean folder opened is the basis read first, before any trust read", async () => {
		const cwd = folder("clean-then-no");
		const settings = await open(cwd);
		await new ProjectTrustStore(agentDir).set(cwd, false);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
	});

	it("a saved 'do not trust' wins even when nothing is gated", async () => {
		const cwd = folder("saved-no");
		await new ProjectTrustStore(agentDir).set(cwd, false);
		const settings = await open(cwd);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
	});

	it("an explicit --approve launch reports a decided basis and reads the settings", async () => {
		const cwd = folder("approved", { "<cfg>/settings.jsonc": '{ "theme": "dark" }\n' });
		const settings = await open(cwd, ["--approve"]);
		expect(settings.getProjectTrustBasis()).toBe("decided");
		expect(settings.isProjectTrusted()).toBe(true);
		expect(settings.getProjectSettings()).toMatchObject({ theme: "dark" });
	});

	it("full access trusts no folder here either: only a saved decision or --approve does", async () => {
		const cwd = folder("full-access", { "<cfg>/settings.json": '{ "theme": "dark" }\n' });
		const fullAccess = ["--permission-preset", "full-access"];
		const undecided = await open(cwd, fullAccess);
		expect(undecided.getProjectTrustBasis()).toBe("untrusted");
		expect(undecided.getProjectSettings()).toEqual({});
		expect((await open(cwd, [...fullAccess, "--approve"])).isProjectTrusted()).toBe(true);
		await new ProjectTrustStore(agentDir).set(cwd, true);
		expect((await open(cwd, fullAccess)).getProjectSettings()).toMatchObject({ theme: "dark" });
	});

	it("T6: an explicit --no-approve launch reports an untrusted basis, even with a saved yes", async () => {
		const cwd = folder("refused", { "<cfg>/settings.json": '{ "theme": "dark" }\n' });
		await new ProjectTrustStore(agentDir).set(cwd, true);
		const settings = await open(cwd, ["--no-approve"]);
		expect(settings.getProjectTrustBasis()).toBe("untrusted");
		expect(settings.getProjectSettings()).toEqual({});
	});

	it("an approval launch counts for its start folder only, and a refusal launch still refuses every folder", async () => {
		const program = join(home, "program");
		writeFileSync(program, "#!/bin/sh\nexit 0\n");
		const a = folder("start", { "<cfg>/settings.json": JSON.stringify({ shellPath: program }) });
		const b = folder("other", { "<cfg>/settings.json": JSON.stringify({ shellPath: program }) });
		setLaunchProjectTrustOverride(true, a);
		const startup = SettingsManager.create(a, agentDir, { projectTrusted: false });
		const configuration = { parsed: parseArgs(["--approve"]), cwd: a, agentDir, appMode: "rpc" as const };
		const settingsA = await resolveLooplessSettings(configuration, startup, { cwd: a }, []);
		expect(settingsA.settingsManager.getShellPath()).toBe(program);
		const settingsB = await resolveLooplessSettings(configuration, startup, { cwd: b }, []);
		expect(settingsB.settingsManager.isProjectTrusted()).toBe(false);
		expect(settingsB.settingsManager.isProjectTrustLocked()).toBe(false);
		expect(settingsB.settingsManager.getShellPath()).toBeUndefined();
		expect(projectTrustFor({ cwd: a, agentDir })).toBe(true);
		expect(projectTrustFor({ cwd: b, agentDir })).toBe(false);

		// A link to the start folder is the start folder.
		const link = join(home, "w", "link");
		symlinkSync(a, link);
		const linked = await resolveLooplessSettings(configuration, startup, { cwd: link }, []);
		expect(linked.settingsManager.isProjectTrusted()).toBe(true);
		expect(linked.settingsManager.isProjectTrustLocked()).toBe(true);

		await new ProjectTrustStore(agentDir).set(b, true);
		const savedB = await resolveLooplessSettings(configuration, startup, { cwd: b }, []);
		const decided = await savedB.reloadOptions?.resolveProjectTrust?.({ extensionsResult: NO_EXTENSIONS });
		expect(decided).toBe(true);

		setLaunchProjectTrustOverride(false, a);
		const refusedConfig = { ...configuration, parsed: parseArgs(["--no-approve"]) };
		const refusedB = await resolveLooplessSettings(refusedConfig, startup, { cwd: b }, []);
		expect(refusedB.settingsManager.isProjectTrusted()).toBe(false);
		expect(refusedB.settingsManager.isProjectTrustLocked()).toBe(true);
		expect(refusedB.settingsManager.isProjectTrustedByPerson()).toBe(false);
		expect(projectTrustFor({ cwd: b, agentDir })).toBe(false);
		expect(refusedB.settingsManager.getShellPath()).toBeUndefined();
		setLaunchProjectTrustOverride(undefined);
	});

	it("a saved yes on the parent folder decides for a subfolder", async () => {
		const root = folder("trusted-parent", { "<cfg>/settings.json": '{ "theme": "dark" }\n' });
		const cwd = join(root, "sub");
		mkdirSync(cwd, { recursive: true });
		await new ProjectTrustStore(agentDir).set(root, true);
		const settings = await open(cwd);
		expect(settings.getProjectTrustBasis()).toBe("decided");
		expect(settings.getProjectSettings()).toMatchObject({ theme: "dark" });
	});

	it("names the basis from its inputs", () => {
		const base = { trusted: false, nothingGated: true, savedProjectTrust: null, explicit: false };
		expect(projectTrustBasisOf({ ...base, trusted: true, explicit: true })).toBe("decided");
		expect(projectTrustBasisOf(base)).toBe("vacuous");
		expect(projectTrustBasisOf({ ...base, savedProjectTrust: false })).toBe("untrusted");
		expect(projectTrustBasisOf({ ...base, nothingGated: false })).toBe("untrusted");
		expect(projectTrustBasisOf({ ...base, explicit: true })).toBe("untrusted");
	});
});
