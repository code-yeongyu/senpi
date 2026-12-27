import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SocketEventSinkActor } from "../../../src/modes/rpc/socket-event-fanout.ts";

const LARGE = 400 * 1024;

function peer() {
	const written: string[] = [];
	const failures: unknown[] = [];
	const actor = new SocketEventSinkActor(
		{ writeRaw: (line) => void written.push(line), waitForBackpressure: async () => {} },
		(cause) => failures.push(cause),
	);
	const update = (index: number, bytes = LARGE) =>
		actor.enqueue(`whole ${index} `.padEnd(bytes, "x"), "message", undefined, `change ${index}`);
	return { actor, update, failures, seen: () => written.map((line) => line.slice(0, 12).replace(/x*$/, "").trim()) };
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
});
afterEach(() => {
	vi.useRealTimers();
});

// oh-my-openagent#18035: a reader that keeps up got the whole message again with every update.
it("sends a large message whole now and then, every change in between, and the newest update whole", async () => {
	const { update, seen, failures } = peer();
	for (let index = 0; index < 30; index++) {
		update(index);
		await vi.advanceTimersByTimeAsync(20);
	}
	await vi.advanceTimersByTimeAsync(1_000);

	expect(seen().map((line) => Number(line.split(" ")[1]))).toEqual(Array.from({ length: 30 }, (_, index) => index));
	const whole = seen().filter((line) => line.startsWith("whole"));
	expect(whole.length).toBeLessThanOrEqual(8);
	expect(seen().at(-1)).toBe("whole 29");
	expect(failures).toEqual([]);
});

it("sends small messages at once", () => {
	const { update, seen } = peer();
	update(0, 1_000);
	expect(seen()).toEqual(["whole 0"]);
});

it("doesn't hold an update back once another record follows it, or when the caller flushes", async () => {
	const { actor, update, seen } = peer();
	update(0);
	await vi.advanceTimersByTimeAsync(0);
	update(1);
	await vi.advanceTimersByTimeAsync(0);
	expect(seen()).toEqual(["whole 0"]);

	actor.enqueue("tool result");
	await vi.advanceTimersByTimeAsync(0);
	expect(seen()).toEqual(["whole 0", "whole 1", "tool result"]);

	update(2);
	await vi.advanceTimersByTimeAsync(0);
	expect(seen()).toHaveLength(3);
	await actor.flush();
	expect(seen().at(-1)).toBe("whole 2");
});

it("ends a wait when the peer closes", async () => {
	const { actor, update, seen } = peer();
	update(0);
	await vi.advanceTimersByTimeAsync(0);
	update(1);
	await vi.advanceTimersByTimeAsync(0);
	actor.close();
	await vi.advanceTimersByTimeAsync(2_000);

	expect(seen()).toEqual(["whole 0"]);
	expect(vi.getTimerCount()).toBe(0);
});
