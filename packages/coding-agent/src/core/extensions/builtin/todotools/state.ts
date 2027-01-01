// Ported and adapted from oh-my-pi's todo tool (MIT License).
// Copyright (c) 2025 Mario Zechner
// Copyright (c) 2025-2026 Can Bölük
// https://github.com/can1357/oh-my-pi

export { captureListAsk } from "./todo-ask.ts";
export { applyTodoCommand } from "./todo-call-apply.ts";
export { type RecoveryCall, type TodoCommand, type TodoDecision } from "./todo-call-command.ts";
export {
	type TodoCallRead,
	type TodoReadAlias,
	type TodoReadField,
	readTodoCall,
} from "./todo-call-read.ts";
export { type TodoResolved, resolveTodoCall } from "./todo-call-resolve.ts";
export {
	type AskNowNext,
	describeAskNowNext,
	formatAskNowNextHeader,
	formatHandoffCue,
	formatSummary,
	getTodoMarker,
	getTodoResultLines,
	GPT_HANDOFF_CUES,
	GPT_HANDOFF_LABELS,
	HANDOFF_CUES,
	PROGRESS_BLOCK_CLOSING_CUE,
	type HandoffMoment,
	handoffMomentOf,
	isIncompleteTodo,
	isTerminalTodoStatus,
	sanitizeTodoText,
} from "./todo-format.ts";
export {
	NEAR_MARGIN,
	NEAR_THRESHOLD,
	SUGGESTION_FLOOR,
	matchPhase,
	matchTask,
	type PhaseMatch,
	similarity,
	stripDisplayTags,
	type TaskMatch,
} from "./todo-near-match.ts";
export {
	findPhaseByName,
	findTaskByContent,
	getCompletionTransitions,
	nextActionableTask,
	normalizeInProgressTask,
} from "./todo-query.ts";
export {
	clonePhases,
	cloneTask,
	getLatestPhasesFromBranchEntries,
	getLatestTodoStateFromBranchEntries,
	getLatestTodosFromBranchEntries,
	getTodoStateFromToolResult,
	isTodoAsk,
	isTodoItem,
	isTodoItemArray,
	isTodoPhase,
	isTodoPhaseArray,
} from "./todo-storage.ts";
export {
	DEFAULT_INIT_PHASE,
	TODO_RESTORE_REQUEST_TYPE,
	TODO_STATE_ENTRY_TYPE,
	type TodoAsk,
	type TodoCompletionTransition,
	type TodoItem,
	type TodoOperation,
	type TodoPhase,
	type TodoState,
	type TodoStateEntry,
	type TodoStatus,
	type TodoToolDetails,
} from "./todo-types.ts";
export {
	getTodoWidgetLines,
	type TodoWidgetModel,
	type TodoWidgetRow,
} from "./todo-widget.ts";
