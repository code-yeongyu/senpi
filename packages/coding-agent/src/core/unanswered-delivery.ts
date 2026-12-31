import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, isClassifierRefusal } from "@earendil-works/pi-ai/compat";
import { deliveryIdOf, isNoticeDelivery } from "./delivery-ids.ts";
import { isExcludedFromTurnRetry } from "./turn-retry-eligibility.ts";

/**
 * A delivery whose turn failed before any server answered (senpi#10150). Its sender was told that it arrived, and nobody
 * is there to send it again, so its turn runs once more, whatever the failure was. A person sees the error of their own
 * message and decides.
 */
export class UnansweredDelivery {
	/** The delivery whose turn ran again: a second failure stands. */
	private repeated: string | undefined;

	/** Whether `failure` left the delivery at the end of `messages` without an answer, and its turn may run again. */
	mayRepeat(failure: AssistantMessage, messages: readonly AgentMessage[], contextWindow: number): boolean {
		const id = openDelivery(failure, messages);
		return id !== undefined && id !== this.repeated && noServerAnswered(failure, contextWindow);
	}

	noteRepeated(failure: AssistantMessage, messages: readonly AgentMessage[]): void {
		this.repeated = openDelivery(failure, messages);
	}
}

/** The latest delivery after the last answer or person's message, seen past `failure` and what extensions added. */
function openDelivery(failure: AssistantMessage, messages: readonly AgentMessage[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message === undefined || message === failure) continue;
		if (message.role !== "custom") return undefined;
		const id = isNoticeDelivery(message) ? undefined : deliveryIdOf(message);
		if (id !== undefined) return id;
	}
	return undefined;
}

function noServerAnswered(failure: AssistantMessage, contextWindow: number): boolean {
	return (
		failure.stopReason === "error" &&
		failure.content.length === 0 &&
		failure.usage.totalTokens === 0 &&
		failure.responseId === undefined &&
		failure.providerDiagnostic === undefined &&
		failure.errorCause === undefined &&
		// Adapters put a server's status into the text.
		!/\b[45]\d\d\b/.test(failure.errorMessage ?? "") &&
		!isClassifierRefusal(failure) &&
		!isExcludedFromTurnRetry(failure, contextWindow)
	);
}
