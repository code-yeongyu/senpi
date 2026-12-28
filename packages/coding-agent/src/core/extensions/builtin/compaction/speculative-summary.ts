import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { beginDeliveryOperation } from "../../../delivery-timing.ts";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Context,
	dropFailedAssistantTurns,
	inferThinkingLevelMap,
	type Message,
	type Model,
	type ProviderHeaders,
	type StreamOptions,
	repairOrphanedToolResults,
	sanitizeAnthropicToolPairs as sanitizeAnthropicPayload,
	type TextContent,
} from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/compat";
import { usesGoogleThinkingLevel } from "@earendil-works/pi-ai/utils/google-thinking-level";
import { estimateContextTokens, estimateTokens } from "../../../compaction/compaction.ts";
import {
	consumeStreamWithIdleTimeout,
	DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS,
	summarizationMaxDurationMs,
} from "../../../compaction/stream-watchdog.ts";
import { compactionImageOptions, convertToLlmForTransport } from "../../../messages.ts";
import { getSessionContextEntryId } from "../../../session-manager.ts";
import { CLAUDE_SDK_OAUTH_API_ID } from "../anthropic-subscription/api-id.ts";
import type { buildPrompt } from "./prompts.ts";
import type { SpeculativeCompactionContext, SpeculativeCompactionSnapshot } from "./speculative.ts";
import { normalizeSummarizationTurnOrder } from "./summarization-turn-order.ts";
import { recordSummaryUsage } from "./summary-usage.ts";

export const SUMMARY_TOKEN_HEADROOM = 32_768;
const SUMMARY_CONTEXT_WINDOW_RESERVE_RATIO = 0.5;
type CompactionProgressCallback = (delta: string) => void;

function summaryMaxTokens(model: Model<any>, contextWindow: number): number {
	const headroom = model.maxTokens > 0 ? Math.min(SUMMARY_TOKEN_HEADROOM, model.maxTokens) : SUMMARY_TOKEN_HEADROOM;
	if (contextWindow > 0) {
		return Math.min(headroom, Math.floor(contextWindow * SUMMARY_CONTEXT_WINDOW_RESERVE_RATIO));
	}
	return headroom;
}

// Numeric adapters share the ceiling with visible text. Keep at least half
// for the answer and never spend more than the usual low effort allowance.
// Level-only APIs (Responses, Gemini 3+, adaptive Claude) cannot enforce a
// token split. Use their off setting or the lowest legal level instead.
function summaryThinkingOptions(model: Model<Api>, maxTokens: number): Record<string, unknown> {
	if (!model.reasoning) return {};
	const cap = Math.min(2048, Math.floor(maxTokens / 2));
	const thinkingBudgets = { minimal: Math.min(1024, cap), low: cap, medium: cap, high: cap, max: cap };
	switch (model.api) {
		case "google-generative-ai":
		case "google-vertex":
			if (!usesGoogleThinkingLevel(model)) return { thinking: { enabled: true, budgetTokens: cap } };
			return {
				thinking: { enabled: true, level: model.thinkingLevelMap?.minimal === "minimal" ? "MINIMAL" : "LOW" },
			};
		case "google-interactions":
			return { thinkingLevel: model.thinkingLevelMap?.minimal === "minimal" ? "minimal" : "low" };
		case CLAUDE_SDK_OAUTH_API_ID:
			return { reasoning: "low", thinkingBudgets };
		case "pi-messages":
			return { reasoning: "low" };
		case "openai-completions":
			return { preferDisabledThinking: true, thinkingBudgets };
		case "mistral-conversations":
			return model.thinkingLevelMap ? { reasoningEffort: model.thinkingLevelMap.off ?? "low" } : {};
		default:
			return { thinkingBudgets };
	}
}

