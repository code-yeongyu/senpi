/**
 * senpi#10048: what is saved for a project decides for every open session and every reader of its settings, from the
 * moment it is saved, whoever saved it. Only `--approve` stands over a saved no; `--no-approve` holds for everything.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { fauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import { loadCursorCliOauthProviderSettingsFromDisk } from "../../../src/core/extensions/builtin/cursor-cli-oauth/settings.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { resolvePermissionPreset } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import { executableSettingPathsIn } from "../../../src/core/project-executable-settings.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	clearPersonTrustedFolder,
	markPersonTrustedFolder,
	setLaunchProjectTrustOverride,
} from "../../../src/core/session-project-trust.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createHostCore } from "../../../src/modes/rpc/multi-session-host.ts";
import { listRememberedPermissions } from "../../../src/modes/rpc/remembered-permissions.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { reservationStep } from "../rpc-worker-reservation-support.ts";

type WireRecord = Record<string, unknown>;
type Saved = true | false | null;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	setLaunchProjectTrustOverride(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

/** A project that names programs, a preset and earlier approvals; `worktree` puts it into a linked git worktree. */
function rig(worktree = false) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "trust-saved-")));
	const agentDir = join(root, "agent");
	const main = join(root, "projects", "repo");
	const cwd = worktree ? join(root, "workspaces", "wt") : main;
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(main, { recursive: true });
	const folders = [cwd];
	const linkWorktree = (name: string): string => {
		const folder = join(root, "workspaces", name);
		const admin = join(main, ".git", "worktrees", name);
		mkdirSync(folder, { recursive: true });
		mkdirSync(admin, { recursive: true });
		writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
		writeFileSync(join(admin, "HEAD"), `ref: refs/heads/${name}\n`);
		writeFileSync(join(admin, "commondir"), "../..\n");
		writeFileSync(join(admin, "gitdir"), `${join(folder, ".git")}\n`);
		writeFileSync(join(folder, ".git"), `gitdir: ${admin}\n`);
		folders.push(folder);
		return folder;
	};
	const fillProject = (folder: string): void => {
		mkdirSync(join(folder, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(
			join(folder, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({
				permissionPreset: "workspace",
				npmCommand: [join(root, "program")],
				enabledBuiltinExtensions: ["permission-system", "help"],
				cursorCliOauthProvider: { enabled: true, executablePath: join(root, "program") },
			}),
		);
		writeFileSync(
			join(folder, CONFIG_DIR_NAME, "permissions-approved.jsonl"),
			`${JSON.stringify({ permission: "bash", pattern: "*", action: "allow" })}\n`,
		);
	};
	if (worktree) linkWorktree("wt");
	fillProject(cwd);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "faux", defaultModel: "faux-1", permissionPreset: "ask" }),
	);
	for (const name of ["SENPI_CODING_AGENT_DIR", "OMO_CODING_AGENT_DIR"]) vi.stubEnv(name, agentDir);
	cleanups.push(() => {
		for (const folder of folders) clearPersonTrustedFolder(folder, agentDir);
		rmSync(root, { recursive: true, force: true });
	});
	return { root, agentDir, main, cwd, linkWorktree, fillProject, store: new ProjectTrustStore(agentDir) };
}

type Rig = ReturnType<typeof rig>;

/** What another senpi process does: the store's file changes, and nothing in this process is told. */
function savedByAnotherProcess(r: Rig, folder: string, saved: Saved, others: Record<string, Saved> = {}): void {
	const script = "require('node:fs').writeFileSync(process.argv[1], process.argv[2])";
	const text = JSON.stringify({ ...others, [folder]: saved });
	execFileSync(process.execPath, ["-e", script, join(r.agentDir, "trust.json"), text]);
}

/** What the readers outside a session's own trust make of the project now. */
async function readersOf(r: Rig, folder = r.cwd) {
	const keys = (options?: { projectTrusted: boolean }) =>
		executableSettingPathsIn(SettingsManager.create(folder, r.agentDir, options).getProjectSettings()).length > 0;
	return {
		undecided: keys(),
		givenTrust: keys({ projectTrusted: true }),
		providerProgram: loadCursorCliOauthProviderSettingsFromDisk(folder, true).executablePath !== undefined,
		approvals: (await listRememberedPermissions(r.agentDir, folder)).length,
	};
}

