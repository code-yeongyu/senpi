/**
 * senpi#10048: a trust the person gives counts in the session it is given in, preset and programs included, and stays
 * through a reload. A saved answer counts for every reader.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { resolvePermissionPreset } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type { ExtensionFactory, ProjectTrustContext } from "../../../src/core/extensions/types.ts";
import { executableSettingPathsIn } from "../../../src/core/project-executable-settings.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { clearPersonTrustedFolder, markPersonTrustedFolder } from "../../../src/core/session-project-trust.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function rig(projectSettings: Record<string, unknown> = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "trust-given-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "projects", "repo");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(
		join(cwd, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({ permissionPreset: "workspace", ...projectSettings }),
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ permissionPreset: "ask" }));
	for (const name of ["SENPI_CODING_AGENT_DIR", "OMO_CODING_AGENT_DIR"]) vi.stubEnv(name, agentDir);
	cleanups.push(() => {
		clearPersonTrustedFolder(cwd, agentDir);
		rmSync(root, { recursive: true, force: true });
	});
	return { root, agentDir, cwd, store: new ProjectTrustStore(agentDir) };
}

type Rig = ReturnType<typeof rig>;

/** Opens a session as the CLI does; the trust dialog is answered with the option that starts with `answer`. */
async function openAnswering(
	r: Rig,
	mode: "tui" | "rpc",
	answer: string,
	extensionFactories: ExtensionFactory[] = [],
	cwd = r.cwd,
) {
	const projectTrustContext: ProjectTrustContext = {
		cwd,
		mode,
		hasUI: true,
		ui: {
			select: async (_title, options) => options.find((option) => option.startsWith(answer)),
			confirm: async () => false,
			input: async () => undefined,
			notify: () => {},
		},
	};
	const parsed = parseArgs(["--no-skills", "--no-context-files"]);
	const { session } = await createCliRuntimeFactory(
		{ parsed, cwd, agentDir: r.agentDir, appMode: mode === "tui" ? "interactive" : "rpc" },
		{ extensionFactories },
	)({ cwd, agentDir: r.agentDir, sessionManager: SessionManager.inMemory(cwd), projectTrustContext });
	cleanups.push(() => session.dispose());
	return session.settingsManager;
}

/** What the running session makes of the project. */
const seenBy = (settings: SettingsManager) => ({
	loaded: settings.isProjectTrusted(),
	byPerson: settings.isProjectTrustedByPerson(),
	preset: resolvePermissionPreset(settings),
	programs: executableSettingPathsIn(settings.getProjectSettings()),
});

const counted = { loaded: true, byPerson: true, preset: "workspace", programs: [] };

describe("an answer to the trust dialog", () => {
	it.each([
		["tui", "Trust"],
		["tui", "Trust parent folder"],
		["tui", "Trust (this session only)"],
		["rpc", "Trust"],
		["rpc", "Trust parent folder"],
	] as const)("%s `%s` counts in the session it was given in, the project's preset included", async (mode, answer) => {
		expect(seenBy(await openAnswering(rig(), mode, answer))).toEqual(counted);
	});

	it("the project's programs count with it", async () => {
		const settings = await openAnswering(rig({ externalEditor: "project-editor" }), "tui", "Trust");
		expect(seenBy(settings)).toEqual({ ...counted, programs: ["externalEditor"] });
	});

	it("an unsaved answer that isn't the person's loads the project only", async () => {
		const given = { externalEditor: "project-editor" };
		const notThePerson = { loaded: true, byPerson: false, preset: "ask", programs: [] };
		expect(seenBy(await openAnswering(rig(given), "rpc", "Trust (this session only)"))).toEqual(notThePerson);
		const handler: ExtensionFactory = (pi) => {
			pi.on("project_trust", () => ({ trusted: "yes" }));
		};
		expect(seenBy(await openAnswering(rig(given), "tui", "Do not trust", [handler]))).toEqual(notThePerson);
	});
});

describe("a trust stays through a reload of the settings", () => {
	const given = { externalEditor: "project-editor" };
	const kept = { ...counted, programs: ["externalEditor"] };

	it.each(["Trust", "Trust (this session only)"])("given as `%s`", async (answer) => {
		const settings = await openAnswering(rig(given), "tui", answer);
		await settings.reload();
		expect(seenBy(settings)).toEqual(kept);
	});

	/** A linked worktree of the rig's project, with the same settings. */
	function linkedWorktree(r: Rig): string {
		const worktree = join(r.root, "workspaces", "wt");
		const admin = join(r.cwd, ".git", "worktrees", "wt");
		mkdirSync(admin, { recursive: true });
		mkdirSync(join(worktree, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(join(r.cwd, ".git", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(admin, "HEAD"), "ref: refs/heads/wt\n");
		writeFileSync(join(admin, "commondir"), "../..\n");
		writeFileSync(join(admin, "gitdir"), `${join(worktree, ".git")}\n`);
		writeFileSync(join(worktree, ".git"), `gitdir: ${admin}\n`);
		writeFileSync(
			join(worktree, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ permissionPreset: "workspace", ...given }),
		);
		cleanups.push(() => clearPersonTrustedFolder(worktree, r.agentDir));
		return worktree;
	}

	it("inherited by a linked worktree from its main checkout", async () => {
		const r = rig(given);
		await r.store.set(r.cwd, true);
		const settings = await openAnswering(r, "tui", "never asked", [], linkedWorktree(r));
		expect(seenBy(settings)).toEqual(kept);
		await settings.reload();
		expect(seenBy(settings)).toEqual(kept);
	});

	it('given for the session in a linked worktree, until its main checkout gets a "Do not trust"', async () => {
		const r = rig(given);
		const settings = await openAnswering(r, "tui", "Trust (this session only)", [], linkedWorktree(r));
		expect(seenBy(settings)).toEqual(kept);
		await r.store.set(r.cwd, false);
		await settings.refreshProjectTrust();
		expect(seenBy(settings)).toEqual({ loaded: false, byPerson: false, preset: "ask", programs: [] });
	});
});

it("a reader given a session's trust reads the store only when this process doesn't know the person's yes", async () => {
	const r = rig({ externalEditor: "project-editor" });
	await r.store.set(dirname(r.cwd), true);
	const reads = vi.spyOn(ProjectTrustStore.prototype, "getNearestEntry");
	const readsOfOne = () => {
		reads.mockClear();
		SettingsManager.create(r.cwd, r.agentDir, { projectTrusted: true });
		return reads.mock.calls.length;
	};
	expect(readsOfOne()).toBe(1);
	markPersonTrustedFolder(r.cwd, r.agentDir);
	expect(readsOfOne()).toBe(0);
});
