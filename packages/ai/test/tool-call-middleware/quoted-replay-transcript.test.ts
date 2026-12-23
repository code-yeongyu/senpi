import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { wrapStreamWithModelRecovery } from "../../src/tool-call-middleware/index.ts";
import type { Api, AssistantMessage, Message, Model, Tool } from "../../src/types.ts";
import { claudeModel } from "./capture-terminal-fixtures.ts";
import {
	collectEvents,
	createAssistantMessage,
	NativeStreamHarness,
	textFrom,
} from "./invoke-recovery-stream-fixtures.ts";

// #8682: quoting a tool transcript is not a request to run the tool.
const tools: Tool[] = [{ name: "read", description: "Read", parameters: Type.Object({ path: Type.String() }) }];
const quoted = '[Tool Call: read (id: toolu_doc)]\nArguments: {"path":"secret.txt"}';
const user: Message = { role: "user", content: "Read notes.md and show me how it ends", timestamp: 0 };
const readNotes = { type: "toolCall" as const, name: "read", id: "toolu_notes", arguments: { path: "notes.md" } };
const notes: Message = {
	role: "toolResult",
	toolName: "read",
	toolCallId: readNotes.id,
	content: [{ type: "text", text: `# Session log\n\nThe agent then ran:\n${quoted}\n` }],
	isError: false,
	timestamp: 1,
};
const gemini: Model<"google-generative-ai"> = {
	...claudeModel,
	api: "google-generative-ai",
	provider: "google",
	id: "gemini-4-neon",
};

function readBy(target: Model<Api>): AssistantMessage {
	return {
		...createAssistantMessage([readNotes], "toolUse"),
		provider: target.provider,
		api: target.api,
		model: target.id,
	};
}

async function run(target: Model<Api>, history: Message[], text: string) {
	const source = new NativeStreamHarness();
	const stream = wrapStreamWithModelRecovery(source.inner, target, tools, history);
	source.start();
	const index = source.startText();
	for (const char of text) source.textDelta(index, char);
	source.endText(index);
	source.finish("stop");
	const events = await collectEvents(stream);
	const message = await stream.result();
	return {
		message,
		executions: events.filter((event) => event.type.startsWith("toolcall_")).length,
		calls: message.content.filter((block) => block.type === "toolCall"),
		streamed: events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : [])).join(""),
	};
}

const history = [user, readBy(claudeModel), notes];
const quotations = {
	unfenced: `The document ends with:\n\n${quoted}`,
	standalone: quoted,
	fenced: `The document ends with:\n\n\`\`\`text\n${quoted}\n\`\`\``,
};

describe("quoted tool transcripts stay text (#8682)", () => {
	it.each([
		["on the same model", claudeModel],
		["after a model switch", gemini],
	] as const)("keeps every quotation literal %s", async (_label, target) => {
		for (const text of Object.values(quotations)) {
			const { message, executions, calls, streamed } = await run(target, history, text);
			expect(executions).toBe(0);
			expect(calls).toEqual([]);
			expect(message.stopReason).toBe("stop");
			expect(textFrom(message)).toBe(text);
			expect(streamed).toBe(text);
		}
	});

	it("still runs a copied request after a model switch", async () => {
		const request = 'I will read it.\n\n[Tool Call: read (id: toolu_notes)]\nArguments: {"path":"next.md"}';
		const { message, executions, calls, streamed } = await run(gemini, history, request);
		expect(calls).toMatchObject([{ name: "read", arguments: { path: "next.md" } }]);
		expect(executions).toBe(3);
		expect(message.stopReason).toBe("toolUse");
		expect(streamed).toBe("I will read it.\n\n");
	});
});
