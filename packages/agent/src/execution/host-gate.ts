import type { ExecutionScope } from "./tool-host.ts";

/**
 * The hand host's own approval of a call before it runs (omo relay R3 security review: approval answered only on a
 * surface the sender cannot answer). A hand fed by a relay (`HandAuthority` `relayed`) runs every call and every device
 * file operation past it: the embedder classifies the call on this machine's own terms and answers from host state
 * (the owner's modes, an answer the owner gave on this machine). Nothing of the call's sender decides it.
 */
export interface HostGateCall {
	readonly executionId: string;
	readonly toolCallId: string;
	/** The tool name the call names; for a device file operation, `file.<op>` (never a tool's name). */
	readonly name: string;
	/** A device file operation's op (S40, `read`, `write`, `run`, ...); absent for a tool call. */
	readonly op?: string;
	readonly arguments: unknown;
	readonly scope: ExecutionScope;
}

export type HostGateRefusal = "host_approval_denied" | "host_approval_timeout" | "host_approval_unavailable";

export type HostGateVerdict =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: HostGateRefusal; readonly message: string };

/** Decides one call; `signal` aborts when the call is aborted before it starts. Never rejects for a refusal. */
export type HostGate = (call: HostGateCall, signal: AbortSignal) => Promise<HostGateVerdict>;
