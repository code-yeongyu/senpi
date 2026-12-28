// The paged session file index: the history-stub form drops message bodies, lineAt has no line outside the index,
// a re-index records the new line lengths, and lines survive the index buffer growing past its first size.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseSessionEntryLine } from "../src/core/session-entry-file.ts";
import { SessionFilePages } from "../src/core/session-file-pages.ts";
import type { FileEntry } from "../src/core/session-manager.ts";

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sessionDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "session-file-pages-"));
	dirs.push(dir);
	return dir;
}

function headerLine(dir: string): string {
	return JSON.stringify({
		type: "session",
		version: 3,
		id: "pages-session",
		timestamp: "2026-03-01T00:00:00.000Z",
		cwd: dir,
	});
}

function messageLine(id: string, parentId: string | null, text: string): string {
	return JSON.stringify({
		type: "message",
		id,
		parentId,
		timestamp: "2026-03-01T00:00:01.000Z",
		message: { role: "user", content: text, timestamp: 1 },
	});
}

function writeLines(dir: string, lines: readonly string[]): string {
	const path = join(dir, "session.jsonl");
	writeFileSync(path, `${lines.join("\n")}\n`);
	return path;
}

function pageAll(pages: SessionFilePages, lines: readonly string[]): FileEntry[] {
	let offset = 0;
	return lines.map((line) => {
		const entry = parseSessionEntryLine(line);
		if (entry === null) throw new Error(`expected a session entry in ${line}`);
		const paged = pages.page(entry, offset, line.length, line);
		offset += line.length + 1;
		return paged;
	});
}

function contentOf(entry: FileEntry | undefined): string | undefined {
	if (entry === undefined || !("message" in entry)) return undefined;
	const message: unknown = entry.message;
	if (typeof message !== "object" || message === null || !("content" in message)) return undefined;
	return typeof message.content === "string" ? message.content : undefined;
}

describe("the paged session file index", () => {
	it("keeps no message body in the history-stub form and keeps the skeleton's message otherwise", () => {
		const dir = sessionDir();
		const lines = [headerLine(dir), messageLine("m1", null, "hello one"), messageLine("m2", "m1", "hello two")];
		const file = writeLines(dir, lines);

		const stubPages = new SessionFilePages(file, 3, { form: "stub" });
		const stubEntries = pageAll(stubPages, lines);
		const skeletonPages = new SessionFilePages(file, 3);
		const skeletonEntries = pageAll(skeletonPages, lines);

		expect(stubPages.paging).toBe(true);
		expect(stubEntries[1]).toMatchObject({ type: "message", id: "m1" });
		expect(stubEntries[1] !== undefined && "message" in stubEntries[1]).toBe(false);
		expect(skeletonEntries[1] !== undefined && "message" in skeletonEntries[1]).toBe(true);
	});

	it("has no line at or outside the ends of the index", () => {
		const dir = sessionDir();
		const lines = [headerLine(dir), messageLine("m1", null, "hello")];
		const pages = new SessionFilePages(writeLines(dir, lines), 3);
		pageAll(pages, lines);

		expect(pages.lineAt(0, "m1")).toMatchObject({ id: "m1", length: expect.any(Number) });
		expect(pages.lineAt(pages.count, "m1")).toBeUndefined();
		expect(pages.lineAt(-1, "m1")).toBeUndefined();
	});

	it("reads entries at their new lines after the file was rewritten with a longer body", async () => {
		const dir = sessionDir();
		const original = [headerLine(dir), messageLine("m1", null, "hello one"), messageLine("m2", "m1", "short")];
		const pages = new SessionFilePages(writeLines(dir, original), 3);
		pageAll(pages, original);
		const rewritten = [
			headerLine(dir),
			messageLine("m0", null, "prepended"),
			messageLine("m1", null, "hello one"),
			messageLine("m2", "m1", "hello two with a much longer body than before"),
		];
		writeLines(dir, rewritten);

		const pageFile = await pages.open();
		try {
			const read = await pageFile.readLines(
				new Map([
					[0, "m1"],
					[1, "m2"],
				]),
			);

			expect(contentOf(read.get(0))).toBe("hello one");
			expect(contentOf(read.get(1))).toBe("hello two with a much longer body than before");
		} finally {
			await pageFile.close();
		}
	});

	it("keeps the first lines readable after the index grows past its initial size", async () => {
		const dir = sessionDir();
		const lines = [headerLine(dir)];
		for (let index = 0; index < 1030; index++) {
			lines.push(messageLine(`m${index}`, index === 0 ? null : `m${index - 1}`, `message ${index}`));
		}
		const pages = new SessionFilePages(writeLines(dir, lines), 3);
		pageAll(pages, lines);

		const pageFile = await pages.open();
		try {
			const first = await pageFile.readLines(new Map([[0, "m0"]]));
			const second = await pageFile.readLines(new Map([[1, "m1"]]));

			expect(contentOf(first.get(0))).toBe("message 0");
			expect(contentOf(second.get(1))).toBe("message 1");
		} finally {
			await pageFile.close();
		}
	});
});
