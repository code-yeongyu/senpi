import { describe, expect, it } from "vitest";
import type { ExecFileProbe } from "../src/interpreters/detect.ts";
import { createInterpreterDetector, getInterpreterAvailability } from "../src/interpreters/detect.ts";

function stubProbe(outputs: ReadonlyMap<string, string | Error>): ExecFileProbe {
	return async (command, args, options) => {
		expect(args.at(-1)).toBe("--version");
		expect(options.timeoutMs).toBe(3000);
		const key = [command, ...args].join(" ");
		const value = outputs.get(key);
		if (value instanceof Error) {
			throw value;
		}
		if (typeof value === "string") {
			return { stdout: value, stderr: "" };
		}
		throw new Error("missing command");
	};
}

describe("interpreter detection", () => {
	it("falls through per-platform candidates and rejects empty Store-alias output", async () => {
		const detector = createInterpreterDetector({
			platform: "win32",
			resolveCommandPath: () => undefined,
			execFile: stubProbe(
				new Map([
					["python --version", ""],
					["py -3 --version", "Python 3.12.4"],
				]),
			),
		});

		await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "py -3", version: "3.12.4" });
	});

	it("returns unavailable for missing and timed-out interpreters without throwing", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: () => undefined,
			execFile: stubProbe(
				new Map([
					["ruby --version", new Error("ENOENT")],
					["julia --version", new Error("timed out")],
				]),
			),
		});

		await expect(detector.detect("rb")).resolves.toEqual({ ok: false });
		await expect(detector.detect("jl")).resolves.toEqual({ ok: false });
	});

	it("detects julia despite the 'version' word in its --version output", async () => {
		// Regression: `julia --version` prints "julia version 1.12.6" (the word
		// "version" sits between the name and the number), unlike Python/Ruby.
		// The old parseVersion regex required the number right after the name and
		// so never detected julia — the jl backend was permanently unavailable and
		// the skip-if-absent jl tests hid it.
		const detector = createInterpreterDetector({
			platform: "linux",
			resolveCommandPath: () => undefined,
			execFile: stubProbe(new Map([["julia --version", "julia version 1.12.6"]])),
		});

		await expect(detector.detect("jl")).resolves.toEqual({ ok: true, path: "julia", version: "1.12.6" });
	});

	it("caches detection results per detector instance", async () => {
		let probes = 0;
		const detector = createInterpreterDetector({
			platform: "linux",
			execFile: async () => {
				probes += 1;
				return { stdout: "Python 3.11.9", stderr: "" };
			},
			resolveCommandPath: () => undefined,
		});

		await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "python3", version: "3.11.9" });
		await expect(detector.detect("py")).resolves.toEqual({ ok: true, path: "python3", version: "3.11.9" });
		expect(probes).toBe(1);
	});

	it("represents default py/js enabled behavior while missing rb/jl stay unavailable", async () => {
		const detector = createInterpreterDetector({
			platform: "linux",
			execFile: stubProbe(
				new Map<string, string | Error>([
					["python3 --version", "Python 3.10.1"] as const,
					["ruby --version", new Error("ENOENT")] as const,
					["julia --version", new Error("ENOENT")] as const,
				]),
			),
			nodeVersion: "24.1.0",
			resolveCommandPath: () => undefined,
		});

		const availability = await getInterpreterAvailability(
			{
				languages: { py: true, js: true, rb: false, jl: false },
				cellTimeoutSeconds: 30,
				foregroundWindowSeconds: 60,
				runBudgetSeconds: 300,
				hardLimitSeconds: 1800,
				parallelPoolWidth: 4,
			},
			detector,
		);

		expect(availability).toEqual({
			py: {
				enabled: true,
				detected: {
					ok: true,
					path: "python3",
					version: "3.10.1",
					notice:
						"python3 is Python 3.10.1, which no longer gets upstream updates; install Python 3.11 or newer, or set languages.pyInterpreter",
				},
			},
			js: { enabled: true, detected: { ok: true, path: "node", version: "24.1.0" } },
			rb: { enabled: false, detected: { ok: false } },
			jl: { enabled: false, detected: { ok: false } },
		});
	});
});
