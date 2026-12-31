import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as pin from "../../src/utils/bundled-shell-pin.generated.ts";
import { createDamageCheck, locateHostBundledShell } from "../../src/utils/bundled-shell.ts";
import { getShellConfig } from "../../src/utils/shell.ts";
import { answerStarts, type StartAnswer } from "./bundled-shell-starts.ts";

const CONTENT = { "bash.exe": "MZ bash", "sh.exe": "MZ sh", "tools/timeout.exe": "MZ timeout" };
const pinOf = (text: string) => ({ size: text.length, sha256: createHash("sha256").update(text).digest("hex") });
const files = {
	"bash.exe": pinOf(CONTENT["bash.exe"]),
	"sh.exe": pinOf(CONTENT["sh.exe"]),
	"tools/timeout.exe": pinOf(CONTENT["tools/timeout.exe"]),
};
const flipped = (text: string) => `${text.slice(0, -1)}${String.fromCharCode(text.charCodeAt(text.length - 1) ^ 1)}`;

let root: string;
let dir: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "bundled-shell-integrity-"));
	dir = join(root, "native", "shell", "win32-x64");
	mkdirSync(join(dir, "tools"), { recursive: true });
	for (const [name, text] of Object.entries(CONTENT)) writeFileSync(join(dir, name), text);
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ target: "win32-x64", files }));
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	rmSync(root, { recursive: true, force: true });
});

/** Replaces a file; tiny writes can share one tick of the file system's clock, which hashing ~76 MB never does. */
function replace(path: string, text: string): void {
	const before = statSync(path).ctimeMs;
	do writeFileSync(path, text);
	while (statSync(path).ctimeMs === before);
}

/** The shell files read while `run` runs. */
async function opened(run: () => Promise<unknown>): Promise<string[]> {
	const open = vi.spyOn(fs, "createReadStream");
	syncBuiltinESMExports();
	await run();
	const names = open.mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith(".exe"));
	open.mockRestore();
	syncBuiltinESMExports();
	return names.map((path) => path.slice(dir.length + 1).replaceAll("\\", "/"));
}

/** The functions of Node that hold this thread until they are done, called while `run` runs. */
async function heldBy(run: () => Promise<unknown>): Promise<string[]> {
	const called: string[] = [];
	for (const module of [fs, childProcess] as unknown as Record<string, (...args: unknown[]) => unknown>[])
		for (const name of Object.keys(module).filter(
			(key) => key.endsWith("Sync") && typeof module[key] === "function",
		)) {
			const real = module[name];
			vi.spyOn(module, name).mockImplementation((...args) => {
				called.push(name);
				return real?.(...args);
			});
		}
	syncBuiltinESMExports();
	await run();
	vi.restoreAllMocks();
	syncBuiltinESMExports();
	return called;
}

const denied = () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }));

/** Makes this process a win32 senpi beside the shell in `dir`; returns the programs it starts. */
function windowsHost(answer: () => StartAnswer = () => 0): string[] {
	const windows = { platform: "win32", arch: "x64", execPath: join(root, "senpi.exe") };
	for (const [key, value] of Object.entries(windows))
		Object.defineProperty(process, key, { configurable: true, value });
	vi.spyOn(pin as { BUNDLED_SHELL_PIN: unknown }, "BUNDLED_SHELL_PIN", "get").mockReturnValue({
		version: "1.0.0",
		artifacts: { "win32-x64": { files } },
	});
	return answerStarts(answer);
}

