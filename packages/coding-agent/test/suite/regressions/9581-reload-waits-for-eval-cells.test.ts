import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

	async function fixture(extra: (pi: ExtensionAPI) => void = () => {}) {
		vi.stubEnv("SENPI_CODEMODE_FOREGROUND_SECONDS", "1");
		const directory = mkdtempSync(join(tmpdir(), "senpi-9581-"));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const settingsPath = join(directory, "settings.json");
		writeFileSync(settingsPath, '{"theme":"dark"}\n');
		const effects = join(directory, "effects.txt");
		writeFileSync(effects, "");
		const parked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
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
						name: "park",
						label: "Park",
						description: "Holds the calling cell until the test releases it",
						parameters: Type.Object({}),
						execute: async () => {
							parked.resolve();
							await release.promise;
							return { content: [{ type: "text", text: "released" }], details: {} };
						},
					}),
				extra,
			],
		});
		cleanups.push(() => harness.cleanup());
		cleanups.push(() => release.resolve());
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
					reloaded.resolve();
				},
			},
		});
		const changeSettings = (): void => {
			writeFileSync(settingsPath, '{"theme":"light"}\n');
			for (const listener of agentDirWatchers) listener("change", "settings.json");
		};
		const detach = async (language: "js" | "py", code: string, summary: string): Promise<void> => {
			await harness.session.executeTool("eval", { language, code, summary, on_timeout: "detach" });
		};
		return { harness, effects, parked, release, deferred, reloaded, reloads, changeSettings, detach };
	}

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !hasKernelPython())(
			`lets a running and a queued ${language} cell finish and announce themselves, then reloads once`,
			async () => {
				const f = await fixture();
				const path = JSON.stringify(f.effects);
				const append = (text: string): string =>
					language === "js"
						? `(await import("node:fs")).appendFileSync(${path}, "${text}\\n");`
						: `with open(${path}, "a") as f: f.write("${text}\\n")`;
				const park = language === "js" ? "await tool.park({});" : "tool.park({})";

				await f.detach(language, [append("first"), park, append("second")].join("\n"), "two writes");
				await f.parked.promise;
				await f.detach(language, append("queued"), "queued write");

				const refused = await f.harness.session.reload();
				expect(refused).toMatchObject({ cancelled: true, reason: expect.stringContaining("2 eval cell(s)") });
				expect(await f.harness.session.reload()).toEqual(refused);
				f.changeSettings();
				await f.deferred.promise;
				expect(readFileSync(f.effects, "utf8")).toBe("first\n");
				expect(f.reloads).toEqual([]);

				f.release.resolve();
				await f.reloaded.promise;
				expect(f.reloads).toEqual([{ effects: "first\nsecond\nqueued\n", notices: 2 }]);
			},
			60_000,
		);
	}

	it("still waits while an ended cell's result settles and its notice is owed", async () => {
		const settling = Promise.withResolvers<void>();
		const settled = Promise.withResolvers<void>();
		cleanups.push(() => settled.resolve());
		const f = await fixture((pi) => {
			pi.on("tool_result", async (event) => {
				if (event.toolName !== "write") return;
				settling.resolve();
				await settled.promise;
			});
		});
		const source = JSON.stringify(join(f.harness.tempDir, "made-by-cell.ts"));
		const write = `(await import("node:fs")).writeFileSync(${source}, "export const a = 1;\\n");`;
		await f.detach("js", `await tool.park({});\n${write}`, "write a source file");
		await f.parked.promise;
		f.release.resolve();
		await settling.promise;

		expect(await f.harness.session.reload()).toMatchObject({ cancelled: true });
		f.changeSettings();
		await f.deferred.promise;
		expect(f.reloads).toEqual([]);

		settled.resolve();
		await f.reloaded.promise;
		expect(f.reloads).toEqual([{ effects: "", notices: 1 }]);
	}, 60_000);
});
