import { type Container, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { ExtensionUIContext } from "../../src/core/extensions/types.ts";
import type { SessionLifecycle } from "../../src/core/session-lifecycle-types.ts";
import { renderActivityStatuses } from "../../src/modes/interactive/components/activity-status.ts";
import { WorkingStatusIndicator } from "../../src/modes/interactive/components/status-indicator.ts";
import type { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";
import { createTuiLifecycle, emit, invoke, renderFooter, renderPromptBorder } from "./tui-lifecycle-harness.ts";

const cleanups: Array<() => unknown> = [];
beforeAll(() => initTheme("dark"));
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function createMode(): Promise<{ mode: InteractiveMode; ui: ExtensionUIContext }> {
	const { mode } = await createTuiLifecycle(cleanups);
	return { mode, ui: invoke(mode, "createExtensionUIContext") as ExtensionUIContext };
}

function rulesAround(border: string): [number, number] {
	return [/^─*/.exec(border)?.[0].length ?? 0, /─*$/.exec(border)?.[0].length ?? 0];
}

it.each([
	["goal", "Pursuing goal (12m)", "◆ Pursuing goal · 12m"],
	["goal", "Goal blocked: needs a token", "• Goal blocked: needs a token"],
	["goal-wait", "██▏░░░░░░░ goal resumes in 0:47", " Goal resumes in 0:47 "],
	["session-pause", "Paused · 1 update held", "• Paused · 1 update held"],
])("centers the %s status in the prompt border and leaves it out of the footer", async (key, text, shown) => {
	const { mode, ui } = await createMode();
	ui.setStatus(key, text);
	ui.setStatus("badge", "my badge");

	const border = renderPromptBorder(mode, 100);
	expect(border).toContain(`─ ${shown} ─`);
	const [left, right] = rulesAround(border);
	expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
	expect(renderFooter(mode, 100)).toContain("my badge");
	expect(renderFooter(mode, 100)).not.toContain(text);
});

it("keeps the watched monitors in the footer", async () => {
	const { mode, ui } = await createMode();
	ui.setStatus("monitors", "◉ watching build (3s)");
	expect(renderPromptBorder(mode, 100)).toBe("─".repeat(100));
	expect(renderFooter(mode, 160)).toContain("◉ watching build (3s)");
});

it("says it waits for background work only when that is more than the watched monitors", async () => {
	const { harness, mode, base } = await createTuiLifecycle(cleanups);
	const monitors = { source: "terminal-monitors", activeCount: 1, items: [{ id: "bash_1", label: "build log" }] };
	const waitFor = (seq: number, background: NonNullable<SessionLifecycle["waitingOn"]>["background"]) =>
		emit(harness.session, {
			...base,
			seq,
			state: "waiting_background",
			waitingOn: { children: 0, background, human: [] },
		});
	waitFor(101, [monitors]);
	expect(renderPromptBorder(mode, 120)).toBe("─".repeat(120));
	waitFor(102, [monitors, { source: "senpi-codemode", activeCount: 1 }]);
	expect(renderPromptBorder(mode, 120)).toContain("─ • Waiting for 1 eval ─");
});

it("leaves the prompt border plain once the session is done", async () => {
	const { mode } = await createMode();
	expect(renderPromptBorder(mode, 40)).toBe("─".repeat(40));
	expect(renderFooter(mode, 160)).not.toContain("done");
});

it("says it waits for the person only for waits that have no question on screen", async () => {
	const { harness, mode, base } = await createTuiLifecycle(cleanups);
	const waitFor = (kind: "question" | "approval", seq: number) =>
		emit(harness.session, {
			...base,
			seq,
			state: "waiting_human",
			waitingOn: {
				children: 0,
				background: [
					{ source: "terminal-monitors", activeCount: 1, items: [{ id: "bash_1", label: "build log" }] },
				],
				human: [
					{ kind, originSessionId: harness.session.sessionId, requestId: kind, revision: 1, since: base.since },
				],
			},
		});
	waitFor("question", 101);
	expect(renderPromptBorder(mode, 80)).toBe("─".repeat(80));
	waitFor("approval", 102);
	expect(renderPromptBorder(mode, 80)).toContain("─ • Waiting for you · approval ─");
});

it("draws the working indicator and the goal together in the middle, the indicator first", async () => {
	const { mode, ui } = await createMode();
	const indicator = new WorkingStatusIndicator(Reflect.get(mode, "ui"), "Working");
	cleanups.push(() => indicator.dispose());
	(Reflect.get(mode, "showStatusIndicator") as (value: WorkingStatusIndicator) => void).call(mode, indicator);
	ui.setStatus("goal", "Pursuing goal (12m)");

	const border = renderPromptBorder(mode, 100);
	expect(border).toMatch(/─ \S Working {2}◆ Pursuing goal · 12m ─/);
	const [left, right] = rulesAround(border);
	expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
	for (const width of [1, 4, 10, 20, 40]) expect(visibleWidth(renderPromptBorder(mode, width))).toBe(width);
});

it("lets ultraworking stand for the working indicator, but not for a message that asks for an answer", async () => {
	const { mode, ui } = await createMode();
	ui.setStatus("ulw-loop", "⚡ ultraworking");
	ui.setStatus("goal", "Pursuing goal (2m)");
	invoke(mode, "showWorkingStatusIndicator");
	cleanups.push(() => invoke(mode, "clearStatusIndicator"));
	expect(renderPromptBorder(mode, 100)).toContain("─ ⚡ Ultraworking · 2m ─");

	const tool = { toolCallId: "call", toolName: "bash", args: { command: "bun test" } };
	(Reflect.get(mode, "handleToolExecutionStart") as (event: object) => void).call(mode, tool);
	expect(renderPromptBorder(mode, 100)).toContain("─ ⚡ Ultraworking · 2m ─");

	ui.setWorkingMessage("Waiting for your answer");
	expect(renderPromptBorder(mode, 100)).toMatch(/─ \S Waiting for your answer .*⚡ Ultraworking · 2m ─/);

	ui.setWorkingMessage(undefined);
	ui.setStatus("ulw-loop", undefined);
	expect(renderPromptBorder(mode, 100)).toContain("Working");
});

it.each([44, 80, 130])("always shows at %i columns that the session runs on a fallback model", async (width) => {
	const { mode, ui } = await createMode();
	ui.setStatus("  omo-native", "OmO Native by Q Kim");
	ui.setStatus("goal", "Pursuing goal (12m)");
	invoke(mode, "showWorkingStatusIndicator");
	cleanups.push(() => invoke(mode, "clearStatusIndicator"));
	const handleEvent = Reflect.get(mode, "handleEvent") as (event: object) => Promise<void>;
	await handleEvent.call(mode, {
		type: "retry_fallback_applied",
		from: "faux/faux-1",
		to: "faux/faux-2",
		reason: "overloaded",
	});
	expect(renderFooter(mode, width)).toContain("fallback: faux");
	expect(renderPromptBorder(mode, width)).not.toContain("allback");
});

it("shows the activity in the footer while the prompt border cannot", async () => {
	const { mode, ui } = await createMode();
	ui.setStatus("goal", "Goal blocked: needs a token");
	const editor = Reflect.get(mode, "defaultEditor") as { setReplyLabel(label: string | undefined): void };

	editor.setReplyLabel("reply to Auth");
	expect(renderPromptBorder(mode, 100)).not.toContain("Goal blocked");
	expect(renderFooter(mode, 160)).toContain("Goal blocked: needs a token");

	editor.setReplyLabel(undefined);
	expect(renderPromptBorder(mode, 100)).toContain("Goal blocked: needs a token");
	expect(renderFooter(mode, 160)).not.toContain("Goal blocked");
});

it("joins ultraworking and the goal time, sweeps nothing else, and leaves the list of wake sources out", async () => {
	const { harness, mode, base } = await createTuiLifecycle(cleanups);
	const ui = invoke(mode, "createExtensionUIContext") as ExtensionUIContext;
	ui.setStatus("ulw-loop", "⚡ ultraworking");
	ui.setStatus("goal", "Pursuing goal (2m)");
	ui.setStatus("goal-wait", "██▏░░░░░░░ goal continues in 3:39 · 1 eval");
	ui.setStatus("todo-waiting", "waiting: terminal-monitors, active-goal");
	emit(harness.session, {
		...base,
		seq: 101,
		state: "waiting_background",
		waitingOn: { children: 0, background: [{ source: "senpi-codemode", activeCount: 1 }], human: [] },
	});
	expect(renderPromptBorder(mode, 120)).toMatch(/─ ⚡ Ultraworking · 2m {3}Goal continues in 3:39 · 1 eval {2}─/);
	expect(renderFooter(mode, 160)).not.toContain("waiting:");

	const statuses = new Map([
		["ulw-loop", "⚡ ultraworking"],
		["goal", "Goal blocked: x"],
	]);
	const parts = renderActivityStatuses(
		statuses,
		true,
		(label) => `[${label}]`,
		(label) => `<${label}>`,
	);
	expect(parts.map(stripAnsi)).toEqual(["⚡ <Ultraworking>", "• [Goal blocked]: x"]);
});

it("marks ultraworking with a bolt that takes the theme's color on a light theme", () => {
	const statuses = new Map([["ulw-loop", "⚡ ultraworking"]]);
	const same = (label: string) => label;
	cleanups.push(() => initTheme("dark"));
	initTheme("light");
	expect(renderActivityStatuses(statuses, true, same, same).map(stripAnsi)).toEqual(["ϟ Ultraworking"]);
	initTheme("dark");
	expect(renderActivityStatuses(statuses, true, same, same).map(stripAnsi)).toEqual(["⚡ Ultraworking"]);
});

it("does not repeat why the goal is blocked", async () => {
	const { harness, mode, base } = await createTuiLifecycle(cleanups);
	const ui = invoke(mode, "createExtensionUIContext") as ExtensionUIContext;
	ui.setStatus("goal", "Goal blocked: repeated output");
	const wait = { originSessionId: harness.session.sessionId, requestId: "goal", revision: 1, since: base.since };
	emit(harness.session, {
		...base,
		seq: 101,
		state: "waiting_human",
		waitingOn: { children: 0, background: [], human: [{ kind: "goal_blocked", ...wait }] },
		lastStop: { cause: "goal_guard", guard: "repetition", runId: "run", at: base.since, epoch: base.epoch },
	});
	const border = renderPromptBorder(mode, 120);
	expect(border).toContain("Goal blocked: repeated output");
	expect(border).not.toContain("Waiting for you");
});

it("keeps the activity in the border of an expanded async question", async () => {
	const { mode, ui } = await createMode();
	ui.setStatus("goal", "Goal blocked: needs a token");
	void ui.question?.({
		requestId: "color",
		questions: [
			{ id: "color", header: "Color", question: "Which color?", options: [{ label: "Red" }], multiSelect: false },
		],
		waitForAnswer: false,
		timeoutMs: 60_000,
	});
	expect(renderPromptBorder(mode, 100)).toContain("Goal blocked: needs a token");

	expect(invoke(mode, "expandPendingQuestion")).toBe(true);

	const dialog = (Reflect.get(mode, "editorContainer") as Container).render(100).map(stripAnsi);
	expect(dialog.join("\n")).toContain("Which color?");
	expect(dialog[0]).toContain("─ • Goal blocked: needs a token ─");
	expect(renderFooter(mode, 160)).not.toContain("Goal blocked");
});
