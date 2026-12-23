import { expect, it, vi } from "vitest";
import { createReadTool } from "../../../src/core/tools/read.ts";
import { truncateHead } from "../../../src/core/tools/truncate.ts";

// senpi#8957: bound the bytes decoded for a range read, including when a remote machine supplies the bytes.
function read(bytes: Uint8Array, offset?: number, limit?: number) {
	const tool = createReadTool(process.cwd(), {
		operations: {
			access: async () => {},
			readFile: async () => bytes,
		},
	});
	return tool.execute("read-id", { path: "example.txt", offset, limit }, undefined);
}

it("decodes only the requested range and counts the trailing empty row in the continuation", async () => {
	const body = Buffer.concat([
		Buffer.from("ignored\n".repeat(40_000)),
		Buffer.from("\uFEFF한글 🚲\r\n"),
		Buffer.from([0xc2]),
		Buffer.from("\nnot selected\n"),
	]);
	const decoder = vi.spyOn(TextDecoder.prototype, "decode");
	try {
		const result = await read(body, 40_001, 2);
		expect(result.content).toEqual([
			{ type: "text", text: "\uFEFF한글 🚲\r\n�\n" },
			{ type: "text", text: "[2 more lines in file. Use offset=40003 to continue.]", audience: "model" },
		]);
		expect(result.details).toBeUndefined();
		const decoded = decoder.mock.calls.reduce((size, [input]) => size + (input?.byteLength ?? 0), 0);
		expect(decoded).toBeLessThanOrEqual(Buffer.byteLength("\uFEFF한글 🚲\r\n�"));
	} finally {
		decoder.mockRestore();
	}
});

it("preserves empty and final rows and the selected line number after multibyte text", async () => {
	const bytes = Buffer.from("한글\n\nx\n");
	expect((await read(bytes, 2, 1)).content).toEqual([
		{ type: "text", text: "[2 more lines in file. Use offset=3 to continue.]", audience: "model" },
	]);
	expect((await read(bytes, 4)).content).toEqual([{ type: "text", text: "" }]);
	await expect(read(bytes, 5)).rejects.toThrow("Offset 5 is beyond end of file (4 lines total)");
});

it("reports the first selected line's size and counts only selected bytes on overflow", async () => {
	const bytes = Buffer.from("ignored\n" + "🚲".repeat(13_312) + "\nend\nignored");
	const result = await read(bytes, 2, 2);
	expect(result.content).toEqual([
		{
			type: "text",
			text: "[Line 2 is 52.0KB, exceeds 50.0KB limit. Use bash: sed -n '2p' example.txt | head -c 51200]",
			audience: "model",
		},
	]);
	expect(result.details).toMatchObject({
		truncation: {
			totalLines: 2,
			totalBytes: 53_252,
			outputLines: 0,
			outputBytes: 0,
			truncatedBy: "bytes",
			firstLineExceedsLimit: true,
		},
	});
});

it("measures an oversized first line after replacement decoding, including fractional offset notices", async () => {
	const bytes = Buffer.concat([
		Buffer.from("skip\n" + "x".repeat(51_199)),
		Buffer.from([0xff, 10]),
		Buffer.from("last"),
	]);
	const exact = await read(bytes, 2);
	expect(exact.details?.truncation).toMatchObject({ totalBytes: 51_207, firstLineExceedsLimit: true });
	expect(exact.content[0]).toMatchObject({
		type: "text",
		text: expect.stringContaining("Line 2 is 50.0KB, exceeds 50.0KB limit"),
		audience: "model",
	});
	const fractional = await read(bytes, 2.5);
	expect(fractional.content[0]).toMatchObject({
		type: "text",
		text: expect.stringContaining("Line 2.5 is 0B, exceeds 50.0KB limit"),
		audience: "model",
	});
});

it("preserves the end measured from EOF for negative and fractional range limits", async () => {
	const bytes = Buffer.from("a\nb\nc\nd\n");
	expect((await read(bytes, 2.5, -2.5)).content).toEqual([
		{ type: "text", text: "b\nc\nd\n" },
		{ type: "text", text: "[6 more lines in file. Use offset=0 to continue.]", audience: "model" },
	]);
});

