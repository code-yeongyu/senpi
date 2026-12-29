import type { AgentSession } from "../../core/agent-session.ts";
import { isSessionArchived } from "../../core/session-archived.ts";
import { readSessionSettled, settledFields } from "../../core/session-settled.ts";
import type { SessionStatusEntryView } from "../rpc/session-status.ts";
import type { TerminalInputReceipt } from "./session-control-attach.ts";

// The terminal owns the session even when no extension has registered a socket.
// A retry crossing that boundary must find the original admission receipt.
class TerminalState {
	readonly receipts = new Map<string, TerminalInputReceipt>();
	readonly attached = new Set<string>();
	private readonly session: AgentSession;

	constructor(session: AgentSession) {
		this.session = session;
	}

	entryView(): SessionStatusEntryView {
		const manager = this.session.sessionManager;
		const path = this.session.sessionFile;
		const name = manager.getSessionName();
		return {
			state: "open",
			kind: "interactive",
			cwd: manager.getCwd(),
			attachments: 1 + this.attached.size,
			durableSessionId: this.session.sessionId,
			...(path !== undefined ? { sessionPath: path } : {}),
			...(name !== undefined ? { name } : {}),
			archived: isSessionArchived(manager),
			settled: settledFields(readSessionSettled(manager)),
			context: {},
		};
	}
}

const states = new WeakMap<AgentSession, TerminalState>();

export function terminalState(session: AgentSession): TerminalState {
	let state = states.get(session);
	if (!state) {
		state = new TerminalState(session);
		states.set(session, state);
	}
	return state;
}
