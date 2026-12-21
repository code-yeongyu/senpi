import { describe, expect, it } from "vitest";
import { parseStreamingJson, StreamingJsonAccumulator } from "../src/utils/json-parse.ts";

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
		expect(accumulator.stats).toEqual({
			scannedChars: accumulator.raw.length,
			fallbackCalls: 0,
			fallbackChars: 0,
		});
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
		expect(accumulator.stats.fallbackCalls).toBe(0);
	});

	it("parses escapes and unicode split across delta boundaries incrementally without fallback", () => {
		const accumulator = new StreamingJsonAccumulator<Record<string, string>>();

		expect(accumulator.append('{"message":"line\\')).toEqual(parseStreamingJson('{"message":"line\\'));
		expect(accumulator.append("ntwo\\u00")).toEqual({ message: "line\ntwo" });
		expect(accumulator.append('41\\"ok\\""}')).toEqual({ message: 'line\ntwoA"ok"' });
		expect(accumulator.stats.fallbackCalls).toBe(0);
		expect(accumulator.stats.scannedChars).toBe(accumulator.raw.length);
	});

	it("parses multi-key edit payloads and nested values incrementally without fallback", () => {
		const payload = JSON.stringify({
			path: "src/app.ts",
			oldText: 'const a = "x";\nreturn a;',
			newText: 'const a = "y";\nreturn a + 1;',
			meta: { count: 42, ok: true, tags: ["a", "b"] },
		});
		const accumulator = new StreamingJsonAccumulator<Record<string, unknown>>();
		for (let offset = 0; offset < payload.length; offset += 5) {
			accumulator.append(payload.slice(offset, offset + 5));
		}
		expect(accumulator.append("")).toEqual(JSON.parse(payload));
		expect(accumulator.stats).toEqual({
			scannedChars: payload.length,
			fallbackCalls: 0,
			fallbackChars: 0,
		});
	});

	it("preserves partial-json parity for nested, numeric, and array prefixes", () => {
		for (const raw of ['{"nested":{"ok":true', '{"count":42', "[1,2"]) {
			const accumulator = new StreamingJsonAccumulator();
			expect(accumulator.append(raw)).toEqual(parseStreamingJson(raw));
			expect(accumulator.append("}")).toEqual(parseStreamingJson(`${raw}}`));
		}
	});

	it("keeps nested snapshots accurate and immutable for integer-index and duplicate object keys", () => {
		const idxAcc = new StreamingJsonAccumulator<Record<string, unknown>>();
		const s1 = idxAcc.append('{"path":"a.ts","0":{"x":"hel');
		expect(s1).toEqual({ path: "a.ts", "0": { x: "hel" } });
		const s2 = idxAcc.append('lo"}}');
		expect(s2).toEqual({ path: "a.ts", "0": { x: "hello" } });
		expect(s1).toEqual({ path: "a.ts", "0": { x: "hel" } });

		const numOrderAcc = new StreamingJsonAccumulator<Record<string, unknown>>();
		const n1 = numOrderAcc.append('{"10":{"a":1},"2":{"b":"hi');
		expect(n1).toEqual({ "10": { a: 1 }, "2": { b: "hi" } });
		const n2 = numOrderAcc.append('!"}}');
		expect(n2).toEqual({ "10": { a: 1 }, "2": { b: "hi!" } });
		expect(n1).toEqual({ "10": { a: 1 }, "2": { b: "hi" } });

		const dupAcc = new StreamingJsonAccumulator<Record<string, unknown>>();
		const d1 = dupAcc.append('{"a":1,"b":2,"a":{"y":"hi');
		expect(d1).toEqual({ a: { y: "hi" }, b: 2 });
		const d2 = dupAcc.append(' there"}}');
		expect(d2).toEqual({ a: { y: "hi there" }, b: 2 });
		expect(d1).toEqual({ a: { y: "hi" }, b: 2 });
	});

	it("replaces terminal corrections and falls back cleanly on trailing malformed syntax", () => {
		const accumulator = new StreamingJsonAccumulator<Record<string, unknown>>();
		accumulator.append('{"input":"old"');
		expect(accumulator.replace('{"input":"new"}')).toEqual({ input: "new" });
		expect(accumulator.append("")).toEqual({ input: "new" });
		expect(accumulator.replace('{"count":1}')).toEqual({ count: 1 });
		expect(accumulator.append("{")).toEqual(parseStreamingJson('{"count":1}{'));
		expect(accumulator.stats.fallbackCalls).toBe(1);
	});
});
