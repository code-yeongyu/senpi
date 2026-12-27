import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	LineByteRanges,
	loadEntriesFromFile,
	loadEntriesFromFileAsync,
	SESSION_READ_BUFFER_SIZE,
	type SessionEntryPager,
	SessionLineSplitter,
} from "../../src/core/session-entry-file.ts";
import { loadedContentFingerprints } from "../../src/core/session-file-identity.ts";

describe("#8944 session line splitting", () => {
	it("does not search the unfinished prefix again on every read", () => {
		const splitter = new SessionLineSplitter();
		const chunk = Buffer.alloc(4096, "x");
		const searches = vi.spyOn(String.prototype, "indexOf");
		let searched = 0;
		try {
			for (let i = 0; i < 32; i++) splitter.push(chunk);
			for (const [i, [needle, start]] of searches.mock.calls.entries()) {
				if (needle === "\n") searched += String(searches.mock.contexts[i]).length - (start ?? 0);
			}
		} finally {
			searches.mockRestore();
		}
		expect(searched).toBeLessThanOrEqual(32 * chunk.length);
		expect(splitter.push(Buffer.from("\nnext\n"))).toEqual(["x".repeat(32 * chunk.length), "next"]);
		expect(splitter.finish()).toBe("");
	});

	it("keeps exact text and byte ranges across reused chunks, including malformed UTF-8 and an incomplete tail", () => {
		const input = Buffer.concat([
			Buffer.from("\uFEFF한글🌱\r\n\nabc"),
			Buffer.from([0xff, 0xc2, 0x0a]),
			Buffer.from("a\nb\n尾"),
			Buffer.from([0xe2, 0x82]),
		]);
		for (let size = 1; size <= input.length; size++) {
			const splitter = new SessionLineSplitter();
			const ranges = new LineByteRanges();
			const lines: string[] = [];
			const bounds: number[] = [];
			const buffer = Buffer.alloc(size);
			for (let offset = 0; offset < input.length; offset += size) {
				const chunk = buffer.subarray(0, input.copy(buffer, 0, offset));
				lines.push(...splitter.push(chunk));
				bounds.push(...ranges.push(chunk));
				buffer.fill(0);
			}
			lines.push(splitter.finish());
			bounds.push(...ranges.finish());
			expect(lines).toEqual(input.toString("utf8").split("\n"));
			expect(bounds).toHaveLength(lines.length * 2);
			for (const [i, line] of lines.entries()) {
				const start = bounds[2 * i];
				expect(input.toString("utf8", start, start + bounds[2 * i + 1])).toBe(line);
			}
		}
	});

	it("preserves paging and the recovery fingerprint when a large line crosses multiple loader buffers", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-lines-"));
		try {
			const path = join(dir, "session.jsonl");
			const header = '{"type":"session","id":"s","version":3}\r';
			const prefix = '{"type":"custom","id":"a","parentId":null,"timestamp":"t","data":"';
			const padding = "x".repeat(SESSION_READ_BUFFER_SIZE - header.length - prefix.length - 2);
			const large = `${prefix}${padding}🌱${padding}尾"}`;
			const recovered = 'torn{"type":"custom","id":"b","parentId":"a","timestamp":"t"}';
			const raw = Buffer.from(`${header}\n${large}\n\n{bad\n${recovered}`);
			writeFileSync(path, raw);
			const counted = [header, large, recovered];
			const fingerprint = createHash("sha256")
				.update("senpi-recovery-base/1/sha256\0")
				.update(`${counted.join("\n")}\n`)
				.digest("hex");
			for (const asyncRead of [false, true]) {
				const lines: string[] = [];
				const pager: SessionEntryPager = {
					get count() {
						return lines.length;
					},
					page(entry, offset, length, line) {
						expect(raw.toString("utf8", offset, offset + length)).toBe(line);
						lines.push(line);
						return entry;
					},
				};
				const entries = asyncRead
					? await loadEntriesFromFileAsync(path, undefined, true, pager)
					: loadEntriesFromFile(path, true, pager);
				expect(entries.map((entry) => entry.id)).toEqual(["s", "a", "b"]);
				expect(lines).toEqual(counted);
				expect(loadedContentFingerprints.get(entries)).toBe(fingerprint);
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
