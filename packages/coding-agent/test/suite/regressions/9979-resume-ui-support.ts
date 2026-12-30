import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
} from "../../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";

export type SelectorChoice = (
	title: string,
	options: readonly string[],
) => string | undefined | Promise<string | undefined>;

export interface InteractiveHarnessOptions {
	readonly cancelSwitch?: boolean;
}

export interface InteractiveHarness {
	readonly selectors: Array<{ title: string; options: readonly string[] }>;
	readonly output: string[];
	readonly sessionId: () => string;
	readonly entries: () => Promise<unknown[]>;
	readonly editorText: () => string;
	readonly waitForOutput: (text: string) => Promise<void>;
	readonly dispose: () => Promise<void>;
}

export async function startInteractiveMode(
	targetFile: string,
	root: string,
	choose: SelectorChoice,
	onSelector?: (title: string, options: readonly string[]) => void,
	options: InteractiveHarnessOptions = {},
): Promise<InteractiveHarness> {
	const faux = registerFauxProvider({ models: [{ id: "faux-resume", reasoning: false }] });
	const resumed = Promise.withResolvers<{ cancelled: boolean }>();
	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir: root,
			resourceLoaderOptions: {
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				extensionFactories: [
					(pi) => {
						pi.registerProvider(faux.getModel().provider, {
							baseUrl: faux.getModel().baseUrl,
							apiKey: "faux-key",
							api: faux.api,
							models: faux.models.map((model) => ({
								id: model.id,
								name: model.name,
								api: model.api,
								reasoning: model.reasoning,
								input: model.input,
								cost: model.cost,
								contextWindow: model.contextWindow,
								maxTokens: model.maxTokens,
							})),
						});
						if (options.cancelSwitch === true) pi.on("session_before_switch", () => ({ cancel: true }));
						pi.registerCommand("fixture-resume", {
							handler: async (_args, ctx) => {
								resumed.resolve(await ctx.switchSession(targetFile));
							},
						});
					},
				],
			},
		});
		services.settingsManager.applyOverrides({ quietStartup: true });
		return {
			...(await createAgentSessionFromServices({
				services,
				sessionManager,
				sessionStartEvent,
				model: faux.getModel(),
			})),
			services,
			diagnostics: services.diagnostics,
		};
	};
	const runtime = await createAgentSessionRuntime(createRuntime, {
		cwd: root,
		agentDir: root,
		sessionManager: SessionManager.inMemory(root),
	});
	initTheme("dark");
	const terminal = new VirtualTerminal(180, 40);
	const mode = new InteractiveMode(runtime, { terminal, initialThemeSetting: "dark" });
	const output: string[] = [];
	const outputWaiters = new Set<{ text: string; resolve: () => void }>();
	const originalWrite = terminal.write.bind(terminal);
	vi.spyOn(terminal, "write").mockImplementation((data) => {
		originalWrite(data);
		output.push(stripVT(data));
		const rendered = output.join("");
		for (const waiter of [...outputWaiters]) {
			if (!rendered.includes(waiter.text)) continue;
			outputWaiters.delete(waiter);
			waiter.resolve();
		}
	});
	const selectors: Array<{ title: string; options: readonly string[] }> = [];
	vi.spyOn(
		InteractiveMode.prototype as unknown as {
			showExtensionSelector: (title: string, options: readonly string[]) => Promise<string | undefined>;
		},
		"showExtensionSelector",
	).mockImplementation(async (title, selectorOptions) => {
		selectors.push({ title, options: selectorOptions });
		onSelector?.(title, selectorOptions);
		return await choose(title, selectorOptions);
	});
	await mode.init();
	await runtime.session.prompt("/fixture-resume");
	await resumed.promise;
	return {
		selectors,
		output,
		sessionId: () => runtime.session.sessionManager.getSessionId(),
		entries: async () => await runtime.session.sessionManager.getEntries(),
		editorText: () => (mode as unknown as { editor: { getText(): string } }).editor.getText(),
		waitForOutput: (text) =>
			output.join("").includes(text)
				? Promise.resolve()
				: new Promise<void>((resolve) => {
						outputWaiters.add({ text, resolve });
					}),
		dispose: async () => {
			mode.stop();
			await runtime.dispose();
			vi.restoreAllMocks();
			faux.unregister();
		},
	};
}

function stripVT(data: string): string {
	return data.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}
