import { describe, expect, it, vi } from "vitest";
import {
	decodeBridgeFrame,
	encodeBridgeFrame,
	isKernelToHostMessage,
	type KernelToHostMessage,
} from "../src/bridge/protocol.ts";
import { PythonStdoutLineBuffer } from "../src/kernels/py/stdout-line-buffer.ts";

function parseFrames(chunks: readonly (string | Uint8Array)[]): KernelToHostMessage[] {
	const buffer = new PythonStdoutLineBuffer();
	const frames: KernelToHostMessage[] = [];
	for (const chunk of chunks) {
		for (const line of buffer.push(chunk)) {
			const decoded = decodeBridgeFrame(line);
			if (!decoded.ok) throw new Error(decoded.error.message);
			if (!isKernelToHostMessage(decoded.message)) throw new Error("unexpected host frame");
			frames.push(decoded.message);
		}
	}
	return frames;
}

function frame(message: KernelToHostMessage): string {
	return encodeBridgeFrame(message);
}

const ready = { type: "ready", memoryGlobals: false } as const;
const emptyText = { type: "text", stream: "stdout", data: "" } as const;
const unicodeText = { type: "text", stream: "stdout", data: "안녕하세요 🌍" } as const;

describe("PythonStdoutLineBuffer", () => {
	it.each([
		{ name: "single chunk", chunks: [frame(ready)], expected: [ready] },
		{ name: "split chunks", chunks: [frame(ready).slice(0, 7), frame(ready).slice(7)], expected: [ready] },
		{ name: "multiple frames per chunk", chunks: [frame(ready) + frame(emptyText)], expected: [ready, emptyText] },
	])("preserves frame parity for $name", ({ chunks, expected }) => {
		expect(parseFrames(chunks)).toEqual(expected);
	});

	it("emits an empty line for the caller to reject", () => {
		expect(new PythonStdoutLineBuffer().push("\n")).toEqual(["\n"]);
	});

	it("preserves a frame when UTF-8 bytes split inside a code point and CRLF is present", () => {
		const encoded = frame(unicodeText).replace("\n", "\r\n");
		const bytes = new TextEncoder().encode(encoded);
		const emoji = encoded.indexOf("🌍");
		const split = new TextEncoder().encode(encoded.slice(0, emoji)).length + 1;
		expect(parseFrames([bytes.slice(0, split), bytes.slice(split)])).toEqual([unicodeText]);
	});

	it("discards a partial trailing frame on reset and accepts the next frame", () => {
		const buffer = new PythonStdoutLineBuffer();
		const encoded = frame(ready);
		expect(buffer.push(encoded.slice(0, -1))).toEqual([]);
		buffer.reset();
		const lines = buffer.push(encoded);
		expect(lines).toEqual([encoded]);
	});

	it("scans each incoming character once regardless of chunk size", () => {
		const payload = "x".repeat(1 << 20);
		const input = payload + "\n";
		for (const chunkSize of [64 * 1024, 4 * 1024]) {
			const buffer = new PythonStdoutLineBuffer();
			const lines: string[] = [];
			const indexOf = String.prototype.indexOf;
			let inspected = 0;
			const searches = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (
				this: string,
				search,
				start = 0,
			) {
				const end = indexOf.call(this, search, start);
				if (search === "\n") inspected += (end < 0 ? this.length : end + 1) - start;
				return end;
			});
			try {
				for (let offset = 0; offset < input.length; offset += chunkSize)
					lines.push(...buffer.push(input.slice(offset, offset + chunkSize)));
			} finally {
				searches.mockRestore();
			}
			expect(lines).toEqual([input]);
			expect(inspected).toBe(input.length);
		}
	});
});
