import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	computeFileLists,
	createFileOps,
	estimateContextTokens,
	extractFileOpsFromMessage,
	formatFileOperations,
} from "./compaction/index.ts";
import { getLatestTodoStateFromBranchEntries } from "./extensions/builtin/todotools/todo-storage.ts";
import { HELD_INPUT_ENTRY } from "./held-inputs.ts";
import { userMessageText } from "./user-text-blocks.ts";
import {
	POLICY_REFUSAL_CHECKPOINT,
	POLICY_REFUSAL_WORK,
	refusedTurnIndexes,
	stopsPolicyWork,
} from "./policy-refusal-exchange.ts";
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
	// A fresh prompt releases a Stop, but does not authorize replay of tasks from before it.
	// A refused task-only continuation also retires its source tasks.
	const retired = entries.findLastIndex((entry) => {
		if (entry.type === "custom_message") return entry.customType === POLICY_REFUSAL_WORK && excluded.has(entry.id);
		return stopsPolicyWork(entry);
	});
	return entries.slice(retired + 1).filter((entry) => !excluded.has(entry.id));
}

/** Keep the live request and its call/result pairs, including the edits that replaced refused output. */
function firstKept(live: AgentMessage[], input: AgentMessage | undefined): AgentMessage | undefined {
	if (input?.role !== "toolResult") return input;
	const end = live.lastIndexOf(input);
	const boundary = live.findLastIndex(
		(message, index) =>
			index < end &&
			(message.role === "compactionSummary" ||
				(message.role === "assistant" && message.stopReason !== "toolUse" && message.stopReason !== "error")),
	);
	const turn = live.slice(boundary + 1, end);
	return turn.find(
		(message) =>
			message.role === "user" ||
			message.role === "assistant" ||
			(message.role === "custom" && message.customType === HELD_INPUT_ENTRY),
	);
}

/** A mid-tool compaction may have kept the call but summarized the request it was serving. */
function unfinishedRequest(history: SessionEntry[], callId: string): string | undefined {
	for (let i = history.findIndex((entry) => entry.id === callId) - 1; i >= 0; i--) {
		const entry = history[i];
		if (entry.type === "custom_message" && entry.customType === HELD_INPUT_ENTRY)
			return userMessageText(entry.content);
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") return userMessageText(message.content);
		if (message.role === "assistant" && message.stopReason !== "toolUse") break;
	}
	return undefined;
}

/** Never copy a previous summary or pinned brief into the replacement. */
export function appendPolicyRefusalCheckpoint(
	manager: SessionManager,
	entries: SessionEntry[],
	live: AgentMessage[],
	input: AgentMessage | undefined,
	allowTasks: boolean,
) {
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
	const keep = firstKept(live, input);
	const firstKeptEntryId = keep && getSessionContextEntryId(keep);
	if (input && !firstKeptEntryId) throw new Error("Unrecorded input during policy recovery");
	const work = tasks.length ? "Open tasks\n" + tasks.join("\n") : "";
	const request =
		keep?.role === "assistant" && firstKeptEntryId ? unfinishedRequest(history, firstKeptEntryId) : undefined;
	const summary =
		"Earlier conversation omitted." +
		formatFileOperations(readFiles.slice(0, 40), modifiedFiles.slice(0, 40)) +
		(request ? "\n\nUnfinished request\n" + request : "") +
		(keep && work ? "\n\n" + work : "");
	const previous = live.findLast((message) => message.role === "compactionSummary");
	if (previous?.summary === summary) return [];
	const id = manager.appendCompaction(
		summary,
		firstKeptEntryId ?? null,
		estimateContextTokens(live).tokens,
		{ schema: POLICY_REFUSAL_CHECKPOINT },
		false,
		undefined,
		undefined,
		undefined,
		{ omitFirstUserMessage: true },
	);
	const appended = [id];
	if (keep) {
		for (const message of live.slice(live.indexOf(keep) + 1)) {
			if (message.role !== "custom" || message.customType === HELD_INPUT_ENTRY) continue;
			const target = getSessionContextEntryId(message);
			if (target) appended.push(manager.appendContextEdit(target, null));
		}
	} else if (work) {
		// A task-only request must be independently removable if the provider refuses it too.
		appended.push(manager.appendCustomMessageEntry(POLICY_REFUSAL_WORK, work, false));
	}
	return appended;
}
