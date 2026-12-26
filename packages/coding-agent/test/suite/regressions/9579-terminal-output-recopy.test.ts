import { Buffer } from "node:buffer";
import { TerminalScreen, TerminalSession } from "@earendil-works/pi-pty";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { processBootAtMs } from "../../../src/core/extensions/builtin/terminal/process-identity.ts";
import { TerminalRuntimeSession } from "../../../src/core/extensions/builtin/terminal/runtime-session.ts";
import { MAX_SESSION_OUTPUT_CHARS } from "../../../src/core/extensions/builtin/terminal/shared.ts";

const CHUNK_BYTES = 1024;

/** A session whose program never starts: the test hands the runtime the PTY chunks itself. */
async function openRuntime(): Promise<{ runtime: TerminalRuntimeSession; emit: (chunk: Buffer) => void }> {
	const onData = vi.spyOn(TerminalSession.prototype, "onData");
	const runtime = new TerminalRuntimeSession("output-flood-fixture", {}, await processBootAtMs());
	const listener = onData.mock.calls[0]?.[0];
	if (!listener) throw new Error("The runtime did not subscribe to its session's output");
	return { runtime, emit: listener };
}

beforeEach(() => {
	vi.spyOn(TerminalSession.prototype, "start").mockReturnThis();
	vi.spyOn(TerminalScreen.prototype, "feed").mockResolvedValue(undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
});

// senpi#9579: past the retained limit every PTY chunk cut the whole kept text again.
describe("terminal output past the retained limit", () => {
	it("gives readers exactly the last chars and the exact dropped count at any point", async () => {
		// Given: coloured multi-byte output with no line break, cut into chunks that split characters.
		const { runtime, emit } = await openRuntime();
		const everything = "\u001b[31m한글 😀 output\u001b[0m ".repeat(60_000);
		const bytes = Buffer.from(everything);
		const decoder = new TextDecoder();
		let produced = "";
		let read = 0;

		try {
			// When: it arrives in 1 KB chunks and a reader polls now and then, before and after the limit is passed.
			for (let at = 0, index = 0; at < bytes.length; at += CHUNK_BYTES, index += 1) {
				const chunk = bytes.subarray(at, at + CHUNK_BYTES);
				emit(chunk);
				produced += decoder.decode(chunk, { stream: true });
				if (index % 401 !== 400) continue;
				const dropped = Math.max(0, produced.length - MAX_SESSION_OUTPUT_CHARS);
				expect(runtime.totalChars).toBe(produced.length);
				expect(runtime.readDelta()).toEqual({
					text: produced.slice(Math.max(read, dropped)),
					droppedChars: Math.max(0, dropped - read),
				});
				read = produced.length;
			}

			// Then: the log view is the exact tail.
			expect(produced).toBe(everything);
			expect(runtime.totalChars).toBe(everything.length);
			expect(runtime.fullOutput()).toBe(everything.slice(-MAX_SESSION_OUTPUT_CHARS));
		} finally {
			runtime.dispose();
		}
	});

	it("does not cut the kept text again for every chunk", async () => {
		// Given: a session that already holds as much output as it keeps.
		const { runtime, emit } = await openRuntime();
		emit(Buffer.alloc(MAX_SESSION_OUTPUT_CHARS, 120));
		const slice = String.prototype.slice;
		let cuts = 0;
		vi.spyOn(String.prototype, "slice").mockImplementation(function (this: string, start?: number, end?: number) {
			if (this.length >= MAX_SESSION_OUTPUT_CHARS) cuts += 1;
			return slice.call(this, start, end);
		});

		try {
			// When: 2 MB more arrives in 1 KB chunks that nobody reads.
			for (let index = 0; index < 2_048; index += 1) emit(Buffer.alloc(CHUNK_BYTES, 121));

			// Then: the cuts follow the amount of output, not the number of chunks.
			expect(cuts).toBeLessThan(20);
			expect(runtime.totalChars).toBe(MAX_SESSION_OUTPUT_CHARS + 2_048 * CHUNK_BYTES);
		} finally {
			runtime.dispose();
		}
	});
});
