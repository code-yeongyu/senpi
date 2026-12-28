import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimateTokens, findCutPoint } from "../../../compaction/compaction.ts";
import { findSessionBrief, type SessionBrief } from "../../../session-brief.ts";
import {
	buildSessionContext,
	buildSessionProjection,
	type CompactionEntry,
	type SessionEntry,
} from "../../../session-manager.ts";
import type { ModelUsabilityBudgetProjection } from "./model-usability-budget.ts";

export const RESUME_SLICE_SCHEMA = "senpi.compaction.resume-slice.v1";
export const RESUME_SLICE_ORIGIN = "resume-admission";

const PREVIEW_ENTRY_ID = "__senpi_resume_slice_preview__";
const MIN_KEEP_TOKENS = 1_024;
const MAX_CARRIED_SUMMARY_CHARS = 8_000;
const TRUNCATION_NOTE = "\n[Earlier checkpoint truncated]";

const CHECKPOINT_MARKER = [
	"[Resume recovery checkpoint]",
	"The conversation was larger than this model's context window has room for, so older context was reduced without any provider request.",
	"The complete transcript is still recorded in the session file. Continue from the retained messages and treat omitted details as unknown.",
].join("\n");

export interface ResumeSlicePlan {
	readonly firstKeptEntryId: string;
	readonly summary: string;
	readonly tokensBefore: number;
	readonly tokensAfter: number;
	readonly droppedEntries: number;
}

export interface ResumeSliceInput {
	readonly entries: readonly SessionEntry[];
	readonly projection: ModelUsabilityBudgetProjection;
	/**
	 * Provider-reported tokens per estimated token (senpi#3447). The projection's
	 * live context is in reported tokens, so every per-message measure is scaled by
	 * this before it is compared with the window. Left out when nothing was reported: the estimate then stands as it is,
	 * and no plan is made larger on its word.
	 */
	readonly tokenScale?: number;
}

/** `switchedTo`: the model a switch or a fallback fitted the context to; without it a session was restored. */
export function resumeSliceNotice(
	plan: ResumeSlicePlan,
	switchedTo?: { readonly id: string; readonly contextWindow: number },
): string {
	const cause =
		switchedTo === undefined
			? `Restored context of ${plan.tokensBefore} tokens exceeded this model's window, so older context was reduced to ${plan.tokensAfter} tokens before the first prompt.`
			: `Switching to ${switchedTo.id}: the conversation's ${plan.tokensBefore} tokens do not fit its ${switchedTo.contextWindow}-token window together with the room reserved for the answer and the next compaction, so older context was reduced to ${plan.tokensAfter} tokens without a summary.`;
	return `${cause} The full transcript is preserved in the session file.`;
}

function fixedOverheadTokens(projection: ModelUsabilityBudgetProjection): number {
	return (
		projection.systemPromptTokens +
		projection.activeToolSchemaTokens +
		projection.outputReserveTokens +
		projection.compactionReserveTokens +
		projection.speculationLeadTokens +
		projection.safetyMarginTokens
	);
}

function latestCompaction(entries: readonly SessionEntry[]): CompactionEntry | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index];
		if (entry?.type === "compaction") return entry;
	}
	return undefined;
}

function resolveBoundaryStart(entries: readonly SessionEntry[]): number {
	const previous = latestCompaction(entries);
	if (!previous) return 0;
	const keptIndex = entries.findIndex((entry) => entry.id === previous.firstKeptEntryId);
	if (keptIndex >= 0) return keptIndex;
	return entries.indexOf(previous) + 1;
}

function buildSliceSummary(entries: readonly SessionEntry[]): string {
	const carried = latestCompaction(entries)?.summary?.trim();
	if (!carried) return CHECKPOINT_MARKER;
	const bounded =
		carried.length <= MAX_CARRIED_SUMMARY_CHARS
			? carried
			: `${carried.slice(0, MAX_CARRIED_SUMMARY_CHARS - TRUNCATION_NOTE.length)}${TRUNCATION_NOTE}`;
	return `${CHECKPOINT_MARKER}\n\nEarlier checkpoint:\n${bounded}`;
}

/**
 * Live context tokens at `tokenScale` reported tokens per estimated token
 * (senpi#3447). A compaction or branch summary is written fresh and its estimate
 * is about right, so only the other messages take the reported ratio.
 */
export function chargeContextTokens(messages: readonly AgentMessage[], tokenScale: number): number {
	const { summaryTokens, otherTokens } = contextTokenParts(messages);
	return Math.ceil(summaryTokens + otherTokens * tokenScale);
}

export function contextTokenParts(messages: readonly AgentMessage[]): {
	readonly summaryTokens: number;
	readonly otherTokens: number;
} {
	let summaryTokens = 0;
	let otherTokens = 0;
	for (const message of messages) {
		const tokens = estimateTokens(message);
		if (message.role === "compactionSummary" || message.role === "branchSummary") summaryTokens += tokens;
		else otherTokens += tokens;
	}
	return { summaryTokens, otherTokens };
}

function measureSlicedContext(
	entries: readonly SessionEntry[],
	firstKeptEntryId: string,
	summary: string,
	tokensBefore: number,
	tokenScale: number,
	brief: SessionBrief | undefined,
): number {
	const preview: CompactionEntry = {
		type: "compaction",
		id: PREVIEW_ENTRY_ID,
		parentId: entries.at(-1)?.id ?? null,
		timestamp: new Date(0).toISOString(),
		summary,
		firstKeptEntryId,
		tokensBefore,
		fromHook: false,
		...(brief === undefined ? {} : { firstUserMessage: brief }),
	};
	return chargeContextTokens(buildSessionContext([...entries, preview], PREVIEW_ENTRY_ID).messages, tokenScale);
}

