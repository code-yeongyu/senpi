/**
 * Asking the predecessor of a handoff to drain, once the successor owns the socket (`host-successor.ts`).
 *
 * A predecessor that granted the handoff (senpi#7044) is shown its grant over the connection it was issued on, and is
 * never signalled: it ignores a bare SIGUSR1. One from before the grant (`generation_handoff`) gets the signal, sent to
 * the pid its record proves once more and only because it advertised that it survives it. A predecessor that grants handoffs but
 * could not be asked (its child unresponsive) is sent nothing: its supervisor drains once it sees the public socket
 * taken (`host-supersession.ts`).
 */
import { handoffSupport } from "./host-decision.ts";
import type { HeldAdmission } from "./host-handoff-admission-request.ts";
import type { HostProtocolInfo } from "./host-protocol-info.ts";
import { provesHost, signalProven } from "./host-signal-proof.ts";
import type { DaemonPidFile } from "../../utils/process-identity.ts";

/** How long the predecessor is given to confirm the drain it admitted; it drains on losing the socket either way. */
const ADMITTED_DRAIN_TIMEOUT_MS = 10_000;

export async function requestPredecessorDrain(predecessor: {
	/** The record that proved the predecessor. */
	readonly owner: DaemonPidFile;
	readonly host: HostProtocolInfo;
	readonly admission: HeldAdmission | undefined;
	readonly socket: string;
	/** The endpoint's log, which proves a predecessor whose record has no start stamp. */
	readonly log: string;
}): Promise<void> {
	const { owner, host, admission, socket, log } = predecessor;
	const { pid } = owner;
	if (admission === undefined) {
		if (handoffSupport(host.capabilities) === "legacy")
			await signalProven(pid, "SIGUSR1", () => provesHost(owner, log));
		return;
	}
	if ((await admission.drain(ADMITTED_DRAIN_TIMEOUT_MS)) !== "unconfirmed") return;
	process.stderr.write(
		`generation handoff: the host replaced on ${socket} (pid ${pid}) did not confirm the drain it admitted; it drains itself on losing the public socket\n`,
	);
}
