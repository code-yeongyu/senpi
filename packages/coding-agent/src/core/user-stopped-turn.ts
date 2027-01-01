import type { Message } from "@earendil-works/pi-ai";
import { withLeadingBlocks } from "./environment-context.ts";

const USER_STOPPED_TURN_NOTE =
	"<system-reminder>The user stopped the previous turn before it finished. Go on with what was stopped only if the " +
	"user asks for it.</system-reminder>";

/**
 * A turn the user stopped is left out of every request, so its question would read as still open (senpi#10247). Say so
 * in front of the next user message. The stop is saved with the answer, so every later request repeats the same bytes
 * and the messages sent before the stop stay as they were. `transparent` messages keep their place ahead of that
 * message; one in `resumes` takes the stop back and carries its own text.
 */
export function noteUserStoppedTurns(
	messages: readonly Message[],
	transparent: ReadonlySet<Message>,
	resumes: ReadonlySet<Message>,
): Message[] {
	let stopped = false;
	return messages.map((message) => {
		if (message.role === "assistant") {
			stopped = message.stopReason === "aborted" && message.abortSource === "user";
			return message;
		}
		if (!stopped || message.role !== "user" || transparent.has(message)) return message;
		stopped = false;
		return resumes.has(message)
			? message
			: withLeadingBlocks([{ type: "text", text: USER_STOPPED_TURN_NOTE }], message);
	});
}
