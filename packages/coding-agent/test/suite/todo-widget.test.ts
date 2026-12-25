import { describe, expect, it } from "vitest";
import {
	getTodoWidgetLines,
	type TodoItem,
	type TodoPhase,
	type TodoStatus,
} from "../../src/core/extensions/builtin/todotools/state.ts";

function task(content: string, status: TodoStatus): TodoItem {
	return { content, status };
}

function phase(name: string, tasks: readonly TodoItem[]): TodoPhase {
	return { name, tasks: [...tasks] };
}

function pendingTasks(count: number): TodoItem[] {
	return Array.from({ length: count }, (_, index) => task(`Pending ${index + 1}`, "pending"));
}

const rowsOf = (tasks: readonly TodoItem[]) => getTodoWidgetLines([phase("Review", tasks)])?.slice(2);

describe("todo widget sliding window", () => {
	it("shows the task before the active one, the active one and the next one", () => {
		const closed = [task("Completed 1", "completed"), task("Completed 2", "completed")];
		const active = task("Active", "in_progress");

		expect(getTodoWidgetLines([phase("Review", [...closed, active, ...pendingTasks(4)])])).toEqual([
			"Todo",
			"Review",
			"[✓] Completed 2",
			"[•] Active",
			"[ ] Pending 1",
		]);
		expect(rowsOf([active, ...pendingTasks(9)])).toEqual(["[•] Active", "[ ] Pending 1", "[ ] Pending 2"]);
		expect(rowsOf([task("First", "completed"), ...closed, active])).toEqual([
			"[✓] Completed 1",
			"[✓] Completed 2",
			"[•] Active",
		]);
		expect(getTodoWidgetLines([phase("Done", [task("Closed", "completed")])])).toBeUndefined();
	});

	it("skips tasks closed ahead of the active one and tasks of other phases", () => {
		const lines = getTodoWidgetLines([
			phase("Closed", [task("Old", "completed")]),
			phase("Active phase", [
				task("Dropped before", "abandoned"),
				task("Active", "in_progress"),
				task("Completed ahead", "completed"),
				task("Dropped ahead", "abandoned"),
				...pendingTasks(6),
			]),
			phase("Later", [task("Future", "pending")]),
		]);

		expect(lines).toEqual(["Todo", "Active phase", "[×] Dropped before", "[•] Active", "[ ] Pending 1"]);
	});

	it("fills three rows with neighbors of the active task at every position", () => {
		for (let taskCount = 1; taskCount <= 12; taskCount += 1) {
			for (let active = 0; active < taskCount; active += 1) {
				const status = (index: number): TodoStatus =>
					index < active ? "completed" : index === active ? "in_progress" : "pending";
				const rows = rowsOf(
					Array.from({ length: taskCount }, (_, index) => task(`Task ${index + 1}`, status(index))),
				);
				const shown = (rows ?? []).map((row) => Number(/\d+$/.exec(row)?.[0]) - 1);

				expect(shown).toHaveLength(Math.min(3, taskCount));
				expect(shown).toEqual(shown.map((_, offset) => (shown[0] ?? 0) + offset));
				expect(shown).toContain(active);
				if (active + 1 < taskCount) expect(shown).toContain(active + 1);
			}
		}
	});
});
