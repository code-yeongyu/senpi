import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../../src/core/compaction/index.ts";
import { estimateTotalTokens } from "../../src/core/compaction/overflow-retry.ts";
import { buildCompactionContext } from "../../src/core/extensions/builtin/compaction/context-pipeline.ts";
import { createEmergencyPruneLatch } from "../../src/core/extensions/builtin/compaction/emergency-prune.ts";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { admitContextToolResults } from "../../src/core/extensions/builtin/compaction/orchestration.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { observeKeptFacts } from "../../src/core/message-facts.ts";

// senpi#9703: an estimate is a fact about a message, so an unchanged message is read once, not on every request.

observeKeptFacts(undefined);

const WINDOW = 1_000_000;
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** Text fields that count how often anything reads them. */
class CountedText {
	reads = 0;

	text(text: string): string {
		this.reads++;
		return text;
	}

	on<T extends object>(target: T, key: keyof T & string, text: string): T {
		Object.defineProperty(target, key, { enumerable: true, configurable: true, get: () => this.text(text) });
		return target;
	}
}

function toolCallTurn(id: string, counted: CountedText): AssistantMessage {
	return fauxAssistantMessage(
		[
			counted.on({ type: "thinking", thinking: "" }, "thinking", "weighing the options ".repeat(40)),
			fauxToolCall("write", counted.on({ body: "" }, "body", "한글 body ".repeat(40)), { id }),
		],
		{ stopReason: "toolUse", timestamp: 2 },
	);
}

function toolResult(id: string, counted: CountedText): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "write",
		content: [
			counted.on({ type: "text", text: "" }, "text", "written ".repeat(200)),
			counted.on({ type: "image", data: "", mimeType: "image/png" }, "data", "iVBORw0K"),
		],
		isError: false,
		timestamp: 3,
	};
}

function everyKindOfMessage(counted: CountedText): AgentMessage[] {
	return [
		{ role: "user", content: [counted.on({ type: "text", text: "" }, "text", "하나 둘 셋")], timestamp: 1 },
		toolCallTurn("call-1", counted),
		toolResult("call-1", counted),
		counted.on(
			{ role: "custom", customType: "note", content: "", display: true, timestamp: 4 } satisfies AgentMessage,
			"content",
			"a note",
		),
		counted.on(
			{ role: "branchSummary", summary: "", fromId: null, timestamp: 5 } satisfies AgentMessage,
			"summary",
			"another branch",
		),
	];
}

describe("message token facts (senpi#9703)", () => {
	it("reads no text when the total of an unchanged list is asked again", () => {
		const counted = new CountedText();
		const messages = everyKindOfMessage(counted);
		const total = estimateTotalTokens(messages);
		const base = messages.map((message) => estimateTokens(message));
		expect(counted.reads).toBeGreaterThan(0);

		counted.reads = 0;

		expect(estimateTotalTokens(messages)).toBe(total);
		expect(estimateTotalTokens([...messages])).toBe(total);
		expect(messages.map((message) => estimateTokens(message))).toEqual(base);
		expect(counted.reads).toBe(0);
	});

	it("never reads an image payload, not even for the first estimate", () => {
		const counted = new CountedText();
		const image = counted.on({ type: "image" as const, data: "", mimeType: "image/png" }, "data", "iVBORw0K");
		const message: AgentMessage = { role: "user", content: [image], timestamp: 1 };

		expect(estimateTokens(message)).toBe(1200);
		expect(estimateTotalTokens([message])).toBe(1200);
		expect(counted.reads).toBe(0);
	});

	it("builds the next request without reading the reasoning and tool arguments it has already priced", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const counted = new CountedText();
		const messages: AgentMessage[] = [{ role: "user", content: "go", timestamp: 1 }];
		for (let turn = 0; turn < 5; turn++) {
			messages.push(toolCallTurn(`call-${turn}`, counted), toolResult(`call-${turn}`, new CountedText()));
		}
		const request = () =>
			buildCompactionContext({
				event: { type: "context", messages },
				ctx: harness.getExtensionRunner().createContext(),
				contextWindow: WINDOW,
				promptContextWindow: WINDOW,
				toolAdmissionEnabled: true,
				breakerFallback: false,
				laneOwnsCompaction: false,
				emergencyPruneLatch: createEmergencyPruneLatch(),
			});
		const first = request();
		expect(counted.reads).toBeGreaterThan(0);

		counted.reads = 0;

		const second = request();
		const reads = counted.reads;

		expect(reads).toBe(0);
		expect(second).toEqual(first);
	});

	it("admits an unchanged tool result without reading its text again", () => {
		const counted = new CountedText();
		const messages: AgentMessage[] = [toolResult("call-1", counted)];
		expect(admitContextToolResults(messages, WINDOW, true)).toEqual(messages);
		expect(counted.reads).toBeGreaterThan(0);

		counted.reads = 0;
		const [admitted] = admitContextToolResults(messages, WINDOW, true);

		expect(counted.reads).toBe(0);
		expect(admitted).toBe(messages[0]);
	});

	it("prices the system prompt and the tool list once while both stay the same", async () => {
		const counted = new CountedText();
		const path = Type.String();
		Object.defineProperty(path, "description", {
			enumerable: true,
			get: () => counted.text("where to write ".repeat(50)),
		});
		const parameters = Type.Object({ path });
		const harness = await createHarness({
			tools: [
				{
					name: "write_file",
					label: "write_file",
					description: "Writes a file",
					parameters,
					execute: async () => ({ content: [], details: {} }),
				},
			],
			settings: { compaction: { enabled: true, speculativeEnabled: false, idleCompactionEnabled: false } },
			extensionFactories: [compactionExtension],
		});
		harnesses.push(harness);
		const messages: AgentMessage[] = [{ role: "user", content: "go", timestamp: 1 }];
		await harness.getExtensionRunner().emitContext(messages);
		expect(counted.reads).toBeGreaterThan(0);

		counted.reads = 0;
		await harness.getExtensionRunner().emitContext(messages);

		expect(counted.reads).toBe(0);
	});
});
