import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";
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

it("doesn't hold an update back once another record follows it, or when the connection ends", async () => {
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
	await actor.finish();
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

it("holds through the writer, which flushes after every record", async () => {
	const updates: { message: unknown; assistantMessageEvent: { contentIndex: number } }[] = [];
	const writer = new SessionEventWriter(() => {});
	writer.registerConnection("reader", {
		writeRaw: (line) => {
			const record = JSON.parse(line);
			if (record.type === "message_update") updates.push(record);
		},
		waitForBackpressure: async () => {},
	});
	writer.attachConnectionToSession("reader", "s");
	const message = { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(LARGE) }] };
	for (let contentIndex = 0; contentIndex < 30; contentIndex++) {
		writer.enqueue("s", {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_end", contentIndex },
		});
		await vi.advanceTimersByTimeAsync(20);
	}
	await vi.advanceTimersByTimeAsync(1_000);

	expect(updates.map((update) => update.assistantMessageEvent.contentIndex)).toEqual(
		Array.from({ length: 30 }, (_, index) => index),
	);
	expect(updates.filter((update) => update.message !== null).length).toBeLessThanOrEqual(8);
	expect(updates.at(-1)?.message).toEqual(message);
	writer.unregisterConnection("reader");
});

// Building the text of every update cost more memory than sending it, at a rate no client could follow.
it("builds the text of a large update only if that update goes out whole", async () => {
	const writer = new SessionEventWriter(() => {});
	const sent: string[] = [];
	const drain = Promise.withResolvers<void>();
	writer.registerConnection("slow", {
		writeRaw: (line) => void sent.push(line),
		waitForBackpressure: () => drain.promise,
	});
	writer.attachConnectionToSession("slow", "s");
	const message = { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(LARGE) }] };
	const stringify = vi.spyOn(JSON, "stringify");
	for (let contentIndex = 0; contentIndex < 30; contentIndex++)
		writer.enqueue("s", {
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_end", contentIndex },
		});
	drain.resolve();
	await vi.advanceTimersByTimeAsync(2_000);

	const built = stringify.mock.results.filter(({ value }) => typeof value === "string" && value.length > LARGE);
	stringify.mockRestore();
	expect(built.length).toBeLessThanOrEqual(2);
	expect(sent.filter((line) => line.length > LARGE)).toHaveLength(2);
	writer.unregisterConnection("slow");
});

/** Two replies stream over one connection; the desktop app shows several threads that way. */
async function twoReplies(rounds: number) {
	const seen: { sessionId: string; index: number; whole: boolean }[] = [];
	const writer = new SessionEventWriter(() => {});
	writer.registerConnection("app", {
		writeRaw: (line) => {
			const { type, sessionId, message, assistantMessageEvent } = JSON.parse(line);
			if (type === "message_update")
				seen.push({ sessionId, index: assistantMessageEvent.contentIndex, whole: message !== null });
		},
		waitForBackpressure: async () => {},
	});
	const send = (sessionId: string, contentIndex: number, bytes: number) =>
		writer.enqueue(sessionId, {
			type: "message_update",
			message: { role: "assistant", content: [{ type: "thinking", thinking: "x".repeat(bytes) }] },
			assistantMessageEvent: { type: "thinking_end", contentIndex },
		});
	for (const id of ["a", "b"]) writer.attachConnectionToSession("app", id);
	for (let index = 0; index < rounds; index++) {
		send("a", index, LARGE);
		send("b", index, LARGE);
		await vi.advanceTimersByTimeAsync(20);
	}
	return { writer, send, seen, of: (id: string) => seen.filter(({ sessionId }) => sessionId === id) };
}

it("keeps two sessions on one connection apart: each gets every change and its own newest update whole", async () => {
	const { writer, of } = await twoReplies(30);
	await vi.advanceTimersByTimeAsync(1_000);

	for (const id of ["a", "b"]) {
		expect(of(id).map(({ index }) => index)).toEqual(Array.from({ length: 30 }, (_, index) => index));
		expect(of(id)[0]?.whole).toBe(true);
		expect(of(id).at(-1)?.whole).toBe(true);
		expect(of(id).filter(({ whole }) => whole).length).toBeLessThanOrEqual(8);
	}
	writer.unregisterConnection("app");
});

it("doesn't make a small update of one session wait for a large one of another", async () => {
	const { writer, send, of } = await twoReplies(2);
	send("c", 0, 100);
	writer.attachConnectionToSession("app", "c");
	send("c", 1, 100);
	await vi.advanceTimersByTimeAsync(0);

	expect(of("c").at(-1)).toEqual({ sessionId: "c", index: 1, whole: true });
	expect(of("a").at(-1)?.index).toBe(0);
	writer.unregisterConnection("app");
});