/**
 * Choose the smallest deterministic context reduction that lets an over-window
 * restored session carry an ordinary request. `findCutPoint` owns boundary
 * safety, so a retained tool result always keeps its originating tool call.
 */
export function planResumeSlice({
	entries,
	projection,
	tokenScale: reportedScale,
}: ResumeSliceInput): ResumeSlicePlan | undefined {
	const tokenScale = reportedScale ?? 1;
	const overhead = fixedOverheadTokens(projection);
	const keepBudget = projection.contextWindow - overhead;
	if (keepBudget < MIN_KEEP_TOKENS) return undefined;

	const entryList = [...entries];
	const boundaryStart = resolveBoundaryStart(entryList);
	const summary = buildSliceSummary(entryList);
	// A compaction keeps the session's first message; without it a plan would count too little (senpi#9737).
	const located = findSessionBrief(buildSessionProjection(entryList).entries);
	const briefIndex = entryList.findIndex((entry) => entry.id === located?.holder.id);

	const planAt = (firstKeptIndex: number): ResumeSlicePlan | undefined => {
		const firstKeptEntryId = entryList[firstKeptIndex]?.id;
		if (!firstKeptEntryId) return undefined;
		const tokensAfter = measureSlicedContext(
			entryList,
			firstKeptEntryId,
			summary,
			projection.liveContextTokens,
			tokenScale,
			located?.holder.type === "message" && briefIndex >= firstKeptIndex ? undefined : located?.brief,
		);
		if (tokensAfter + overhead > projection.contextWindow) return undefined;
		return {
			firstKeptEntryId,
			summary,
			tokensBefore: projection.liveContextTokens,
			tokensAfter,
			droppedEntries: Math.max(0, firstKeptIndex - boundaryStart),
		};
	};

	const measured = new Map<number, ResumeSlicePlan | undefined>();
	const planFor = (target: number): ResumeSlicePlan | undefined => {
		const index = findCutPoint(entryList, boundaryStart, entryList.length, target).firstKeptEntryIndex;
		if (!measured.has(index)) measured.set(index, planAt(index));
		return measured.get(index);
	};
	let fitting = keepBudget;
	let tooLarge = keepBudget;
	let best = planFor(keepBudget);
	// Without a reported scale the measure is a guess that puts Korean text at about a quarter of its real tokens, so a
	// plan that fits by it is not made larger.
	if (best && (reportedScale === undefined || best.droppedEntries === 0)) return best;
	// The cut weighs messages by its own estimate, not in reported tokens, so the target that fits is searched for on
	// either side of the budget: a larger one keeps more. A plan that drops nothing would be no reduction.
	if (best) {
		const most = planFor(Number.POSITIVE_INFINITY);
		if (most && most.droppedEntries > 0) return most;
		for (let plan: ResumeSlicePlan | undefined = best; plan && plan.droppedEntries > 0; plan = planFor(tooLarge)) {
			best = plan;
			fitting = tooLarge;
			tooLarge *= 2;
		}
	} else {
		fitting = Math.max(1, Math.floor(MIN_KEEP_TOKENS / tokenScale));
		best = planFor(fitting);
	}
	// To within 1/64 of the budget, which is less than one message usually weighs.
	while (best && tooLarge - fitting > Math.max(1, keepBudget / 64)) {
		const target = Math.floor((fitting + tooLarge) / 2);
		const plan = planFor(target);
		if (plan && plan.droppedEntries > 0) {
			best = plan;
			fitting = target;
		} else {
			tooLarge = target;
		}
	}
	return best ?? planAtEarliestFittingUserTurn(entryList, boundaryStart, planAt);
}

/**
 * `findCutPoint` keeps the entry that crosses its budget, so a single oldest turn
 * larger than the whole budget is never dropped by the search above. A cut at a
 * user turn is always boundary-safe, and the kept context only shrinks as the cut
 * moves later, so the earliest fitting user turn is found by binary search
 * (senpi#3447). A cut must keep a completed assistant reply: reducing the
 * conversation to only the request that just failed is no repair (#1873).
 */
function planAtEarliestFittingUserTurn(
	entries: readonly SessionEntry[],
	boundaryStart: number,
	planAt: (firstKeptIndex: number) => ResumeSlicePlan | undefined,
): ResumeSlicePlan | undefined {
	const lastCompletedReply = entries.findLastIndex(
		(entry) =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			entry.message.stopReason !== "error" &&
			entry.message.stopReason !== "aborted",
	);
	const userTurns: number[] = [];
	for (let index = boundaryStart + 1; index < lastCompletedReply; index++) {
		const entry = entries[index];
		if (entry?.type === "message" && entry.message.role === "user") userTurns.push(index);
	}
	let low = 0;
	let high = userTurns.length - 1;
	let best: ResumeSlicePlan | undefined;
	while (low <= high) {
		const middle = Math.floor((low + high) / 2);
		const index = userTurns[middle];
		const plan = index === undefined ? undefined : planAt(index);
		if (plan) {
			best = plan;
			high = middle - 1;
		} else {
			low = middle + 1;
		}
	}
	return best;
}
