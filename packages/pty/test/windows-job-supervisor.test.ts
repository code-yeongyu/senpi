import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
	decodeWindowsJobStart,
	isConsoleHost,
	isWindowsBatchFile,
	quoteWindowsArgument,
	remainingProgramPids,
	resolveWindowsCommand,
	windowsCommandLine,
	windowsEnvironmentBlock,
	WindowsJobEventReader,
} from "../runtime/windows-job-supervisor.mjs";
import {
	encodeWindowsJobStart,
	mergeChildEnvironment,
	newWindowsJobToken,
	openWindowsJobControl,
	resolveWindowsJobSupervisor,
	supervisorEnvironment,
	windowsJobPipeName,
	windowsJobSupervisorScriptPath,
} from "../src/windows-job-supervisor.ts";
import { windowsJobSupervisorSource } from "../src/windows-job-supervisor-source.ts";

const utf16 = (text: string) => Buffer.from(text, "utf16le");

describe("Windows job supervisor: argument quoting", () => {
	it("quotes by the MSVCRT rules Node uses on Windows", () => {
		const cases: Array<[string, string]> = [
			["", '""'],
			["echo", "echo"],
			["a b", '"a b"'],
			["a\tb", '"a\tb"'],
			['a"b', '"a\\"b"'],
			['"', '"\\""'],
			["a\\b", "a\\b"],
			["C:\\path with space\\", '"C:\\path with space\\\\"'],
			['C:\\path\\"x"', '"C:\\path\\\\\\"x\\""'],
			["\\\\server\\share\\file name", '"\\\\server\\share\\file name"'],
			["one two\\", '"one two\\\\"'],
			['\\"', '"\\\\\\""'],
		];
		for (const [input, expected] of cases) expect(quoteWindowsArgument(input), JSON.stringify(input)).toBe(expected);
	});

	it("joins argv so a parser splits it back to the same arguments", () => {
		const argv = ["C:\\Program Files\\Git\\bin\\bash.exe", "-c", 'echo "a b" & exit 0', ""];
		expect(windowsCommandLine(argv)).toBe('"C:\\Program Files\\Git\\bin\\bash.exe" -c "echo \\"a b\\" & exit 0" ""');
	});
});

describe("Windows job supervisor: command resolution", () => {
	const resolve = (
		command: string,
		options: {
			readonly cwd?: string;
			readonly env?: Record<string, string>;
			readonly fallbackEnv?: Record<string, string>;
			readonly files: readonly string[];
		},
	) => {
		const files = new Set(options.files);
		return resolveWindowsCommand({
			command,
			cwd: options.cwd ?? "C:\\work dir",
			env: options.env ?? {},
			fallbackEnv: options.fallbackEnv ?? {},
			isFile: (file) => files.has(file),
		});
	};

	it("keeps an absolute path unchanged, with either slash", () => {
		const backslash = "C:\\Program Files\\Shell\\bash.exe";
		const slash = "C:/Program Files/Shell/bash.exe";
		expect(resolve(backslash, { files: [backslash] })).toBe(backslash);
		expect(resolve(slash, { files: [slash] })).toBe(slash);
	});

	it("resolves a relative path against the child's cwd, with spaces and either slash", () => {
		expect(
			resolve("node_modules\\shell\\bash.exe", {
				cwd: "C:\\work dir",
				files: ["C:\\work dir\\node_modules\\shell\\bash.exe"],
			}),
		).toBe("C:\\work dir\\node_modules\\shell\\bash.exe");
		expect(resolve("bin/bash.exe", { cwd: "C:\\work dir", files: ["C:\\work dir\\bin/bash.exe"] })).toBe(
			"C:\\work dir\\bin/bash.exe",
		);
		expect(resolve("\\tools\\bash.exe", { cwd: "C:\\work dir", files: ["C:\\tools\\bash.exe"] })).toBe(
			"C:\\tools\\bash.exe",
		);
	});

	it("resolves drive-relative paths against the cwd's drive", () => {
		expect(resolve("D:bin\\bash.exe", { cwd: "D:\\work dir", files: ["D:\\work dir\\bin\\bash.exe"] })).toBe(
			"D:\\work dir\\bin\\bash.exe",
		);
		expect(resolve("D:bin\\bash.exe", { cwd: "C:\\work dir", files: ["D:bin\\bash.exe"] })).toBe("D:bin\\bash.exe");
	});

	it("searches a bare name in the child's cwd, then the child's Path entries, then .com and .exe", () => {
		expect(
			resolve("cmd.exe", {
				env: { Path: "C:\\Windows\\System32" },
				files: ["C:\\work dir\\cmd.exe", "C:\\Windows\\System32\\cmd.exe"],
			}),
		).toBe("C:\\work dir\\cmd.exe");
		expect(
			resolve("cmd.exe", {
				env: { Path: "C:\\Windows\\System32", NoDefaultCurrentDirectoryInExePath: "" },
				files: ["C:\\work dir\\cmd.exe", "C:\\Windows\\System32\\cmd.exe"],
			}),
		).toBe("C:\\Windows\\System32\\cmd.exe");
		expect(
			resolve("tool", {
				env: { pAtH: 'C:\\missing;"D:\\Program Files\\Tools";D:/more' },
				files: ["D:\\Program Files\\Tools\\tool.exe", "D:\\Program Files\\Tools\\tool.com", "D:/more\\tool.exe"],
			}),
		).toBe("D:\\Program Files\\Tools\\tool.com");
		expect(
			resolve("tool", { env: {}, fallbackEnv: { PATH: "C:\\fallback" }, files: ["C:\\fallback\\tool.exe"] }),
		).toBe("C:\\fallback\\tool.exe");
		expect(
			resolve("run.exe", {
				files: ["C:\\work dir\\run.exe", "C:\\work dir\\run.exe.com"],
			}),
		).toBe("C:\\work dir\\run.exe");
	});

	it("finds nothing for an empty name, a dot, a missing relative path or a name absent from cwd and PATH", () => {
		expect(resolve("", { files: [] })).toBeUndefined();
		expect(resolve(".", { files: [] })).toBeUndefined();
		expect(resolve("missing\\tool.exe", { files: [] })).toBeUndefined();
		expect(resolve("missing-tool", { env: { PATH: "C:\\nowhere" }, files: [] })).toBeUndefined();
	});
});