// The empty-stop retry can drop an effort pin or the Anthropic disabled
// marker. Numeric limits and Completions switches survive every attempt.
function summarizationReasoningOptions(model: Model<any>): Record<string, unknown> {
	if (!model.reasoning) return {};
	if (model.api === "anthropic-messages") return { thinkingEnabled: false };
	const levels = inferThinkingLevelMap(model);
	const reasoningEffort =
		typeof levels?.minimal === "string"
			? "minimal"
			: (["low", "medium", "high"] as const).find((level) => levels?.[level] !== null);
	switch (model.api) {
		case "openai-responses":
		case "openai-codex-responses":
		case "azure-openai-responses":
			// With no effort pin the Responses adapters emit the model's off
			// value (normally "none"). Some models explicitly disallow it.
			if (levels?.off !== null && model.provider !== "github-copilot") return { reasoningSummary: null };
			return reasoningEffort ? { reasoningEffort, reasoningSummary: null } : {};
		case "openai-completions":
			return reasoningEffort ? { reasoningEffort } : {};
		default:
			return {};
	}
}

export function hasSummarizationReasoningOverride(model: Model<any>): boolean {
	const options = summarizationReasoningOptions(model);
	return "reasoningEffort" in options || "thinkingEnabled" in options;
}

/**
 * Estimated input of the request {@link generateSummaryMessage} sends for `messages`, which sizes its
 * wall-clock budget. The request carries the agent's system prompt and the transcript as
 * native messages with their replayed reasoning, so the transcript's own chars/4 estimate sees only part of
 * it: on large OpenAI sessions it measured a third of the provider-reported context, which kept the
 * size-adaptive budget on its 120s floor. The last provider-reported usage inside the transcript already
 * counts that whole prefix (system prompt, tools and opaque reasoning included); what follows it is
 * estimated, plus the schemas of tools a later tool result activated (`addedToolNames`), which that usage
 * never billed. `sourceMessages` is the transcript before pruning, input bounding or an overflow shrink cut
 * it: the usage measured that transcript, so the estimated size of what was cut before it is subtracted.
 * Without usage, or when the usage predates the branch's latest compaction or context edit (a message kept
 * through an earlier compaction), the request is estimated whole, system prompt and tools included.
 */
export function estimateSummaryRequestTokens(
	snapshot: Pick<SpeculativeCompactionSnapshot, "systemPrompt" | "tools" | "branchEntries"> & { model: { api: Api } },
	messages: AgentMessage[],
	prompt: ReturnType<typeof buildPrompt>,
	sourceMessages: readonly AgentMessage[] = messages,
): number {
	const instruction: AgentMessage = { role: "user", content: [{ type: "text", text: prompt.user }], timestamp: 0 };
	const request = [...messages, instruction];
	const schemas = summaryReplayTools(snapshot, messages);
	const estimate = estimateContextTokens(request);
	const usageIndex = estimate.lastUsageIndex;
	const usageMessage = usageIndex === null ? undefined : request[usageIndex];
	const sourceUsageIndex = usageMessage ? sourceMessages.indexOf(usageMessage) : -1;
	if (
		usageIndex !== null &&
		usageMessage &&
		sourceUsageIndex >= 0 &&
		isUsageCurrent(usageMessage, snapshot.branchEntries)
	) {
		const cutTokens =
			sumEstimatedTokens(sourceMessages.slice(0, sourceUsageIndex + 1)) -
			sumEstimatedTokens(request.slice(0, usageIndex + 1));
		return (
			Math.max(0, estimate.usageTokens - Math.max(0, cutTokens)) +
			estimate.trailingTokens +
			estimateActivatedToolsTokens(schemas, request.slice(usageIndex + 1))
		);
	}
	const systemPrompt = snapshot.systemPrompt ?? prompt.system;
	const tools = schemas?.length ? JSON.stringify(schemas) : "";
	return sumEstimatedTokens(dropFailedAssistantTurns(request)) + Math.ceil((systemPrompt.length + tools.length) / 4);
}

/**
 * Usage captured before the branch's latest compaction or context edit measured a context that no longer
 * exists (the same provenance rule as the session's pre-prompt estimate). Without branch entries there is
 * nothing that could have invalidated it.
 */
function isUsageCurrent(
	usageMessage: AgentMessage,
	branchEntries: SpeculativeCompactionSnapshot["branchEntries"],
): boolean {
	if (!branchEntries) return true;
	const usageEntryId = getSessionContextEntryId(usageMessage);
	for (let i = branchEntries.length - 1; i >= 0; i--) {
		const entry = branchEntries[i];
		if (usageEntryId !== undefined && entry.id === usageEntryId) return true;
		if (entry.type === "compaction" || entry.type === "context_edit") return false;
	}
	return true;
}

