import type { TodoCommand } from "./todo-call-command.ts";
import { normalizeInProgressTask } from "./todo-query.ts";
import { clonePhases } from "./todo-storage.ts";
import type { TodoPhase } from "./todo-types.ts";

function findTaskByExactContent(
	phases: readonly TodoPhase[],
	content: string,
): { content: string; status: TodoPhase["tasks"][number]["status"] } | undefined {
	for (const phase of phases) {
		for (const task of phase.tasks) if (task.content === content) return task;
	}
	return undefined;
}

export function applyTodoCommand(current: readonly TodoPhase[], command: TodoCommand): TodoPhase[] {
	const phases = clonePhases(current);
	switch (command.op) {
		case "view":
			return phases;
		case "init": {
			const next: TodoPhase[] = command.phases.map((entry) => ({
				name: entry.phase,
				tasks: entry.items.map((content) => ({ content, status: "pending" as const })),
			}));
			normalizeInProgressTask(next);
			return next;
		}
		case "append": {
			if (command.entries.length === 0) return phases;
			for (const entry of command.entries) {
				if (entry.items.length === 0) continue;
				let phase = phases.find((candidate) => candidate.name === entry.phase);
				if (!phase) {
					phase = { name: entry.phase, tasks: [] };
					phases.push(phase);
				}
				for (const content of entry.items) phase.tasks.push({ content, status: "pending" });
			}
			normalizeInProgressTask(phases);
			return phases;
		}
		case "start": {
			for (const phase of phases) {
				for (const task of phase.tasks) {
					if (task.status === "in_progress" && task.content !== command.task) task.status = "pending";
				}
			}
			const hit = findTaskByExactContent(phases, command.task);
			if (hit) hit.status = "in_progress";
			normalizeInProgressTask(phases);
			return phases;
		}
		case "done":
		case "drop": {
			const status = command.op === "done" ? "completed" : "abandoned";
			if ("phase" in command) {
				const phase = phases.find((candidate) => candidate.name === command.phase);
				if (phase) for (const task of phase.tasks) task.status = status;
			} else {
				const targets = command.targets;
				for (const phase of phases) {
					for (const task of phase.tasks) if (targets.includes(task.content)) task.status = status;
				}
			}
			normalizeInProgressTask(phases);
			return phases;
		}
		case "rm": {
			if ("phase" in command) {
				const phase = phases.find((candidate) => candidate.name === command.phase);
				if (phase) phase.tasks = [];
			} else if ("targets" in command) {
				const targets = command.targets;
				for (const phase of phases) phase.tasks = phase.tasks.filter((task) => !targets.includes(task.content));
			} else {
				for (const phase of phases) phase.tasks = [];
			}
			normalizeInProgressTask(phases);
			return phases;
		}
		default: {
			const exhaustive: never = command;
			return exhaustive;
		}
	}
}
