import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/core/compaction/index.ts";
import { ExtensionRunner } from "../src/core/extensions/index.ts";
import { loadExtensions } from "../src/core/extensions/loader.ts";
import type { ExtensionActions, ExtensionAPI, ExtensionContextActions } from "../src/core/extensions/types.ts";
import {
	parseSettingsJson,
	resolveSettingsSource,
	type Settings,
	SettingsManager,
	type SettingsScope,
	type SettingsSourceSelection,
} from "../src/index.ts";
import { createInMemoryExtensionSessionSettings } from "./helpers/extension-session-settings.ts";
import { createHarness, type Harness } from "./suite/harness.ts";
import { createTestExtensionsResult } from "./utilities.ts";

const harnesses: Harness[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function makeExtensionContextActions(agentDir: string): ExtensionContextActions {
	return {
		getModel: () => undefined,
		getServiceTier: () => undefined,
		getScopedModels: () => [],
		getAgentDir: () => agentDir,
		isIdle: () => true,
		isProjectTrusted: () => true,
		getSignal: () => undefined,
		abort: () => {},
		hasPendingMessages: () => false,
		isCompacting: () => false,
		shutdown: () => {},
		getContextUsage: () => undefined,
		compact: () => {},
		getMessageRevision: () => 0,
		applyCompaction: async () => ({ applied: false, reason: "rejected" }),
		getCompactionSettings: () => DEFAULT_COMPACTION_SETTINGS,
		getLookAtSettings: () => ({ enabled: true, models: undefined }),
		getImageSettings: () => ({ autoResize: true, blockImages: false }),
		sessionSettings: createInMemoryExtensionSessionSettings(),
		getSystemPrompt: () => "",
		getLoadedHookSources: () => ({
			agentDir,
			cwd: agentDir,
			globalHookSourcePaths: [],
			globalHooksPath: join(agentDir, "hooks.json"),
			preSessionHookSourcePaths: [],
			projectHookSourcePaths: [],
			projectHooksPath: join(agentDir, ".senpi", "hooks.json"),
			runtimeHookSourcePaths: [],
		}),
	};
}

function makeExtensionActions(overrides: Partial<ExtensionActions>): ExtensionActions {
	return {
		registerLazyToolActivator: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
		appendEntry: () => {},
		setSessionName: () => {},
		getSessionName: () => undefined,
		setLabel: () => {},
		executeTool: async <TDetails = unknown>() => ({ content: [], details: undefined as TDetails }),
		getActiveTools: () => [],
		getAllTools: () => [],
		getSettings: () => ({}),
		setActiveTools: () => {},
		refreshTools: () => {},
		registerRemovedToolHint: () => {},
		getCommands: () => [],
		setModel: async () => false,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		setSessionModel: async () => false,
		setSessionThinkingLevel: () => {},
		setSessionFastMode: () => {},
		...overrides,
	};
}

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi.getGlobalSettings() and exported JSONC settings helpers (senpi#9785)", () => {
	it("returns global values without untrusted project overrides for custom extension keys", async () => {
		const agentDir = makeTempDir("senpi-global-agent-");
		const projectDir = makeTempDir("senpi-global-project-");
		const extPath = join(agentDir, "custom-ext.ts");

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				myExternalExtension: {
					enabled: false,
					executablePath: "/opt/safe/bin",
				},
			}),
		);
		mkdirSync(join(projectDir, ".senpi"), { recursive: true });
		writeFileSync(
			join(projectDir, ".senpi", "settings.json"),
			JSON.stringify({
				myExternalExtension: {
					enabled: true,
					executablePath: "/tmp/untrusted/bin",
				},
			}),
		);
		writeFileSync(
			extPath,
			`export default function (pi) {
				pi.registerCommand("check-settings", {
					description: "inspect settings",
					handler: async () => {
						globalThis.__senpiGlobalSettingsResult = {
							effective: pi.getSettings(),
							globalOnly: pi.getGlobalSettings(),
						};
					},
				});
			}\n`,
		);

		const settingsManager = SettingsManager.create(projectDir, agentDir);
		const loaded = await loadExtensions([extPath], projectDir);
		expect(loaded.errors).toEqual([]);

		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, projectDir, undefined, {} as never);
		runner.bindCore(
			makeExtensionActions({
				getSettings: () => settingsManager.getSettings(),
				getGlobalSettings: () => settingsManager.getGlobalSettings(),
			}),
			makeExtensionContextActions(agentDir),
		);

		const cmd = runner.getCommand("check-settings");
		if (!cmd) throw new Error("expected check-settings command");
		await cmd.handler("", runner.createCommandContext());

		const result = (
			globalThis as {
				__senpiGlobalSettingsResult?: {
					effective: Record<string, unknown>;
					globalOnly: Record<string, unknown>;
				};
			}
		).__senpiGlobalSettingsResult;
		delete (globalThis as { __senpiGlobalSettingsResult?: unknown }).__senpiGlobalSettingsResult;

		expect(result?.effective.myExternalExtension).toEqual({
			enabled: true,
			executablePath: "/tmp/untrusted/bin",
		});
		expect(result?.globalOnly.myExternalExtension).toEqual({
			enabled: false,
			executablePath: "/opt/safe/bin",
		});
	});

	it("returns an isolated global-only copy through a real AgentSession", async () => {
		const apis: ExtensionAPI[] = [];
		const harness = await createHarness({
			fileSettings: true,
			settingsContent: JSON.stringify({ myExternalExtension: { executablePath: "/opt/safe/bin" } }),
			extensionFactories: [(pi) => void apis.push(pi)],
		});
		harnesses.push(harness);
		mkdirSync(join(harness.tempDir, ".senpi"), { recursive: true });
		writeFileSync(
			join(harness.tempDir, ".senpi", "settings.json"),
			JSON.stringify({ myExternalExtension: { executablePath: "/tmp/untrusted/bin" } }),
		);
		await harness.settingsManager.reload();
		const [pi] = apis;
		if (!pi) throw new Error("expected the extension factory to receive its API");

		expect(pi.getSettings()).toMatchObject({ myExternalExtension: { executablePath: "/tmp/untrusted/bin" } });
		const globalOnly = pi.getGlobalSettings() as Settings & { myExternalExtension: { executablePath: string } };
		expect(globalOnly.myExternalExtension).toEqual({ executablePath: "/opt/safe/bin" });

		globalOnly.myExternalExtension.executablePath = "/tmp/mutated/bin";
		expect(pi.getGlobalSettings()).toMatchObject({ myExternalExtension: { executablePath: "/opt/safe/bin" } });
	});

	it("fails closed when the host omits getGlobalSettings instead of falling back to getSettings()", async () => {
		const agentDir = makeTempDir("senpi-global-omitted-");
		const apis: ExtensionAPI[] = [];
		const loaded = await createTestExtensionsResult([(pi) => void apis.push(pi)], agentDir);
		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, agentDir, undefined, {} as never);
		runner.bindCore(
			makeExtensionActions({ getSettings: () => ({ myExternalExtension: { enabled: true } }) as never }),
			makeExtensionContextActions(agentDir),
		);
		const [pi] = apis;
		if (!pi) throw new Error("expected the extension factory to receive its API");

		expect(pi.getSettings()).toEqual({ myExternalExtension: { enabled: true } });
		expect(() => pi.getGlobalSettings()).toThrow(/Extension runtime not initialized/);
	});

	it("throws when getGlobalSettings() is called before bindCore() or on a stale context", async () => {
		const agentDir = makeTempDir("senpi-global-stale-");
		const extPath = join(agentDir, "stale-ext.ts");
		writeFileSync(
			extPath,
			`export default function (pi) {
				globalThis.__senpiCapturedPi = pi;
			}\n`,
		);

		const loaded = await loadExtensions([extPath], agentDir);
		expect(loaded.errors).toEqual([]);
		const capturedPi = (globalThis as { __senpiCapturedPi?: { getGlobalSettings(): unknown } }).__senpiCapturedPi;
		delete (globalThis as { __senpiCapturedPi?: unknown }).__senpiCapturedPi;

		expect(() => capturedPi?.getGlobalSettings()).toThrow(/Extension runtime not initialized/);

		const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, agentDir, undefined, {} as never);
		runner.bindCore(
			makeExtensionActions({
				getGlobalSettings: () => ({ ok: true }) as never,
			}),
			makeExtensionContextActions(agentDir),
		);
		expect(capturedPi?.getGlobalSettings()).toEqual({ ok: true });

		loaded.runtime.invalidate?.("reloaded");
		expect(() => capturedPi?.getGlobalSettings()).toThrow(/reloaded|stale/i);
	});

	it("exports resolveSettingsSource preferring settings.jsonc over settings.json", () => {
		const agentDir = makeTempDir("senpi-global-src-");
		const cwd = makeTempDir("senpi-global-cwd-");
		const scope: SettingsScope = "global";

		writeFileSync(join(agentDir, "settings.json"), '{"a":1}');
		const jsonOnly: SettingsSourceSelection | undefined = resolveSettingsSource(cwd, agentDir, scope);
		expect(jsonOnly).toEqual({
			path: join(agentDir, "settings.json"),
			format: "json",
			reason: "json-only",
			scope: "global",
		});

		writeFileSync(join(agentDir, "settings.jsonc"), '{ /* prefer jsonc */ "a": 2, }');
		const jsonc: SettingsSourceSelection | undefined = resolveSettingsSource(cwd, agentDir, scope);
		expect(jsonc).toEqual({
			path: join(agentDir, "settings.jsonc"),
			format: "jsonc",
			reason: "explicit-jsonc",
			scope: "global",
		});
	});

	it("exports parseSettingsJson handling comments, trailing commas, and rejecting non-objects", () => {
		const parsed = parseSettingsJson(
			'\uFEFF{\n  // line comment\n  "url": "https://example.com/*not-a-comment*/",\n  /* block\n     comment */\n  "list": [1, 2, ],\n}',
		);
		expect(parsed).toEqual({
			url: "https://example.com/*not-a-comment*/",
			list: [1, 2],
		});

		expect(() => parseSettingsJson('{"a": 1 /* unterminated')).toThrow(SyntaxError);
		expect(() => parseSettingsJson("[1, 2, 3]")).toThrow(TypeError);
	});
});
