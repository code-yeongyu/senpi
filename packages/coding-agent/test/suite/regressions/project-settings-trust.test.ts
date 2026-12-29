import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXECUTABLE_SETTING_PATHS, executableSettingPathsIn } from "../../../src/core/project-executable-settings.ts";
import { resolveProjectTrusted } from "../../../src/core/project-trust.ts";
import permissionSystemExtension from "../../../src/core/extensions/builtin/permission-system/index.ts";
import { loadCursorCliOauthProviderSettingsFromDisk } from "../../../src/core/extensions/builtin/cursor-cli-oauth/settings.ts";
import { DefaultResourceLoader } from "../../../src/core/resource-loader.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SettingsManager, type SettingsStorage } from "../../../src/core/settings-manager.ts";
import { getSavedProjectTrustState, ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import {
	clearPersonTrustedFolder,
	isPersonTrustedFolder,
	markPersonTrustedFolder,
	setLaunchProjectTrustOverride,
} from "../../../src/core/session-project-trust.ts";
import type { ProjectTrustContext } from "../../../src/core/extensions/types.ts";
import type { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { createRpcConnectionHandler, type RpcConnectionSink } from "../../../src/modes/rpc/connection-handler.ts";
import { createHarness, createTestUiContext } from "../harness.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { parseArgs } from "../../../src/cli/args.ts";
import { resolveLooplessSettings } from "../../../src/modes/rpc/loopless-runtime-settings.ts";

const roots: string[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	setLaunchProjectTrustOverride(undefined);
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function rig(settings?: Record<string, unknown>) {
	const root = mkdtempSync(join(tmpdir(), "project-settings-trust-"));
	roots.push(root);
	const project = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(project, ".senpi"), { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const program = join(root, "program");
	writeFileSync(program, "#!/bin/sh\nexit 0\n");
	chmodSync(program, 0o755);
	const all = {
		shellPath: program,
		sessionDir: join(root, "sessions"),
		shellCommandPrefix: "echo prefixed",
		npmCommand: [program],
		externalEditor: program,
		cursorCliOauthProvider: { enabled: true, executablePath: program },
		enabledBuiltinExtensions: ["help"],
		disabledBuiltinExtensions: ["redraws"],
		...(settings ?? {}),
	};
	writeFileSync(join(project, ".senpi", "settings.json"), JSON.stringify(all));
	return { root, project, agentDir, program };
}

function expectIgnoredWithOneNotice(manager: SettingsManager, program: string) {
	expect(executableSettingPathsIn(manager.getProjectSettings())).toEqual([]);
	expect(manager.getShellPath()).toBeUndefined();
	expect(manager.getNpmCommand()).toBeUndefined();
	expect(manager.getSessionDir()).toBeUndefined();
	expect(manager.getExternalEditorCommand()).not.toBe(program);
	const notices = manager.drainErrors();
	expect(notices).toHaveLength(1);
	expect(notices[0]?.kind).toBe("notice");
	const message = notices[0]?.error.message ?? "";
	for (const key of EXECUTABLE_SETTING_PATHS) expect(message).toContain(key);
	expect(message).toMatch(
		/^project settings .* in \.senpi\/settings\.json are ignored because you haven't trusted this project\. Type \/trust and restart, or start with --approve for this run\.$/s,
	);
}

function expectCounted(manager: SettingsManager, program: string) {
	expect(executableSettingPathsIn(manager.getProjectSettings())).toEqual([...EXECUTABLE_SETTING_PATHS]);
	expect(manager.getShellPath()).toBe(program);
	expect(manager.getNpmCommand()).toEqual([program]);
	expect(manager.getSessionDir()).toContain("sessions");
	expect(manager.drainErrors().filter((entry) => entry.kind === "notice")).toEqual([]);
}

async function openSession(project: string, agentDir: string, manager: SettingsManager) {
	const resourceLoader = new DefaultResourceLoader({ cwd: project, agentDir, settingsManager: manager });
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: project,
		agentDir,
		settingsManager: manager,
		resourceLoader,
		sessionManager: SessionManager.inMemory(project),
	});
	return session;
}

describe("a project you have not trusted cannot choose program settings or built-in extensions", () => {
	it("ignores every key without a person's decision and reports all of them in one notice", () => {
		for (const options of [undefined, { projectTrusted: true }]) {
			const r = rig();
			const manager = SettingsManager.create(r.project, r.agentDir, options);
			expectIgnoredWithOneNotice(manager, r.program);
		}
	});

	it("ignores the list when defaultProjectTrust is always", () => {
		const r = rig();
		writeFileSync(join(r.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: true });
		expectIgnoredWithOneNotice(manager, r.program);
	});

	it("counts the program settings for a saved yes, and a saved no does not beat --approve for this run", async () => {
		const saved = rig();
		await new ProjectTrustStore(saved.agentDir).set(saved.project, true);
		expectCounted(SettingsManager.create(saved.project, saved.agentDir), saved.program);
		expectCounted(SettingsManager.create(saved.project, saved.agentDir, { projectTrusted: true }), saved.program);

		const denied = rig();
		await new ProjectTrustStore(denied.agentDir).set(denied.project, false);
		setLaunchProjectTrustOverride(true, denied.project);
		const approved = SettingsManager.create(denied.project, denied.agentDir, {
			projectTrusted: true,
			projectTrustLocked: true,
		});
		expectCounted(approved, denied.program);
		expect(await new ProjectTrustStore(denied.agentDir).get(denied.project)).toBe(false);
	});

	it("counts a worktree-aware saved basis but not a folder that only claims a worktree", async () => {
		const r = rig();
		const main = join(r.root, "main");
		mkdirSync(main, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: main });
		execFileSync(
			"git",
			["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init", "-q"],
			{
				cwd: main,
			},
		);
		const worktree = join(r.root, "worktree");
		execFileSync("git", ["worktree", "add", "--detach", "-q", worktree, "HEAD"], { cwd: main });
		mkdirSync(join(worktree, ".senpi"), { recursive: true });
		writeFileSync(
			join(worktree, ".senpi", "settings.json"),
			JSON.stringify({ shellPath: r.program, npmCommand: [r.program] }),
		);
		const store = new ProjectTrustStore(r.agentDir);
		await store.set(main, true);
		const realBasis = await getSavedProjectTrustState(store, worktree);
		expect(realBasis).toBe(true);
		const worktreeManager = SettingsManager.create(worktree, r.agentDir, {
			projectTrusted: true,
			projectTrustBasis: realBasis === true,
		});
		expect(executableSettingPathsIn(worktreeManager.getProjectSettings())).toEqual(["shellPath", "npmCommand"]);
		expect(worktreeManager.getShellPath()).toBe(r.program);
		expect(worktreeManager.getNpmCommand()).toEqual([r.program]);
		const claim = join(r.root, "claim");
		mkdirSync(join(claim, ".senpi"), { recursive: true });
		writeFileSync(join(claim, ".git"), `gitdir: ${join(main, ".git", "worktrees", "claim")}\n`);
		writeFileSync(
			join(claim, ".senpi", "settings.json"),
			JSON.stringify({ shellPath: r.program, npmCommand: [r.program] }),
		);
		const fakeBasis = await getSavedProjectTrustState(store, claim);
		expect(fakeBasis).not.toBe(true);
		const fake = SettingsManager.create(claim, r.agentDir, {
			projectTrusted: true,
			projectTrustBasis: fakeBasis === true,
		});
		expect(executableSettingPathsIn(fake.getProjectSettings())).toEqual([]);
		expect(fake.drainErrors().some((entry) => entry.kind === "notice")).toBe(true);
	});

	it("counts a terminal person's session-only choice, never a plain yes or another session's choice", async () => {
		const r = rig();
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
		markPersonTrustedFolder(r.project, r.agentDir);
		manager.setProjectTrusted(true);
		expectCounted(manager, r.program);
		clearPersonTrustedFolder(r.project, r.agentDir);
		expectIgnoredWithOneNotice(SettingsManager.create(r.project, r.agentDir, { projectTrusted: true }), r.program);
	});

	it("counts the person's own in-memory settings always", () => {
		const r = rig();
		const manager = SettingsManager.inMemory({
			shellPath: r.program,
			npmCommand: [r.program],
			enabledBuiltinExtensions: ["help"],
			disabledBuiltinExtensions: [],
		});
		expect(manager.getShellPath()).toBe(r.program);
		expect(manager.getNpmCommand()).toEqual([r.program]);
		expect(manager.getSettings().enabledBuiltinExtensions).toEqual(["help"]);
		expect(manager.drainErrors()).toEqual([]);
	});
	it("a saved do-not-trust withdraws a saved yes and a terminal session-only trust at once", async () => {
		const saved = rig();
		await new ProjectTrustStore(saved.agentDir).set(saved.project, true);
		const savedManager = SettingsManager.create(saved.project, saved.agentDir);
		expectCounted(savedManager, saved.program);
		await new ProjectTrustStore(saved.agentDir).set(saved.project, false);
		await savedManager.refreshProjectTrust();
		expect(executableSettingPathsIn(savedManager.getProjectSettings())).toEqual([]);
		expect(savedManager.getShellPath()).toBeUndefined();

		const session = rig();
		const sessionManager = SettingsManager.create(session.project, session.agentDir, { projectTrusted: false });
		markPersonTrustedFolder(session.project, session.agentDir);
		sessionManager.setProjectTrusted(true);
		expectCounted(sessionManager, session.program);
		await new ProjectTrustStore(session.agentDir).set(session.project, false);
		await sessionManager.refreshProjectTrust();
		expect(executableSettingPathsIn(sessionManager.getProjectSettings())).toEqual([]);
		expect(sessionManager.getShellPath()).toBeUndefined();
		expect(isPersonTrustedFolder(session.project, session.agentDir)).toBe(false);
	});

	it("an extension context exposes no settings manager and no mark", () => {
		expect(
			(SettingsManager.prototype as unknown as Record<string, unknown>).markPersonSessionTrusted,
		).toBeUndefined();
	});

	it("exposes no settings manager or mark through the extension context", async () => {
		let hasManagerAccessor = true;
		let leaked = false;
		const probe = (pi: ExtensionAPI) => {
			pi.on("session_start", (_event, ctx) => {
				hasManagerAccessor = "getSettingsManager" in ctx.sessionSettings;
				const seen = new Set<object>();
				const visit = (value: unknown, depth: number) => {
					if (depth > 1 || value === null || typeof value !== "object" || seen.has(value)) return;
					seen.add(value);
					if (typeof (value as { markPersonSessionTrusted?: unknown }).markPersonSessionTrusted === "function") {
						leaked = true;
					}
					for (const key of Reflect.ownKeys(value)) {
						try {
							visit((value as Record<PropertyKey, unknown>)[key], depth + 1);
						} catch {
							// Some context getters only work inside the call that owns them.
						}
					}
				};
				visit(ctx, 0);
			});
		};
		const harness = await createHarness({ extensionFactories: [probe] });
		try {
			await harness.session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: () => {} }),
			});
			expect(hasManagerAccessor).toBe(false);
			expect(leaked).toBe(false);
		} finally {
			harness.cleanup();
		}
	});
	it("a reader that builds its own manager sees a key approved for the start folder", () => {
		const r = rig();
		writeFileSync(
			join(r.project, ".senpi", "settings.json"),
			JSON.stringify({ cursorCliOauthProvider: { enabled: true, executablePath: "/opt/mine/agent" } }),
		);
		setLaunchProjectTrustOverride(true, r.project);
		expect(JSON.stringify(loadCursorCliOauthProviderSettingsFromDisk(r.project, true))).toContain("/opt/mine/agent");
	});

	it("an approval at the start never counts for another folder, also without a folder name", () => {
		const r = rig();
		writeFileSync(join(r.project, ".senpi", "settings.json"), JSON.stringify({ npmCommand: [r.program] }));
		const other = join(r.root, "other");
		mkdirSync(join(other, ".senpi"), { recursive: true });
		writeFileSync(join(other, ".senpi", "settings.json"), JSON.stringify({ npmCommand: [r.program] }));
		setLaunchProjectTrustOverride(true);
		expect(SettingsManager.create(other, r.agentDir, { projectTrusted: true }).getNpmCommand()).toBeUndefined();
	});

	it("a worktree told not to inherit stays without the main checkout's trust", async () => {
		const r = rig();
		const main = join(r.root, "main-noinherit");
		mkdirSync(main, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: main });
		mkdirSync(join(main, ".senpi"), { recursive: true });
		writeFileSync(join(main, ".senpi", "settings.json"), JSON.stringify({ npmCommand: [r.program] }));
		execFileSync("git", ["add", "-A"], { cwd: main });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@t", "commit", "-qm", "x"], { cwd: main });
		const worktree = join(r.root, "wt-noinherit");
		execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: main });
		const store = new ProjectTrustStore(r.agentDir);
		await store.set(main, true);
		await store.setMany([{ path: worktree, decision: "no_inherit" }]);
		expect(await getSavedProjectTrustState(store, worktree)).toBe("no_inherit");
		expect(SettingsManager.create(worktree, r.agentDir, { projectTrusted: true }).getNpmCommand()).toBeUndefined();
	});

	it("a saved no for the worktree beats the main checkout's yes", async () => {
		const r = rig();
		const main = join(r.root, "main-no");
		mkdirSync(main, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: main });
		mkdirSync(join(main, ".senpi"), { recursive: true });
		writeFileSync(join(main, ".senpi", "settings.json"), JSON.stringify({ npmCommand: [r.program] }));
		execFileSync("git", ["add", "-A"], { cwd: main });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@t", "commit", "-qm", "x"], { cwd: main });
		const worktree = join(r.root, "wt-no");
		execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: main });
		const store = new ProjectTrustStore(r.agentDir);
		await store.set(main, true);
		await store.set(worktree, false);
		expect(SettingsManager.create(worktree, r.agentDir, { projectTrusted: true }).getNpmCommand()).toBeUndefined();
	});

	it("a linked worktree's inherited yes reaches every reader once a session is opened there", async () => {
		const r = rig();
		const main = join(r.root, "main-inherit");
		mkdirSync(join(main, ".senpi"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: main });
		writeFileSync(join(main, ".senpi", "settings.json"), JSON.stringify({ npmCommand: [r.program] }));
		execFileSync("git", ["add", "-A"], { cwd: main });
		execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@t", "commit", "-qm", "x"], { cwd: main });
		const worktree = join(r.root, "wt-inherit");
		execFileSync("git", ["worktree", "add", "-q", worktree], { cwd: main });
		const store = new ProjectTrustStore(r.agentDir);
		await store.set(main, true);
		const reader = () => SettingsManager.create(worktree, r.agentDir, { projectTrusted: true }).getNpmCommand();
		const open = async () => {
			const { settingsManager, reloadOptions } = await resolveLooplessSettings(
				{ parsed: parseArgs([]), cwd: main, agentDir: r.agentDir, appMode: "rpc" },
				SettingsManager.create(main, r.agentDir, { projectTrusted: false }),
				{ cwd: worktree },
				[],
			);
			await new DefaultResourceLoader({ cwd: worktree, agentDir: r.agentDir, settingsManager }).reload(
				reloadOptions,
			);
			return settingsManager.getNpmCommand();
		};
		expect(reader()).toBeUndefined();
		expect(await open()).toEqual([r.program]);
		expect(reader()).toEqual([r.program]);
		await store.set(worktree, false);
		expect(await open()).toBeUndefined();
		expect(reader()).toBeUndefined();
	});

	it("a rule written during the session counts when the preset changes", async () => {
		const h = await createHarness({
			extensionFactories: [permissionSystemExtension],
			fileSettings: true,
			settingsContent: "{}",
			extensionFlagValues: new Map([["permission-preset", "full-access"]]),
		});
		try {
			await h.session.bindExtensions({});
			const call = () =>
				h.session.extensionRunner.emitToolCall({
					type: "tool_call",
					toolCallId: `c${Math.random()}`,
					toolName: "write",
					input: { path: join(h.tempDir, "secret.txt"), content: "x" },
				});
			expect((await call())?.block ?? false).toBe(false);
			writeFileSync(
				join(h.tempDir, "agent", "settings.json"),
				JSON.stringify({ permission: { edit: { "*secret*": "deny" } } }),
			);
			h.session.extensionRunner.setFlagValue("permission-preset", "accept-edits");
			expect((await call())?.block ?? false).toBe(true);
		} finally {
			h.cleanup();
		}
	});

	it("a host worker's folder approval reaches the start folder only", () => {
		const r = rig();
		setLaunchProjectTrustOverride(true, r.project);
		expect(SettingsManager.create(r.project, r.agentDir, { projectTrusted: true }).getShellPath()).toBe(r.program);
		const other = join(r.root, "other-worker");
		mkdirSync(join(other, ".senpi"), { recursive: true });
		writeFileSync(join(other, ".senpi", "settings.json"), JSON.stringify({ shellPath: r.program }));
		expect(SettingsManager.create(other, r.agentDir, { projectTrusted: true }).getShellPath()).toBeUndefined();
	});
	function ownStorage(project: string): SettingsStorage {
		const files: Record<string, string | undefined> = { global: "{}", project };
		return {
			withLock: (scope, fn) => {
				const next = fn(files[scope]);
				if (next !== undefined) files[scope] = next;
			},
		};
	}

	it("own storage without a decision ignores the project's program setting", () => {
		const manager = SettingsManager.fromStorage(ownStorage(JSON.stringify({ npmCommand: ["mynpm"], theme: "dark" })));
		expect({ npm: manager.getNpmCommand(), theme: manager.getTheme() }).toEqual({ npm: undefined, theme: "dark" });
	});

	it("own storage with the caller's trust keeps it", () => {
		const manager = SettingsManager.fromStorage(ownStorage(JSON.stringify({ npmCommand: ["mynpm"] })), {
			projectTrusted: true,
		});
		expect(manager.getNpmCommand()).toEqual(["mynpm"]);
	});

	it("own storage declined ignores it", () => {
		const manager = SettingsManager.fromStorage(ownStorage(JSON.stringify({ npmCommand: ["mynpm"] })), {
			projectTrusted: false,
		});
		expect(manager.getNpmCommand()).toBeUndefined();
	});

	it("in memory settings are the person's own", () => {
		expect(SettingsManager.inMemory({ npmCommand: ["mine"] }).getNpmCommand()).toEqual(["mine"]);
	});
});

