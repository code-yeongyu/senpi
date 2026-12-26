import type { Message } from "@earendil-works/pi-ai";
import { projectRepeatedText } from "../../../repeated-text.ts";
import { projectTrustFor } from "../../../session-project-trust.ts";
import { loadAnthropicSubscriptionProviderSettingsFromDisk, resolveCompactionOwner } from "./settings.ts";

/**
 * The messages this lane sends: a repeated text goes out once. Not where Claude Code compacts its own transcript
 * (`compactionOwner: "sdk"`): senpi cannot tell what that transcript still holds, so every copy stays whole. The lane
 * refuses a request without a cwd, so that one has no owner to look up.
 */
export function projectLaneRepeats(messages: Message[], cwd: string | undefined, sessionId?: string): Message[] {
	if (cwd === undefined) return messages;
	const settings = loadAnthropicSubscriptionProviderSettingsFromDisk(cwd, projectTrustFor({ cwd, sessionId }));
	return resolveCompactionOwner(settings) === "senpi" ? projectRepeatedText(messages) : messages;
}
