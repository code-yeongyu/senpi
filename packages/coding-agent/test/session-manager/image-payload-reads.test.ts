import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSessionEntryLine } from "../../src/core/session-entry-file.ts";
import {
	longPayloads,
	omittedImageHead,
	parseLineAroundPayloads,
	parseSessionEntryBytes,
} from "../../src/core/session-line-payloads.ts";
import { type SessionEntry, SessionManager } from "../../src/core/session-manager.ts";

const PICTURE = Buffer.alloc(60_000, 7).toString("base64");
const OTHER_PICTURE = Buffer.alloc(60_000, 9).toString("base64");
const CAPTION = '그림 "설명" \\ data":" 끝';

const entry = (id: string, parentId: string | null, content: unknown, details?: unknown) => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: {
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName: "read",
		content,
		details,
		isError: false,
		timestamp: 1,
	},
});
const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const text = (value: string) => ({ type: "text", text: value });

describe("a session line with pictures", () => {
	it.each([
		["pictures around text", entry("1", null, [text(CAPTION), image(PICTURE), text("뒤"), image(OTHER_PICTURE)])],
		["a small picture", entry("1", null, [image("AAAA"), text(CAPTION)])],
		[
			"a long data field that is not a picture",
			entry("1", null, [text(CAPTION)], { data: PICTURE, nested: { data: PICTURE } }),
		],
		[
			"long data with escapes or non-ASCII text",
			entry("1", null, [text(CAPTION)], { data: 'a"\\'.repeat(20_000), more: { data: "한".repeat(40_000) } }),
		],
		["data as a key inside text", entry("1", null, [text(`{"data":"${PICTURE}"}`), image(PICTURE)])],
		[
			"a key that ends in a quote and data",
			entry("1", null, [text(CAPTION), image(PICTURE)], { 'foo"data': "A".repeat(40_000), data: OTHER_PICTURE }),
		],
		["the same data key twice", `{"type":"custom","id":"1","data":"${PICTURE}","data":"${OTHER_PICTURE}"}`],
	])("reads %s as the decoded text does", (_name, value) => {
		const line = typeof value === "string" ? value : JSON.stringify(value);
		expect(parseSessionEntryBytes(Buffer.from(line))).toStrictEqual(parseSessionEntryLine(line));
	});

	it("takes no payload from a key that only ends in data", () => {
		const line = Buffer.from(JSON.stringify({ type: "custom", id: "1", 'foo"data': "A".repeat(40_000) }));

		expect(longPayloads(line)).toEqual([]);
	});

	it("parses a line whole when a payload cut out of it is no data value of its entry", () => {
		// Given: the value of a key that is not `data`, cut out as if it were a payload
		const line = Buffer.from(JSON.stringify({ type: "custom", id: "1", 'foo"data': "A".repeat(40_000) }));
		const start = line.indexOf("AAAA");

		// When
		const parsed = parseLineAroundPayloads(line, [[start, start + 40_000]], (bytes) => bytes.toString("utf8"));

		// Then: nothing is handed out with a placeholder in it
		expect(parsed).toBeUndefined();
	});

	it("gives the head of a picture it leaves in the file, and nothing of it in any serialized form", () => {
		// Given
		const line = Buffer.from(JSON.stringify(entry("1", null, [text(CAPTION), image(PICTURE), image("AAAA")])));

		// When
		const read = parseSessionEntryBytes(line, { withoutImages: true }) as unknown as {
			message: { content: { type: string; data?: string }[] };
		};
		const [, left, small] = read.message.content;
		if (left === undefined || small === undefined) throw new Error("the line holds two pictures");

		// Then: the long picture is left out but for its first 16 KiB; the short one was never cut out
		expect([left.data, small.data]).toEqual(["", "AAAA"]);
		expect(omittedImageHead(left)).toBe(PICTURE.slice(0, 16 * 1024));
		expect(omittedImageHead({ ...left })).toBe(PICTURE.slice(0, 16 * 1024));
		expect(omittedImageHead(small)).toBeUndefined();
		expect(JSON.stringify(read)).not.toContain(PICTURE.slice(0, 64));
	});

	it("rejects a line cut inside a picture", () => {
		const line = JSON.stringify(entry("1", null, [image(PICTURE)]));
		expect(parseSessionEntryBytes(Buffer.from(line.slice(0, 50_000)))).toBeNull();
	});
});

describe("withoutImages", () => {
	let dir: string;
	let manager: SessionManager | undefined;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "image-reads-")));
	});

	afterEach(() => {
		manager?.dispose();
		manager = undefined;
		rmSync(dir, { recursive: true, force: true });
	});

	const pictures = (entries: readonly SessionEntry[]): string[] =>
		entries.flatMap((item) =>
			item.type === "message" && item.message.role === "toolResult"
				? item.message.content.flatMap((part) => (part.type === "image" ? [part.data] : []))
				: [],
		);

	it("leaves the payloads of loaded and appended pictures out and everything else in place", async () => {
		const header = { type: "session", version: 3, id: "pictures", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
		const lines = [header, entry("00000001", null, [text(CAPTION), image(PICTURE)], { data: PICTURE })];
		const file = join(dir, "2026-01-01T00-00-00-000Z_pictures.jsonl");
		writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		manager = SessionManager.open(file);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-2",
			toolName: "read",
			content: [
				{ type: "text", text: CAPTION },
				{ type: "image", data: OTHER_PICTURE, mimeType: "image/png" },
			],
			isError: false,
			timestamp: 2,
		});

		const whole = await manager.getBranch();
		expect(pictures(whole)).toEqual([PICTURE, OTHER_PICTURE]);

		const withoutImages = { withoutImages: true } as const;
		const expected = structuredClone(whole);
		for (const item of expected) {
			if (item.type !== "message" || item.message.role !== "toolResult") continue;
			for (const part of item.message.content) if (part.type === "image") part.data = "";
		}
		// What a picture left in the file still gives of itself is under a symbol, outside the entry's content.
		const content = (entries: readonly SessionEntry[]): unknown => JSON.parse(JSON.stringify(entries));
		const branch = await manager.getBranch(undefined, withoutImages);
		expect(content(branch)).toEqual(expected);
		expect(content(await manager.getEntries(withoutImages))).toEqual(expected);
		const streamed: SessionEntry[] = [];
		for await (const item of manager.entries(withoutImages)) streamed.push(item);
		expect(content(streamed)).toEqual(expected);
		const heads = branch.flatMap((item) =>
			item.type === "message" && item.message.role === "toolResult"
				? item.message.content.flatMap((part) => (part.type === "image" ? [omittedImageHead(part)] : []))
				: [],
		);
		// The picture read from the file has its head; the one appended in this process is held by the resident store.
		expect(heads).toEqual([PICTURE.slice(0, 16 * 1024), undefined]);
		expect((await manager.buildSessionContext(withoutImages)).messages).toHaveLength(2);
		const collect = {
			initial: (): string[] => [],
			add: (all: string[], item: SessionEntry) => [...all, ...pictures([item])],
		};
		expect(await manager.reduceHistory({ ...collect, ...withoutImages })).toEqual(["", ""]);
		expect(await manager.reduceHistory(collect)).toEqual([PICTURE, OTHER_PICTURE]);
		expect(pictures(await manager.getBranch())).toEqual([PICTURE, OTHER_PICTURE]);
	});
});
