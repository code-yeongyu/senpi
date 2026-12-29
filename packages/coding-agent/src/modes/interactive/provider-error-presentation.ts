import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	describeTransportFailureForUser,
	isRetryableErrorMessage,
	providerErrorDetail,
	providerTransportReason,
	TURN_RETRY_SUPPRESSION_PREFIX,
} from "@earendil-works/pi-ai";
import { OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC } from "@earendil-works/pi-ai/utils/retry";
import { type Component, type Container, Text } from "@earendil-works/pi-tui";
import { z } from "zod";
import { keyText } from "./components/keybinding-hints.ts";
import { sanitizeTuiErrorMessage } from "./extension-error-format.ts";
import { isExcludedFromTurnRetry, isTurnRetryableFailure } from "../../core/turn-retry-eligibility.ts";
import { describedProviderError } from "./provider-error-description.ts";
import { providerErrorReason } from "./provider-error-reason.ts";
import { theme } from "./theme/theme.ts";

const envelope = z.object({
	type: z.literal("error").optional(),
	error: z.object({ type: z.string(), message: z.string() }),
});
function networkFailure(text: string): boolean {
	return providerTransportReason(text) !== undefined || /service unavailable|overloaded/i.test(text);
}

/** Presentation classification only. Retry eligibility remains owned by AgentSession. */
export function isNetworkProviderError(raw: string | undefined, envelopeOnly = false): boolean {
	if (!raw || raw.startsWith(TURN_RETRY_SUPPRESSION_PREFIX) || !isRetryableErrorMessage(raw)) return false;
	if (!envelopeOnly) return networkFailure(raw);
	try {
		const parsed = envelope.safeParse(JSON.parse(raw));
		return parsed.success && networkFailure(parsed.data.error.message);
	} catch (error) {
		if (error instanceof SyntaxError) return false;
		throw error;
	}
}

/**
 * True when a provider failure should take the quiet presentation path (one banner, a
 * status-line countdown while retrying, raw JSON only on expand): any transient failure,
 * which is a network drop, a 429 rate-limit, or a 5xx. Hard quota/auth/billing failures
 * classify non-retryable here and stay verbose, because they need a credential or plan
 * change, not a wait. Delegates to the shared classifier so the transcript decision and
 * the retry engine never disagree about what is transient.
 */
export function isRetryableProviderError(raw: string | undefined): boolean {
	return !!raw && isRetryableErrorMessage(raw);
}

/** The session facts row ownership reads: the model whose window decides a context overflow. */
export type RetryOwnershipSession = { readonly model?: { readonly contextWindow: number } | undefined } | undefined;

/**
 * True when a failed attempt's row belongs to the quiet retry episode instead of painting its raw error. It requires
 * the retry engine's own decision (`isTurnRetryableFailure`, which excludes a suppressed replay, a local failure, a
 * model-config failure and a context overflow) AND transient wording, so a row is folded only for a failure the
 * engine retries (senpi#6012). A failure a classifier already describes in plain language keeps its row.
 */
export function isRetryableProviderMessage(message: AssistantMessage, session: RetryOwnershipSession): boolean {
	if (message.stopReason !== "error" && message.stopReason !== "aborted") return false;
	const contextWindow = session?.model?.contextWindow ?? 0;
	if (isExcludedFromTurnRetry(message, contextWindow)) return false;
	if (isNetworkProviderError(message.errorMessage)) return isTurnRetryableFailure(message, contextWindow);
	// The engine's structural marker for a transient OAuth refresh failure (senpi#2893); its text says "OAuth",
	// which the wording classifier reads as a hard auth failure (senpi#2897).
	const oauthRefreshUnavailable = message.diagnostics?.some(
		(diagnostic) => diagnostic.type === OAUTH_REFRESH_UNAVAILABLE_DIAGNOSTIC,
	);
	if (oauthRefreshUnavailable === true) return isTurnRetryableFailure(message, contextWindow);
	return (
		isTurnRetryableFailure(message, contextWindow) &&
		isRetryableProviderError(message.errorMessage) &&
		describedProviderError(message) === undefined
	);
}

/** True when the turn's last failed attempt belongs to an active quiet episode, which owes its one final notice. */
export function episodeOwnsFailure(
	messages: readonly AgentMessage[],
	presentation: ProviderErrorPresentation | undefined,
	session: RetryOwnershipSession,
): boolean {
	if (presentation?.hasActiveRetry !== true) return false;
	const last = messages.findLast((message) => message.role === "assistant");
	return last?.role === "assistant" && isRetryableProviderMessage(last, session);
}

class ProviderFailureNotice implements Component {
	private readonly details = new Set<string>();
	private expanded = false;
	private summary: string | undefined;

