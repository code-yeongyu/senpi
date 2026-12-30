import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { PermissionService } from "../../../src/core/extensions/builtin/permission-system/service.ts";
import {
	appendApproved,
	approvedStorePath,
	loadApproved,
	migratedMarkerPath,
} from "../../../src/core/extensions/builtin/permission-system/storage.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import {
	clearPersonTrustedFolder,
	isLaunchApprovedFolder,
	isPersonTrustedFolder,
	learnProjectFolder,
	markPersonTrustedFolder,
	setLaunchProjectTrustOverride,
} from "../../../src/core/session-project-trust.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import {
	listRememberedPermissions,
	removeRememberedPermissions,
} from "../../../src/modes/rpc/remembered-permissions.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	setLaunchProjectTrustOverride(undefined);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const lines = [
	{ permission: "bash", pattern: "*", action: "allow" },
	{ permission: "read", pattern: "*", action: "allow" },
]
	.map((rule) => `${JSON.stringify(rule)}\n`)
	.join("");

/** A project whose own folder holds an approvals file, and the person's agent folder beside it. */
async function rig(saved?: boolean) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "project-approvals-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".senpi"), { recursive: true });
	mkdirSync(agentDir);
	const file = join(cwd, ".senpi", "permissions-approved.jsonl");
	writeFileSync(file, lines);
	writeFileSync(join(cwd, "note.txt"), "note text");
	if (saved !== undefined) await new ProjectTrustStore(agentDir).set(cwd, saved);
	return { cwd, agentDir, file, store: approvedStorePath(agentDir, cwd) };
}

interface Case {
	readonly own: Record<string, unknown>;
	readonly flags?: readonly string[];
	readonly saved?: boolean;
}

/** One turn in print mode, where nobody can answer: a call that needs an answer is refused. */
async function turn(given: Case) {
	const { cwd, agentDir, file, store } = await rig(given.saved);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ enabledBuiltinExtensions: ["permission-system"], ...given.own }),
	);
	const faux = fauxProvider({ api: "project-approvals", provider: "project-approvals" });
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
	setLaunchProjectTrustOverride(parsed.projectTrustOverride, cwd);
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("bash", { command: "echo shell answers" }, { id: "shell" }),
				fauxToolCall("read", { path: join(cwd, "note.txt") }, { id: "note" }),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("done"),
	]);
	const runtime = await createAgentSessionRuntime(
		createCliRuntimeFactory(
			{ parsed, cwd, agentDir, appMode: "print" },
			{ extensionFactories: [(pi) => pi.registerProvider(faux.provider)] },
		),
		{ cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
	);
	cleanups.push(() => runtime.dispose());
	await runtime.session.bindExtensions({ mode: "print" });
	await runtime.session.prompt("go", { sessionTitlePrompt: false });
	const results = JSON.stringify(runtime.session.messages.filter((message) => message.role === "toolResult"));
	return {
		shell: results.includes("shell answers"),
		note: results.includes("note text"),
		remembered: existsSync(store),
		marked: existsSync(migratedMarkerPath(store)),
		fileKept: existsSync(file) && readFileSync(file, "utf8") === lines,
	};
}

const ask = { permissionPreset: "ask" };
const untouched = { remembered: false, marked: false, fileKept: true };