function sumEstimatedTokens(messages: readonly AgentMessage[]): number {
	return messages.reduce((total, message) => total + estimateTokens(message), 0);
}

/** Schemas of tools first activated by a tool result after the usage (`addedToolNames`), as pi-ai counts them. */
function estimateActivatedToolsTokens(
	tools: SpeculativeCompactionSnapshot["tools"],
	afterUsage: readonly AgentMessage[],
): number {
	const added = new Set(
		afterUsage.flatMap((message) => (message.role === "toolResult" ? (message.addedToolNames ?? []) : [])),
	);
	const activated = added.size > 0 ? (tools ?? []).filter((tool) => added.has(tool.name)) : [];
	return activated.length > 0 ? Math.ceil(JSON.stringify(activated).length / 4) : 0;
}

export function getSummaryText(message: Message): string {
	const content = Array.isArray(message.content)
		? message.content
		: [{ type: "text" as const, text: message.content }];
	return content
		.filter((content): content is TextContent => content.type === "text")
		.map((content) => content.text)
		.join("\n")
		.trim();
}

export function isAssistantMessage(message: Message): message is AssistantMessage {
	return message.role === "assistant" && "stopReason" in message;
}

/**
 * Providers registered through `pi.registerProvider()` (anthropic-subscription, Kiro, any
 * extension provider) exist only in Senpi's ModelRuntime, never in compat's builtin
 * api-registry, which rejects their api id outright. Dispatch through the runtime
 * whenever it is reachable and keep compat for contexts constructed without a registry.
 */
function summarizationStream(
	context: SpeculativeCompactionContext,
	model: Model<any>,
	requestContext: Context,
	options: StreamOptions & Record<string, unknown>,
): AssistantMessageEventStream {
	const runtime = context.modelRegistry?.modelRuntime;
	const scoped = { ...options, cwd: context.cwd };
	return runtime ? runtime.stream(model, requestContext, scoped) : stream(model, requestContext, scoped);
}

// Keep only schemas needed to replay Anthropic tool_use blocks. New
// calls are forbidden even when the history requires those declarations.
function summaryReplayTools(
	snapshot: Pick<SpeculativeCompactionSnapshot, "tools"> & { model: { api: Api } },
	messages: readonly AgentMessage[],
) {
	if (snapshot.model.api !== "anthropic-messages" || !snapshot.tools?.length) return undefined;
	const names = new Set(messages.flatMap((message) => (message.role === "toolResult" ? [message.toolName] : [])));
	return snapshot.tools.filter((tool) => names.has(tool.name));
}

// System messages can redeclare tools even when Context.tools is absent.
function withoutToolDeclarations(message: Message): Message {
	if (message.role !== "system") return message;
	const { toolsAdded: _added, toolsRemoved: _removed, ...rest } = message;
	return rest;
}

function carriesImage(message: Message): boolean {
	return Array.isArray(message.content) && message.content.some((block) => block.type === "image");
}

