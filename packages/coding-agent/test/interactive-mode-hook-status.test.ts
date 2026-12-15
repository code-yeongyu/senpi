import { Container } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type ToolHookStatusEvent = Extract<AgentSessionEvent, { type: "tool_hook_status" }>;

type HookStatusPrototype = {
	handleEvent(this: HookStatusThis, event: ToolHookStatusEvent): Promise<void>;
	handleToolHookStatusEvent(this: HookStatusThis, event: ToolHookStatusEvent): void;
	refreshToolHookStatuses(this: HookStatusThis): void;
	stopToolHookStatusTimer(this: HookStatusThis): void;
	clearToolHookStatusRevealTimer(this: HookStatusThis): void;
	clearToolHookStatuses(this: HookStatusThis): void;
};

type HookStatusThis = {
	isInitialized: boolean;
	footer: { invalidate(): void };
	activeToolHooks: Map<string, Extract<ToolHookStatusEvent, { phase: "start" }>>;
	hookStatusContainer: Container;
	startToolHookStatusTimer(): void;
	stopToolHookStatusTimer(): void;
	clearToolHookStatusRevealTimer(): void;
	refreshToolHookStatuses(): void;
	handleToolHookStatusEvent(event: ToolHookStatusEvent): void;
	hookStatusIntervalId?: NodeJS.Timeout;
	hookStatusRevealTimeoutId?: NodeJS.Timeout;
	ui: { requestRender(): void };
};

const prototype = InteractiveMode.prototype as unknown as HookStatusPrototype;

function createHookStatusThis(): HookStatusThis {
	return {
		isInitialized: true,
		footer: { invalidate: vi.fn() },
		activeToolHooks: new Map(),
		hookStatusContainer: new Container(),
		startToolHookStatusTimer: vi.fn(),
		stopToolHookStatusTimer: vi.fn(),
		clearToolHookStatusRevealTimer: prototype.clearToolHookStatusRevealTimer,
		refreshToolHookStatuses: prototype.refreshToolHookStatuses,
		handleToolHookStatusEvent: prototype.handleToolHookStatusEvent,
		ui: { requestRender: vi.fn() },
	};
}

function hookEvent(
	phase: "start" | "update",
	hookRunId: string,
	startedAt: number,
	statusMessage = `running ${hookRunId}`,
): ToolHookStatusEvent {
	return {
		type: "tool_hook_status",
		phase,
		hookRunId,
		hookName: "PreToolUse",
		toolName: "bash",
		toolCallId: `call-${hookRunId}`,
		extensionPath: "<builtin:moved-path-guard>",
		statusMessage,
		startedAt,
	};
}

function hookEndEvent(
	hookRunId: string,
	startedAt: number,
	completedAt: number,
	status: "completed" | "blocked" | "failed" = "completed",
): ToolHookStatusEvent {
	return { ...hookEvent("start", hookRunId, startedAt), phase: "end", completedAt, status };
}

function renderHookStatus(container: Container): string {
	return stripAnsi(container.children.flatMap((child) => child.render(120)).join("\n"))
		.split("\n")
		.map((line) => line.replace(/\s+$/g, ""))
		.join("\n")
		.trim();
}

describe("InteractiveMode hook status events", () => {
	const now = new Date("2026-05-19T08:00:00.000Z").getTime();

	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("renders and clears live hook status rows with elapsed time", async () => {
		vi.useFakeTimers({ now });
		const fakeThis = createHookStatusThis();
		const { hookStatusContainer } = fakeThis;

		await prototype.handleEvent.call(fakeThis, {
			type: "tool_hook_status",
			phase: "start",
			hookRunId: "run-1",
			hookName: "PostToolUse",
			toolName: "bash",
			toolCallId: "call-1",
			extensionPath: "<builtin:permission-system>",
			statusMessage: "matching project rules",
			startedAt: now - 7_000,
		});

		expect(renderHookStatus(hookStatusContainer)).toContain("Running PostToolUse hook: matching project rules (7s)");
		expect(fakeThis.startToolHookStatusTimer).toHaveBeenCalledTimes(1);

		await prototype.handleEvent.call(fakeThis, {
			type: "tool_hook_status",
			phase: "end",
			hookRunId: "run-1",
			hookName: "PostToolUse",
			toolName: "bash",
			toolCallId: "call-1",
			extensionPath: "<builtin:permission-system>",
			statusMessage: "matching project rules",
			startedAt: now - 7_000,
			completedAt: now,
			status: "completed",
		});

		expect(hookStatusContainer.children).toHaveLength(0);
		expect(fakeThis.stopToolHookStatusTimer).toHaveBeenCalledTimes(1);
	});

	test("replaces the row label on update events without resetting elapsed time", async () => {
		vi.useFakeTimers({ now });
		const fakeThis = createHookStatusThis();
		const { hookStatusContainer } = fakeThis;

		await prototype.handleEvent.call(fakeThis, {
			type: "tool_hook_status",
			phase: "start",
			hookRunId: "run-update",
			hookName: "PostToolUse",
			toolName: "bash",
			toolCallId: "call-1",
			extensionPath: "<builtin:hooks>",
			statusMessage: "running hooks",
			startedAt: now - 7_000,
		});
		await prototype.handleEvent.call(fakeThis, {
			type: "tool_hook_status",
			phase: "update",
			hookRunId: "run-update",
			hookName: "PostToolUse",
			toolName: "bash",
			toolCallId: "call-1",
			extensionPath: "<builtin:hooks>",
			statusMessage: "(OmO) Checking Comments",
			startedAt: now - 7_000,
		});

		const rendered = renderHookStatus(hookStatusContainer);
		expect(rendered).toContain("Running PostToolUse hook: (OmO) Checking Comments (7s)");
		expect(rendered).not.toContain("running hooks");
		expect(fakeThis.activeToolHooks.size).toBe(1);

		await prototype.handleEvent.call(fakeThis, {
			type: "tool_hook_status",
			phase: "update",
			hookRunId: "run-unknown",
			hookName: "PostToolUse",
			toolName: "bash",
			toolCallId: "call-2",
			extensionPath: "<builtin:hooks>",
			statusMessage: "ghost",
			startedAt: now,
		});
		expect(fakeThis.activeToolHooks.size).toBe(1);
		expect(renderHookStatus(hookStatusContainer)).not.toContain("ghost");

		await prototype.handleEvent.call(fakeThis, {
			type: "tool_hook_status",
			phase: "end",
			hookRunId: "run-update",
			hookName: "PostToolUse",
			toolName: "bash",
			toolCallId: "call-1",
			extensionPath: "<builtin:hooks>",
			statusMessage: "(OmO) Checking Comments",
			startedAt: now - 7_000,
			completedAt: now,
			status: "completed",
		});
		expect(hookStatusContainer.children).toHaveLength(0);
	});
});

