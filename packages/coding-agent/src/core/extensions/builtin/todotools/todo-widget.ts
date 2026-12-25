// Ported and adapted from oh-my-pi's todo tool (MIT License).
// Copyright (c) 2025 Mario Zechner
// Copyright (c) 2025-2026 Can Bölük
// https://github.com/can1357/oh-my-pi

import { getTodoMarker, isIncompleteTodo, sanitizeTodoText } from "./todo-format.ts";
import { nextActionableTask } from "./todo-query.ts";
import type { TodoItem, TodoPhase } from "./todo-types.ts";

/** The widget sits right above the prompt, so it shows only the tasks around the active one. */
const TODO_WIDGET_MAX_TASKS = 3;

export type TodoWidgetModel = {
	readonly phaseName: string;
	/** The active task with its neighbors, in list order. */
	readonly tasks: readonly TodoItem[];
	/** Tasks of every phase, and how many of them are no longer open. */
	readonly total: number;
	readonly closed: number;
	readonly paused: boolean;
};

/** Whether the session is working or has live background work; only then is an item drawn as active. */
type TodoWidgetLiveness = { readonly working: boolean };

function getActivePhase(phases: readonly TodoPhase[]): TodoPhase | undefined {
	const activeTask = nextActionableTask(phases);
	if (!activeTask) return undefined;
	return phases.find((phase) => phase.tasks.includes(activeTask));
}

function formatTask(todo: TodoItem): string {
	return `${getTodoMarker(todo.status)} ${sanitizeTodoText(todo.content)}`;
}

function pausedTask(task: TodoItem): TodoItem {
	return task.status === "in_progress" ? { ...task, status: "pending" } : task;
}

export function getTodoWidgetModel(
	phases: readonly TodoPhase[],
	liveness: TodoWidgetLiveness,
): TodoWidgetModel | undefined {
	const phase = getActivePhase(phases);
	if (!phase) return undefined;
	const visible = getTasksAroundActive(phase);
	const tasks = phases.flatMap((each) => each.tasks);
	return {
		phaseName: phase.name,
		// Not working: no task carries the active mark and the title says so (senpi#1146).
		tasks: liveness.working ? visible : visible.map(pausedTask),
		total: tasks.length,
		closed: tasks.filter((task) => !isIncompleteTodo(task)).length,
		paused: !liveness.working,
	};
}

/** The task before the active one, the active one and the next pending one; at either end of the list, more from the other side. */
function getTasksAroundActive(phase: TodoPhase): readonly TodoItem[] {
	const activeTask = nextActionableTask([phase]);
	if (phase.tasks.length <= TODO_WIDGET_MAX_TASKS || !activeTask) return phase.tasks;
	const activeIndex = phase.tasks.indexOf(activeTask);
	const upcoming = phase.tasks.slice(activeIndex + 1).filter((task) => task.status === "pending");
	const candidates = [...phase.tasks.slice(0, activeIndex + 1), ...upcoming];
	const start = Math.max(0, Math.min(activeIndex - 1, candidates.length - TODO_WIDGET_MAX_TASKS));
	return candidates.slice(start, start + TODO_WIDGET_MAX_TASKS);
}

export function getTodoWidgetLines(
	phases: readonly TodoPhase[],
	liveness: TodoWidgetLiveness = { working: true },
): string[] | undefined {
	const model = getTodoWidgetModel(phases, liveness);
	if (!model) return undefined;
	return [
		model.paused ? `Todo · paused · ${model.total - model.closed} open` : "Todo",
		sanitizeTodoText(model.phaseName),
		...model.tasks.map(formatTask),
	];
}
