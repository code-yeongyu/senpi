import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai/compat";
import { TuiAltScreen } from "@earendil-works/pi-tui";
import type { SessionEntry, SessionManager } from "../../core/session-manager.ts";

/** Whether a message, or the message of an entry, holds an image part that a read left without its data. */
export function hasOmittedImage(value: SessionEntry | AgentMessage): boolean {
	const message: unknown = "message" in value ? value.message : value;
	const content: unknown =
		typeof message === "object" && message !== null ? Reflect.get(message, "content") : undefined;
	return (
		Array.isArray(content) &&
		content.some(
			(part: unknown) =>
				typeof part === "object" &&
				part !== null &&
				Reflect.get(part, "type") === "image" &&
				Reflect.get(part, "data") === "",
		)
	);
}

/**
 * The entries the transcript is built from. Fullscreen builds every card at once but shows a screen of them, so it
 * reads the session without its images: megabytes each, for cards that may never be scrolled to. A tool card reads
 * its own when it comes near the viewport (`loadToolResult`). The one other entry an image may be drawn from is a
 * custom message an extension shows, through a renderer of its own: it is read whole here. A user's message and a
 * hidden custom message show text only. The main screen prints every card, so it reads everything.
 */
export async function readTranscriptEntries(
	ui: unknown,
	sessionManager: Pick<SessionManager, "buildContextEntries" | "getEntry">,
): Promise<SessionEntry[]> {
	if (!(ui instanceof TuiAltScreen)) return sessionManager.buildContextEntries();
	const entries = await sessionManager.buildContextEntries({ withoutImages: true });
	return Promise.all(
		entries.map(async (entry) =>
			entry.type === "custom_message" && entry.display && hasOmittedImage(entry)
				? ((await sessionManager.getEntry(entry.id)) ?? entry)
				: entry,
		),
	);
}

/** The tool result of `entryId` with its images, if that entry still is the result of `toolCallId`. */
export async function loadToolResult(
	sessionManager: Pick<SessionManager, "getEntry">,
	entryId: string,
	toolCallId: string,
): Promise<ToolResultMessage | undefined> {
	const entry = await sessionManager.getEntry(entryId);
	if (entry?.type !== "message" || entry.message.role !== "toolResult") return undefined;
	return entry.message.toolCallId === toolCallId ? entry.message : undefined;
}
