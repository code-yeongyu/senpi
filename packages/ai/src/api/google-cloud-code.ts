import { CLOUD_CODE_DAILY, CLOUD_CODE_PROD } from "../google-cloud-code-endpoints.ts";
// Cloud Code envelope adapted from pi-mono 40c6eabb. See packages/ai/NOTICE.
import type { GenerateContentParameters, GenerateContentResponse } from "@google/genai";
import type { Model, StreamOptions } from "../types.ts";
import { headersToRecord, providerHeadersToRecord } from "../utils/headers.ts";
import { retryProviderStreamRequest } from "../utils/provider-retry.ts";
import { extract429RetryAfterMs } from "../utils/retry-hint.ts";
import { readSseEvents } from "./google-sse.ts";

const AUTOPUSH = "https://autopush-cloudcode-pa.sandbox.googleapis.com";

interface Envelope {
	response?: GenerateContentResponse;
	error?: { code?: number; message?: string };
}

function credentials(apiKey?: string) {
	const missing = new Error("Sign in to Google Antigravity with /login.");
	let value: unknown;
	try {
		value = JSON.parse(apiKey ?? "");
	} catch {
		throw missing;
	}
	if (
		!value ||
		typeof value !== "object" ||
		!("token" in value) ||
		typeof value.token !== "string" ||
		!value.token ||
		!("projectId" in value) ||
		typeof value.projectId !== "string" ||
		!value.projectId
	)
		throw missing;
	return { token: value.token, project: value.projectId };
}

function cloudError(status: number, headers: Headers, text: string) {
	let message = text;
	try {
		const parsed: Envelope = JSON.parse(text);
		message = parsed.error?.message ?? text;
	} catch {
		/* A proxy may return plain text. */
	}
	const retryHeaders = new Headers(headers);
	const resetAfter = headers.get("x-ratelimit-reset-after");
	if (resetAfter && !headers.has("retry-after") && /^\d+(?:\.\d+)?$/.test(resetAfter))
		retryHeaders.set("retry-after-ms", String(Math.ceil(Number(resetAfter) * 1000)));
	const duration = message.match(/reset after (?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)s/i);
	const hint =
		extract429RetryAfterMs({ status, headers: retryHeaders, bodyText: text }) ??
		(duration
			? Math.ceil((Number(duration[1] ?? 0) * 3600 + Number(duration[2] ?? 0) * 60 + Number(duration[3])) * 1000)
			: undefined);
	const summary = "Cloud Code (" + status + "): " + message.slice(0, 1024);
	if (hint !== undefined) retryHeaders.set("retry-after-ms", String(hint));
	const error = new Error(summary);
	return Object.assign(error, { status, headers: retryHeaders });
}

async function* chunks(response: Response) {
	if (!response.body) throw new Error("Cloud Code response has no body");
	let started = false;
	for await (const frame of readSseEvents<Envelope>(response.body)) {
		if (frame.error) throw cloudError(frame.error.code ?? 500, response.headers, JSON.stringify(frame));
		if (!frame.response) continue;
		started = true;
		yield frame.response;
	}
	if (!started) throw Object.assign(new Error("Empty Cloud Code stream"), { status: 502, headers: new Headers() });
}

export async function cloudCodeStream(
	model: Model<"google-generative-ai">,
	params: GenerateContentParameters,
	options: StreamOptions = {},
) {
	const { token, project } = credentials(options.apiKey);
	if (model.baseUrl !== CLOUD_CODE_DAILY) throw new Error("Unsupported Antigravity endpoint");
	const { systemInstruction, tools, toolConfig, abortSignal, ...generationConfig } = params.config ?? {};
	const headers = providerHeadersToRecord(model.headers, options.headers, {
		"Content-Type": "application/json",
		Accept: "text/event-stream",
		Authorization: "Bearer " + token,
		...(model.id.startsWith("claude-") && model.reasoning
			? { "anthropic-beta": "interleaved-thinking-2025-05-14" }
			: {}),
	});
	const payload = {
		project,
		model: model.id,
		requestType: "agent",
		requestId: "agent-" + crypto.randomUUID(),
		userAgent: new Headers(headers).get("user-agent"),
		request: {
			contents: params.contents,
			sessionId: options.sessionId,
			...(typeof systemInstruction === "string" && {
				systemInstruction: { role: "user", parts: [{ text: systemInstruction }] },
			}),
			generationConfig,
			tools,
			toolConfig,
		},
	};
	const replacement = await options.onPayload?.(payload, model);
	const body = JSON.stringify(replacement === undefined ? payload : replacement);
	// Only a missing route advances the endpoint. Refusals and quota belong to the same account.
	const endpoints = [CLOUD_CODE_DAILY, AUTOPUSH, CLOUD_CODE_PROD];
	let index = 0;
	const attempt = await retryProviderStreamRequest(
		async () => {
			for (;;) {
				options.signal?.throwIfAborted();
				const response = await (options.fetch ?? globalThis.fetch)(
					endpoints[index] + "/v1internal:streamGenerateContent?alt=sse",
					{
						method: "POST",
						headers,
						body,
						signal: abortSignal,
						redirect: "error",
					},
				);
				await options.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
				if (response.ok) return { stream: chunks(response), metadata: undefined };
				const text = await response.text();
				if (response.status === 404 && index < endpoints.length - 1) {
					index++;
					continue;
				}
				throw cloudError(response.status, response.headers, text);
			}
		},
		{ maxRetries: options.maxRetries ?? 2, maxRetryDelayMs: options.maxRetryDelayMs, signal: options.signal },
	);
	return attempt.stream;
}
