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
import { isModelConfigFailure } from "./model-config-error.ts";

export type ForcedToolChoiceRecoveryDecision = "recover" | "not-forced-tool-choice";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isForcedToolChoiceValue(value: unknown): boolean {
	if (value === undefined || value === "auto" || value === "none") return false;
	if (isRecord(value) && (value.type === "auto" || value.type === "none")) return false;
	return true;
}

export class ForcedToolChoiceRecovery {
	private attempted = false;
	private pendingTarget: ForcedToolChoiceTarget | undefined;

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
		if (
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

	begin(model: ForcedToolChoiceTarget): void {
		this.attempted = true;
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
		if (target === undefined || !this.isRecovering(model)) {
			this.reset();
			return false;
		}
		this.reset();
		rememberForcedToolChoiceRefusal(target);
		return true;
	}

	clearPending(): void {
		this.pendingTarget = undefined;
	}

	reset(): void {
		this.attempted = false;
		this.pendingTarget = undefined;
	}
}
