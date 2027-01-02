import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { EchoedTagScanner, echoesContextTags, hasReply, withoutEchoedTail } from "../../../echoed-context-tags.ts";
import { ECHOED_TAG_RULE_NAME } from "./prompts.ts";
import { COLLAPSE_REMEDIATION, type DetectionResolution } from "./types.ts";

/** The whole reply is an echo: nothing to keep, so the model gets the one correction a collapse gets. */
export const ECHO_WITHOUT_ANSWER: DetectionResolution = {
	owner: ECHOED_TAG_RULE_NAME,
	observedRules: [ECHOED_TAG_RULE_NAME],
	match: {
		rule: ECHOED_TAG_RULE_NAME,
		reason: "the reply holds only echoed engine context tags",
		anomalyStartOffset: 0,
		garbageStartOffset: 0,
		detail: { mechanism: "echoed-tag" },
	},
	remediation: COLLAPSE_REMEDIATION,
};

/** Watches a reply for echoed engine context tags and trims them off the finished one (senpi#10148). */
export class EchoedTagsLane {
	enabled = true;
	readonly #scanners = new Map<string, EchoedTagScanner>();

	reset(): void {
		this.#scanners.clear();
	}

	observe(message: AgentMessage, streamKey: string, delta: string): "after-answer" | "no-answer" | null {
		if (!this.enabled || !echoesContextTags(message)) return null;
		let scanner = this.#scanners.get(streamKey);
		if (scanner === undefined) {
			scanner = new EchoedTagScanner();
			this.#scanners.set(streamKey, scanner);
		}
		return scanner.push(delta) ? this.#ending(message) : null;
	}

	/** Whether what another rule calls a loop is an echo, so that an answer before it can be kept. */
	explains(message: AgentMessage, streamKey: string): "after-answer" | "no-answer" | null {
		if (!this.#scanners.get(streamKey)?.echoing || message.role !== "assistant") return null;
		return this.#ending(message);
	}

	#ending(message: AssistantMessage): "after-answer" | "no-answer" {
		return hasReply(withoutEchoedTail(message, "ended-as-echo")) ? "after-answer" : "no-answer";
	}

	/** The finished reply without its echo, or undefined when it has none. `ended`: this lane ended the response. */
	trim(message: AssistantMessage, ended: boolean): AssistantMessage | undefined {
		if (!this.enabled || !echoesContextTags(message)) return undefined;
		const trimmed = ended ? withoutEchoedTail(message, "ended-as-echo") : withoutEchoedTail(message);
		if (trimmed === message) return undefined;
		const ranToTheLimit =
			trimmed.stopReason === "length" && !trimmed.content.some((block) => block.type === "toolCall");
		return ranToTheLimit ? { ...trimmed, stopReason: "stop" } : trimmed;
	}
}
