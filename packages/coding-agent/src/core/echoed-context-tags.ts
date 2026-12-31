import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { inheritSessionContextEntryId } from "./session-manager.ts";

/** The tags the engine wraps its own context in. A model has no reason to write one on a line of its own. */
const TAG_LINE = /^<\/?(?:environment_context|system-reminder|memory_notice|system-interrupt)(?:\s[^<>]*)?\/?>$/;
const FENCE_LINE = /^(`{3,}|~{3,})/;
const INDENTED_CODE = /^(?: {4}|\t)/;
/** Lines between two echoed tags: "(Done.)", "STOP.". A longer line, or more of them, is the answer going on. */
const FILLER_LINE_MAX_CHARS = 80;
const FILLER_LINES_MAX = 12;
const TAGS_TO_END_A_REPLY = 2;

const ECHOING_MODEL = /(?:^|[^a-z0-9])gemini(?:[^a-z0-9]|$)/i;

export function echoesContextTags(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && ECHOING_MODEL.test(message.model);
}

/** Finds where a reply stopped answering and started to echo the engine's context tags (senpi#10148). */
export class EchoedTagScanner {
	#line = "";
	#lineStart = 0;
	#fence = "";
	#tailStart: number | undefined;
	#tags = 0;
	#fillers = 0;
	#cut: number | undefined;

	/** The offset to cut the reply at, once the echo is certain while it still streams. */
	push(delta: string): number | undefined {
		let from = 0;
		while (this.#cut === undefined) {
			const end = delta.indexOf("\n", from);
			if (end === -1) {
				this.#line += delta.slice(from);
				break;
			}
			this.#line += delta.slice(from, end);
			this.#completeLine();
			from = end + 1;
		}
		return this.#cut;
	}

	/** The offset to cut a finished reply at: one tag with nothing but filler after it is enough here. */
	finish(): number | undefined {
		if (this.#cut === undefined) this.#completeLine();
		return this.#cut ?? this.#tailStart;
	}

	#completeLine(): void {
		const raw = this.#line;
		const start = this.#lineStart;
		this.#line = "";
		this.#lineStart = start + raw.length + 1;
		const text = raw.trim();
		if (text === "") return;
		const fence = FENCE_LINE.exec(text)?.[1];
		if (this.#fence !== "") {
			if (fence?.startsWith(this.#fence)) this.#fence = "";
			return;
		}
		if (fence !== undefined) {
			this.#fence = fence;
			this.#answerGoesOn();
			return;
		}
		if (TAG_LINE.test(text) && !INDENTED_CODE.test(raw)) {
			this.#tailStart ??= start;
			this.#fillers = 0;
			this.#tags += 1;
			if (this.#tags === TAGS_TO_END_A_REPLY) this.#cut = this.#tailStart;
			return;
		}
		if (this.#tailStart === undefined) return;
		this.#fillers += 1;
		if (text.length > FILLER_LINE_MAX_CHARS || this.#fillers > FILLER_LINES_MAX) this.#answerGoesOn();
	}

	#answerGoesOn(): void {
		this.#tailStart = undefined;
		this.#tags = 0;
		this.#fillers = 0;
	}
}

/** The message without its echoed tail, or the same object when it has none. A block left empty is dropped. */
export function withoutEchoedTail(message: AssistantMessage): AssistantMessage {
	let trimmed = false;
	const content = message.content.flatMap((block) => {
		if (block.type !== "text" || !block.text.includes("<")) return [block];
		const scanner = new EchoedTagScanner();
		scanner.push(block.text);
		const cut = scanner.finish();
		if (cut === undefined) return [block];
		trimmed = true;
		const text = block.text.slice(0, cut).trimEnd();
		// The signature belongs to the text the provider sent, not to what is left of it.
		const { textSignature: _signature, ...rest } = block;
		return text === "" ? [] : [{ ...rest, text }];
	});
	return trimmed ? { ...message, content } : message;
}

export function hasReply(message: AssistantMessage): boolean {
	return message.content.some(
		(block) => block.type === "toolCall" || (block.type === "text" && block.text.trim() !== ""),
	);
}

/** Replies stored before the rule existed, cleaned for the request only. Every message keeps its place. */
export function withoutEchoedTails(messages: AgentMessage[]): AgentMessage[] {
	let cleaned: AgentMessage[] | undefined;
	for (const [index, message] of messages.entries()) {
		if (!echoesContextTags(message)) continue;
		const trimmed = withoutEchoedTail(message);
		if (trimmed === message) continue;
		const kept = hasReply(trimmed)
			? trimmed
			: { ...trimmed, content: [...trimmed.content, { type: "text" as const, text: "(no answer)" }] };
		cleaned ??= messages.slice();
		cleaned[index] = inheritSessionContextEntryId(kept, message);
	}
	return cleaned ?? messages;
}
