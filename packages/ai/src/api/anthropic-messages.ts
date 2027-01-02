import Anthropic, { type ClientOptions } from "@anthropic-ai/sdk";
import type {
	BetaInputTransformation,
	BetaStopReason,
	BetaTool,
	BetaCacheControlEphemeral as CacheControlEphemeral,
	BetaContentBlockParam as ContentBlockParam,
	MessageCreateParamsNonStreaming,
	MessageCreateParamsStreaming,
	BetaMessageParam as MessageParam,
	BetaRawMessageStreamEvent as RawMessageStreamEvent,
	BetaRefusalStopDetails as RefusalStopDetails,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import {
	ANTHROPIC_FEDERATION_RULE_ID_ENV,
	ANTHROPIC_IDENTITY_TOKEN_FILE_ENV,
	ANTHROPIC_ORGANIZATION_ID_ENV,
	ANTHROPIC_SERVICE_ACCOUNT_ID_ENV,
	ANTHROPIC_WORKSPACE_ID_ENV,
} from "../env-api-keys.ts";
import { calculateCost } from "../models.ts";
import { readProviderDiagnostic } from "../provider-diagnostic.ts";
import { registerSessionResourceCleanup } from "../session-resources.ts";
import type {
	AnthropicRefusalFallback,
	Api,
	AssistantMessage,
	AssistantStopDetails,
	CacheRetention,
	Context,
	InputContent,
	Message,
	Model,
	ProviderEnv,
	ProviderNativeContent,
	SimpleStreamOptions,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "../types.ts";
import { isVideoMimeType } from "../types.ts";
import { combineAbortSignals } from "../utils/abort-signals.ts";
import {
	addRequestUsage,
	continuesIncompleteBlocks,
	DEFAULT_MAX_RESUMES,
	enableResumption,
	RESUMPTION_BETA,
	resumeAnthropicEvents,
} from "../utils/anthropic-resumption.ts";
import { pushAssistantProgress } from "../utils/assistant-capture.ts";
import { splitDeferredTools } from "../utils/deferred-tools.ts";
import { appendAssistantMessageDiagnostic, extractDiagnosticError } from "../utils/diagnostics.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import {
	formatGitHubCopilotToolLimitError,
	limitGitHubCopilotTools,
	recordGitHubCopilotToolLimit,
} from "../utils/github-copilot-tool-limit.ts";
import { withGzipRequestBodies } from "../utils/gzip-request-body.ts";
import { headersToRecord, providerHeadersToRecord } from "../utils/headers.ts";
import { parseJsonWithRepair, parseStreamingJson, StreamingJsonAccumulator } from "../utils/json-parse.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { allowsAnthropicLongCacheRetention, getAnthropicCompat } from "../utils/prompt-cache-ttl.ts";
import { attachProviderDiagnostic } from "../utils/provider-diagnostic-carrier.ts";
import {
	anthropicProviderDiagnosticFromError,
	anthropicProviderDiagnosticFromSseData,
	awaitProviderTransport,
} from "../utils/provider-diagnostic-sources.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { appendRetryAfterMsMarker, extract429RetryAfterMs } from "../utils/retry-hint.ts";
import { normalizeAnthropicRetryFailure } from "../utils/retry-profile/failure.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { capCacheBreakpoints } from "./anthropic-cache-breakpoints.ts";
import { anthropicSystemTextBlocks } from "./anthropic-system-blocks.ts";
import {
	applyServerFallbackAbort,
	applyServerFallbackContinuation,
	parseServerFallbackReceipt,
	parseStickyFallbackReceipt,
	type ServerFallbackReceipt,
} from "../utils/server-fallback-receipt.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../utils/text.ts";
import { normalizeToolCallId } from "../utils/tool-call-id.ts";
import {
	observeStreamErrors,
	primeStreamUntilContent,
	recordForcedToolChoiceStreamError,
	sendWithForcedToolChoiceFallback,
} from "../utils/tool-choice-fallback.ts";
import { resolveRootObjectSchema } from "../utils/tool-schema-compat.ts";
import {
	getCurrentTools,
	getDeclaredTools,
	getInitialSystemMessage,
	hasToolRedefinitions,
	normalizeContext,
	resolveTranscript,
	type TranscriptContext,
} from "../utils/transcript.ts";
import {
	isAnthropicWebSearchReplayBlock,
	isReplayableAnthropicProviderNativeBlock,
} from "./anthropic-native-replay-blocks.ts";
import { logAnthropicRecovery, logAnthropicRequestShape } from "./anthropic-request-shape-log.ts";
import {
	acceptsThinkingBinding,
	bindReplayedThinking,
	isThinkingBindingControlRefusedError,
	isThinkingBindingMismatchError,
	replaysSignedThinking,
	THINKING_BINDING_RECOVERY_DIAGNOSTIC,
	ThinkingBindingRecovery,
	thinkingBindingUnrecoverableError,
	THINKING_BINDING_CONTROLS_BETA,
} from "./anthropic-thinking-binding.ts";
import { sanitizeAnthropicToolPairs } from "./anthropic-tool-pairs.ts";
import { demoteToolReferenceReplay, demoteUnavailableToolReferences } from "./anthropic-tool-references.ts";
import {
	demoteExpiredWebSearchReplay,
	expiredWebSearchReplayIds,
	isExpiredWebSearchContentError,
} from "./anthropic-web-search-expiry.ts";
import { resolveCloudflareBaseUrl } from "./cloudflare.ts";
import {
	getJsonSchemaToolParameters,
	prefersJsonSchemaStrictSampling,
	resolveJsonSchemaStrictSampling,
	type UnsupportedStrictSchemaKeywordCheck,
} from "./constrained-sampling.ts";
import { withGitHubCopilotFailureNote } from "./github-copilot-errors.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./github-copilot-headers.ts";
import {
	ANTHROPIC_RESERVED_BODY_KEYS,
	adjustMaxTokensForThinking,
	buildBaseOptions,
	clampMaxTokensToContext,
} from "./simple-options.ts";
import {
	haveStrictToolsBeenRejected,
	markStrictToolsRejected,
	strictToolRejectionReason,
} from "./strict-tool-rejections.ts";
import { transformMessages } from "./transform-messages.ts";

export { getAnthropicCompat } from "../utils/prompt-cache-ttl.ts";

/**
 * Resolve cache retention preference.
 * Defaults to the provided fallback and uses PI_CACHE_RETENTION for backward compatibility.
 */
function resolveCacheRetention(
	cacheRetention?: CacheRetention,
	env?: ProviderEnv,
	fallback: CacheRetention = "short",
): CacheRetention {
	if (cacheRetention) {
		return cacheRetention;
	}
	const envRetention = getProviderEnvValue("PI_CACHE_RETENTION", env);
	if (envRetention === "long") {
		return "long";
	}
	if (
		envRetention !== undefined ||
		env?.PI_CACHE_RETENTION !== undefined ||
		(typeof process !== "undefined" && process.env.PI_CACHE_RETENTION !== undefined)
	) {
		return "short";
	}
	return fallback;
}

// A turn sized to outlive the 5-minute default cache TTL: high/xhigh/max effort, a high
// thinking budget, or an explicit expected output of at least this many tokens (senpi#3280).
// 18k-60k-token responses were measured missing the 5-minute cache, so the floor sits just under that band.
const AUTO_LONG_CACHE_MIN_OUTPUT_TOKENS = 16384;

// Options built by streamSimple carry buildBaseOptions' model.maxTokens ceiling (when omitted)
// or budget-expanded maxTokens (on budget-thinking models), rather than the caller's explicit output cap.
const simpleExplicitMaxTokens = new WeakMap<AnthropicOptions, number | undefined>();

function turnCanOutliveShortCache(model: Model<"anthropic-messages">, options: AnthropicOptions | undefined): boolean {
	if (options?.thinkingEnabled !== false) {
		const effort = options?.effort ?? managedEffortForRequest(model, options);
		if (effort === "high" || effort === "xhigh" || effort === "max") return true;
		if (
			options?.thinkingEnabled === true &&
			options.thinkingBudgetTokens !== undefined &&
			options.thinkingBudgetTokens >= AUTO_LONG_CACHE_MIN_OUTPUT_TOKENS
		) {
			return true;
		}
	}
	if (!options) return false;
	const explicitMaxTokens = simpleExplicitMaxTokens.has(options)
		? simpleExplicitMaxTokens.get(options)
		: options.maxTokens;
	return explicitMaxTokens !== undefined && explicitMaxTokens >= AUTO_LONG_CACHE_MIN_OUTPUT_TOKENS;
}

function getCacheControl(
	model: Model<"anthropic-messages">,
	cacheRetention?: CacheRetention,
	env?: ProviderEnv,
	fallback: CacheRetention = "short",
): { retention: CacheRetention; cacheControl?: CacheControlEphemeral } {
	const retention = resolveCacheRetention(cacheRetention, env, fallback);
	if (retention === "none") {
		return { retention };
	}
	const ttl = retention === "long" && allowsAnthropicLongCacheRetention(model) ? "1h" : undefined;
	return {
		retention,
		cacheControl: { type: "ephemeral", ...(ttl && { ttl }) },
	};
}

/**
 * Convert content blocks to Anthropic API format
 */
/**
 * Anthropic-compatible video input block (not in the official SDK types).
 * Kimi's Anthropic-compatible endpoint accepts `{type:"video"}` content blocks
 * with the same source shape as images (verified against MoonshotAI/kimi-code
 * kosong anthropic provider).
 */
interface AnthropicVideoBlock {
	type: "video";
	source: { type: "base64"; media_type: string; data: string };
}

function convertContentBlocks(content: InputContent[]):
	| string
	| Array<
			| { type: "text"; text: string }
			| {
					type: "image";
					source: {
						type: "base64";
						media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
						data: string;
					};
			  }
			| AnthropicVideoBlock
	  > {
	// If only text blocks, return as concatenated string for simplicity
	const hasImages = content.some((c) => c.type !== "text");
	if (!hasImages) {
		return sanitizeSurrogates(content.map((c) => (c as TextContent).text).join("\n"));
	}

	// If we have images, convert to content block array
	const blocks = content.map((block) => {
		if (block.type === "text") {
			return {
				type: "text" as const,
				text: sanitizeSurrogates(block.text),
			};
		}
		if (block.type === "video" || isVideoMimeType(block.mimeType)) {
			return {
				type: "video" as const,
				source: {
					type: "base64" as const,
					media_type: block.mimeType,
					data: block.data,
				},
			};
		}
		return {
			type: "image" as const,
			source: {
				type: "base64" as const,
				media_type: block.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
				data: block.data,
			},
		};
	});

	// If only media (no text), add placeholder text block
	const hasText = blocks.some((b) => b.type === "text");
	if (!hasText) {
		blocks.unshift({
			type: "text" as const,
			text: "(see attached image)",
		});
	}

	return blocks;
}

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type AnthropicThinkingDisplay = "summarized" | "omitted";

// SDK 0.123.0's beta MessageCreateParams already declares `fallbacks`
// (BetaFallbacksParam), which the fork's AnthropicRefusalFallback matches
// structurally, so this alias no longer needs to widen the params type.
type MessageCreateParamsStreamingWithFallbacks = MessageCreateParamsStreaming;

const FINE_GRAINED_TOOL_STREAMING_BETA = "fine-grained-tool-streaming-2025-05-14";
const INTERLEAVED_THINKING_BETA = "interleaved-thinking-2025-05-14";
const COMPUTER_USE_BETA_PREFIX = "computer-use-";
const NATIVE_COMPUTER_TOOL_TYPE = "computer_20250124";
const ADAPTIVE_THINKING_MODEL_MARKERS = [
	"opus-4-6",
	"opus-4-7",
	"opus-4-8",
	"opus-5",
	"sonnet-4-6",
	"sonnet-5",
	"haiku-5-5",
	"fable-5",
	"mythos-5",
] as const;
/**
 * Adaptive families that expose the real `xhigh` effort tier. Everything else on the
 * adaptive ladder tops out at `max` (Opus/Sonnet 4.6 are four-tier: low/medium/high/max).
 */
const NATIVE_XHIGH_EFFORT_MODEL_MARKERS = [
	"opus-4-7",
	"opus-4-8",
	"opus-5",
	"sonnet-5",
	"haiku-5-5",
	"fable-5",
	"mythos-5",
] as const;
/**
 * Families senpi never sends `thinking: {type: "disabled"}` to. Fable 5, Opus 5.5/5.6 and Sonnet 5.5/5.6 reject it
 * outright (verified live 400: `"thinking.type.disabled" is not supported for this model`); Mythos 5 is
 * listed by family with Fable. Claude Haiku 5.5 is listed by choice, not because it rejects `disabled`: its
 * effort docs accept `disabled` at effort `high` or below (400 only at `xhigh` / `max`) and reject a
 * differing per-message effort while disabled, so a real thinking-off needs marker handling first
 * (senpi#2927). Until then a thinking-off turn sends no `thinking` and effort `low`, which is valid on all of
 * them. The generated catalog also encodes this as `compat.supportsDisabledThinking: false`, but
 * `models.json` entries and third-party gateway rows carry no generated compat, so the family fact has to
 * live here as well.
 */
const DISABLED_THINKING_REJECTING_MODEL_MARKERS = [
	"fable-5",
	"mythos-5",
	"opus-5-5",
	"opus-5.5",
	"opus-5-6",
	"opus-5.6",
	"sonnet-5-5",
	"sonnet-5.5",
	"sonnet-5-6",
	"sonnet-5.6",
	"haiku-5-5",
	"haiku-5.5",
] as const;
const UNSUPPORTED_NATIVE_COMPUTER_TOOL_MODEL_MARKERS = [
	"opus-4-6",
	"opus-4.6",
	"opus-4-7",
	"opus-4.7",
	"opus-4-8",
	"opus-4.8",
] as const;
const SERVER_SIDE_FALLBACK_BETA = "server-side-fallback-2026-07-01";

function shouldUseServerSideFallbackBeta(model: Model<"anthropic-messages">): boolean {
	return (model.compat?.allowedFallbackModels?.length ?? 0) > 0;
}

const MID_CONVERSATION_OUTPUT_CONFIG_BETA = "mid-conversation-output-config-2026-07-01";
const MID_CONVERSATION_TOOL_CHANGES_BETA = "mid-conversation-tool-changes-2026-07-01";

/**
 * Stable deferred tool declared whenever native tool changes are in use. Anthropic adds
 * hidden prompt scaffolding as soon as any tool has `defer_loading`; declaring this
 * placeholder from the first request keeps that scaffolding in the cached prefix, so the
 * first real late tool does not invalidate the cache (measured: full miss without it).
 * It is never activated and the model cannot see it.
 */
const DEFERRED_TOOL_PLACEHOLDER: BetaTool = {
	name: "__pi_deferred_placeholder__",
	description: "Reserved placeholder. Never available. Never call this.",
	input_schema: { type: "object", properties: {}, required: [] },
	defer_loading: true,
};

// Upstream mid-conversation system messages and native tool changes. Read from the model
// compat directly: both default off, and the shared getAnthropicCompat keeps fork defaults.
function supportsMidConvoSystemMessages(model: Model<"anthropic-messages">): boolean {
	return model.compat?.supportsMidConvoSystemMessages ?? false;
}

function supportsMidConvoToolChanges(model: Model<"anthropic-messages">): boolean {
	return model.compat?.supportsMidConvoToolChanges ?? false;
}

type UnsignedThinkingReplay = "text" | "empty-signature";

// A provider can reject its own empty signatures. Learn that capability for one
// conversation without changing the shared model definition used by other sessions.
const unsignedThinkingTextReplayFallbacks = new Set<string>();
// Endpoints that rejected a replayed tool_reference for one conversation (senpi #2568).
const toolReferenceReplayFallbacks = new Set<string>();
// `${fallbackKey}\u0000${tool_use_id}` of web search results whose encrypted payload expired (senpi #3201).
const expiredWebSearchReplays = new Set<string>();

registerSessionResourceCleanup((sessionId?: string) => {
	// One small entry per (session, base URL, model) that ever hit the fallback;
	// drop the session's entries at teardown so long-lived hosts do not collect
	// them for every session that ever ran.
	if (sessionId === undefined) {
		unsignedThinkingTextReplayFallbacks.clear();
		toolReferenceReplayFallbacks.clear();
		expiredWebSearchReplays.clear();
		return;
	}
	const prefix = `${sessionId}\u0000`;
	for (const fallbacks of [
		unsignedThinkingTextReplayFallbacks,
		toolReferenceReplayFallbacks,
		expiredWebSearchReplays,
	]) {
		for (const key of fallbacks) {
			if (key.startsWith(prefix)) fallbacks.delete(key);
		}
	}
});

function unsignedThinkingFallbackKey(
	model: Model<"anthropic-messages">,
	sessionId: string | undefined,
): string | undefined {
	return sessionId === undefined ? undefined : `${sessionId}\u0000${model.baseUrl}\u0000${model.id}`;
}

function isInvalidUnsignedThinkingSignatureError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"status" in error &&
		(error as { status?: unknown }).status === 400 &&
		error instanceof Error &&
		/Invalid signature in thinking block/i.test(error.message)
	);
}

