import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
	isClassifierRefusal,
	isContextOverflow,
	isProviderTimeoutError,
	isQuotaExhaustionMessage,
} from "@earendil-works/pi-ai/compat";
import {
	type ForcedToolChoiceTarget,
	hasForcedToolChoiceStreamError,
	omitToolChoiceParam,
	rememberForcedToolChoiceRefusal,
} from "@earendil-works/pi-ai/utils/tool-choice-fallback";
import { TURN_RETRY_SUPPRESSION_PREFIX } from "../turn-retry-eligibility.ts";
import { isBillingErrorMessage } from "./billing.ts";
import { fallbackClassificationText } from "./classification-text.ts";
import { isModelConfigFailure } from "./model-config-error.ts";
import { usageLimitScope } from "./usage-limit.ts";

export type ForcedToolChoiceRecoveryDecision = "recover" | "not-forced-tool-choice";

const RATE_LIMIT_ERROR_PATTERN =
	/rate.?limit|(?:^429(?=\s+\{)|(?:\bHTTP\/1\.[01]\s+|\bHTTP\s+|\bstatus(?:\s+code)?\s+|\berror\s+|\bcode\s+)429\b)|too many requests|resource.?exhausted/i;

const AUTH_ERROR_PATTERN =
	/\b(?:authentication_error|invalid_api_key|permission_error|unauthorized)\b|invalid\s+api\s+key|(?:^40[13](?=\s+\{)|(?:\bHTTP\/1\.[01]\s+|\bHTTP\s+|\bstatus(?:\s+code)?\s+|\berror\s+|\bcode\s+)40[13]\b)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isForcedToolChoiceValue(value: unknown): boolean {
	if (value === undefined || value === "auto" || value === "none") return false;
	if (isRecord(value) && (value.type === "auto" || value.type === "none")) return false;
	return true;
}

function isExcludedDiagnosticCategory(message: AssistantMessage): boolean {
	const category = message.providerDiagnostic?.category;
	return (
		category === "network" ||
		category === "auth" ||
		category === "quota" ||
		category === "rate_limit" ||
		category === "context_limit"
	);
}

export class ForcedToolChoiceRecovery {
	private attempted = false;
	private pendingTarget: ForcedToolChoiceTarget | undefined;
	private rememberOnSuccess = true;

	decide(
		message: AssistantMessage,
		model: Model<Api> | undefined,
		manualSwitchAwaitingRequest: boolean,
	): ForcedToolChoiceRecoveryDecision {
		if (this.attempted || model === undefined || manualSwitchAwaitingRequest) {
			return "not-forced-tool-choice";
		}
		if (message.stopReason !== "error" || message.failureSource === "local") {
			return "not-forced-tool-choice";
		}
		if (!hasForcedToolChoiceStreamError(message)) {
			return "not-forced-tool-choice";
		}
		if (message.content.some((block) => block.type === "toolCall")) {
			return "not-forced-tool-choice";
		}
		if (message.errorMessage?.startsWith(TURN_RETRY_SUPPRESSION_PREFIX)) {
			return "not-forced-tool-choice";
		}
		const text = fallbackClassificationText(message.errorMessage) ?? "";
		if (
			isExcludedDiagnosticCategory(message) ||
			message.errorCause?.type === "usage_limit" ||
			usageLimitScope(message) !== undefined ||
			RATE_LIMIT_ERROR_PATTERN.test(text) ||
			AUTH_ERROR_PATTERN.test(text) ||
			isModelConfigFailure(message) ||
			isContextOverflow(message, model.contextWindow) ||
			isClassifierRefusal(message) ||
			isProviderTimeoutError(message) ||
			isBillingErrorMessage(message.errorMessage) ||
			isQuotaExhaustionMessage(message.errorMessage)
		) {
			return "not-forced-tool-choice";
		}
		return "recover";
	}

	begin(model: ForcedToolChoiceTarget, errorMessage?: string): void {
		this.attempted = true;
		this.rememberOnSuccess = !/thinking/i.test(errorMessage ?? "");
		this.pendingTarget = {
			api: model.api,
			provider: model.provider,
			baseUrl: model.baseUrl,
			id: model.id,
		};
	}

	isRecovering(model: ForcedToolChoiceTarget | undefined): boolean {
		const target = this.pendingTarget;
		if (target === undefined || model === undefined) return false;
		return (
			target.api === model.api &&
			target.provider === model.provider &&
			target.baseUrl === model.baseUrl &&
			target.id === model.id
		);
	}

	stripPayload(payload: unknown, model: ForcedToolChoiceTarget | undefined): unknown {
		if (!this.isRecovering(model) || !isRecord(payload)) return payload;
		if (!isForcedToolChoiceValue(payload.tool_choice)) return payload;
		return omitToolChoiceParam(payload);
	}

	recordSuccess(model: ForcedToolChoiceTarget | undefined): boolean {
		const target = this.pendingTarget;
		const shouldRemember = this.rememberOnSuccess;
		if (target === undefined || !this.isRecovering(model)) {
			this.reset();
			return false;
		}
		this.reset();
		if (shouldRemember) {
			rememberForcedToolChoiceRefusal(target);
		}
		return shouldRemember;
	}

	clearPending(): void {
		this.pendingTarget = undefined;
		this.rememberOnSuccess = true;
	}

	reset(): void {
		this.attempted = false;
		this.pendingTarget = undefined;
		this.rememberOnSuccess = true;
	}
}
