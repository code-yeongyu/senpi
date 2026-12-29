import childProcess from "node:child_process";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type BundledShellFailure,
	bundledShellBlockedHint,
	noBashShellMessage,
} from "@earendil-works/pi-agent-core/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bunBinary from "../../src/bun-global-launcher.ts";
import * as pin from "../../src/utils/bundled-shell-pin.generated.ts";
import { createStartProbe, locateHostBundledShell, shellFailureLogFields } from "../../src/utils/bundled-shell.ts";
import { getShellConfig } from "../../src/utils/shell.ts";
import { answerStarts } from "./bundled-shell-starts.ts";

const own = ["platform", "arch", "execPath"].map(
	(key) => [key, Object.getOwnPropertyDescriptor(process, key)] as const,
);
let root: string | undefined;
afterEach(() => {
	for (const [key, descriptor] of own) if (descriptor) Object.defineProperty(process, key, descriptor);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

const CMD = join("C:\\Windows", "System32", "cmd.exe");

describe("start probe (senpi#9395)", () => {
	const on = (value: string) => Object.defineProperty(process, "platform", { configurable: true, value });
	beforeEach(() => on("win32"));

	it.each(["error", "throw"] as const)(
		"counts a start that ends in an %s as a refusal, with its code",
		async (how) => {
			answerStarts((file) => (file === CMD ? 1 : { how, code: "UNKNOWN" }));
			expect(await createStartProbe()("bash.exe")).toEqual({ ok: false, code: "UNKNOWN" });
		},
	);

	it.each([
		["a normal exit", 0],
		["a slow first start, ended at its deadline", null],
	])("does not count %s as a refusal", async (_name, exitCode) => {
		const starts = answerStarts(() => exitCode);
		expect(await createStartProbe()("bash.exe")).toEqual({ ok: true });
		expect(starts).toEqual([CMD]);
	});

	it("does not count a shell that cmd.exe cannot run and this process can as refused", async () => {
		const starts = answerStarts((file) => (file === CMD ? 1 : 0));
		expect(await createStartProbe()("bash.exe")).toEqual({ ok: true });
		expect(starts).toEqual([CMD, "bash.exe"]);
	});

	// Windows holds the caller of a start while security software looks at the file, so cmd.exe has to be that caller.
	it("lets cmd.exe make the first start, hidden and with a deadline", async () => {
		answerStarts(() => 0);
		await createStartProbe()("C:\\a b\\bash.exe");
		expect(vi.mocked(childProcess.spawn).mock.calls).toEqual([
			[
				CMD,
				["/d", "/s", "/c", '""C:\\a b\\bash.exe" -c "exit 0""'],
				{ timeout: 10_000, windowsHide: true, windowsVerbatimArguments: true, stdio: "ignore" },
			],
		]);
	});

	it("lets /bin/sh make the first start on macOS and Linux", async () => {
		on("darwin");
		answerStarts(() => 0);
		await createStartProbe()("/a b/bash");
		expect(vi.mocked(childProcess.spawn).mock.calls.map(([file, args]) => [file, args])).toEqual([
			["/bin/sh", ["-c", 'exec "$0" -c "exit 0"', "/a b/bash"]],
		]);
	});

	it("probes a refused start again on the next command and keeps only a good answer", async () => {
		let allowed = false;
		const starts = answerStarts((file) => (allowed ? 0 : file === CMD ? 1 : { how: "error", code: "EACCES" }));
		const probe = createStartProbe();
		expect(await probe("a")).toEqual({ ok: false, code: "EACCES" });
		allowed = true;
		expect(await probe("a")).toEqual({ ok: true });
		expect(await probe("a")).toEqual({ ok: true });
		expect(starts).toEqual([CMD, "a", CMD]);
	});
});

describe("the production locator", () => {
	// senpi#9560: every program started from an omo session inherits OMO_NATIVE; only omo's runtime folder has .provisioned.
	it.each([
		{ compiled: true, omo: "1", unpacked: true, install: "unpacking" },
		{ compiled: true, omo: undefined, unpacked: true, install: "unpacking" },
		{ compiled: true, omo: "1", unpacked: false, install: "archive" },
		{ compiled: true, omo: undefined, unpacked: false, install: "archive" },
		{ compiled: false, omo: "1", unpacked: false, install: "npm" },
		{ compiled: false, omo: undefined, unpacked: false, install: "npm" },
	])(
		"reports a shell directory the system does not let it read as missing ($install: compiled $compiled, OMO_NATIVE $omo, unpacked by omo $unpacked)",
		async ({ compiled, omo, unpacked, install }) => {
			root = mkdtempSync(join(tmpdir(), "bundled-shell-"));
			if (unpacked) writeFileSync(join(root, ".provisioned"), "manifest-sha\n");
			vi.spyOn(bunBinary as { isBunBinary: boolean }, "isBunBinary", "get").mockReturnValue(compiled);
			vi.stubEnv("OMO_NATIVE", omo);
			for (const [key, value] of Object.entries({ platform: "win32", arch: "x64", execPath: join(root, "omo.exe") }))
				Object.defineProperty(process, key, { configurable: true, value });
			vi.spyOn(pin as { BUNDLED_SHELL_PIN: unknown }, "BUNDLED_SHELL_PIN", "get").mockReturnValue({
				version: "1.0.0",
				artifacts: { "win32-x64": { files: {} } },
			});
			vi.spyOn(fs.promises, "stat").mockRejectedValue(Object.assign(new Error("EPERM"), { code: "EPERM" }));
			syncBuiltinESMExports();
			expect(await locateHostBundledShell()).toMatchObject({ kind: "missing", install });
		},
	);

	it("reports a start the system refuses to every caller with the hint, and uses the shell once it is allowed", async () => {
		root = mkdtempSync(join(tmpdir(), "bundled-shell-"));
		const dir = join(root, "native", "shell", "win32-x64");
		mkdirSync(join(dir, "tools"), { recursive: true });
		const files = { "bash.exe": { size: 3 }, "sh.exe": { size: 2 }, "tools/timeout.exe": { size: 1 } };
		// The generated pin stays null until the shell packages are published.
		vi.spyOn(pin as { BUNDLED_SHELL_PIN: unknown }, "BUNDLED_SHELL_PIN", "get").mockReturnValue({
			version: "1.0.0",
			artifacts: { "win32-x64": { files } },
		});
		for (const [name, { size }] of Object.entries(files)) writeFileSync(join(dir, name), "x".repeat(size));
		writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target: "win32-x64", files }));
		const windows = { platform: "win32", arch: "x64", execPath: join(root, "senpi.exe") };
		for (const [key, value] of Object.entries(windows))
			Object.defineProperty(process, key, { configurable: true, value });
		vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
		vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
		let allowed = false;
		const starts = answerStarts((file) => (allowed ? 0 : file === CMD ? 1 : { how: "error", code: "EACCES" }));

		const bash = join(dir, "bash.exe");
		const messages: string[] = [];
		for (const caller of ["tool", "config"] as const)
			messages.push(await getShellConfig(undefined, { caller }).then(({ shell }) => shell, String));

		expect(messages.map((message) => message.endsWith(bundledShellBlockedHint(bash)))).toEqual([true, true]);
		expect(starts).toEqual([CMD, bash, CMD, bash]);
		// Once the user allows the shell in their security software, the next command uses it.
		allowed = true;
		expect((await getShellConfig(undefined, { caller: "tool" })).shell).toBe(bash);
		expect(starts).toEqual([CMD, bash, CMD, bash, CMD]);
	});
});