function isToolReferenceNotFoundError(error: unknown): boolean {
	return (
		error instanceof Error &&
		"status" in error &&
		(error as { status?: unknown }).status === 400 &&
		/Tool reference '[^']*' not found in available tools/i.test(error.message)
	);
}

export interface AnthropicOptions extends StreamOptions {
	/**
	 * Enable extended thinking.
	 * For adaptive thinking models: the model decides when/how much to think.
	 * For older models: uses budget-based thinking with thinkingBudgetTokens.
	 * Default: undefined (thinking is omitted unless `streamSimpleAnthropic()` maps
	 * a simple reasoning level to this option, or callers set it explicitly).
	 */
	thinkingEnabled?: boolean;
	/**
	 * Token budget for extended thinking (older models only).
	 * Ignored for adaptive thinking models.
	 * Default: 1024 when `thinkingEnabled` is true and no budget is provided.
	 */
	thinkingBudgetTokens?: number;
	/**
	 * Effort level for adaptive thinking models.
	 * Controls how much thinking Claude allocates:
	 * - "max": Always thinks with no constraints (Opus 4.6 only)
	 * - "xhigh": Highest reasoning level (Opus 4.7+, Fable 5)
	 * - "high": Always thinks, deep reasoning
	 * - "medium": Moderate thinking, may skip for simple queries
	 * - "low": Minimal thinking, skips for simple tasks
	 * Ignored for older models.
	 * Default: omitted unless `streamSimpleAnthropic()` maps a simple reasoning
	 * level to this option.
	 */
	effort?: AnthropicEffort;
	/**
	 * Controls how thinking content is returned in API responses.
	 * - "summarized": Thinking blocks contain summarized thinking text.
	 * - "omitted": Thinking blocks return an empty thinking field; the encrypted
	 *   signature still travels back for multi-turn continuity. Use for faster
	 *   time-to-first-text-token when your UI does not surface thinking.
	 *
	 * Note: Anthropic's API default for Claude Opus 4.7 and Claude Mythos Preview
	 * is "omitted". We default to "summarized" here to keep behavior consistent
	 * with older Claude 4 models. Set this explicitly to "omitted" to opt in.
	 * Default: "summarized" when thinking is enabled.
	 */
	thinkingDisplay?: AnthropicThinkingDisplay;
	/**
	 * Whether to request the interleaved thinking beta header for non-adaptive
	 * thinking models. Adaptive thinking models have interleaved thinking built in,
	 * so the header is skipped for them regardless of this setting.
	 * Default: true.
	 */
	interleavedThinking?: boolean;
	/** Anthropic server-side fallback for eligible refusal stop reasons. */
	refusalFallbacks?: AnthropicRefusalFallback;
	/**
	 * How many more requests may continue a response that Anthropic paused at `max_tokens`, at its server
	 * timeout or with `pause_turn`. Each one is billed. Needs `compat.supportsResumption`; 0 turns it off.
	 * Default: 3, or 0 when `maxTokens` caps the output, because resuming would exceed that cap.
	 */
	maxResumes?: number;
	/**
	 * Anthropic tool choice behavior. String values map to Anthropic's built-in
	 * choices; `{ type: "tool", name }` forces a specific tool.
	 * Default: omitted (Anthropic default behavior, currently equivalent to auto).
	 */
	toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
	/**
	 * Pre-built Anthropic client instance. When provided, skips internal client
	 * construction entirely. Use this to inject alternative SDK clients such as
	 * `AnthropicVertex` that shares the same messaging API.
	 */
	client?: Anthropic;
}

function mergeHeaders(...headerSources: (Record<string, string | null> | undefined)[]): Record<string, string | null> {
	const merged: Record<string, string | null> = {};
	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}
	return merged;
}

function mergeClientHeaders(
	_model: Model<"anthropic-messages">,
	...headerSources: (Record<string, string | null> | undefined)[]
): Record<string, string | null> {
	const merged = mergeHeaders({ "User-Agent": getPiUserAgent() }, ...headerSources);
	return merged;
}

function hasHeader(headers: Record<string, string | null> | undefined, name: string): boolean {
	if (!headers) return false;
	const expected = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === expected && value !== null && value.trim().length > 0) return true;
	}
	return false;
}

function hasRequestAuth(apiKey: string | undefined, headers: Record<string, string | null> | undefined): boolean {
	return (
		!!apiKey ||
		hasHeader(headers, "authorization") ||
		hasHeader(headers, "x-api-key") ||
		hasHeader(headers, "cf-aig-authorization")
	);
}

function assertRequestAuth(
	provider: string,
	apiKey: string | undefined,
	headers: Record<string, string | null> | undefined,
): void {
	if (!hasRequestAuth(apiKey, headers)) throw new Error(`No API key for provider: ${provider}`);
}

/**
 * Anthropic SDK client that never runs the SDK's own credential chain
 * (ANTHROPIC_PROFILE config files, federation env vars). Without this, every
 * client built with `apiKey: null, authToken: null` for header-owned auth would
 * also resolve and exchange SDK credentials behind pi's auth resolver.
 */
class PiAnthropic extends Anthropic {
	protected override _shouldResolveDefaultCredentials(): boolean {
		return false;
	}
}

type AnthropicFederationConfig = NonNullable<ClientOptions["config"]>;

/**
 * Workload identity federation config from the ANTHROPIC_* variables the
 * Anthropic SDK documents; the SDK performs the token exchange and refresh.
 * Only for the anthropic provider, since the exchange is an Anthropic API
 * endpoint, and only when no key or auth header was resolved.
 */
function getAnthropicFederation(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	headers: Record<string, string | null> | undefined,
	env: ProviderEnv | undefined,
): AnthropicFederationConfig | undefined {
	if (model.provider !== "anthropic" || hasRequestAuth(apiKey, headers)) return undefined;
	const federationRuleId = getProviderEnvValue(ANTHROPIC_FEDERATION_RULE_ID_ENV, env);
	const organizationId = getProviderEnvValue(ANTHROPIC_ORGANIZATION_ID_ENV, env);
	const identityTokenFile = getProviderEnvValue(ANTHROPIC_IDENTITY_TOKEN_FILE_ENV, env);
	if (!federationRuleId || !organizationId || !identityTokenFile) return undefined;
	return {
		organization_id: organizationId,
		workspace_id: getProviderEnvValue(ANTHROPIC_WORKSPACE_ID_ENV, env),
		authentication: {
			type: "oidc_federation",
			federation_rule_id: federationRuleId,
			service_account_id: getProviderEnvValue(ANTHROPIC_SERVICE_ACCOUNT_ID_ENV, env),
			identity_token: { source: "file", path: identityTokenFile },
		},
	};
}

/**
 * The SDK caches the federated access token per client, but pi creates a client
 * per request. Keep one client for the current federation config and fetch, and
 * clone it per request with `withOptions()`, which shares the token cache.
 */
let federationClient: { key: string; fetch: typeof globalThis.fetch | undefined; client: Anthropic } | undefined;

interface ServerSentEvent {
	event: string | null;
	data: string;
	raw: string[];
}

type AnthropicPayloadWithRequestMetadata = MessageCreateParamsStreaming & {
	headers?: unknown;
	extra_body?: unknown;
};

interface SseDecoderState {
	event: string | null;
	data: string[];
	raw: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isSameAnthropicModel(message: AssistantMessage, model: Model<"anthropic-messages">): boolean {
	return message.provider === model.provider && message.api === model.api && message.model === model.id;
}

function isAnthropicFallbackMarkerBlock(block: AssistantMessage["content"][number]): boolean {
	return (
		block.type === "providerNative" &&
		block.subtype === "fallback" &&
		isRecord(block.raw) &&
		block.raw.type === "fallback"
	);
}

// The server-side fallback beta (server-side-fallback-2026-06-01) can emit a
// `fallback` marker mid-message after a declined attempt is replaced. Blocks
// before the final marker belong to the discarded attempt: replaying its
// thinking/tool_use makes the API reject the turn (a discarded tool_use has no
// matching tool_result after normalization). Returns the index of the last
// fallback marker, or -1 when the message has none.
function lastAnthropicFallbackBoundary(content: AssistantMessage["content"]): number {
	let boundary = -1;
	for (let index = 0; index < content.length; index++) {
		if (isAnthropicFallbackMarkerBlock(content[index])) {
			boundary = index;
		}
	}
	return boundary;
}

function isAnthropicServerToolUseBlock(raw: unknown): raw is { readonly type: "server_tool_use"; readonly id: string } {
	return isRecord(raw) && raw.type === "server_tool_use" && typeof raw.id === "string";
}

// Only tool_use-shaped provider-native blocks (server_tool_use, mcp_tool_use)
// stream their input via input_json_delta. Result-shaped blocks must replay
// byte-for-byte (encrypted_content), so never merge an `input` into them.
function isProviderNativeToolUseBlock(raw: unknown): boolean {
	return isRecord(raw) && (raw.type === "server_tool_use" || raw.type === "mcp_tool_use");
}

// Endpoints without `supportsWebSearch` reject replayed web-search server-tool
// blocks (kimi-coding 400s with `tool_call_id is not found`), wedging every
// subsequent request of the session. Dropping the pair loses the searched
// context but keeps the conversation usable.
// Anthropic validates server-tool pairing per request: a `server_tool_use` /
// `mcp_tool_use` must be answered by its `*_tool_result`, and a result must
// have its use — otherwise the API answers `400 ... \`web_search\` tool use
// with id ... was found without a corresponding \`web_search_tool_result\`
// block` and the session wedges, because history only grows.
//
// The pair may span two assistant messages. A mixed turn (a client `tool_use`
// next to a `server_tool_use`, stop `tool_use`) returns with the server tool
// deferred: the client answers with tool results, and the continuation
// assistant message starts with the deferred result. Such a turn is LIVE while
// only tool results follow it — dropping the pending use would stop the API
// from running the deferred tool. A `pause_turn` turn replays the same way.
//
// The turn CLOSES — and a pending use becomes unpairable — when anything but
// tool results follows it (a user text message tells the API the assistant
// turn is over) or when a later assistant message exists without ever
// answering it. Symmetrically, a result is valid when its use sits in the same
// or an earlier assistant message (the deferred-continuation shape), and is
// unpairable when its use is nowhere. Only the unpairable halves are dropped;
// live turns and resolved pairs replay byte-for-byte.
interface ProviderNativeToolPairing {
	readonly resolvedUseIds: ReadonlySet<string>;
	readonly liveUseIds: ReadonlySet<string>;
	readonly validResultIds: ReadonlySet<string>;
}

// The user turn a pending server tool can survive is one that carries only
// tool results. Anything else the wire would emit — real text, an image —
// closes the assistant turn (the API then 400s the still-open use). A blank
// message serializes to nothing, so it closes nothing.
function userMessageClosesServerTurn(message: UserMessage): boolean {
	if (typeof message.content === "string") return message.content.trim().length > 0;
	return message.content.some((block) => block.type !== "text" || block.text.trim().length > 0);
}

function collectProviderNativeToolPairing(
	messages: Message[],
	model: Model<"anthropic-messages">,
	deferredToolNames: ReadonlySet<string>,
	discardedFallbackToolCallIds: ReadonlySet<string>,
): ProviderNativeToolPairing {
	const resolvedUseIds = new Set<string>();
	const validResultIds = new Set<string>();
	// Uses whose turn can still be resumed. A same-model assistant resets the
	// set: its own result blocks may answer the prior pending uses, and any use
	// it leaves pending becomes the open set. Anything that closes the turn —
	// user text, a tool result whose deferred-tool references serialize sibling
	// text after the results, or another model's assistant — empties it.
	let pendingUseIds = new Set<string>();
	const loadedReferenceNames = new Set<string>();
	for (const message of messages) {
		if (message.role === "assistant") {
			const priorUseIds = pendingUseIds;
			pendingUseIds = new Set<string>();
			if (!isSameAnthropicModel(message, model)) continue;
			for (const block of message.content) {
				if (block.type !== "providerNative" || !isRecord(block.raw)) continue;
				const raw = block.raw;
				if (!isReplayableAnthropicProviderNativeBlock(raw)) continue;
				if (isProviderNativeToolUseBlock(raw) && typeof raw.id === "string") pendingUseIds.add(raw.id);
			}
			for (const block of message.content) {
				if (block.type !== "providerNative" || !isRecord(block.raw)) continue;
				const raw = block.raw;
				if (!isReplayableAnthropicProviderNativeBlock(raw)) continue;
				const toolUseId = raw.tool_use_id;
				if (typeof toolUseId !== "string") continue;
				if (priorUseIds.has(toolUseId) || pendingUseIds.has(toolUseId)) {
					resolvedUseIds.add(toolUseId);
					validResultIds.add(toolUseId);
				}
			}
			continue;
		}
		if (message.role === "toolResult") {
			// Conversion drops a discarded pre-fallback result without touching
			// loadedToolNames, so it must not load the name here either.
			if (discardedFallbackToolCallIds.has(message.toolCallId)) continue;
			// convertToolResult emits sibling text after the tool_result blocks only
			// for names that survive the deferred/loaded filter, so only those names
			// close the turn; a stale or already-loaded name leaves the result plain
			// and the pending use resumable.
			let emitsReferences = false;
			for (const name of message.addedToolNames ?? []) {
				if (!deferredToolNames.has(name) || loadedReferenceNames.has(name)) continue;
				loadedReferenceNames.add(name);
				emitsReferences = true;
			}
			if (emitsReferences) pendingUseIds = new Set<string>();
			continue;
		}
		if (message.role === "user" && userMessageClosesServerTurn(message)) {
			pendingUseIds = new Set<string>();
		}
	}
	// Whatever is still pending at the end of history belongs to the last
	// assistant message and can still resume, so it is live rather than unpaired.
	return { resolvedUseIds, liveUseIds: pendingUseIds, validResultIds };
}

// True for a server-tool block whose counterpart can never arrive: a use that
// is neither answered nor resumable, or a result whose use is nowhere.
// Blocks that pair nothing (`fallback`, `container_upload`) are never unpaired.
function isUnpairedProviderNativeToolBlock(raw: unknown, pairing: ProviderNativeToolPairing): boolean {
	if (!isRecord(raw)) return false;
	if (isProviderNativeToolUseBlock(raw)) {
		return typeof raw.id !== "string" || !(pairing.resolvedUseIds.has(raw.id) || pairing.liveUseIds.has(raw.id));
	}
	const toolUseId = raw.tool_use_id;
	return typeof toolUseId === "string" && !pairing.validResultIds.has(toolUseId);
}

// tool_use ids referenced by server-tool result blocks in content[0, boundary).
// A pre-boundary `server_tool_use` whose id is absent here is unpaired — the
// fallback interrupted the declined attempt before its result arrived — so
// replaying it would leave a server tool_use with no adjacent result and 400 the
// turn. Paired server-tool blocks replay verbatim per the fallback contract.
function pairedServerToolUseIdsBeforeBoundary(content: AssistantMessage["content"], boundary: number): Set<string> {
	const paired = new Set<string>();
	for (let index = 0; index < boundary; index++) {
		const block = content[index];
		if (block.type !== "providerNative" || !isRecord(block.raw)) continue;
		const toolUseId = block.raw.tool_use_id;
		if (typeof toolUseId === "string") paired.add(toolUseId);
	}
	return paired;
}

// Tool-call ids emitted by a discarded pre-fallback attempt on a same-model
// assistant turn. These tool_use blocks are dropped from the assistant turn, so
// their tool_result blocks must be dropped from the following user turn too — an
// orphaned tool_result triggers its own 400.
function collectDiscardedFallbackToolCallIds(messages: Message[], model: Model<"anthropic-messages">): Set<string> {
	const discarded = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant" || !isSameAnthropicModel(message, model)) continue;
		const boundary = lastAnthropicFallbackBoundary(message.content);
		if (boundary < 0) continue;
		for (let index = 0; index < boundary; index++) {
			const block = message.content[index];
			if (block.type === "toolCall") {
				discarded.add(block.id);
			}
		}
	}
	return discarded;
}