describe("the content of the bundled shell", () => {
	const own = ["platform", "arch", "execPath"].map(
		(key) => [key, Object.getOwnPropertyDescriptor(process, key)] as const,
	);
	afterEach(() => {
		for (const [key, descriptor] of own) if (descriptor) Object.defineProperty(process, key, descriptor);
	});

	it.each(["bash.exe", "sh.exe", "tools/timeout.exe"] as const)(
		"one flipped byte in %s makes the shell invalid before it is started",
		async (name) => {
			const started = windowsHost();
			writeFileSync(join(dir, name), flipped(CONTENT[name]));

			expect(await locateHostBundledShell()).toMatchObject({
				kind: "invalid",
				dir,
				reason: expect.stringMatching(new RegExp(`^${name}: .*pin 1\\.0\\.0`)),
			});
			expect(started).toEqual([]);
		},
	);

	it.each(["writable", "read-only"])(
		"is read once in a %s folder while every command asks a refused shell to start again, until it is allowed",
		async (folder) => {
			let answer: StartAnswer = { how: "error", code: "EACCES" };
			const started = windowsHost(() => answer);
			if (folder === "read-only") {
				vi.spyOn(fs.promises, "writeFile").mockImplementation(denied);
				syncBuiltinESMExports();
			}
			const isRefused = async () =>
				expect(await locateHostBundledShell()).toMatchObject({
					kind: "invalid",
					reason: "refused to start (EACCES)",
					blocked: true,
				});

			expect(await opened(isRefused)).toEqual(Object.keys(CONTENT));
			expect(await opened(isRefused)).toEqual([]);
			expect(await opened(isRefused)).toEqual([]);
			const bash = join(dir, "bash.exe");
			expect(started.filter((file) => file === bash)).toHaveLength(3);

			answer = 0;
			const isFound = async () => expect(await locateHostBundledShell()).toMatchObject({ kind: "found", dir });
			expect(await opened(isFound)).toEqual([]);
		},
	);

	// senpi#10005: one host serves many sessions, and the first command of a new shell reads ~76 MB and starts it.
	it("is checked without holding the thread, and once for commands that ask together", async () => {
		const started = windowsHost();
		vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
		// The default looks for a bash of the machine first, with a synchronous `where` (senpi#10059).
		vi.stubEnv("SENPI_WINDOWS_SHELL", "bundled");
		let read: string[] = [];
		const held = await heldBy(async () => {
			read = await opened(async () => {
				const shells = await Promise.all([getShellConfig(), getShellConfig(), getShellConfig()]);
				expect(shells.map(({ shell }) => shell)).toEqual(Array(3).fill(join(dir, "bash.exe")));
			});
		});
		expect(held).toEqual([]);
		expect(read).toEqual(Object.keys(CONTENT));
		expect(started).toHaveLength(1);
	});

	it("is checked without holding the thread on Linux too", async () => {
		const started = windowsHost();
		const host = join(root, "native", "shell", "linux-x64");
		const pinned = { bash: pinOf("ELF bash") };
		mkdirSync(host, { recursive: true });
		writeFileSync(join(host, "bash"), "ELF bash");
		writeFileSync(join(host, "manifest.json"), JSON.stringify({ target: "linux-x64", files: pinned }));
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.spyOn(pin as { BUNDLED_SHELL_PIN: unknown }, "BUNDLED_SHELL_PIN", "get").mockReturnValue({
			version: "1.0.0",
			artifacts: { "linux-x64": { files: pinned } },
		});
		vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
		let shell = "";
		const held = await heldBy(async () => {
			shell = (await getShellConfig()).shell;
		});
		expect(shell).toBe(join(host, "bash"));
		expect(held).toEqual([]);
		expect(started).toEqual(["/bin/sh"]);
	});

	it("is read once per install: neither the next command nor the next process reads it again", async () => {
		const first = createDamageCheck();
		expect(await opened(async () => expect(await first(dir, files)).toBeUndefined())).toEqual(Object.keys(CONTENT));
		expect(await opened(async () => expect(await first(dir, files)).toBeUndefined())).toEqual([]);
		expect(await opened(async () => expect(await createDamageCheck()(dir, files)).toBeUndefined())).toEqual([]);
	});

	it("is read again after a file was replaced, even with the old size and modification time", async () => {
		const check = createDamageCheck();
		const bash = join(dir, "bash.exe");
		utimesSync(bash, 1, 1);
		await check(dir, files);
		replace(bash, flipped(CONTENT["bash.exe"]));
		utimesSync(bash, 1, 1);

		expect(await check(dir, files)).toBe("bash.exe");
		expect(await createDamageCheck()(dir, files)).toBe("bash.exe");
	});

	it("is read again for another pin", async () => {
		await createDamageCheck()(dir, files);
		const next = { ...files, "sh.exe": { ...files["sh.exe"], sha256: "0".repeat(64) } };

		expect(await createDamageCheck()(dir, next)).toBe("sh.exe");
	});

	it("a damaged file is named without being read at every command, and a repaired one is accepted", async () => {
		const check = createDamageCheck();
		const timeout = join(dir, "tools/timeout.exe");
		writeFileSync(timeout, flipped(CONTENT["tools/timeout.exe"]));
		expect(await check(dir, files)).toBe("tools/timeout.exe");
		expect(await opened(async () => expect(await check(dir, files)).toBe("tools/timeout.exe"))).toEqual([]);
		expect(existsSync(join(dir, ".senpi-verified"))).toBe(false);

		replace(timeout, CONTENT["tools/timeout.exe"]);
		expect(await check(dir, files)).toBeUndefined();
	});

	it("is kept for the process alone when the folder cannot be written", async () => {
		vi.spyOn(fs.promises, "writeFile").mockImplementation(denied);
		syncBuiltinESMExports();
		const check = createDamageCheck();

		expect(await check(dir, files)).toBeUndefined();
		expect(await opened(async () => expect(await check(dir, files)).toBeUndefined())).toEqual([]);
		expect(await opened(async () => createDamageCheck()(dir, files))).toEqual(Object.keys(CONTENT));
	});

	it("a file that cannot be read is left to the start probe, and asked again", async () => {
		const check = createDamageCheck();
		const open = vi.spyOn(fs, "createReadStream").mockImplementation(() => {
			throw Object.assign(new Error("EPERM"), { code: "EPERM" });
		});
		syncBuiltinESMExports();
		expect(await check(dir, files)).toBeUndefined();
		open.mockRestore();
		syncBuiltinESMExports();

		expect(await opened(async () => check(dir, files))).toEqual(Object.keys(CONTENT));
	});
});
