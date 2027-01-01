import { ApiError } from "@google/genai";
import { afterEach, expect, it, vi } from "vitest";
import { stream } from "../src/api/google-generative-ai.ts";
import { normalizeContext } from "../src/compat.ts";
import { sanitizeProviderDiagnostic } from "../src/provider-diagnostic.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { catalogModel } from "./catalog-model.ts";

const model = { ...catalogModel("google", "google-generative-ai"), baseUrl: "http://127.0.0.1:1" };
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const options = { apiKey: "test-key", maxRetries: 1 };
const keyError = {
	"@type": "type.googleapis.com/google.rpc.ErrorInfo",
	reason: "API_KEY_INVALID",
	domain: "googleapis.com",
};

function rejection(details: unknown[]) {
	return { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid.", details } };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

// senpi#8752: the SDK puts the JSON error envelope in ApiError.message.
it("identifies a rejected Google key without retrying or replacing the provider error", async () => {
	const body = rejection([{ "@type": "type.googleapis.com/google.rpc.LocalizedMessage" }, keyError]);
	const request = vi.fn(async () => Response.json(body, { status: 400 }));
	vi.stubGlobal("fetch", request);
	const result = await stream(model, context, options).result();
	expect(request).toHaveBeenCalledTimes(1);
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe(JSON.stringify(body));
	expect(isRetryableAssistantError(result)).toBe(false);
	expect(sanitizeProviderDiagnostic(result.providerDiagnostic)).toEqual({
		category: "auth",
		httpStatus: 400,
		code: "API_KEY_INVALID",
		evidence: "structured_code",
	});
});

it("does not infer auth from prose or a reason on a different detail type", async () => {
	const body = rejection([{ ...keyError, "@type": "type.googleapis.com/google.rpc.BadRequest" }]);
	vi.stubGlobal("fetch", async () => Response.json(body, { status: 400 }));
	const result = await stream(model, context, options).result();
	expect(result.stopReason).toBe("error");
	expect(result.providerDiagnostic).toBeUndefined();
});

it("does not attribute a payload hook failure to the provider", async () => {
	const result = await stream(model, context, {
		...options,
		onPayload() {
			throw new ApiError({ status: 400, message: JSON.stringify(rejection([keyError])) });
		},
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.providerDiagnostic).toBeUndefined();
});