export async function generateSummaryMessage(options: {
	context: SpeculativeCompactionContext;
	/** Skip the model's reasoning override (effort pin, or `thinkingEnabled: false` on Anthropic); retry path for relays that return empty text when it is pinned. */
	omitReasoningOptions?: boolean;
	/** Resolved per-attempt duration budget; falls back to the size-adaptive default. */
	maxDurationMs?: number;
	messages: AgentMessage[];
	/** Leave every picture out; for the attempts after a request the provider refused as too large. */
	withoutImages?: boolean;
	/** Called when the request about to be sent carries pictures. */
	onImagesSent?: () => void;
	onProgress?: CompactionProgressCallback;
	prompt: ReturnType<typeof buildPrompt>;
	signal?: AbortSignal;
	snapshot: SpeculativeCompactionSnapshot;
	auth: {
		apiKey?: string;
		headers?: ProviderHeaders;
		extraBody?: Record<string, unknown>;
	};
}): Promise<Message | undefined> {
	// Send the conversation as native LLM messages with the summarization
	// instruction as a trailing user message, mirroring normal agent traffic.
	// A single serialized `<conversation>` text dump of a large session is
	// deterministically refused by Anthropic's anti-distillation classifier
	// ("reverse engineering or duplicating model outputs"), while the same
	// content as native blocks with the agent's system prompt and tools passes.
	// Request-local controller: the idle watchdog must be able to tear down a
	// stalled summarization request without aborting the caller's own signal.
	const requestController = new AbortController();
	const onCallerAbort = () => requestController.abort(options.signal?.reason);
	if (options.signal) {
		if (options.signal.aborted) onCallerAbort();
		else options.signal.addEventListener("abort", onCallerAbort, { once: true });
	}
	const finish = beginDeliveryOperation("summary_extension");
	try {
		const requestMessages: AgentMessage[] = [
			...options.messages,
			{
				role: "user",
				content: [{ type: "text", text: options.prompt.user }],
				timestamp: Date.now(),
			},
		];
		const maxDurationMs =
			options.maxDurationMs ??
			summarizationMaxDurationMs(estimateSummaryRequestTokens(options.snapshot, options.messages, options.prompt));
		const providerRequest = await options.context.prepareProviderRequest?.(requestMessages);
		const { model } = options.snapshot;
		const maxTokens = summaryMaxTokens(model, options.snapshot.contextWindow);
		const messages = repairOrphanedToolResults(
			normalizeSummarizationTurnOrder(
				convertToLlmForTransport(
					providerRequest?.messages ?? requestMessages,
					compactionImageOptions(options.context.getImageSettings?.(), options.withoutImages ?? false),
				),
			),
		);
		if (model.input.includes("image") && messages.some(carriesImage)) options.onImagesSent?.();
		const replayTools = summaryReplayTools(options.snapshot, messages);
		const requestContext = {
			systemPrompt: options.snapshot.systemPrompt ?? options.prompt.system,
			...(options.snapshot.systemPrompt !== undefined && options.snapshot.systemPromptStablePrefix !== undefined
				? { systemPromptStablePrefix: options.snapshot.systemPromptStablePrefix }
				: {}),
			messages: messages.map(withoutToolDeclarations),
			...(replayTools?.length ? { tools: replayTools } : {}),
		};
		const headers = providerRequest
			? await providerRequest.transformHeaders(options.auth.headers ?? {})
			: options.auth.headers;
		const sessionId = options.context.sessionManager?.getSessionId();
		const responseStream = summarizationStream(options.context, model, requestContext, {
			...(sessionId !== undefined ? { sessionId } : {}),
			apiKey: options.auth.apiKey,
			headers,
			extraBody: options.auth.extraBody,
			onPayload: async (payload, model) => {
				const sanitized = model.api === "anthropic-messages" ? sanitizeAnthropicPayload(payload) : payload;
				return providerRequest ? await providerRequest.transformPayload(sanitized, model) : sanitized;
			},
			maxTokens,
			...summaryThinkingOptions(model, maxTokens),
			signal: requestController.signal,
			...(options.omitReasoningOptions ? {} : summarizationReasoningOptions(model)),
			...(replayTools?.length || model.api === CLAUDE_SDK_OAUTH_API_ID ? { toolChoice: "none" as const } : {}),
			...(model.api === "openai-completions" ? { omitEmptyTools: true } : {}),
		});
		void responseStream.result().then(
			(message) => recordSummaryUsage(options.context, model, message.usage),
			() => {},
		);
		// Settlement rides inside the watchdog: a provider whose iterator ends
		// without a terminal event used to park here with every timer cleared.
		return await consumeStreamWithIdleTimeout(responseStream, {
			idleTimeoutMs: DEFAULT_SUMMARIZATION_IDLE_TIMEOUT_MS,
			maxDurationMs,
			abort: () => requestController.abort(),
			signal: options.signal,
			onEvent: (event) => {
				if (event.type === "text_delta" && event.delta) {
					options.onProgress?.(event.delta);
				}
			},
			settle: async (): Promise<Message | undefined> => await responseStream.result(),
		});
	} finally {
		finish?.();
		if (options.signal) options.signal.removeEventListener("abort", onCallerAbort);
	}
}
