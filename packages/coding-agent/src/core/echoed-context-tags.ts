import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { CodeFence } from "./code-fence.ts";
import { inheritSessionContextEntryId } from "./session-manager.ts";

/** The tags the engine wraps its own context in. A model has no reason to write one on a line of its own. */
const TAG_LINE = /^<\/?(?:environment_context|system-reminder|memory_notice|system-interrupt)(?:\s[^<>]*)?\/?>$/;
const CLOSING_TAG_LINE = /^<\//;
const INDENTED_CODE = /^(?: {4}|\t)/;
/**
 * What a model writes to itself between echoed tags: "STOP.", "End cleanly.", "(Done.)", "(Wait, end the turn now.)",
 * leaked control tokens, and the marker context reduction leaves in a shortened reply. Any other line is the answer.
 */
const FILLER_LINES: readonly RegExp[] = [
	/^(?:(?:done|stop|stopping|end|ending|wait)(?: (?:now|here|cleanly|immediately|the turn|turn|after the (?:period|sentence)))*[.!]*\s*)+$/i,
	/^\((?=.*\b(?:done|stop|stopping|end|wait|clean)\b).{1,100}\)$/i,
	/^(?:wait|oops)\b(?=.*\btags?\b).{1,140}$/i,
	/^no more (?:tokens|output)[.!]*$/i,
	/^<\|[^<>]{1,40}\|?>?(?:assistant)?$/,
	/^\[response shrunk - .*\]$/,
	// A tag the reply was cut off in.
	/^<\/?[a-z_-]*\/?$/,
];
/**
 * A short tail of tags and "Done." can be something the answer shows, and its shape does not tell which. So only a loop
 * counts: this many characters of nothing but tags and filler, with every line written this many times on average.
 */
const LOOP_MIN_CHARS = 1500;
const LOOP_MIN_REPEATS = 4;

const ECHOING_MODEL = /(?:^|[^a-z0-9])gemini(?:[^a-z0-9]|$)/i;

export function echoesContextTags(message: AgentMessage): message is AssistantMessage {
	return message.role === "assistant" && ECHOING_MODEL.test(message.model);
}

/** How the reply came to its end: by itself, at the output limit, or because a stream rule ended it as an echo. */
export type ReplyEnd = "complete" | "cut-off" | "ended-as-echo";

/** Finds where a reply stopped answering and only loops over the engine's context tags (senpi#10148). */
export class EchoedTagScanner {
	#line = "";
	#lineStart = 0;
	readonly #fence = new CodeFence();
	#tailStart: number | undefined;
	#tags = 0;
	#lines = 0;
	readonly #distinct = new Set<string>();
	/** The answer's last line announces what follows ("Write this tag:"), so a tag after it is shown, not echoed. */
	#announced = false;

	/** Whether the reply, still streaming, has long written nothing but the same tags and filler. */
	push(delta: string): boolean {
		const lines = delta.split("\n");
		for (const [index, part] of lines.entries()) {
			this.#line += part;
			if (index < lines.length - 1) this.#completeLine();
		}
		return this.#looping();
	}

	/** Whether the last lines are tags, more than one, and filler. Enough only where another rule found a loop. */
	get echoing(): boolean {
		return this.#tailStart !== undefined && this.#tags >= 2;
	}

	/** Where the echo starts. The last line of a reply that did not end by itself may be half a filler: not judged. */
	finish(end: ReplyEnd): number | undefined {
		if (end === "complete") this.#completeLine();
		return this.#looping() || (end === "ended-as-echo" && this.echoing) ? this.#tailStart : undefined;
	}

	#looping(): boolean {
		return (
			this.echoing &&
			this.#lineStart - (this.#tailStart ?? 0) >= LOOP_MIN_CHARS &&
			this.#lines >= LOOP_MIN_REPEATS * this.#distinct.size
		);
	}

	#completeLine(): void {
		const raw = this.#line;
		const start = this.#lineStart;
		this.#line = "";
		this.#lineStart = start + raw.length + 1;
		const text = raw.trim();
		if (this.#fence.covers(raw)) {
			this.#answerGoesOn(text);
			return;
		}
		if (text === "") return;
		if (TAG_LINE.test(text) && !INDENTED_CODE.test(raw)) {
			// A closing tag ends something the answer shows; an echo starts with an opening or an empty tag.
			if (this.#announced || (this.#tailStart === undefined && CLOSING_TAG_LINE.test(text))) return;
			this.#tailStart ??= start;
			this.#tags += 1;
			this.#echoed(text);
			return;
		}
		if (this.#tailStart !== undefined && FILLER_LINES.some((filler) => filler.test(text))) this.#echoed(text);
		else this.#answerGoesOn(text);
	}

	#echoed(line: string): void {
		this.#lines += 1;
		this.#distinct.add(line);
	}

	#answerGoesOn(line: string): void {
		this.#tailStart = undefined;
		this.#tags = 0;
		this.#lines = 0;
		this.#distinct.clear();
		this.#announced = /[:：]$/.test(line);
	}
}

/** The message without its echoed tail, or the same object when it has none. A block left empty is dropped. */
export function withoutEchoedTail(
	message: AssistantMessage,
	end: ReplyEnd = message.stopReason === "length" ? "cut-off" : "complete",
): AssistantMessage {
	let trimmed = false;
	const content = message.content.flatMap((block) => {
		if (block.type !== "text" || !block.text.includes("<")) return [block];
		const scanner = new EchoedTagScanner();
		scanner.push(block.text);
		const cut = scanner.finish(end);
		if (cut === undefined) return [block];
		trimmed = true;
		const text = block.text.slice(0, cut).trimEnd();
		// The signature belongs to the text the provider sent, not to what is left of it.
		const { textSignature: _signature, ...rest } = block;
		return text === "" ? [] : [{ ...rest, text }];
	});
	return trimmed ? { ...message, content } : message;
}

/** What `withoutEchoedTail` took off, for the record: its length and its first lines. */
export function echoedTail(message: AssistantMessage, trimmed: AssistantMessage): { chars: number; sample: string } {
	const text = (of: AssistantMessage) => of.content.map((block) => (block.type === "text" ? block.text : "")).join("");
	const whole = text(message);
	const tail = whole.slice(text(trimmed).length);
	return { chars: tail.length, sample: tail.trim().slice(0, 400) };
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
