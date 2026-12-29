import zlib, { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withGzipRequestBodies } from "../src/utils/gzip-request-body.ts";

const SLICE = 1024 * 1024;
const base64 = Buffer.from(
	Array.from({ length: 2_500_000 }, (_, index) => (index * 131 + (index >> 7)) % 251),
).toString("base64");

/** The body the wrapped fetch hands to the network for `body`. */
async function sent(body: string): Promise<Buffer> {
	let received: BodyInit | null | undefined;
	const fetchWithGzip = withGzipRequestBodies(async (_input, init) => {
		received = init?.body;
		return new Response("{}", { status: 200 });
	});
	await fetchWithGzip("https://gzip-bytes.test/v1/messages", { method: "POST", body });
	if (!(received instanceof Uint8Array)) throw new Error("the body was not compressed");
	return Buffer.from(received);
}

describe("a compressor that fails", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("fails the request when the compressor failed just before the next slice waits", async () => {
		// Given: a compressor destroyed as it drains, so its error is out before the next slice starts to wait
		const createGzip = zlib.createGzip;
		vi.spyOn(zlib, "createGzip").mockImplementation((options) => {
			const gzip = createGzip(options);
			gzip.once("drain", () => gzip.destroy(new Error("compressor failed")));
			return gzip;
		});
		const fetchWithGzip = withGzipRequestBodies(async () => new Response("{}", { status: 200 }));

		// When, Then
		await expect(
			fetchWithGzip("https://gzip-failure.test/v1/messages", { method: "POST", body: base64 }),
		).rejects.toThrow("compressor failed");
	});

	it("fails the request instead of leaving it waiting", async () => {
		// Given: a compressor that is destroyed while a slice waits for room in it
		const createGzip = zlib.createGzip;
		vi.spyOn(zlib, "createGzip").mockImplementation((options) => {
			const gzip = createGzip(options);
			setImmediate(() => gzip.destroy(new Error("compressor failed")));
			return gzip;
		});
		const fetchWithGzip = withGzipRequestBodies(async () => new Response("{}", { status: 200 }));

		// When, Then
		await expect(
			fetchWithGzip("https://gzip-failure.test/v1/messages", { method: "POST", body: base64 }),
		).rejects.toThrow("compressor failed");
	});
});

describe("the bytes of a gzip request body", () => {
	it.each([
		["a request with images", JSON.stringify({ messages: [{ data: base64 }, { data: base64.slice(77) }] })],
		// The first slice would end between the two halves of the first emoji.
		["characters outside the basic plane at a slice boundary", `${"a".repeat(SLICE - 1)}${"😀".repeat(400_000)}한글`],
		["a body just over the threshold", "x".repeat(5000)],
	])("are those of compressing the padded text in one call: %s", async (_name, body) => {
		// When
		const compressed = await sent(body);

		// Then: the JSON with whitespace after it, compressed as before
		const text = gunzipSync(compressed).toString("utf8");
		expect(text.startsWith(body)).toBe(true);
		expect(/^\n[ \t]{0,256}$/.test(text.slice(body.length))).toBe(true);
		expect(compressed.equals(gzipSync(text))).toBe(true);
	});
});
