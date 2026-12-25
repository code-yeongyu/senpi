import { beforeAll, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { LiveThroughput } from "../../src/modes/interactive/live-throughput.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createHarness } from "./harness.ts";
import { createTuiLifecycle, invoke, renderFooter } from "./tui-lifecycle-harness.ts";

beforeAll(() => initTheme("dark"));

function createTurn() {
	let now = 0;
	const throughput = new LiveThroughput(() => now);
	const emit = (event: object) => throughput.observe(event as AgentSessionEvent);
	const message = (output: number) => ({ role: "assistant", content: [], stopReason: "stop", usage: { output } });
	emit({ type: "agent_start" });
	return {
		throughput,
		wait: (ms: number) => {
			now += ms;
		},
		start: () => emit({ type: "message_start", message: message(0) }),
		stream: (delta: string, count: number, everyMs: number) => {
			for (let index = 0; index < count; index++) {
				now += everyMs;
				emit({
					type: "message_update",
					message: message(0),
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
				});
			}
		},
		end: (output: number) => emit({ type: "message_end", message: message(output) }),
		finish: () => emit({ type: "agent_end", messages: [] }),
	};
}

it("follows the current speed while a message streams", () => {
	const turn = createTurn();
	turn.start();
	turn.wait(5000);
	turn.stream("abcd", 3, 100);
	expect(turn.throughput.rate).toBeUndefined();
	turn.stream("abcd", 40, 100);
	expect(turn.throughput.rate).toBeCloseTo(10, 5);
	turn.stream("abcd", 200, 20);
	expect(turn.throughput.rate).toBeCloseTo(50, 5);
	turn.stream("\uac00", 200, 20);
	expect(turn.throughput.rate).toBeCloseTo(50, 5);
});

it("takes the reported tokens at the end of a message and calibrates the next estimate with them", () => {
	const turn = createTurn();
	turn.start();
	turn.stream("abcd", 21, 100);
	turn.end(42);
	expect(turn.throughput.rate).toBeCloseTo(21, 5);
	turn.wait(60_000);
	expect(turn.throughput.rate).toBeCloseTo(21, 5);
	turn.start();
	turn.stream("abcd", 21, 100);
	expect(turn.throughput.rate).toBeCloseTo(20, 5);
});

it("settles on the average of the turn without the time tools took", () => {
	const turn = createTurn();
	turn.start();
	turn.stream("abcd", 11, 100);
	turn.end(10);
	turn.wait(60_000);
	turn.start();
	turn.stream("abcd", 11, 100);
	turn.end(30);
	turn.finish();
	expect(turn.throughput.rate).toBeCloseTo(20, 5);
});

it("does not carry the speed of a replaced session into the next one", async () => {
	const cleanups: Array<() => unknown> = [];
	try {
		const { mode, runtime } = await createTuiLifecycle(cleanups);
		const next = await createHarness();
		cleanups.push(() => next.cleanup());
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		cleanups.push(() => clock.mockRestore());
		const throughput = Reflect.get(mode, "liveThroughput") as LiveThroughput;
		const observe = (event: object) => throughput.observe(event as AgentSessionEvent);
		observe({ type: "agent_start" });
		for (const at of [1000, 2000, 3000]) {
			clock.mockReturnValue(at);
			observe({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "abcd" },
			});
		}
		const handle = (Reflect.get(mode, "handleEvent") as (event: object) => Promise<void>).bind(mode);
		await handle({ type: "queue_update", steering: [], followUp: [] });
		expect(renderFooter(mode)).toContain("1.0 TPS");

		Object.assign(runtime, { _session: next.session });
		await invoke(mode, "rebindCurrentSession");
		await handle({ type: "queue_update", steering: [], followUp: [] });

		expect(renderFooter(mode)).not.toContain("TPS");
	} finally {
		for (const cleanup of cleanups.reverse()) await cleanup();
	}
});
