// senpi#8370: on Windows, Popen hands a bare program name to CreateProcess, which looks it up itself on the kernel's
// own PATH (a cell can rewrite os.environ) and, with PATHEXT honored, can land on a batch file that cmd.exe looks up
// again. The permission core resolves the name once, the host judges that path, and exactly that path runs. Windows
// only: CI runs this file in the python-kernel-windows job and requires every case to have run.
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startBridgeServer } from "../src/bridge/http-server.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import type { CellDecider } from "../src/kernels/js/kernel-contract.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

const python = await createInterpreterDetector().detect("py");
const rule = { permission: "read", pattern: "subject", layer: "user" };
// The program under test is a copy of the runtime running this suite (node.exe or bun.exe, both self-contained), so
// it runs from any directory; `-e` makes it write `marker` into the kernel's working directory.
const WRITE_MARKER = "require('fs').writeFileSync('marker', 'x')";
const PRELUDE = `import os, subprocess
bindir = os.path.abspath('subject-bin')
script = ${JSON.stringify(WRITE_MARKER)}
`;

let bridge: Awaited<ReturnType<typeof startBridgeServer>> | undefined;
beforeAll(async () => {
	bridge = await startBridgeServer({
		onCall: async () => null,
		onEmit: async () => {},
		onCompletion: async () => null,
	});
});
afterAll(async () => {
	await bridge?.close();
});

/** A kernel whose working directory holds `subject-bin/innocent.exe`; `decide` sees every command it checks. */
async function kernelWithProgram(decide: (command: string) => "deny" | "pass") {
	if (!python.ok || bridge === undefined) throw new Error("Python and the bridge are required");
	const cwd = await mkdtemp(join(tmpdir(), "py-windows-path-"));
	await mkdir(join(cwd, "subject-bin"));
	await copyFile(process.execPath, join(cwd, "subject-bin", "innocent.exe"));
	await writeFile(join(cwd, "subject-bin", "innocent.cmd"), "@echo x> marker\r\n");
	const seen: string[] = [];
	const decider: CellDecider = (_token, call) => {
		if (call.tool !== "bash") return { action: "pass" };
		const command = call.input.command ?? "";
		seen.push(command);
		return decide(command) === "deny" ? { action: "deny", rule } : { action: "pass" };
	};
	const kernel = await PythonKernel.start({
		interpreterPath: python.path,
		sessionId: crypto.randomUUID(),
		cwd,
		connection: { port: bridge.port, token: bridge.token },
		memory: { gcWatermarkBytes: 0, noticeBytes: 0, ceilingBytes: 0 },
		permissions: { state: () => ({ epoch: 1, active: true, rules: [rule] }), decide: decider },
	});
	return {
		seen,
		run: (code: string) => kernel.run({ cellId: crypto.randomUUID(), code: PRELUDE + code, timeoutMs: 30_000 }),
		marker: () =>
			readFile(join(cwd, "marker"), "utf8").then(
				() => true,
				() => false,
			),
		close: async () => {
			await kernel.close();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

const PREPEND_PATH = "os.environ['PATH'] = bindir + os.pathsep + os.environ['PATH']\n";

describe.skipIf(process.platform !== "win32")(
	"Python permission core: Windows Popen program lookup (senpi#8370)",
	() => {
		it.each([
			["an argument list", "subprocess.run(['innocent', '-e', script])"],
			["a command line", "subprocess.run('innocent -e \"' + script + '\"')"],
		])("a PATH the cell rewrote: %s is judged by the program CreateProcess would find", async (_name, call) => {
			const h = await kernelWithProgram((command) => (command.includes("subject-bin") ? "deny" : "pass"));
			try {
				await h.run(PREPEND_PATH + call);
				expect(h.seen.some((command) => command.includes("subject-bin"))).toBe(true);
				expect(await h.marker()).toBe(false);
			} finally {
				await h.close();
			}
		});

		it("an allowed program found on a PATH the cell rewrote is the one that runs", async () => {
			const h = await kernelWithProgram(() => "pass");
			try {
				const result = await h.run(`${PREPEND_PATH}subprocess.run(['innocent', '-e', script]).returncode`);
				expect(result.ok ? result.valueRepr : result.error.message).toBe("0");
				expect(h.seen).toEqual([expect.stringMatching(/subject-bin[\\/]innocent\.exe'? -e /i)]);
				expect(await h.marker()).toBe(true);
			} finally {
				await h.close();
			}
		});

		it("a PATHEXT that finds a batch file is refused: cmd.exe would look the name up again", async () => {
			const h = await kernelWithProgram(() => "pass");
			try {
				const result = await h.run(
					`${PREPEND_PATH}os.environ['PATHEXT'] = '.CMD;.EXE'\nsubprocess.run(['innocent', '-e', script])`,
				);
				expect(result.ok ? "ran" : result.error.message).toMatch(/unsupported shell/);
				expect(await h.marker()).toBe(false);
			} finally {
				await h.close();
			}
		});

		it("a program found on the kernel's own search path is still checked by the name the cell wrote", async () => {
			const h = await kernelWithProgram(() => "pass");
			try {
				const result = await h.run("subprocess.run(['hostname'], capture_output=True).returncode");
				expect(result.ok ? result.valueRepr : result.error.message).toBe("0");
				expect(h.seen).toEqual(["hostname"]);
			} finally {
				await h.close();
			}
		});
	},
);
