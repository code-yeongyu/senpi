import type { Message } from "@earendil-works/pi-ai";
import { projectRepeatedText } from "../../../repeated-text.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";
import { loadAnthropicSubscriptionProviderSettingsFromDisk, resolveCompactionOwner } from "./settings.ts";

/** How many messages a session had while Claude Code owned compaction: its copy of them may be summarized. */
const ownedByClaudeCode = new Map<string, number>();

/** senpi compacted the session: Claude Code starts a new copy of the conversation from senpi's messages. */
export function forgetClaudeCodeOwnership(sessionId: string): void {
	ownedByClaudeCode.delete(sessionId);
}

/**
 * The messages as this lane sends them, and as the restart binding hashes them. With `compactionOwner: "sdk"` Claude Code
 * summarizes its own copy of the conversation, so an earlier text may be gone there: every copy goes out whole. Once the
 * user hands compaction back, the messages from that time stay whole and do not count as shown.
 */
export function sentOncePerRequest(
	messages: Message[],
	sessionId: string | undefined,
	cwd: string | undefined,
): Message[] {
	if (cwd !== undefined) {
		const settings = loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrustFor({ sessionId, cwd }));
		if (resolveCompactionOwner(settings) === "sdk") {
			// A side request of the session can carry fewer messages.
			if (sessionId !== undefined)
				ownedByClaudeCode.set(sessionId, Math.max(messages.length, ownedByClaudeCode.get(sessionId) ?? 0));
			return messages;
		}
	}
	const whole = (sessionId !== undefined && ownedByClaudeCode.get(sessionId)) || 0;
	return [...messages.slice(0, whole), ...projectRepeatedText(messages.slice(whole))];
}
