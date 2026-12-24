import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { RawOutputTail } from "../src/session-raw-tail.ts";

describe("RawOutputTail", () => {
	it("holds exactly the last bytes at every step, whatever the chunk sizes", () => {
		// Limits below, at and above the chunk sizes; 0 keeps nothing but still counts (senpi#9579).
		for (const limit of [0, 1, 7, 64, 1000]) {
			const tail = new RawOutputTail(limit);
			let everything = Buffer.alloc(0);
			for (let index = 0; index < 400; index += 1) {
				const chunk = Buffer.alloc((index * 37) % 131, index % 251);
				everything = Buffer.concat([everything, chunk]);
				tail.append(chunk);
				const expected = everything.subarray(Math.max(0, everything.byteLength - limit));
				expect(tail.bytes.equals(expected), `limit ${limit}, chunk ${index}`).toBe(true);
				expect(tail.totalBytes).toBe(everything.byteLength);
			}
		}
	});

	it("shares no memory with the chunks it was given or the bytes it returned", () => {
		const tail = new RawOutputTail(4);
		const chunk = Buffer.from("abcdef");
		tail.append(chunk);
		chunk.fill("z");
		tail.bytes.fill("z");
		expect(tail.bytes.toString("latin1")).toBe("cdef");
	});
});
