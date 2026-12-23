import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import type { RouterContext } from "./session-router-context.ts";
import { error } from "./session-router-errors.ts";

export function supportsSessionSpawns(host: RouterContext): boolean {
	return (
		host.writer.currentConnection() !== undefined &&
		host.registry.supportsSessionSpawns === true &&
		(host.defaults.toolRuntime ?? "in-process") === "in-process"
	);
}

/** The watcher belongs to the current attachment, not to a routing id or a client name. */
export function answerListSessionSpawns(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "list_session_spawns" }>,
): RpcResponse {
	const { id, type, sessionId, watch } = command;
	const connection = host.writer.currentConnection();
	if (connection === undefined || !supportsSessionSpawns(host)) return error(id, type, "session_spawns_unsupported");
	if (!host.sessionsByConnection.get(connection)?.has(sessionId)) {
		return error(id, type, "session_not_attached", {
			reason: "this connection is not attached to that session",
			action: "attach first with attach_session { sessionId, durableSessionId } or open_session { sessionPath }",
		});
	}
	if (watch !== undefined && typeof watch !== "boolean") return error(id, type, "invalid_watch");
	const entry = host.registry.peek(sessionId);
	if (entry?.state === "closing") return error(id, type, "session_closing");
	if (entry?.state !== "open") return error(id, type, "unknown_session");
	const inventory = entry.spawns;
	if (!inventory) return error(id, type, "session_spawns_unsupported");
	if (watch === true) {
		// A delegated socket can narrow its grants without dropping its attachment.
		const delegation = host.writer.delegations.recordOf(connection);
		const granted = () => !delegation || (!delegation.closed && delegation.granted.has("device_admin"));
		inventory.watch(connection, (event, watching) => {
			if (!granted()) {
				inventory.unwatch(connection);
				return;
			}
			host.writer.enqueueForAttachment(sessionId, connection, event, () => watching() && granted());
		});
	} else if (watch === false) {
		inventory.unwatch(connection);
	}
	return { id, type: "response", command: type, success: true, data: inventory.snapshot() };
}
