import { describe, expect, it } from "vitest";
import { ConfigReferenceError, configReferenceReasonOf } from "../src/utils/config-reference.ts";

// senpi#9465: a pooled turn wraps the refusal more than once, and the typed cause must still find it.
describe("the reason of a refused config reference", () => {
	it("is found at any depth of the cause chain", () => {
		const refusal = new ConfigReferenceError("fixture.key", { $file: "key" }, "missing");
		const wrapped = new Error("failover", { cause: new Error("auth", { cause: refusal }) });
		expect(configReferenceReasonOf(wrapped)).toBe("missing");
	});

	it("is absent when the cause chain is a cycle without a refusal", () => {
		const inner = new Error("inner");
		const outer = new Error("outer", { cause: inner });
		inner.cause = outer;
		expect(configReferenceReasonOf(outer)).toBeUndefined();
	});
});
