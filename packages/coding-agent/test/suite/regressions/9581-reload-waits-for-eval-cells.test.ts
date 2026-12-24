import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import senpiCodemode from "../../../../senpi-codemode/src/index.ts";
import configReloadExtension from "../../../src/core/extensions/builtin/config-reload/index.ts";
import type { WatchEventListener } from "../../../src/core/extensions/builtin/config-reload/watch-engine.ts";
import type { ExtensionAPI, ExtensionUIContext } from "../../../src/core/extensions/types.ts";
import { createHarness } from "../harness.ts";

const NOTICE = "senpi-codemode:notification";

function hasKernelPython(): boolean {
	try {
		execFileSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 10))"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

describe("a config reload waits for eval cells (#9581)", () => {
	const cleanups: Array<() => void | Promise<void>> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		vi.unstubAllEnvs();
	});

	async function fixture(language: "js" | "py", extra: (pi: ExtensionAPI) => void = () => {}) {
		const directory = mkdtempSync(join(tmpdir(), "senpi-9581-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const settingsPath = join(directory, "settings.json");
		writeFileSync(settingsPath, '{"theme":"dark"}\n');
		const effects = join(directory, "effects.txt");
		writeFileSync(effects, "");
		const go = join(directory, "go");
		const arrived = Promise.withResolvers<void>();
		const deferred = Promise.withResolvers<void>();
		const reloaded = Promise.withResolvers<void>();
		const reloads: Array<{ effects: string; notices: number }> = [];
		const agentDirWatchers = new Set<WatchEventListener>();
		const harness = await createHarness({
			extensionFactories: [
				(pi) =>
					configReloadExtension(pi, {
						agentDir: directory,
						subscribe: (path, listener) => {
							if (path === directory) agentDirWatchers.add(listener);
							return () => agentDirWatchers.delete(listener);
						},
					}),
				(pi) => senpiCodemode(pi),
				(pi) =>
					pi.registerTool({
						name: "arrive",
						label: "Arrive",
						description: "Tells the test that the calling cell got here",
						parameters: Type.Object({}),
						execute: async () => {
							arrived.resolve();
							return { content: [{ type: "text", text: "ok" }], details: {} };
						},
					}),
				extra,
			],
		});
		cleanups.push(() => harness.cleanup());
		// The default 500 ms scan for written files can run over on a busy machine, and then no write hook runs.
		mkdirSync(join(harness.tempDir, ".senpi"));
		writeFileSync(join(harness.tempDir, ".senpi", "codemode.json"), '{"cellTimeoutSeconds":1,"writtenFiles":{"timeoutMs":60000}}');
		harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("noted")));
		await harness.session.bindExtensions({
			mode: "tui",
			uiContext: {
				notify: (message: string) => {
					if (message.startsWith("Hot-reload deferred:")) deferred.resolve();
				},
			} as unknown as ExtensionUIContext,
			commandContextActions: {
				waitForIdle: async () => {},
				newSession: async () => ({ cancelled: false }),
				fork: async () => ({ cancelled: false }),
				navigateTree: async () => ({ cancelled: false }),
				editAssistantMessage: async () => ({ cancelled: false }),
				editUserMessage: async () => ({ cancelled: false }),
				switchSession: async () => ({ cancelled: false }),
				reload: async () => {
					const notices = harness.session.messages.filter(
						(message) => message.role === "custom" && message.customType === NOTICE,
					).length;
					reloads.push({ effects: readFileSync(effects, "utf8"), notices });
					expect(await harness.session.reload()).toEqual({ cancelled: false });
					reloaded.resolve();
				},
			},
		});
		const changeSettings = (): void => {
			writeFileSync(settingsPath, '{"theme":"light"}\n');
			for (const listener of agentDirWatchers) listener("change", "settings.json");
		};
		// A cell can detach only once its kernel started, which takes longer than the idle budget on a busy machine.
		await harness.session.executeTool("eval", { language, code: "1", summary: "start", on_timeout: "error" });
		const detach = async (code: string, summary: string): Promise<void> => {
			const result = await harness.session.executeTool("eval", { language, code, summary, on_timeout: "detach" });
			expect(result.content[0]).toMatchObject({ text: expect.stringContaining("detached") });
		};
		const release = (): void => writeFileSync(go, "");
		cleanups.push(release);
		// The cell waits in its own code: one that waits inside a host tool detaches only after the whole foreground window.
		const wait =
			language === "js"
				? `await tool.arrive({}); while (!(await import("node:fs")).existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 10));`
				: `import os, time\ntool.arrive({})\nwhile not os.path.exists(${JSON.stringify(go)}): time.sleep(0.01)`;
		return { harness, effects, arrived, wait, release, deferred, reloaded, reloads, changeSettings, detach };
	}

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !hasKernelPython())(
			`lets a running and a queued ${language} cell finish and announce themselves, then reloads once`,
			async () => {
				const f = await fixture(language);
				const path = JSON.stringify(f.effects);
				const append = (text: string): string =>
					language === "js"
						? `(await import("node:fs")).appendFileSync(${path}, "${text}\\n");`
						: `with open(${path}, "a") as f: f.write("${text}\\n")`;

				await f.detach([append("first"), f.wait, append("second")].join("\n"), "two writes");
				await f.arrived.promise;
				await f.detach(append("queued"), "queued write");

				const refused = await f.harness.session.reload();
				expect(refused).toMatchObject({ cancelled: true, reason: expect.stringContaining("2 eval cell(s)") });
				expect(await f.harness.session.reload()).toEqual(refused);
				f.changeSettings();
				await f.deferred.promise;
				expect(readFileSync(f.effects, "utf8")).toBe("first\n");
				expect(f.reloads).toEqual([]);

				f.release();
				await f.reloaded.promise;
				await f.harness.getExtensionRunner().emit({ type: "agent_settled" });
				expect(f.reloads).toEqual([{ effects: "first\nsecond\nqueued\n", notices: 2 }]);
			},
			60_000,
		);
	}

	it("still waits while an ended cell's result settles and its notice is owed", async () => {
		const settling = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		cleanups.push(() => settled.resolve());
		const f = await fixture("js", (pi) => {
			pi.on("tool_result", async (event) => {
				if (event.toolName !== "write") return;
				settling.resolve();
				await settled.promise;
			});
		});
		const source = JSON.stringify(join(f.harness.tempDir, "made-by-cell.ts"));
		const write = `(await import("node:fs")).writeFileSync(${source}, "export const a = 1;\\n");`;
		await f.detach(`${f.wait}\n${write}`, "write a source file");
		await f.arrived.promise;
		f.release();
		await settling.promise;

		expect(await f.harness.session.reload()).toMatchObject({ cancelled: true });
		f.changeSettings();
		await f.deferred.promise;
		expect(f.reloads).toEqual([]);

		settled.resolve();
		await f.reloaded.promise;
		expect(f.reloads).toEqual([{ effects: "", notices: 1 }]);
	}, 60_000);

	it("reloads after the host's hook deadline when a write hook of an ended cell never returns", async () => {
		vi.stubEnv("SENPI_TOOL_RESULT_HANDLER_TIMEOUT_MS", "300");
		const f = await fixture("js", (pi) => {
			pi.on("tool_result", async (event) => {
				if (event.toolName === "write") await new Promise<never>(() => {});
			});
		});
		const source = JSON.stringify(join(f.harness.tempDir, "made-by-cell.ts"));
		const write = `(await import("node:fs")).writeFileSync(${source}, "export const a = 1;\\n");`;
		await f.detach(`${f.wait}\n${write}`, "write a source file");
		await f.arrived.promise;
		f.changeSettings();
		await f.deferred.promise;

		f.release();
		await f.reloaded.promise;
		expect(f.reloads).toEqual([{ effects: "", notices: 1 }]);
	}, 60_000);
});
