import { describe, expect, it } from "vitest";
import { toStoreValue } from "../../src/execution/prepared/executor-freeze.ts";

const PICTURE = "iVBORw0KGgo".repeat(8_000);

describe("toStoreValue", () => {
	it.each([
		[
			"long strings",
			{ content: [{ type: "image", data: PICTURE }, { type: "text", text: "한\ud800".repeat(40_000) }, PICTURE] },
		],
		[
			"a string that looks like the internal mark",
			{ a: "\u0000shared-string:0", b: PICTURE, c: "\u0000shared-string:9" },
		],
		[
			"what JSON drops or rewrites",
			{ at: new Date(0), gone: undefined, list: [undefined, Number.NaN], data: PICTURE },
		],
		["a bare long string", PICTURE],
		["nothing", undefined],
	])("equals the JSON round trip for %s", (_name, value) => {
		const json = JSON.stringify(value);
		expect(toStoreValue(value)).toStrictEqual(json === undefined ? null : JSON.parse(json));
	});

	it("detaches the containers around a long string", () => {
		const value = { content: [{ data: PICTURE }] };
		const stored = toStoreValue(value);
		value.content.length = 0;
		expect(stored).toStrictEqual({ content: [{ data: PICTURE }] });
	});
});