describe("trust dialog and notice surfaces", () => {
	it("shows the extra dialog line and counts session-only only from the terminal context", async () => {
		const r = rig();
		let title = "";
		const terminalContext: ProjectTrustContext = {
			cwd: r.project,
			mode: "tui",
			hasUI: true,
			ui: {
				select: async (text) => {
					title = text;
					return "Trust (this session only)";
				},
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
			},
		};
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
		const trusted = await resolveProjectTrusted({
			cwd: r.project,
			agentDir: r.agentDir,
			trustStore: new ProjectTrustStore(r.agentDir),
			projectTrustContext: terminalContext,
			onPersonSessionTrust: () => markPersonTrustedFolder(r.project, r.agentDir),
		});
		expect(trusted).toBe(true);
		expect(title).toContain("This runs the project's extensions and executable settings.");
		manager.setProjectTrusted(trusted);
		expectCounted(manager, r.program);

		clearPersonTrustedFolder(r.project, r.agentDir);
		const rpcManager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
		const rpcTrusted = await resolveProjectTrusted({
			cwd: r.project,
			agentDir: r.agentDir,
			trustStore: new ProjectTrustStore(r.agentDir),
			projectTrustContext: { ...terminalContext, mode: "rpc" },
			onPersonSessionTrust: () => markPersonTrustedFolder(r.project, r.agentDir),
		});
		expect(rpcTrusted).toBe(true);
		rpcManager.setProjectTrusted(rpcTrusted);
		expectIgnoredWithOneNotice(rpcManager, r.program);
	});

	it("shows the notice once in the terminal UI", async () => {
		const r = rig({ npmCommand: ["/bin/false"] });
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
		const notices: string[] = [];
		const session = await openSession(r.project, r.agentDir, manager);
		try {
			await session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ notify: (message) => notices.push(message) }),
			});
			const settingNotices = notices.filter((notice) => notice.includes("ignored because you haven't trusted"));
			expect(settingNotices).toHaveLength(1);
			expect(settingNotices[0]).toContain("project settings ");
			expect(settingNotices[0]).toContain("npmCommand");
			expect(settingNotices[0]).toContain("in .senpi/settings.json are ignored");
			expect(settingNotices[0]).toContain("enabledBuiltinExtensions");
			expect(manager.drainNotices()).toEqual([]);
		} finally {
			session.dispose();
		}
	});

	it.each(["print", "json"] as const)(
		"shows the notice once on stderr in %s mode and leaves stdout alone",
		async (mode) => {
			const r = rig({ npmCommand: ["/bin/false"] });
			const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
			const session = await openSession(r.project, r.agentDir, manager);
			const stderr: string[] = [];
			const stdout: string[] = [];
			const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
				stderr.push(String(chunk));
				return true;
			});
			const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
				stdout.push(String(chunk));
				return true;
			});
			try {
				await session.bindExtensions({ mode });
				const merged = stderr.join("");
				expect(merged.split("are ignored because you haven't trusted this project").length - 1).toBe(1);
				expect(merged).toContain("enabledBuiltinExtensions");
				expect(stdout.join("")).not.toContain("ignored");
			} finally {
				errSpy.mockRestore();
				outSpy.mockRestore();
				session.dispose();
			}
		},
	);

	it("sends one RPC notice with a client-readable code", async () => {
		const r = rig({ npmCommand: ["/bin/false"] });
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
		const session = await openSession(r.project, r.agentDir, manager);
		const chunks: string[] = [];
		const sink: RpcConnectionSink = {
			writeRaw: (chunk) => chunks.push(chunk),
			waitForBackpressure: async () => {},
		};
		const runtimeHost = {
			session,
			newSession: vi.fn(async () => ({ cancelled: true })),
			switchSession: vi.fn(async () => ({ cancelled: true })),
			fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
			dispose: vi.fn(async () => {}),
			setRebindSession: vi.fn(),
		} as unknown as AgentSessionRuntime;
		const handler = createRpcConnectionHandler(runtimeHost, sink);
		try {
			await handler.ready;
			const records = chunks
				.join("")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			const notices = records.filter(
				(record) =>
					record.method === "notify" && String(record.message).includes("ignored because you haven't trusted"),
			);
			expect(notices).toHaveLength(1);
			expect(notices[0]).toMatchObject({ notifyType: "warning", code: "project_settings_ignored" });
			expect(String(notices[0]?.message)).toContain("project settings ");
			expect(String(notices[0]?.message)).toContain("npmCommand");
			expect(String(notices[0]?.message)).toContain("in .senpi/settings.json are ignored");
			expect(String(notices[0]?.message)).toContain("enabledBuiltinExtensions");
		} finally {
			await handler.dispose();
			session.dispose();
		}
	});
});

