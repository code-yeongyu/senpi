import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { ExecFileProbe } from "../src/interpreters/detect.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import { minimumPython } from "../src/interpreters/version-probe.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

function versions(outputs: Readonly<Record<string, string>>): ExecFileProbe {
	return async (command, args) => {
		const output = outputs[[command, ...args].join(" ")];
		if (output === undefined) throw new Error("ENOENT");
		return { stdout: output, stderr: "" };
	};
}

describe("Python 3.11 minimum (senpi#9929)", () => {
	it("skips a Python 3.10 python3 and uses a newer python later on the candidate list", async () => {
		const detector = createInterpreterDetector({
			platform: "darwin",
			resolveCommandPath: () => undefined,
			execFile: versions({ "python3 --version": "Python 3.10.6", "python --version": "Python 3.12.1" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "python", version: "3.12.1" });
	});

	it("names the version and the minimum when every candidate is older than 3.11", async () => {
		const detector = createInterpreterDetector({
			platform: "darwin",
			resolveCommandPath: () => undefined,
			execFile: versions({ "python3 --version": "Python 3.10.6" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({
			ok: false,
			reason:
				"python3 is Python 3.10.6; the Python kernel needs Python 3.11 or newer; install a newer Python or set languages.pyInterpreter",
		});
	});

	it("refuses an explicit languages.pyInterpreter that is older than 3.11", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: () => undefined,
			execFile: versions({ "/opt/py310/bin/python3 --version": "Python 3.10.22" }),
		});

		await expect(detector.detectExplicit("/opt/py310/bin/python3")).resolves.toEqual({
			ok: false,
			reason:
				'languages.pyInterpreter "/opt/py310/bin/python3" is Python 3.10.22; the Python kernel needs Python 3.11 or newer; Python is unavailable in this session',
		});
	});

	it("accepts 3.11 and later, including two-digit minor versions", async () => {
		for (const version of ["3.11.0", "3.15.2", "4.0.0"]) {
			const detector = createInterpreterDetector({
				platform: "linux",
				resolveCommandPath: () => undefined,
				execFile: versions({ "python3 --version": `Python ${version}` }),
			});
			await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "python3", version });
		}
	});

	it("uses python3.12 when python3 is 3.10 and python3.12 is newer", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) =>
				command === "python3" || command === "python3.12" ? `/usr/bin/${command}` : undefined,
			execFile: versions({ "python3 --version": "Python 3.10.6", "python3.12 --version": "Python 3.12.1" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({
			ok: true,
			path: "python3.12",
			version: "3.12.1",
			resolvedPath: "/usr/bin/python3.12",
		});
	});

	it("uses python3.13 before python3.11 when both are installed", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) =>
				command === "python3.13" || command === "python3.11" ? `/usr/bin/${command}` : undefined,
			execFile: versions({ "python3.13 --version": "Python 3.13.2", "python3.11 --version": "Python 3.11.9" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({
			ok: true,
			path: "python3.13",
			version: "3.13.2",
			resolvedPath: "/usr/bin/python3.13",
		});
	});

	it("uses python3.11 when it is the only Python installed", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) => (command === "python3.11" ? `/usr/bin/${command}` : undefined),
			execFile: versions({ "python3.11 --version": "Python 3.11.9" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({
			ok: true,
			path: "python3.11",
			version: "3.11.9",
			resolvedPath: "/usr/bin/python3.11",
		});
	});

	it("looks up no numbered name when python3 is new enough", async () => {
		const looked: string[] = [];
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: (command) => {
				looked.push(command);
				return command === "python3" ? "/usr/bin/python3" : undefined;
			},
			execFile: versions({ "python3 --version": "Python 3.12.1" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({
			ok: true,
			path: "python3",
			version: "3.12.1",
			resolvedPath: "/usr/bin/python3",
		});
		expect(looked).toEqual(["python3"]);
	});

	// A real 3.10 interpreter reaches the kernel when detection is skipped (a lazy peek, or a cached path); the
	// prelude itself must refuse with the version.
	const python310 = spawnSync("python3.10", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
	const python310Path = python310.status === 0 ? python310.stdout.trim() : "";
	it.skipIf(python310Path === "")(
		"a Python 3.10 interpreter fails kernel startup with the required version",
		async () => {
			const started = PythonKernel.start({
				interpreterPath: python310Path,
				sessionId: "python-310-minimum",
				cwd: process.cwd(),
				connection: { port: 1, token: "fixture" },
			});

			await expect(started).rejects.toThrow(/needs Python 3\.11 or newer; .* is Python 3\.10\./);
		},
	);
});

describe("the minimum Python version has one source", () => {
	it("matches the prelude, the benchmark script and CI", () => {
		const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
		const minimum = minimumPython.join(".");
		expect(read("../src/kernels/py/prelude.py")).toContain(`MINIMUM_PYTHON = (${minimumPython.join(", ")})`);
		expect(read("../scripts/bench-interpreter.py")).toContain(`# requires-python = ">=${minimum}"`);
		const job = codemodeTestsJob(read("../../../.github/workflows/ci.yml"));
		const listed = /python-version:\s*\|\n((?:\s+\d+\.\d+\n)+)/.exec(job)?.[1]?.trim().split(/\s+/) ?? [];
		expect(listed).toContain(minimum);
		expect(listed).toContain(`${minimumPython[0]}.${minimumPython[1] - 1}`);
		expect(job).toContain(`Python kernel tests on Python ${minimum}`);
		expect(job).toContain(`command -v python3.${minimumPython[1]}`);
	});
});

function codemodeTestsJob(workflow: string): string {
	const marker = "\n  codemode-tests:\n";
	const start = workflow.indexOf(marker);
	if (start === -1) return "";
	const rest = workflow.slice(start + 1);
	const next = rest.slice(1).search(/\n {2}[a-zA-Z0-9_-]+:\n/);
	return next === -1 ? rest : rest.slice(0, next + 1);
}
