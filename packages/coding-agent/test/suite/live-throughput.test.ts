import { expect, it } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { LiveThroughput } from "../../src/modes/interactive/live-throughput.ts";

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
