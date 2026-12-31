import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TODO_CONTEXT } from "@earendil-works/pi-agent-core";
import {
	getBashShellConfig,
	getBundledShellConfig,
	gitBashCandidates,
	NodeExecutionEnv,
} from "@earendil-works/pi-agent-core/node";
import { loadPtyNative } from "@earendil-works/pi-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalToolContext } from "../../../src/core/extensions/builtin/terminal/tools/context.ts";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import { spawnCommandSession } from "../../../src/core/extensions/builtin/terminal/tools/spawn.ts";
import { resolveConfigValueUncached } from "../../../src/core/resolve-config-value.ts";
import { createLocalBashOperations } from "../../../src/core/tools/bash.ts";
import { locateBundledWindowsShell } from "../../../src/utils/bundled-shell.ts";
import * as shellModule from "../../../src/utils/shell.ts";
import { waitForPidGone } from "../../helpers/spawned-host-reaper.ts";

// senpi#9822: Git Bash cut a command near 8 KB, exited with 0, and turned \\ into \. On Windows these tests run the
// real Git Bash. Elsewhere they hand the command to this machine's bash in the way senpi chose for Git Bash.
const onWindows = process.platform === "win32";
const gitBash = onWindows ? gitBashCandidates(process.env).find((path) => existsSync(path)) : undefined;
const located = onWindows ? await locateBundledWindowsShell() : undefined;
const bundled = located?.kind === "found" ? located.bash : undefined;
const platform = Object.getOwnPropertyDescriptor(process, "platform");
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { configurable: true, value });
const restorePlatform = () => platform && Object.defineProperty(process, "platform", platform);