describe("Windows job supervisor: batch files", () => {
	it("refuses .bat and .cmd names like Node, ignoring case, trailing dots and spaces", () => {
		for (const name of [
			"run.bat",
			"run.BAT",
			"run.cmd",
			"run.Cmd.",
			"run.bat ",
			"dir\\run.bat..  ",
			".bat",
			"x.y.cmd",
		])
			expect(isWindowsBatchFile(name), name).toBe(true);
		for (const name of ["", "run", "run.bat.txt", "run.exe", "run.cmdx", "run.c md", "dir.bat\\run"])
			expect(isWindowsBatchFile(name), name).toBe(false);
	});
});

describe("Windows job supervisor: environment block", () => {
	it("sorts names case-insensitively, keeps the last spelling of a duplicate and ends with two NULs", () => {
		const block = windowsEnvironmentBlock({
			zeta: "last",
			Alpha: "first",
			PATH: "old",
			Path: "new",
			EMPTY: "",
		});
		expect(Buffer.from(block).equals(utf16("Alpha=first\0EMPTY=\0Path=new\0zeta=last\0\0"))).toBe(true);
	});

	it("writes an empty environment as the two terminating NULs only", () => {
		expect(Buffer.from(windowsEnvironmentBlock({}))).toEqual(Buffer.alloc(4));
		expect(Buffer.from(windowsEnvironmentBlock({ UNSET: undefined }))).toEqual(Buffer.alloc(4));
	});
});

