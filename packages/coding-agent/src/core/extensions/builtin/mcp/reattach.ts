import { StaleExtensionContextError } from "../../stale-context-error.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "../../types.ts";
import type { McpService } from "./service.ts";

/** Whether the session of `ctx` was closed or replaced. */
export function isSessionGone(ctx: ExtensionCommandContext): boolean {
	try {
		void ctx.mode;
		return false;
	} catch (error) {
		if (error instanceof StaleExtensionContextError) return true;
		throw error;
	}
}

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
		// Sessions share the service, so a stale context can also be another one's. That is a fault, and this session is told.
		if (!isSessionGone(ctx)) throw error;
	}
}
