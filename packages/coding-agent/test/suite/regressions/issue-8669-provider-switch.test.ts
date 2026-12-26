import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { serializeConversation } from "../../../src/core/compaction/utils.ts";
import { convertToLlm, createCompactionSummaryMessage } from "../../../src/core/messages.ts";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness } from "../harness.ts";

const leak = '[Tool Call: lookup (id: toolu_old)]\nArguments: {"key":"second"}';

// #8669: neither retained text nor a previous summary should teach the next turn the old action syntax.
it("neutralizes old text when summarizing and when resuming the summary without changing user text", () => {
	const saved = fauxAssistantMessage("Inspecting.\n" + leak);
	const summary = createCompactionSummaryMessage("Earlier turn:\n" + leak, 500, "2026-12-14T00:00:00Z");
	const serialized = serializeConversation(convertToLlm([saved]));
	expect(serialized).toContain("Inspecting.");
	expect(serialized).not.toContain("[Tool Call:");
	const resumed = convertToLlm([summary, { role: "user", content: leak, timestamp: 1 }]);
	expect(JSON.stringify(resumed[0])).not.toContain("[Tool Call:");
	expect(resumed[1]?.content).toBe(leak);
	expect(summary.summary).toContain(leak);
});

it("executes a copied call once after a model switch and feeds the real result to the next turn", async () => {
	const executed: string[] = [];
	const h = await createHarness({
		models: [{ id: "claude-opus" }, { id: "gemini-4-neon" }],
		tools: [
			{
				name: "lookup",
				label: "Lookup",
				description: "Look up a key",
				parameters: Type.Object({ key: Type.String() }),
				execute: async (_id, args) => {
					if (typeof args !== "object" || !args || !("key" in args) || typeof args.key !== "string") {
						throw new Error("Expected a lookup key");
					}
					executed.push(args.key);
					return { content: [{ type: "text", text: `result:${args.key}` }], details: {} };
				},
			},
		],
	});
	try {
		const runtime = h.session.modelRuntime;
		h.agent.streamFunction = (model, context, options) => runtime.streamSimple(model, context, options);
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("lookup", { key: "first" }, { id: "toolu_old" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("Ready."),
			fauxAssistantMessage(leak),
			fauxAssistantMessage("Finished."),
		]);
		await h.session.prompt("Look up first");
		expect(executed).toEqual(["first"]);
		registerFallbackModels(h, "other-faux", ["gemini-4-neon"]);
		const target = h.modelRegistry.find("other-faux", "gemini-4-neon");
		if (!target) throw new Error("Missing switch target");
		await h.session.setModel(target);
		await h.session.prompt("Now look up second");
		expect(executed).toEqual(["first", "second"]);
		const last = h.faux.getCallLog().at(-1);
		expect(last?.modelId).toBe(target.id);
		expect(last?.context.messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolCallId: expect.not.stringMatching(/^toolu_old$/),
			content: [{ type: "text", text: "result:second" }],
		});
		expect(JSON.stringify(h.eventsOfType("message_update"))).not.toContain("[Tool Call:");
		h.setResponses([fauxAssistantMessage(leak)]);
		const inactive = await runtime
			.streamSimple(target, {
				messages: [{ role: "user", content: "Continue", timestamp: 0 }],
				tools: h.agent.state.tools,
				activeToolNames: [],
			})
			.result();
		expect(inactive.content).toEqual([{ type: "text", text: leak }]);
	} finally {
		h.cleanup();
	}
});