it("counts blank lines but excludes one trailing LF when both head limits bind", () => {
	expect(truncateHead("λ\r\n\nx\n", { maxBytes: 4, maxLines: 2 })).toEqual({
		content: "λ\r\n",
		truncated: true,
		truncatedBy: "lines",
		totalLines: 3,
		totalBytes: 7,
		outputLines: 2,
		outputBytes: 4,
		lastLinePartial: false,
		firstLineExceedsLimit: false,
		maxLines: 2,
		maxBytes: 4,
	});
});

it("uses the whole file's row count in a truncated selection and excludes the trailing LF in details", async () => {
	const bytes = Buffer.from("x\n".repeat(2_004));
	const whole = await read(bytes);
	expect(whole.content.at(-1)).toEqual({
		type: "text",
		text: "[Showing lines 1-2000 of 2005. Use offset=2001 to continue.]",
		audience: "model",
	});
	expect(whole.details).toMatchObject({ truncation: { totalLines: 2_004, totalBytes: 4_008 } });
	const selected = await read(bytes, 2, 2_002);
	expect(selected.content.at(-1)).toEqual({
		type: "text",
		text: "[Showing lines 2-2001 of 2005. Use offset=2002 to continue.]",
		audience: "model",
	});
	expect(selected.details).toMatchObject({ truncation: { totalLines: 2_002, totalBytes: 4_003 } });
});

it("counts decoded replacement bytes at the exact byte limit and when clipping a single visible line", async () => {
	const start = "x".repeat(51_197);
	const malformed = Buffer.concat([Buffer.from(start), Buffer.from([0xe2, 0x82])]);
	const literal = Buffer.from(start + "�");
	for (const line of [malformed, literal]) {
		const exact = await read(line);
		expect(exact.details).toBeUndefined();
		expect(exact.content).toEqual([{ type: "text", text: start + "�" }]);
		const overflow = await read(Buffer.concat([line, Buffer.from("\na\nb")]));
		expect(overflow.details?.truncation).toMatchObject({
			content: start + "�",
			totalBytes: 51_204,
			outputBytes: 51_200,
			outputLines: 1,
			truncatedBy: "bytes",
		});
		expect(overflow.content.at(0)).toEqual({ type: "text", text: start + "�\n" });
	}
});

it("keeps the original rejection when an empty input cannot satisfy a negative head limit", () => {
	expect(() => truncateHead("", { maxLines: -1 })).toThrow(TypeError);
	expect(() => truncateHead("", { maxBytes: -1 })).toThrow(TypeError);
	expect(truncateHead("", { maxBytes: 0, maxLines: 0 })).toMatchObject({ truncated: false, totalLines: 0 });
});

it("finds row boundaries in unaligned byte views without reading either neighbor", async () => {
	for (const width of [0, 1, 2, 3, 4, 63, 64, 65, 4097]) {
		const visible = "\u000b汉🌐\r";
		const encoded = Buffer.from("a".repeat(width) + "\n" + visible + "\n\nend");
		const backing = new Uint8Array(encoded.length + 6).fill(10);
		backing.set(encoded, 3);
		expect((await read(backing.subarray(3, -3), 2, 1)).content).toEqual([
			{ type: "text", text: visible + "\n" },
			{ type: "text", text: "[2 more lines in file. Use offset=3 to continue.]", audience: "model" },
		]);
	}
});

it("keeps a selected line intact when invalid bytes occur on both sides of a clipping boundary", async () => {
	const bytes = Buffer.concat([
		Buffer.from("skip\n"),
		Buffer.from([0x80, 0x0a, 0xe2, 0x82, 0x0a]),
		Buffer.from("x".repeat(51_200)),
		Buffer.from([0xff, 0x0a]),
		Buffer.from("ignore"),
	]);
	const result = await read(bytes, 2, 3);
	expect(result.details?.truncation).toMatchObject({
		content: "�\n�",
		totalLines: 3,
		totalBytes: 51_211,
		outputLines: 2,
		outputBytes: 7,
		truncatedBy: "bytes",
	});
	expect(result.content.at(0)).toEqual({ type: "text", text: "�\n�\n" });
});
