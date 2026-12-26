import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { RUNTIME_PREPARE_CHILD_ENV } from "../../src/runtime-snapshot/prepare-child.ts";
import { hostSpawnEnv } from "../helpers/rpc-host-spawn-env.ts";

const cliPath = resolve(import.meta.dirname, "../../src/cli.ts");
const sourceResolverUrl = pathToFileURL(resolve(import.meta.dirname, "../../src/experimental/source-resolver.ts")).href;
const unreadableFilesStayUnreadable = process.platform !== "win32" && process.getuid?.() !== 0;

const FAUX_EXTENSION = `import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

export default function (pi) {
	appendFileSync(process.env.FAUX_FACTORY_LOG, process.pid + "\\n");
	const faux = fauxProvider();
	faux.setResponses([fauxAssistantMessage("resumed answer")]);
	pi.registerProvider(faux.provider);
}
`;

interface Fixture {
	readonly agentDir: string;
	readonly projectDir: string;
	readonly sessionDir: string;
	readonly extension: string;
	readonly factoryLog: string;
}

interface CliRun {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

interface SessionLine {
	readonly id?: string;
	readonly type: string;
	readonly message?: { readonly role: string; readonly content: unknown };
}

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture(): Fixture {
	// Physical paths: the CLI compares the session's cwd with process.cwd(), which macOS reports through /private.
	const root = realpathSync(mkdtempSync(join(tmpdir(), "senpi-prepare-child-session-")));
	tempDirs.push(root);
	const fixture: Fixture = {
		agentDir: join(root, "agent"),
		projectDir: join(root, "project"),
		sessionDir: join(root, "sessions"),
		extension: join(root, "faux-provider.ts"),
		factoryLog: join(root, "factories.log"),
	};
	for (const dir of [fixture.agentDir, fixture.projectDir, fixture.sessionDir]) mkdirSync(dir, { recursive: true });
	writeFileSync(fixture.extension, FAUX_EXTENSION);
	writeFileSync(fixture.factoryLog, "");
	return fixture;
}

function runCli(fixture: Fixture, args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<CliRun> {
	return new Promise((resolveRun, reject) => {
		const child = spawn(process.execPath, ["--import", sourceResolverUrl, cliPath, ...args], {
			cwd: fixture.projectDir,
			env: {
				...hostSpawnEnv(),
				[ENV_AGENT_DIR]: fixture.agentDir,
				PI_OFFLINE: "1",
				SENPI_RUNTIME: "node",
				FAUX_FACTORY_LOG: fixture.factoryLog,
				...env,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", reject);
		child.on("close", (code) => resolveRun({ code, stdout, stderr }));
	});
}

function sessionLines(text: string): SessionLine[] {
	return text
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as SessionLine);
}

function messagesSaying(lines: readonly SessionLine[], role: string, text: string): number {
	return lines.filter(
		(line) =>
			line.type === "message" && line.message?.role === role && JSON.stringify(line.message.content).includes(text),
	).length;
}

describe.skipIf(!unreadableFilesStayUnreadable)("a cold first launch and its session", () => {
	it("prepares in a child that never opens the session file, then --session resumes it with every entry once", async () => {
		// Given: a session from earlier work
		const fixture = createFixture();
		const writer = SessionManager.create(fixture.projectDir, fixture.sessionDir);
		writer.appendMessage({ role: "user", content: "first prompt", timestamp: 1 });
		writer.appendMessage(fauxAssistantMessage("first answer", { timestamp: 2 }));
		const sessionFile = writer.getSessionFile();
		if (sessionFile === undefined || !existsSync(sessionFile)) throw new Error("the earlier session was not written");
		const before = readFileSync(sessionFile);
		const listing = readdirSync(fixture.sessionDir).sort();
		const args = [
			...["--session-dir", fixture.sessionDir, "--session", writer.getSessionId()],
			...["--provider", "faux", "--model", "faux-1", "-e", fixture.extension, "-p", "continue"],
		];

		// When: the first launch of a new build runs its prepare child, with the session file unreadable
		chmodSync(sessionFile, 0o000);
		const prepared = await runCli(fixture, args, { [RUNTIME_PREPARE_CHILD_ENV]: "1" }).finally(() =>
			chmodSync(sessionFile, 0o600),
		);

		// Then: it loaded the launch's extensions, printed nothing, and left every session file alone
		expect(prepared).toEqual({ code: 0, stdout: "", stderr: "" });
		expect(readFileSync(fixture.factoryLog, "utf8").trim().split("\n")).toHaveLength(1);
		expect(readFileSync(sessionFile)).toEqual(before);
		expect(readdirSync(fixture.sessionDir).sort()).toEqual(listing);

		// When: the launch itself goes on to resume the session
		const resumed = await runCli(fixture, args);

		// Then: the turn lands after the earlier entries, each entry once
		expect(resumed.code, resumed.stderr).toBe(0);
		expect(resumed.stdout).toContain("resumed answer");
		const after = readFileSync(sessionFile);
		expect(after.subarray(0, before.length)).toEqual(before);
		const lines = sessionLines(after.toString("utf8"));
		const ids = lines.flatMap((line) => (line.id === undefined ? [] : [line.id]));
		expect(new Set(ids).size).toBe(ids.length);
		expect(messagesSaying(lines, "user", "first prompt")).toBe(1);
		expect(messagesSaying(lines, "user", "continue")).toBe(1);
		expect(messagesSaying(lines, "assistant", "resumed answer")).toBe(1);
		expect(readdirSync(fixture.sessionDir).filter((name) => name.endsWith(".jsonl"))).toEqual(
			listing.filter((name) => name.endsWith(".jsonl")),
		);
	});
});
