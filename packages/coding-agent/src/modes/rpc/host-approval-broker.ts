/**
 * The questions a hosted brain's `prompt`-mode calls raise on this machine (R3 `hand_link`), answered only here. A
 * question is never a session dialog and never rides the `ui-dialog` plane: it is not in any session's dialog registry,
 * no relayed record names it, and only a local client of this host reads or answers it (`host_approval_list` /
 * `host_approval_answer`, refused on every delegated connection). Missing approval is a denial:
 * - no local answerer has looked at the questions lately (`presenceMs`): refused `host_approval_unavailable` at once,
 *   so the brain is not stalled;
 * - an unanswered question ends `host_approval_timeout` at `timeoutMs`;
 * - an aborted call ends its question as a denial.
 * `once` admits exactly that call. `session` admits that family for the hosted session at its current loop generation,
 * until the generation moves, the session's modes change or this process ends; there is no answer that outlives it.
 */
import { randomUUID } from "node:crypto";
import type { HostGateVerdict } from "@earendil-works/pi-agent-core";
import type { HandLinkFamily } from "./hand-approvals.ts";

export const HOST_APPROVAL_TIMEOUT_MS = 120_000;
/** How recently a local answerer must have listed the questions for a new one to be asked rather than refused. */
export const HOST_APPROVAL_PRESENCE_MS = 15_000;

export type HostApprovalDecision = "once" | "session" | "deny";

export interface HostApprovalRequest {
	readonly session: string;
	readonly generation: number;
	readonly family: HandLinkFamily;
	/** The tool the call names (`file.<op>` for a device file operation). */
	readonly tool: string;
	/** What the call does, shortened for a person to judge it; never sent back to the brain. */
	readonly summary: string;
}

export interface PendingHostApproval extends HostApprovalRequest {
	readonly id: string;
	/** ISO times the question was asked and is denied at. */
	readonly askedAt: string;
	readonly expiresAt: string;
}

export interface HostApprovalBroker {
	ask(request: HostApprovalRequest, signal: AbortSignal): Promise<HostGateVerdict>;
	/** The open questions, oldest first. Listing marks a local answerer present. */
	list(): readonly PendingHostApproval[];
	answer(id: string, decision: HostApprovalDecision): "answered" | "unknown";
	/** Ends every `session` answer of a hosted session (its modes changed, or its link ended). */
	forgetSession(session: string): void;
}

export interface HostApprovalBrokerOptions {
	readonly now?: () => number;
	readonly timeoutMs?: number;
	readonly presenceMs?: number;
	readonly mintId?: () => string;
}

const where = "on the device that runs the hosted agent's tools";
const denied = (family: HandLinkFamily, why: string): HostGateVerdict => ({
	ok: false,
	reason: "host_approval_denied",
	message: `The "${family}" call did not run: ${why}. Only the owner can allow it, ${where}.`,
});

export function createHostApprovalBroker(options: HostApprovalBrokerOptions = {}): HostApprovalBroker {
	const now = options.now ?? Date.now;
	const timeoutMs = options.timeoutMs ?? HOST_APPROVAL_TIMEOUT_MS;
	const presenceMs = options.presenceMs ?? HOST_APPROVAL_PRESENCE_MS;
	const mintId = options.mintId ?? randomUUID;
	const pending = new Map<
		string,
		{ readonly entry: PendingHostApproval; readonly settle: (d: HostApprovalDecision) => void }
	>();
	const grants = new Map<string, Set<string>>();
	let lastListed: number | undefined;
	const grantKey = (r: Pick<HostApprovalRequest, "generation" | "family">): string => `${r.generation}\0${r.family}`;

	return {
		ask(request, signal) {
			if (grants.get(request.session)?.has(grantKey(request)) === true) return Promise.resolve({ ok: true });
			if (signal.aborted) return Promise.resolve(denied(request.family, "the call was aborted"));
			if (lastListed === undefined || now() - lastListed > presenceMs)
				return Promise.resolve({
					ok: false,
					reason: "host_approval_unavailable",
					message: `The "${request.family}" call needs the owner's approval ${where}, and nobody there is answering approvals right now, so it did not run.`,
				});
			const askedAt = now();
			const entry: PendingHostApproval = {
				...request,
				id: mintId(),
				askedAt: new Date(askedAt).toISOString(),
				expiresAt: new Date(askedAt + timeoutMs).toISOString(),
			};
			return new Promise<HostGateVerdict>((resolve) => {
				const end = (verdict: HostGateVerdict): void => {
					clearTimeout(timer);
					signal.removeEventListener("abort", onAbort);
					pending.delete(entry.id);
					resolve(verdict);
				};
				const timer = setTimeout(
					() =>
						end({
							ok: false,
							reason: "host_approval_timeout",
							message: `The "${request.family}" call was not approved ${where} within ${Math.round(timeoutMs / 1000)} s, so it did not run.`,
						}),
					timeoutMs,
				);
				const onAbort = (): void => end(denied(request.family, "the call was aborted"));
				signal.addEventListener("abort", onAbort, { once: true });
				pending.set(entry.id, {
					entry,
					settle: (decision) => {
						if (decision === "session") {
							const held = grants.get(request.session) ?? new Set<string>();
							held.add(grantKey(request));
							grants.set(request.session, held);
						}
						end(decision === "deny" ? denied(request.family, "the owner denied it") : { ok: true });
					},
				});
			});
		},
		list() {
			lastListed = now();
			return [...pending.values()].map((held) => held.entry);
		},
		answer(id, decision) {
			const held = pending.get(id);
			if (held === undefined) return "unknown";
			held.settle(decision);
			return "answered";
		},
		forgetSession(session) {
			grants.delete(session);
		},
	};
}
