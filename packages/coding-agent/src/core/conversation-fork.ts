import { type Agent, type AgentMessage, buildProviderContext, sendableReasoning } from "@earendil-works/pi-agent-core";
import type {
	AnthropicPromptCacheRequest,
	AssistantMessageEventStream,
	Message,
	SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { loopReasoning } from "./prompt-cache-prefix-request.ts";

/** Text to ask, or a function that writes it from the messages as the request carries them. A throw sends nothing. */
export type ConversationForkQuestion = string | ((sent: readonly Message[]) => string);

export interface ConversationForkOptions {
	signal?: AbortSignal;
	/** Cap output and send one attempt for paid background work. */
	maxTokens?: number;
	requireAnthropicPromptCache?: AnthropicPromptCacheRequest;
}

export interface ConversationForkSource {
	readonly agent: Agent;
	readonly sessionId: string;
	readonly systemPrompt: string;
	readonly systemPromptStablePrefix: string | undefined;
	readonly messages: readonly AgentMessage[];
}

/**
 * Send `question` after the conversation through the turn's own stream function, with the prompt, tools and request
 * options `Agent.createLoopConfig()` gives a turn, so the request repeats the turn's cached prefix (senpi#9600).
 */
export async function streamConversationFork(
	source: ConversationForkSource,
	question: ConversationForkQuestion,
	forkOptions?: ConversationForkOptions,
): Promise<AssistantMessageEventStream> {
	const { agent } = source;
	const { signal, maxTokens, requireAnthropicPromptCache } = forkOptions ?? {};
	const { model, tools, declaredTools, reasoningBaseline, thinkingLevel, thinkingSelection } = agent.state;
	// Both Cursor lanes continue a conversation of their own by session id, and neither can fork it.
	if (model.api === "cursor-agent" || model.api === "cursor-cli-oauth")
		throw new Error(`${model.provider} cannot fork its conversation`);
	const context = await buildProviderContext(
		{
			systemPrompt: source.systemPrompt,
			...(source.systemPromptStablePrefix === undefined
				? {}
				: { systemPromptStablePrefix: source.systemPromptStablePrefix }),
			messages: source.messages.slice(),
			tools: tools.slice(),
			...(declaredTools === undefined ? {} : { declaredTools: declaredTools.slice() }),
		},
		{
			convertToLlm: async (messages) => {
				const sent = await agent.convertToLlm(messages);
				const text = typeof question === "string" ? question : question(sent);
				return [...sent, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }];
			},
			model,
		},
		signal,
	);
	const options: SimpleStreamOptions = {
		reasoning: sendableReasoning(model, loopReasoning(reasoningBaseline, thinkingLevel)),
		requireAnthropicPromptCache,
		thinkingSelection,
		thinkingBudgets: agent.thinkingBudgets,
		sessionId: agent.sessionId ?? source.sessionId,
		onPayload: agent.onPayload,
		transport: agent.transport,
		maxRetryDelayMs: agent.maxRetryDelayMs,
		abortServerSideFallback: agent.abortServerSideFallback,
		apiKey: await agent.getApiKey?.(model.provider),
		...(maxTokens === undefined ? {} : { maxTokens, maxRetries: 0 }),
		streamKind: "auxiliary",
		forkSession: true,
		signal,
	};
	signal?.throwIfAborted();
	return await agent.streamFunction(model, context, options);
}