	add(raw: string): void {
		// Runtime diagnostics live in the debug log, not under the expansion key.
		if (providerTransportReason(raw) && (!raw.startsWith("{") || providerErrorDetail(raw) !== raw)) return;
		this.details.add(providerErrorDetail(raw));
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
	}

	setSummary(summary: string | undefined): void {
		this.summary = summary;
	}

	render(width: number): string[] {
		const lines: string[] = [];
		if (this.summary) {
			const hint = this.details.size > 0 ? ` (${keyText("app.tools.expand")} for details)` : "";
			lines.push(...new Text(theme.fg("warning", `${this.summary}${hint}`), 1, 0).render(width));
		}
		if (this.expanded) {
			for (const raw of this.details) {
				lines.push(...new Text(theme.fg("dim", sanitizeTuiErrorMessage(raw)), 1, 0).render(width));
			}
		}
		return lines;
	}

	invalidate(): void {}
}

/** Owns one display episode, not session messages or retry/fallback policy. */
export class ProviderErrorPresentation {
	private readonly chat: Container;
	private notice: ProviderFailureNotice | undefined;
	private pending = false;
	private lastReason: string | undefined;
	private lastTransport: string | undefined;
	private shownByAssistant: string | undefined;

	constructor(chat: Container) {
		this.chat = chat;
	}

	record(raw: string, expanded = false): void {
		this.shownByAssistant = undefined;
		this.pending = true;
		this.retryAwaitingFinish = true;
		if (!this.notice) {
			this.notice = new ProviderFailureNotice();
			this.notice.setSummary(describeTransportFailureForUser(raw) ?? "The provider could not complete the request.");
			this.notice.setExpanded(expanded);
			this.chat.addChild(this.notice);
		}
		this.notice.add(raw);
		this.lastTransport = providerTransportReason(raw) ? raw : undefined;
		this.lastReason = providerErrorReason(raw) ?? this.lastReason;
	}

	retrying(raw: string, expanded: boolean): void {
		this.record(raw, expanded);
		// RetryStatusIndicator owns the single visible transient row.
		this.notice?.setSummary(undefined);
	}

	/** A success or cleanup ends the episode: no finish is owed afterward. */
	clear(shownByAssistant?: string): void {
		this.shownByAssistant = shownByAssistant;
		this.pending = false;
		this.retryAwaitingFinish = false;
		this.lastReason = undefined;
		this.lastTransport = undefined;
		// Keep diagnostics reachable through the existing expansion affordance.
		this.notice?.setSummary(undefined);
	}

	/** A hard failure can arrive on both message_end and auto_retry_end. */
	alreadyShown(raw: string | undefined): boolean {
		return raw !== undefined && raw === this.shownByAssistant;
	}

	/**
	 * The retry engine finishing (summarization_retry_finished): clears the transient row but keeps
	 * the episode marker, because the terminal compaction_end that follows still closes the
	 * exhausted episode out via finish().
	 */
	clearTransient(): void {
		this.pending = false;
		this.notice?.setSummary(undefined);
	}

	/** True while a retry episode is active (a retry was recorded and not yet finished/cleared). */
	get hasActiveRetry(): boolean {
		return this.pending;
	}

	/**
	 * True only while a retry has been recorded in the CURRENT episode and not yet closed out by
	 * finish(). A fresh terminal failure after an episode that already finished returns false, so
	 * it surfaces as a plain error instead of reopening the stale banner.
	 */
	get awaitingRetryFinish(): boolean {
		return this.retryAwaitingFinish;
	}

	private retryAwaitingFinish = false;

	finish(raw?: string, attempts?: number): void {
		// AgentSession can send an already worded finalError. Keep the last
		// attempt's cause, not a second copy of the sentence in the details.
		if (raw && (!this.lastTransport || providerTransportReason(raw))) this.record(raw);
		if (!this.pending) return;
		this.pending = false;
		this.retryAwaitingFinish = false;
		const count = attempts ? ` after ${attempts} ${attempts === 1 ? "retry" : "retries"}` : "";
		const reason = this.lastReason === undefined ? "" : ` (${this.lastReason})`;
		const transport = this.lastTransport && describeTransportFailureForUser(this.lastTransport, { attempts });
		this.notice?.setSummary(
			transport
				? `${transport} If it happens again, choose another model with /model.`
				: `The model provider could not complete the request${count}${reason}. Try again or choose another model with /model.`,
		);
		this.lastTransport = undefined;
	}

	newTurn(): void {
		this.finish();
		this.notice = undefined;
		this.lastReason = undefined;
		this.shownByAssistant = undefined;
	}
}
