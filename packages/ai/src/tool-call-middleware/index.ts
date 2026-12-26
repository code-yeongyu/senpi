import { requiresThoughtSignatureReplay } from "../google-thinking-generation.ts";
import type { Api, AssistantMessageEventStream, Message, Model, OpenAICompletionsCompat, Tool } from "../types.ts";
import { createAntmlInvokeRecoveryStreamParser } from "./protocols/antml/recovery-stream.ts";
import { createXtmlRecoveryStreamParser } from "./protocols/kimi-xtml/recovery-stream.ts";
import { wrapStreamWithKimiThinkingRecovery } from "./protocols/kimi-xtml/thinking-recovery-stream.ts";
import { wrapStreamWithInvokeRecovery } from "./recovery-stream-wrapper.ts";
import { createReplayRecoveryParser, quotedReplayCalls } from "./replay-recovery.ts";
import type { ToolCallFormat } from "./types.ts";

export { getProtocol, transformContext } from "./context-transformer.ts";
export { isToolCallRecoveryStreamFailure } from "./recovery-stream-failure.ts";
export { wrapStreamWithToolCallMiddleware } from "./stream-wrapper.ts";
export type {
	ParsedToolCall,
	StreamParser,
	StreamParserEvent,
	ToolCallFormat,
	ToolCallProtocol,
	ToolResultContent,
} from "./types.ts";

/**
 * Extracts the tool call format from a model's compatibility settings.
 * Only applies to models using the "openai-completions" API with compat settings.
 * @param model - The model to check
 * @returns The configured supported tool call format, or undefined if not set. "morph-xml" is canonical; "xml" remains a deprecated alias.
 */
export function getToolCallFormat<TApi extends Api>(model: Model<TApi>): ToolCallFormat | undefined {
	if (model.api !== "openai-completions") {
		return undefined;
	}
	const compat = model.compat as OpenAICompletionsCompat | undefined;
	const format = compat?.toolCallFormat;
	if (!format) {
		return undefined;
	}
	if (
		format === "hermes" ||
		format === "xml" ||
		format === "morph-xml" ||
		format === "yaml-xml" ||
		format === "gemma4-delimiter" ||
		format === "anthropic-xml" ||
		format === "antml" ||
		format === "kimi-xtml"
	) {
		return format;
	}
	return undefined;
}

function usesUnsignedReplay(model: Model<Api>): boolean {
	return (
		(model.api === "google-generative-ai" || model.api === "google-vertex") &&
		requiresThoughtSignatureReplay(model.id)
	);
}

export function shouldRecoverTextToolCalls<TApi extends Api>(model: Model<TApi>): boolean {
	if (getToolCallFormat(model) !== undefined) return false;
	if (model.recoverTextToolCalls !== undefined) {
		return typeof model.recoverTextToolCalls === "boolean" ? model.recoverTextToolCalls : false;
	}
	if (model.api === "cursor-agent") return false;
	return usesUnsignedReplay(model) || CLAUDE_MODEL_ID_PATTERN.test(model.id) || KIMI_MODEL_ID_PATTERN.test(model.id);
}

const CLAUDE_MODEL_ID_PATTERN = /(^|[^a-z0-9])claude([^a-z0-9]|$)/i;
const KIMI_MODEL_ID_PATTERN = /(^|[^a-z0-9])kimi([^a-z0-9]|$)/i;

/**
 * Whether the model leaks Kimi XTML channel markers when tool calling fails,
 * selecting the XTML recovery parser over the default invoke recovery parser.
 */
export function hasKimiTextToolCallRecovery<TApi extends Api>(model: Model<TApi>): boolean {
	return KIMI_MODEL_ID_PATTERN.test(model.id);
}

function hasForeignToolHistory(model: Model<Api>, messages: readonly Message[]): boolean {
	return messages.some(
		(message) =>
			message.role === "assistant" &&
			(message.provider !== model.provider || message.api !== model.api || message.model !== model.id) &&
			message.content.some((block) => block.type === "toolCall"),
	);
}

export function wrapStreamWithModelRecovery<TApi extends Api>(
	innerStream: AssistantMessageEventStream,
	model: Model<TApi>,
	tools: readonly Tool[],
	history?: readonly Message[],
): AssistantMessageEventStream {
	const recoveredStream = hasKimiTextToolCallRecovery(model)
		? wrapStreamWithKimiThinkingRecovery(innerStream)
		: innerStream;
	if (tools.length === 0 || getToolCallFormat(model) !== undefined) return recoveredStream;
	const enabled = shouldRecoverTextToolCalls(model);
	// A copied transcript can follow the session to a different model. Do not enable
	// general XML recovery or the empty-turn retry policy on that account.
	if (!enabled && (model.recoverTextToolCalls !== undefined || model.api === "cursor-agent")) return recoveredStream;
	if (!enabled && (model.api === "google-generative-ai" || model.api === "google-vertex")) return recoveredStream;
	// A valid header shows only that an action is well formed, not that the model meant to act (#8682).
	// Promote one only where history from another model could have taught the syntax as an action,
	// and never one the request itself showed as text. The low-level, history-less API remains an
	// explicit request for recovery.
	const quoted =
		history === undefined
			? new Set<string>()
			: hasForeignToolHistory(model, history)
				? quotedReplayCalls(history)
				: undefined;
	if (!enabled || usesUnsignedReplay(model)) {
		// A projection snapshots mutable partials and changes their timing. Native providers
		// need no projection just because tools were declared.
		if (!quoted) return recoveredStream;
		return wrapStreamWithInvokeRecovery(recoveredStream, tools, {
			createParser: (active) => createReplayRecoveryParser(active, quoted),
			protocol: "replay",
		});
	}
	const kimi = hasKimiTextToolCallRecovery(model);
	const primary = kimi ? createXtmlRecoveryStreamParser : createAntmlInvokeRecoveryStreamParser;
	return wrapStreamWithInvokeRecovery(recoveredStream, tools, {
		createParser: (active) =>
			quoted ? createReplayRecoveryParser(active, quoted, primary(active)) : primary(active),
		protocol: kimi ? "kimi-xtml" : "antml",
	});
}
