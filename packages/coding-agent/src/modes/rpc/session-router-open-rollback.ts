import { compactUpdatesEnabled } from "../../core/engine-socket-flag.ts";
import type { OpenRpcSession } from "./session-registry.ts";
import { forgetSessionOwnership, releaseOwnedSession, releaseOwnerAttachment } from "./session-router-attachments.ts";
import { disposeReadyBinding } from "./session-router-close.ts";
import type { RouterContext } from "./session-router-context.ts";
import { fencePark } from "./session-router-park.ts";
import { endStartingBinding } from "./session-router-starting-binding.ts";

export interface FailedOpen {
	readonly opened: OpenRpcSession;
	/** The connection that already counts as attached, once this open recorded it. */
	readonly attachedOwner: string | undefined;
	/** The restore's open: it counted no attachment, so it has none to give back. */
	readonly unattached: boolean;
	/** This open told nobody of its session: a speculative open, or one its own caller cancelled. */
	readonly unannounced: boolean;
}

/** A connection that left gave its attachment back already, so its failed open has none left to count or release. */
function holds(host: RouterContext, connection: string, sessionId: string): boolean {
	return host.sessionsByConnection.get(connection)?.has(sessionId) === true;
}

/**
 * Whether the session outlives this failed open: it joined a session that was loaded before, or others joined the one
 * it loaded (senpi#10023) and its binding still serves them.
 */
export function survivesFailedOpen(host: RouterContext, failed: FailedOpen): boolean {
	const { opened, attachedOwner, unattached } = failed;
	const starting = host.startingBindings.get(opened.sessionId);
	if (starting?.failed) return false;
	if (opened.attached) return true;
	const entry = host.registry.peek(opened.sessionId);
	const own = unattached || (attachedOwner !== undefined && !holds(host, attachedOwner, opened.sessionId)) ? 0 : 1;
	if (entry?.state !== "open" || entry.attachments <= own) return false;
	return host.bindings.has(opened.sessionId) || starting !== undefined;
}

/** Undoes what an open did to its session: its own attachment, or the whole session when nothing else keeps it. */
export async function rollBackOpen(host: RouterContext, failed: FailedOpen): Promise<void> {
	const { opened, attachedOwner, unattached, unannounced } = failed;
	const { sessionId } = opened;
	if (survivesFailedOpen(host, failed)) {
		if (attachedOwner !== undefined) {
			if (!holds(host, attachedOwner, sessionId)) return;
			releaseOwnerAttachment(host, attachedOwner, sessionId);
		}
		if (!unattached) await releaseOwnedSession(host, sessionId);
		if (opened.attached && !compactUpdatesEnabled()) host.writer.forgetSession(sessionId);
		return;
	}
	const entry = host.registry.peek(sessionId);
	if (entry?.state === "closing") {
		// Whoever closes the session owes its terminal record and its teardown.
		await host.finalizations.get(sessionId)?.promise;
		return;
	}
	endStartingBinding(host, sessionId);
	// Only an open that loaded the session published session_opened and an open status, and only while the registry
	// still holds the live entry does its rollback owe the subscribers the terminal record (#3198 review, L1).
	const silent = unannounced && (entry === undefined || host.unannouncedOpens.has(entry));
	if (silent && entry?.speculative) {
		// A release can arrive after the binding is ready but before the ledger receives the park.
		fencePark(host, opened);
		delete entry.parkOwner;
		delete entry.parkOwned;
		delete entry.parkClosed;
		const binding = host.bindings.get(sessionId);
		if (binding) await disposeReadyBinding(host, sessionId, binding);
	}
	if (!silent && (entry?.runtime !== undefined || entry?.worker !== undefined))
		host.writer.sealRolledBackOpen(sessionId, entry.sessionPath);
	try {
		// Each close gives one attachment back: clients that joined a session whose binding failed lose it too.
		for (let held = Math.max(1, entry?.attachments ?? 1); held > 0; held--) await host.registry.close(sessionId);
	} catch {
		/* The open rollback has already removed the entry. */
	}
	forgetSessionOwnership(host, sessionId);
	host.writer.forgetSession(sessionId);
}
