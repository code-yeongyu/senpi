import childProcess from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
	type BundledShellResult,
	bundledShellBlockedHint,
	gitBashCandidates,
	noBashShellMessage,
} from "@earendil-works/pi-agent-core/node";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import senpiCodemode from "../../../../senpi-codemode/src/index.ts";
import registerTerminalExtension from "../../../src/core/extensions/builtin/terminal/index.ts";
import { TERMINAL_NOTIFICATION_CUSTOM_TYPE } from "../../../src/core/extensions/builtin/terminal/notify.ts";
import { resolveConfigValueUncached } from "../../../src/core/resolve-config-value.ts";
import * as bundledShell from "../../../src/utils/bundled-shell.ts";
import { createHarness, getMessageText, getToolResult, type Harness } from "../harness.ts";

// senpi#9094: a Windows machine without Git for Windows runs its shell tools on the installed shell package. The suite
// skips itself off Windows, so CI proves the run with scripts/vitest-executed-count.mjs, never with the exit code.
const HOST_PATH = (process.env.PATH ?? "").split(delimiter);
const onHostPath = (file: string) =>
	HOST_PATH.filter((dir) => !/[\\/]WindowsApps[\\/]?$/i.test(dir))
		.map((dir) => join(dir, file))
		.find((path) => existsSync(path));
const BUN = onHostPath("bun.exe");
const RUNTIME_DIRS = [dirname(process.execPath), ...(BUN ? [dirname(BUN)] : [])];

/** Every test starts from a machine whose only bash is the bundled one, or the WSL launcher in System32. */
function useMachine(mode: "bundled" | undefined, path: readonly string[]): void {
	vi.stubEnv("SENPI_WINDOWS_SHELL", mode);
	vi.stubEnv("PATH", path.join(delimiter));
}

const sessions: Harness[] = [];

async function openSession(): Promise<Harness> {
	const harness = await createHarness({ extensionFactories: [registerTerminalExtension] });
	sessions.push(harness);
	await harness.session.bindExtensions({ mode: "tui" });
	return harness;
}

/** With eval loaded the model reaches bash only from a cell, so these sessions are separate from openSession's. */
async function openEvalSession(): Promise<Harness> {
	const harness = await createHarness({
		extensionFactories: [registerTerminalExtension, (pi) => senpiCodemode(pi)],
	});
	sessions.push(harness);
	// The restricted PATH has no Python, so the kernel is told where this host keeps it.
	const pyInterpreter = onHostPath("python.exe");
	mkdirSync(join(harness.tempDir, ".senpi"), { recursive: true });
	writeFileSync(join(harness.tempDir, ".senpi", "codemode.json"), JSON.stringify({ languages: { pyInterpreter } }));
	await harness.session.bindExtensions({ mode: "tui" });
	return harness;
}

/** The model calls one tool; the answer is the text the model gets back. */
async function modelCalls(harness: Harness, tool: string, args: Parameters<typeof fauxToolCall>[1]): Promise<string> {
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall(tool, args), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
		// A background session's exit notification can start one more turn.
		fauxAssistantMessage("noted"),
	]);
	await harness.session.prompt("Run the probe.");
	return getMessageText(getToolResult(harness, tool));
}

const bash = (harness: Harness, command: string) => modelCalls(harness, "bash", { command });
const PRINT_VERSION = `echo "\${BASH_VERSINFO[0]}.\${BASH_VERSINFO[1]}"`;
const linesOf = (text: string) => text.split(/\r?\n/).map((line) => line.trim());

