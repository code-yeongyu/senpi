import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readGoal, recordGoalContinuationStopped } from "../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../src/core/extensions/builtin/goal/store-ref.ts";
import {
	WAKE_SOURCE_STATE_EVENT,
	type WakeSourceStateEvent,
} from "../../src/core/extensions/builtin/monitor-state-event.ts";
import type { ExtensionContext, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import {
	cleanAssistantStop,
	cleanupGoalMonitorTempDirs,
	createGoalHarness,
	type GoalHarness,
	makeGoalContext,
	runGoalHandlers,
	waitForSentCount,
} from "./goal-monitor-test-harness.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

afterEach(async () => {
	vi.useRealTimers();
	await cleanupGoalMonitorTempDirs();
});

function reply(text: string): AgentMessage {
	const message = cleanAssistantStop();
	if (message.role !== "assistant") throw new Error("Expected an assistant message");
	return { ...message, content: [{ type: "text", text }] };
}

function ran(command: string, output: string): AgentMessage[] {
	const last = reply("Did it.");
	if (last.role !== "assistant") throw new Error("Expected an assistant message");
	return [
		{
			...last,
			content: [{ type: "toolCall", id: command, name: "bash", arguments: { command } }],
			stopReason: "toolUse",
		},
		{
			role: "toolResult",
			toolCallId: command,
			toolName: "bash",
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp: last.timestamp,
		},
		last,
	];
}

const QUIET = [reply("Still waiting.")];
const WATCHED_CHILD = { stalled: [] as const };

/** One session whose goal extension can be replaced, as a reload or a new host does; the transcript stays. */
class Session {
	readonly #generations: GoalHarness[] = [];
	readonly #messages: { readonly before: number; readonly generation: number }[] = [];
	readonly #ctx: ExtensionContext;

	private constructor(base: ExtensionContext) {
		this.#ctx = { ...base, sessionManager: { ...base.sessionManager, getBranch: async () => this.#branch() } };
	}

	static async open(
		sources: Readonly<Record<string, number>>,
		signal: { readonly stalled?: readonly { readonly id: string; readonly reason: string }[] } = {},
	): Promise<Session> {
		vi.useFakeTimers();
		const session = new Session(await makeGoalContext([], "wait-channels"));
		await session.replace("startup", { early: sources, signal });
		await session.harness.tools
			.get("create_goal")
			?.execute("create", { objective: "Wait" }, undefined, undefined, session.#ctx as ExtensionToolContext);
		return session;
	}

	get harness(): GoalHarness {
		const current = this.#generations.at(-1);
		if (current === undefined) throw new Error("No generation");
		return current;
	}

	get asked(): readonly string[] {
		return this.#generations.flatMap((generation) => generation.sent.map((item) => item.message.content));
	}

	/** Ends the current extensions and starts new ones; `early` sources report before the goal extension starts. */
	async replace(
		reason: "startup" | "reload" | "resume",
		{
			early = {},
			signal = {},
			signals = {},
		}: {
			readonly early?: Readonly<Record<string, number>>;
			readonly signal?: { readonly stalled?: readonly { readonly id: string; readonly reason: string }[] };
			readonly signals?: Readonly<Record<string, WakeSourceStateEvent["stalled"]>>;
		} = {},
	): Promise<void> {
		if (this.#generations.length > 0)
			await runGoalHandlers(
				this.harness.handlers,
				"session_shutdown",
				{ type: "session_shutdown", reason },
				this.#ctx,
			);
		this.#generations.push(createGoalHarness());
		for (const [source, activeCount] of Object.entries(early))
			await this.report({
				source,
				activeCount,
				...signal,
				...(signals[source] === undefined ? {} : { stalled: signals[source] }),
			});
		await runGoalHandlers(this.harness.handlers, "session_start", { type: "session_start", reason }, this.#ctx);
	}

	async report(event: WakeSourceStateEvent): Promise<void> {
		this.harness.events.emit(WAKE_SOURCE_STATE_EVENT, event);
		await this.harness.events.flush();
	}

	async turn(messages: AgentMessage[] = QUIET, during: () => Promise<void> = async () => {}): Promise<void> {
		this.#messages.push({ generation: this.#generations.length - 1, before: this.harness.entries.length });
		await runGoalHandlers(this.harness.handlers, "agent_start", { type: "agent_start" }, this.#ctx);
		await during();
		await runGoalHandlers(this.harness.handlers, "agent_end", { type: "agent_end", messages }, this.#ctx);
	}

	/** Advances the clock until the wait fires, and returns how long that took; undefined when it does not. */
	async untilAsked(limitMs: number): Promise<number | undefined> {
		const start = Date.now();
		while (Date.now() - start < limitMs) {
			await vi.advanceTimersByTimeAsync(SECOND);
			if (this.#armed()) continue;
			const waitedMs = Date.now() - start;
			await waitForSentCount(this.harness, this.harness.sent.length + 1);
			return waitedMs;
		}
		return undefined;
	}

	armedDueAt(): number | undefined {
		const states = this.harness.events.emitted.filter((event) => event.channel === "goal_continuation_timer_state");
		const last = states.at(-1)?.data as { readonly armed?: boolean; readonly dueAtMs?: number } | undefined;
		return last?.armed === true ? last.dueAtMs : undefined;
	}

	#armed(): boolean {
		const state = this.harness.events.emitted
			.filter((event) => event.channel === "goal_continuation_timer_state")
			.at(-1);
		return state !== undefined && (state.data as { armed: boolean }).armed;
	}

	async armFourthHourWait(): Promise<void> {
		await this.turn();
		for (const delay of [4.5 * MINUTE, HOUR, 2 * HOUR]) {
			expect(await this.untilAsked(delay + SECOND)).toBe(delay);
			await this.turn();
		}
	}

	/** What the continuation guard leaves of a goal that went stale: still active, with the stop on record. */
	async stopContinuation(): Promise<void> {
		const ref = goalStoreRef(this.#ctx.sessionManager, this.#ctx.cwd);
		const goal = await readGoal(ref);
		if (goal === null) throw new Error("No goal");
		const stopped = {
			reason: "stale",
			consecutiveContinuations: 0,
			unattendedContinuations: 0,
			noProgressContinuations: 0,
		} as const;
		await recordGoalContinuationStopped(ref, goal, Date.now(), undefined, stopped);
		this.harness.entries.push({ customType: "goal-continuation-stopped", data: { goalId: goal.id, ...stopped } });
	}

	async waitQuietly(): Promise<void> {
		await this.turn();
		expect(await this.untilAsked(5 * MINUTE)).toBe(4.5 * MINUTE);
		await this.turn();
	}

	#branch() {
		return this.#generations.flatMap((generation, generationIndex) =>
			generation.entries.flatMap((entry, index) => [
				...this.#messages
					.filter((message) => message.generation === generationIndex && message.before === index)
					.map(() => ({ type: "message", message: QUIET[0] })),
				{ type: "custom", customType: entry.customType, data: entry.data },
			]),
		) as never;
	}
}

describe("work done in a re-check", () => {
	it("starts over with the early re-check", async () => {
		const session = await Session.open({ "terminal-monitors": 1 });
		await session.armFourthHourWait();
		expect(await session.untilAsked(5 * HOUR)).toBe(4 * HOUR);

		await session.turn(ran("npm run build", "built"));

		expect(await session.untilAsked(3 * HOUR)).toBe(4.5 * MINUTE);
	});

	it("moves to the next step while a re-check only reads something new", async () => {
		const session = await Session.open({ "terminal-background-sessions": 1 });
		await session.turn(ran("tail -1 job.log", "12/200 done"));
		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
		await session.turn(ran("tail -1 job.log", "40/200 done"));
		expect(await session.untilAsked(3 * HOUR)).toBe(HOUR);
		await session.turn(ran("tail -1 job.log", "90/200 done"));
		expect(await session.untilAsked(4 * HOUR)).toBe(2 * HOUR);
	});
});

describe.each(["reload", "resume", "startup"] as const)("a wait after the session starts again (%s)", (reason) => {
	it("keeps its due time and step when a source reports only after the goal started", async () => {
		const session = await Session.open({ "senpi-task": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		const dueAt = session.armedDueAt();
		await vi.advanceTimersByTimeAsync(HOUR);

		await session.replace(reason);
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(session.armedDueAt()).toBe(dueAt);
		await session.report({ source: "senpi-task", activeCount: 1, stalled: [] });

		expect(await session.untilAsked(4 * HOUR)).toBe(3 * HOUR - MINUTE);
		await session.turn();
		expect(await session.untilAsked(5 * HOUR)).toBe(4 * HOUR);
	});

	it("keeps the due time of a wait that a delivery interrupted", async () => {
		const session = await Session.open({ "senpi-task": 2 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await vi.advanceTimersByTimeAsync(3 * HOUR);
		await session.turn();

		await session.replace(reason);
		await session.report({ source: "senpi-task", activeCount: 2, stalled: [] });

		expect(await session.untilAsked(3 * HOUR)).toBe(HOUR);
	});

	it("asks at once when the source reports that nothing is left", async () => {
		const session = await Session.open({ "senpi-task": 1 }, WATCHED_CHILD);
		await session.waitQuietly();

		await session.replace(reason);
		await session.report({ source: "senpi-task", activeCount: 0, stalled: [] });

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
	});

	it("asks with the reason when a source never reports again", async () => {
		const session = await Session.open({ "omo-dag": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();

		await session.replace(reason);

		expect(await session.untilAsked(HOUR)).toBeLessThanOrEqual(5 * MINUTE + 2 * SECOND);
		expect(session.asked.at(-1)).toContain("omo-dag");
	});

	it("notices that a source came back with fewer channels", async () => {
		const session = await Session.open({ "senpi-task": 1, "terminal-background-sessions": 1 }, WATCHED_CHILD);
		await session.waitQuietly();

		await session.replace(reason, { early: { "terminal-background-sessions": 0 } });
		await session.report({ source: "senpi-task", activeCount: 1, stalled: [] });

		expect(await session.untilAsked(HOUR)).toBeLessThanOrEqual(31 * SECOND);
		expect(session.asked.at(-1)).toContain("terminal-background-sessions");
	});
});

describe("a goal whose continuation stopped", () => {
	it("stays stopped over a reload although the branch still holds its parked wait", async () => {
		const session = await Session.open({ "terminal-monitors": 1 });
		await session.waitQuietly();
		const asked = session.asked.length;
		await session.stopContinuation();

		await session.replace("reload", { early: { "terminal-monitors": 1 } });

		expect(session.armedDueAt()).toBeUndefined();
		await vi.advanceTimersByTimeAsync(5 * HOUR);
		expect(session.asked).toHaveLength(asked);
	});
});

describe("the long steps only apply while every live source is watched", () => {
	it.each<[string, Readonly<Record<string, number>>]>([
		["a detached cell, which may itself wait for a child", { "senpi-codemode": 1 }],
		["a detached cell next to a monitor", { "senpi-codemode": 1, "terminal-monitors": 1 }],
		["a child whose reports carry no stalled list, next to a monitor", { "terminal-monitors": 1, "senpi-task": 1 }],
		["a source senpi does not know", { "unknown-source": 1 }],
	])("keeps today's period for %s", async (_what, sources) => {
		const session = await Session.open(sources);
		await session.turn();
		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
		await session.turn();
		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
	});

	it("takes the long steps for a child whose reports carry stalled, even empty", async () => {
		const session = await Session.open({ "senpi-task": 1 }, WATCHED_CHILD);
		await session.turn();
		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
		await session.turn();
		expect(await session.untilAsked(2 * HOUR)).toBe(HOUR);
	});

	it("returns to the long steps once the unobserved child ends", async () => {
		const session = await Session.open({ "terminal-monitors": 1, "senpi-task": 1 });
		await session.turn();
		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
		await session.turn();
		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
		await session.report({ source: "senpi-task", activeCount: 0 });
		await session.turn();
		expect(await session.untilAsked(2 * HOUR)).toBe(HOUR);
	});

	it("looks back on the short period when an unobserved child appears during a 4 h wait", async () => {
		const session = await Session.open({ "terminal-monitors": 1 });
		await session.armFourthHourWait();
		await vi.advanceTimersByTimeAsync(10 * MINUTE);

		await session.report({ source: "senpi-task", activeCount: 1 });

		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
	});

	it("tells at once that the unobserved child which joined has been silent for long", async () => {
		const session = await Session.open({ "terminal-monitors": 1 });
		await session.armFourthHourWait();

		await session.report({
			source: "senpi-task",
			activeCount: 1,
			silent: [{ id: "st_1", description: "port the parser", sinceMs: Date.now() - 3 * HOUR }],
		});

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("port the parser");
	});

	it("after a reload keeps the parked wait until the child reports, then the report decides", async () => {
		const session = await Session.open({ "senpi-task": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		const dueAt = session.armedDueAt();
		await vi.advanceTimersByTimeAsync(HOUR);

		await session.replace("reload");
		expect(session.armedDueAt()).toBe(dueAt);
		await session.report({ source: "senpi-task", activeCount: 1 });

		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
	});

	it("after a reload a watched report keeps the parked 4 h wait", async () => {
		const session = await Session.open({ "senpi-task": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await vi.advanceTimersByTimeAsync(HOUR);

		await session.replace("reload");
		await session.report({ source: "senpi-task", activeCount: 1, stalled: [] });

		expect(await session.untilAsked(4 * HOUR)).toBe(3 * HOUR);
	});
});

describe("a channel that can no longer deliver", () => {
	const stalled = [{ id: "c1", description: "watch the log", reason: "it is paused" }];

	it.each([1, 2])("asks once with the reason when it is one of %i", async (activeCount) => {
		const session = await Session.open({ "terminal-monitors": activeCount });
		await session.waitQuietly();

		await session.report({ source: "terminal-monitors", activeCount, stalled });

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("watch the log");
		expect(session.asked.at(-1)).toContain("it is paused");
	});

	it("stays quiet about it afterwards while another channel lives, also over a reload", async () => {
		const session = await Session.open({ "senpi-task": 2 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await session.report({ source: "senpi-task", activeCount: 2, stalled });
		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		await session.turn();
		await session.report({ source: "senpi-task", activeCount: 2, stalled });
		expect(await session.untilAsked(HOUR)).toBeUndefined();

		await session.replace("reload");
		await session.report({ source: "senpi-task", activeCount: 2, stalled });

		expect(await session.untilAsked(30 * MINUTE)).toBeUndefined();
	});

	it("is told when it stalls during a turn", async () => {
		const session = await Session.open({ "senpi-task": 2 });
		await session.turn(QUIET, () => session.report({ source: "senpi-task", activeCount: 2, stalled }));

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("it is paused");
	});
});

describe("a live channel that vanishes next to one that stalled before", () => {
	const stalled = [{ id: "c1", description: "watch the log", reason: "it is paused" }];

	async function toldAboutTheStall(): Promise<Session> {
		const session = await Session.open({ "senpi-task": 3, "terminal-monitors": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await session.report({ source: "senpi-task", activeCount: 3, stalled });
		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		await session.turn();
		return session;
	}

	it("is named after 30 s", async () => {
		const session = await toldAboutTheStall();

		await session.report({ source: "senpi-task", activeCount: 2, stalled });

		expect(await session.untilAsked(HOUR)).toBe(30 * SECOND);
		expect(session.asked.at(-1)).toContain("senpi-task went from 2 to 1");
	});

	it("is named when it vanished over a restart", async () => {
		const session = await toldAboutTheStall();

		await session.replace("reload", { early: { "terminal-monitors": 1 } });
		await session.report({ source: "senpi-task", activeCount: 2, stalled });

		expect(await session.untilAsked(HOUR)).toBe(30 * SECOND);
		expect(session.asked.at(-1)).toContain("senpi-task went from 2 to 1");
	});

	it("is not suspected when only the stalled one was removed", async () => {
		const session = await toldAboutTheStall();

		await session.report({ source: "senpi-task", activeCount: 2, stalled: [] });

		expect(await session.untilAsked(HOUR)).toBeUndefined();
	});

	it("is not suspected when a second one stalls, which says so itself, also over a restart", async () => {
		const both = [...stalled, { id: "c2", description: "watch the tests", reason: "it is paused" }];
		for (const restarted of [false, true]) {
			const session = await toldAboutTheStall();

			if (restarted) await session.replace("reload");
			await session.report({ source: "senpi-task", activeCount: 3, stalled: both });
			if (restarted) await session.report({ source: "terminal-monitors", activeCount: 1 });

			expect(await session.untilAsked(HOUR)).toBe(SECOND);
			expect(session.asked.at(-1)).toContain("watch the tests");
			expect(session.asked.at(-1)).not.toContain("went from");
		}
	});

	it("is not suspected when it stalled before the goal extension started again", async () => {
		const both = [...stalled, { id: "c2", description: "watch the tests", reason: "it is paused" }];
		const session = await toldAboutTheStall();

		await session.replace("reload", {
			early: { "senpi-task": 3, "terminal-monitors": 1 },
			signals: { "senpi-task": both },
		});

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("watch the tests");
		expect(session.asked.at(-1)).not.toContain("went from");
	});
});

describe("a channel that has been silent for long", () => {
	const silent = [{ id: "st_1", description: "run the suite", sinceMs: 0 }];

	it("asks once and keeps waiting for it", async () => {
		const session = await Session.open({ "senpi-task": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await session.report({ source: "senpi-task", activeCount: 1, silent, stalled: [] });
		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("run the suite");
		await session.turn();
		await session.report({ source: "senpi-task", activeCount: 1, silent, stalled: [] });

		expect(await session.untilAsked(HOUR)).toBeUndefined();
	});

	it("without the stalled list wakes once and then keeps today's period", async () => {
		const session = await Session.open({ "senpi-task": 1 });
		await session.turn();
		await session.report({ source: "senpi-task", activeCount: 1, silent });
		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("run the suite");
		await session.turn();

		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
	});
});

describe("the last channel ends", () => {
	it("goes on without calling it a loss, because its result may still be on the way", async () => {
		const session = await Session.open({ "terminal-monitors": 1 });
		await session.waitQuietly();

		await session.report({ source: "terminal-monitors", activeCount: 0 });

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).not.toContain("goal_wait_notice");
	});

	it("names it when it is gone after a restart, because nothing it had to say can come any more", async () => {
		const session = await Session.open({ "terminal-monitors": 1 });
		await session.waitQuietly();

		await session.replace("reload");
		await session.report({ source: "terminal-monitors", activeCount: 0 });

		expect(await session.untilAsked(HOUR)).toBe(SECOND);
		expect(session.asked.at(-1)).toContain("terminal-monitors went from 1 to 0");
	});
});

describe("one of two channels ends", () => {
	it("asks when it ended without a turn", async () => {
		const session = await Session.open({ "senpi-task": 1, "terminal-monitors": 1 }, WATCHED_CHILD);
		await session.armFourthHourWait();

		await session.report({ source: "senpi-task", activeCount: 0, stalled: [] });

		expect(await session.untilAsked(HOUR)).toBe(30 * SECOND);
		expect(session.asked.at(-1)).toContain("senpi-task");
	});

	it("stays with today's period after a child without the stalled list ends", async () => {
		const session = await Session.open({ "terminal-monitors": 1, "senpi-task": 1 });
		await session.turn();

		await session.report({ source: "senpi-task", activeCount: 0 });

		expect(await session.untilAsked(HOUR)).toBe(30 * SECOND);
		expect(session.asked.at(-1)).toContain("senpi-task");
	});

	it("asks 30 s later although the person keeps typing an answer, which moves the question's deadline", async () => {
		const session = await Session.open({ "terminal-monitors": 2 });
		const question = () =>
			session.report({
				source: "ask-user",
				activeCount: 1,
				items: [{ id: "q1", description: "Which branch?", deadlineAtMs: Date.now() + 30 * MINUTE }],
			});
		await question();
		await session.turn();
		await session.report({ source: "terminal-monitors", activeCount: 1 });

		for (let typed = 0; typed < 2; typed++) {
			await vi.advanceTimersByTimeAsync(10 * SECOND);
			await question();
		}

		expect(await session.untilAsked(HOUR)).toBe(10 * SECOND);
		expect(session.asked.at(-1)).toContain("terminal-monitors went from 2 to 1");
	});

	it("asks nothing extra when it delivered its result", async () => {
		const session = await Session.open({ "senpi-task": 2 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await session.report({ source: "senpi-task", activeCount: 1, stalled: [] });
		await vi.advanceTimersByTimeAsync(5 * SECOND);
		await session.turn();

		expect(await session.untilAsked(HOUR)).toBeUndefined();
	});

	it("does not look early while its result waits in the queue (keeps today's period)", async () => {
		const session = await Session.open({ "senpi-task": 2 }, WATCHED_CHILD);
		await session.armFourthHourWait();
		await session.report({ source: "senpi-task", activeCount: 1, stalled: [] });
		await session.report({ source: "omo-wake-queue", activeCount: 1 });

		expect(await session.untilAsked(HOUR)).toBe(4.5 * MINUTE);
	});
});
