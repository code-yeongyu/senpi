import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/api/google-generative-ai.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// Offline records adapted from pi 40c6eabb's Claude header and empty stream fixtures, with synthetic tool and usage data.
const transcript = readFileSync(new URL("./fixtures/antigravity.sse", import.meta.url), "utf8");
const emptyStop = readFileSync(new URL("./fixtures/antigravity-empty-stop.sse", import.meta.url), "utf8");
const quota = readFileSync(new URL("./fixtures/antigravity-quota.json", import.meta.url), "utf8");
const model: Model<"google-generative-ai"> = {
	id: "claude-sonnet-4-6",
	name: "Claude",
	provider: "google-antigravity",
	api: "google-generative-ai",
	baseUrl: "https://daily-cloudcode-pa.sandbox.googleapis.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 64000,
	headers: { "User-Agent": "omo/1.2.3" },
};
const context = normalizeContext({
	systemPrompt: "Be brief.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
	tools: [{ name: "read", description: "Read", parameters: Type.Object({ path: Type.String() }) }],
});
const auth = { apiKey: JSON.stringify({ token: "test-access", projectId: "project-one" }) };
function replay(...responses: (Response | Error)[]) {
	return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
		const next = responses.shift();
		if (!next) throw new Error("Unexpected replay");
		if (next instanceof Error) throw next;
		return next;
	});
}
describe("Cloud Code subscription", () => {
	it("sends the project envelope and decodes signed thoughts, usage and tool calls", async () => {
		const fetch = replay(new Response(transcript));
		const result = await streamSimple(model, context, {
			...auth,
			fetch,
			sessionId: "session",
			reasoning: "high",
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("toolUse");
		expect(result.responseId).toBe("answer-1");
		expect(result.content).toMatchObject([
			{ type: "thinking", thinking: "Check", thinkingSignature: "YWJj" },
			{ type: "text", text: "Hello" },
			{ type: "toolCall", id: "c1", arguments: { path: "a" }, thoughtSignature: "ZGVm" },
		]);
		expect(result.usage).toMatchObject({ input: 8, output: 6, cacheRead: 3, totalTokens: 17 });
		const [url, init] = fetch.mock.calls[0];
		expect(url).toBe(model.baseUrl + "/v1internal:streamGenerateContent?alt=sse");
		expect(init?.method).toBe("POST");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe("Bearer test-access");
		expect(headers.get("user-agent")).toBe("omo/1.2.3");
		expect(headers.get("anthropic-beta")).toBe("interleaved-thinking-2025-05-14");
		expect(JSON.parse(String(init?.body))).toMatchObject({
			project: "project-one",
			model: model.id,
			requestType: "agent",
			request: {
				sessionId: "session",
				systemInstruction: { role: "user", parts: [{ text: "Be brief." }] },
				contents: [{ role: "user", parts: [{ text: "Hello" }] }],
				tools: [{ functionDeclarations: [{ parameters: { required: ["path"] } }] }],
			},
		});
	});
	// senpi#8600: pre-output failures must still be inside the shared retry budget.
	it.each([
		{ name: "empty STOP", first: new Response(emptyStop) },
		{ name: "network failure", first: new TypeError("fetch failed") },
	])("recovers from $name before publishing the answer", async ({ first }) => {
		const fetch = replay(first, new Response(transcript));
		const result = await streamSimple(model, context, { ...auth, fetch, maxRetries: 2 }).result();
		expect(result.stopReason, result.errorMessage).toBe("toolUse");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(result.responseId).toBe("answer-1");
		expect(result.content).toContainEqual(expect.objectContaining({ type: "text", text: "Hello" }));
	});
	it("shares one retry budget across network failures and empty replies with metadata", async () => {
		const metadata = 'data: {"response":{"responseId":"metadata-only"}}\n\n';
		const fetch = replay(new TypeError("fetch failed"), new Response(metadata + emptyStop), new Response(transcript));
		const result = await streamSimple(model, context, { ...auth, fetch, maxRetries: 1 }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/empty/i);
		expect(result.responseId).toBeUndefined();
		expect(fetch).toHaveBeenCalledTimes(2);
	});
	it("preserves a safety refusal even when it has no parts", async () => {
		const fetch = replay(new Response('data: {"response":{"candidates":[{"finishReason":"SAFETY"}]}}\n\n'));
		const result = await streamSimple(model, context, { ...auth, fetch, maxRetries: 2 }).result();
		expect(result.rawStopReason).toBe("SAFETY");
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("falls back on a missing route and emits one start for an empty retry", async () => {
		const fetch = replay(new Response("", { status: 404 }), new Response(""), new Response(transcript));
		const events = [];
		for await (const event of streamSimple({ ...model, id: "gemini-3-flash" }, context, {
			...auth,
			fetch,
			maxRetries: 2,
		}))
			events.push(event.type);
		expect(events.filter((e) => e === "start")).toHaveLength(1);
		expect(events.at(-1)).toBe("done");
		expect(String(fetch.mock.calls[1][0])).toContain("autopush-cloudcode-pa.sandbox.googleapis.com");
		expect(new Headers(fetch.mock.calls[1][1]?.headers).has("anthropic-beta")).toBe(false);
	});
	it.each([
		[quota, "7805000"],
		["Your quota will reset after 2h10m5s", "7805000"],
	])("surfaces long holds without another request (%s)", async (body, ms) => {
		const fetch = replay(new Response(body, { status: 429 }));
		const result = await streamSimple(model, context, {
			...auth,
			fetch,
			maxRetries: 2,
			maxRetryDelayMs: 2000,
		}).result();
		expect(result.errorMessage).toContain("retry-after-ms: " + ms);
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("does not replay partial output or forward credentials to a custom host", async () => {
		const fetch = replay(new Response(transcript.split("\n\n")[0]));
		const result = await streamSimple(model, context, { ...auth, fetch, maxRetries: 3 }).result();
		expect(result.stopReason).toBe("error");
		expect(result.content).toHaveLength(2);
		await streamSimple({ ...model, baseUrl: "https://other.invalid" }, context, { ...auth, fetch }).result();
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});
