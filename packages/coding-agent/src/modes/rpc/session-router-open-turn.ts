import { admitRetirement } from "../../core/session-retirement.ts";
import type { RpcCommand } from "./rpc-types.ts";
import { openInProgress, openInProgressWaitMs } from "./session-registry-attach.ts";
import type { RouterContext } from "./session-router-context.ts";

export type OpenTurn = NonNullable<Awaited<ReturnType<typeof takeOpenTurn>>>;

/**
 * An open's turn on its durable identity (senpi#9003): the identity's retirement lock, taken in order with this host's
 * other opens. It covers the load only. A loaded session is held by its own path reservation and lease, so the turn
 * ends there and the next open joins the session, however long this one still needs to answer (senpi#10023). An open
 * that waits for its turn therefore waits for a load it needs itself, whether or not the client that started it stayed.
 */
export function takeOpenTurn(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "open_session" }>,
	options: { readonly explicitReopen?: boolean; readonly signal?: AbortSignal; readonly waitMs?: number },
) {
	return admitRetirement(host.registry.agentDir ?? host.defaults.agentDir, command, options.explicitReopen, {
		pending: host.opensByDurableId,
		graceMs: options.waitMs ?? openInProgressWaitMs(),
		signal: options.signal,
		busy: () => openInProgress(command.sessionPath),
	});
}
