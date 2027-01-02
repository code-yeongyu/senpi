import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	GOAL_CACHE_WARMUP_ENTRY_TYPE,
	type GoalCacheWarmupEntryData,
} from "../../src/core/extensions/builtin/goal/cache-warm.ts";
import { renderGoalCacheWarmupEntry } from "../../src/core/extensions/builtin/goal/cache-warm-renderer.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../../src/core/extensions/builtin/monitor-state-event.ts";
import type { ExtensionContext, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { initTheme, theme } from "../../src/modes/interactive/theme/theme.ts";
import {
	cleanAssistantStop,
	cleanupGoalMonitorTempDirs,
	createGoalHarness,
	type GoalHarness,
	makeGoalContext,
	runGoalHandlers,
	waitForEventCount,
	waitForSentCount,
} from "./goal-monitor-test-harness.ts";

const LOOK = "<goal_wait_look>";

function reply(text: string): AgentMessage {
	const message = cleanAssistantStop();
	if (message.role !== "assistant") throw new Error("Expected an assistant message");
	return { ...message, content: [{ type: "text", text }] };
}

/** A goal that waits on one live source, and what its extension has put on the screen besides the model's replies. */
class Wait {
	readonly harness: GoalHarness = createGoalHarness();
	readonly notices: readonly string[];
	readonly #ctx: ExtensionContext;
	readonly #source: string;

	private constructor(ctx: ExtensionContext, notices: readonly string[], source: string) {
		this.#ctx = ctx;
		this.notices = notices;
		this.#source = source;
	}

	static async on(source: string): Promise<Wait> {
		vi.useFakeTimers();
		const notices: string[] = [];
		const ctx = await makeGoalContext(notices, `row-${source}`, { pendingMessages: false });
		const wait = new Wait(ctx, notices, source);
		await runGoalHandlers(
			wait.harness.handlers,
			"session_start",
			{ type: "session_start", reason: "reload" },
			wait.#ctx,
		);
		await wait.harness.tools
			.get("create_goal")
			?.execute("create", { objective: "Wait" }, undefined, undefined, wait.#ctx as ExtensionToolContext);
		await wait.report(1);
		await wait.answer("Started.");
		return wait;
	}

	async report(activeCount: number): Promise<void> {
		this.harness.events.emit(WAKE_SOURCE_STATE_EVENT, { source: this.#source, activeCount });
		await this.harness.events.flush();
	}

	async answer(text: string): Promise<void> {
		await runGoalHandlers(this.harness.handlers, "agent_start", { type: "agent_start" }, this.#ctx);
		await runGoalHandlers(
			this.harness.handlers,
			"agent_end",
			{ type: "agent_end", messages: [reply(text)] },
			this.#ctx,
		);
	}

	/** Lets the armed look come due; returns what the model is asked. */
	async nextLook(): Promise<string> {
		const asked = waitForSentCount(this.harness, this.harness.sent.length + 1);
		await vi.advanceTimersToNextTimerAsync();
		while (this.#armed()) await vi.advanceTimersToNextTimerAsync();
		await asked;
		return this.harness.sent.at(-1)?.message.content ?? "";
	}

	/** Wait cards that take space on the screen, in the order they were written. */
	cards(): string[] {
		return this.harness.entries
			.filter((entry) => entry.customType === GOAL_CACHE_WARMUP_ENTRY_TYPE)
			.flatMap((entry, index) => {
				const component = renderGoalCacheWarmupEntry(
					{
						type: "custom",
						id: `entry-${index}`,
						parentId: null,
						timestamp: "2026-12-28T00:00:00.000Z",
						customType: entry.customType,
						data: entry.data as GoalCacheWarmupEntryData,
					},
					{ expanded: false },
					theme,
				);
				return component === undefined ? [] : [component.render(100).join("\n")];
			});
	}

	#armed(): boolean {
		const last = this.harness.events.emitted.findLast((event) => event.channel === "goal_continuation_timer_state");
		return (last?.data as { readonly armed?: boolean } | undefined)?.armed === true;
	}
}

describe("what a waiting goal adds to the screen", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(async () => {
		vi.useRealTimers();
		await cleanupGoalMonitorTempDirs();
	});

	it.each(["terminal-monitors", "senpi-task"])(
		"is only the model's one line for each look at %s that finds nothing new",
		async (source) => {
			const wait = await Wait.on(source);
			await wait.nextLook();
			await wait.answer("Still waiting: the build.");
			const cards = wait.cards().length;

			for (let look = 0; look < 5; look++) {
				expect(await wait.nextLook()).toContain(LOOK);
				await wait.answer("Still waiting: the build.");
			}

			expect(wait.cards()).toHaveLength(cards);
			expect(wait.notices).toEqual([]);
		},
	);

	it("is a card again when the sources deliver after a quiet wait", async () => {
		const wait = await Wait.on("terminal-monitors");
		await wait.nextLook();
		await wait.answer("Still waiting: the build.");
		const cards = wait.cards().length;

		const resumed = waitForEventCount(wait.harness.events, "goal_continuation_resumed", 2);
		await wait.report(0);
		expect(await wait.nextLook()).not.toContain(LOOK);
		await resumed;

		expect(wait.cards()).toHaveLength(cards + 1);
	});

	it("keeps every wait recorded for a restart, also the ones without a card", async () => {
		const wait = await Wait.on("terminal-monitors");
		await wait.nextLook();
		await wait.answer("Still waiting: the build.");

		expect(wait.harness.entries.at(-1)).toMatchObject({
			customType: GOAL_CACHE_WARMUP_ENTRY_TYPE,
			data: { phase: "scheduled", quiet: true, dueAtMs: expect.any(Number) },
		});
	});
});
