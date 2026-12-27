import { describe, expect, it } from "vitest";
import { normalizeJsonValue } from "../../../src/modes/rpc/json-normal-value.ts";
import { serializeJsonLine } from "../../../src/modes/rpc/jsonl.ts";

// The writer normalizes every session record without reading `changed`; the walk therefore has an option to skip
// the descriptor bookkeeping that only decides `changed`. The value it returns, and the line serialized from it,
// must stay exactly what the full walk returns.

function recordFromJson(text: string): unknown {
	const parsed: unknown = JSON.parse(text);
	return parsed;
}

const shared = { a: 1 };
const sparse: unknown[] = [1, 2, undefined, () => 2, Symbol("s"), null];
delete sparse[1];
const cases: ReadonlyArray<readonly [string, unknown]> = [
	[
		"plain nested record",
		{ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "hi" }] }, n: [1, 2, 3] },
	],
	[
		"undefined, function and symbol values",
		{ keep: 1, drop: undefined, fn: () => 1, sym: Symbol("x"), nested: { drop: undefined } },
	],
	["array with holes and undefined", sparse],
	[
		"non-finite numbers and -0",
		{ nan: Number.NaN, inf: Number.POSITIVE_INFINITY, ninf: Number.NEGATIVE_INFINITY, zero: -0 },
	],
	["boxed primitives", { n: new Number(3), s: new String("x"), b: new Boolean(false) }],
	["toJSON objects", { date: new Date(0), custom: { toJSON: (key: string) => ({ key, value: 1 }) } }],
	["own __proto__ key from JSON", recordFromJson('{"__proto__":{"polluted":true},"a":1}')],
	[
		"getter returning a value",
		Object.defineProperty(
			{
				get value() {
					return 2;
				},
				enumerable: true,
			},
			"x",
			{ get: () => 1, enumerable: true },
		),
	],
	["shared object referenced twice", { first: shared, second: shared }],
	["empty record and empty array", { a: {}, b: [] }],
];

describe("normalizeJsonValue without change tracking", () => {
	it.each(cases)("returns the same value and line for %s", (_name, input) => {
		const full = normalizeJsonValue(input);
		const fast = normalizeJsonValue(input, { trackChanged: false });
		expect(fast.changed).toBe(false);
		expect(fast.value).toEqual(full.value);
		expect(JSON.stringify(fast.value)).toBe(JSON.stringify(full.value));
		expect(serializeJsonLine(fast.value)).toBe(serializeJsonLine(full.value));
	});

	it.each(cases)("keeps the own property descriptors of %s as data properties", (_name, input) => {
		const value = normalizeJsonValue(input, { trackChanged: false }).value;
		if (typeof value !== "object" || value === null || Array.isArray(value)) return;
		for (const key of Object.keys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			expect(descriptor).toMatchObject({ enumerable: true, configurable: true, writable: true });
		}
	});

	it("still reports changed for the full walk and throws on what JSON refuses", () => {
		expect(normalizeJsonValue({ drop: undefined }).changed).toBe(true);
		expect(normalizeJsonValue(Object.defineProperty({}, "x", { enumerable: true, get: () => 1 })).changed).toBe(true);
		expect(normalizeJsonValue({ zero: -0 }).changed).toBe(true);
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(() => normalizeJsonValue(circular, { trackChanged: false })).toThrow(TypeError);
		expect(() => normalizeJsonValue({ big: 1n }, { trackChanged: false })).toThrow(TypeError);
		const throwing = Object.defineProperty({}, "bad", {
			enumerable: true,
			get: () => {
				throw new Error("boom");
			},
		});
		expect(() => normalizeJsonValue(throwing, { trackChanged: false })).toThrow("boom");
	});
});
