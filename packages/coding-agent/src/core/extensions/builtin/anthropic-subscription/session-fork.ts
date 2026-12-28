import type { Context } from "@earendil-works/pi-ai";
import type { AuthenticatedAttemptInput } from "./auth-attempt.ts";
import { buildDeferredPromptStream } from "./prompt-bridge.ts";
import type { SDKMessage, SdkQuery, SdkQueryHandle } from "./sdk-boundary.ts";
import { bindingFromEntry, bindingInvalidationReason, type ContinuityBinding, getBinding } from "./session-reattach.ts";
import { getSession, systemPromptWithRecord } from "./session-registry.ts";
import {
	buildDeltaPromptBlocks,
	configFingerprint,
	isTransmittedMessage,
	sentHashesForEntry,
	sentHashPrefixDigest,
	sentMessageHashes,
	sentMessages,
} from "./session-sync.ts";

/** Thrown before anything is sent: no Claude Code session is proven to hold the start of this conversation. */
class SessionForkUnavailableError extends Error {
	constructor(reason: string) {
		super(`No Claude Code session to fork: ${reason}`);
		this.name = "SessionForkUnavailableError";
	}
}

function lineageOf(sessionId: string): ContinuityBinding | undefined {
	const entry = getSession(sessionId);
	// After a move to another branch the transcript may end in the answer the user left. Closing the process drops the
	// entry's note of it, but not the reason its binding was invalidated.
	if (!entry) return bindingInvalidationReason(sessionId) === undefined ? getBinding(sessionId) : undefined;
	if (entry.pendingForkReason !== null || entry.taintedReason !== null || entry.branchInfo !== null) return undefined;
	return bindingFromEntry(entry, sentHashesForEntry(entry) ?? []);
}

/** An answer after the first message the lineage lacks is one the fork would leave out without a trace. */
function answeredBeyond(context: Context, sentCount: number): boolean {
	let sent = 0;
	for (const message of context.messages) {
		if (isTransmittedMessage(message)) sent += 1;
		else if (message.role === "assistant" && sent > sentCount) return true;
	}
	return false;
}

/** One question has one answer: the process may outlive it, and waiting for its exit would hold the answer back. */
async function* untilAnswered(query: SdkQueryHandle): AsyncGenerator<SDKMessage> {
	for await (const message of query) {
		yield message;
		if (message.type === "result") return;
	}
}

/**
 * Asks one question on top of the session's Claude Code conversation without adding to it (senpi#9600). The resident
 * transcript holds tool results the way this lane delivered them, which no replay of senpi's history reproduces, so
 * only a fork of that transcript repeats the turn's request prefix and reads its prompt cache.
 */
export function forkSessionQuery(input: {
	readonly sessionId: string | undefined;
	readonly resumeAllowed: boolean;
	readonly modelId: string;
	readonly context: Context;
	readonly auth: AuthenticatedAttemptInput;
	readonly customToolNameToSdk: ReadonlyMap<string, string>;
	readonly query: SdkQuery;
}): SdkQueryHandle {
	const { auth, context } = input;
	if (!input.resumeAllowed) throw new SessionForkUnavailableError("resuming is switched off");
	const lineage = input.sessionId === undefined ? undefined : lineageOf(input.sessionId);
	if (!lineage?.lastAssistantUuid || lineage.sdkSessionIdConfirmed === false)
		throw new SessionForkUnavailableError("no answered turn");
	if (lineage.accountName !== auth.accountName) throw new SessionForkUnavailableError("another account serves it");
	if (lineage.modelId !== input.modelId) throw new SessionForkUnavailableError("another model serves it");
	const fingerprint = configFingerprint(auth.options, context, auth.authLane, auth.accountName);
	if (fingerprint.systemPromptHash !== lineage.systemPromptHash || fingerprint.toolsetHash !== lineage.toolsetHash)
		throw new SessionForkUnavailableError("its prompt, tools or effort differ");
	const messages = sentMessages(context);
	const heldPrefix = lineage.sentPrefixHash ?? sentHashPrefixDigest(lineage.sentHashes);
	if (
		messages.length <= lineage.sentCount ||
		sentHashPrefixDigest(sentMessageHashes(messages), lineage.sentCount) !== heldPrefix ||
		answeredBeyond(context, lineage.sentCount)
	)
		throw new SessionForkUnavailableError("its messages differ");
	const query = input.query({
		prompt: buildDeferredPromptStream(() =>
			buildDeltaPromptBlocks(messages.slice(lineage.sentCount), input.customToolNameToSdk),
		),
		options: {
			...auth.options,
			systemPrompt: systemPromptWithRecord(auth.options.systemPrompt, lineage.promptRecord),
			resume: lineage.sdkSessionId,
			resumeSessionAt: lineage.lastAssistantUuid,
			forkSession: true,
			persistSession: false,
			maxTurns: 1,
		},
	});
	return {
		[Symbol.asyncIterator]: () => untilAnswered(query),
		interrupt: () => query.interrupt(),
		close: () => query.close(),
		...(query.initializationResult
			? { initializationResult: () => query.initializationResult?.() ?? Promise.resolve() }
			: {}),
	};
}