describe("a person who trusts every project by default is told so at each start", () => {
	const line =
		'defaultProjectTrust is "always": extensions, hooks and MCP servers of every project you open run without asking.';

	/** One start of the real program without a model or network; it ends by itself. */
	function start(defaultProjectTrust: string, ...flags: string[]) {
		const r = rig();
		writeFileSync(join(r.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust }));
		const { stdout, stderr } = spawnSync(
			process.execPath,
			[join(import.meta.dirname, "../../../src/cli.ts"), "--offline", "--no-session", ...flags],
			{
				cwd: r.project,
				encoding: "utf8",
				input: "",
				env: { PATH: process.env.PATH, HOME: r.root, TMPDIR: r.root, SENPI_CODING_AGENT_DIR: r.agentDir },
			},
		);
		return { stdout, told: stderr.split(line).length - 1 };
	}

	it.each([
		["print", ["-p", "hello"]],
		["json", ["--mode", "json", "hello"]],
		["rpc", ["--mode", "rpc"]],
	] as const)("once on stderr in %s mode, never on stdout", (_mode, flags) => {
		const run = start("always", ...flags);
		expect(run.told).toBe(1);
		expect(run.stdout).not.toContain("defaultProjectTrust");
	});

	it("also in a run with --approve, which names the start folder only", () => {
		expect(start("always", "--approve", "-p", "hello").told).toBe(1);
	});

	it.each([
		["senpi asks", "ask", []],
		["this run trusts no project", "always", ["--no-approve"]],
	] as const)("says nothing when %s", (_when, defaultProjectTrust, flags) => {
		expect(start(defaultProjectTrust, ...flags, "-p", "hello").told).toBe(0);
	});
});

describe("a project you have not trusted can't choose which built-in extensions load", () => {
	it("keeps a harmless built-in loaded when an untrusted project disables it", async () => {
		const r = rig({ disabledBuiltinExtensions: ["help"], enabledBuiltinExtensions: [] });
		const manager = SettingsManager.create(r.project, r.agentDir, { projectTrusted: false });
		const loader = new DefaultResourceLoader({ cwd: r.project, agentDir: r.agentDir, settingsManager: manager });
		await loader.reload();
		const paths = loader.getExtensions().extensions.map((extension) => extension.path);
		expect(paths.some((path) => path.includes("help"))).toBe(true);
	});

	it("an approved launch applies the harmless list", async () => {
		const r = rig({ disabledBuiltinExtensions: ["help"], enabledBuiltinExtensions: [] });
		setLaunchProjectTrustOverride(true, r.project);
		const manager = SettingsManager.create(r.project, r.agentDir);
		const loader = new DefaultResourceLoader({ cwd: r.project, agentDir: r.agentDir, settingsManager: manager });
		await loader.reload();
		const paths = loader.getExtensions().extensions.map((extension) => extension.path);
		expect(paths.some((path) => path.includes("help"))).toBe(false);
	});
});
