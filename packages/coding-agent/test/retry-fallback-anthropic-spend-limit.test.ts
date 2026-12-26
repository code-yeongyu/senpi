import { describe, expect, test } from "vitest";
import { isBillingErrorMessage } from "../src/core/retry-fallback/billing.ts";
import { usageLimitScope } from "../src/core/retry-fallback/usage-limit.ts";

describe("Anthropic spend-limit billing classification", () => {
	test.each([
		[
			"account spend limit (400)",
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC."}}',
		],
		[
			"workspace spend limit (400)",
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified workspace API usage limits. You will regain access on 2026-11-01 at 00:00 UTC."}}',
		],
		[
			"tier spend cap (429 enforced_spend_limit_reached)",
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits: your organization has crossed its monthly API usage threshold.","details":{"error_code":"enforced_spend_limit_reached"}}}',
		],
		[
			"tier spend cap wrapped in a 503 gateway error",
			'503 {"type":"error","error":{"type":"rate_limit_error","message":"You have reached your API usage limits: your organization has crossed its monthly API usage threshold.","details":{"error_code":"enforced_spend_limit_reached"}}}',
		],
	])("classifies %s as a billing failure", (_label, message) => {
		expect(isBillingErrorMessage(message)).toBe(true);
		expect(usageLimitScope(message)).toBe("account");
	});

	test("does not classify generic transient 429 rate limits as billing", () => {
		expect(
			isBillingErrorMessage(
				'429 {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit."}}',
			),
		).toBe(false);
	});
});
