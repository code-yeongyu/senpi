import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { KernelToHostMessage } from "../src/bridge/protocol.ts";
import { loadCodemodeSettings } from "../src/config/settings.ts";
import { resolveWrittenFilesSettings } from "../src/config/written-files-settings.ts";
import { createEvalTool } from "../src/tool/eval-tool.ts";
import type { EvalKernelRunInput, ExecuteTool } from "../src/tool/types.ts";
import type { FileSignature } from "../src/written-files/scan-boundaries.ts";
import { WorkspaceScanner } from "../src/written-files/workspace-scan.ts";
import { WrittenFiles } from "../src/written-files/written-files.ts";
import { FakeKernel, FakeManager, result } from "./eval/fakes.ts";
import { writtenFilesHarness } from "./eval/written-files-fakes.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

class WritingKernel extends FakeKernel {
	readonly #onRun: (input: EvalKernelRunInput) => void;

	constructor(messages: KernelToHostMessage[], onRun: (input: EvalKernelRunInput) => void) {
		super(messages);
		this.#onRun = onRun;
	}

	override async run(input: EvalKernelRunInput) {
		this.#onRun(input);
		return await super.run(input);
	}
}

const unusedTool: ExecuteTool = async () => ({ content: [{ type: "text", text: "ok" }], details: {} });

// oh-my-openagent#17583: allow disabling or scoping written-files workspace scanning via config or env.
describe("written-files scan settings and exclusions (oh-my-openagent#17583)", () => {
	it("honors writtenFiles.scan=false and SENPI_CODEMODE_WRITTEN_FILES_SCAN=off while still hooking prelude write()", async () => {
		const root = await mkdtemp(join(tmpdir(), "senpi-wf-config-"));
		tempDirs.push(root);
		await mkdir(join(root, ".senpi"), { recursive: true });
		await writeFile(
			join(root, ".senpi", "codemode.json"),
			JSON.stringify({
				writtenFiles: { scan: false, timeoutMs: 250, pathLimit: 1000, exclude: ["data/", "./vendor/large"] },
			}),
		);

		const loaded = await loadCodemodeSettings({ projectTrusted: true, cwd: root, homeDir: root });
		expect(loaded.warnings).toEqual([]);
		expect(resolveWrittenFilesSettings(loaded.settings, {})).toEqual({
			scan: false,
			timeoutMs: 250,
			pathLimit: 1000,
			exclude: ["data", "vendor/large"],
		});
		expect(resolveWrittenFilesSettings(loaded.settings, { SENPI_CODEMODE_WRITTEN_FILES_SCAN: "on" }).scan).toBe(true);
		expect(resolveWrittenFilesSettings({}, { SENPI_CODEMODE_WRITTEN_FILES_SCAN: "off" }).scan).toBe(false);

		const harness = writtenFilesHarness();
		const disabled = new WrittenFiles({
			cwd: harness.workspace.cwd,
			artifactsDir: harness.workspace.absolute("artifacts"),
			git: harness.workspace.git,
			fs: harness.workspace.fs,
			scan: false,
		});
		const target = harness.workspace.absolute("src/direct.ts");
		const source = "export const direct = 1;\n";
		const kernel = new WritingKernel(
			[{ type: "status", event: { op: "write", path: target, bytes: source.length } }, result("c1", "ok")],
			() => harness.workspace.write("src/direct.ts", source),
		);
		const tool = createEvalTool({
			enabledLanguages: { js: true, py: false, rb: false, jl: false },
			kernelManager: new FakeManager([["js", kernel]]),
			cellTimeoutSeconds: 30,
			executeTool: unusedTool,
			writtenFiles: disabled,
		});

		const cell = await tool.execute(
			"c1",
			{ language: "js", code: 'await write("src/direct.ts", "export const direct = 1;\\n")', summary: "direct" },
			undefined,
			undefined,
			{ ...harness.ctx, cwd: harness.workspace.cwd },
		);

		expect(harness.workspace.gitCalls).toEqual([]);
		expect(cell.details.writtenFiles).toEqual({ files: ["src/direct.ts"], total: 1, hooked: 1 });
	});

	it("excludes configured subtrees from git status pathspecs and scan candidates", async () => {
		const cwd = join("/", "repo");
		const sig: FileSignature = { size: 16, mtimeMs: 1, ctimeMs: 1, ino: 1, dev: 1 };
		const gitCalls: string[][] = [];
		const scanner = new WorkspaceScanner({
			cwd,
			artifactsDir: join("/", "artifacts"),
			exclude: ["data", "vendor/large"],
			fs: { stat: async () => sig, read: async () => undefined },
			git: async (args) => {
				gitCalls.push([...args]);
				if (args[0] === "rev-parse") return { kind: "ok", stdout: `${cwd}\n\n` };
				return { kind: "ok", stdout: "# branch.oid 1111\0? src/keep.ts\0? data/big.ts\0? vendor/large/x.ts\0" };
			},
		});

		const scan = await scanner.scan();

		expect(scan.kind).toBe("files");
		if (scan.kind === "files") expect([...scan.files.keys()]).toEqual(["src/keep.ts"]);
		const statusCall = gitCalls.find((args) => args[0] === "status");
		expect(statusCall).toContain(":(exclude,literal)data");
		expect(statusCall).toContain(":(exclude,literal)vendor/large");
	});

	it("separates cwd cache verdicts when exclude or budget settings change", async () => {
		const root = await mkdtemp(join(tmpdir(), "senpi-wf-cache-key-"));
		tempDirs.push(root);
		const cwd = join(root, "huge");
		await mkdir(cwd, { recursive: true });
		const cachePath = join(root, "cwd.json");
		const ctx = { ...writtenFilesHarness().ctx, cwd };
		let gitCalls = 0;

		const defaultSession = new WrittenFiles({
			cwd,
			artifactsDir: join(root, "artifacts"),
			cwdCachePath: cachePath,
			git: async (args) => {
				gitCalls += 1;
				if (args[0] === "rev-parse") return { kind: "exit", code: 128 };
				if (args[0] === "init") return { kind: "ok", stdout: "" };
				return { kind: "over_budget" };
			},
			fs: {
				realpath: async (p) => p,
				lstat: async () => undefined,
				identity: async () => ({ kind: "absent" }),
				read: async () => undefined,
			},
		});
		const c1 = defaultSession.open(ctx);
		await c1.ready;
		c1.close();
		const callsAfterOverBudget = gitCalls;

		const scopedSession = new WrittenFiles({
			cwd,
			artifactsDir: join(root, "artifacts"),
			cwdCachePath: cachePath,
			exclude: ["big-data"],
			git: async (args) => {
				gitCalls += 1;
				if (args[0] === "rev-parse") return { kind: "exit", code: 128 };
				if (args[0] === "init") return { kind: "ok", stdout: "" };
				return { kind: "ok", stdout: "" };
			},
			fs: {
				realpath: async (p) => p,
				lstat: async () => undefined,
				identity: async () => ({ kind: "absent" }),
				read: async () => undefined,
			},
		});
		const c2 = scopedSession.open(ctx);
		await c2.ready;
		c2.close();
		expect(gitCalls).toBeGreaterThan(callsAfterOverBudget);
	});
});
