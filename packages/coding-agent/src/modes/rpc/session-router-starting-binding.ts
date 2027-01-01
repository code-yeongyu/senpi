import type { RpcSessionBinding } from "./session-binding.ts";
import type { RouterContext } from "./session-router-context.ts";

/** The binding of a loaded session while its extensions start (senpi#10023). */
export interface StartingBinding {
	/** Undefined for the few steps before it exists, and always for a worker's session. */
	binding: RpcSessionBinding | undefined;
	/** Set once it cannot be used: it stays registered until its session ends, so no other open builds a second one. */
	failed: boolean;
	readonly created: Promise<void>;
}

/** The binding commands and attaches use: ready, or still starting. */
export function sessionBinding(host: RouterContext, sessionId: string): RpcSessionBinding | undefined {
	const ready = host.bindings.get(sessionId);
	if (ready !== undefined) return ready;
	const starting = host.startingBindings.get(sessionId);
	return starting?.failed === false ? starting.binding : undefined;
}

/**
 * Whoever ends the session ends its starting binding too, before the session's scope closes. The extensions may never
 * finish, so nobody waits for the disposal: it begins now and is done whenever they are.
 */
export function endStartingBinding(host: RouterContext, sessionId: string): void {
	const binding = host.startingBindings.get(sessionId)?.binding;
	host.startingBindings.delete(sessionId);
	if (binding === undefined) return;
	const ending = async () => {
		binding.cancelPendingExtensionUiRequests?.();
		await binding.dispose();
	};
	ending().catch((cause: unknown) => {
		process.stderr.write(`senpi rpc binding dispose for session ${sessionId} failed: ${String(cause)}\n`);
	});
}
