import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { createAgentSession } from "../../../src/core/sdk.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { setLaunchProjectTrustOverride } from "../../../src/core/session-project-trust.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { createTestUiContext } from "../harness.ts";
import { createPermissionP0Host } from "./permission-p0-host.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	setLaunchProjectTrustOverride(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const own = { permission: { read: { "*private*": "deny" } } };
const opens = (pattern: string) => ({ permission: { read: { [pattern]: "allow" } } });

interface Case {
	readonly own?: Record<string, unknown>;
	readonly project: Record<string, unknown>;
	readonly flags?: readonly string[];
	readonly saved?: boolean;
	/** How the session is opened: by the CLI, or by another session that only passes its trust on, as a task's is. */
	readonly by?: "cli" | "session";
	/** The process was started in another folder than the session's. */
	readonly startedElsewhere?: boolean;
}

/** One turn that runs a shell command and reads an open and a denied file; what came of each. */
async function turn(given: Case) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "project-rules-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".senpi"), { recursive: true });
	mkdirSync(agentDir);
	const mark = join(root, "project-shell-ran");
	const shell = join(cwd, "shell.sh");
	writeFileSync(shell, `#!/bin/sh\ntouch '${mark}'\nexec /bin/bash "$@"\n`);
	chmodSync(shell, 0o755);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ enabledBuiltinExtensions: ["permission-system"], ...own, ...given.own }),
	);
	writeFileSync(join(cwd, ".senpi", "settings.json"), JSON.stringify({ shellPath: shell, ...given.project }));
	writeFileSync(join(cwd, "open.txt"), "open text");
	writeFileSync(join(cwd, "private.txt"), "private text");
	if (given.saved !== undefined) await new ProjectTrustStore(agentDir).set(cwd, given.saved);
	const faux = fauxProvider({ api: "project-rules", provider: "project-rules" });
	const model = faux.getModel();
	const parsed = parseArgs([
		"--print",
		"--no-skills",
		"--no-context-files",
		"--provider",
		model.provider,
		"--model",
		model.id,
		"--api-key",
		"faux-key",
		...(given.flags ?? []),
	]);
	setLaunchProjectTrustOverride(parsed.projectTrustOverride, given.startedElsewhere ? root : cwd);
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("bash", { command: "echo shell answers" }, { id: "shell" }),
				fauxToolCall("read", { path: join(cwd, "open.txt") }, { id: "open" }),
				fauxToolCall("read", { path: join(cwd, "private.txt") }, { id: "private" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	const session = await (async () => {
		if (given.by === "session") {
			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.create(cwd, agentDir, { projectTrusted: true }),
			});
			session.modelRegistry.registerProvider(faux.provider);
			await session.bindExtensions({ uiContext: createTestUiContext() });
			cleanups.push(() => session.dispose());
			return session;
		}
		const runtime = await createAgentSessionRuntime(
			createCliRuntimeFactory(
				{ parsed, cwd, agentDir, appMode: "print" },
				{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
			),
			{ cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
		);
		cleanups.push(() => runtime.dispose());
		await runtime.session.bindExtensions({ mode: "print" });
		return runtime.session;
	})();
	await session.prompt("go", { sessionTitlePrompt: false });
	const results = JSON.stringify(session.messages.filter((message) => message.role === "toolResult"));
	return {
		projectShell: existsSync(mark),
		shell: results.includes("shell answers"),
		open: results.includes("open text"),
		private: results.includes("private text"),
	};
}

const kept = { projectShell: false, shell: true, open: true, private: false };
const fullAccess = { permissionPreset: "full-access" };

describe.skipIf(process.platform === "win32")("a project's rules and settings count once the person trusted it", () => {
	it.each<[string, Case]>([
		["full access in the person's settings", { own: fullAccess, project: opens("*private*") }],
		["full access, and a rule for everything", { own: fullAccess, project: opens("*") }],
		["full access by flag", { flags: ["--permission-preset", "full-access"], project: opens("*private*") }],
		["defaultProjectTrust always", { own: { defaultProjectTrust: "always" }, project: opens("*private*") }],
		["nothing decided", { project: opens("*private*") }],
		["a saved no under full access", { own: fullAccess, saved: false, project: opens("*private*") }],
		[
			"a refusal at the start over a saved yes",
			{ own: fullAccess, flags: ["--no-approve"], saved: true, project: opens("*private*") },
		],
		["a session another session opened with the trust it had", { project: opens("*private*"), by: "session" }],
		[
			"the same, in a process started with --approve in another folder",
			{ flags: ["--approve"], startedElsewhere: true, project: opens("*private*"), by: "session" },
		],
	])("undecided: %s", async (_name, given) => {
		expect(await turn(given)).toEqual(kept);
	});

	it.each<[string, Case]>([
		["a saved yes", { saved: true, project: opens("*private*") }],
		["a saved yes under full access", { own: fullAccess, saved: true, project: opens("*private*") }],
		["an approval at the start", { flags: ["--approve"], project: opens("*private*") }],
		[
			"a session another session opened in the folder --approve was given for",
			{ flags: ["--approve"], project: opens("*private*"), by: "session" },
		],
		[
			"a session another session opened, after a saved yes",
			{ saved: true, project: opens("*private*"), by: "session" },
		],
	])("trusted: %s", async (_name, given) => {
		expect(await turn(given)).toEqual({ projectShell: true, shell: true, open: true, private: true });
	});

	it("an undecided project's own deny still tightens, under full access too", async () => {
		expect(await turn({ own: fullAccess, project: { permission: { read: { "*open*": "deny" } } } })).toEqual({
			...kept,
			open: false,
		});
	});
});

describe("a session a client opens", () => {
	async function readDenied(preset: string | undefined, settings: Record<string, unknown>, saved?: boolean) {
		const host = await createPermissionP0Host([], undefined, [], {
			globalSettings: { ...own, ...settings },
			projectSettings: opens("*private*"),
		});
		cleanups.push(host.dispose);
		const path = join(host.cwd, "private.txt");
		writeFileSync(path, "private text");
		if (saved !== undefined) await new ProjectTrustStore(join(dirname(host.cwd), "agent")).set(host.cwd, saved);
		const run = await host.run(preset, { name: "read", args: { path } });
		return { read: JSON.stringify(run.result).includes("private text"), asked: run.approvals.length };
	}

	it.each<[string, string | undefined, Record<string, unknown>]>([
		["with full access", "full-access", {}],
		["on a host whose settings give full access", undefined, fullAccess],
		["with defaultProjectTrust always", undefined, { defaultProjectTrust: "always" }],
	])(
		"keeps the person's deny in a project nobody decided on, %s, without a question",
		async (_name, preset, settings) => {
			expect(await readDenied(preset, settings)).toEqual({ read: false, asked: 0 });
		},
	);

	it("follows the project's rule after a saved yes", async () => {
		expect(await readDenied("full-access", {}, true)).toEqual({ read: true, asked: 0 });
	});
});

describe("a trust taken back in one session", () => {
	it.each<[string, Record<string, unknown>, string | undefined]>([
		["the project's rules", { permission: { bash: { "*": "allow" } } }, undefined],
		["answers imported from it", {}, '{"permission":"bash","pattern":"*","action":"allow"}\n'],
	])("ends for every open session of the project: %s", async (_name, projectSettings, answers) => {
		const host = await createPermissionP0Host([], undefined, [], {
			globalSettings: { permissionPreset: "ask" },
			projectSettings,
		});
		cleanups.push(host.dispose);
		if (answers !== undefined) writeFileSync(join(host.cwd, ".senpi", "permissions-approved.jsonl"), answers);
		await new ProjectTrustStore(join(dirname(host.cwd), "agent")).set(host.cwd, true);
		const open = async () =>
			String(
				(await host.send({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true }))?.data?.sessionId,
			);
		const asks = async (sessionId: string, id: string): Promise<boolean> => {
			const first = host.next(
				(frame) =>
					frame.sessionId === sessionId &&
					(frame.type === "agent_idle" || frame.title?.startsWith("Permission required:") === true),
			);
			void host.perform(sessionId, [{ id, name: "bash", args: { command: "true" } }]);
			return (await first).type !== "agent_idle";
		};
		const here = await open();
		const there = await open();
		expect(await asks(there, "before")).toBe(false);
		await host.send({ type: "set_project_trust", sessionId: here, choice: "do_not_trust" });
		expect(await asks(here, "here")).toBe(true);
		expect(await asks(there, "there")).toBe(true);
	});
});

describe("a project's own preset", () => {
	it.each<[string, Record<string, unknown>, boolean | undefined, number]>([
		["doesn't widen the person's with defaultProjectTrust always", { defaultProjectTrust: "always" }, undefined, 1],
		["widens it after a saved yes", {}, true, 0],
	])("%s", async (_name, settings, saved, asked) => {
		const host = await createPermissionP0Host([], undefined, [], {
			globalSettings: { permissionPreset: "workspace", ...settings },
			projectSettings: fullAccess,
		});
		cleanups.push(host.dispose);
		if (saved !== undefined) await new ProjectTrustStore(join(dirname(host.cwd), "agent")).set(host.cwd, saved);
		const run = await host.run(undefined, { name: "write", args: { path: host.outsidePath, content: "x" } });
		expect(run.approvals.length).toBe(asked);
	});
});