beforeEach(() => {
	setPlatform("win32");
	const config = getBashShellConfig(gitBash ?? "C:\\Program Files\\Git\\bin\\bash.exe");
	restorePlatform();
	vi.spyOn(shellModule, "getShellConfig").mockResolvedValue({
		...config,
		shell: gitBash ?? "/bin/bash",
		kind: "bash",
	});
});
afterEach(() => {
	restorePlatform();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const CASES: [name: string, command: string, expected: string][] = [
	["cut", `printf 'START\\n'; # ${"a".repeat(8_300)}\nprintf 'DONE\\n'`, "START\nDONE"],
	["heredoc", `cat <<'EOF' | wc -c | tr -d ' '\n${"plain words here\n".repeat(530)}EOF`, "9010"],
	["100 KB", `# ${"x".repeat(100_000)}\nprintf whole`, "whole"],
	["slashes", String.raw`printf '%s\n' 'a\\b'`, String.raw`a\\b`],
];

/** The native terminal takes part where its addon is present: SENPI_PTY_FORCE_PIPE leaves only the pipe one. */
const TERMINALS = loadPtyNative().native === null ? (["pipe"] as const) : (["pipe", "native"] as const);
type Terminal = (typeof TERMINALS)[number];

async function startTerminal(terminal: Terminal, command: string, timeoutMs?: number) {
	vi.stubEnv("SENPI_PTY_FORCE_PIPE", terminal === "pipe" ? "1" : "0");
	const ctx: TerminalToolContext = {
		manager: new TerminalManager({ readBootAtMs: async () => 0 }),
		cwd: tmpdir(),
		defaultCols: 80,
		defaultRows: 24,
		getEnv: () => ({ ...process.env }),
	};
	const { session } = (await spawnCommandSession(ctx, { command, cols: 80, rows: 24, timeoutMs })).runtime;
	expect(session.backend === "native").toBe(terminal === "native");
	return session;
}

/** The command writes to a file, because the native terminal wraps lines and adds control characters. */
async function runInTerminal(terminal: Terminal, command: string): Promise<string> {
	const directory = mkdtempSync(join(tmpdir(), "senpi-9822-"));
	try {
		const file = join(directory, "out");
		const session = await startTerminal(terminal, `exec > '${file.replaceAll("\\", "/")}'\n${command}`);
		expect((await session.waitExit()).exitCode).toBe(0);
		return readFileSync(file, "utf8");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const PATHS: Record<string, (command: string) => Promise<string>> = {
	async "the plain bash tool"(command) {
		const chunks: Buffer[] = [];
		const { exitCode } = await createLocalBashOperations().exec(command, tmpdir(), {
			onData: (data) => chunks.push(data),
		});
		expect(exitCode).toBe(0);
		return Buffer.concat(chunks).toString("utf8");
	},
	...Object.fromEntries(
		TERMINALS.map((terminal) => [`a ${terminal} terminal`, (command: string) => runInTerminal(terminal, command)]),
	),
	async "the agent harness"(command) {
		// It resolves the shell itself, so it has to see Windows while it does.
		setPlatform("win32");
		let output = "";
		const env = new NodeExecutionEnv({ cwd: tmpdir(), shellPath: gitBash ?? "/bin/bash" });
		const result = await env.exec(
			command,
			{
				capture: { limits: { maxLines: 100, maxBytes: 10_000 } },
				onUpdate: (update) => {
					if (update.kind === "replace") output = update.output.text;
					else if (update.kind === "append") output += update.text;
				},
			},
			TODO_CONTEXT,
		);
		if (!result.ok) throw result.error;
		expect(result.value.exitCode).toBe(0);
		return output;
	},
	async "a config command"(command) {
		// Only Windows runs these through the configured shell.
		setPlatform("win32");
		return (await resolveConfigValueUncached(`!${command}`)) ?? "no value";
	},
};

describe.skipIf(onWindows && gitBash === undefined).each(Object.entries(PATHS))("%s", (_path, run) => {
	it.each(CASES)("runs the whole command: %s", async (_name, command, expected) => {
		expect((await run(command)).replaceAll("\r", "").trim()).toBe(expected);
	});

	it("keeps the command out of the environment of its programs", async () => {
		expect((await run("env | grep -c SENPI_SHELL_COMMAND || true")).trim()).toBe("0");
	});
});

// senpi#10142: Windows allows a command line of 32,767 characters, so a longer command did not start in the bundled shell.
describe
	.skipIf(onWindows && bundled === undefined)
	.each(Object.entries(PATHS).filter(([path]) => !path.includes("harness")))(
	"%s with the bundled shell",
	(_path, run) => {
		beforeEach(() => {
			vi.mocked(shellModule.getShellConfig).mockResolvedValue({
				...getBundledShellConfig(bundled ?? "/bin/bash"),
				kind: "bash",
			});
		});
		it.each(CASES)("runs the whole command: %s", async (_name, command, expected) => {
			expect((await run(command)).replaceAll("\r", "").trim()).toBe(expected);
		});
	},
);

it("reports a shell that is not there as a missing file", async () => {
	// A remote machine tells the caller why by this code. On Windows the shell starts through a job (senpi#9952).
	vi.mocked(shellModule.getShellConfig).mockResolvedValue({
		shell: join(tmpdir(), "senpi-9952-no-shell.exe"),
		args: ["-c"],
		kind: "bash",
	});
	const run = createLocalBashOperations().exec("echo never", tmpdir(), { onData: () => {} });
	await expect(run).rejects.toMatchObject({ code: "ENOENT" });
});

// Two programs that stay: a native one, and a second bash, which Git Bash starts through a process that then exits.
const node = process.execPath.replaceAll("\\", "/");
const STAYING = `'${node}' -e 'console.log("native=" + process.pid); setInterval(() => {}, 1000)' &
bash -c 'echo "bash=$(cat /proc/$$/winpid 2>/dev/null || echo $$)"; while :; do sleep 1; done' &
wait`;
const TIMEOUT_MS = 5_000;

/** Collects the output, and resolves with the pids once both programs have reported. */
function reportedPids() {
	const { promise, resolve } = Promise.withResolvers<{ native: number; bash: number }>();
	let output = "";
	const onData = (chunk: Buffer) => {
		output += chunk.toString("utf8");
		const [native, bash] = ["native", "bash"].map((name) =>
			Number(output.match(new RegExp(`${name}=(\\d+)\\D`))?.[1]),
		);
		if (native && bash) resolve({ native, bash });
	};
	return { promise, onData };
}

const ended = async (pid: number) => expect(await waitForPidGone(pid, 10_000)).toBe(true);

describe.skipIf(onWindows && gitBash === undefined).each(["timeout", "abort"])("%s", (how) => {
	it.each(TERMINALS)("ends what a %s terminal started", async (terminal) => {
		const pids = reportedPids();
		const session = await startTerminal(terminal, STAYING, how === "timeout" ? TIMEOUT_MS : undefined);
		session.onData(pids.onData);
		const { native, bash } = await pids.promise;
		if (how === "abort") await session.killTree("SIGKILL");
		await session.waitExit();
		await ended(native);
		await ended(bash);
	});

	it("ends what the plain bash tool started", async () => {
		const pids = reportedPids();
		const controller = new AbortController();
		const run = createLocalBashOperations().exec(STAYING, tmpdir(), {
			onData: pids.onData,
			signal: controller.signal,
			...(how === "timeout" ? { timeout: TIMEOUT_MS / 1_000 } : {}),
		});
		const stopped = expect(run).rejects.toThrow(how === "timeout" ? "timeout:5" : "aborted");
		const { native, bash } = await pids.promise;
		if (how === "abort") controller.abort();
		await stopped;
		await ended(native);
		// Git Bash's own programs have lost their parent, so only the job they run in ends them (senpi#9952).
		await ended(bash);
	});

	// senpi#9483: without Bun there is no job, and the host's own tree kill held every session while it listed the processes.
	it.skipIf(!onWindows)(
		"ends a program of the plain bash tool without a job, beside the session's thread",
		async () => {
			const withoutBun = (process.env.PATH ?? "")
				.split(";")
				.filter((directory) => !existsSync(join(directory, "bun.exe")));
			vi.stubEnv("PATH", withoutBun.join(";"));
			vi.stubEnv("BUN_INSTALL", "");
			vi.stubEnv("USERPROFILE", tmpdir());
			const treeKill = vi.spyOn(shellModule, "killProcessTree");
			const pids = reportedPids();
			const controller = new AbortController();
			const run = createLocalBashOperations().exec(STAYING, tmpdir(), {
				onData: pids.onData,
				signal: controller.signal,
				...(how === "timeout" ? { timeout: TIMEOUT_MS / 1_000 } : {}),
			});
			const stopped = expect(run).rejects.toThrow(how === "timeout" ? "timeout:5" : "aborted");
			const { native, bash } = await pids.promise;
			if (how === "abort") controller.abort();
			await stopped;
			await ended(native);
			expect(treeKill).not.toHaveBeenCalled();
			// Nothing but a job reaches this one, so the test ends it.
			process.kill(bash);
		},
	);
});
