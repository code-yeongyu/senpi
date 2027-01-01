import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createRuntime } from "../src/extension/runtime-factory.ts";
import {
	createInterpreterDetector,
	createInterpreterProbeCache,
	type InterpreterDetected,
	type InterpreterProbeCache,
} from "../src/interpreters/detect.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type OnResolved = (language: "py" | "rb" | "jl", detected: InterpreterDetected) => void;

async function startSession(options: {
	readonly codemode: Record<string, unknown>;
	readonly python3Version: string;
	readonly sharedCache?: InterpreterProbeCache;
	readonly dir?: string;
}) {
	const dir = options.dir ?? mkdtempSync(join(tmpdir(), "senpi-9929-notice-"));
	if (options.dir === undefined) tempDirs.push(dir);
	const python3 = join(dir, "python3");
	// Reusing a dir keeps the same python3 file: rewriting it could move its mtime, which keys the probe cache.
	if (options.dir === undefined) writeFileSync(python3, "", "utf8");
	mkdirSync(join(dir, ".senpi"), { recursive: true });
	writeFileSync(join(dir, ".senpi", "codemode.json"), JSON.stringify(options.codemode), "utf8");
	const notices: string[] = [];
	let onResolved: OnResolved | undefined;
	const detector = createInterpreterDetector({
		platform: "linux",
		resolveCommandPath: (command) => (command === "python3" || command === python3 ? python3 : undefined),
		execFile: async () => ({ stdout: `Python ${options.python3Version}`, stderr: "" }),
		sharedCache: options.sharedCache ?? createInterpreterProbeCache(),
	});
	const base = fakeExtensionContext();
	const ctx = {
		...base,
		cwd: dir,
		agentDir: dir,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: { ...base.ui, notify: (message: string) => notices.push(message) },
		sessionManager: { ...base.sessionManager, getSessionId: () => "notice", getSessionFile: () => undefined },
	};
	await createRuntime(
		{
			executeTool: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			getActiveTools: () => ["read"],
			getAllTools: () => [],
		},
		ctx,
		{ sessionId: "notice" },
		async () => {
			throw new Error("unused");
		},
		{
			detector,
			createSessionManager: (managerOptions) => {
				onResolved = managerOptions.onInterpreterResolved;
				return {
					getKernel: async () => {
						throw new Error("unused");
					},
					dispose: async () => {},
					complete: async () => {
						throw new Error("unused");
					},
				};
			},
		},
	);
	const resolveLazily = async (): Promise<void> => {
		const detected = await detector.detect("py");
		if (detected.ok) onResolved?.("py", detected);
	};
	return { notices, dir, resolveLazily };
}

const endOfLife = /^\[senpi-codemode\] .* is Python 3\.10\.12, which no longer gets upstream updates; /;

describe("the Python 3.10 notice reaches the user once per session (senpi#9929)", () => {
	it("shows it at session start for an explicit languages.pyInterpreter on 3.10", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9929-explicit-"));
		tempDirs.push(dir);
		const explicit = join(dir, "python3");
		const { notices } = await startSession({
			codemode: { languages: { py: true, pyInterpreter: explicit } },
			python3Version: "3.10.12",
		});

		expect(notices.filter((notice) => endOfLife.test(notice))).toHaveLength(1);
	});

	it("shows it when the first Python cell resolves a 3.10, and not again on a second resolve", async () => {
		const { notices, resolveLazily } = await startSession({
			codemode: { languages: { py: true } },
			python3Version: "3.10.12",
		});
		expect(notices).toEqual([]);

		await resolveLazily();
		await resolveLazily();

		expect(notices.filter((notice) => endOfLife.test(notice))).toHaveLength(1);
	});

	it("shows it at session start when a warm cache already knows python3 is 3.10", async () => {
		const sharedCache = createInterpreterProbeCache();
		const first = await startSession({
			codemode: { languages: { py: true } },
			python3Version: "3.10.12",
			sharedCache,
		});
		await first.resolveLazily();

		// Same python3 (path and mtime), so the second session's peek hits the probe cache.
		const { notices } = await startSession({
			codemode: { languages: { py: true } },
			python3Version: "3.10.12",
			sharedCache,
			dir: first.dir,
		});

		expect(notices.filter((notice) => endOfLife.test(notice))).toHaveLength(1);
	});

	it("shows nothing for Python 3.11", async () => {
		const { notices, resolveLazily } = await startSession({
			codemode: { languages: { py: true } },
			python3Version: "3.11.9",
		});
		await resolveLazily();

		expect(notices.filter((notice) => notice.includes("upstream updates"))).toEqual([]);
	});
});
