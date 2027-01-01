import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	computeFileLists,
	createFileOps,
	estimateContextTokens,
	extractFileOpsFromMessage,
	formatFileOperations,
} from "./compaction/index.ts";
import { getLatestTodoStateFromBranchEntries } from "./extensions/builtin/todotools/todo-storage.ts";
import { engineWakeSource } from "./engine-turn-hold.ts";
import { SESSION_CONTROL_DELIVERY_TYPE } from "./extensions/session-control-types.ts";
import { HELD_INPUT_ENTRY } from "./held-inputs.ts";
import { userMessageText } from "./user-text-blocks.ts";
import { POLICY_REFUSAL_CHECKPOINT, refusedTurnIndexes, stopsPolicyWork } from "./policy-refusal-exchange.ts";
import {
	getSessionContextEntryId,
	type SessionEntry,
	sessionEntryToContextMessages,
	type SessionManager,
} from "./session-manager.ts";

/** Read structured records across compactions, excluding edited entries and unmarked legacy refusals. */
function safeHistory(entries: SessionEntry[]) {
	const excluded = new Set(entries.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])));
	const messages = entries.flatMap((entry) => (excluded.has(entry.id) ? [] : sessionEntryToContextMessages(entry)));
	for (const index of refusedTurnIndexes(messages)) {
		const id = getSessionContextEntryId(messages[index]);
		if (id) excluded.add(id);
	}
	const retired = entries.findLastIndex(stopsPolicyWork);
	return entries.slice(retired + 1).filter((entry) => !excluded.has(entry.id));
}

export function isPolicyWorkInput(customType: string): boolean {
	return [
		HELD_INPUT_ENTRY,
		SESSION_CONTROL_DELIVERY_TYPE,
		"rpc-automatic-input",
		"goal",
		"monitor",
		"codemode",
	].includes(engineWakeSource(customType));
}

/** A mid-tool compaction can have kept the call but summarized the inputs it was serving. */
function unfinishedRequest(history: SessionEntry[], callId: string, pinnedId?: string): string {
	const inputs: string[] = [];
	for (let i = history.findIndex((entry) => entry.id === callId) - 1; i >= 0; i--) {
		const entry = history[i];
		if (entry.type === "custom_message" && isPolicyWorkInput(entry.customType))
			inputs.push(userMessageText(entry.content));
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user" && entry.id !== pinnedId) inputs.push(userMessageText(message.content));
		if (message.role === "assistant" && message.stopReason !== "toolUse") break;
	}
	return inputs.reverse().join("\n");
}

/** Replace only the summary. Keep the entire visible window, including directives and joined deliveries. */
export function appendPolicyRefusalCheckpoint(
	manager: SessionManager,
	entries: SessionEntry[],
	live: AgentMessage[],
	allowTasks: boolean,
) {
	const boundary = live.findLastIndex((message) => message.role === "compactionSummary");
	const previous = live[boundary];
	if (previous?.role !== "compactionSummary") return;
	const keep = live[boundary + 1];
	const firstKeptEntryId = keep && getSessionContextEntryId(keep);
	if (keep && !firstKeptEntryId) return;
	const history = safeHistory(entries);
	const files = createFileOps();
	for (const entry of history) {
		if (entry.type === "message") extractFileOpsFromMessage(entry.message, files);
	}
	const { readFiles, modifiedFiles } = computeFileLists(files);
	const { phases, ask } = getLatestTodoStateFromBranchEntries(history);
	const safePhases = allowTasks && (!ask || history.some((entry) => entry.id === ask.entryId)) ? phases : [];
	const tasks = safePhases.flatMap((phase) =>
		phase.tasks
			.filter((task) => task.status === "pending" || task.status === "in_progress")
			.map((task) => `- ${phase.name}: ${task.content}`),
	);
	const compaction = entries.findLast((entry) => entry.type === "compaction");
	const request =
		keep?.role === "assistant" && keep.stopReason === "toolUse" && firstKeptEntryId
			? unfinishedRequest(history, firstKeptEntryId, compaction?.firstUserMessage?.entryId)
			: "";
	const summary =
		"Previous compaction summary omitted." +
		formatFileOperations(readFiles.slice(0, 40), modifiedFiles.slice(0, 40)) +
		(request ? "\n\nUnfinished request\n" + request : "") +
		(tasks.length ? "\n\nOpen tasks (for reference only, no approval implied)\n" + tasks.join("\n") : "");
	if (previous.summary === summary) return;
	return manager.appendCompaction(summary, firstKeptEntryId ?? null, estimateContextTokens(live).tokens, {
		schema: POLICY_REFUSAL_CHECKPOINT,
	});
}
