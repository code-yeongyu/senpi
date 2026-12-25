/**
 * `expectedDurableSessionId` on any record: the session its sender means. A routing id outlives the session behind it
 * (`new_session`, `switch_session`, a reopened handle), so an attachment checked once says nothing about a later record.
 * The router reads it for the commands the host answers itself, and the session's own handler reads it again right before
 * the record runs, because the session can change while a record waits. A record without the field runs as before.
 */
import type { RouterContext } from "./session-router-context.ts";
import { error } from "./session-router-errors.ts";
import type { RpcSessionEntry } from "./session-registry-types.ts";
import { RPC_ERROR_SESSION_IDENTITY_MISMATCH } from "./rpc-error-types.ts";
import type { RpcResponse } from "./rpc-types.ts";

/** Every record accepts `expectedDurableSessionId` and is refused when another session is behind its `sessionId`. */
export const EXPECTED_SESSION_CAPABILITY = "expected_durable_session_v1";

/** The durable id of the session a loaded entry holds now, as this host knows it. */
export function hostedDurableId(entry: RpcSessionEntry): string | undefined {
	return entry.runtime?.session.sessionId ?? entry.worker?.snapshot?.state.sessionId ?? entry.durableSessionId;
}

export function namesExpectedSession(record: object): boolean {
	return Reflect.get(record, "expectedDurableSessionId") !== undefined;
}

/** The refusal of a record that expects another session than `current`; any value that is not that id is refused. */
export function identityRefusal(
	record: object,
	current: string | undefined,
	reason: string,
	data: Readonly<Record<string, unknown>> = {},
): RpcResponse | undefined {
	const expected: unknown = Reflect.get(record, "expectedDurableSessionId");
	if (expected === undefined || (expected === current && expected !== "")) return undefined;
	const id: unknown = Reflect.get(record, "id");
	return error(
		typeof id === "string" ? id : undefined,
		String(Reflect.get(record, "type")),
		RPC_ERROR_SESSION_IDENTITY_MISMATCH,
		{ reason, ...data },
	);
}

/** A handle this host has not loaded is left to the command's own answer. `parked` is the durable id of a parked handle. */
export function identityGate(
	host: RouterContext,
	record: object,
	parked: { readonly durableSessionId?: string } | undefined,
): RpcResponse | undefined {
	if (!namesExpectedSession(record)) return undefined;
	const sessionId: unknown = Reflect.get(record, "sessionId");
	if (typeof sessionId !== "string") return identityRefusal(record, undefined, "record_names_no_session");
	if (parked) return identityRefusal(record, parked.durableSessionId, "another_session");
	const entry = host.registry.peek(sessionId);
	return entry && identityRefusal(record, hostedDurableId(entry), "another_session");
}
