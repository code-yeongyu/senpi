import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { registerFallbackModels } from "../fallback-provider-fixture.ts";
import { createHarness } from "../harness.ts";

const quoted = '[Tool Call: read (id: toolu_doc)]\nArguments: {"path":"secret.txt"}';
const document = `# Session log\n\nThe agent then ran:\n${quoted}\n`;

// #8682: a quoted transcript stays text on every model; only a request the model was not shown runs.
it("never executes a quoted transcript, fenced or not, and still runs a copied request after a switch", async () => {
	const executed: string[] = [];
	const h = await createHarness({
		models: [{ id: "claude-opus" }, { id: "gemini-4-neon" }],
		tools: [
			{
				name: "read",
				label: "Read",
				description: "Read a file",
				parameters: Type.Object({ path: Type.String() }),
				execute: async (_id, args) => {
					if (typeof args !== "object" || !args || !("path" in args) || typeof args.path !== "string") {
						throw new Error("Expected a path");
					}
					executed.push(args.path);
					return { content: [{ type: "text", text: args.path === "notes.md" ? document : "next" }], details: {} };
				},
			},
		],
	});
	try {
		const runtime = h.session.modelRuntime;
		h.agent.streamFunction = (model, context, options) => runtime.streamSimple(model, context, options);
		const unfenced = `The document ends with:\n\n${quoted}`;
		const fenced = `The document ends with:\n\n\`\`\`text\n${quoted}\n\`\`\``;
		h.setResponses([
			fauxAssistantMessage(fauxToolCall("read", { path: "notes.md" }, { id: "toolu_notes" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(unfenced),
			fauxAssistantMessage(quoted),
		]);
		await h.session.prompt("Read notes.md and show me how it ends");
		await h.session.prompt("Only the last lines, please");
		expect(executed).toEqual(["notes.md"]);

		registerFallbackModels(h, "other-faux", ["gemini-4-neon"]);
		const target = h.modelRegistry.find("other-faux", "gemini-4-neon");
		if (!target) throw new Error("Missing switch target");
		await h.session.setModel(target);
		h.setResponses([
			fauxAssistantMessage(unfenced),
			fauxAssistantMessage(fenced),
			fauxAssistantMessage('[Tool Call: read (id: toolu_notes)]\nArguments: {"path":"next.md"}'),
			fauxAssistantMessage("Done."),
		]);
		await h.session.prompt("Quote it again");
		await h.session.prompt("In a code block");
		expect(executed).toEqual(["notes.md"]);
		expect(h.eventsOfType("tool_execution_start")).toHaveLength(1);
		const shown = JSON.stringify(h.eventsOfType("message_update"));
		expect(shown).toContain("The document ends with:");
		expect(shown).toContain("[Tool Call: read (id: toolu_doc)]");

		await h.session.prompt("Now read next.md");
		expect(executed).toEqual(["notes.md", "next.md"]);
	} finally {
		h.cleanup();
	}
});
