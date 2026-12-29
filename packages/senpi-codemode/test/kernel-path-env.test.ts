import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundledShellBlockedHint, CONFIG_DIR_NAME, ProjectTrustStore, SettingsManager } from "@code-yeongyu/senpi";
import {
	BUNDLED_BASH,
	BUNDLED_DIR,
	bundledShellIn,
	modelAnswers,
} from "../../agent/test/harness/shell-resolve-model.ts";
import { KERNEL_BASH_ENV, kernelShellEnv, sessionShellPath } from "../src/extension/kernel-path-env.ts";

// A Windows disk in memory: paths compare as Windows does (case-insensitive, either slash, `.`/`..` resolved), and a
// relative path resolves against the kernel's working directory, as CreateProcess and existsSync would.
function windowsDisk(...files: string[]): (path: string) => boolean {
	const key = (path: string) => win32.normalize(path).toLowerCase();
	const present = new Set(files.map(key));
	return (path) => present.has(key(path));
}

// Bare-name lookup as libuv (Bun/Node spawn) and `where` do it on Windows: `;` PATH, first directory wins, PATHEXT `.exe`.
function windowsWhich(name: string, path: string, isFile: (path: string) => boolean): string | undefined {
	return path
		.split(";")
		.filter(Boolean)
		.map((dir) => win32.join(dir, `${name}.exe`))
		.find(isFile);
}

const unchangedEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => env;
const SYSTEM32 = String.raw`C:\Windows\System32`;
const GIT_CMD = String.raw`C:\Program Files\Git\cmd`;
const GIT_BIN = String.raw`C:\Program Files\Git\bin`;
const GIT_BASH = String.raw`C:\Program Files\Git\bin\bash.exe`;
const INHERITED_PATH = [SYSTEM32, GIT_CMD].join(";");
const WSL_LAUNCHER = win32.join(SYSTEM32, "bash.exe");
const GIT_INSTALL = [GIT_BASH, win32.join(GIT_BIN, "sh.exe"), win32.join(GIT_CMD, "git.exe")];
const BUNDLED_SH = win32.join(BUNDLED_DIR, "sh.exe");
const NO_BASH = { [KERNEL_BASH_ENV]: "" };

const windowsEnv = (env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
	Path: INHERITED_PATH,
	SystemRoot: String.raw`C:\Windows`,
	...env,
});

