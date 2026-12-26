import { describe, expect, it } from "vitest";
import { resolveTodoCall } from "../../src/core/extensions/builtin/todotools/todo-call-resolve.ts";
import { DEFAULT_INIT_PHASE, type TodoPhase } from "../../src/core/extensions/builtin/todotools/state.ts";

describe("todo init duplicate resolution", () => {
	it("merges duplicate phases into their first occurrence without reordering items", () => {
		const outcome = resolveTodoCall(
			{
				op: "init",
				list: [
					{ phase: "Dockerfile", items: ["Create base image"] },
					{ phase: "Tests", items: ["Add coverage"] },
					{ phase: "Dockerfile", items: ["Install runtime"] },
				],
			},
			[],
		);
		if (outcome.kind !== "ran") throw new Error("expected init to run");

		expect(outcome.phases).toEqual([
			{
				name: "Dockerfile",
				tasks: [
					{ content: "Create base image", status: "in_progress" },
					{ content: "Install runtime", status: "pending" },
				],
			},
			{ name: "Tests", tasks: [{ content: "Add coverage", status: "pending" }] },
		]);
		expect(outcome.notes).toContain('**MERGED DUPLICATE PHASE "Dockerfile" IN "list".**');
	});

	it("keeps the first duplicate task in an init list and records a note", () => {
		const outcome = resolveTodoCall(
			{
				op: "init",
				list: [
					{ phase: "One", items: ["Keep first"] },
					{ phase: "Two", items: ["Keep first", "Keep second"] },
				],
			},
			[],
		);
		if (outcome.kind !== "ran") throw new Error("expected init to run");

		expect(outcome.phases).toEqual([
			{ name: "One", tasks: [{ content: "Keep first", status: "in_progress" }] },
			{ name: "Two", tasks: [{ content: "Keep second", status: "pending" }] },
		]);
		expect(outcome.notes).toContain('**KEPT FIRST DUPLICATE TASK "Keep first" IN "list".**');
	});

	it("refuses an init list whose only phase has no tasks", () => {
		const outcome = resolveTodoCall({ op: "init", list: [{ phase: "Empty", items: [] }] }, []);

		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain('"list" has no tasks');
	});
});

describe("todo append phase defaults", () => {
	it("uses the active task's phase when append omits phase", () => {
		const phases: TodoPhase[] = [
			{ name: "Active", tasks: [{ content: "Work now", status: "in_progress" }] },
			{ name: "Later", tasks: [{ content: "Work later", status: "pending" }] },
		];
		const outcome = resolveTodoCall({ op: "append", items: ["New task"] }, phases);
		if (outcome.kind !== "ran") throw new Error("expected append to run");

		expect(outcome.phases[0].tasks.map((task) => task.content)).toEqual(["Work now", "New task"]);
		expect(outcome.phases[1].tasks.map((task) => task.content)).toEqual(["Work later"]);
		expect(outcome.notes).toEqual([]);
	});

	it("uses the last phase when all existing tasks are terminal", () => {
		const phases: TodoPhase[] = [
			{ name: "Completed", tasks: [{ content: "Done", status: "completed" }] },
			{ name: "Abandoned", tasks: [{ content: "Dropped", status: "abandoned" }] },
		];
		const outcome = resolveTodoCall({ op: "append", items: ["Follow up"] }, phases);
		if (outcome.kind !== "ran") throw new Error("expected append to run");

		expect(outcome.phases[0].tasks.map((task) => task.content)).toEqual(["Done"]);
		expect(outcome.phases[1].tasks).toEqual([
			{ content: "Dropped", status: "abandoned" },
			{ content: "Follow up", status: "in_progress" },
		]);
		expect(outcome.notes).toEqual([]);
	});

	it("creates the default phase when append omits phase on an empty list", () => {
		const outcome = resolveTodoCall({ op: "append", items: ["First task"] }, []);
		if (outcome.kind !== "ran") throw new Error("expected append to run");

		expect(outcome.phases).toEqual([
			{ name: DEFAULT_INIT_PHASE, tasks: [{ content: "First task", status: "in_progress" }] },
		]);
		expect(outcome.notes).toEqual([]);
	});

	it("skips an already existing task as a successful no-op", () => {
		const phases: TodoPhase[] = [{ name: "Tasks", tasks: [{ content: "Already exists", status: "pending" }] }];
		const outcome = resolveTodoCall({ op: "append", phase: "Tasks", items: ["Already exists"] }, phases);
		if (outcome.kind !== "ran") throw new Error("expected append no-op to run");

		expect(outcome.phases).toEqual(phases);
		expect(outcome.notes).toEqual([]);
	});
});
