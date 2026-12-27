import type { Message } from "@earendil-works/pi-ai";
import { projectRepeatedText } from "../../../repeated-text.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";
import { loadAnthropicSubscriptionProviderSettingsFromDisk, resolveCompactionOwner } from "./settings.ts";

/**
 * The messages as this lane sends them, and as the restart binding hashes them. With `compactionOwner: "sdk"` Claude Code
 * summarizes its own copy of the conversation, so an earlier text may be gone there: every copy goes out whole.
 */
export function sentOncePerRequest(
	messages: Message[],
	sessionId: string | undefined,
	cwd: string | undefined,
): Message[] {
	if (cwd !== undefined) {
		const settings = loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrustFor({ sessionId, cwd }));
		if (resolveCompactionOwner(settings) === "sdk") return messages;
	}
	return projectRepeatedText(messages);
}