describe("Windows job supervisor: control pipe protocol", () => {
	it("round-trips the start message, including long commands, non-ASCII env and args", () => {
		const start = {
			command: "C:\\Program Files\\Git\\bin\\bash.exe",
			args: ["-c", `echo ${"x".repeat(40_000)} 한글`],
			cwd: "C:\\작업\\dir",
			env: { Path: "C:\\Windows", TOKEN_VAR: "값", BUN_OPTIONS: "--smol" },
			parentPid: 4242,
			pipe: windowsJobPipeName("abc"),
		};
		const frame = encodeWindowsJobStart(start);
		expect(frame.readUInt32LE(0)).toBe(frame.byteLength - 4);
		expect(decodeWindowsJobStart(frame.subarray(4))).toEqual({ ...start, env: start.env });
	});

	it("counts only real programs in a job, ignoring the supervisor and a leftover conhost", () => {
		const images: Record<number, string | null> = {
			10: "bun.exe",
			11: "conhost.exe",
			12: "node.exe",
			13: null,
			14: "",
		};
		expect(remainingProgramPids([10, 11, 12, 13, 14], (pid) => images[pid] as string | null, 10)).toEqual([12, 14]);
		expect(remainingProgramPids([10, 11], (pid) => images[pid] as string | null, 10)).toEqual([]);
		expect(isConsoleHost("CONHOST.EXE")).toBe(true);
		expect(isConsoleHost("node.exe")).toBe(false);
	});

	it("reads events split across chunks and ignores unframed noise", () => {
		const reader = new WindowsJobEventReader();
		expect(reader.push('{"event":"started","pid":17}\n{"event":"ex')).toEqual([{ event: "started", pid: 17 }]);
		expect(reader.push('it","code":0}\nnot json\n{"event":"emptied"}\n{"event":"error","message":"boom"}\n')).toEqual(
			[{ event: "exit", code: 0 }, { event: "emptied" }, { event: "error", message: "boom", stage: "launched" }],
		);
		expect(
			reader.push(
				'{"event":"error","stage":"shell","message":"no process"}\n{"event":"error","stage":"shell","message":"no file","errno":"ENOENT"}\n',
			),
		).toEqual([
			{ event: "error", message: "no process", stage: "shell" },
			{ event: "error", message: "no file", stage: "shell", errno: "ENOENT" },
		]);
		expect(reader.push("")).toEqual([]);
	});
});