function stringRecord(value: unknown): Record<string, string> | undefined {
	if (!isRecord(value)) {
		return undefined;
	}

	const entries = Object.entries(value);
	if (entries.some(([, item]) => typeof item !== "string")) {
		return undefined;
	}

	return Object.fromEntries(entries) as Record<string, string>;
}

function isForcedAnthropicToolChoice(toolChoice: MessageCreateParamsStreaming["tool_choice"] | undefined): boolean {
	return isRecord(toolChoice) && (toolChoice.type === "any" || toolChoice.type === "tool");
}

function extractPayloadRequestMetadata(params: MessageCreateParamsStreaming): {
	params: MessageCreateParamsStreaming;
	headers?: Record<string, string>;
} {
	const payload = params as AnthropicPayloadWithRequestMetadata;
	const headers = stringRecord(payload.headers);

	if (!("headers" in payload) && !("extra_body" in payload)) {
		return headers ? { params, headers } : { params };
	}

	const stripped: AnthropicPayloadWithRequestMetadata = { ...payload };
	delete stripped.headers;
	delete stripped.extra_body;

	return headers ? { params: stripped, headers } : { params: stripped };
}

function removeAnthropicBetaHeaders(
	headers: Record<string, string | null> | undefined,
	shouldRemoveBeta: (beta: string) => boolean,
): {
	changed: boolean;
	headers?: Record<string, string | null>;
} {
	if (!headers) {
		return { changed: false };
	}

	const nextHeaders: Record<string, string | null> = {};
	let changed = false;

	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() !== "anthropic-beta" || value === null) {
			nextHeaders[key] = value;
			continue;
		}

		const betas = value
			.split(",")
			.map((beta) => beta.trim())
			.filter((beta) => beta.length > 0);
		const supportedBetas = betas.filter((beta) => !shouldRemoveBeta(beta));
		changed = changed || supportedBetas.length !== betas.length;

		if (supportedBetas.length > 0) {
			nextHeaders[key] = supportedBetas.join(", ");
		}
	}

	if (!changed) {
		return { changed: false, headers };
	}

	return {
		changed: true,
		headers: Object.keys(nextHeaders).length > 0 ? nextHeaders : undefined,
	};
}

function removeComputerUseBetaHeader(headers: Record<string, string> | undefined): {
	changed: boolean;
	headers?: Record<string, string | null>;
} {
	return removeAnthropicBetaHeaders(headers, (beta) => beta.startsWith(COMPUTER_USE_BETA_PREFIX));
}

function sanitizeAdaptiveThinkingHeaders(
	model: Model<"anthropic-messages">,
	headers: Record<string, string | null>,
): Record<string, string | null> {
	if (!supportsAdaptiveThinking(model)) {
		return headers;
	}

	const headerSanitization = removeAnthropicBetaHeaders(headers, (beta) => beta === INTERLEAVED_THINKING_BETA);
	return headerSanitization.changed ? (headerSanitization.headers ?? {}) : headers;
}

function rejectsNativeComputerTool(model: Model<"anthropic-messages">, toolType: string): boolean {
	if (model.provider === "cloudflare-ai-gateway" && model.baseUrl.includes("anthropic")) {
		return toolType.startsWith("computer_");
	}
	return (
		matchesModelMarker(model, UNSUPPORTED_NATIVE_COMPUTER_TOOL_MODEL_MARKERS) &&
		toolType === NATIVE_COMPUTER_TOOL_TYPE
	);
}

function rejectsComputerUseBeta(model: Model<"anthropic-messages">): boolean {
	return (
		(model.provider === "cloudflare-ai-gateway" && model.baseUrl.includes("anthropic")) ||
		matchesModelMarker(model, UNSUPPORTED_NATIVE_COMPUTER_TOOL_MODEL_MARKERS)
	);
}

function isAnthropicWebSearchToolType(toolType: string): boolean {
	return toolType.startsWith("web_search_");
}

function sanitizeUnsupportedNativeTools(
	model: Model<"anthropic-messages">,
	params: MessageCreateParamsStreaming,
): MessageCreateParamsStreaming {
	const payload = params as AnthropicPayloadWithRequestMetadata;
	const headers = stringRecord(payload.headers);
	const headerSanitization = rejectsComputerUseBeta(model)
		? removeComputerUseBetaHeader(headers)
		: ({ changed: false } as const);
	const rejectsNativeWebSearch = !getAnthropicCompat(model).supportsWebSearch;
	const tools = payload.tools;
	const sanitized: AnthropicPayloadWithRequestMetadata = { ...payload };
	let changed = false;

	if (Array.isArray(tools)) {
		const supportedTools: typeof tools = [];

		for (const tool of tools) {
			const hookTool: unknown = tool;
			if (
				isRecord(hookTool) &&
				typeof hookTool.type === "string" &&
				(rejectsNativeComputerTool(model, hookTool.type) ||
					(rejectsNativeWebSearch && isAnthropicWebSearchToolType(hookTool.type)))
			) {
				changed = true;
				continue;
			}

			supportedTools.push(tool);
		}

		if (changed) {
			if (supportedTools.length > 0) {
				sanitized.tools = supportedTools;
			} else {
				delete sanitized.tools;
			}
		}
	}

	if (headerSanitization.changed) {
		changed = true;
		if (headerSanitization.headers) {
			sanitized.headers = headerSanitization.headers;
		} else {
			delete sanitized.headers;
		}
	}

	if (changed && isRecord(sanitized.tool_choice)) {
		const toolChoiceName = sanitized.tool_choice.name;
		const hasSelectedTool =
			typeof toolChoiceName === "string" &&
			Array.isArray(sanitized.tools) &&
			sanitized.tools.some((tool) => isRecord(tool) && tool.name === toolChoiceName);
		const shouldRemoveToolChoice =
			sanitized.tools === undefined || (typeof toolChoiceName === "string" && !hasSelectedTool);
		if (shouldRemoveToolChoice) {
			delete sanitized.tool_choice;
		}
	}

	return changed ? (sanitized as MessageCreateParamsStreaming) : params;
}

/** Numeric HTTP status carried by an SDK error (Anthropic APIError.status), if any. */
function httpStatusOfError(error: unknown): number | undefined {
	if (!isRecord(error)) return undefined;
	const status = error.status;
	return typeof status === "number" && Number.isInteger(status) && status >= 100 && status < 600 ? status : undefined;
}

function sanitizeAdaptiveThinkingPayload(
	model: Model<"anthropic-messages">,
	params: MessageCreateParamsStreaming,
	options?: AnthropicOptions,
): MessageCreateParamsStreaming {
	if (!supportsAdaptiveThinking(model)) {
		return params;
	}

	const payload = params as AnthropicPayloadWithRequestMetadata;
	const headers = stringRecord(payload.headers);
	const headerSanitization = removeAnthropicBetaHeaders(headers, (beta) => beta === INTERLEAVED_THINKING_BETA);
	const sanitized: AnthropicPayloadWithRequestMetadata = { ...payload };
	let changed = false;

	const thinking = isRecord(payload.thinking) ? payload.thinking : undefined;
	if (thinking?.type === "enabled") {
		const display =
			thinking.display === "omitted" || thinking.display === "summarized"
				? thinking.display
				: (options?.thinkingDisplay ?? "summarized");
		sanitized.thinking = { type: "adaptive", display } as MessageCreateParamsStreaming["thinking"];
		if (options?.effort !== undefined && !isRecord(payload.output_config)) {
			sanitized.output_config = { effort: options.effort } as NonNullable<
				MessageCreateParamsStreaming["output_config"]
			>;
		}
		changed = true;
	}

	if (headerSanitization.changed) {
		changed = true;
		if (headerSanitization.headers) {
			sanitized.headers = headerSanitization.headers;
		} else {
			delete sanitized.headers;
		}
	}

	return changed ? (sanitized as MessageCreateParamsStreaming) : params;
}

function isCacheableUserContentBlock(
	block: ContentBlockParam | undefined,
): block is Extract<ContentBlockParam, { type: "text" | "image" | "tool_result" }> {
	return block?.type === "text" || block?.type === "image" || block?.type === "tool_result";
}

function appendUserBlocks(params: MessageParam[], newBlocks: ContentBlockParam[]): void {
	if (newBlocks.length === 0) return;
	const lastParam = params[params.length - 1];
	if (lastParam?.role === "user") {
		if (typeof lastParam.content === "string") {
			lastParam.content = [{ type: "text", text: lastParam.content }, ...newBlocks];
		} else if (Array.isArray(lastParam.content)) {
			(lastParam.content as ContentBlockParam[]).push(...newBlocks);
		}
	} else {
		params.push({ role: "user", content: newBlocks });
	}
}

function isToolLoopContinuation(messages: MessageParam[]): boolean {
	const tail = messages[messages.length - 1];
	const preceding = messages[messages.length - 2];
	return (
		tail?.role === "user" &&
		Array.isArray(tail.content) &&
		tail.content.some((block) => block.type === "tool_result") &&
		preceding?.role === "assistant" &&
		Array.isArray(preceding.content) &&
		preceding.content.some((block) => block.type === "tool_use")
	);
}

function markSystemMessageCacheCheckpoint(message: MessageParam, cacheControl: CacheControlEphemeral): void {
	if (!Array.isArray(message.content)) return;
	const lastBlock = message.content[message.content.length - 1];
	if (
		lastBlock &&
		(lastBlock.type === "text" || lastBlock.type === "tool_addition" || lastBlock.type === "tool_removal")
	) {
		lastBlock.cache_control = cacheControl;
	}
}

/** Marks the last block that accepts `cache_control` (thinking blocks do not); false when none does. */
function markAssistantMessageCacheCheckpoint(
	blocks: ContentBlockParam[],
	cacheControl: CacheControlEphemeral,
): boolean {
	for (let index = blocks.length - 1; index >= 0; index--) {
		const block = blocks[index];
		if (block.type === "text" || block.type === "tool_use") {
			block.cache_control = cacheControl;
			return true;
		}
		if (block.type === "thinking" || block.type === "redacted_thinking") return false;
	}
	return false;
}

function markUserMessageCacheCheckpoint(message: MessageParam, cacheControl: CacheControlEphemeral): boolean {
	if (message.role !== "user") return false;
	if (Array.isArray(message.content)) {
		const lastBlock = message.content[message.content.length - 1];
		if (!isCacheableUserContentBlock(lastBlock)) return false;
		lastBlock.cache_control = cacheControl;
		return true;
	}
	if (typeof message.content === "string") {
		message.content = [{ type: "text", text: message.content, cache_control: cacheControl }];
		return true;
	}
	return false;
}

const ANTHROPIC_MESSAGE_EVENTS: ReadonlySet<string> = new Set([
	"message_start",
	"message_delta",
	"message_stop",
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
]);

function flushSseEvent(state: SseDecoderState): ServerSentEvent | null {
	if (!state.event && state.data.length === 0) {
		return null;
	}

	const event: ServerSentEvent = {
		event: state.event,
		data: state.data.join("\n"),
		raw: [...state.raw],
	};
	state.event = null;
	state.data = [];
	state.raw = [];
	return event;
}

function decodeSseLine(line: string, state: SseDecoderState): ServerSentEvent | null {
	if (line === "") {
		return flushSseEvent(state);
	}

	state.raw.push(line);
	if (line.startsWith(":")) {
		return null;
	}

	const delimiterIndex = line.indexOf(":");
	const fieldName = delimiterIndex === -1 ? line : line.slice(0, delimiterIndex);
	let value = delimiterIndex === -1 ? "" : line.slice(delimiterIndex + 1);
	if (value.startsWith(" ")) {
		value = value.slice(1);
	}

	if (fieldName === "event") {
		state.event = value;
	} else if (fieldName === "data") {
		state.data.push(value);
	}

	return null;
}

function nextLineBreakIndex(text: string): number {
	const carriageReturnIndex = text.indexOf("\r");
	const newlineIndex = text.indexOf("\n");
	if (carriageReturnIndex === -1) {
		return newlineIndex;
	}
	if (newlineIndex === -1) {
		return carriageReturnIndex;
	}
	return Math.min(carriageReturnIndex, newlineIndex);
}

function consumeLine(text: string): { line: string; rest: string } | null {
	const lineBreakIndex = nextLineBreakIndex(text);
	if (lineBreakIndex === -1) {
		return null;
	}

	let nextIndex = lineBreakIndex + 1;
	if (text[lineBreakIndex] === "\r" && text[nextIndex] === "\n") {
		nextIndex += 1;
	}

	return {
		line: text.slice(0, lineBreakIndex),
		rest: text.slice(nextIndex),
	};
}

async function* iterateSseMessages(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
	onBytes?: () => void,
): AsyncGenerator<ServerSentEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const state: SseDecoderState = { event: null, data: [], raw: [] };
	let buffer = "";

	try {
		while (true) {
			if (signal?.aborted) {
				throw new Error("Request was aborted");
			}

			const { value, done } = await reader.read();
			if (done) {
				break;
			}
			if (value.byteLength > 0) onBytes?.();

			buffer += decoder.decode(value, { stream: true });
			let consumed = consumeLine(buffer);
			while (consumed) {
				buffer = consumed.rest;
				const event = decodeSseLine(consumed.line, state);
				if (event) {
					yield event;
				}
				consumed = consumeLine(buffer);
			}
		}

		buffer += decoder.decode();
		let consumed = consumeLine(buffer);
		while (consumed) {
			buffer = consumed.rest;
			const event = decodeSseLine(consumed.line, state);
			if (event) {
				yield event;
			}
			consumed = consumeLine(buffer);
		}

		if (buffer.length > 0) {
			const event = decodeSseLine(buffer, state);
			if (event) {
				yield event;
			}
		}

		const trailingEvent = flushSseEvent(state);
		if (trailingEvent) {
			yield trailingEvent;
		}
	} finally {
		reader.releaseLock();
	}
}

async function* iterateAnthropicEvents(
	response: Response,
	signal?: AbortSignal,
	onTransportActivity?: () => void,
): AsyncGenerator<RawMessageStreamEvent> {
	if (!response.body) {
		throw new Error("Attempted to iterate over an Anthropic response with no body");
	}

	let sawMessageStart = false;
	let sawMessageEnd = false;

	for await (const sse of iterateSseMessages(response.body, signal, onTransportActivity)) {
		if (sse.event === "error") {
			let errorText = sse.data;
			const hintMs = extract429RetryAfterMs({ bodyText: sse.data });
			if (hintMs !== undefined) {
				errorText = appendRetryAfterMsMarker(errorText, hintMs);
			}
			throw attachProviderDiagnostic(new Error(errorText), anthropicProviderDiagnosticFromSseData(sse.data));
		}

		if (!ANTHROPIC_MESSAGE_EVENTS.has(sse.event ?? "")) {
			continue;
		}

		try {
			const event = parseJsonWithRepair<RawMessageStreamEvent>(sse.data);
			if (event.type === "message_start") {
				sawMessageStart = true;
			} else if (event.type === "message_stop") {
				sawMessageEnd = true;
			}
			yield event;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(
				`Could not parse Anthropic SSE event ${sse.event}: ${message}; data=${sse.data}; raw=${sse.raw.join("\\n")}`,
			);
		}
	}

	if (sawMessageStart && !sawMessageEnd) {
		throw new Error("Anthropic stream ended before message_stop");
	}
}

/**
 * Reads a forced request's stream up to its first content block, so an `event: error` refusal a keepalive
 * gateway sends after answering 200 is raised while the request can still be retried without
 * `tool_choice` (senpi#8636). The bytes read are parsed by the reader the turn itself uses, and the returned
 * response replays them before the rest of the body.
 */
