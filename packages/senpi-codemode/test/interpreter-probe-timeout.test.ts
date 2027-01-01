import { describe, expect, it } from "vitest";
import { createInterpreterDetector, type ExecFileProbe } from "../src/interpreters/detect.ts";
import { isExecFileTimeout, ProbeTimeoutError } from "../src/interpreters/version-probe.ts";

type Step = "timeout" | "enoent" | string;

function scriptedProbe(steps: readonly Step[]): { readonly probe: ExecFileProbe; readonly calls: string[] } {
	const calls: string[] = [];
	const queue = [...steps];
	const probe: ExecFileProbe = async (command, args, options) => {
		calls.push([command, ...args].join(" "));
		const step = queue.shift() ?? "enoent";
		if (step === "timeout") throw new ProbeTimeoutError(options.timeoutMs);
		if (step === "enoent") throw new Error(`spawn ${command} ENOENT`);
		return { stdout: step, stderr: "" };
	};
	return { probe, calls };
}

function linuxDetector(probe: ExecFileProbe) {
	return createInterpreterDetector({ platform: "linux", resolveCommandPath: () => undefined, execFile: probe });
}

const numberedPythons = Array.from({ length: 11 }, (_, index) => `python3.${20 - index} --version`);

describe("Given a cold machine where the python version probe can time out", () => {
	it("When the first probe exceeds its budget and the re-probe answers, Then the interpreter is found", async () => {
		const { probe, calls } = scriptedProbe(["timeout", "Python 3.12.4"]);

		await expect(linuxDetector(probe).detect("py")).resolves.toEqual({
			ok: true,
			path: "python3",
			version: "3.12.4",
		});
		expect(calls).toEqual(["python3 --version", "python3 --version"]);
	});

	it("When every probe times out twice, Then the timeout is reported, not a missing interpreter", async () => {
		const { probe, calls } = scriptedProbe(["timeout", "timeout", "timeout", "timeout"]);

		await expect(linuxDetector(probe).detect("py")).resolves.toEqual({
			ok: false,
			reason: "python version probe timed out after 3000 ms",
		});
		// Numbered names come after python3 and python (senpi#9929); the fake has no more timeouts for them.
		expect(calls).toEqual([
			"python3 --version",
			"python3 --version",
			"python --version",
			"python --version",
			...numberedPythons,
		]);
	});

	it("When a probe fails fast with ENOENT, Then it is not re-probed", async () => {
		const { probe, calls } = scriptedProbe(["enoent", "enoent"]);

		await expect(linuxDetector(probe).detect("py")).resolves.toEqual({ ok: false });
		expect(calls).toEqual(["python3 --version", "python --version", ...numberedPythons]);
	});

	it("When the configured interpreter times out twice, Then its reason names the timeout", async () => {
		const { probe, calls } = scriptedProbe(["timeout", "timeout"]);

		await expect(linuxDetector(probe).detectExplicit("/opt/py")).resolves.toEqual({
			ok: false,
			reason:
				'languages.pyInterpreter "/opt/py" python version probe timed out after 3000 ms; Python is unavailable in this session',
		});
		expect(calls).toHaveLength(2);
	});
});

describe("isExecFileTimeout", () => {
	it("recognizes the error execFile raises after killing a child at its timeout", () => {
		const killed = Object.assign(new Error("Command failed"), { killed: true, signal: "SIGTERM", code: null });
		const maxBuffer = Object.assign(new Error("maxBuffer"), {
			killed: true,
			signal: "SIGTERM",
			code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
		});
		const enoent = Object.assign(new Error("spawn python ENOENT"), { code: "ENOENT" });

		expect(isExecFileTimeout(killed)).toBe(true);
		expect(isExecFileTimeout(maxBuffer)).toBe(false);
		expect(isExecFileTimeout(enoent)).toBe(false);
	});
});
