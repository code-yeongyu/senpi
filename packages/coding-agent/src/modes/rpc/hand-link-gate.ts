/**
 * The host gate of one hosted session's `hand_link` (R3): every call and device file operation the brain sends runs
 * past it right before it starts (agent-core `HostGate`). The family is this machine's reading of the call
 * (`hand-approvals.ts`); the mode is the owner's, as this machine's forwarder stamped it on the session's latest batch
 * (`hostApprovals`, read fail-closed). `read` runs; `allow` runs; `deny` is refused; `prompt` asks on this machine only
 * (`host-approval-broker.ts`).
 */
import type { HostGate, HostGateCall } from "@earendil-works/pi-agent-core";
import { DENY_EVERY_FAMILY, effectiveModes, familyOf, type HandLinkModes } from "./hand-approvals.ts";
import type { HostApprovalBroker } from "./host-approval-broker.ts";

const SUMMARY_MAX = 600;

/** What the call does, for the owner to judge: its tool and arguments, shortened. */
function summaryOf(call: HostGateCall): string {
	let args: string;
	try {
		args = JSON.stringify(call.arguments) ?? "";
	} catch {
		args = "(arguments that do not print)";
	}
	const line = `${call.name} ${args}`;
	return line.length > SUMMARY_MAX ? `${line.slice(0, SUMMARY_MAX - 1)}…` : line;
}

export interface HandLinkGate {
	readonly gate: HostGate;
	/** The modes of the session's newest batch; a change ends the session's `session` answers. */
	setModes(modes: HandLinkModes): void;
}

export function createHandLinkGate(options: {
	readonly session: string;
	readonly generation: number;
	readonly approvals: HostApprovalBroker;
}): HandLinkGate {
	let modes = DENY_EVERY_FAMILY;
	let key = JSON.stringify(modes);
	return {
		setModes(next) {
			const nextKey = JSON.stringify(next);
			if (nextKey !== key) options.approvals.forgetSession(options.session);
			modes = next;
			key = nextKey;
		},
		gate: async (call, signal) => {
			const family = familyOf(call);
			if (family === "read") return { ok: true };
			const mode = effectiveModes(modes)[family];
			if (mode === "allow") return { ok: true };
			if (mode === "deny")
				return {
					ok: false,
					reason: "host_approval_denied",
					message: `The "${family}" call did not run: the owner of the device that runs the hosted agent's tools does not allow "${family}" calls there.`,
				};
			return options.approvals.ask(
				{
					session: options.session,
					generation: options.generation,
					family,
					tool: call.name,
					summary: summaryOf(call),
				},
				signal,
			);
		},
	};
}
