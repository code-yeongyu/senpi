import { describe, expect, test } from "bun:test";
import { modelContextMetrics } from "./model-context.ts";

describe("modelContextMetrics", () => {
	test("reports the request bytes, the message count and the text characters across them", () => {
		const metrics = modelContextMetrics({
			receivedAt: 10,
			answeredAt: Promise.resolve(20),
			bytes: 4096,
			messageCount: 3,
			textChars: 12,
			last: { role: "user", text: "world" },
		});
		expect(metrics.modelRequestBytes).toEqual([4096]);
		expect(metrics.modelContextMessages).toEqual([3]);
		expect(metrics.modelContextChars).toEqual([12]);
	});
});