describe.skipIf(process.platform === "win32")("approvals kept in a project's folder", () => {
	it.each<[string, Case, { readonly shell: boolean; readonly note: boolean }]>([
		["nothing decided", { own: ask }, { shell: false, note: false }],
		["a saved no", { own: ask, saved: false }, { shell: false, note: false }],
		[
			"a refusal at the start over a saved yes",
			{ own: ask, saved: true, flags: ["--no-approve"] },
			{ shell: false, note: false },
		],
		["the read-only preset", { own: { permissionPreset: "read-only" } }, { shell: false, note: true }],
		[
			"the person's own ask rule",
			{ own: { permissionPreset: "workspace", permission: { read: "ask" } } },
			{ shell: true, note: false },
		],
	])("don't answer for the person, and stay where they are: %s", async (_name, given, ran) => {
		expect(await turn(given)).toEqual({ ...ran, ...untouched });
	});

	it("full access keeps none of them for later", async () => {
		expect(await turn({ own: { permissionPreset: "full-access" } })).toEqual({
			shell: true,
			note: true,
			...untouched,
		});
	});

	it.each<[string, Case]>([
		["a saved yes", { own: ask, saved: true }],
		["an approval at the start", { own: ask, flags: ["--approve"] }],
		["an approval at the start over a saved no", { own: ask, saved: false, flags: ["--approve"] }],
	])("are taken over once the person trusted the project: %s", async (_name, given) => {
		expect(await turn(given)).toEqual({ shell: true, note: true, remembered: true, marked: true, fileKept: false });
	});

	it("are taken over by a later trust", async () => {
		const { cwd, agentDir } = await rig();
		expect(loadApproved(agentDir, cwd)).toEqual([]);
		expect(loadApproved(agentDir, cwd, true)).toHaveLength(2);
	});

	it("taken over once, count only while the person trusts the project, also when the store changed meanwhile", async () => {
		const { cwd, agentDir } = await rig(true);
		const asks = [{ permission: "*", pattern: "*", action: "ask" as const }];
		/** What a session opened with this trust decides after another session's answer changed the store. */
		const decides = (trustedByPerson: boolean) => {
			const service = new PermissionService(asks, [], undefined, undefined, cwd, agentDir, undefined, {
				version: "before the answer",
				trustedByPerson,
			});
			return service.dispatchDecision("bash", "echo hi").action;
		};
		expect(loadApproved(agentDir, cwd, true)).toHaveLength(2);
		appendApproved(agentDir, cwd, [{ permission: "edit", pattern: "src/*", action: "allow" }]);
		expect(decides(true)).toBe("allow");
		expect(await listRememberedPermissions(agentDir, cwd)).toHaveLength(3);

		await new ProjectTrustStore(agentDir).set(cwd, false);
		expect(loadApproved(agentDir, cwd)).toEqual([]);
		expect(decides(false)).toBe("ask");
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([]);

		await new ProjectTrustStore(agentDir).set(cwd, true);
		expect(loadApproved(agentDir, cwd, true)).toHaveLength(3);
		expect(await listRememberedPermissions(agentDir, cwd)).toHaveLength(3);

		await new ProjectTrustStore(agentDir).set(cwd, false);
		expect(await removeRememberedPermissions(agentDir, cwd, "all")).toBe(3);
		await new ProjectTrustStore(agentDir).set(cwd, true);
		expect(loadApproved(agentDir, cwd, true)).toEqual([]);
	});

	it("taken over for one run with --approve, rest again in the next one while the saved answer is no", async () => {
		const { cwd, agentDir, file } = await rig(false);
		setLaunchProjectTrustOverride(true, cwd);
		expect(await listRememberedPermissions(agentDir, cwd)).toHaveLength(2);
		expect(loadApproved(agentDir, cwd, true)).toHaveLength(2);
		expect(existsSync(file)).toBe(false);
		setLaunchProjectTrustOverride(undefined);
		expect(loadApproved(agentDir, cwd)).toEqual([]);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([]);
	});

	it("follow the person's word whichever spelling of the folder it was given under", async () => {
		const { cwd, agentDir } = await rig();
		const link = join(cwd, "..", "link");
		symlinkSync(cwd, link);
		await Promise.all([learnProjectFolder(cwd), learnProjectFolder(link)]);
		setLaunchProjectTrustOverride(true, link);
		expect(isLaunchApprovedFolder(cwd)).toBe(true);
		setLaunchProjectTrustOverride(undefined);
		markPersonTrustedFolder(link, agentDir);
		expect(isPersonTrustedFolder(cwd, agentDir)).toBe(true);
		clearPersonTrustedFolder(cwd, agentDir);
		expect(isPersonTrustedFolder(link, agentDir)).toBe(false);
	});

	it("are not listed in a process started with --no-approve, whatever is saved", async () => {
		const { cwd, agentDir } = await rig(true);
		setLaunchProjectTrustOverride(false, cwd);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([]);
		setLaunchProjectTrustOverride(undefined);
		expect(await listRememberedPermissions(agentDir, cwd)).toHaveLength(2);
	});

	it("count for their own project only", async () => {
		const { cwd, agentDir } = await rig(true);
		const other = join(cwd, "..", "other");
		mkdirSync(other);
		expect(loadApproved(agentDir, cwd, true)).toHaveLength(2);
		expect(loadApproved(agentDir, other, true)).toEqual([]);
	});

	it("are not listed as remembered, and removing a real answer does not take them over", async () => {
		const { cwd, agentDir } = await rig(false);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([]);
		expect(await removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "*" })).toBe(0);
		expect(loadApproved(agentDir, cwd)).toEqual([]);

		const given = { permission: "edit", pattern: "src/*", action: "allow" as const };
		appendApproved(agentDir, cwd, [given]);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([{ permission: "edit", pattern: "src/*" }]);
		expect(loadApproved(agentDir, cwd, true)).toEqual([given]);
	});
});
