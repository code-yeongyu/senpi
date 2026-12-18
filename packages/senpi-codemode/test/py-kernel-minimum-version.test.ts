import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { ExecFileProbe } from "../src/interpreters/detect.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";

function versions(outputs: Readonly<Record<string, string>>): ExecFileProbe {
	return async (command, args) => {
		const output = outputs[[command, ...args].join(" ")];
		if (output === undefined) throw new Error("ENOENT");
		return { stdout: output, stderr: "" };
	};
}

describe("Python 3.10 minimum (senpi#8868)", () => {
	it("skips a Python 3.9 python3 and uses a newer python later on the candidate list", async () => {
		const detector = createInterpreterDetector({
			platform: "darwin",
			resolveCommandPath: () => undefined,
			execFile: versions({ "python3 --version": "Python 3.9.6", "python --version": "Python 3.12.1" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "python", version: "3.12.1" });
	});

	it("names the version and the minimum when every candidate is older than 3.10", async () => {
		const detector = createInterpreterDetector({
			platform: "darwin",
			resolveCommandPath: () => undefined,
			execFile: versions({ "python3 --version": "Python 3.9.6" }),
		});

		await expect(detector.detect("py")).resolves.toEqual({
			ok: false,
			reason:
				"python3 is Python 3.9.6; the Python kernel needs Python 3.10 or newer; install a newer Python or set languages.pyInterpreter",
		});
	});

	it("refuses an explicit languages.pyInterpreter that is older than 3.10", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: () => undefined,
			execFile: versions({ "/opt/py39/bin/python3 --version": "Python 3.9.25" }),
		});

		await expect(detector.detectExplicit("/opt/py39/bin/python3")).resolves.toEqual({
			ok: false,
			reason:
				'languages.pyInterpreter "/opt/py39/bin/python3" is Python 3.9.25; the Python kernel needs Python 3.10 or newer; Python is unavailable in this session',
		});
	});

	it("accepts 3.10 and later, including two-digit minor versions", async () => {
		for (const version of ["3.10.0", "3.15.2", "4.0.0"]) {
			const detector = createInterpreterDetector({
				platform: "linux",
				resolveCommandPath: () => undefined,
				execFile: versions({ "python3 --version": `Python ${version}` }),
			});
			await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "python3", version });
		}
	});

	// A real 3.9 interpreter reaches the kernel when detection is skipped (a lazy peek, or a cached path); the
	// prelude itself must refuse with the version, not fail later on a 3.10-only stdlib import.
	const python39 = spawnSync("python3.9", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
	const python39Path = python39.status === 0 ? python39.stdout.trim() : "";
	it.skipIf(python39Path === "")(
		"a Python 3.9 interpreter fails kernel startup with the required version",
		async () => {
			const started = PythonKernel.start({
				interpreterPath: python39Path,
				sessionId: "python-39-minimum",
				cwd: process.cwd(),
				connection: { port: 1, token: "fixture" },
			});

			await expect(started).rejects.toThrow(/needs Python 3\.10 or newer; .* is Python 3\.9\./);
		},
	);
});