async function primeAnthropicResponse(
	response: Response,
	signal?: AbortSignal,
	onTransportActivity?: () => void,
): Promise<Response> {
	if (!response.body) return response;
	const reader = response.body.getReader();
	const read: Uint8Array[] = [];
	// Activity is reported here, at the network read, both while priming and after it, so keepalive
	// frames before the first content refresh the silence bounds and replayed bytes are never counted.
	const pullInto = async (controller: ReadableStreamDefaultController<Uint8Array>, record: boolean) => {
		const next = await reader.read();
		if (next.done) return controller.close();
		if (next.value.byteLength > 0) onTransportActivity?.();
		if (record) read.push(next.value);
		controller.enqueue(next.value);
	};
	// No high-water mark, so nothing is read past what the probe asked for.
	const recording = new ReadableStream<Uint8Array>({ pull: (c) => pullInto(c, true) }, { highWaterMark: 0 });
	const probe = iterateAnthropicEvents(new Response(recording), signal);
	try {
		await primeStreamUntilContent(probe, (event) => event.type !== "message_start");
	} catch (error) {
		await reader.cancel(error);
		throw error;
	} finally {
		await probe.return(undefined);
	}
	const body = new ReadableStream<Uint8Array>(
		{
			start: (controller) => {
				for (const chunk of read) controller.enqueue(chunk);
			},
			pull: (controller) => pullInto(controller, false),
			cancel: (reason) => reader.cancel(reason),
		},
		{ highWaterMark: 0 },
	);
	const primed = new Response(body, {
		status: response.status,
		statusText: response.statusText,
		headers: response.headers,
	});
	responsesReportingOwnActivity.add(primed);
	return primed;
}

/** Primed responses whose transport activity is already reported at the network read. */
const responsesReportingOwnActivity = new WeakSet<Response>();

export type AnthropicStreamingToolCall = ToolCall & {
	partialJson: string;
	argumentParser: StreamingJsonAccumulator<ToolCall["arguments"]>;
};

export function appendAnthropicToolCallArguments(
	block: AnthropicStreamingToolCall,
	delta: string,
): ToolCall["arguments"] {
	block.partialJson += delta;
	block.arguments = block.argumentParser.append(delta);
	return block.arguments;
}

// Stop reason of Claude 5.6 and later when its output cannot match a strict tool schema. The reply holds only
// thinking, text before the failure, or nothing; Anthropic advises discarding it and sending the request again.
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs/output-that-never-matches
const SCHEMA_ENFORCEMENT_FAILED = "schema_enforcement_failed";
const STRICT_TOOLS_FALLBACK_DIAGNOSTIC = "anthropic_strict_tools_fallback";
const RESUMPTION_FAILED_DIAGNOSTIC = "anthropic_resumption_failed";
// A paused turn exists only here, so the agent-level retry cannot repeat a resuming request.
const RESUMING_REQUEST_RETRIES = 2;

function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function lastMessageCacheCheckpoint(messages: MessageParam[]): { index: number; block: number } | undefined {
	let block = -1;
	let checkpoint: { index: number; block: number } | undefined;
	for (const [index, { content }] of messages.entries()) {
		if (typeof content === "string") {
			block++;
			continue;
		}
		for (const value of content) {
			block++;
			if ("cache_control" in value && value.cache_control != null) checkpoint = { index, block };
		}
	}
	return checkpoint;
}

function matchesCachedMessages(original: MessageParam[], next: MessageParam[]): boolean {
	const checkpoint = lastMessageCacheCheckpoint(original);
	const nextCheckpoint = lastMessageCacheCheckpoint(next);
	// Anthropic searches back at most 20 blocks from the new cache breakpoint.
	if (
		!checkpoint ||
		!nextCheckpoint ||
		nextCheckpoint.block < checkpoint.block ||
		nextCheckpoint.block - checkpoint.block >= 20
	)
		return false;
	// An active effort marker can move after the appended question. Historical
	// effort markers inside the cached messages and the active effort both match.
	if (
		JSON.stringify((original.findLast(isEffortMarker) as { output_config?: unknown } | undefined)?.output_config) !==
		JSON.stringify((next.findLast(isEffortMarker) as { output_config?: unknown } | undefined)?.output_config)
	)
		return false;
	const throughCheckpoint = (messages: MessageParam[]) =>
		JSON.stringify(
			messages.slice(0, checkpoint.index + 1).map((message) => ({
				...message,
				content: Array.isArray(message.content)
					? message.content.map((block) => {
							const { cache_control: _mark, ...value } = block as ContentBlockParam & {
								cache_control?: unknown;
							};
							return value;
						})
					: [{ type: "text", text: message.content }],
			})),
		);
	return throughCheckpoint(original) === throughCheckpoint(next);
}