describe("kernelShellEnv (omo#10894)", () => {
	it("puts the Git for Windows bin directory first on win32 so a bare bash resolves to Git Bash, not the WSL launcher", async () => {
		const isFile = windowsDisk(WSL_LAUNCHER, ...GIT_INSTALL);
		expect(windowsWhich("bash", INHERITED_PATH, isFile)).toBe(WSL_LAUNCHER);

		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: String.raw`C:\Program Files` }),
			isFile,
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([GIT_BIN, SYSTEM32, GIT_CMD]);
		expect(windowsWhich("bash", entry.Path ?? "", isFile)).toBe(GIT_BASH);
		expect(windowsWhich("sh", entry.Path ?? "", isFile)).toBe(win32.join(GIT_BIN, "sh.exe"));
		expect(entry[KERNEL_BASH_ENV]).toBe(GIT_BASH);
	});

	it("keeps the Git Bash directory once when PATH already lists it later", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				Path: [SYSTEM32, GIT_BIN.toUpperCase(), GIT_CMD].join(";"),
				ProgramFiles: String.raw`C:\Program Files`,
			}),
			isFile: windowsDisk(...GIT_INSTALL),
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([GIT_BIN, SYSTEM32, GIT_CMD]);
	});

	// senpi#3989 security read N1: the kernel always gets the session's answer, so an inherited name never applies.
	it("names an empty bash on win32 when the only bash on PATH is the WSL launcher", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ [KERNEL_BASH_ENV]: String.raw`C:\inherited\bash.exe` }),
			isFile: windowsDisk(WSL_LAUNCHER, String.raw`C:\inherited\bash.exe`),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
	});

	it("names Git Bash before the bundled shell when shellPath is system (senpi#10005)", async () => {
		const named = async (shellPath: string | undefined) =>
			(
				await kernelShellEnv({
					platform: "win32",
					env: windowsEnv({ ProgramFiles: String.raw`C:\Program Files` }),
					readShellPath: () => shellPath,
					isFile: windowsDisk(...GIT_INSTALL),
					locateBundled: () => bundledShellIn("ok"),
					withBundledBun: unchangedEnv,
				})
			)[KERNEL_BASH_ENV];

		expect([await named(undefined), await named("system")]).toEqual([BUNDLED_BASH, GIT_BASH]);
	});

	it("skips the Store's WSL alias on PATH", async () => {
		const alias = String.raw`C:\Users\Jane\AppData\Local\Microsoft\WindowsApps\bash.exe`;
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ Path: win32.dirname(alias), SENPI_WINDOWS_SHELL: "installed" }),
			isFile: windowsDisk(alias),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toMatchObject({ [KERNEL_BASH_ENV]: "" });
	});

	it("never names a configured WSL launcher", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			readShellPath: () => WSL_LAUNCHER,
			isFile: windowsDisk(WSL_LAUNCHER),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
	});

	// senpi#3989 security read N2: the launcher is found under %SystemRoot% however it is spelled.
	it("skips the WSL launcher under a renamed %SystemRoot% with a trailing backslash and under a dotted PATH entry", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				SystemRoot: "D:\\WinNT\\",
				Path: ["D:\\WinNT\\System32\\", String.raw`d:/winnt/Sysnative`, "C:/Windows/System32/../System32"].join(
					";",
				),
			}),
			isFile: windowsDisk(
				String.raw`D:\WinNT\System32\bash.exe`,
				String.raw`D:\WinNT\Sysnative\bash.exe`,
				WSL_LAUNCHER,
			),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
	});

	// senpi#3990: the bash tool's last step runs `where bash.exe` synchronously (up to 5 s) and the WSL launcher it
	// usually finds first was then discarded; the kernel scans PATH itself and skips the launcher.
	it("finds a bash later on PATH past the WSL launcher without running where", async () => {
		const usrBin = String.raw`C:\msys64\usr\bin`;
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ Path: [SYSTEM32, usrBin].join(";") }),
			isFile: windowsDisk(
				WSL_LAUNCHER,
				win32.join(usrBin, "bash.exe"),
				win32.join(usrBin, "sh.exe"),
				win32.join(usrBin, "find.exe"),
			),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({
			[KERNEL_BASH_ENV]: win32.join(usrBin, "bash.exe"),
		});
	});

	// senpi#3989 security read N3: a directory that happens to hold bash.exe and sh.exe (a shim directory) is named to
	// Python but never moved ahead of System32 for every kernel child.
	it("names a bash found on PATH but never moves its directory first, even when it holds bash.exe and sh.exe", async () => {
		const shims = String.raw`C:\Users\me\scoop\shims`;
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ Path: [SYSTEM32, shims].join(";") }),
			isFile: windowsDisk(WSL_LAUNCHER, win32.join(shims, "bash.exe"), win32.join(shims, "sh.exe")),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: win32.join(shims, "bash.exe") });
	});

	// senpi#3989 security read F1: a relative PATH entry is the kernel's working directory, a project the agent works in;
	// its bash.exe is never named or promoted.
	it("ignores relative PATH entries, so a project's own bash.exe and sh.exe are never named or put first", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				Path: [".", String.raw`.\node_modules\.bin`, SYSTEM32, "tools"].join(";"),
			}),
			isFile: windowsDisk(
				"bash.exe",
				"sh.exe",
				String.raw`node_modules\.bin\bash.exe`,
				String.raw`node_modules\.bin\sh.exe`,
				String.raw`tools\bash.exe`,
				WSL_LAUNCHER,
			),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
	});

	it("never names or puts first a relative configured shellPath", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ SENPI_GIT_BASH_PATH: String.raw`tools\bash.exe` }),
			isFile: windowsDisk(String.raw`tools\bash.exe`, String.raw`tools\sh.exe`),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
	});

	// senpi#3989 security read N5: a network or device PATH entry is never probed, so creating a runtime never waits on it.
	it("never probes a UNC or device PATH entry", async () => {
		const probed: string[] = [];
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				Path: [String.raw`\\server\share\bin`, String.raw`\\?\C:\tools`, String.raw`\\.\C:\tools`, SYSTEM32].join(
					";",
				),
			}),
			isFile: (path) => {
				probed.push(path);
				return true;
			},
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
		expect(probed.filter((path) => path.startsWith("\\\\"))).toEqual([]);
	});

	it("puts the configured shellPath's Git bin first, over SENPI_GIT_BASH_PATH and the default Git install", async () => {
		const portableBin = String.raw`D:\PortableGit\bin`;
		const portableBash = win32.join(portableBin, "bash.exe");
		const overrideBash = String.raw`D:\OverrideGit\bin\bash.exe`;
		const isFile = windowsDisk(...GIT_INSTALL, portableBash, win32.join(portableBin, "sh.exe"), overrideBash);

		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				ProgramFiles: String.raw`C:\Program Files`,
				SENPI_GIT_BASH_PATH: overrideBash,
			}),
			readShellPath: () => portableBash,
			isFile,
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([portableBin, SYSTEM32, GIT_CMD]);
		expect(windowsWhich("bash", entry.Path ?? "", isFile)).toBe(portableBash);
		expect(entry[KERNEL_BASH_ENV]).toBe(portableBash);
	});

	it("puts SENPI_GIT_BASH_PATH's Git bin first, over the default Git install", async () => {
		const overrideBin = String.raw`D:\OverrideGit\bin`;
		const overrideBash = win32.join(overrideBin, "bash.exe");

		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				ProgramFiles: String.raw`C:\Program Files`,
				SENPI_GIT_BASH_PATH: overrideBash,
			}),
			isFile: windowsDisk(...GIT_INSTALL, overrideBash, win32.join(overrideBin, "sh.exe")),
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([overrideBin, SYSTEM32, GIT_CMD]);
		expect(entry[KERNEL_BASH_ENV]).toBe(overrideBash);
	});

	it("names nothing when the configured shellPath is missing, as the bash tool refuses it", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: String.raw`C:\Program Files` }),
			readShellPath: () => String.raw`D:\missing\bash.exe`,
			isFile: windowsDisk(...GIT_INSTALL),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual(NO_BASH);
	});

	it("leaves PATH unchanged but still names the bash tool's bash when it lives in a usr\\bin with coreutils", async () => {
		const usrBin = String.raw`C:\msys64\usr\bin`;
		const usrBash = win32.join(usrBin, "bash.exe");

		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			readShellPath: () => usrBash,
			isFile: windowsDisk(usrBash, ...["sh", "find", "sort"].map((name) => win32.join(usrBin, `${name}.exe`))),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: usrBash });
	});

	it("leaves PATH unchanged but still names the bash tool's bash when no sh.exe sits beside it", async () => {
		const lone = String.raw`C:\tools\bash.exe`;

		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			readShellPath: () => lone,
			isFile: windowsDisk(lone),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: lone });
	});

	// senpi#3990: shellPath only matters on win32, so the settings files are never read elsewhere.
	it.each(["darwin", "linux"] as const)(
		"leaves PATH unchanged on %s and never reads the shellPath setting",
		async (platform) => {
			const entry = await kernelShellEnv({
				platform,
				env: {
					PATH: "/usr/bin:/bin",
					ProgramFiles: String.raw`C:\Program Files`,
				},
				readShellPath: () => {
					throw new Error(`shellPath read on ${platform}`);
				},
				isFile: windowsDisk(...GIT_INSTALL),
				withBundledBun: unchangedEnv,
			});

			expect(entry).toEqual({});
		},
	);

	it("names and promotes the validated bundled shell when no Git Bash is available", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ Path: [SYSTEM32, GIT_CMD].join(";") }),
			isFile: windowsDisk(WSL_LAUNCHER, BUNDLED_BASH, BUNDLED_SH),
			locateBundled: () => bundledShellIn("ok"),
			withBundledBun: unchangedEnv,
		});

		expect(entry.Path?.split(";")).toEqual([BUNDLED_DIR, SYSTEM32, GIT_CMD]);
		expect(entry[KERNEL_BASH_ENV]).toBe(BUNDLED_BASH);
	});

	it("honors bundled mode and does not fall through to Git Bash", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({
				ProgramFiles: String.raw`C:\Program Files`,
				SENPI_WINDOWS_SHELL: "bundled",
			}),
			isFile: windowsDisk(...GIT_INSTALL, BUNDLED_BASH, BUNDLED_SH),
			locateBundled: () => bundledShellIn("ok"),
			withBundledBun: unchangedEnv,
		});

		expect(entry[KERNEL_BASH_ENV]).toBe(BUNDLED_BASH);
		expect(entry.Path?.split(";")[0]).toBe(BUNDLED_DIR);
	});

	it("does not promote a bundled shell directory that would shadow System32 tools", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			isFile: windowsDisk(BUNDLED_BASH, BUNDLED_SH, win32.join(BUNDLED_DIR, "timeout.exe")),
			locateBundled: () => bundledShellIn("ok"),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: BUNDLED_BASH });
	});

	it("does not promote a bundled shell directory without sh.exe", async () => {
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv(),
			isFile: windowsDisk(BUNDLED_BASH),
			locateBundled: () => bundledShellIn("ok"),
			withBundledBun: unchangedEnv,
		});

		expect(entry).toEqual({ [KERNEL_BASH_ENV]: BUNDLED_BASH });
	});

	it("in bundled mode throws the searched paths, or the hint for a refused start", async () => {
		const failure = async (state: "absent" | "corrupt") => {
			try {
				await kernelShellEnv({
					platform: "win32",
					env: windowsEnv({ ProgramFiles: String.raw`C:\Program Files`, SENPI_WINDOWS_SHELL: "bundled" }),
					isFile: windowsDisk(...GIT_INSTALL),
					locateBundled: () => bundledShellIn(state),
					withBundledBun: unchangedEnv,
				});
				return "started";
			} catch (error) {
				return error instanceof Error ? error.message : String(error);
			}
		};

		expect(await failure("absent")).toContain(BUNDLED_DIR);
		expect((await failure("corrupt")).endsWith(bundledShellBlockedHint(join(BUNDLED_DIR, "bash.exe")))).toBe(true);
	});

	it("in auto mode names nothing for a refused start and logs the hint once", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "kernel-blocked-shell-"));
		try {
			const entry = await kernelShellEnv({
				platform: "win32",
				env: windowsEnv(),
				isFile: windowsDisk(),
				locateBundled: () => bundledShellIn("corrupt"),
				withBundledBun: unchangedEnv,
				agentDir,
			});
			const lines = readFileSync(join(agentDir, "logs", "session.log"), "utf8")
				.trim()
				.split("\n");
			const { event, cause, action } = JSON.parse(lines[0] ?? "");

			expect(entry).toEqual(NO_BASH);
			expect(lines).toHaveLength(1);
			expect(event).toBe("bundled_shell_blocked");
			expect(`${cause}; ${action}`).toBe(bundledShellBlockedHint(BUNDLED_BASH));
		} finally {
			rmSync(agentDir, { recursive: true, force: true });
		}
	});

	it("composes with the bundled bun PATH entry", async () => {
		const bunDir = String.raw`C:\senpi\bin`;
		const entry = await kernelShellEnv({
			platform: "win32",
			env: windowsEnv({ ProgramFiles: String.raw`C:\Program Files` }),
			isFile: windowsDisk(...GIT_INSTALL),
			withBundledBun: (env) => ({ ...env, Path: [bunDir, env.Path].join(";") }),
		});

		expect(entry.Path?.split(";")).toEqual([GIT_BIN, bunDir, SYSTEM32, GIT_CMD]);
	});
});

