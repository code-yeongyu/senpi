import type { CompactionResult } from "../../../compaction/index.ts";
import { buildSessionContext, type SessionEntry } from "../../../session-manager.ts";
import type { ExtensionContext, SessionBeforeCompactEvent } from "../../types.ts";
import { linkAbortSignal } from "./extension-wiring.ts";
import { type OpenAiRemoteCompactionDependencies, runOpenAiRemoteCompaction } from "./openai-remote.ts";
import {
	createOpenAiRemoteCompactionHeaders,
	isOpenAiRemoteCompactionModel,
	openAiRemoteCompactionOrigin,
	remoteRequestModel,
} from "./openai-remote-model.ts";
import { matchingReplayOrigin } from "./openai-remote-replay.ts";
import { supportsOpenAiResponsesRemoteCompactionV2 } from "./openai-remote-responses-v2.ts";
import { getOpenAiRemoteCompactionDetails } from "./openai-remote-schema.ts";
import type { CompactionGeometry } from "./orchestration.ts";
import { wouldCompactionOverflow } from "./rejected-recovery.ts";
import type { SpeculativeJob } from "./speculative-job.ts";

export function canWarmRemote(ctx: ExtensionContext): boolean {
	const model = ctx.model;
	if (!isOpenAiRemoteCompactionModel(model) || !supportsOpenAiResponsesRemoteCompactionV2(model)) return false;
	const settings = ctx.getCompactionSettings();
	return settings.enabled && settings.speculativeEnabled !== false && (ctx.getCompactionModel?.() ?? model) === model;
}

/** Per session. Do not persist historical throughput or learn from cancelled requests and idle gaps. */
export class RemoteLead {
	private last?: { tokens: number; at: number };
	private rate?: number;
	private duration?: number;

	observe(tokens: number, at: number): void {
		const prior = this.last;
		this.last = { tokens, at };
		if (!prior || tokens <= prior.tokens || at <= prior.at) return;
		const sample = (tokens - prior.tokens) / (at - prior.at);
		this.rate = this.rate === undefined ? sample : (this.rate * 3 + sample) / 4;
	}

	finished(ms: number): void {
		this.duration = this.duration === undefined ? ms : (this.duration + ms) / 2;
	}

	resetSample(): void {
		this.last = undefined;
	}

	// Cold start: budget a sixth of the threshold. A burst cannot start a paid job
	// before three quarters of the threshold, nor can it enlarge the grace band.
	tokens(geometry: CompactionGeometry): number {
		const { thresholdTokens, leadTokens } = geometry;
		const predicted = this.duration && this.rate ? this.duration * this.rate : thresholdTokens / 6;
		return Math.floor(Math.min(thresholdTokens / 4, Math.max(leadTokens, predicted)));
	}
}

/** A native request covers the whole snapshot, not just the part before firstKeptEntryId. */
export function coversRemoteSnapshot(job: SpeculativeJob, entries: readonly SessionEntry[]): boolean {
	const source = job.snapshot.branchEntries;
	if (!source?.length || !source.every((entry, i) => entries[i]?.id === entry.id)) return false;
	// Edits project back into earlier messages. System entries before a compaction
	// are not retained by the session projection, so they cannot be an appended tail.
	return !entries
		.slice(source.length)
		.some(
			(entry) =>
				entry.type === "context_edit" ||
				entry.type === "compaction" ||
				entry.type === "branch_summary" ||
				(entry.type === "message" && entry.message.role === "system"),
		);
}

export async function warmRemote(
	ctx: ExtensionContext,
	event: SessionBeforeCompactEvent,
	dependencies: OpenAiRemoteCompactionDependencies,
) {
	const last = event.branchEntries.findLast(
		(entry) =>
			entry.type === "custom_message" ||
			entry.type === "branch_summary" ||
			(entry.type === "message" && entry.message.role !== "system"),
	);
	if (
		!last ||
		(last.type === "message" && last.message.role === "assistant" && last.message.stopReason === "toolUse")
	) {
		return undefined;
	}
	const result = await runOpenAiRemoteCompaction(ctx, event, undefined, { ...dependencies, speculative: true });
	if (!result || event.signal.aborted) return undefined;
	return {
		...result,
		details: { ...result.details, mode: "openai-remote-prefix" as const, throughEntryId: last.id },
	};
}

// An exhausted remote attempt falls back to local summarization without a second
// network deadline. An unrelated checkpoint is discarded; the new route is cold.
export type RemoteHandoff =
	| { readonly kind: "fresh" }
	| { readonly kind: "fallback" }
	| { readonly kind: "ready"; readonly result: CompactionResult };

export async function claimRemote(
	ctx: ExtensionContext,
	job: SpeculativeJob,
	event: SessionBeforeCompactEvent,
): Promise<RemoteHandoff> {
	const model = ctx.model;
	const fresh = { kind: "fresh" } as const;
	if (
		!isOpenAiRemoteCompactionModel(model) ||
		!canWarmRemote(ctx) ||
		job.remoteSessionId !== ctx.sessionManager.getSessionId() ||
		!coversRemoteSnapshot(job, event.branchEntries)
	) {
		job.controller.abort();
		return fresh;
	}
	const unlink = linkAbortSignal(event.signal, job.controller);
	let result: CompactionResult | undefined;
	try {
		result = await job.promise;
	} finally {
		unlink();
	}
	if (!result || event.signal.aborted || job.controller.signal.aborted) return { kind: "fallback" };
	const details = getOpenAiRemoteCompactionDetails(result.details);
	if (details?.mode !== "openai-remote-prefix") return fresh;
	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model, { sessionId: job.remoteSessionId });
	if (!auth.ok) return fresh;
	const effective = remoteRequestModel(model, auth);
	if (effective.id !== details.modelId || effective.api !== details.api || effective.provider !== details.provider)
		return fresh;
	const request = await ctx.prepareProviderRequest?.(buildSessionContext(event.branchEntries).messages);
	const headers = createOpenAiRemoteCompactionHeaders(
		effective,
		{ apiKey: auth.apiKey, headers: request ? await request.transformHeaders(auth.headers ?? {}) : auth.headers },
		job.remoteSessionId,
	);
	if (!headers || !matchingReplayOrigin(details.origin, openAiRemoteCompactionOrigin(effective, headers)))
		return fresh;
	if (wouldCompactionOverflow(event.branchEntries, result, true, model, event.preparation.settings)) return fresh;
	return { kind: "ready", result: { ...result, tokensBefore: event.preparation.tokensBefore } };
}
