import { describe, expect, it } from "vitest";
import type { AssistantMessage, Usage } from "../src/types.ts";
import { frozenUsage, sameValue } from "../src/utils/assistant-capture-record.ts";
import { AssistantMessageEventStream, EventStream, usageAtPush } from "../src/utils/event-stream.ts";

function createPartial(text = ""): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "openai",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
}

describe("AssistantMessageEventStream", () => {
	it("queues adjacent delta events immediately without throttling or merging", () => {
		const stream = new AssistantMessageEventStream();

		stream.push({ type: "text_delta", contentIndex: 0, delta: "a", partial: createPartial("a") });
		stream.push({ type: "text_delta", contentIndex: 0, delta: "b", partial: createPartial("ab") });

		expect(stream.queue).toHaveLength(2);
		expect(stream.queue[0]).toMatchObject({ type: "text_delta", delta: "a" });
		expect(stream.queue[1]).toMatchObject({ type: "text_delta", delta: "b" });
	});
});

function counters(): Usage {
	return {
		input: 10,
		output: 20,
		cacheRead: 3,
		cacheWrite: 0,
		totalTokens: 33,
		cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0, total: 0.31 },
	};
}

function asUsage(value: object): Usage {
	return value as Usage;
}

function withoutCacheWrite(extra: object = {}): Usage {
	const { cacheWrite: _dropped, ...rest } = counters();
	return asUsage({ ...rest, ...extra });
}

class CostRecord {
	input = 0;
	output = 0;
	cacheRead = 0;
	cacheWrite = 0;
	total = 0;
}

const USAGE_PUSHES: ReadonlyArray<readonly [string, () => readonly [Usage, Usage], boolean]> = [
	[
		"the same object",
		() => {
			const usage = counters();
			return [usage, usage];
		},
		true,
	],
	["an equal fresh object", () => [counters(), counters()], true],
	[
		"the same keys in another order",
		() => [counters(), asUsage(Object.fromEntries(Object.entries(counters()).reverse()))],
		true,
	],
	["-0 where the copy holds 0", () => [counters(), { ...counters(), cacheWrite: -0 }], true],
	[
		"an equal contextUsage",
		() => [
			{ ...counters(), contextUsage: { input: 5, output: 1 } },
			{ ...counters(), contextUsage: { input: 5, output: 1 } },
		],
		true,
	],
	[
		"a null contextUsage on both",
		() => [
			{ ...counters(), contextUsage: null },
			{ ...counters(), contextUsage: null },
		],
		true,
	],
	[
		"an equal array field",
		() => [asUsage({ ...counters(), detail: [1, 2] }), asUsage({ ...counters(), detail: [1, 2] })],
		true,
	],
	["a null-prototype record", () => [counters(), asUsage(Object.assign(Object.create(null), counters()))], true],
	[
		"a non-enumerable extra field",
		() => [counters(), asUsage(Object.defineProperty(counters(), "hidden", { value: 1 }))],
		true,
	],
	["a symbol-keyed extra field", () => [counters(), asUsage({ ...counters(), [Symbol("extra")]: 1 })], true],
	[
		"an enumerable getter with the same value",
		() => [counters(), asUsage(Object.defineProperty(counters(), "output", { get: () => 20, enumerable: true }))],
		true,
	],
	["a changed counter", () => [counters(), { ...counters(), output: 21 }], false],
	["a changed cost", () => [counters(), { ...counters(), cost: { ...counters().cost, total: 0.5 } }], false],
	["an added counter", () => [counters(), { ...counters(), reasoning: 5 }], false],
	["an added undefined counter", () => [counters(), { ...counters(), reasoning: undefined }], false],
	["a dropped counter", () => [counters(), withoutCacheWrite()], false],
	["a renamed counter with the same key count", () => [counters(), withoutCacheWrite({ cacheWrite1h: 0 })], false],
	[
		"NaN counters",
		() => [
			{ ...counters(), input: Number.NaN },
			{ ...counters(), input: Number.NaN },
		],
		false,
	],
	[
		"a changed contextUsage",
		() => [
			{ ...counters(), contextUsage: { input: 5, output: 1 } },
			{ ...counters(), contextUsage: { input: 5, output: 2 } },
		],
		false,
	],
	[
		"a changed array field",
		() => [asUsage({ ...counters(), detail: [1, 2] }), asUsage({ ...counters(), detail: [1, 3] })],
		false,
	],
	[
		"a missing cost",
		() => [asUsage({ ...counters(), cost: undefined }), asUsage({ ...counters(), cost: undefined })],
		false,
	],
	[
		"a class-instance cost",
		() => [asUsage({ ...counters(), cost: new CostRecord() }), asUsage({ ...counters(), cost: new CostRecord() })],
		false,
	],
	[
		"an inherited record",
		() => [counters(), asUsage(Object.assign(Object.create({ inherited: 1 }), counters()))],
		false,
	],
];

// senpi#8230: an event's usage is the frozen copy taken at its push; senpi#4272: an unchanged usage reuses the last copy.
describe("AssistantMessageEventStream usage at push", () => {
	it.each(USAGE_PUSHES)("reuses the previous copy only when nothing changed: %s", (_label, makePair, reused) => {
		const [previous, next] = makePair();
		const stream = new AssistantMessageEventStream();
		const first = {
			type: "text_delta",
			contentIndex: 0,
			delta: "a",
			partial: { ...createPartial("a"), usage: previous },
		} as const;
		const second = {
			type: "text_delta",
			contentIndex: 0,
			delta: "b",
			partial: { ...createPartial("ab"), usage: next },
		} as const;

		stream.push(first);
		stream.push(second);

		const previousCopy = usageAtPush(first);
		const nextCopy = usageAtPush(second);
		expect(previousCopy).toBeDefined();
		expect(sameValue(next, previousCopy)).toBe(reused);
		expect(nextCopy === previousCopy).toBe(reused);
		expect(Object.isFrozen(nextCopy)).toBe(true);
		expect(nextCopy).toStrictEqual(reused ? previousCopy : frozenUsage(next));
	});
});