it("answers as the shell-resolve model for all 1296 kernel machines (senpi#9395)", async () => {
	const pathDir = String.raw`C:\msys64\bin`;
	const pathBash = win32.join(pathDir, "bash.exe");
	const custom = String.raw`D:\custom\bash.exe`;
	const override = String.raw`D:\override\bash.exe`;
	const names = new Map([
		[custom, "configured"],
		[override, "configured"],
		[GIT_BASH, "git-bash"],
		[pathBash, "path-bash"],
		[WSL_LAUNCHER, "wsl-bash"],
		[BUNDLED_BASH, "bundled"],
	]);
	const machines = modelAnswers("kernel");
	const wrong = [];
	for (const { facts, expected } of machines) {
		const options = {
			platform: facts.platform === "win32" ? ("win32" as const) : ("linux" as const),
			env: windowsEnv({
				ProgramFiles: String.raw`C:\Program Files`,
				Path: [SYSTEM32, ...(facts.pathBash === "real" ? [pathDir] : [])].join(";"),
				SENPI_WINDOWS_SHELL: facts.mode,
				...(facts.override === "unset" ? {} : { SENPI_GIT_BASH_PATH: override }),
			}),
			readShellPath: () => (facts.custom === "unset" ? undefined : custom),
			isFile: windowsDisk(
				...(facts.gitBash === "yes" ? GIT_INSTALL : []),
				...(facts.pathBash === "real" ? [pathBash] : []),
				...(facts.pathBash.startsWith("wsl") ? [WSL_LAUNCHER] : []),
				...(facts.custom === "ok" ? [custom] : []),
				...(facts.override === "ok" ? [override] : []),
			),
			locateBundled: () => bundledShellIn(facts.bundled),
			withBundledBun: unchangedEnv,
		};
		let answer: string | undefined;
		try {
			const named = (await kernelShellEnv(options))[KERNEL_BASH_ENV];
			answer = named ? names.get(named) : "none";
		} catch {
			answer = "error";
		}
		if (answer !== expected) wrong.push({ ...facts, expected, answer });
	}
	expect(machines).toHaveLength(1296);
	expect(wrong).toEqual([]);
});

