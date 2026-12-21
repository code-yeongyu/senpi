// Adapted from oh-my-pi's todo prompt (MIT License).
// Copyright (c) 2025 Mario Zechner
// Copyright (c) 2025-2026 Can Bölük
// https://github.com/can1357/oh-my-pi

export const TODO_TOOL_DESCRIPTION = `Plan and track work as a phased task list. No field is required; the tool infers the rest and says so.

## Calls
- Plan: {"op":"init","list":[{"phase":"Investigate","items":["Reproduce bug"]},{"phase":"Fix","items":["Patch parser"]}]} replaces the list. One phase: "items" instead of "list".
- Finish: {"op":"done"} completes the current task and starts the next; add "task" (text or array) for others.
- Add: {"op":"append","items":["Fix lint"]}, optional "phase".
- Also: start, drop (no longer needed), rm, view; "task" targets a task, "phase" a whole phase.

## Rules
- Work that changes or runs something gets a list before the first edit or command. A question answered without changing anything gets none.
- One checkable outcome per task, 5–10 words, in the user's language; never a task that restates the request. Every item the user listed is its own task: never merge, sample, or drop one.
- Mark a task done when its result is proved, in the same response as the next action. Never end a turn with todo as its only tool call.
- New instructions mid-task: append what they add, drop what they cancel; init again only on a redirect.
- Task and phase names are their identifiers (never generated IDs like "task-1"): keep them unique and unchanged; use view when lost.`;

export const TASK_MANAGEMENT_SECTION = `
<Task_Management>
## Todo Management

Work that changes or runs something gets a phased todo before the first edit or command. A question answered without changing anything gets none.

## Evidence
- File edit: inspect changed files + diagnostics.
- Build: exit code 0.
- Test run: passing output, or state the pre-existing failure.
</Task_Management>
`;

/** `TASK_MANAGEMENT_SECTION` as worded before the senpi#5335 diet, for presets that render full shared sections (senpi#5665). */
export const FULL_TASK_MANAGEMENT_SECTION = `
<Task_Management>
## Todo Management

Work that changes or runs something gets a phased todo before the first edit or command in the todo tool; its description carries the call forms and rules. A question answered without changing anything gets none. Mark each item done when its result is proved and reconcile the list against the newest user message before ending a turn.

## Evidence
- File edit: inspect the changed files and diagnostics.
- Build command: require exit code 0.
- Test run: require passing output, or state the pre-existing failure.
</Task_Management>
`;
