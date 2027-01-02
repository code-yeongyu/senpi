import type { Message } from "@earendil-works/pi-ai";
import { withLeadingBlocks } from "./environment-context.ts";
import type { CustomMessage } from "./messages.ts";

const USER_STOPPED_TURN_NOTE =
	"<system-reminder>The user stopped the previous turn before it finished. Go on with what was stopped only if the " +
	"user asks for it.</system-reminder>";

export const USER_STOPPED_TURN_TYPE = "user-stopped-turn";

/**
 * Records a stop that came after the last answer was complete: while its tools ran, or before the next request. Such a
 * run ends on tool results, so no answer carries the stop.
 */
export function userStoppedTurnMessage(): CustomMessage {
	return {
		role: "custom",
		customType: USER_STOPPED_TURN_TYPE,
		content: USER_STOPPED_TURN_NOTE,
		display: false,
		timestamp: Date.now(),
	};
}

/**
 * A turn the user stopped is left out of every request, so its question would read as still open (senpi#10247). Say so
 * in front of the next user message. The stop is saved, with the answer it cut or as one of `stops`, so every later
 * request repeats the same bytes and the messages sent before the stop stay as they were. `transparent` messages keep
 * their place ahead of that message; one in `resumes` takes the stop back and carries its own text.
 */
export function noteUserStoppedTurns(
	messages: readonly Message[],
	kinds: {
		readonly stops: ReadonlySet<Message>;
		readonly transparent: ReadonlySet<Message>;
		readonly resumes: ReadonlySet<Message>;
	},
): Message[] {
	let stopped = false;
	return messages.flatMap((message) => {
		if (message.role === "assistant") {
			stopped = message.stopReason === "aborted" && message.abortSource === "user";
			return message;
		}
		if (kinds.stops.has(message)) {
			stopped = true;
			return [];
		}
		if (!stopped || message.role !== "user" || kinds.transparent.has(message)) return message;
		stopped = false;
		return kinds.resumes.has(message)
			? message
			: withLeadingBlocks([{ type: "text", text: USER_STOPPED_TURN_NOTE }], message);
	});
}