describe("shellFailureLogFields", () => {
	it("keeps the way out apart from a cause that carries a long path", () => {
		const hint = bundledShellBlockedHint(`C:\\${"d".repeat(200)}\\bash.exe`);
		const { cause, action } = shellFailureLogFields(`No bash shell found.\n${hint}`);
		expect(`${cause}; ${action}`).toBe(hint);
		expect(action).toContain("shellPath");
		expect(action?.length).toBeLessThan(200);
	});

	const dir = `C:\\${"d; ".repeat(80)}\\native\\shell\\win32-x64`;
	const reason = "Missing bash.exe; antivirus software may have quarantined the file";
	const allow = "allow bash.exe in your antivirus or security software if it was quarantined or blocked";
	const other = "or use Git for Windows, a bash on PATH or shellPath.";
	const actions = {
		npm: "reinstall with optional dependencies to restore it.",
		unpacking: `${allow}, delete that folder and restart to unpack it again, ${other}`,
		archive: `${allow} and extract the release archive again, ${other}`,
	} as const;
	it.each(
		(["npm", "unpacking", "archive"] as const).flatMap((install): [string, BundledShellFailure, string][] => [
			[`an invalid ${install} shell`, { kind: "invalid", dir, reason, install }, actions[install]],
			[`a missing ${install} shell`, { kind: "missing", searched: [dir], install }, actions[install]],
		]),
	)("logs the whole way out of %s, however long its path is", (_name, bundled, expected) => {
		const message = noBashShellMessage({ gitBashSearched: [], bundled });
		const { cause, action } = shellFailureLogFields(message);
		expect(action).toBe(expected);
		expect(action?.length).toBeLessThanOrEqual(200);
		expect(message.endsWith(`\n${cause}; ${action}`)).toBe(true);
	});
});