describe("InteractiveMode hook status visibility delay (senpi#8259)", () => {
	const now = new Date("2026-12-07T12:00:00.000Z").getTime();

	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function createTimedHookStatusThis(): HookStatusThis {
		const fakeThis = createHookStatusThis();
		fakeThis.stopToolHookStatusTimer = prototype.stopToolHookStatusTimer;
		return fakeThis;
	}

	test("a hook that ends inside the threshold never adds a row", async () => {
		vi.useFakeTimers({ now });
		const fakeThis = createTimedHookStatusThis();

		await prototype.handleEvent.call(fakeThis, hookEvent("start", "fast", now));
		expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
		vi.advanceTimersByTime(5);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
		await prototype.handleEvent.call(fakeThis, hookEvent("update", "fast", now, "still fast"));
		expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
		await prototype.handleEvent.call(fakeThis, hookEndEvent("fast", now, now + 5));

		vi.advanceTimersByTime(1_000);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
		expect(fakeThis.startToolHookStatusTimer).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	test("a short hook running beside a long one adds no row of its own", async () => {
		vi.useFakeTimers({ now });
		const fakeThis = createTimedHookStatusThis();

		await prototype.handleEvent.call(fakeThis, hookEvent("start", "long", now));
		vi.advanceTimersByTime(500);
		expect(renderHookStatus(fakeThis.hookStatusContainer)).toContain("running long");

		await prototype.handleEvent.call(fakeThis, hookEvent("start", "short", now + 500));
		expect(fakeThis.hookStatusContainer.children).toHaveLength(1);
		vi.advanceTimersByTime(5);
		fakeThis.refreshToolHookStatuses();
		expect(fakeThis.hookStatusContainer.children).toHaveLength(1);
		await prototype.handleEvent.call(fakeThis, hookEndEvent("short", now + 500, now + 505));

		vi.advanceTimersByTime(1_000);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(1);
		expect(renderHookStatus(fakeThis.hookStatusContainer)).not.toContain("running short");
	});

	test("a hook held past the threshold shows one row on time, timed from its original start", async () => {
		vi.useFakeTimers({ now });
		const fakeThis = createTimedHookStatusThis();

		await prototype.handleEvent.call(fakeThis, hookEvent("start", "slow", now - 100));
		vi.advanceTimersByTime(299);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(1);
		expect(fakeThis.startToolHookStatusTimer).toHaveBeenCalled();

		vi.setSystemTime(now + 2_900);
		await prototype.handleEvent.call(fakeThis, hookEvent("update", "slow", now - 100, "checking comments"));
		const rendered = renderHookStatus(fakeThis.hookStatusContainer);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(1);
		expect(rendered).toContain("Running PreToolUse hook: checking comments (3s)");
	});

	test.each(["completed", "blocked", "failed"] as const)(
		"an end with status %s clears the row and every pending timer",
		async (status) => {
			vi.useFakeTimers({ now });
			const fakeThis = createTimedHookStatusThis();

			await prototype.handleEvent.call(fakeThis, hookEvent("start", "visible", now - 1_000));
			await prototype.handleEvent.call(fakeThis, hookEvent("start", "pending", now));
			expect(fakeThis.hookStatusContainer.children).toHaveLength(1);
			expect(fakeThis.hookStatusRevealTimeoutId).toBeDefined();

			await prototype.handleEvent.call(fakeThis, hookEndEvent("visible", now - 1_000, now, status));
			await prototype.handleEvent.call(fakeThis, hookEndEvent("pending", now, now, status));

			expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
			expect(fakeThis.hookStatusRevealTimeoutId).toBeUndefined();
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	test("teardown clears a pending reveal so no row appears afterwards", async () => {
		vi.useFakeTimers({ now });
		const fakeThis = createTimedHookStatusThis();

		await prototype.handleEvent.call(fakeThis, hookEvent("start", "pending", now));
		expect(vi.getTimerCount()).toBe(1);
		prototype.clearToolHookStatuses.call(fakeThis);

		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(1_000);
		expect(fakeThis.hookStatusContainer.children).toHaveLength(0);
		expect(fakeThis.activeToolHooks.size).toBe(0);
	});
});
