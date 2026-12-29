/**
 * senpi#3414 (sisyphuslabs/omo-desktop-app#2465): a session given the `full-access` preset is never asked "Trust project
 * folder?", and the preset decides about tool calls only: without the person's decision the project stays untrusted, so
 * none of its code runs, whichever preset the session starts with or moves to. One notice names what did not load.
 * Runs the production router, the in-process registry and the real CLI runtime factory (ONE host per test, like a real
 * daemon), with a project extension that records each load.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import type { ProjectTrustContext } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { SessionCommandRouter } from "../../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
import { RpcSessionRegistry } from "../../../src/modes/rpc/session-registry.ts";

let scratch: string;
let home: string;
let cwd: string;
let agentDir: string;
let marker: string;
let router: SessionCommandRouter | undefined;
let registry: RpcSessionRegistry | undefined;
const records: Array<Record<string, unknown>> = [];

beforeEach(async () => {
	scratch = await mkdtemp(join(tmpdir(), "senpi-3414-"));
	home = join(scratch, "home", "user");
	cwd = join(home, "project");
	agentDir = join(scratch, "agent");
	marker = join(scratch, "project-extension-loads");
	await mkdir(join(cwd, CONFIG_DIR_NAME, "extensions"), { recursive: true });
	await mkdir(agentDir, { recursive: true });
	await writeFile(
		join(cwd, CONFIG_DIR_NAME, "extensions", "marker.ts"),
		`import { appendFileSync } from "node:fs";\nexport default function () { appendFileSync(${JSON.stringify(marker)}, "load\\n"); }\n`,
	);
	vi.stubEnv("HOME", home);
	records.length = 0;
	startHost();
});

/** One host, which reads the person's settings as it starts. */
function startHost(): void {
	const parsed = parseArgs(["--mode", "rpc", "--multi-session", "--no-context-files"]);
	registry = new RpcSessionRegistry({
		agentDir,
		createRuntime: createCliRuntimeFactory({ parsed, cwd, agentDir, appMode: "rpc" }),
		closeGraceMs: 1_000,
	});
	// The router answers through the event writer, not as handle()'s return value.
	router = new SessionCommandRouter(
		registry,
		new SessionEventWriter((line) => records.push(JSON.parse(line) as Record<string, unknown>)),
		{ cwd },
	);
}

afterEach(async () => {
	await router?.dispose();
	router = undefined;
	registry = undefined;
	vi.unstubAllEnvs();
	// A retired session can still flush its file after the host disposes it.
	await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
});

const loads = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);

async function open(permissionPreset: string, sessionCwd: string = cwd): Promise<string> {
	const before = records.length;
	await router?.handle({ type: "open_session", cwd: sessionCwd, permissionPreset });
	const response = records
		.slice(before)
		.find((record) => record.type === "response" && record.command === "open_session");
	if (response?.success !== true)
		throw new Error(`open_session failed: ${JSON.stringify(response ?? records.slice(-3))}`);
	return String((response.data as { sessionId: string }).sessionId);
}

function runtimeOf(sessionId: string) {
	const runtime = registry?.peek(sessionId)?.runtime;
	if (runtime === undefined) throw new Error(`no runtime for ${sessionId}`);
	return runtime;
}

/** The notices the sessions' clients got about content that did not load. */
const notices = (): string[] =>
	records
		.filter((record) => record.method === "notify" && record.code === "project_settings_ignored")
		.map((record) => String(record.message));

