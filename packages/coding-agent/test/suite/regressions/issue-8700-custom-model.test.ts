import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveCliModel } from "../../../src/core/model-resolver.ts";
import { FooterComponent } from "../../../src/modes/interactive/components/footer.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createFooterData } from "../../helpers/footer-test-fixtures.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
beforeAll(() => initTheme("dark", false));
afterEach(() => {
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function terminal() {
	const h = await createHarness({
		provider: "sampleproxy",
		models: [
			{ id: "Team/base", contextWindow: 272000, reasoning: false },
			{ id: "Team/new-extended", contextWindow: 800000 },
			{ id: "Team/tag:high", contextWindow: 300000 },
		],
	});
	harnesses.push(h);
	const session = h.session;
	const picker = vi.fn();
	const warnings = vi.fn();
	const mode = {
		session,
		footer: new FooterComponent(session, createFooterData(1)),
		ui: { requestRender() {} },
		updateEditorBorderColor() {},
		showStatus() {},
		showRiskyMainModelWarning() {},
		maybeWarnAboutAnthropicSubscriptionAuth() {},
		checkDaxnutsEasterEgg() {},
		showError: warnings,
		showWarning: warnings,
		showModelSelector: picker,
		findExactModelMatch: async () => undefined,
		selectModelFromUi: Reflect.get(InteractiveMode.prototype, "selectModelFromUi"),
	};
	const handler = Reflect.get(InteractiveMode.prototype, "handleModelCommand");
	const run = (args: string) => handler.call(mode, args);
	const footer = () => stripAnsi(mode.footer.render(120).join("\n"));
	return { h, run, picker, warnings, footer };
}

describe("#8700 custom model selection", () => {
	it("does not expand a restricted model list", async () => {
		const { h, run, warnings } = await terminal();
		h.session.setScopedModels([{ model: h.getModel() }]);
		await run("--custom sampleproxy/Team/new:medium");
		expect(warnings).toHaveBeenCalled();
		expect(h.session.model?.id).toBe("Team/base");
	});

	it("marks the same provider's estimate in the CLI and footer until the user supplies the actual limit", async () => {
		const { h, run, footer } = await terminal();
		const id = "sampleproxy/Team/gpt-6.3-astra";
		const cli = resolveCliModel({ cliModel: `${id}:medium`, modelRuntime: h.session.modelRuntime });
		expect(cli.model).toMatchObject({ id: "Team/gpt-6.3-astra", contextWindow: 272000 });
		expect(cli.warning).toContain("272000");
		expect(cli.warning).toContain("contextWindow");
		expect(footer()).toContain("/272K");

		await run(`--custom ${id}:medium`);
		expect(h.session.thinkingLevel).toBe("medium");
		expect(footer()).toContain("/~272K");
		await run(`--custom ${id}:high --context-window 450000`);
		expect(h.session.getContextUsage()?.contextWindow).toBe(450000);
		expect(h.session.thinkingLevel).toBe("high");
		expect(footer()).toContain("/450K");
		expect(h.session.modelRuntime.getModel("sampleproxy", "Team/base")?.contextWindow).toBe(272000);
	});

	it.each(["0", "-2", "1.5", "272K", "9007199254740992"])("rejects an invalid token count %s", async (value) => {
		const { h, run, warnings } = await terminal();
		await run(`--custom sampleproxy/Team/new --context-window ${value}`);
		expect(warnings).toHaveBeenCalled();
		expect(h.session.model?.id).toBe("Team/base");
	});

	it("keeps a normal miss in search and only selects the literal scoped id on an explicit request", async () => {
		const { h, run, picker } = await terminal();
		const initial = h.settingsManager.getDefaultModel();
		await run("sampleproxy/Team/new:high");
		expect(picker).toHaveBeenCalledWith("sampleproxy/Team/new:high");
		expect(h.session.model?.id).toBe("Team/base");
		await run("--custom sampleproxy/Team/new:high");
		expect(h.session.model).toMatchObject({ provider: "sampleproxy", id: "Team/new", reasoning: true });
		expect(h.session.thinkingLevel).toBe("high");
		expect(h.settingsManager.getDefaultModel()).toBe(initial);
	});

	it("preserves a listed literal id ending in a recognized effort", async () => {
		const { h, run } = await terminal();
		await run("--custom sampleproxy/Team/tag:high");
		expect(h.session.model).toMatchObject({ id: "Team/tag:high", contextWindow: 300000 });
	});

	it.each(["sampl/Team/new", "Team", "sampleproxy/", "sampleproxy/Team/new --default", "sampleproxy/Team/new extra"])(
		"rejects the invalid custom selection %s without switching or fuzzy matching",
		async (input) => {
			const { h, run, picker, warnings } = await terminal();
			await run(`--custom ${input}`);
			expect(warnings).toHaveBeenCalled();
			expect(picker).not.toHaveBeenCalled();
			expect(h.session.model?.id).toBe("Team/base");
		},
	);
});
