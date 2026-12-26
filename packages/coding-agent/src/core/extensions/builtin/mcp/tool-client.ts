import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { answerUrlElicitationRequired } from "./elicitation-url-required.ts";
import { isModernMcpClient } from "./modern/request.ts";
import { callModernTool, listModernTools } from "./modern/tools.ts";
import { loadMcpSdkTypes } from "./sdk.lazy.ts";
import { mcpElapsedClock } from "./wrap.ts";
import type { McpJsonSchema, McpListedTool, McpToolResult } from "./tool-contracts.ts";

/**
 * Tool operations have an era-specific contract. The SDK client remains the
 * lifecycle/request owner, but its legacy tool helpers never parse modern data.
 */
// @modelcontextprotocol/sdk Protocol.request() attaches an abort listener to options.signal
// without removing it. Forward a caller signal through a per-call AbortController and detach
// in finally so long-lived session/connection signals never pin call options or closures (senpi#4999).
async function withIsolatedSignal<T>(
	options: RequestOptions | undefined,
	extraSignal: AbortSignal | undefined,
	run: (isolatedOptions: RequestOptions | undefined) => Promise<T>,
): Promise<T> {
	const callerSignal = options?.signal;
	if (callerSignal === undefined && extraSignal === undefined) return run(options);
	const callAbort = new AbortController();
	const forwardCaller = () => callAbort.abort(callerSignal?.reason);
	const forwardExtra = () => callAbort.abort(extraSignal?.reason);
	if (callerSignal?.aborted) callAbort.abort(callerSignal.reason);
	else callerSignal?.addEventListener("abort", forwardCaller, { once: true });
	if (extraSignal?.aborted) callAbort.abort(extraSignal.reason);
	else extraSignal?.addEventListener("abort", forwardExtra, { once: true });
	try {
		return await run({ ...options, signal: callAbort.signal });
	} finally {
		callerSignal?.removeEventListener("abort", forwardCaller);
		extraSignal?.removeEventListener("abort", forwardExtra);
	}
}

export async function listMcpTools(
	client: Client,
	params?: Parameters<Client["listTools"]>[0],
	options?: RequestOptions,
): Promise<{ tools: McpListedTool[]; nextCursor?: string }> {
	if (!isModernMcpClient(client)) {
		return withIsolatedSignal(options, undefined, (isolated) => client.listTools(params, isolated));
	}
	return listModernTools(client, params, options);
}

export async function callMcpToolRequest(
	client: Client,
	params: Parameters<Client["callTool"]>[0],
	outputSchema: McpJsonSchema | undefined,
	options?: RequestOptions,
): Promise<McpToolResult> {
	if (isModernMcpClient(client)) return callModernTool(client, params, outputSchema, options);
	try {
		return await callLegacyTool(client, params, options);
	} catch (error) {
		const answered = await answerUrlElicitationRequired(client, error);
		if (answered === undefined) throw error;
		return answered;
	}
}

// The SDK checks maxTotalTimeout only when progress arrives, so a call that keeps reporting would outlive
// its cap by up to one progress interval. The cap runs on its own clock and ends the call as a timeout.
async function callLegacyTool(
	client: Client,
	params: Parameters<Client["callTool"]>[0],
	options: RequestOptions | undefined,
): Promise<McpToolResult> {
	const total = options?.maxTotalTimeout;
	if (total === undefined) {
		return withIsolatedSignal(options, undefined, (isolated) => client.callTool(params, undefined, isolated));
	}
	const { ErrorCode, McpError } = await loadMcpSdkTypes();
	const deadline = new AbortController();
	const timer = mcpElapsedClock.schedule(
		() =>
			deadline.abort(
				new McpError(ErrorCode.RequestTimeout, "Maximum total timeout exceeded", {
					maxTotalTimeout: total,
					totalElapsed: total,
				}),
			),
		total,
	);
	try {
		return await withIsolatedSignal(options, deadline.signal, (isolated) =>
			client.callTool(params, undefined, isolated),
		);
	} finally {
		mcpElapsedClock.cancel(timer);
	}
}