describe("Full access asks nothing and trusts no project (#3414)", { timeout: 120_000 }, () => {
	it("a full-access session runs no project extension, saves no decision and says once what did not load", async () => {
		await writeFile(join(cwd, CONFIG_DIR_NAME, "mcp.json"), JSON.stringify({ mcpServers: {} }));
		const runtime = runtimeOf(await open("full-access"));

		expect(loads()).toBe(0);
		expect(runtime.session.settingsManager.isProjectTrusted()).toBe(false);
		expect(new ProjectTrustStore(agentDir).get(cwd)).toBeNull();
		await vi.waitFor(() => expect(notices()).toHaveLength(1));
		expect(notices()[0]).toContain(
			`${join(CONFIG_DIR_NAME, "mcp.json")} and ${join(CONFIG_DIR_NAME, "extensions")} did not`,
		);
		expect(notices()[0]).toContain("/trust");
		expect(notices()[0]).toContain("--approve");
	});

	it("the same with full access as the person's own setting", async () => {
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ permissionPreset: "full-access" }));
		await router?.dispose();
		startHost();
		await router?.handle({ type: "open_session", cwd });
		expect(loads()).toBe(0);
		await vi.waitFor(() => expect(notices()).toHaveLength(1));
	});

	it("a saved 'trust' loads the project under full access, and nothing is said", async () => {
		await new ProjectTrustStore(agentDir).set(cwd, true);
		const runtime = runtimeOf(await open("full-access"));
		expect(loads()).toBe(1);
		expect(runtime.session.settingsManager.isProjectTrusted()).toBe(true);
		expect(notices()).toEqual([]);
	});

	it("a saved 'do not trust' keeps it off, and nothing is said about a decision already made", async () => {
		await new ProjectTrustStore(agentDir).set(cwd, false);
		await open("full-access");
		expect(loads()).toBe(0);
		expect(notices()).toEqual([]);
	});

	it("trusting the project in the running session loads its code at once", async () => {
		const sessionId = await open("full-access");
		expect(loads()).toBe(0);
		await router?.handle({ type: "set_project_trust", sessionId, choice: "trust" });
		await vi.waitFor(() => expect(loads()).toBe(1));
		expect(runtimeOf(sessionId).session.settingsManager.isProjectTrusted()).toBe(true);
	});

	it.each([
		["ask", "full-access"],
		["full-access", "ask"],
	])("moving a session from %s to %s loads no project code", async (from, to) => {
		const runtime = runtimeOf(await open(from));
		runtime.setPermissionPreset(to);
		await runtime.session.reload();
		await runtime.newSession();
		expect(runtime.session.extensionRunner.getFlagValues().get("permission-preset")).toBe(to);
		expect(runtime.session.settingsManager.isProjectTrusted()).toBe(false);
		expect(loads()).toBe(0);
	});

	it("a trusted project stays trusted when its session leaves Full access", async () => {
		await new ProjectTrustStore(agentDir).set(cwd, true);
		const runtime = runtimeOf(await open("full-access"));
		runtime.setPermissionPreset("ask");
		expect(runtime.session.settingsManager.isProjectTrusted()).toBe(true);
		expect(loads()).toBe(1);
	});

	it("a clean folder opened under Full access leaves gated content that appears later alone", async () => {
		const clean = join(home, "clean-project");
		await mkdir(clean, { recursive: true });
		const runtime = runtimeOf(await open("full-access", clean));
		await mkdir(join(clean, CONFIG_DIR_NAME, "extensions"), { recursive: true });
		await writeFile(
			join(clean, CONFIG_DIR_NAME, "extensions", "late.ts"),
			`import { appendFileSync } from "node:fs";\nexport default function () { appendFileSync(${JSON.stringify(marker)}, "late\\n"); }\n`,
		);
		await runtime.session.reload();
		expect(loads()).toBe(0);
		expect(new ProjectTrustStore(agentDir).get(clean)).toBeNull();
	});

	it.each([
		["the other project's own saved trust counts", true],
		["another project without a decision does not inherit the first one's", false],
	])("a switch through a symlink: %s", async (_case, saved) => {
		await new ProjectTrustStore(agentDir).set(cwd, true);
		const other = join(home, "other");
		await mkdir(join(other, CONFIG_DIR_NAME, "extensions"), { recursive: true });
		const link = join(home, "other-link");
		await symlink(other, link);
		if (saved) await new ProjectTrustStore(agentDir).set(other, true);
		const runtime = runtimeOf(await open("full-access"));
		await runtime.switchSession(join(scratch, "linked-session.jsonl"), { cwdOverride: link });
		expect(runtime.session.settingsManager.isProjectTrusted()).toBe(saved);
	});

	it("a replacement that fails after teardown leaves permission changes working for the next session", async () => {
		const runtime = runtimeOf(await open("full-access"));
		const build = Reflect.get(runtime, "createRuntime");
		Reflect.set(runtime, "createRuntime", async () => {
			throw new Error("replacement build failed");
		});
		await expect(runtime.newSession()).rejects.toThrow("replacement build failed");
		Reflect.set(runtime, "createRuntime", build);

		// The live session is the disposed one now: the change is recorded and the next replacement goes live under it.
		runtime.setPermissionPreset("ask");
		expect(runtime.session.extensionRunner.getFlagValues().get("permission-preset")).toBe("ask");
		await runtime.newSession();
		expect(runtime.session.extensionRunner.getFlagValues().get("permission-preset")).toBe("ask");
	});
});

describe("the trust question belongs to sessions that may ask", () => {
	/** Builds one session through a client that can answer, and counts the questions it was asked. */
	async function build(factory: ReturnType<typeof createCliRuntimeFactory>, permissionPreset: string) {
		const asked: string[] = [];
		const projectTrustContext: ProjectTrustContext = {
			cwd,
			mode: "tui",
			hasUI: true,
			ui: {
				select: async (title, options) => {
					asked.push(title);
					return options[0];
				},
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
			},
		};
		const { session } = await factory({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			projectTrustContext,
			launchProfile: { cwd, permissionPreset },
		});
		session.dispose();
		return asked.length;
	}

	it("full access is never asked, and leaves the question to the next session that may ask", async () => {
		const parsed = parseArgs(["--mode", "rpc", "--no-context-files"]);
		const factory = createCliRuntimeFactory({ parsed, cwd, agentDir, appMode: "rpc" });
		expect(await build(factory, "full-access")).toBe(0);
		expect(loads()).toBe(0);
		expect(await build(factory, "ask")).toBe(1);
		expect(loads()).toBe(1);
	});
});

/** Makes `cwd` a linked worktree of a main checkout at `<home>/repo`, as `git worktree add` lays it out (senpi#4388). */
async function linkCwdAsWorktree(): Promise<string> {
	const main = join(home, "repo");
	const admin = join(main, ".git", "worktrees", "project");
	await mkdir(admin, { recursive: true });
	await writeFile(join(main, ".git", "HEAD"), "ref: refs/heads/main\n");
	await writeFile(join(admin, "commondir"), "../..\n");
	await writeFile(join(admin, "gitdir"), `${join(cwd, ".git")}\n`);
	await writeFile(join(cwd, ".git"), `gitdir: ${admin}\n`);
	return main;
}

describe(
	"Full access in a linked worktree follows its main checkout's saved decision (senpi#4388)",
	{
		timeout: 120_000,
	},
	() => {
		it.each([true, false])("saved for the main checkout: %s", async (saved) => {
			await new ProjectTrustStore(agentDir).set(await linkCwdAsWorktree(), saved);
			const runtime = runtimeOf(await open("full-access"));
			expect(runtime.session.settingsManager.isProjectTrusted()).toBe(saved);
			expect(loads()).toBe(saved ? 1 : 0);
		});
	},
);
