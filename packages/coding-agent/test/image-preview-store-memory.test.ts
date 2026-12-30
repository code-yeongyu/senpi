import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { keepImageAsPreview } from "../src/modes/interactive/components/image-preview-store.ts";

const TEMP_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;

describe("a preview the file could not take", () => {
	const saved = TEMP_KEYS.map((key) => process.env[key]);

	beforeAll(() => {
		// The preview file is opened in the temporary directory on first use: here there is none to open it in.
		const missing = join(tmpdir(), "senpi-no-such-directory", "previews");
		for (const key of TEMP_KEYS) process.env[key] = missing;
	});

	afterAll(() => {
		for (const [index, key] of TEMP_KEYS.entries()) {
			const value = saved[index];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	it("is held by its card only, not kept for later cards", () => {
		// Given
		const data = Buffer.from("only bytes to keep, no picture").toString("base64");
		const size = { widthPx: 1, heightPx: 1 };

		// When
		const first = keepImageAsPreview(data, size);
		const second = keepImageAsPreview(data, size);

		// Then
		expect(first.inMemory).toBe(true);
		expect(second).not.toBe(first);
		expect(second.base64()).toBe(data);
	});
});