describe("Windows job supervisor: resolution and isolation", () => {
	it("resolves the compiled binary, Bun runtime and Node-with-Bun cases, and none on Node without Bun", () => {
		expect(
			resolveWindowsJobSupervisor({
				platform: "win32",
				versions: { bun: "1.5.0" },
				execPath: "C:\\senpi\\pi.exe",
				importMetaUrl: "file:///$bunfs/root/x.js",
			}),
		).toEqual({ kind: "bun-binary", path: "C:\\senpi\\pi.exe" });
		expect(
			resolveWindowsJobSupervisor({
				platform: "win32",
				versions: { bun: "1.5.0" },
				execPath: "C:\\Bun\\bun.exe",
				importMetaUrl: "file:///C:/x.js",
			}),
		).toEqual({ kind: "bun", path: "C:\\Bun\\bun.exe" });
		expect(
			resolveWindowsJobSupervisor({
				platform: "win32",
				versions: {},
				env: { PATH: "C:\\Windows;C:\\Tools" },
				home: "C:\\Users\\u",
				exists: (path) => path === "C:\\Tools\\bun.exe",
			}),
		).toEqual({ kind: "bun", path: "C:\\Tools\\bun.exe" });
		expect(
			resolveWindowsJobSupervisor({
				platform: "win32",
				versions: {},
				env: { PATH: "C:\\Windows" },
				home: "C:\\Users\\u",
				exists: () => false,
			}),
		).toBeUndefined();
		expect(
			resolveWindowsJobSupervisor({
				platform: "linux",
				versions: {},
				env: { PATH: "/usr/bin" },
				exists: () => true,
			}),
		).toBeUndefined();
	});

	it("keeps the supervisor's environment separate from the user shell's", () => {
		const userEnv = {
			Path: "C:\\Windows",
			SystemRoot: "C:\\Windows",
			BUN_OPTIONS: "--smol --preload=evil",
			NODE_OPTIONS: "--require evil",
			BUN_BE_BUN: "0",
			SECRET: "user-value",
		};
		const compiled = supervisorEnvironment({ kind: "bun-binary", path: "C:\\senpi\\pi.exe" }, userEnv, "job-secret");
		expect(compiled.BUN_BE_BUN).toBe("1");
		expect(compiled.SENPI_JOB_SECRET).toBe("job-secret");
		expect(compiled.BUN_OPTIONS).toBeUndefined();
		expect(compiled.NODE_OPTIONS).toBeUndefined();
		expect(compiled.SECRET).toBeUndefined();
		expect(compiled.SystemRoot).toBe("C:\\Windows");
		const installed = supervisorEnvironment({ kind: "bun", path: "C:\\Bun\\bun.exe" }, userEnv, "job-secret");
		expect(installed.BUN_BE_BUN).toBeUndefined();
		expect(installed.SENPI_JOB_SECRET).toBe("job-secret");

		const child = mergeChildEnvironment(
			{ SECRET: "override", Path: "C:\\Tools", DELETE_ME: undefined },
			{
				PATH: "C:\\Windows",
				DELETE_ME: "gone",
				BUN_OPTIONS: "--smol",
			},
		);
		expect(child).toEqual({ Path: "C:\\Tools", SECRET: "override", BUN_OPTIONS: "--smol" });
	});

	it("runs the shipped file in place for npm and writes an embedded copy only for a compiled binary", () => {
		const original = fileURLToPath(new URL("../runtime/windows-job-supervisor.mjs", import.meta.url));
		const shipped = readFileSync(original, "utf8");
		expect(windowsJobSupervisorSource()).toBe(shipped);
		expect(windowsJobSupervisorScriptPath({ compiled: false })).toBe(original);

		const directory = mkdtempSync(join(tmpdir(), "senpi-job-supervisor-"));
		try {
			const first = windowsJobSupervisorScriptPath({ compiled: true, directory });
			const second = windowsJobSupervisorScriptPath({ compiled: true, directory });
			expect(second).toBe(first);
			expect(first.startsWith(directory)).toBe(true);
			expect(readFileSync(first, "utf8")).toBe(shipped);
			if (process.platform !== "win32") expect(statSync(first).mode & 0o777).toBe(0o600);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
		expect(newWindowsJobToken()).toMatch(/^[0-9a-f]{32}$/);
	});

	it.skipIf(process.platform === "win32")(
		"gives the control pipe to nobody until the client proves the secret",
		async () => {
			const directory = mkdtempSync(join(tmpdir(), "senpi-job-control-"));
			const socketPath = join(directory, "control.sock");
			const secret = newWindowsJobToken();
			const control = openWindowsJobControl(socketPath, secret);
			try {
				const stranger = connect(socketPath);
				let strangerBytes = 0;
				stranger.on("data", (chunk: Buffer) => {
					strangerBytes += chunk.byteLength;
				});
				const strangerClosed = new Promise<void>((resolve) => stranger.once("close", resolve));
				stranger.write("not-the-secret\n");
				await strangerClosed;
				expect(strangerBytes).toBe(0);

				const silent = connect(socketPath);
				await new Promise<void>((resolve, reject) => {
					silent.once("connect", resolve);
					silent.once("error", reject);
				});
				const real = connect(socketPath);
				await new Promise<void>((resolve, reject) => {
					real.once("connect", resolve);
					real.once("error", reject);
				});
				real.write(`${secret}\n`);
				const socket = await control.connected;
				socket.write("start-frame");
				const received = await new Promise<Buffer>((resolve) => real.once("data", resolve));
				expect(received.toString("utf8")).toBe("start-frame");

				const late = connect(socketPath);
				await new Promise<void>((resolve, reject) => {
					late.once("connect", resolve);
					late.once("error", reject);
				});
				const lateClosed = new Promise<void>((resolve) => late.once("close", resolve));
				late.write(`${secret}\n`);
				await lateClosed;

				silent.destroy();
				real.destroy();
			} finally {
				control.close?.();
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it("keeps the embedded source in a compiled Bun build", () => {
		if (spawnSync("bun", ["--version"], { encoding: "utf8" }).status !== 0) return;
		const directory = mkdtempSync(join(tmpdir(), "senpi-job-embed-"));
		try {
			const sourceModule = pathToFileURL(
				fileURLToPath(new URL("../src/windows-job-supervisor-source.ts", import.meta.url)),
			).href;
			const entry = join(directory, "entry.ts");
			writeFileSync(
				entry,
				`import { windowsJobSupervisorSource } from ${JSON.stringify(sourceModule)};\n` +
					`process.stdout.write(String(windowsJobSupervisorSource().length));\n`,
			);
			const output = join(directory, "embedded-job-supervisor");
			const build = spawnSync("bun", ["build", "--compile", entry, "--outfile", output], {
				encoding: "utf8",
				cwd: directory,
				windowsHide: true,
			});
			expect(build.status, build.stderr).toBe(0);
			const run = spawnSync(output, [], { encoding: "utf8", cwd: directory, windowsHide: true });
			expect(run.status, run.stderr).toBe(0);
			expect(run.stdout).toBe(String(windowsJobSupervisorSource().length));
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
