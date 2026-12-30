import {
	type AssistantMessageEvent,
	EMPTY_THINKING_RUN_ERROR,
	hasVisibleText,
	MAX_EMPTY_THINKING_BLOCKS,
} from "@earendil-works/pi-ai";

/**
 * Counts the empty thinking blocks a reply produced in a row and throws at the limit. A model that got stuck there made
 * more than 1,300 of them, and nothing else ended such a reply (oh-my-openagent#18035).
 */
export function watchEmptyThinking(): (event: AssistantMessageEvent) => void {
	let run = 0;
	return (event) => {
		if (event.type === "thinking_end") run = hasVisibleText(event.content) ? 0 : run + 1;
		else if (event.type === "toolcall_start" || (event.type === "text_delta" && hasVisibleText(event.delta))) run = 0;
		if (run >= MAX_EMPTY_THINKING_BLOCKS) throw new Error(EMPTY_THINKING_RUN_ERROR);
	};
}