describe("EventStream deque semantics", () => {
	const makeStream = () =>
		new EventStream<{ readonly n: number; readonly final?: boolean }, number>(
			(event) => event.final === true,
			(event) => event.n,
		);

	it("preserves FIFO across the compaction boundary when more events are pushed later", async () => {
		const stream = makeStream();
		const total = 3000;
		for (let i = 0; i < 1500; i++) stream.push({ n: i });

		const seen: number[] = [];
		const iterator = stream[Symbol.asyncIterator]();
		for (let i = 0; i < 1300; i++) {
			const result = await iterator.next();
			expect(result.done).toBe(false);
			if (!result.done) seen.push(result.value.n);
		}

		for (let i = 1500; i < total; i++) stream.push({ n: i });
		stream.push({ n: total, final: true });

		let result = await iterator.next();
		while (!result.done) {
			seen.push(result.value.n);
			result = await iterator.next();
		}

		expect(seen).toHaveLength(total + 1);
		for (let i = 0; i < seen.length; i++) expect(seen[i]).toBe(i);
		await expect(stream.result()).resolves.toBe(total);
	});

	it("returns a defensive queue snapshot that cannot desync internal state", async () => {
		const stream = makeStream();
		for (let i = 0; i < 5; i++) stream.push({ n: i });

		const snapshot = stream.queue;
		expect(snapshot).toHaveLength(5);
		snapshot.length = 0;

		const iterator = stream[Symbol.asyncIterator]();
		for (let i = 0; i < 5; i++) {
			const result = await iterator.next();
			expect(result.done).toBe(false);
			if (!result.done) expect(result.value.n).toBe(i);
		}
		expect(stream.queue).toHaveLength(0);
	});

	it("rejects waiters and result after draining queued events when it fails", async () => {
		const stream = makeStream();
		stream.push({ n: 0 });
		stream.push({ n: 1 });
		const error = new Error("boom");
		stream.fail(error);

		const seen: number[] = [];
		let thrown: unknown;
		try {
			for await (const event of stream) seen.push(event.n);
		} catch (caught) {
			thrown = caught;
		}

		expect(seen).toEqual([0, 1]);
		expect(thrown).toBe(error);
		await expect(stream.result()).rejects.toBe(error);
	});

	it("delivers directly to a waiting consumer without touching the queue", async () => {
		const stream = makeStream();
		const iterator = stream[Symbol.asyncIterator]();
		const pending = iterator.next();
		stream.push({ n: 42 });

		const result = await pending;
		expect(result.done).toBe(false);
		if (!result.done) expect(result.value.n).toBe(42);
		expect(stream.queue).toHaveLength(0);
	});
});

// Regression tests for https://github.com/earendil-works/pi/issues/9055
describe("EventStream", () => {
	it("drains buffered events in order and ignores events pushed after completion", async () => {
		const stream = new EventStream<number, number>(
			(event) => event === 3,
			(event) => event,
		);
		stream.push(1);
		stream.push(2);
		stream.push(3);
		stream.push(4);

		expect(await stream.result()).toBe(3);

		const events: number[] = [];
		for await (const event of stream) {
			events.push(event);
		}
		expect(events).toEqual([1, 2, 3]);
	});

	it("preserves order when events arrive after buffered draining starts", async () => {
		const stream = new EventStream<number, number>(
			() => false,
			(event) => event,
		);
		stream.push(1);
		stream.push(2);

		const iterator = stream[Symbol.asyncIterator]();
		expect(await iterator.next()).toEqual({ value: 1, done: false });

		stream.push(3);
		expect(await iterator.next()).toEqual({ value: 2, done: false });
		expect(await iterator.next()).toEqual({ value: 3, done: false });

		stream.end(3);
		expect(await iterator.next()).toEqual({ value: undefined, done: true });
	});

	it("delivers events to waiting consumers in registration order", async () => {
		const stream = new EventStream<number, number>(
			() => false,
			(event) => event,
		);
		const firstIterator = stream[Symbol.asyncIterator]();
		const secondIterator = stream[Symbol.asyncIterator]();
		const firstEvent = firstIterator.next();
		const secondEvent = secondIterator.next();

		stream.push(1);
		stream.push(2);

		expect(await firstEvent).toEqual({ value: 1, done: false });
		expect(await secondEvent).toEqual({ value: 2, done: false });
	});

	it("drains buffered events after end and resolves the explicit result", async () => {
		const stream = new EventStream<number, string>(
			() => false,
			(event) => String(event),
		);
		stream.push(1);
		stream.push(2);
		stream.end("complete");

		expect(await stream.result()).toBe("complete");

		const events: number[] = [];
		for await (const event of stream) {
			events.push(event);
		}
		expect(events).toEqual([1, 2]);
	});

	it("wakes all waiting consumers when ended without a result", async () => {
		const stream = new EventStream<number, number>(
			() => false,
			(event) => event,
		);
		const firstIterator = stream[Symbol.asyncIterator]();
		const secondIterator = stream[Symbol.asyncIterator]();
		const firstEvent = firstIterator.next();
		const secondEvent = secondIterator.next();

		stream.end();

		expect(await firstEvent).toEqual({ value: undefined, done: true });
		expect(await secondEvent).toEqual({ value: undefined, done: true });
	});
});
