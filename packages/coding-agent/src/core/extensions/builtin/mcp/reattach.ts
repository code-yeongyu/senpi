import { StaleExtensionContextError } from "../../stale-context-error.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../../types.ts";
import type { McpService } from "./service.ts";

/**
 * Attaches the session of a running command again, so that it gets what the command changed. A session that was closed
 * or replaced while the command waited needs nothing: the one in its place attaches by itself when it starts (senpi#9563).
 */
export async function reattachSession(
	service: Pick<McpService, "attachSession">,
	ctx: ExtensionCommandContext,
	pi: Pick<ExtensionAPI, "getActiveTools" | "setActiveTools" | "registerTool">,
): Promise<void> {
	try {
		await service.attachSession({ type: "session_start", reason: "reload" }, ctx, pi);
	} catch (error) {
		if (!(error instanceof StaleExtensionContextError)) throw error;
	}
}
