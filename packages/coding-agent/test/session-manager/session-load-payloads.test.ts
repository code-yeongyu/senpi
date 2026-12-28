import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	loadEntriesFromFile,
	loadEntriesFromFileAsync,
	parseSessionEntryLine,
	SESSION_READ_BUFFER_SIZE,
	SessionLineSplitter,
} from "../../src/core/session-entry-file.ts";
import {
	BaseContentHash,
	captureTranscriptBase,
	loadedContentFingerprints,
	loadedFileIdentities,
} from "../../src/core/session-file-identity.ts";
import { SessionFilePages } from "../../src/core/session-file-pages.ts";
import { longPayloads, parseLineAroundPayloads } from "../../src/core/session-line-payloads.ts";
import { CURRENT_SESSION_VERSION, type FileEntry, SessionManager } from "../../src/core/session-manager.ts";

const picture = (seed: number, bytes = 60_000): string =>
	Buffer.from(Array.from({ length: bytes }, (_, index) => (index * 31 + seed * 17) % 251)).toString("base64");
const HEADER = { type: "session", version: CURRENT_SESSION_VERSION, id: "s1", timestamp: "t", cwd: "/tmp" };
const image = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const text = (value: string) => ({ type: "text", text: value });
const message = (id: string, role: string, content: unknown, extra: object = {}) => ({
	type: "message",
	id,
	parentId: null,
	timestamp: "2026-01-01T00:00:00.000Z",
	message: { role, content, timestamp: 1, ...extra },
});
const toolResult = (id: string, content: unknown) =>
	message(id, "toolResult", content, { toolCallId: `call-${id}`, toolName: "read", isError: false });
