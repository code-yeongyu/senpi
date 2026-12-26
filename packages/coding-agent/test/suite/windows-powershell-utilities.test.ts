import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { listWindowsProcessRowsSync } from "@earendil-works/pi-agent-core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { listWindowsRows } from "../../../senpi-codemode/src/kernels/js/windows-tree-kill-host.ts";
import { confirmOwner } from "../../src/core/extensions/builtin/terminal/orphan-reaper.ts";
import { readProcessStartMs } from "../../src/core/extensions/builtin/terminal/process-start-probe.ts";
import { listBunChromeBrowsers } from "../../src/core/webview/bun-chrome.ts";
import { readProcessStarts } from "../../src/modes/rpc/session-held.ts";
import { readProcessIdentity } from "../../src/utils/process-identity.ts";
import { createPowerShellTool } from "../../src/core/tools/powershell.ts";
import { getPowerShellConfig, POWERSHELL_ARGS } from "../../src/utils/shell.ts";
import { ensureTool } from "../../src/utils/tools-manager.ts";

// senpi#9159: PowerShell stays where it is the Windows process listing or the powershell tool itself; none of these is
// a stand-in for bash. A script takes the place of powershell.exe, so the real call has to reach it by name.
const START_MS = Date.UTC(2026, 11, 22, 1, 2, 3);
const FILETIME = String(BigInt(START_MS) * 10_000n + 116444736000000000n);
const TREE_ROW = { pid: 70, parentPid: 4, createdAt: 100n, name: "my app.exe" };
// Built from path parts, as in senpi-codemode's windows-tree-kill test: knip would count a literal URL as a use of every export.
const workerTreeKill = pathToFileURL(
	join(import.meta.dirname, "../../../senpi-codemode/src/kernels/js", "windows-tree-kill.js"),
).href;

const platform = Object.getOwnPropertyDescriptor(process, "platform");
let bin: string;

function script(name: string, body: string): string {
	const file = join(bin, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
	return file;
}

describe.skipIf(process.platform === "win32")("PowerShell on Windows", () => {
	beforeEach(() => {
		bin = makeTempDir(join(tmpdir(), "senpi-9159-"));
		vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	});
	afterEach(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
	});

	it.each<[string, string, () => unknown, unknown]>([
		["tree kill of the shell tools", "70 4 100 my app.exe", () => listWindowsProcessRowsSync(5_000), [TREE_ROW]],
		["tree kill of the eval host", "70 4 100 my app.exe", () => listWindowsRows(), [TREE_ROW]],
		[
			"tree kill of the eval worker",
			"70 4 100 my app.exe",
			async () => {
				const worker: { listWindowsRows: typeof listWindowsRows } = await import(workerTreeKill);
				return worker.listWindowsRows();
			},
			[TREE_ROW],
		],
		[
			"session holder snapshot",
			`70 ${FILETIME}\r\n71 ${FILETIME}\r`,
			() => readProcessStarts(),
			new Map([
				[70, START_MS],
				[71, START_MS],
			]),
		],
		["process start time", FILETIME, () => readProcessStartMs(70), START_MS],
		[
			"process identity",
			"134110000000000000",
			() => readProcessIdentity(process.pid, "win32", 5_000),
			{ kind: "present", identity: "134110000000000000" },
		],
		[
			"terminal owner evidence",
			`${FILETIME}|node watcher`,
			() =>
				confirmOwner({ pid: 70, startedAtMs: START_MS, bootAtMs: 1, argv: ["node", "watcher"] }, undefined, {
					isProcessAlive: () => true,
					bootAtMs: async () => 1,
				}),
			"confirmed",
		],
		[
			"Chrome browser list",
			`${process.pid} 1 100 0 bun.exe\t\n70 ${process.pid} 200 1 chrome.exe\t--remote-debugging-pipe`,
			() => listBunChromeBrowsers(),
			[{ pid: 70 }],
		],
	])("answers the %s", async (_name, stdout, ask, expected) => {
		writeFileSync(join(bin, "stdout"), `${stdout}\n`);
		for (const name of ["powershell", "powershell.exe"]) script(name, `cat '${join(bin, "stdout")}'`);
		expect(await ask()).toEqual(expected);
	});

	it("unpacks a downloaded zip when tar cannot", async () => {
		vi.spyOn(os, "platform").mockReturnValue("win32");
		syncBuiltinESMExports();
		vi.stubEnv("PI_OFFLINE", undefined);
		const location = "/sharkdp/fd/releases/tag/v10.4.2";
		vi.stubGlobal("fetch", async (url: string) =>
			url.endsWith("/latest") ? new Response(null, { status: 302, headers: { location } }) : new Response("zip"),
		);
		script("tar.exe", "exit 1");
		script("powershell.exe", 'for directory; do :; done; echo unpacked > "$directory/fd.exe"');
		const installed = await ensureTool("fd");
		expect(installed && readFileSync(installed, "utf8")).toBe("unpacked\n");
	});

	it("the powershell tool runs pwsh.exe, then powershell.exe, then nothing else", async () => {
		script("where", `[ -e "${bin}/$1" ] && echo "${bin}/$1"`);
		const [pwsh, powershell] = ["pwsh.exe", "powershell.exe"].map((name) => script(name, `echo ${name}`));
		expect(getPowerShellConfig()).toEqual({ shell: pwsh, args: [...POWERSHELL_ARGS] });
		const ran = await createPowerShellTool(bin).execute("call", { command: "ignored" });
		expect(JSON.stringify(ran.content)).toContain("pwsh.exe");
		rmSync(join(bin, "pwsh.exe"));
		expect(getPowerShellConfig().shell).toBe(powershell);
		rmSync(join(bin, "powershell.exe"));
		script("bash.exe", "exit 0");
		expect(() => getPowerShellConfig()).toThrow("No PowerShell executable found");
	});
});