export const stream: StreamFunction<"anthropic-messages", AnthropicOptions> = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options?: AnthropicOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream({ captureBlocks: true });
	const normalizedContext = resolveTranscript(context, supportsMidConvoSystemMessages(model));

	(async () => {
		const providerThinkingLevel = managedEffortForRequest(model, options);
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api as Api,
			provider: model.provider,
			model: model.id,
			...(providerThinkingLevel === undefined ? {} : { providerThinkingLevel }),
			usage: emptyUsage(),
			stopReason: "pending",
			timestamp: Date.now(),
		};

		const serverFallbackAbort = new AbortController();
		let serverFallbackReceipt: ServerFallbackReceipt | undefined;
		const combinedAbort = combineAbortSignals([options?.signal, serverFallbackAbort.signal]);
		const requestSignal = combinedAbort.signal;
		let sentForcedToolChoice = false;
		let providerStreamError = false;
		try {
			let client: Anthropic;
			let usageModel = model;
			let inputTransformations: BetaInputTransformation[] | undefined;
			let openClient: (() => void) | undefined;

			if (options?.client) {
				client = options.client;
			} else {
				const apiKey = options?.apiKey;
				const optionsHeaders = providerHeadersToRecord(options?.headers);
				const federation = getAnthropicFederation(model, apiKey, optionsHeaders, options?.env);
				if (!federation) assertRequestAuth(model.provider, apiKey, optionsHeaders);

				let copilotDynamicHeaders: Record<string, string> | undefined;
				if (model.provider === "github-copilot") {
					const hasImages = hasCopilotVisionInput(normalizedContext.messages);
					copilotDynamicHeaders = buildCopilotDynamicHeaders({
						messages: normalizedContext.messages,
						hasImages,
					});
				}

				const cacheRetention = resolveCacheRetention(
					options?.cacheRetention ?? model.cacheRetention,
					options?.env,
					turnCanOutliveShortCache(model, options) ? "long" : "short",
				);
				const affinityKey =
					cacheRetention === "none" ? undefined : (options?.sessionAffinityKey ?? options?.sessionId);

				openClient = () => {
					client = createClient(
						model,
						apiKey,
						options?.interleavedThinking ?? true,
						shouldUseFineGrainedToolStreamingBeta(model, normalizedContext),
						options?.refusalFallbacks !== undefined && configuredBetaHeader(model, options) !== null,
						optionsHeaders,
						getAnthropicCompat(model).supportsGzipRequestBody
							? withGzipRequestBodies(options?.fetch)
							: options?.fetch,
						copilotDynamicHeaders,
						affinityKey,
						options?.env,
						federation,
					);
				};
				openClient();
			}
			const fallbackKey = unsignedThinkingFallbackKey(model, options?.sessionId);
			let unsignedThinkingReplay: UnsignedThinkingReplay =
				fallbackKey && unsignedThinkingTextReplayFallbacks.has(fallbackKey)
					? "text"
					: getAnthropicCompat(model).unsignedThinkingReplay;
			let demoteReferenceReplay = fallbackKey !== undefined && toolReferenceReplayFallbacks.has(fallbackKey);
			let requestReplaysReferences = false;
			const expiredSearchPrefix = fallbackKey === undefined ? undefined : `${fallbackKey}\u0000`;
			const expiredSearchIds = new Set<string>();
			if (expiredSearchPrefix !== undefined) {
				for (const key of expiredWebSearchReplays) {
					if (key.startsWith(expiredSearchPrefix)) expiredSearchIds.add(key.slice(expiredSearchPrefix.length));
				}
			}
			const thinkingRecovery = new ThinkingBindingRecovery(fallbackKey);
			let disablePreferredStrictTools = haveStrictToolsBeenRejected(options?.sessionId);
			let sentPreferredStrictTools = false;
			let lastSentParams: MessageCreateParamsStreaming | undefined;
			const createRequest = async () => {
				sentPreferredStrictTools = false;
				const replay = thinkingRecovery.strip(normalizedContext);
				let params = buildParams(
					model,
					replay.context,
					options,
					unsignedThinkingReplay,
					{
						bindReplayedThinking: thinkingRecovery.bindingAllowed,
						replayedThinkingRemoved: replay.removed,
					},
					disablePreferredStrictTools,
				);
				const nextParams = await options?.onPayload?.(params, model);
				if (nextParams !== undefined) {
					params = nextParams as MessageCreateParamsStreaming;
				}
				params = sanitizeAdaptiveThinkingPayload(model, params, options);
				params = sanitizeUnsupportedNativeTools(model, params);
				params = demoteUnavailableToolReferences(params);
				const withoutReferenceReplay = demoteToolReferenceReplay(params);
				requestReplaysReferences = withoutReferenceReplay !== params;
				if (demoteReferenceReplay) params = withoutReferenceReplay;
				params = demoteExpiredWebSearchReplay(params, expiredSearchIds);
				lastSentParams = params;
				params = sanitizeAnthropicToolPairs(params) as MessageCreateParamsStreaming;
				const payloadRequestMetadata = extractPayloadRequestMetadata(params);
				params = payloadRequestMetadata.params;
				const limitedTools = limitGitHubCopilotTools(model.provider, params.tools, params.tool_choice);
				if (limitedTools.omittedCount > 0) {
					params = { ...params, tools: limitedTools.tools };
					recordGitHubCopilotToolLimit(output, limitedTools.omittedCount);
				}
				sentPreferredStrictTools = hasPreferredStrictTools(replay.context, params);
				const requestOptions = {
					...(requestSignal ? { signal: requestSignal } : {}),
					...(options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
					maxRetries: 0,
					...(payloadRequestMetadata.headers ? { headers: payloadRequestMetadata.headers } : {}),
				};
				// Logged before the call: the SDK throws on a non-2xx, and a rejected attempt is the one worth rebuilding.
				const send = (body: MessageCreateParamsStreaming) => {
					if (options?.requireAnthropicPromptCache?.canExtend(model, options, body) === false) {
						throw new Error("Anthropic idle summary would change the cached prefix");
					}
					logAnthropicRequestShape(model, body);
					return awaitProviderTransport(
						() => client.beta.messages.create({ ...body, stream: true }, requestOptions).asResponse(),
						anthropicProviderDiagnosticFromError,
					);
				};
				const sent = await sendWithForcedToolChoiceFallback({
					target: model,
					params,
					acceptsForcedToolChoice: getAnthropicCompat(model).supportsForcedToolChoice,
					isForced: isForcedAnthropicToolChoice,
					send,
					prime: (response) => primeAnthropicResponse(response, requestSignal, options?.onTransportActivity),
				});
				if (options?.onAnthropicPromptCacheRequest) {
					const { stream: _stream, max_tokens: _maxTokens, ...prefix } = sent.params;
					// max_tokens=0 accepts adaptive thinking and automatic tool choice. Changing a
					// rejected option would defeat the refresh and can rewrite the entire prompt.
					if (
						prefix.thinking?.type !== "enabled" &&
						prefix.output_config?.format === undefined &&
						!isForcedAnthropicToolChoice(sent.params.tool_choice) &&
						lastMessageCacheCheckpoint(prefix.messages) !== undefined
					) {
						const cacheInputs = (body: MessageCreateParamsStreaming) =>
							JSON.stringify([
								body.system,
								body.tools,
								body.thinking,
								body.output_config,
								body.tool_choice,
								body.metadata,
								body.context_management,
								body.cache_control,
								body.betas?.filter((beta) => beta !== RESUMPTION_BETA),
							]);
						const identity = cacheInputs(sent.params);
						const routeHeaders = JSON.stringify(options.headers);
						const transport = client;
						options.onAnthropicPromptCacheRequest({
							warm: async (signal, timeoutMs) => {
								signal.throwIfAborted();
								const body = { ...prefix, max_tokens: 0 };
								if (options.onPayload) {
									// Give current request policy a chance to refuse the ping. A hook
									// that changes the saved request would invalidate its cache proof.
									const draft = structuredClone({
										...body,
										...(requestOptions.headers && { headers: requestOptions.headers }),
									});
									const expected = JSON.stringify(draft);
									const checked = await options.onPayload(draft, model);
									if (JSON.stringify(checked ?? draft) !== expected) {
										throw new Error("Anthropic idle refresh policy changed the cached request");
									}
									signal.throwIfAborted();
								}
								const { usage } = await transport.beta.messages.create(body, {
									...requestOptions,
									signal,
									timeout: timeoutMs,
								});
								return {
									supported: true,
									usage: {
										input: usage.input_tokens,
										output: usage.output_tokens,
										cacheRead: usage.cache_read_input_tokens ?? 0,
										cacheWrite: usage.cache_creation_input_tokens ?? 0,
									},
									usageRaw: usage,
								};
							},
							canExtend: (target, nextOptions, payload) => {
								const next = payload as MessageCreateParamsStreaming;
								return (
									target.baseUrl === model.baseUrl &&
									next.model === prefix.model &&
									nextOptions?.apiKey === options.apiKey &&
									JSON.stringify(nextOptions?.headers) === routeHeaders &&
									cacheInputs(next) === identity &&
									matchesCachedMessages(prefix.messages, next.messages)
								);
							},
						});
					}
				}

				return { params: sent.params, response: sent.result, send };
			};
			// True when the error names web search payloads this request had not demoted yet.
			const markNewlyExpiredSearches = (error: unknown): boolean => {
				if (!isExpiredWebSearchContentError(error) || lastSentParams === undefined) return false;
				const newlyExpired = expiredWebSearchReplayIds(lastSentParams, error).filter(
					(id) => !expiredSearchIds.has(id),
				);
				for (const id of newlyExpired) {
					expiredSearchIds.add(id);
					if (expiredSearchPrefix !== undefined) expiredWebSearchReplays.add(expiredSearchPrefix + id);
				}
				return newlyExpired.length > 0;
			};
			// Claude refused this request's strict tools: the rebuild sends its `strict: "prefer"` tools non-strict.
			const rejectPreferredStrictTools = (error: unknown): boolean => {
				if (
					disablePreferredStrictTools ||
					!sentPreferredStrictTools ||
					!(error instanceof Anthropic.APIError) ||
					error.status !== 400 ||
					error.type !== "invalid_request_error"
				) {
					return false;
				}
				const reason = strictToolRejectionReason(error.message);
				if (reason === undefined) return false;
				disablePreferredStrictTools = true;
				markStrictToolsRejected(options?.sessionId);
				appendAssistantMessageDiagnostic(output, {
					type: STRICT_TOOLS_FALLBACK_DIAGNOSTIC,
					timestamp: Date.now(),
					error: { message: error.message },
					details: { reason },
				});
				logAnthropicRecovery(model, reason, {});
				return true;
			};
			const thinkingBindingFailure = (error: Error): Error =>
				attachProviderDiagnostic(
					thinkingBindingUnrecoverableError(error),
					anthropicProviderDiagnosticFromError(error),
				);
			// senpi#5587: rebuild once on the same model without the signed thinking the API bound elsewhere.
			const rejectBoundThinking = (error: Error): void => {
				const removed = thinkingRecovery.rejectReplayedThinking(normalizedContext.messages);
				if (removed === 0) throw thinkingBindingFailure(error);
				appendAssistantMessageDiagnostic(output, {
					type: THINKING_BINDING_RECOVERY_DIAGNOSTIC,
					timestamp: Date.now(),
					details: {
						removedThinkingBlocks: removed,
						message: "Retried without earlier reasoning the provider bound to a different conversation.",
					},
				});
				logAnthropicRecovery(model, "thinking_binding_mismatch", { removedThinkingBlocks: removed });
			};
			// A rebuild can expose a different rejection. Each pass must consume a new
			// fallback or at least one previously unseen expired search ID.
			const createWithReplayRecovery = async () => {
				for (;;) {
					try {
						return await createRequest();
					} catch (error) {
						if (isThinkingBindingMismatchError(error)) {
							rejectBoundThinking(error);
						} else if (
							thinkingRecovery.bindingAllowed &&
							lastSentParams?.thinking &&
							"block_binding" in lastSentParams.thinking &&
							isThinkingBindingControlRefusedError(error)
						) {
							thinkingRecovery.refuseBinding();
						} else if (unsignedThinkingReplay !== "text" && isInvalidUnsignedThinkingSignatureError(error)) {
							unsignedThinkingReplay = "text";
							if (fallbackKey) unsignedThinkingTextReplayFallbacks.add(fallbackKey);
						} else if (
							!demoteReferenceReplay &&
							requestReplaysReferences &&
							isToolReferenceNotFoundError(error)
						) {
							demoteReferenceReplay = true;
							if (fallbackKey) toolReferenceReplayFallbacks.add(fallbackKey);
						} else if (!rejectPreferredStrictTools(error) && !markNewlyExpiredSearches(error)) {
							throw error;
						}
					}
				}
			};
			let requestOutcome: Awaited<ReturnType<typeof createRequest>>;
			try {
				requestOutcome = await retryProviderRequest(createWithReplayRecovery, {
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: requestSignal,
				});
			} catch (error) {
				// The SDK rejects HTTP failures instead of returning a Response, so a
				// rejected request never reached onResponse. Deliver the numeric status
				// once, after every internal retry, before the caller handles the error;
				// errors without a status (network, aborts) report nothing rather than
				// a fabricated code.
				const status = httpStatusOfError(error);
				if (status !== undefined) {
					await options?.onResponse?.({ status, headers: {} }, model);
				}
				throw error;
			}
			const { params: sentParams, response, send } = requestOutcome;
			sentForcedToolChoice = isForcedAnthropicToolChoice(sentParams.tool_choice);
			// senpi#3399: with `thinking.display: "summarized"` a streamed thinking block is the
			// summary, not the billed reasoning itself, which ran before the first summary chunk.
			// The sent params are the contract: only a request that asked for summaries earns the marker.
			const thinkingConfig = sentParams.thinking;
			const summarizedThinkingRequested =
				thinkingConfig !== undefined && "display" in thinkingConfig && thinkingConfig.display === "summarized";
			await options?.onResponse?.({ status: response.status, headers: headersToRecord(response.headers) }, model);
			stream.push({ type: "start", partial: output });

			type Block =
				| (ThinkingContent & { index?: number })
				| (TextContent & { index?: number })
				| (AnthropicStreamingToolCall & { index?: number })
				| (ProviderNativeContent & { partialJson?: string; index?: number });
			const blocks = output.content as Block[];

			let settledUsage: Usage | undefined;
			let requestUsage = output.usage;
			const reportUsage = () => {
				output.usage = settledUsage ? addRequestUsage(settledUsage, requestUsage) : requestUsage;
			};
			const resumeTurn = async (resumingParams: MessageCreateParamsStreaming) => {
				let resumed: Response;
				try {
					resumed = await retryProviderRequest(() => send(resumingParams), {
						maxRetries: Math.max(options?.maxRetries ?? 0, RESUMING_REQUEST_RETRIES),
						maxRetryDelayMs: options?.maxRetryDelayMs,
						signal: requestSignal,
					});
				} catch (error) {
					if (requestSignal?.aborted) throw error;
					appendAssistantMessageDiagnostic(output, {
						type: RESUMPTION_FAILED_DIAGNOSTIC,
						timestamp: Date.now(),
						error: extractDiagnosticError(error),
					});
					return undefined;
				}
				settledUsage = output.usage;
				requestUsage = emptyUsage();
				await options?.onResponse?.({ status: resumed.status, headers: headersToRecord(resumed.headers) }, model);
				return iterateAnthropicEvents(resumed, requestSignal, options?.onTransportActivity);
			};

			const onBytes = responsesReportingOwnActivity.has(response) ? undefined : options?.onTransportActivity;
			const firstEvents = iterateAnthropicEvents(response, requestSignal, onBytes);
			const maxResumes = resumeLimit(model, options);
			for await (const event of observeStreamErrors(
				maxResumes > 0 ? resumeAnthropicEvents(firstEvents, sentParams, maxResumes, resumeTurn) : firstEvents,
				(streamError) => {
					if (
						!(
							streamError instanceof Error &&
							streamError.message === "Anthropic stream ended before message_stop"
						)
					) {
						providerStreamError = true;
					}
				},
			)) {
				await options?.onProviderStreamEvent?.(event, model);
				if (event.type === "message_start") {
					output.responseId = event.message.id;
					const transformations = event.message.input_transformations;
					if (Array.isArray(transformations)) inputTransformations = transformations;
					// Relays may report a renamed model for the same deployment, so the requested id stays
					// on the message (signed thinking keeps replaying) and the reported id is recorded
					// separately. A served model that is one of the request's allowed server-side
					// fallbacks is a real substitution: it becomes the message model, as the fork's
					// fallback-boundary replay and receipts expect.
					const responseModel = event.message.model;
					if (responseModel !== model.id) output.responseModel = responseModel;
					const fallback =
						responseModel === model.id
							? undefined
							: model.compat?.allowedFallbackModels?.find((candidate) =>
									typeof candidate === "string"
										? candidate === responseModel
										: candidate.provider === model.provider && candidate.model === responseModel,
								);
					if (fallback !== undefined) output.model = responseModel;
					const fallbackCost = typeof fallback === "string" ? undefined : fallback?.cost;
					usageModel = fallbackCost ? { ...model, id: responseModel, cost: fallbackCost } : model;
					// Capture initial token usage from message_start event
					// This ensures we have input token counts even if the stream is aborted early
					requestUsage.input = event.message.usage.input_tokens || 0;
					requestUsage.output = event.message.usage.output_tokens || 0;
					requestUsage.cacheRead = event.message.usage.cache_read_input_tokens || 0;
					requestUsage.cacheWrite = event.message.usage.cache_creation_input_tokens || 0;
					requestUsage.cacheWrite1h = event.message.usage.cache_creation?.ephemeral_1h_input_tokens || 0;
					// Anthropic doesn't provide total_tokens, compute from components
					requestUsage.totalTokens =
						requestUsage.input + requestUsage.output + requestUsage.cacheRead + requestUsage.cacheWrite;
					calculateCost(model, requestUsage);
					reportUsage();
					const stickyReceipt =
						options?.abortServerSideFallback === true
							? parseStickyFallbackReceipt(event.message.usage, sentParams.model, event.message.model)
							: undefined;
					if (stickyReceipt !== undefined) {
						serverFallbackReceipt = stickyReceipt;
						serverFallbackAbort.abort();
						break;
					}
				} else if (event.type === "content_block_start") {
					const receipt = parseServerFallbackReceipt(event.content_block);
					if (receipt !== undefined) {
						if (options?.abortServerSideFallback === true) {
							serverFallbackReceipt = receipt;
							serverFallbackAbort.abort();
							break;
						}
						usageModel = applyServerFallbackContinuation(output, model, receipt);
					}
					if (event.content_block.type === "text") {
						const block: Block = {
							type: "text",
							text: event.content_block.text ?? "",
							index: event.index,
						};
						output.content.push(block);
						stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
					} else if (event.content_block.type === "thinking") {
						const block: Block = {
							type: "thinking",
							thinking: event.content_block.thinking ?? "",
							thinkingSignature: event.content_block.signature ?? "",
							index: event.index,
						};
						output.content.push(block);
						stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
					} else if (event.content_block.type === "redacted_thinking") {
						const block: Block = {
							type: "thinking",
							thinking: "[Reasoning redacted]",
							thinkingSignature: event.content_block.data,
							redacted: true,
							index: event.index,
						};
						output.content.push(block);
						stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
					} else if (event.content_block.type === "tool_use") {
						const block: Block = {
							type: "toolCall",
							id: event.content_block.id,
							name: event.content_block.name,
							arguments: isRecord(event.content_block.input)
								? (event.content_block.input as ToolCall["arguments"])
								: {},
							partialJson: "",
							argumentParser: new StreamingJsonAccumulator<ToolCall["arguments"]>(),
							index: event.index,
						};
						output.content.push(block);
						stream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output });
					} else {
						const block: Block = {
							type: "providerNative",
							subtype: event.content_block.type,
							raw: event.content_block,
							index: event.index,
						};
						output.content.push(block);
						pushAssistantProgress(stream, {
							type: "message_block_state",
							contentIndex: output.content.length - 1,
							phase: "insert",
							block,
						});
					}
				} else if (event.type === "content_block_delta") {
					if (event.delta.type === "text_delta") {
						const index = blocks.findIndex((b) => b.index === event.index);
						const block = blocks[index];
						if (block && block.type === "text") {
							block.text += event.delta.text;
							stream.push({
								type: "text_delta",
								contentIndex: index,
								delta: event.delta.text,
								partial: output,
							});
						}
					} else if (event.delta.type === "thinking_delta") {
						const index = blocks.findIndex((b) => b.index === event.index);
						const block = blocks[index];
						if (block && block.type === "thinking") {
							block.thinking += event.delta.thinking;
							stream.push({
								type: "thinking_delta",
								contentIndex: index,
								delta: event.delta.thinking,
								partial: output,
							});
						}
					} else if (event.delta.type === "input_json_delta") {
						const index = blocks.findIndex((b) => b.index === event.index);
						const block = blocks[index];
						if (block && block.type === "toolCall") {
							appendAnthropicToolCallArguments(block, event.delta.partial_json);
							stream.push({
								type: "toolcall_delta",
								contentIndex: index,
								delta: event.delta.partial_json,
								partial: output,
							});
						} else if (block && block.type === "providerNative" && isProviderNativeToolUseBlock(block.raw)) {
							// Server-side tool blocks (server_tool_use) stream their input
							// the same way tool_use does; the block captured at
							// content_block_start still has `input: {}`.
							block.partialJson = (block.partialJson ?? "") + event.delta.partial_json;
						}
					} else if (event.delta.type === "signature_delta") {
						const index = blocks.findIndex((b) => b.index === event.index);
						const block = blocks[index];
						if (block && block.type === "thinking") {
							block.thinkingSignature = block.thinkingSignature || "";
							block.thinkingSignature += event.delta.signature;
							pushAssistantProgress(stream, {
								type: "message_block_metadata",
								contentIndex: index,
								thinkingSignatureDelta: event.delta.signature,
							});
						}
					}
				} else if (event.type === "content_block_stop") {
					const index = blocks.findIndex((b) => b.index === event.index);
					const block = blocks[index];
					if (block) {
						delete block.index;
						if (block.type === "text") {
							stream.push({
								type: "text_end",
								contentIndex: index,
								content: block.text,
								partial: output,
							});
						} else if (block.type === "thinking") {
							stream.push({
								type: "thinking_end",
								contentIndex: index,
								content: block.thinking,
								partial: output,
							});
						} else if (block.type === "toolCall") {
							block.arguments = block.argumentParser.replace(block.partialJson);
							// Finalize in-place and strip the scratch buffer so replay only
							// carries parsed arguments.
							delete (block as { partialJson?: string }).partialJson;
							delete (block as { argumentParser?: unknown }).argumentParser;
							stream.push({
								type: "toolcall_end",
								contentIndex: index,
								toolCall: block,
								partial: output,
							});
						} else if (block.type === "providerNative") {
							const partialJson = block.partialJson;
							delete block.partialJson;
							if (partialJson !== undefined && isRecord(block.raw)) {
								block.raw = { ...block.raw, input: parseStreamingJson(partialJson) };
							}
							pushAssistantProgress(stream, {
								type: "message_block_state",
								contentIndex: index,
								phase: "end",
								block,
							});
						}
					}
				} else if (event.type === "message_delta") {
					const transformations = event.input_transformations;
					if (Array.isArray(transformations)) inputTransformations = transformations;
					if (event.delta.stop_reason) {
						output.rawStopReason = event.delta.stop_reason;
						const stopReasonResult = mapStopReason(event.delta.stop_reason, event.delta.stop_details);
						output.stopReason = stopReasonResult.stopReason;
						if (stopReasonResult.errorMessage) {
							output.errorMessage = stopReasonResult.errorMessage;
						}
						if (stopReasonResult.stopDetails) {
							output.stopDetails = stopReasonResult.stopDetails;
						}
					}
					// Only update usage fields if present (not null).
					// Preserves input_tokens from message_start when proxies omit it in message_delta.
					if (event.usage) {
						if (event.usage.input_tokens != null) {
							requestUsage.input = event.usage.input_tokens;
						}
						if (event.usage.output_tokens != null) {
							requestUsage.output = event.usage.output_tokens;
						}
						if (event.usage.cache_read_input_tokens != null) {
							requestUsage.cacheRead = event.usage.cache_read_input_tokens;
						}
						if (event.usage.cache_creation_input_tokens != null) {
							requestUsage.cacheWrite = event.usage.cache_creation_input_tokens;
						}
						// Vercel AI Gateway includes the TTL breakdown in deltas, though the SDK only types it on message_start.
						const cacheCreation = (
							event.usage as typeof event.usage & { cache_creation?: { ephemeral_1h_input_tokens?: number } }
						).cache_creation;
						if (cacheCreation?.ephemeral_1h_input_tokens != null) {
							requestUsage.cacheWrite1h = cacheCreation.ephemeral_1h_input_tokens;
						}
						// Anthropic reports reasoning tokens as a subset of output tokens.
						const thinkingTokens = event.usage.output_tokens_details?.thinking_tokens;
						if (thinkingTokens != null) {
							requestUsage.reasoning = thinkingTokens;
						}
					}
					// Anthropic doesn't provide total_tokens, compute from components
					requestUsage.totalTokens =
						requestUsage.input + requestUsage.output + requestUsage.cacheRead + requestUsage.cacheWrite;
					calculateCost(usageModel, requestUsage);
					reportUsage();
				}
			}

			if (options?.signal?.aborted) {
				throw new Error("Request was aborted");
			}

			if (serverFallbackReceipt !== undefined) {
				applyServerFallbackAbort(output, serverFallbackReceipt);
			}

			if (output.stopReason === "pending") {
				throw new Error("Anthropic stream ended without a stop reason");
			}
			if (output.rawStopReason === SCHEMA_ENFORCEMENT_FAILED && sentPreferredStrictTools) {
				// The reply is unusable and must be sent again (the error is retryable). The session's preferred strict
				// tools go non-strict from now on, so the next attempt cannot fail the same way.
				markStrictToolsRejected(options?.sessionId);
				appendAssistantMessageDiagnostic(output, {
					type: STRICT_TOOLS_FALLBACK_DIAGNOSTIC,
					timestamp: Date.now(),
					details: { reason: SCHEMA_ENFORCEMENT_FAILED },
				});
			}
			if (output.stopReason === "aborted" || output.stopReason === "error") {
				throw new Error(output.errorMessage || "An unknown error occurred");
			}
			if (inputTransformations && inputTransformations.length > 0) {
				appendAssistantMessageDiagnostic(output, {
					type: "anthropic_input_transformations",
					timestamp: Date.now(),
					details: {
						transformations: inputTransformations.map((transformation) => ({
							type: transformation.type ?? undefined,
							path: transformation.path ?? undefined,
							reason: transformation.reason ?? undefined,
						})),
					},
				});
			}

			// senpi#3399: mark usage so the timing window starts at the response start instead of the
			// first summary chunk. A reasoning count (output_tokens_details.thinking_tokens) already
			// implies the same window on its own, and redacted thinking never streams a summary.
			if (
				summarizedThinkingRequested &&
				output.content.some((block) => block.type === "thinking" && !block.redacted)
			) {
				output.usage.reasoningSummarized = true;
			}

			combinedAbort.cleanup();
			stream.push({ type: "done", reason: output.stopReason, message: output });
			stream.end();
		} catch (error) {
			combinedAbort.cleanup();
			for (const block of output.content) {
				delete (block as { index?: number }).index;
				// An aborted stream never reaches content_block_stop; keep whatever
				// provider-native input accumulated, mirroring toolCall's partial
				// arguments.
				const scratch = (block as { partialJson?: string }).partialJson;
				if (block.type === "providerNative" && scratch !== undefined && isRecord(block.raw)) {
					block.raw = { ...block.raw, input: parseStreamingJson(scratch) };
				}
				// partialJson is only a streaming scratch buffer; never persist it.
				delete (block as { partialJson?: string }).partialJson;
			}
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			let errorMessage = error instanceof Error ? error.message : JSON.stringify(error);
			// When a 429 or 503 SDK error carries response headers, extract the server's
			// retry-after hint and append the canonical marker so the orchestration
			// layer can recover the full delay. A 503 names its wait only in the headers;
			// its text is not rate-limit prose.
			const status = error instanceof Error ? (error as { status?: unknown }).status : undefined;
			if (status === 429 || status === 503) {
				const sdkHeaders = (error as { headers?: Headers }).headers;
				if (sdkHeaders instanceof Headers) {
					const hintMs = extract429RetryAfterMs({
						status: 429,
						headers: sdkHeaders,
						bodyText: status === 429 ? errorMessage : "",
					});
					if (hintMs !== undefined) {
						errorMessage = appendRetryAfterMsMarker(errorMessage, hintMs);
					}
				}
			}
			const failure = normalizeAnthropicRetryFailure(error);
			appendAssistantMessageDiagnostic(output, {
				type: "provider_retry_failure",
				timestamp: Date.now(),
				details: {
					kind: failure.kind,
					...(failure.statusCode !== undefined ? { statusCode: failure.statusCode } : {}),
					...(failure.providerCodes !== undefined ? { providerCodes: failure.providerCodes } : {}),
					...(failure.retryAfterMs !== undefined ? { retryAfterMs: failure.retryAfterMs } : {}),
					...(failure.shouldRetry !== undefined ? { shouldRetry: failure.shouldRetry } : {}),
				},
			});
			const providerDiagnostic = output.stopReason === "error" ? readProviderDiagnostic(error) : undefined;
			if (providerDiagnostic !== undefined) output.providerDiagnostic = providerDiagnostic;
			if (providerStreamError) {
				recordForcedToolChoiceStreamError(output, sentForcedToolChoice, error);
			}
			output.errorMessage = withGitHubCopilotFailureNote(
				formatGitHubCopilotToolLimitError(output, errorMessage),
				model.provider,
				error,
			);
			stream.push({ type: "error", reason: output.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

/**
 * Opus-specific feature checks use provider model ids because those behaviors
 * are model-tier details, not custom-provider compatibility toggles.
 */
function getModelMatchCandidates(model: Pick<Model<"anthropic-messages">, "id" | "name">): string[] {
	return [model.id, model.name].flatMap((value) => {
		const lower = value.toLowerCase();
		return [lower, lower.replace(/[\s_.:]+/g, "-")];
	});
}

function matchesModelMarker(
	model: Pick<Model<"anthropic-messages">, "id" | "name">,
	markers: readonly string[],
): boolean {
	const candidates = getModelMatchCandidates(model);
	return candidates.some((candidate) => markers.some((marker) => candidate.includes(marker)));
}

function supportsNativeXhighEffort(model: Pick<Model<"anthropic-messages">, "id" | "name">): boolean {
	return matchesModelMarker(model, NATIVE_XHIGH_EFFORT_MODEL_MARKERS);
}

/** True when the model cannot accept `thinking: {type: "disabled"}` on the wire. */
function cannotDisableThinking(
	model: Model<"anthropic-messages">,
	compat: { supportsDisabledThinking: boolean },
): boolean {
	if (!compat.supportsDisabledThinking || isKimiK31Pro(model)) return true;
	return matchesModelMarker(model, DISABLED_THINKING_REJECTING_MODEL_MARKERS);
}

function isKimiK31Pro(model: Model<"anthropic-messages">): boolean {
	return /(?:^|\/)(?:kimi-)?k3\.1-pro(?:-highspeed)?$/i.test(model.id);
}

/**
 * Effort a per-message-effort request runs at, which is also the active marker and the level recorded
 * on the reply: the caller's effort with thinking on, `low` for a thinking-off turn on a family that
 * cannot disable thinking, and none when thinking is actually disabled (senpi#2912).
 */
function managedEffortForRequest(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions | undefined,
): AnthropicEffort | undefined {
	if (model.compat?.supportsMidConvoEffort !== true) return undefined;
	if (options?.thinkingEnabled === false) {
		return cannotDisableThinking(model, getAnthropicCompat(model)) ? "low" : undefined;
	}
	return options?.effort ?? "high";
}

function isEffortMarker(message: MessageParam): boolean {
	return (
		message.role === "system" &&
		Array.isArray(message.content) &&
		message.content.length === 0 &&
		(message as { output_config?: { effort?: unknown } }).output_config?.effort !== undefined
	);
}

function disableThinkingForRequest(
	params: MessageCreateParamsStreaming,
	model: Model<"anthropic-messages">,
	compat: { supportsDisabledThinking: boolean },
): void {
	// A degraded/disabled turn must not retain the caller's higher effort.
	delete (params as { output_config?: unknown }).output_config;
	if (cannotDisableThinking(model, compat)) {
		delete params.thinking;
		if (supportsAdaptiveThinking(model)) {
			params.output_config = { effort: "low" } as NonNullable<MessageCreateParamsStreaming["output_config"]>;
		}
		return;
	}
	params.thinking = { type: "disabled" };
	// Per-message effort is rejected alongside disabled thinking (senpi#1399).
	params.messages = params.messages.filter((message) => !isEffortMarker(message));
}

function supportsAdaptiveThinking(model: Model<"anthropic-messages">): boolean {
	if (model.compat?.forceAdaptiveThinking !== undefined) {
		return model.compat.forceAdaptiveThinking;
	}
	return matchesModelMarker(model, ADAPTIVE_THINKING_MODEL_MARKERS);
}

/**
 * Map ThinkingLevel to Anthropic effort levels for adaptive thinking.
 * Note: effort "max" is available on all adaptive-thinking Claude models, while native
 * "xhigh" is only available on Opus 4.7/4.8, Opus 5, Sonnet 5, and Fable 5.
 */
function mapThinkingLevelToEffort(
	model: Model<"anthropic-messages">,
	level: SimpleStreamOptions["reasoning"],
): AnthropicEffort {
	const mapped = level ? model.thinkingLevelMap?.[level] : undefined;
	if (typeof mapped === "string") return mapped as AnthropicEffort;

	switch (level) {
		case "minimal":
		case "low":
			return "low";
		case "medium":
			return "medium";
		case "high":
			return "high";
		case "xhigh":
			// Only called for adaptive models, so the floor is the adaptive ladder's top
			// tier (`max`), never `high` — degrading xhigh to high silently under-thinks.
			return supportsNativeXhighEffort(model) ? "xhigh" : "max";
		case "max":
			return "max";
		default:
			return "high";
	}
}

export const streamSimple: StreamFunction<"anthropic-messages", SimpleStreamOptions> = (
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const apiKey = options?.apiKey;
	const optionsHeaders = providerHeadersToRecord(options?.headers);
	if (!getAnthropicFederation(model, apiKey, optionsHeaders, options?.env)) {
		assertRequestAuth(model.provider, apiKey, optionsHeaders);
	}

	const explicitMaxTokens = options?.maxTokens;
	const withSimpleOptions = (next: AnthropicOptions): AnthropicOptions => {
		simpleExplicitMaxTokens.set(next, explicitMaxTokens);
		return next;
	};

	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
		onAnthropicPromptCacheRequest: options?.onAnthropicPromptCacheRequest,
		requireAnthropicPromptCache: options?.requireAnthropicPromptCache,
		// buildBaseOptions always fills in maxTokens, so only the caller's own value counts as a cap.
		maxResumes: options?.maxTokens === undefined ? DEFAULT_MAX_RESUMES : 0,
	} satisfies AnthropicOptions;
	if (!options?.reasoning) {
		return stream(
			model,
			context,
			withSimpleOptions({
				...base,
				thinkingEnabled: false,
			}),
		);
	}

	// For models with adaptive thinking: use an effort level.
	// For older models: use budget-based thinking.
	if (supportsAdaptiveThinking(model)) {
		const effort = mapThinkingLevelToEffort(model, options.reasoning);
		return stream(
			model,
			context,
			withSimpleOptions({
				...base,
				thinkingEnabled: true,
				effort,
			}),
		);
	}

	// Undefined means the caller did not request an output cap; let the helper use the model cap.
	// Do not coerce to 0 here, or the thinking budget would become the entire max_tokens value.
	const adjusted = adjustMaxTokensForThinking(
		base.maxTokens,
		model.maxTokens,
		options.reasoning,
		options.thinkingBudgets,
	);

	const maxTokens = clampMaxTokensToContext(model, context, adjusted.maxTokens);

	return stream(
		model,
		context,
		withSimpleOptions({
			...base,
			maxTokens,
			thinkingEnabled: true,
			thinkingBudgetTokens: Math.min(adjusted.thinkingBudget, Math.max(0, maxTokens - 1024)),
		}),
	);
};

function createClient(
	model: Model<"anthropic-messages">,
	apiKey: string | undefined,
	interleavedThinking: boolean,
	useFineGrainedToolStreamingBeta: boolean,
	useServerSideFallbackBeta: boolean,
	optionsHeaders?: Record<string, string>,
	fetch?: typeof globalThis.fetch,
	dynamicHeaders?: Record<string, string>,
	affinityKey?: string,
	env?: ProviderEnv,
	federation?: AnthropicFederationConfig,
): Anthropic {
	// Adaptive thinking models have interleaved thinking built in, so skip the beta header.
	const needsInterleavedBeta = interleavedThinking && !supportsAdaptiveThinking(model);
	const betaFeatures: string[] = [];
	if (useFineGrainedToolStreamingBeta) {
		betaFeatures.push(FINE_GRAINED_TOOL_STREAMING_BETA);
	}
	if (needsInterleavedBeta) {
		betaFeatures.push(INTERLEAVED_THINKING_BETA);
	}
	if (useServerSideFallbackBeta) {
		betaFeatures.push(SERVER_SIDE_FALLBACK_BETA);
	}

	if (model.provider === "cloudflare-ai-gateway") {
		const client = new PiAnthropic({
			apiKey: null,
			authToken: null,
			baseURL: resolveCloudflareBaseUrl(model, env),
			dangerouslyAllowBrowser: true,
			fetch,
			defaultHeaders: sanitizeAdaptiveThinkingHeaders(
				model,
				mergeHeaders(
					{
						accept: "application/json",
						"anthropic-dangerous-direct-browser-access": "true",
						"cf-aig-authorization": `Bearer ${apiKey}`,
						"x-api-key": null,
						Authorization: null,
						...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
					},
					model.headers,
					optionsHeaders,
				),
			),
		});

		return client;
	}

	// Copilot: Bearer auth, selective betas.
	if (model.provider === "github-copilot") {
		const client = new PiAnthropic({
			apiKey: null,
			authToken: apiKey,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch,
			defaultHeaders: sanitizeAdaptiveThinkingHeaders(
				model,
				mergeClientHeaders(
					model,
					{
						accept: "application/json",
						"anthropic-dangerous-direct-browser-access": "true",
						...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
					},
					model.headers,
					dynamicHeaders,
					optionsHeaders,
				),
			),
		});

		return client;
	}

	// API key, header-owned auth, or workload identity federation.
	const affinityCompat = getAnthropicCompat(model);
	const sessionAffinityHeaders: Record<string, string | null> = {};
	if (affinityKey && affinityCompat.sendSessionAffinityHeaders) {
		// OpenRouter routes prompt-cache affinity through its own header name and
		// rejects x-session-affinity (earendil-works/pi#9102).
		const header = affinityCompat.sessionAffinityFormat === "openrouter" ? "x-session-id" : "x-session-affinity";
		sessionAffinityHeaders[header] = affinityKey;
	}
	const defaultHeaders = sanitizeAdaptiveThinkingHeaders(
		model,
		mergeClientHeaders(
			model,
			{
				accept: "application/json",
				"anthropic-dangerous-direct-browser-access": "true",
				...(betaFeatures.length > 0 ? { "anthropic-beta": betaFeatures.join(",") } : {}),
			},
			sessionAffinityHeaders,
			model.headers,
			optionsHeaders,
		),
	);
	if (federation) {
		const key = JSON.stringify([model.baseUrl, federation]);
		if (federationClient?.key !== key || federationClient.fetch !== fetch) {
			const client = new PiAnthropic({
				apiKey: null,
				authToken: null,
				config: federation,
				baseURL: model.baseUrl,
				dangerouslyAllowBrowser: true,
				fetch,
			});
			federationClient = { key, fetch, client };
		}
		return federationClient.client.withOptions({ defaultHeaders });
	}

	return new PiAnthropic({
		apiKey: apiKey ?? null,
		authToken: null,
		baseURL: model.baseUrl,
		dangerouslyAllowBrowser: true,
		fetch,
		defaultHeaders,
	});
}

export function buildAnthropicWarmPromptCacheParams(
	model: Model<"anthropic-messages">,
	context: Context,
	options?: AnthropicOptions,
): MessageCreateParamsNonStreaming {
	// Public fork entry (warmPromptCache, cache-keepalive): accepts a raw Context and builds
	// the same transcript the turn's stream() resolves, so the warmed prefix matches.
	const transcript = resolveTranscript(normalizeContext(context), supportsMidConvoSystemMessages(model));
	const params = buildParams(model, transcript, {
		...options,
		maxTokens: 0,
		thinkingEnabled: undefined,
		toolChoice: undefined,
	});
	const {
		stream: _stream,
		thinking: _thinking,
		output_config: _outputConfig,
		tool_choice: _toolChoice,
		...nonStreaming
	} = params;
	return sanitizeAnthropicToolPairs({
		...nonStreaming,
		max_tokens: 0,
	}) as MessageCreateParamsNonStreaming;
}

function configuredBetaHeader(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions | undefined,
): string | null | undefined {
	let configured: string | null | undefined;
	for (const headers of [model.headers, options?.headers]) {
		for (const [name, value] of Object.entries(headers ?? {})) {
			if (name.toLowerCase() === "anthropic-beta") configured = value;
		}
	}
	return configured;
}

function resumeLimit(model: Model<"anthropic-messages">, options: AnthropicOptions | undefined): number {
	if (!getAnthropicCompat(model).supportsResumption || configuredBetaHeader(model, options) === null) return 0;
	// A resuming request never falls back, and a fallback replaces blocks this turn would have to send again.
	if (options?.refusalFallbacks !== undefined) return 0;
	return options?.maxResumes ?? (options?.maxTokens === undefined ? DEFAULT_MAX_RESUMES : 0);
}

/** What the request body carries that the API accepts only under a beta (senpi#2957). */
interface BetaDependentShape {
	midConvoEffort: boolean;
	thinkingBinding: boolean;
	nativeToolChanges: boolean;
	refusalFallbacks: boolean;
	resumption: boolean;
}

function getBetaFeatures(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	shape: BetaDependentShape,
	options?: AnthropicOptions,
): NonNullable<MessageCreateParamsStreaming["betas"]> {
	const configured = configuredBetaHeader(model, options);
	if (configured === null) return [];
	// Betas the request body depends on: the API rejects the request without them.
	const required: NonNullable<MessageCreateParamsStreaming["betas"]> = [];
	if (shape.midConvoEffort) required.push(MID_CONVERSATION_OUTPUT_CONFIG_BETA);
	if (shape.thinkingBinding) required.push(THINKING_BINDING_CONTROLS_BETA);
	if (shape.nativeToolChanges) required.push(MID_CONVERSATION_TOOL_CHANGES_BETA);
	if (shape.refusalFallbacks) required.push(SERVER_SIDE_FALLBACK_BETA);
	if (shape.resumption) required.push(RESUMPTION_BETA);
	// A configured header owns the optional betas and is merged with the required ones, never replacing them: a
	// proxy route's own header used to drop the effort beta, and Claude 5.5 models then 400ed (senpi#2957).
	// Interleaved thinking is stripped on adaptive models here too, as it is from the client headers.
	const optional =
		configured === undefined
			? defaultOptionalBetas(model, context, options)
			: configured
					.split(",")
					.map((feature) => feature.trim())
					.filter(Boolean)
					.filter((feature) => !(feature === INTERLEAVED_THINKING_BETA && supportsAdaptiveThinking(model)));
	return [...new Set([...optional, ...required])];
}

function defaultOptionalBetas(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions | undefined,
): string[] {
	const features: string[] = [];
	if (shouldUseFineGrainedToolStreamingBeta(model, context)) features.push(FINE_GRAINED_TOOL_STREAMING_BETA);
	if (
		model.reasoning &&
		options?.thinkingEnabled === true &&
		(options.interleavedThinking ?? true) &&
		!supportsAdaptiveThinking(model)
	) {
		features.push(INTERLEAVED_THINKING_BETA);
	}
	if (shouldUseServerSideFallbackBeta(model)) features.push(SERVER_SIDE_FALLBACK_BETA);
	return features;
}

function buildParams(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options?: AnthropicOptions,
	unsignedThinkingReplay = getAnthropicCompat(model).unsignedThinkingReplay,
	replay = { bindReplayedThinking: false, replayedThinkingRemoved: false },
	disablePreferredStrictTools = haveStrictToolsBeenRejected(options?.sessionId),
): MessageCreateParamsStreamingWithFallbacks {
	const compat = getAnthropicCompat(model);
	const { cacheControl } = getCacheControl(
		model,
		options?.cacheRetention ?? model.cacheRetention,
		options?.env,
		turnCanOutliveShortCache(model, options) ? "long" : "short",
	);
	const initialSystemMessage = getInitialSystemMessage(context.messages);
	const initialSystemText = initialSystemMessage ? getSystemMessageText(initialSystemMessage) : "";
	const transformedMessages = transformAnthropicMessages(context.messages, model, options?.thinkingEnabled === true);
	// The prompt travels in `params.system`; the leading system message is not a turn.
	const conversationMessages = initialSystemMessage ? transformedMessages.slice(1) : transformedMessages;
	// Context reduction marks the last message its frontier leaves unchanged: on a frontier step both the
	// old boundary (read) and the new one (written for the next step) are marked. Two checkpoints fit
	// only when the system block holds one, which then also covers the tools before it (senpi#3242).
	const stablePrefixMarkers = conversationMessages.filter(
		(message) => (message.role === "assistant" || message.role === "user") && message.promptCacheBreakpoint === true,
	).length;
	const systemHoldsCheckpoint = initialSystemText.length > 0;
	const stablePrefixCheckpointLimit =
		stablePrefixMarkers >= 2 && systemHoldsCheckpoint ? 2 : Math.min(1, stablePrefixMarkers);
	// Native tool changes reference tools by name, so a redefined name cannot be expressed,
	// and Anthropic rejects a tool list where every tool is deferred, so there must be an
	// initial active tool to anchor the deferred ones. Otherwise the current tool list is sent.
	const initialTools = initialSystemMessage?.toolsAdded ?? [];
	// A configured `anthropic-beta: null` asks for no betas at all, so the request takes a shape that needs none:
	// the current tool list instead of native tool changes, top-level effort instead of per-message markers, and
	// no server-side fallbacks (senpi#2957).
	const betasSuppressed = configuredBetaHeader(model, options) === null;
	const midConvoEffort = model.compat?.supportsMidConvoEffort === true && !betasSuppressed;
	const nativeToolChanges =
		!betasSuppressed &&
		supportsMidConvoSystemMessages(model) &&
		supportsMidConvoToolChanges(model) &&
		initialTools.length > 0 &&
		!hasToolRedefinitions(context.messages);
	// A marker on a discarded pre-fallback result must not defer its tool:
	// convertMessages drops that result, so no tool_reference would replay to
	// load the deferred definition.
	const discardedFallbackToolCallIds = collectDiscardedFallbackToolCallIds(conversationMessages, model);
	const partitionMessages = conversationMessages.filter(
		(message) => !(message.role === "toolResult" && discardedFallbackToolCallIds.has(message.toolCallId)),
	);
	// Without native tool changes, the fork's transcript-loaded deferral applies to the current
	// tool list: tools first surfaced by a tool result's `addedToolNames` are declared with
	// `defer_loading` and loaded by a `tool_reference`. Native tool changes own deferral otherwise.
	const toolPlacement = nativeToolChanges
		? { immediate: [] as Tool[], deferred: new Map<string, Tool>() }
		: splitDeferredTools(
				{ tools: getCurrentTools(context.messages), messages: partitionMessages },
				compat.supportsToolReferences,
			);
	let immediateTools = toolPlacement.immediate;
	let deferredTools = [...toolPlacement.deferred.values()];
	if (immediateTools.length === 0 && deferredTools.length > 0) {
		immediateTools = deferredTools;
		deferredTools = [];
	}
	const deferredToolNames = new Set(deferredTools.map((tool) => tool.name));
	const activeEffort = managedEffortForRequest(model, options) ?? "high";
	const sendFallbacks = options?.refusalFallbacks !== undefined && !betasSuppressed;
	const resumable = resumeLimit(model, options) > 0;
	// A request with strict tools gets no resumption token inside a block, and a strict call that max_tokens cuts
	// arrives with no block at all (seen on claude-opus-5-6, 2026-12-24). Where the model could continue the call,
	// `strict: "prefer"` tools go non-strict and the agent loop's own validation guards their arguments. The model
	// decides, not the request, so that every request of a session shares one cached tool prefix.
	const relaxPreferredStrictTools =
		disablePreferredStrictTools ||
		(compat.supportsResumption && !betasSuppressed && continuesIncompleteBlocks(model.id));
	// senpi#5587: any Claude request replaying signed thinking asks the API to drop a block bound elsewhere.
	const bindsManagedThinking = midConvoEffort && options?.thinkingEnabled !== false && replay.bindReplayedThinking;
	const bindsReplayedThinking =
		!midConvoEffort &&
		!betasSuppressed &&
		replay.bindReplayedThinking &&
		options?.thinkingEnabled === true &&
		model.reasoning &&
		acceptsThinkingBinding(model) &&
		replaysSignedThinking(conversationMessages);
	const betaFeatures = getBetaFeatures(
		model,
		context,
		{
			midConvoEffort,
			thinkingBinding: bindsManagedThinking || bindsReplayedThinking,
			nativeToolChanges,
			refusalFallbacks: sendFallbacks,
			resumption: resumable,
		},
		options,
	);
	const convertedMessages = convertMessages(
		conversationMessages,
		model,
		cacheControl,
		unsignedThinkingReplay,
		deferredToolNames,
		midConvoEffort ? model.provider : undefined,
		nativeToolChanges,
		stablePrefixCheckpointLimit,
	);
	const messages = midConvoEffort
		? insertThinkingLevelMessages(convertedMessages, activeEffort)
		: convertedMessages.messages;
	// Effort markers are appended after history; re-run the fork's final-user cache checkpoint
	// against the actual last user/tool-result message so the marker cannot displace cache_control.
	if (midConvoEffort && cacheControl) {
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			// A native system update after the last turn already holds the checkpoint;
			// effort markers carry no content.
			if (message.role === "system" && Array.isArray(message.content) && message.content.length > 0) break;
			if (message.role === "user") {
				markUserMessageCacheCheckpoint(message, cacheControl);
				break;
			}
		}
	}
	const params: MessageCreateParamsStreaming = {
		model: model.id,
		messages,
		max_tokens: options?.maxTokens ?? model.maxTokens,
		stream: true,
		...(betaFeatures.length > 0 ? { betas: betaFeatures } : {}),
	};

	if (initialSystemText) {
		params.system = anthropicSystemTextBlocks(initialSystemText, initialSystemMessage?.stablePrefix, cacheControl);
	}

	// Temperature is incompatible with extended thinking and unsupported on Claude Opus 4.7+.
	if (options?.temperature !== undefined && !options?.thinkingEnabled && compat.supportsTemperature) {
		Object.defineProperty(params, "temperature", {
			value: options.temperature,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}

	const toolCacheControl =
		compat.supportsCacheControlOnTools && stablePrefixCheckpointLimit < 2 ? cacheControl : undefined;
	if (nativeToolChanges) {
		// Initial tools stay active with the cache breakpoint on the last one. Every later
		// declaration is deferred and only surfaced by its `tool_addition` block; removed
		// tools stay declared and are withdrawn by `tool_removal`. The request-level list
		// therefore only grows, keeping the cached prefix intact across tool changes.
		const initialNames = new Set(initialTools.map((tool) => tool.name));
		const laterTools = getDeclaredTools(context.messages).filter((tool) => !initialNames.has(tool.name));
		params.tools = [
			...convertTools(
				initialTools,
				compat.supportsEagerToolInputStreaming,
				compat.supportsStrictTools,
				relaxPreferredStrictTools,
				toolCacheControl,
			),
			DEFERRED_TOOL_PLACEHOLDER,
			...convertTools(
				laterTools,
				compat.supportsEagerToolInputStreaming,
				compat.supportsStrictTools,
				relaxPreferredStrictTools,
				undefined,
				true,
			),
		];
	} else if (immediateTools.length > 0 || deferredTools.length > 0) {
		params.tools = [
			...convertTools(
				immediateTools,
				compat.supportsEagerToolInputStreaming,
				compat.supportsStrictTools,
				relaxPreferredStrictTools,
				toolCacheControl,
			),
			...convertTools(
				deferredTools,
				compat.supportsEagerToolInputStreaming,
				compat.supportsStrictTools,
				relaxPreferredStrictTools,
				undefined,
				true,
			),
		];
	}

	// Managed effort models always use adaptive thinking so prefix mismatches can
	// be dropped instead of surfacing as persistent 400 responses. A thinking-off turn
	// skips this branch: `disableThinkingForRequest` sends `disabled` where the family
	// accepts it and pins effort `low` where it does not (Opus/Sonnet/Haiku 5.5, Fable, Mythos).
	if (midConvoEffort && options?.thinkingEnabled !== false) {
		params.thinking = {
			type: "adaptive",
			display: options?.thinkingDisplay ?? "summarized",
		};
		params.output_config = { effort: "high" };
	} else if (model.reasoning) {
		if (options?.thinkingEnabled) {
			// Default to "summarized" so Opus 4.7 and Mythos Preview behave like
			// older Claude 4 models (whose API default is also "summarized").
			const display: AnthropicThinkingDisplay = options.thinkingDisplay ?? "summarized";
			if (options.effort === "low" && isKimiK31Pro(model)) {
				// The Pro floor is effort-only, including when the agent raised a carried-over off level.
				params.output_config = { effort: "low" };
			} else if (supportsAdaptiveThinking(model)) {
				// Adaptive thinking: Claude decides when and how much to think.
				params.thinking = { type: "adaptive", display } as MessageCreateParamsStreaming["thinking"];
				if (options.effort) {
					// The Anthropic SDK types can lag newly supported effort values such as "xhigh" and "max".
					params.output_config = { effort: options.effort } as NonNullable<
						MessageCreateParamsStreaming["output_config"]
					>;
				}
			} else {
				// Budget-based thinking for older models
				params.thinking = {
					type: "enabled",
					budget_tokens: options.thinkingBudgetTokens || 1024,
					display,
				} as MessageCreateParamsStreaming["thinking"];
			}
		} else if (options?.thinkingEnabled === false) {
			// Some adaptive families reject `thinking.type: "disabled"` and default
			// to reasoning when omitted. Keep their request valid at the cheapest
			// legal effort; use an explicit disabled block everywhere else.
			disableThinkingForRequest(params, model, compat);
		}
	}

	// A budget-thinking request whose final assistant turn came from another API
	// and starts with tool_use (its thinking demoted to text or dropped) is the
	// history shape Anthropic has rejected with "final assistant message must
	// start with a thinking block", so that request degrades thinking instead of
	// failing every turn. Nothing else degrades: adaptive families accept a
	// tool_use-first final turn (verified live 2026-09-09 on claude-opus-5,
	// claude-opus-4-6 and claude-fable-5), the model itself skips thinking before
	// trivial tool calls, and every change to `thinking` re-keys the prompt
	// cache - degrading here re-wrote the whole cached prefix on each tool
	// continuation (the "cache misses every second prompt" report).
	if (
		params.thinking?.type === "enabled" &&
		(finalAssistantTurnIsForeign(context.messages) || replay.replayedThinkingRemoved) &&
		finalAssistantTurnStartsWithToolUse(params.messages)
	)
		disableThinkingForRequest(params, model, compat);
	if (bindsManagedThinking || bindsReplayedThinking) bindReplayedThinking(params);

	if (options?.metadata) {
		const userId = options.metadata.user_id;
		if (typeof userId === "string") {
			params.metadata = { user_id: userId };
		}
	}

	if (options?.toolChoice && compat.supportsToolChoice) {
		const isForcedToolChoice = options.toolChoice === "any" || typeof options.toolChoice === "object";
		if (!isForcedToolChoice || compat.supportsForcedToolChoice) {
			if (typeof options.toolChoice === "string") {
				params.tool_choice = { type: options.toolChoice };
			} else {
				params.tool_choice = options.toolChoice;
			}
		}
	}

	applyExtraBodyToAnthropicParams(params, options?.extraBody);

	if (sendFallbacks && options?.refusalFallbacks !== undefined) {
		// AnthropicRefusalFallback models a readonly list; the SDK's BetaFallbacksParam
		// is mutable, so copy rather than widen the fork's public type.
		params.fallbacks = options.refusalFallbacks === "default" ? "default" : [...options.refusalFallbacks];
	}
	if (resumable) enableResumption(params);

	capCacheBreakpoints(params);
	return params;
}

function applyExtraBodyToAnthropicParams(
	params: MessageCreateParamsStreaming,
	extraBody: Record<string, unknown> | undefined,
): void {
	if (!extraBody) return;
	for (const [key, value] of Object.entries(extraBody)) {
		if (ANTHROPIC_RESERVED_BODY_KEYS.has(key)) continue;
		Object.defineProperty(params, key, { value, writable: true, enumerable: true, configurable: true });
	}
}

type AnthropicMessageParam = MessageCreateParamsStreaming["messages"][number];

/**
 * Whether the final assistant turn contains tool_use without a leading
 * thinking/redacted_thinking block. Anthropic requires thinking-enabled
 * requests to start that turn with a thinking block.
 */
/** True when the last assistant message was produced through a different wire API. */
function finalAssistantTurnIsForeign(messages: Message[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		return message.api !== "anthropic-messages";
	}
	return false;
}

function finalAssistantTurnStartsWithToolUse(messages: AnthropicMessageParam[]): boolean {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message.role !== "assistant") continue;
		if (!Array.isArray(message.content) || message.content.length === 0) return false;
		const first = message.content[0];
		if (first.type === "thinking" || first.type === "redacted_thinking") return false;
		return message.content.some((block) => block.type === "tool_use");
	}
	return false;
}

function convertToolResult(
	msg: ToolResultMessage,
	deferredToolNames: ReadonlySet<string>,
	loadedToolNames: Set<string>,
): { toolResult: ContentBlockParam; siblingContent: ContentBlockParam[] } {
	const references: Array<{ type: "tool_reference"; tool_name: string }> = [];
	for (const name of msg.addedToolNames ?? []) {
		if (!deferredToolNames.has(name) || loadedToolNames.has(name)) continue;
		loadedToolNames.add(name);
		references.push({ type: "tool_reference", tool_name: name });
	}
	// The video block variant is not in the SDK's ContentBlockParam union, so the
	// converted array is cast through the same escape hatch as tool_reference blocks.
	const convertedContent = convertContentBlocks(msg.content) as string | ContentBlockParam[];
	// Anthropic rejects tool references mixed with ordinary tool-result content.
	return {
		toolResult: {
			type: "tool_result",
			tool_use_id: msg.toolCallId,
			content: references.length > 0 ? references : convertedContent,
			is_error: msg.isError,
		} as unknown as ContentBlockParam,
		siblingContent:
			references.length === 0
				? []
				: typeof convertedContent === "string"
					? [{ type: "text", text: convertedContent }]
					: convertedContent,
	};
}

interface ConvertedAnthropicMessages {
	messages: MessageParam[];
	assistantLevels: Map<number, AnthropicEffort>;
	/** The transformed assistant message each assistant param was converted from, keyed by param index. */
	assistantSources: Map<number, AssistantMessage>;
}

function transformAnthropicMessages(
	messages: Message[],
	model: Model<"anthropic-messages">,
	preserveThinking: boolean,
): Message[] {
	return transformMessages(messages, model, normalizeToolCallId, {
		preserveThinking,
		preserveUnsignedThinking: true,
	});
}

export interface AnthropicMessageParamsOptions {
	/** Replay same-model signed thinking as `thinking` blocks; the request path sets this when thinking is enabled. */
	preserveThinking?: boolean;
	/** How same-model thinking without a signature is replayed; `text` unless the endpoint accepts empty signatures. */
	unsignedThinkingReplay?: UnsignedThinkingReplay;
}

export interface AnthropicMessageParams {
	messages: MessageParam[];
	/** The assistant message each assistant param was converted from, keyed by param index. */
	assistantSources: ReadonlyMap<number, AssistantMessage>;
}

/**
 * Convert a senpi history to Anthropic message params with the same rules a Messages API request applies: tool-call
 * id normalization and result pairing, thinking replay (Claude omits other models' thinking), and
 * tool results with their images. No cache breakpoints are set. The model only needs to be Anthropic-shaped: its
 * provider, api and id decide which assistant messages count as same-model.
 */
export function toAnthropicMessageParams(
	messages: Message[],
	model: Model<Api>,
	options: AnthropicMessageParamsOptions = {},
): AnthropicMessageParams {
	const anthropicModel = model as Model<"anthropic-messages">;
	const converted = convertMessages(
		transformAnthropicMessages(messages, anthropicModel, options.preserveThinking ?? true),
		anthropicModel,
		undefined,
		options.unsignedThinkingReplay ?? "text",
	);
	return { messages: converted.messages, assistantSources: converted.assistantSources };
}

function convertMessages(
	transformedMessages: Message[],
	model: Model<"anthropic-messages">,
	cacheControl?: CacheControlEphemeral,
	unsignedThinkingReplay: UnsignedThinkingReplay = "text",
	deferredToolNames: ReadonlySet<string> = new Set(),
	managedProvider?: string,
	nativeToolChanges = false,
	stablePrefixCheckpointLimit = 0,
): ConvertedAnthropicMessages {
	const params: MessageParam[] = [];
	const assistantLevels = new Map<number, AnthropicEffort>();
	const assistantSources = new Map<number, AssistantMessage>();
	const loadedToolNames = new Set<string>();
	let stablePrefixCheckpoints = 0;
	// Later system messages are held back and emitted directly before the next assistant
	// message (or at the end of the transcript). Anthropic requires `tool_result` blocks to
	// immediately follow their `tool_use`, so a system message between them is rejected; this
	// also mirrors where the managed-effort system messages are inserted. As a result an
	// update placed before a user message in the transcript lands after it on the wire.
	const pendingSystemMessages: MessageParam[] = [];
	const flushPendingSystemMessages = (): void => {
		params.push(...pendingSystemMessages);
		pendingSystemMessages.length = 0;
	};
	// Tool calls from a declined pre-fallback attempt are dropped from their
	// assistant turn below; drop their tool_results in lockstep so none dangle.
	const discardedFallbackToolCallIds = collectDiscardedFallbackToolCallIds(transformedMessages, model);
	const rejectsNativeWebSearchReplay = !getAnthropicCompat(model).supportsWebSearch;
	const providerNativeToolPairing = collectProviderNativeToolPairing(
		transformedMessages,
		model,
		deferredToolNames,
		discardedFallbackToolCallIds,
	);

	for (let i = 0; i < transformedMessages.length; i++) {
		const msg = transformedMessages[i];

		if (msg.role === "system") {
			// Later system messages only reach this point when the model accepts them natively;
			// otherwise the transcript was collapsed into the leading message before conversion.
			const text = renderSystemMessageUpdate(msg);
			const blocks: ContentBlockParam[] = [];
			if (text.length > 0) blocks.push({ type: "text", text: sanitizeSurrogates(text) });
			if (nativeToolChanges) {
				for (const tool of msg.toolsRemoved ?? []) {
					blocks.push({ type: "tool_removal", tool: { type: "tool_reference", name: tool.name } });
				}
				for (const tool of msg.toolsAdded ?? []) {
					blocks.push({ type: "tool_addition", tool: { type: "tool_reference", name: tool.name } });
				}
			}
			if (blocks.length > 0) pendingSystemMessages.push({ role: "system", content: blocks });
		} else if (msg.role === "user") {
			if (typeof msg.content === "string") {
				if (msg.content.trim().length > 0) {
					const content = sanitizeSurrogates(msg.content);
					if (params[params.length - 1]?.role === "user") {
						appendUserBlocks(params, [{ type: "text", text: content }]);
					} else {
						params.push({ role: "user", content });
					}
					if (
						cacheControl &&
						msg.promptCacheBreakpoint === true &&
						stablePrefixCheckpoints < stablePrefixCheckpointLimit
					) {
						const last = params[params.length - 1];
						if (last !== undefined && markUserMessageCacheCheckpoint(last, cacheControl)) {
							stablePrefixCheckpoints++;
						}
					}
				}
			} else {
				const blocks: ContentBlockParam[] = msg.content.map((item) => {
					if (item.type === "text") {
						return {
							type: "text",
							text: sanitizeSurrogates(item.text),
						};
					} else if (item.type === "video" || isVideoMimeType(item.mimeType)) {
						return {
							type: "video",
							source: {
								type: "base64",
								media_type: item.mimeType,
								data: item.data,
							},
						} satisfies AnthropicVideoBlock as unknown as ContentBlockParam;
					} else {
						return {
							type: "image",
							source: {
								type: "base64",
								media_type: item.mimeType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
								data: item.data,
							},
						};
					}
				});
				const filteredBlocks = blocks.filter((b) => {
					if (b.type === "text") {
						return b.text.trim().length > 0;
					}
					return true;
				});
				if (filteredBlocks.length === 0) continue;
				appendUserBlocks(params, filteredBlocks);
				if (
					cacheControl &&
					msg.promptCacheBreakpoint === true &&
					stablePrefixCheckpoints < stablePrefixCheckpointLimit
				) {
					const last = params[params.length - 1];
					if (last !== undefined && markUserMessageCacheCheckpoint(last, cacheControl)) {
						stablePrefixCheckpoints++;
					}
				}
			}
		} else if (msg.role === "assistant") {
			const blocks: ContentBlockParam[] = [];
			const isSameModel = isSameAnthropicModel(msg, model);
			// Blocks before the final fallback marker are the declined attempt; the
			// blocks after it are the serving model's output and replay verbatim. The
			// marker itself never replays: the API rejects `fallback` as an input tag.
			const fallbackBoundary = isSameModel ? lastAnthropicFallbackBoundary(msg.content) : -1;
			const preBoundaryPairedServerToolUseIds =
				fallbackBoundary >= 0
					? pairedServerToolUseIdsBeforeBoundary(msg.content, fallbackBoundary)
					: new Set<string>();

			for (let blockIndex = 0; blockIndex < msg.content.length; blockIndex++) {
				const block = msg.content[blockIndex];
				if (fallbackBoundary >= 0 && blockIndex < fallbackBoundary) {
					// Drop the declined attempt's model-internal blocks: thinking,
					// tool_use, and any unpaired server_tool_use. Paired server-tool
					// blocks and text survive per the fallback replay contract.
					if (block.type === "thinking" || block.type === "toolCall") {
						continue;
					}
					if (
						block.type === "providerNative" &&
						isAnthropicServerToolUseBlock(block.raw) &&
						!preBoundaryPairedServerToolUseIds.has(block.raw.id)
					) {
						continue;
					}
				}
				if (block.type === "text") {
					if (block.text.trim().length === 0) continue;
					blocks.push({
						type: "text",
						text: sanitizeSurrogates(block.text),
					});
				} else if (block.type === "thinking") {
					// Redacted thinking: pass the opaque payload back as redacted_thinking
					if (block.redacted) {
						blocks.push({
							type: "redacted_thinking",
							data: block.thinkingSignature!,
						});
						continue;
					}
					const thinkingSignature = block.thinkingSignature;
					const hasThinkingSignature = !!thinkingSignature && thinkingSignature.trim().length > 0;
					if (block.thinking.trim().length === 0 && !hasThinkingSignature) continue;
					// If thinking signature is missing/empty (e.g., from aborted stream),
					// convert to plain text for Anthropic. Some compatible providers emit
					// and accept empty signatures, so let marked models preserve the block.
					if (!hasThinkingSignature) {
						blocks.push(
							unsignedThinkingReplay === "empty-signature"
								? {
										type: "thinking",
										thinking: sanitizeSurrogates(block.thinking),
										signature: "",
									}
								: {
										type: "text",
										text: sanitizeSurrogates(block.thinking),
									},
						);
					} else {
						blocks.push({
							type: "thinking",
							thinking: block.thinking,
							signature: thinkingSignature,
						});
					}
				} else if (block.type === "toolCall") {
					blocks.push({
						type: "tool_use",
						id: block.id,
						name: block.name,
						input: block.arguments ?? {},
					});
				} else if (block.type === "providerNative") {
					if (
						isSameModel &&
						isReplayableAnthropicProviderNativeBlock(block.raw) &&
						!(rejectsNativeWebSearchReplay && isAnthropicWebSearchReplayBlock(block.raw)) &&
						!isUnpairedProviderNativeToolBlock(block.raw, providerNativeToolPairing)
					) {
						blocks.push(block.raw);
					}
				}
			}
			// Pending system messages are emitted only in front of an assistant param that is actually sent: a reply
			// that converts to no blocks is skipped, and flushing for it would leave a `system` param directly before
			// the next `user` turn, which Anthropic rejects on every later request (senpi#2864).
			if (blocks.length === 0) continue;
			flushPendingSystemMessages();
			const messageIndex = params.length;
			params.push({
				role: "assistant",
				content: blocks,
			});
			assistantSources.set(messageIndex, msg);
			if (
				cacheControl &&
				msg.promptCacheBreakpoint === true &&
				stablePrefixCheckpoints < stablePrefixCheckpointLimit &&
				markAssistantMessageCacheCheckpoint(blocks, cacheControl)
			) {
				stablePrefixCheckpoints++;
			}
			if (
				managedProvider !== undefined &&
				msg.api === "anthropic-messages" &&
				msg.provider === managedProvider &&
				isAnthropicEffort(msg.providerThinkingLevel)
			) {
				assistantLevels.set(messageIndex, msg.providerThinkingLevel);
			}
		} else if (msg.role === "toolResult") {
			// Collect all consecutive toolResult messages, needed for z.ai Anthropic endpoint.
			const toolResults: ContentBlockParam[] = [];
			const siblingContent: ContentBlockParam[] = [];
			let j = i;
			while (j < transformedMessages.length && transformedMessages[j].role === "toolResult") {
				const nextMsg = transformedMessages[j] as ToolResultMessage; // We know it's a toolResult
				if (!discardedFallbackToolCallIds.has(nextMsg.toolCallId)) {
					const converted = convertToolResult(nextMsg, deferredToolNames, loadedToolNames);
					toolResults.push(converted.toolResult);
					siblingContent.push(...converted.siblingContent);
				}
				j++;
			}

			// Skip the messages we've already processed.
			i = j - 1;

			// Every result in this run may have been dropped; don't emit an empty turn.
			if (toolResults.length === 0) continue;

			// Displaced reference-bearing results must follow every tool_result block.
			appendUserBlocks(params, [...toolResults, ...siblingContent]);
		}
	}

	flushPendingSystemMessages();

	// A trailing native system update carries the history checkpoint itself (upstream);
	// otherwise the fork's final-user and tool-loop checkpoints apply.
	const lastParam = params[params.length - 1];
	if (cacheControl && lastParam?.role === "system") {
		markSystemMessageCacheCheckpoint(lastParam, cacheControl);
		return { messages: params, assistantLevels, assistantSources };
	}
	// Four breakpoints at most: system, tools or a second stable-prefix checkpoint, a stable-prefix
	// checkpoint and the final user turn. A stable-prefix checkpoint takes the preceding tool-loop
	// checkpoint's slot; the final checkpoint's lookback already reaches the previous request's entry
	// two blocks back (senpi#3242).
	const retainPrecedingCheckpoint = stablePrefixCheckpoints === 0 && isToolLoopContinuation(params);
	if (cacheControl && params.length > 0 && markUserMessageCacheCheckpoint(params[params.length - 1], cacheControl)) {
		if (retainPrecedingCheckpoint) {
			for (let index = params.length - 2; index >= 0; index--) {
				if (markUserMessageCacheCheckpoint(params[index], cacheControl)) break;
			}
		}
	}

	return { messages: params, assistantLevels, assistantSources };
}

function isAnthropicEffort(value: unknown): value is AnthropicEffort {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max";
}

function insertThinkingLevelMessages(
	converted: ConvertedAnthropicMessages,
	activeEffort: AnthropicEffort,
): MessageParam[] {
	const messages: MessageParam[] = [];
	for (let index = 0; index < converted.messages.length; index++) {
		const historicalEffort = converted.assistantLevels.get(index);
		if (historicalEffort !== undefined) {
			messages.push({ role: "system", content: [], output_config: { effort: historicalEffort } });
		}
		messages.push(converted.messages[index]);
	}
	messages.push({ role: "system", content: [], output_config: { effort: activeEffort } });
	return messages;
}

function shouldUseFineGrainedToolStreamingBeta(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
): boolean {
	return getCurrentTools(context.messages).length > 0 && !getAnthropicCompat(model).supportsEagerToolInputStreaming;
}

// Keywords Anthropic strict tool use rejects with a 400 for the whole request.
// https://platform.claude.com/docs/en/build-with-claude/structured-outputs#json-schema-limitations
const ANTHROPIC_STRICT_UNSUPPORTED_KEYWORDS = new Set([
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"maxItems",
	"uniqueItems",
	"minContains",
	"maxContains",
	"minProperties",
	"maxProperties",
]);
const ANTHROPIC_STRICT_STRING_FORMATS = new Set([
	"date-time",
	"time",
	"date",
	"duration",
	"email",
	"hostname",
	"uri",
	"ipv4",
	"ipv6",
	"uuid",
]);

const isAnthropicStrictUnsupportedKeyword: UnsupportedStrictSchemaKeywordCheck = (key, value) => {
	if (ANTHROPIC_STRICT_UNSUPPORTED_KEYWORDS.has(key)) return true;
	if (key === "minItems") return value !== 0 && value !== 1;
	if (key === "format") return typeof value !== "string" || !ANTHROPIC_STRICT_STRING_FORMATS.has(value);
	return false;
};

/** True when a built request carries a strict tool that only prefers strict sampling, so it can be sent non-strict. */
function hasPreferredStrictTools(context: TranscriptContext, params: MessageCreateParamsStreaming): boolean {
	const strictNames = new Set(
		(params.tools ?? []).flatMap((tool) => ("strict" in tool && tool.strict === true ? [tool.name] : [])),
	);
	return (
		strictNames.size > 0 &&
		getDeclaredTools(context.messages).some(
			(tool) => strictNames.has(tool.name) && prefersJsonSchemaStrictSampling(tool),
		)
	);
}

function convertTools(
	tools: Tool[],
	supportsEagerToolInputStreaming: boolean,
	supportsStrictTools: boolean,
	disablePreferredStrictTools: boolean,
	cacheControl?: CacheControlEphemeral,
	deferLoading = false,
): BetaTool[] {
	if (!tools) return [];

	return tools.map((tool, index) => {
		const strict =
			disablePreferredStrictTools && prefersJsonSchemaStrictSampling(tool)
				? undefined
				: resolveJsonSchemaStrictSampling(tool, supportsStrictTools, isAnthropicStrictUnsupportedKeyword);
		const parameters = getJsonSchemaToolParameters(tool, strict);
		// A root union carries no top-level properties, so reading them directly
		// would advertise the tool to the model as taking no arguments at all.
		const schema = resolveRootObjectSchema(parameters as Record<string, unknown>) as {
			properties?: unknown;
			required?: string[];
		};
		const legacyInputSchema = {
			type: "object" as const,
			properties: schema.properties ?? {},
			required: schema.required ?? [],
		};
		const inputSchema =
			strict === true
				? {
						...(parameters as Record<string, unknown>),
						...legacyInputSchema,
					}
				: legacyInputSchema;

		return {
			name: tool.name,
			description: tool.description,
			...(supportsEagerToolInputStreaming ? { eager_input_streaming: true } : {}),
			...(strict === true ? { strict: true } : {}),
			input_schema: inputSchema,
			...(deferLoading ? { defer_loading: true } : {}),
			...(cacheControl && index === tools.length - 1 ? { cache_control: cacheControl } : {}),
		};
	});
}

function mapStopReason(
	reason: BetaStopReason | string,
	stopDetails?: RefusalStopDetails | null,
): { stopReason: StopReason; errorMessage?: string; stopDetails?: AssistantStopDetails } {
	const explanation = stopDetails?.explanation;
	switch (reason) {
		case "end_turn":
			return { stopReason: "stop" };
		case "max_tokens":
		case "server_timeout":
			return { stopReason: "length" };
		case "tool_use":
			return { stopReason: "toolUse" };
		case "refusal":
			return {
				stopReason: "error",
				errorMessage: explanation || `The model refused to complete the request`,
				stopDetails: explanation == null ? { type: "refusal" } : { type: "refusal", explanation },
			};
		case "pause_turn": // Stop is good enough -> resubmit
			return { stopReason: "stop" };
		case "stop_sequence":
			return { stopReason: "stop" }; // We don't supply stop sequences, so this should never happen
		case "sensitive": // Content flagged by safety filters (not yet in SDK types)
			return {
				stopReason: "error",
				errorMessage: "Provider stopped with: sensitive",
				stopDetails: { type: "sensitive" },
			};
		case SCHEMA_ENFORCEMENT_FAILED:
			return {
				stopReason: "error",
				errorMessage: `Claude's output did not match a strict schema (${SCHEMA_ENFORCEMENT_FAILED}); the request can be sent again`,
			};
		default:
			// Handle unknown stop reasons gracefully (API may add new values)
			throw new Error(`Unhandled stop reason: ${reason}`);
	}
}