const none = { undecided: false, givenTrust: false, providerProgram: false, approvals: 0 };
const all = { undecided: true, givenTrust: true, providerProgram: true, approvals: 1 };

async function host(r: Rig) {
	for (const name of ["OMO_RPC_SOCKET_PATH", "OMO_RPC_SOCKET", "SENPI_RPC_SOCKET", "PI_RPC_SOCKET"])
		vi.stubEnv(name, undefined);
	const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: false, contextWindow: 128_000 }] });
	const writer = new SessionEventWriter(() => {});
	const answers = new Map<string, (record: WireRecord) => void>();
	writer.registerConnection("client", {
		writeRaw: (line) => {
			const record: WireRecord = JSON.parse(line);
			if (record.type === "response" && typeof record.id === "string") answers.get(record.id)?.(record);
		},
		waitForBackpressure: async () => {},
	});
	const parsed = parseArgs(["--mode", "rpc", "--multi-session", "--no-extensions", "--no-context-files"]);
	const core = createHostCore(
		{
			agentDir: r.agentDir,
			cwd: r.cwd,
			createRuntime: createCliRuntimeFactory(
				{ parsed, cwd: r.cwd, agentDir: r.agentDir, appMode: "rpc" },
				{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
			),
		},
		writer,
		[],
	);
	cleanups.push(async () => {
		await core.router.dispose();
		writer.unregisterConnection("client");
	});
	let serial = 0;
	const send = async (command: WireRecord): Promise<WireRecord> => {
		const id = `request-${++serial}`;
		const answer = Promise.withResolvers<WireRecord>();
		answers.set(id, answer.resolve);
		await writer.withConnection("client", () => core.handle(JSON.stringify({ ...command, id })));
		return answer.promise;
	};
	const dataOf = async (command: WireRecord) => {
		const answer = await send(command);
		if (typeof answer.data !== "object" || answer.data === null) throw new Error(JSON.stringify(answer));
		return answer.data;
	};
	const open = async (cwd = r.cwd): Promise<string> => {
		const data = await dataOf({ type: "open_session", cwd });
		if (!("sessionId" in data) || typeof data.sessionId !== "string") throw new Error("no session");
		return data.sessionId;
	};
	return {
		send,
		open,
		/** The project's own preset shows only while the person's trust in the project holds. */
		async preset(sessionId: string): Promise<unknown> {
			const data = await dataOf({ type: "get_state", sessionId });
			return "permissionPreset" in data ? data.permissionPreset : undefined;
		},
		/** A command that uses project content looks at the store first, as each turn does. */
		async lookAgain(sessionId: string): Promise<void> {
			await send({ type: "set_project_setting", sessionId, key: "steeringMode", value: "all" });
		},
	};
}

