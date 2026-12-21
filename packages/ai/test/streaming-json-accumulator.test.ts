import { describe, expect, it } from "vitest";
import { StreamingJsonAccumulator, parseStreamingJson } from "../src/utils/json-parse.ts";

describe("StreamingJsonAccumulator", () => {
	it("publishes plain string prefixes without reparsing", () => {
		const accumulator = new StreamingJsonAccumulator<Record<string, string>>();
		const fragments = ['{"input":"', "hel", "lo", '"', "}"];

		const values = fragments.map((fragment) => accumulator.append(fragment));

		expect(values).toEqual([
			{ input: "" },
			{ input: "hel" },
			{ input: "hello" },
			{ input: "hello" },
			{ input: "hello" },
		]);
		expect(accumulator.raw).toBe('{"input":"hello"}');
	});

	it("keeps previously published prefix objects immutable", () => {
		const accumulator = new StreamingJsonAccumulator<Record<string, string>>();

		const first = accumulator.append('{"input":"a');
		const second = accumulator.append("b");

		expect(first).toEqual({ input: "a" });
		expect(second).toEqual({ input: "ab" });
	});

	it("supports whitespace and an initial partial seed", () => {
		const accumulator = new StreamingJsonAccumulator<Record<string, string>>();
		expect(accumulator.replace('  { "message" : "hi')).toEqual({
			message: "hi",
		});
		expect(accumulator.append(' there" }')).toEqual({ message: "hi there" });
	});

	it("falls back for escapes and preserves partial-json semantics", () => {
		const raw = '{"message":"line\\n';
		const accumulator = new StreamingJsonAccumulator<Record<string, string>>();

		expect(accumulator.append(raw)).toEqual(parseStreamingJson(raw));
		expect(accumulator.append('two"}')).toEqual({ message: "line\ntwo" });
	});

	it("falls back for nested and non-string values", () => {
		for (const raw of ['{"nested":{"ok":true', '{"count":42', "[1,2"]) {
			const accumulator = new StreamingJsonAccumulator();
			expect(accumulator.append(raw)).toEqual(parseStreamingJson(raw));
			expect(accumulator.append("}")).toEqual(parseStreamingJson(`${raw}}`));
		}
	});

	it("replaces terminal corrections and resets parser state", () => {
		const accumulator = new StreamingJsonAccumulator<Record<string, unknown>>();
		accumulator.append('{"input":"old"');
		expect(accumulator.replace('{"input":"new"}')).toEqual({ input: "new" });
		expect(accumulator.append("")).toEqual({ input: "new" });
		expect(accumulator.replace('{"count":1}')).toEqual({ count: 1 });
		expect(accumulator.append("{")).toEqual(parseStreamingJson('{"count":1}{'));
	});
});
