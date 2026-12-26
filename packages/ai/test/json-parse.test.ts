import { parse as partialParse } from "partial-json";
import { describe, expect, it } from "vitest";
import { parseJsonWithRepair, parseStreamingJson, repairJson } from "../src/utils/json-parse.ts";

/**
 * The parse chain without the completeness scan. `parseStreamingJson` (a package export every provider uses for tool
 * arguments) may skip only attempts that would throw, so on every prefix it must answer exactly like this chain.
 */
function parseThroughEveryAttempt(json: string): unknown {
	if (!json || json.trim() === "") return {};
	try {
		return parseJsonWithRepair(json);
	} catch {
		try {
			return partialParse(json) ?? {};
		} catch {
			try {
				return partialParse(repairJson(json)) ?? {};
			} catch {
				return {};
			}
		}
	}
}

/** Exact shape of a parsed value: key order, -0, NaN and prototypes included, which `toEqual` does not compare. */
function fingerprint(value: unknown, seen = new Set<object>()): string {
	if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
	if (typeof value === "string") return JSON.stringify(value);
	if (typeof value !== "object" || value === null) return String(value);
	if (seen.has(value)) return "<cycle>";
	seen.add(value);
	const prototype: unknown = Object.getPrototypeOf(value);
	const prototypeTag =
		prototype === Object.prototype
			? "Object"
			: prototype === Array.prototype
				? "Array"
				: prototype === null
					? "null"
					: fingerprint(prototype, seen);
	const entries = Reflect.ownKeys(value).map((key) => `${String(key)}:${fingerprint(Reflect.get(value, key), seen)}`);
	return `${prototypeTag}{${entries.join(",")}}`;
}

function outcome(parse: (json: string) => unknown, json: string): string {
	try {
		return `ok ${fingerprint(parse(json))}`;
	} catch (error) {
		return `threw ${String(error)}`;
	}
}

const longEdit = JSON.stringify({
	path: "/repo/packages/tui/src/components/markdown.ts",
	edits: Array.from({ length: 8 }, (_, index) => ({
		oldText: `export function render${index}(lines: string[]): string {\n\treturn lines.join("\\n"); // 한글 ✓ 😀\n}`,
		newText: `export const render${index} = (rows: string[]) => rows.map((row) => \`\${row}\\t\`).join("\\r\\n");`,
		replaceAll: index % 2 === 0,
		line: -12.5e3 + index,
		note: null,
	})),
});

const STREAMS: ReadonlyArray<readonly [string, string]> = [
	["edit tool arguments with code, escapes and unicode", longEdit],
	[
		"shell command with nested quotes",
		JSON.stringify({ command: `printf "%s\\n" "$HOME" | grep -E '^/Users/[a-z]+$' && echo "ok"`, timeout: 120000 }),
	],
	[
		"escaped control characters, separators and numbers",
		JSON.stringify({
			content: "a\nb\u0000c\u001fd\u2028e",
			numbers: [-0, 1e-7, -12.5e10, 3.14159, 9007199254740991],
		}),
	],
	[
		"nested containers and literals",
		JSON.stringify({ deep: [[1, [2, [3, { k: "v" }]]], [], {}], flags: [true, false, null] }),
	],
	["negative zero and exponent tokens", '{"neg":-0,"exp":1E+2,"frac":-0.5e-1,"list":[-0,0]}'],
	["backslash runs before quotes", String.raw`{"a":"x\\","b":"y\\\"z","c":"\\\\","d":"\"","e":"\/"}`],
	["even backslash run closing a string before a repairable one", '{"a":"x\\\\","b":"raw\nline"}'],
	["even backslash run closing a string before a prototype-named key", String.raw`{"p":"\\","__proto__":{"x":1}}`],
	["unicode escapes and surrogate pairs", String.raw`{"u":"\u00e9\ud83d\ude00","raw":"😀한"}`],
	["prototype-named keys", '{"__proto__":{"polluted":true},"constructor":"x","a":1}'],
	["padding around the value", '  {"padded": [ 1 , 2 ] }  '],
	["top-level array", '[1, -2.5e-3, true, false, null, "s"]'],
	["top-level string", String.raw`"say \"hi\""`],
	["top-level number", "-12.75e+3"],
	["top-level null", "null"],
	["top-level boolean", "false"],
	["deep nesting", `${"[".repeat(48)}${"]".repeat(48)}`],
	["raw control characters inside strings", '{"cmd":"echo a\nb\tc","d":1}'],
	["invalid escapes in a Windows path", String.raw`{"path":"C:\Users\me\file.txt","q":"bad \q"}`],
	["truncated unicode escapes", String.raw`{"a":"\u12","b":"\u12zz"}`],
	["single quotes and unquoted keys", "{'single': 1, unquoted: 2}"],
	["trailing commas", '{"a": [1, 2,], "b": 1,}'],
	["extra and mismatched closers", '{"a": [1}}]'],
	["closers before openers", ']}{"a": 1'],
	["trailing garbage and a second value", '{"a": 1} x {"b": 2}'],
	["NaN and Infinity tokens", '{"a": NaN, "b": Infinity, "c": -Infinity}'],
	["non-JSON whitespace around the value", '\u00a0{"nbsp": 1}\u2028'],
	["lone surrogates inside a string", '{"lone":"\ud800 x \udc00"}'],
	["string ending in an escaped quote", String.raw`{"a":"x\"`],
	["bare minus and partial literals", "-tru"],
];

describe("parseStreamingJson", () => {
	it.each(STREAMS)("answers like the full parse chain on every prefix: %s", (_label, json) => {
		const mismatches: Array<{ prefix: string; expected: string; actual: string }> = [];
		for (let end = 0; end <= json.length; end++) {
			const prefix = json.slice(0, end);
			const expected = outcome(parseThroughEveryAttempt, prefix);
			const actual = outcome(parseStreamingJson, prefix);
			if (actual !== expected) mismatches.push({ prefix, expected, actual });
		}
		expect(mismatches).toEqual([]);
	});

	it("returns an empty object for missing and blank input", () => {
		expect(parseStreamingJson(undefined)).toEqual({});
		expect(parseStreamingJson("")).toEqual({});
		expect(parseStreamingJson(" \n\t")).toEqual({});
	});
});