describe.runIf(process.platform === "win32")("bundled Windows shell end to end (#9094)", () => {
	beforeEach(() => {
		const empty = makeTempDir(join(tmpdir(), "senpi-9094-"));
		vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
		vi.stubEnv("ProgramFiles", empty);
		vi.stubEnv("ProgramFiles(x86)", empty);
		const gitBash = gitBashCandidates(process.env);
		expect(gitBash).toHaveLength(2);
		expect(gitBash.filter((path) => existsSync(path))).toEqual([]);
		const systemRoot = process.env.SystemRoot ?? "";
		useMachine("bundled", [join(systemRoot, "System32"), systemRoot, ...RUNTIME_DIRS]);
	});
	afterEach(async () => {
		// Windows cannot remove a directory that a kernel or terminal still uses, so they end before the temp cleanup.
		for (const { session } of sessions.splice(0)) {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	it("runs the model's bash call in bash 5.3 with POSIX utilities", async () => {
		const harness = await openSession();
		const text = await bash(harness, `${PRINT_VERSION} && printf 'b\\na\\n' | sort | head -1`);
		expect(linesOf(text)).toEqual(expect.arrayContaining(["5.3", "a"]));
	});

	it("kills a background session and delivers its exit notification", async () => {
		const harness = await openSession();
		const deadline = AbortSignal.timeout(20_000);
		const notified = new Promise<string>((resolve, reject) => {
			deadline.addEventListener("abort", () => reject(new Error("no exit notification within 20 s")));
			harness.session.subscribe((event) => {
				if (event.type !== "message_end" || event.message.role !== "custom") return;
				if (event.message.customType === TERMINAL_NOTIFICATION_CUSTOM_TYPE) resolve(getMessageText(event.message));
			});
		});
		const started = await modelCalls(harness, "bash", { command: "ping -n 300 127.0.0.1", run_in_background: true });
		const id = /ID: (bash_\d+)/.exec(started)?.[1] ?? "none";
		expect(await modelCalls(harness, "kill_bash", { bash_id: id })).toBe(`Killed ${id}.`);
		expect(await notified).toContain(`Background terminal session ${id} finished: killed`);
	});

	it("runs bash from a js cell's tool call and from a python cell's subprocess", async () => {
		const harness = await openEvalSession();
		const js = 'print((await tool.bash({ command: "echo k" })).text)';
		const fromJs = await modelCalls(harness, "eval", { language: "js", code: js, summary: "probe" });
		// The text is the message, because a failed list check prints only how many lines there were.
		expect(linesOf(fromJs), fromJs).toContain("k");
		const py =
			'import subprocess\nr = subprocess.run(["bash", "-c", "echo k"], capture_output=True)\nprint(r.stdout.decode(), r.returncode, r.stderr.decode())';
		const fromPy = await modelCalls(harness, "eval", { language: "py", code: py, summary: "probe" });
		expect(linesOf(fromPy), fromPy).toContain("k");
	});

	it("reports a missing and a refused bundled shell everywhere, and starts no other shell", async () => {
		const missing: BundledShellResult = { kind: "missing", searched: ["the shell package"], install: "npm" };
		const locate = vi.spyOn(bundledShell, "locateBundledWindowsShell").mockResolvedValue(missing);
		const harness = await openSession();
		const message = noBashShellMessage({ gitBashSearched: gitBashCandidates(process.env), bundled: missing });
		expect(await bash(harness, "echo x")).toContain(message);

		const spawn = vi.spyOn(childProcess, "spawn");
		syncBuiltinESMExports();
		expect(await resolveConfigValueUncached("!echo x")).toBeUndefined();
		expect(spawn).not.toHaveBeenCalled();
		const evalCall = { language: "js", code: "print(1)", summary: "probe" };
		expect(await modelCalls(await openEvalSession(), "eval", evalCall)).toContain(message);

		const dir = harness.tempDir;
		const reason = "refused to start (EACCES)";
		locate.mockResolvedValue({ kind: "invalid", dir, reason, install: "npm", blocked: true });
		const refused = await bash(harness, "echo x");
		expect(refused.trimEnd().endsWith(bundledShellBlockedHint(join(dir, "bash.exe")))).toBe(true);
	});

	it("runs a nested bash, a nested sh and a cmd-style program under timeout", async () => {
		const harness = await openSession();
		const text = await bash(harness, 'bash -c "echo nested" && sh -c "echo posix" && timeout 5 cmd /c echo t');
		expect(linesOf(text)).toEqual(expect.arrayContaining(["nested", "posix", "t"]));
	});

	it("runs the bundled shell when the WSL launcher has no distribution (#9497)", async ({ skip }) => {
		const launcher = join(process.env.SystemRoot ?? "", "System32", "bash.exe");
		const options = { encoding: "utf8", timeout: 20_000, windowsHide: true } as const;
		skip(childProcess.spawnSync(launcher, ["-c", "exit 0"], options).status === 0, "WSL works on this machine");
		vi.stubEnv("SENPI_WINDOWS_SHELL", undefined);
		expect(childProcess.spawnSync("where.exe", ["bash.exe"], options).stdout.toLowerCase()).toContain(
			launcher.toLowerCase(),
		);
		const text = await bash(await openSession(), PRINT_VERSION);
		expect(linesOf(text)).toContain("5.3");
	});

	it("falls back to the bundled shell on its own but keeps config commands in the Windows shell", async () => {
		useMachine(undefined, RUNTIME_DIRS);
		expect(childProcess.spawnSync("where.exe", ["bash.exe"]).error).toMatchObject({ code: "ENOENT" });
		const harness = await openSession();
		const text = await bash(harness, PRINT_VERSION);
		expect(linesOf(text)).toContain("5.3");

		const userName = await resolveConfigValueUncached("!echo %USERNAME%");
		expect(userName).toBeTruthy();
		expect(userName).not.toBe("%USERNAME%");
	});
});
