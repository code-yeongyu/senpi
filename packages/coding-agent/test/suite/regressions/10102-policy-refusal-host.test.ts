import { expect, it } from "vitest";
import { startWorkerHost } from "../rpc-worker-host-support.ts";

// senpi#10102. The CLI host must expose actionable status as well as the live transcript notice.
const faux = new URL("../../../../ai/dist/providers/faux.js", import.meta.url).href;
const extension = `import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(faux)};
export default function register(api) {
  const f = fauxProvider({ api: "refusal-test", provider: "refusal-test" });
  const refusal = fauxAssistantMessage("", {
    stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Provider policy"
  });
  f.setResponses([
    fauxAssistantMessage(fauxToolCall("inspect_fixture", {}), { stopReason: "toolUse" }),
    ctx => ctx.messages.some(m => m.role === "toolResult" && m.content[0]?.text === "fixture-marker")
      ? refusal : fauxAssistantMessage("missing result"),
    ctx => JSON.stringify(ctx.messages).includes("fixture-marker") || !JSON.stringify(ctx.messages).includes("check fixture")
      || !ctx.messages.some(m => m.role === "toolResult" && m.content[0]?.text.startsWith("The tool ran."))
      ? fauxAssistantMessage("wrong continuation") : refusal,
  ]);
  api.registerProvider(f.provider);
  api.registerTool({
    name: "inspect_fixture", label: "Inspect", description: "Read fixture", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "fixture-marker" }], details: {} }),
  });
}`;

it("continues after a refused tool result and reports a second refusal through the real RPC host", async () => {
	const host = await startWorkerHost(extension, { node: true, sessionRuntime: "in-process", waitForReady: true });
	try {
		const opened = await host.request({ type: "open_session", provider: "refusal-test", modelId: "faux-1" });
		const sessionId = opened.data?.sessionId;
		if (!sessionId) throw new Error("Session did not open");
		const [, response] = await Promise.all([
			host.wait((event) => event.type === "agent_settled" && event.sessionId === sessionId),
			host.request({ type: "prompt", sessionId, message: "check fixture" }),
		]);
		expect(response.success).toBe(true);
		const state = await host.request({ type: "get_state", sessionId });
		expect(state.data).toMatchObject({
			blockedByHistory: { refusals: 2, action: expect.stringContaining("retry.fallbackChains") },
			quiescence: { reason: "blocked", blockers: expect.arrayContaining(["blocked_by_history"]) },
		});
		const notices = host.records.flatMap(({ type, message }) =>
			type === "message_start" &&
			typeof message === "object" &&
			message.customType === "policy-refusal" &&
			message.display === true
				? [message.content]
				: [],
		);
		expect(notices).toEqual([
			expect.stringMatching(/tool result.*inspect_fixture/i),
			expect.stringMatching(/No new input was removed.*blocked.*retry\.fallbackChains/i),
		]);
	} finally {
		await host.dispose();
	}
});

// senpi#10102. Keep the tool exchange across an extension compaction, as in a long-running session.
it("replaces a refused summary and finishes the interrupted tool loop through the RPC host", async () => {
	const script = `import { fauxAssistantMessage, fauxProvider, fauxToolCall } from ${JSON.stringify(faux)};
export default function register(api) {
  const f = fauxProvider({ api: "summary-test", provider: "summary-test" });
  const classify = ctx => JSON.stringify(ctx.messages).includes("summary-marker")
    ? fauxAssistantMessage("", { stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Provider policy" })
    : fauxAssistantMessage(JSON.stringify(ctx.messages).includes("check fixture") && ctx.messages.some(m => m.role === "toolResult" && m.content[0]?.text.startsWith("The tool ran."))
      ? "finished with receipt" : "missing receipt");
  f.setResponses([fauxAssistantMessage(fauxToolCall("inspect_fixture", {}), { stopReason: "toolUse" }), classify, classify, classify]);
  api.registerProvider(f.provider);
  api.registerTool({
    name: "inspect_fixture", label: "Inspect", description: "Read fixture", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "fixture output" }], details: {} }),
  });
  api.on("turn_end", event => {
    if (event.toolResults.length) return {
      entries: [{ type: "compaction", summary: "summary-marker", firstKeptEntryId: event.messageEntryId }]
    };
  });
}`;
	const host = await startWorkerHost(script, { node: true, sessionRuntime: "in-process", waitForReady: true });
	try {
		const opened = await host.request({ type: "open_session", provider: "summary-test", modelId: "faux-1" });
		const sessionId = opened.data?.sessionId;
		if (!sessionId) throw new Error("Session did not open");
		await Promise.all([
			host.wait((event) => event.type === "agent_settled" && event.sessionId === sessionId),
			host.request({ type: "prompt", sessionId, message: "check fixture" }),
		]);
		const state = await host.request({ type: "get_state", sessionId });
		expect(state.data?.blockedByHistory).toBeUndefined();
		const messages = host.records.filter((record) => record.type === "message_end").map((record) => record.message);
		expect(host.records.filter((event) => event.type === "tool_execution_end")).toHaveLength(1);
		expect(messages.filter((message) => typeof message === "object" && message.role === "assistant")).toHaveLength(4);
		expect(JSON.stringify(messages)).toContain("without a model");
		expect(JSON.stringify(messages)).toContain("finished with receipt");
	} finally {
		await host.dispose();
	}
});