const line = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value)}\n`);

/** Lines that are whole, in every shape the loader treats differently. */
const wholeLines = (): Buffer[] => [
	line(message("u1", "user", [text("본문")])),
	line(toolResult("t1", [text("Read image file [image/png]"), image(picture(1))])),
	line(toolResult("t2", [text('그림 "설명" \\ data":" 끝'), image(picture(2)), image(picture(3))])),
	// A user message with a picture is kept whole by the index.
	line(message("u2", "user", [text("see"), image(picture(4))])),
	line({ type: "custom", id: "c1", parentId: null, timestamp: "t", customType: "x", data: picture(5) }),
	line({ type: "custom", id: "c2", parentId: null, timestamp: "t", customType: "x", data: { data: picture(6) } }),
	line({
		type: "custom",
		id: "c3",
		parentId: null,
		timestamp: "t",
		customType: "x",
		data: { 'foo"data': picture(15), data: picture(16) },
	}),
	// Not payloads: a value with an escape, and a short one.
	line(toolResult("t3", [image(`${picture(7)}\\n${picture(8)}`), image("AAAA")])),
	Buffer.from("\n"),
	line(toolResult("t4", [image(picture(9, 1_500_000)), text("끝")])),
	line(message("a1", "assistant", [text("done")])),
];

/** What the loader did before it read lines as bytes: every line decoded whole and parsed. */
function decodedWhole(file: string): { entries: FileEntry[]; texts: string[] } {
	const bytes = readFileSync(file);
	const splitter = new SessionLineSplitter();
	const texts: string[] = [];
	for (let at = 0; at < bytes.length; at += SESSION_READ_BUFFER_SIZE)
		texts.push(...splitter.push(bytes.subarray(at, at + SESSION_READ_BUFFER_SIZE)));
	texts.push(splitter.finish());
	const kept = texts.filter((value) => parseSessionEntryLine(value) !== null);
	return { entries: kept.map((value) => parseSessionEntryLine(value) as FileEntry), texts: kept };
}

function contentFingerprint(texts: readonly string[]): string {
	const hash = new BaseContentHash();
	for (const value of texts) hash.line(value);
	return hash.digest();
}

describe("loading a session file with long payloads", () => {
	let dir: string;
	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "senpi-load-payloads-")));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});
	const write = (name: string, lines: readonly Buffer[]): string => {
		const file = join(dir, name);
		writeFileSync(file, Buffer.concat(lines));
		return file;
	};

	const cut = (bytes: Buffer, at: number): Buffer => bytes.subarray(0, at);
	const invalid = (bytes: Buffer): Buffer => {
		const copy = Buffer.from(bytes);
		copy[copy.indexOf("끝")] = 0xff;
		return copy;
	};
	const truncated = (bytes: Buffer): Buffer => {
		const at = bytes.indexOf("끝");
		return Buffer.concat([bytes.subarray(0, at + 2), bytes.subarray(at + 3)]);
	};
	const files = (): Record<string, Buffer[]> => {
		const torn = line(toolResult("torn", [image(picture(10))]));
		const hole = line(toolResult("hole", [image(picture(12))]));
		hole.fill(0, hole.length - 2000, hole.length - 1000);
		return {
			whole: [line(HEADER), ...wholeLines()],
			// Every payload starts and ends somewhere else relative to the read buffer.
			"shifted by 1": [line(HEADER), line(message("pad", "user", "x")), ...wholeLines()],
			"shifted to a boundary": [
				line(HEADER),
				line(message("pad", "user", "x".repeat(SESSION_READ_BUFFER_SIZE - 400))),
				...wholeLines(),
			],
			"cut inside a payload at the end": [line(HEADER), ...wholeLines(), cut(torn, torn.length - 30_000)],
			"cut inside a payload, then an appended entry": [
				line(HEADER),
				Buffer.concat([cut(torn, torn.length - 30_000), line(message("after", "assistant", [text("ok")]))]),
				...wholeLines(),
			],
			"an invalid byte, alone and beside a payload": [
				line(HEADER),
				invalid(line(message("m1", "user", "끝"))),
				invalid(line(toolResult("bad", [text("끝"), image(picture(11))]))),
				...wholeLines(),
			],
			"a character cut short, alone and beside a payload": [
				line(HEADER),
				truncated(line(message("m2", "user", "끝"))),
				truncated(line(toolResult("t9", [text("끝"), image(picture(13))]))),
				...wholeLines(),
			],
			"a hole inside a payload": [line(HEADER), hole, ...wholeLines()],
			"no header": wholeLines(),
			"an older version": [line({ ...HEADER, version: 1 }), ...wholeLines()],
			"no final newline": [line(HEADER), cut(line(toolResult("last", [image(picture(14))])), -1)],
			"lines longer than the room made for a long line": [
				line(HEADER),
				line(toolResult("huge", [image(Buffer.alloc(13_000_000, 7).toString("base64")), text("끝")])),
				line(toolResult("escaped", [text(`${"가\\n".repeat(4_500_000)}`)])),
				...wholeLines(),
			],
		};
	};

	it.each(Object.keys(files()))("returns the entries and fingerprints of a whole-line parse: %s", async (name) => {
		// Given
		const file = write("session.jsonl", files()[name] ?? []);
		const before = decodedWhole(file);
		const accepted = before.entries[0]?.type === "session" ? before.entries : [];

		// When
		const sync = loadEntriesFromFile(file, true);
		const sliced = await loadEntriesFromFileAsync(file, undefined, true);

		// Then
		for (const loaded of [sync, sliced]) {
			expect(JSON.stringify(loaded) === JSON.stringify(accepted), "entries").toBe(true);
			if (accepted.length === 0) continue;
			expect(loadedContentFingerprints.get(loaded)).toBe(contentFingerprint(before.texts));
			expect(captureTranscriptBase(loaded, loadedFileIdentities.get(loaded))).toEqual(
				captureTranscriptBase(accepted),
			);
		}
	});

	it.each(["whole", "shifted to a boundary", "lines longer than the room made for a long line"])(
		"gives the index each line's place in the file: %s",
		async (name) => {
			// Given
			const file = write("session.jsonl", files()[name] ?? []);
			const bytes = readFileSync(file);
			const lines = bytes
				.toString("latin1")
				.split("\n")
				.filter((value) => value.length > 0);

			for (const sliced of [false, true]) {
				// When
				const places: string[] = [];
				const pager = {
					count: 0,
					page(entry: FileEntry, offset: number, length: number): FileEntry {
						places.push(bytes.toString("latin1", offset, offset + length));
						return entry;
					},
				};
				if (sliced) await loadEntriesFromFileAsync(file, undefined, false, pager);
				else loadEntriesFromFile(file, false, pager);

				// Then
				expect(places.length).toBe(lines.length);
				expect(places.every((place, index) => place === lines[index])).toBe(true);
			}
		},
	);

	it.each(["skeleton", "stub"] as const)("indexes every line as a whole-line parse does: %s", (form) => {
		// Given
		const file = write("session.jsonl", files().whole ?? []);
		const before = decodedWhole(file);
		const reference = new SessionFilePages(file, CURRENT_SESSION_VERSION, { fold: false, form });
		const expected = before.entries.map((entry, index) => reference.page(entry, 0, 0, before.texts[index] ?? ""));

		// When
		const pages = new SessionFilePages(file, CURRENT_SESSION_VERSION, { fold: false, form });
		const loaded = loadEntriesFromFile(file, false, pages);

		// Then: the same index entries, apart from the name of each index
		const named = (entries: readonly FileEntry[], token: string): string =>
			JSON.stringify(entries).replaceAll(JSON.stringify(token).slice(1, -1), "PAGE");
		expect(named(loaded, pages.token) === named(expected, reference.token)).toBe(true);
		expect(pages.count).toBe(reference.count);
	});

	it("builds no image of a tool result while a session opens, and reads them all back", async () => {
		// Given
		const pictures = [picture(21), picture(22), picture(23, 1_500_000)];
		const file = write("2026-01-01T00-00-00-000Z_s1.jsonl", [
			line(HEADER),
			line(message("u1", "user", [text("본문")])),
			...pictures.map((data, index) => line(toolResult(`t${index}`, [text("그림"), image(data)]))),
		]);
		const decoded = vi.spyOn(Buffer.prototype, "toString");
		const payloadsBuilt = (): number => decoded.mock.calls.filter(([encoding]) => encoding === "latin1").length;

		// When
		const manager = SessionManager.open(file);
		const builtByOpening = payloadsBuilt();
		const entries = await manager.getEntries();
		decoded.mockRestore();

		// Then
		const read = entries.flatMap((entry) => {
			const content = (entry as { message?: { content?: unknown } }).message?.content;
			const parts: { type?: string; data?: string }[] = Array.isArray(content) ? content : [];
			return parts.flatMap((part) => (part.type === "image" && part.data !== undefined ? [part.data] : []));
		});
		expect(builtByOpening).toBe(0);
		expect(read.map((data) => data.length)).toEqual(pictures.map((data) => data.length));
		expect(read.every((data, index) => data === pictures[index])).toBe(true);
		manager.dispose();
	});

	it("gives a deferred payload to whoever reads, copies, serializes or replaces it", () => {
		// Given
		const data = picture(31);
		const bytes = line(toolResult("t1", [text("그림"), image(data), image(picture(32))])).subarray(0, -1);
		const parsed = parseLineAroundPayloads(bytes, longPayloads(bytes), (part) => part.toString("utf8"));
		if (parsed === undefined) throw new Error("the line did not parse around its payloads");
		const whole = JSON.stringify(parseSessionEntryLine(bytes.toString("utf8")));

		// When
		parsed.payloads.defer(parsed.entry);
		const parts = (parsed.entry as unknown as { message: { content: { type: string; data?: string }[] } }).message
			.content;
		const [, first, second] = parts;
		if (first === undefined || second === undefined) throw new Error("the line holds two images");

		// Then
		expect(Object.keys(first)).toEqual(["type", "data", "mimeType"]);
		expect(JSON.stringify(parsed.entry) === whole).toBe(true);
		expect(JSON.stringify(structuredClone(parsed.entry)) === whole).toBe(true);
		expect({ ...first }.data === data).toBe(true);
		expect(Object.freeze(first).data === data).toBe(true);
		second.data = "replaced";
		expect(second.data).toBe("replaced");
		expect(Object.getOwnPropertyDescriptor(second, "data")?.value).toBe("replaced");
	});
});
