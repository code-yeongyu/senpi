import { setKeybindings } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { ReadonlyFooterDataProvider } from "../../src/core/footer-data-provider.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { FooterComponent } from "../../src/modes/interactive/components/footer.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createFooterData, createFooterSession, type FooterSessionOptions } from "../helpers/footer-test-fixtures.ts";

interface FooterFixture {
	session: AgentSession;
	data: ReadonlyFooterDataProvider;
	footer: FooterComponent;
	width: number;
	autoCompact: boolean;
	compactionDelegated: boolean;
}

function createFixture(options: Partial<FooterSessionOptions> = {}): FooterFixture {
	const session = createFooterSession({
		sessionName: "memo",
		modelId: "claude-opus-5-5",
		reasoning: true,
		thinkingLevel: "medium",
		usage: { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 0, cost: { total: 0.25 } },
		...options,
	});
	const data = createFooterData(1);
	return {
		session,
		data,
		footer: new FooterComponent(session, data),
		width: 160,
		autoCompact: true,
		compactionDelegated: false,
	};
}

function renderFresh(fixture: FooterFixture): string[] {
	const footer = new FooterComponent(fixture.session, fixture.data);
	footer.setAutoCompactEnabled(fixture.autoCompact);
	footer.setCompactionDelegated(fixture.compactionDelegated);
	return footer.render(fixture.width);
}

function pooledCredential(pinned: string) {
	const slot = (name: string) => ({
		name,
		source: "login" as const,
		access: "a",
		refresh: "r",
		expires: 4_102_444_800_000,
	});
	return {
		type: "oauth" as const,
		access: "a",
		refresh: "r",
		expires: 4_102_444_800_000,
		accounts: [slot("default"), slot("work")],
		pinned,
	};
}

interface InputChange {
	name: string;
	options?: Partial<FooterSessionOptions>;
	apply: (fixture: FooterFixture) => void;
}

const INPUT_CHANGES: InputChange[] = [
	{
		name: "width",
		apply: (fixture) => {
			fixture.width = 120;
		},
	},
	{
		name: "usage totals",
		apply: (fixture) =>
			Object.assign(fixture.session.sessionManager, {
				getUsageTotals: () => ({
					input: 1_000,
					output: 200,
					cacheRead: 600,
					cacheWrite: 0,
					cost: 0.75,
					costUnknown: undefined,
					latestCacheHitRate: 37.5,
				}),
			}),
	},
	{
		name: "context usage",
		apply: (fixture) =>
			Object.assign(fixture.session, {
				getContextUsage: () => ({ contextWindow: 200_000, percent: 91.2, tokens: 182_400 }),
			}),
	},
	{
		name: "git branch",
		apply: (fixture) => Object.assign(fixture.data, { getGitBranch: () => "feature/memo" }),
	},
	{
		name: "session name",
		apply: (fixture) => Object.assign(fixture.session.sessionManager, { getSessionName: () => "renamed" }),
	},
	{
		name: "cwd",
		apply: (fixture) => Object.assign(fixture.session.sessionManager, { getCwd: () => "/tmp/elsewhere" }),
	},
	{
		name: "home directory",
		apply: () => {
			process.env.HOME = "/tmp";
		},
	},
	{
		name: "model",
		apply: (fixture) =>
			Object.assign(fixture.session.state, { model: { ...fixture.session.state.model, id: "gpt-5.6" } }),
	},
	{
		name: "thinking level",
		apply: (fixture) => Object.assign(fixture.session.state, { thinkingLevel: "high" }),
	},
	{
		name: "fast mode",
		apply: (fixture) => Object.assign(fixture.session, { isFastModeActive: () => true }),
	},
	{
		name: "routed model",
		apply: (fixture) =>
			Object.assign(fixture.session, {
				routedModel: { model: { ...fixture.session.state.model, id: "routed-model" }, thinkingLevel: "low" },
			}),
	},
	{
		name: "held model switch",
		apply: (fixture) =>
			Object.assign(fixture.session, {
				pendingModelSwitch: { model: { ...fixture.session.state.model, id: "next-model" } },
			}),
	},
	{
		name: "subscription state",
		apply: (fixture) => Object.assign(fixture.session, { modelRuntime: { isUsingSubscription: () => true } }),
	},
	{
		name: "subagent cost",
		apply: (fixture) => Object.assign(fixture.data, { getSubagentCost: () => 1.27 }),
	},
	{
		name: "provider count",
		apply: (fixture) => Object.assign(fixture.data, { getAvailableProviderCount: () => 3 }),
	},
	{
		name: "extension statuses",
		apply: (fixture) =>
			Object.assign(fixture.data, { getExtensionStatuses: () => new Map([["build", "compiling"]]) }),
	},
	{
		name: "auto-compaction flag",
		apply: (fixture) => {
			fixture.autoCompact = false;
			fixture.footer.setAutoCompactEnabled(false);
		},
	},
	{
		name: "compaction delegation flag",
		apply: (fixture) => {
			fixture.compactionDelegated = true;
			fixture.footer.setCompactionDelegated(true);
		},
	},
	{
		name: "session",
		apply: (fixture) => {
			fixture.session = createFooterSession({ sessionName: "other session", modelId: "other-model" });
			fixture.footer.setSession(fixture.session);
		},
	},
	{
		name: "pinned account of a credential changed in place",
		options: { credential: pooledCredential("work") },
		apply: (fixture) =>
			Object.assign(fixture.session.modelRegistry.authStorage.get("test") ?? {}, { pinned: "default" }),
	},
	{
		name: "theme",
		apply: () => initTheme("light", false),
	},
	{
		name: "thinking-cycle key binding",
		apply: () => setKeybindings(new KeybindingsManager({ "app.thinking.cycle": "ctrl+r" })),
	},
];

const originalHome = process.env.HOME;

describe("FooterComponent render memo", () => {
	beforeAll(() => {
		initTheme(undefined, false);
		setKeybindings(new KeybindingsManager());
	});

	afterEach(() => {
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		initTheme(undefined, false);
		setKeybindings(new KeybindingsManager());
	});

	it("returns the previous lines while nothing it reads changes, until invalidated", () => {
		const fixture = createFixture();
		const first = fixture.footer.render(fixture.width);

		expect(fixture.footer.render(fixture.width)).toBe(first);
		fixture.footer.invalidate();
		const rebuilt = fixture.footer.render(fixture.width);
		expect(rebuilt).not.toBe(first);
		expect(rebuilt).toEqual(first);
	});

	it.each(INPUT_CHANGES)("renders what a fresh footer renders after the $name changes", ({ options, apply }) => {
		const fixture = createFixture(options);
		const before = fixture.footer.render(fixture.width);

		apply(fixture);
		const after = fixture.footer.render(fixture.width);

		expect(after).not.toEqual(before);
		expect(after).toEqual(renderFresh(fixture));
	});
});
