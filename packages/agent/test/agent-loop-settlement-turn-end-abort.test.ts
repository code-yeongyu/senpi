import {
	type AssistantMessage,
	type AssistantMessageEvent,
	EventStream,
	type Message,
	type Model,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../src/index.ts";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage, AgentTool } from "../src/types.ts";

class MockAssistantStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") return event.message;
				if (event.type === "error") return event.error;
				throw new Error("Unexpected event type");
			},
		);
	}
}

const emptyUsage: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const protectedModel: Model<"openai-responses"> = {
	id: "mistral-large-4-0",
	name: "Mistral Large 4.0",
	api: "openai-responses",
	provider: "mistral-sub",
	baseUrl: "http://localhost",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};

function isLlmMessage(message: AgentMessage): message is Message {
	return (
		message.role === "system" ||
		message.role === "user" ||
		message.role === "assistant" ||
		message.role === "toolResult"
	);
}

describe("runAgentLoop protected settlement turn_end abort (#8195)", () => {
	it("commits one aborted terminal before agent_end when cancelled from the turn_end event sink", async () => {
		const echoTool: AgentTool = {
			name: "echo",
			label: "Echo",
			description: "Echo a value",
			parameters: Type.Object({ value: Type.String() }),
			execute: async (_id, params) => {
				const value =
					typeof params === "object" && params !== null && "value" in params && typeof params.value === "string"
						? params.value
						: "";
				return { content: [{ type: "text", text: value }], details: undefined };
			},
		};

		const committed: (AssistantMessage | ToolResultMessage)[] = [];
		let activeAction: AssistantMessage | undefined;
		let committedTerminal: AssistantMessage | undefined;

		const settlement: NonNullable<AgentLoopConfig["assistantSettlement"]> = {
			protects: (provider) => provider === "mistral-sub",
			admit: () => {},
			commit: async (message, signal) => {
				const settled: AssistantMessage = signal?.aborted
					? {
							...message,
							content: [],
							stopReason: "aborted",
							errorMessage: "senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/cancelled",
							failureSource: "local",
						}
					: message;
				committed.push(settled);
				if (settled.stopReason === "toolUse") {
					activeAction = settled;
				} else {
					activeAction = undefined;
					committedTerminal = settled;
				}
				return settled;
			},
			takeAction: (message) => {
				if (activeAction !== message) throw new Error("missing active action receipt");
				return structuredClone(message);
			},
			protectsResult: (message) => activeAction !== undefined && message.role === "toolResult",
			commitResult: async (message) => {
				committed.push(message);
			},
			completeBatch: async (turn, ending, signal) => {
				if (committedTerminal !== undefined) return undefined;
				if (signal?.aborted) {
					return {
						role: "assistant",
						api: turn.message.api,
						provider: turn.message.provider,
						model: turn.message.model,
						content: [],
						usage: structuredClone(emptyUsage),
						stopReason: "aborted",
						errorMessage: "senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/cancelled",
						failureSource: "local",
						timestamp: Date.now(),
					};
				}
				if (ending) {
					return {
						role: "assistant",
						api: turn.message.api,
						provider: turn.message.provider,
						model: turn.message.model,
						content: [],
						usage: structuredClone(emptyUsage),
						stopReason: "error",
						errorMessage: "senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/host_batch_without_answer",
						failureSource: "local",
						timestamp: Date.now(),
					};
				}
				return undefined;
			},
		};

		let streamCalls = 0;
		const streamFn: Parameters<typeof runAgentLoop>[5] = () => {
			streamCalls += 1;
			if (streamCalls > 1) throw new Error("unexpected provider call after turn_end abort");
			const stream = new MockAssistantStream();
			const action: AssistantMessage = {
				role: "assistant",
				api: protectedModel.api,
				provider: protectedModel.provider,
				model: protectedModel.id,
				content: [{ type: "toolCall", id: "call-1", name: "echo", arguments: { value: "fixture-ok" } }],
				usage: structuredClone(emptyUsage),
				stopReason: "toolUse",
				timestamp: 10,
			};
			queueMicrotask(() => {
				stream.push({ type: "start", partial: { ...action, content: [] } });
				stream.push({ type: "done", reason: "toolUse", message: action });
			});
			return stream;
		};

		const controller = new AbortController();
		const events: AgentEvent[] = [];
		let abortedAtTurnEnd = false;
		const prompt: UserMessage = { role: "user", content: "Run echo", timestamp: 1 };
		const context: AgentContext = { systemPrompt: "", messages: [], tools: [echoTool] };
		const config: AgentLoopConfig = {
			model: protectedModel,
			convertToLlm: (messages) => messages.filter(isLlmMessage),
			assistantSettlement: settlement,
		};

		const messages = await runAgentLoop(
			[prompt],
			context,
			config,
			async (event) => {
				events.push(event);
				if (event.type === "turn_end" && event.toolResults.length > 0 && !abortedAtTurnEnd) {
					abortedAtTurnEnd = true;
					controller.abort();
				}
			},
			controller.signal,
			streamFn,
		);

		expect(abortedAtTurnEnd).toBe(true);
		expect(streamCalls).toBe(1);
		expect(committedTerminal).toMatchObject({
			role: "assistant",
			stopReason: "aborted",
			failureSource: "local",
			errorMessage: "senpi:no-turn-retry:MISTRAL_SUB_SETTLEMENT/cancelled",
		});
		expect(committed.map((entry) => (entry.role === "assistant" ? entry.stopReason : entry.role))).toEqual([
			"toolUse",
			"toolResult",
			"aborted",
		]);
		expect(messages.map((entry) => (entry.role === "assistant" ? entry.stopReason : entry.role))).toEqual([
			"user",
			"toolUse",
			"toolResult",
			"aborted",
		]);
		const terminalTurnEndIndex = events.findIndex(
			(event) =>
				event.type === "turn_end" && event.message.role === "assistant" && event.message.stopReason === "aborted",
		);
		const agentEndIndex = events.findIndex((event) => event.type === "agent_end");
		expect(terminalTurnEndIndex).toBeGreaterThan(-1);
		expect(terminalTurnEndIndex).toBeLessThan(agentEndIndex);
		expect(events[agentEndIndex]).toMatchObject({
			type: "agent_end",
			messages: expect.arrayContaining([committedTerminal]),
		});
	});
});
