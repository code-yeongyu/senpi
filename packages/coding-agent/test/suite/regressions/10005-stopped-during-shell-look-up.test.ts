import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalToolContext } from "../../../src/core/extensions/builtin/terminal/tools/context.ts";
import { createMonitorTool } from "../../../src/core/extensions/builtin/terminal/tools/monitor.ts";
import { createPtyBashTool } from "../../../src/core/extensions/builtin/terminal/tools/bash.ts";
import { createLocalBashOperations } from "../../../src/core/tools/bash.ts";
import type { ToolMachine } from "../../../src/core/tools/machine.ts";
import type { ToolChildJobContext } from "../../../src/modes/rpc/tool-child/entry.ts";
import { createUserBashJobHandler } from "../../../src/modes/rpc/tool-child/user-bash-job.ts";
import * as shellModule from "../../../src/utils/shell.ts";

// senpi#10005: the first look at a new shell takes seconds. A command stopped meanwhile must not start.

const asked = { now: () => {}, seen: Promise.resolve() };
let giveShell: () => void;
const start = vi.fn(() => {
	throw new Error("the command was started");
});

beforeEach(() => {
	start.mockClear();
	const shell = Promise.withResolvers<shellModule.ShellConfig>();
	const seen = Promise.withResolvers<void>();
	Object.assign(asked, { now: seen.resolve, seen: seen.promise });
	giveShell = () => shell.resolve({ shell: "/bin/sh", args: ["-c"], kind: "sh" });
	vi.spyOn(shellModule, "getShellConfig").mockImplementation(() => {
		asked.now();
		return shell.promise;
	});
});
afterEach(() => vi.restoreAllMocks());

const terminal = {
	manager: { create: start },
	cwd: process.cwd(),
	defaultCols: 80,
	defaultRows: 24,
	getEnv: () => ({}),
} as unknown as TerminalToolContext;
const machine = {
	ops: { info: { host: () => ({ os: process.platform }) }, process: { exec: start } },
	context: () => ({}),
} as unknown as ToolMachine;
const command = "echo x";
const textOf = async (result: Promise<{ content: { text?: string }[]; isError?: boolean }>) => {
	const { content, isError } = await result;
	return isError ? content[0]?.text : "not an error";
};

it.each<[string, string, (signal: AbortSignal) => Promise<unknown>]>([
	[
		"the bash tool",
		"aborted",
		(signal) => createLocalBashOperations({ machine }).exec(command, process.cwd(), { onData: () => {}, signal }),
	],
	[
		"a terminal command",
		"Command aborted",
		(signal) => textOf(createPtyBashTool(terminal).execute("1", { command }, signal)),
	],
	[
		"a background command",
		"Command aborted",
		(signal) => textOf(createPtyBashTool(terminal).execute("1", { command, run_in_background: true }, signal)),
	],
	[
		"a monitor",
		"Command aborted",
		(signal) => createMonitorTool(terminal).execute("1", { description: "x", command }, signal),
	],
])("%s that is stopped while its shell is looked for does not start", async (_name, answer, run) => {
	const stop = new AbortController();
	const result = run(stop.signal).catch((error: Error) => error.message);
	await asked.seen;
	stop.abort();
	giveShell();
	expect(await result).toBe(answer);
	expect(start).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
	"a user command that is stopped while its shell is looked for does not start",
	async () => {
		const stop = new AbortController();
		const gate = new Proxy({}, { get: () => start });
		const job = { jobId: "1", signal: stop.signal, gate, update: async () => {} } as unknown as ToolChildJobContext;
		const result = createUserBashJobHandler()({ command, cwd: process.cwd(), env: {} }, job);
		await asked.seen;
		stop.abort();
		giveShell();
		await expect(result).rejects.toMatchObject({ code: "user_bash_aborted" });
		expect(start).not.toHaveBeenCalled();
	},
);
