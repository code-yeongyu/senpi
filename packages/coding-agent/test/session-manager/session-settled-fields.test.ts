// A settled flag that is not settled drops its by in the listing fields and in the written entry.
import { describe, expect, it } from "vitest";
import { settledFields, setSessionSettled } from "../../src/core/session-settled.ts";

describe("settled fields and entries drop by when unsettled", () => {
	it("drops a by from the listing fields when the state is not settled", () => {
		expect(settledFields({ settled: false, by: { kind: "user" } })).toStrictEqual({ settled: false });
	});

	it("does not write a by into the entry when the state is not settled", () => {
		const appended: Array<{ type: string; data: unknown }> = [];
		const manager = {
			appendCustomEntry: (type: string, data: unknown) => {
				appended.push({ type, data });
				return "entry-1";
			},
			getSessionId: () => "session-1",
		};

		setSessionSettled(manager, { settled: false, by: { kind: "user" } });

		expect(appended).toHaveLength(1);
		expect(appended[0]?.data).toStrictEqual({ settled: false, at: expect.any(String), sessionId: "session-1" });
	});
});
