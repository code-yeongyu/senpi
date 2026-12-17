/**
 * `host_approval_list` / `host_approval_answer` (R3 `hand_link` approvals): the questions a hosted brain's
 * `prompt`-mode calls asked this machine's owner, and their answers. Answered only on a local connection of this
 * host: every delegated connection (all a relay forwards) is refused `host_approval_relayed`, so the brain, or anyone
 * else behind a forwarder, can neither read nor answer a question about its own calls.
 */
import type { HandLinkHost } from "./hand-link-command.ts";
import type { HostApprovalDecision } from "./host-approval-broker.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";
import { error } from "./session-router-errors.ts";

const DECISIONS: ReadonlySet<unknown> = new Set<HostApprovalDecision>(["once", "session", "deny"]);
const isDecision = (value: unknown): value is HostApprovalDecision => DECISIONS.has(value);

/** Why this connection may not see or answer questions, or undefined for a local connection. */
function refusal(host: HandLinkHost): string | undefined {
	if (host.defaults.handLink === undefined) return "host_approval_unsupported";
	const connection = host.writer.currentConnection();
	// Fail closed: a connection this host cannot name is never treated as local.
	if (connection === undefined || host.writer.delegations.viewOf(connection) !== undefined)
		return "host_approval_relayed";
	return undefined;
}

export function answerHostApprovalList(
	host: HandLinkHost,
	command: Extract<RpcCommand, { type: "host_approval_list" }>,
): RpcResponse {
	const refused = refusal(host);
	const endpoint = host.defaults.handLink;
	if (refused !== undefined || endpoint === undefined)
		return error(command.id, command.type, refused ?? "host_approval_unsupported");
	return {
		id: command.id,
		type: "response",
		command: "host_approval_list",
		success: true,
		data: { approvals: endpoint.approvals.list() },
	};
}

export function answerHostApprovalAnswer(
	host: HandLinkHost,
	command: Extract<RpcCommand, { type: "host_approval_answer" }>,
): RpcResponse {
	const refused = refusal(host);
	const endpoint = host.defaults.handLink;
	if (refused !== undefined || endpoint === undefined)
		return error(command.id, command.type, refused ?? "host_approval_unsupported");
	const { approvalId, decision } = command;
	if (typeof approvalId !== "string" || approvalId.length === 0 || !isDecision(decision))
		return error(command.id, command.type, "host_approval_malformed");
	const answered = endpoint.approvals.answer(approvalId, decision) === "answered";
	return {
		id: command.id,
		type: "response",
		command: "host_approval_answer",
		success: true,
		data: { answered },
	};
}