describe("sessionShellPath (omo#10894)", () => {
	let root: string;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "session-shell-path-"));
		agentDir = join(root, "agent");
		project = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(project, CONFIG_DIR_NAME), { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellPath: "C:\\global\\bash.exe" }));
		writeFileSync(
			join(project, CONFIG_DIR_NAME, "settings.json"),
			JSON.stringify({ shellPath: "C:\\project\\bash.exe" }),
		);
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("reads the session's agent dir and, for a trusted project, its project setting, as the bash tool does", async () => {
		await new ProjectTrustStore(agentDir).set(project, true);
		expect(
			sessionShellPath({
				cwd: project,
				agentDir,
				isProjectTrusted: () => true,
			}),
		).toBe("C:\\project\\bash.exe");
	});

	it("keeps the session's agent-dir setting for a trust nobody decided", () => {
		expect(
			sessionShellPath({
				cwd: project,
				agentDir,
				isProjectTrusted: () => true,
			}),
		).toBe("C:\\global\\bash.exe");
	});

	it.each([
		["a saved trust", true, "C:\\project\\bash.exe"],
		["a trust nobody decided", undefined, "C:\\global\\bash.exe"],
	])("on Windows names the bash tool's shell to the kernel, with %s", async (_name, saved, shell) => {
		if (saved !== undefined) await new ProjectTrustStore(agentDir).set(project, saved);
		const session = { cwd: project, agentDir, isProjectTrusted: () => true };
		const bashTool = SettingsManager.create(project, agentDir, { projectTrusted: true }).getShellPath();

		const entry = await kernelShellEnv({
			env: windowsEnv(),
			platform: "win32",
			isFile: windowsDisk("C:\\project\\bash.exe", "C:\\global\\bash.exe"),
			withBundledBun: unchangedEnv,
			readShellPath: () => sessionShellPath(session),
		});

		expect([bashTool, entry[KERNEL_BASH_ENV]]).toEqual([shell, shell]);
	});

	it("ignores an untrusted project's shellPath and keeps the session's agent-dir setting", () => {
		expect(
			sessionShellPath({
				cwd: project,
				agentDir,
				isProjectTrusted: () => false,
			}),
		).toBe("C:\\global\\bash.exe");
	});
});
