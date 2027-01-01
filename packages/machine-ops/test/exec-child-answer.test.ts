import { afterEach, expect, it } from "vitest";
import { type ExecChildRequest, runExecChild } from "../src/process/exec-child.ts";

// senpi#10133: the bundled shell stays for loops and pipes its command left with `&`. It says the command's status on a
// descriptor of its own then. /bin/bash plays that shell here.
let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function answered(script: string, env: Record<string, string>, onEnd: ExecChildRequest["onEnd"] = () => {}) {
	let output = "";
	const exits: number[] = [];
	const killed = new AbortController();
	const request: ExecChildRequest = {
		command: "/bin/bash",
		args: ["-c", script],
		cwd: undefined,
		env: { PATH: process.env.PATH, ...env },
		input: undefined,
		killed: killed.signal,
		killTree: () => {},
		onSpawn: (pid) => {
			stop = () => process.kill(-pid, "SIGKILL");
		},
		onExit: (pid) => exits.push(pid),
		onData: (chunk) => (output += chunk.toString()),
		onEnd,
	};
	const exit = await runExecChild(request);
	return { exit, output, exits };
}

it.skipIf(process.platform === "win32")("takes the status a shell gives while it stays", async () => {
	const script = `echo last; exec >/dev/null 2>&1; echo 7 >&"\${SENPI_SHELL_ANSWER#fd:}"; exec sleep 60`;
	const { exit, output, exits } = await answered(script, { SENPI_SHELL_ANSWER: "inherit" });
	expect(exit).toEqual({ exitCode: 7, signal: null });
	expect(output).toBe("last\n");
	expect(exits).toEqual([]);
});

it.skipIf(process.platform === "win32")(
	"ends the output of a program it leaves running, once (senpi#10202)",
	async () => {
		const ended: string[] = [];
		const { exit, output } = await answered("printf a; sleep 60 & exit 7", {}, (stream) => ended.push(stream));
		expect(exit).toEqual({ exitCode: 7, signal: null });
		expect(output).toBe("a");
		expect(ended.sort()).toEqual(["stderr", "stdout"]);
	},
);

it.skipIf(process.platform === "win32")(
	"says that it stopped reading while a program still prints (senpi#10202)",
	async () => {
		const { exit, output } = await answered("while :; do echo tick; sleep 0.05; done & echo up; exit 7", {});
		expect(exit).toEqual({ exitCode: 7, signal: null, outputCut: true });
		expect(output).toContain("up\n");
	},
);

it.skipIf(process.platform === "win32")("takes the exit of a shell that gives none", async () => {
	const { exit, output, exits } = await answered("echo last; exit 3", { SENPI_SHELL_ANSWER: "inherit" });
	expect(exit).toEqual({ exitCode: 3, signal: null });
	expect(output).toBe("last\n");
	expect(exits).toHaveLength(1);
	stop = undefined;
});

it.skipIf(process.platform === "win32")("opens no descriptor for a shell that did not ask", async () => {
	const { output } = await answered(`echo "[\${SENPI_SHELL_ANSWER-}]"; { : >&3; } 2>/dev/null || echo closed`, {});
	expect(output).toBe("[]\nclosed\n");
	stop = undefined;
});