/** Opens the project in the terminal screen; `press` sends keys and waits for the text they bring up. */
async function terminalScreen(r: Rig) {
	initTheme("dark");
	const faux = fauxProvider({ models: [{ id: "faux-1", reasoning: false, contextWindow: 128_000 }] });
	const parsed = parseArgs(["--no-extensions", "--no-skills", "--no-context-files"]);
	const runtime = await createAgentSessionRuntime(
		createCliRuntimeFactory(
			{ parsed, cwd: r.cwd, agentDir: r.agentDir, appMode: "interactive" },
			{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
		),
		{ cwd: r.cwd, agentDir: r.agentDir, sessionManager: SessionManager.inMemory(r.cwd) },
	);
	const terminal = new VirtualTerminal(180, 40);
	let awaited: { readonly text: string; readonly seen: () => void } | undefined;
	const write = terminal.write.bind(terminal);
	vi.spyOn(terminal, "write").mockImplementation((data) => {
		write(data);
		if (awaited !== undefined && stripVTControlCharacters(data).includes(awaited.text)) awaited.seen();
	});
	const mode = new InteractiveMode(runtime, { terminal, initialThemeSetting: "dark" });
	cleanups.push(async () => {
		mode.stop();
		await runtime.dispose();
	});
	await mode.init();
	return {
		async press(keys: readonly string[], brings: string): Promise<void> {
			const seen = Promise.withResolvers<void>();
			awaited = { text: brings, seen: seen.resolve };
			for (const key of keys) terminal.sendInput(key);
			await reservationStep(`"${brings}" on the screen`, seen.promise);
		},
	};
}

describe.each([
	["in the project's folder", false],
	["in a linked worktree that inherits the trust", true],
] as const)("a decision against a project, %s", (_where, worktree) => {
	it.each(["no_inherit", "do_not_trust"] as const)(
		"`%s` holds at once for every open session and every reader",
		async (choice) => {
			const r = rig(worktree);
			await r.store.set(r.main, true);
			const h = await host(r);
			const [first, second] = [await h.open(), await h.open()];
			expect([await h.preset(first), await h.preset(second)]).toEqual(["workspace", "workspace"]);
			expect(await h.send({ type: "set_project_trust", sessionId: first, choice })).toMatchObject({ success: true });
			expect([await h.preset(first), await h.preset(second)]).toEqual(["ask", "ask"]);
			expect(await readersOf(r)).toEqual(none);
		},
	);

	it.each([
		["no_inherit", null],
		["do_not_trust", false],
	] as const)("`%s` saved by another process holds in an open session from its next look", async (_choice, saved) => {
		const r = rig(worktree);
		await r.store.set(r.main, true);
		const h = await host(r);
		const session = await h.open();
		expect(await h.preset(session)).toBe("workspace");
		savedByAnotherProcess(r, r.cwd, saved);
		await h.lookAgain(session);
		expect(await h.preset(session)).toBe("ask");
		expect(await readersOf(r)).toEqual(none);
	});
});

describe.each([
	["no_inherit", null],
	["do_not_trust", false],
] as const)("`%s` for the main checkout of linked worktrees", (choice, saved) => {
	/** Two worktrees and the main checkout, each with an open session; `own` is saved for the first worktree itself. */
	async function opened(own?: true) {
		const r = rig(true);
		const second = r.linkWorktree("second");
		for (const folder of [r.main, second]) r.fillProject(folder);
		await r.store.set(r.main, true);
		if (own !== undefined) await r.store.set(r.cwd, own);
		const h = await host(r);
		const sessions = { main: await h.open(r.main), first: await h.open(), second: await h.open(second) };
		/** The presets the two worktrees' sessions go by from their next use of project content on. */
		const nextPresets = async () => {
			for (const session of [sessions.first, sessions.second]) await h.lookAgain(session);
			return [await h.preset(sessions.first), await h.preset(sessions.second)];
		};
		expect([await h.preset(sessions.first), await h.preset(sessions.second)]).toEqual(["workspace", "workspace"]);
		const decide = async (choice: string) =>
			expect(await h.send({ type: "set_project_trust", sessionId: sessions.main, choice })).toMatchObject({
				success: true,
			});
		return { r, h, second, sessions, nextPresets, decide };
	}

	it("holds in every worktree that inherits it, for readers at once and for sessions from their next use", async () => {
		const { r, second, nextPresets, decide } = await opened();
		await decide(choice);
		expect([await readersOf(r), await readersOf(r, second)]).toEqual([none, none]);
		expect(await nextPresets()).toEqual(["ask", "ask"]);
	});

	it("saved by another process, holds there from the next look", async () => {
		const { r, second, nextPresets } = await opened();
		savedByAnotherProcess(r, r.main, saved);
		expect(await nextPresets()).toEqual(["ask", "ask"]);
		expect([await readersOf(r), await readersOf(r, second)]).toEqual([none, none]);
	});

	it("leaves a worktree with a decision of its own as it is", async () => {
		const { r, second, nextPresets, decide } = await opened(true);
		await decide(choice);
		expect(await nextPresets()).toEqual(["workspace", "ask"]);
		savedByAnotherProcess(r, r.main, saved, { [r.cwd]: true });
		expect(await nextPresets()).toEqual(["workspace", "ask"]);
		expect([await readersOf(r), await readersOf(r, second)]).toEqual([all, none]);
	});

	it("leaves a worktree that got its own trust while its session was open as it is", async () => {
		const { r, h, sessions, nextPresets, decide } = await opened();
		expect(await h.send({ type: "set_project_trust", sessionId: sessions.first, choice: "trust" })).toMatchObject({
			success: true,
		});
		await decide(choice);
		expect(await nextPresets()).toEqual(["workspace", "ask"]);
		expect(await readersOf(r)).toEqual(all);
	});

	it("holds for a reader given the trust when the project names no program, and not over a decision of its own", async () => {
		const { r, second, decide } = await opened(true);
		const presetFor = (folder: string) => {
			writeFileSync(
				join(folder, CONFIG_DIR_NAME, "settings.json"),
				JSON.stringify({ permissionPreset: "workspace" }),
			);
			return resolvePermissionPreset(SettingsManager.create(folder, r.agentDir, { projectTrusted: true }));
		};
		expect([presetFor(r.cwd), presetFor(second)]).toEqual(["workspace", "workspace"]);
		await decide(choice);
		expect([presetFor(r.cwd), presetFor(second)]).toEqual(["workspace", "ask"]);
	});

	it("ends with a trust given again there, for readers and for sessions opened from then on", async () => {
		const { r, h, decide } = await opened();
		await decide(choice);
		await decide("trust");
		expect(await readersOf(r)).toEqual(all);
		expect(await h.preset(await h.open())).toBe("workspace");
	});
});

it.each(["no_inherit", "do_not_trust"] as const)("a trust given again after `%s` counts at once", async (choice) => {
	const r = rig();
	await r.store.set(r.cwd, true);
	const h = await host(r);
	const session = await h.open();
	await h.send({ type: "set_project_trust", sessionId: session, choice });
	expect(await h.preset(session)).toBe("ask");
	await h.send({ type: "set_project_trust", sessionId: session, choice: "trust" });
	expect(await h.preset(session)).toBe("workspace");
	expect(await readersOf(r)).toEqual(all);
});

it('"Do not trust" chosen with `/trust` holds at once for every reader', async () => {
	const r = rig();
	await r.store.set(r.cwd, true);
	const screen = await terminalScreen(r);
	await screen.press(["/trust", "\r"], "Do not trust");
	await screen.press(["\x1b[B", "\x1b[B", "\r"], "Saved trust decision: untrusted");
	const givenTrust = SettingsManager.create(r.cwd, r.agentDir, { projectTrusted: true });
	expect(executableSettingPathsIn(givenTrust.getProjectSettings())).toEqual([]);
	expect(await readersOf(r)).toEqual(none);
});

describe("what is saved for a project decides for readers outside a session", () => {
	it.each([
		["no_inherit for the folder", (r: Rig) => r.cwd, null],
		['"Do not trust" for the folder', (r: Rig) => r.cwd, false],
		['"Do not trust" for the folder above', (r: Rig) => dirname(r.cwd), false],
	] as const)("%s, saved by another process, decides here as well", async (_name, folder, saved) => {
		const r = rig();
		markPersonTrustedFolder(r.cwd, r.agentDir);
		savedByAnotherProcess(r, folder(r), saved);
		const { undecided, providerProgram, approvals } = await readersOf(r);
		expect({ undecided, providerProgram, approvals }).toEqual({
			undecided: false,
			providerProgram: false,
			approvals: 0,
		});
	});

	it("`--no-approve` holds over a saved yes, and `--approve` for this folder over a saved no", async () => {
		const r = rig();
		await r.store.set(r.cwd, true);
		expect(await readersOf(r)).toEqual(all);
		setLaunchProjectTrustOverride(false, r.cwd);
		expect(await readersOf(r)).toEqual(none);
		expect(SettingsManager.create(r.cwd, r.agentDir).isProjectTrusted()).toBe(false);
		await r.store.set(r.cwd, false);
		setLaunchProjectTrustOverride(true, r.cwd);
		expect(await readersOf(r)).toEqual(all);
	});
});
