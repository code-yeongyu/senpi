import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { describeProviderFailureForUser } from "../src/utils/provider-failure-description.ts";
import { isRetryableAssistantError, isRetryableErrorMessage, retryAssistantCall } from "../src/utils/retry.ts";

const reset =
	"ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch() / Connection error.";

describe("provider transport failures (#9986)", () => {
	it.each([
		[reset, "dropped"],
		["write EPIPE", "dropped"],
		["ConnectionRefused: Unable to connect. Is the computer able to access the url?", "refused"],
		["connect ECONNREFUSED", "refused"],
		["ETIMEDOUT", "timed out"],
		["APIConnectionTimeoutError: Request timed out.", "timed out"],
		["UND_ERR_HEADERS_TIMEOUT", "timed out"],
		["Request failed (caused by: getaddrinfo EAI_AGAIN)", "address"],
		["getaddrinfo ENOTFOUND", "address"],
		["APIConnectionError: Connection error.", "connect"],
		["fetch failed", "connect"],
		["SocketError: other side closed", "dropped"],
		["ERR_STREAM_PREMATURE_CLOSE", "reply ended"],
		["Anthropic stream ended before message_stop", "reply ended"],
		["WebSocket stream closed before response.completed", "reply ended"],
		["OpenAI Responses stream ended before a terminal response event", "reply ended"],
		["stream ended without a stop reason", "reply ended"],
	])("recognizes %s before choosing the retry or display path", (raw, symptom) => {
		expect(isRetryableErrorMessage(raw)).toBe(true);
		const text = describeProviderFailureForUser(raw);
		expect(text).toContain(symptom);
		expect(text).toMatch(/try again/i);
		expect(text).not.toMatch(/verbose|fetch\(|ECONN|UND_ERR|APIConnection|EPIPE|message_stop/);
	});

	it.each(["401 Unauthorized", "403 Forbidden", "400 Bad Request", "Invalid API key", "quota exceeded"])(
		"does not mask %s in a connection wrapper",
		(reason) => {
			const raw = `${reason}: Connection error.`;
			expect(isRetryableErrorMessage(raw)).toBe(false);
			expect(describeProviderFailureForUser(raw) ?? raw).toContain(reason);
		},
	);

	it("respects a structured request refusal even when the SDK only says connection error", () => {
		expect(
			isRetryableAssistantError({
				...fauxAssistantMessage("", { stopReason: "error", errorMessage: "Connection error." }),
				providerDiagnostic: { category: "invalid_request", httpStatus: 400, evidence: "structured_status" },
			}),
		).toBe(false);
	});

	it.each(["marker", "tool call"])("never reissues a transport failure after a %s", async (evidence) => {
		const response = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: evidence === "marker" ? `senpi:no-turn-retry:${reset}` : reset,
		});
		if (evidence === "tool call") {
			response.content = [{ type: "toolCall", id: "once", name: "write", arguments: {} }];
		}
		let calls = 0;
		await retryAssistantCall(
			async () => {
				calls++;
				return response;
			},
			{ enabled: true, maxRetries: 2, baseDelayMs: 0 },
			undefined,
		);
		expect(calls).toBe(1);
	});
});
