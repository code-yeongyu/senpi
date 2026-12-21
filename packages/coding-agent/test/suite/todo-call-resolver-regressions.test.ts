import { describe, expect, it } from "vitest";
import { resolveTodoCall } from "../../src/core/extensions/builtin/todotools/todo-call-resolve.ts";
import { matchTask } from "../../src/core/extensions/builtin/todotools/todo-near-match.ts";
import type { TodoPhase, TodoStatus } from "../../src/core/extensions/builtin/todotools/state.ts";

function listOf(phases: Record<string, Array<[string, TodoStatus]>>): TodoPhase[] {
	return Object.entries(phases).map(([name, tasks]) => ({
		name,
		tasks: tasks.map(([content, status]) => ({ content, status })),
	}));
}

const open = listOf({
	P1: [
		["Deploy API", "in_progress"],
		["Write docs", "pending"],
	],
	P2: [["Ship release", "pending"]],
});

function ran(args: Record<string, unknown>, list: readonly TodoPhase[] = open) {
	const outcome = resolveTodoCall(args, list);
	if (outcome.kind !== "ran") throw new Error(`expected ran, got refused: ${outcome.reason}`);
	return outcome;
}

function refused(args: Record<string, unknown>, list: readonly TodoPhase[] = open) {
	const outcome = resolveTodoCall(args, list);
	if (outcome.kind !== "refused") throw new Error(`expected refused, got op ${outcome.op}`);
	expect(outcome.reason).not.toContain("\n");
	expect(outcome.reason).toContain("Run: ");
	const recovery = JSON.parse(outcome.recovery[0]);
	expect(resolveTodoCall(recovery, list).kind).toBe("ran");
	return outcome;
}

function statuses(list: readonly TodoPhase[]): Record<string, TodoStatus | undefined> {
	return Object.fromEntries(list.flatMap((phase) => phase.tasks.map((task) => [task.content, task.status])));
}

describe("issue #9354 expected call shapes", () => {
	it("{} runs view", () => {
		const outcome = ran({});
		expect(outcome.op).toBe("view");
		expect(outcome.phases).toEqual(open);
	});

	it("done and drop with no target act on the current task and refuse when nothing is open", () => {
		expect(statuses(ran({ op: "done" }).phases)).toMatchObject({
			"Deploy API": "completed",
			"Write docs": "in_progress",
		});
		expect(statuses(ran({ op: "drop" }).phases)).toMatchObject({
			"Deploy API": "abandoned",
			"Write docs": "in_progress",
		});
		const closed = listOf({ P1: [["Deploy API", "completed"]], P2: [["Ship release", "abandoned"]] });
		expect(refused({ op: "done" }, closed).reason).toContain("No open task for done");
		expect(refused({ op: "drop" }, closed).reason).toContain("No open task for drop");
	});

	it("done, drop and rm accept a task array, names in items, or names inside list", () => {
		expect(statuses(ran({ op: "done", task: ["Deploy API"] }).phases)["Deploy API"]).toBe("completed");
		expect(statuses(ran({ op: "drop", items: ["Ship release"] }).phases)["Ship release"]).toBe("abandoned");
		const removed = ran({ op: "rm", list: [{ phase: "P2", items: ["Ship release"] }] });
		expect(statuses(removed.phases)["Ship release"]).toBeUndefined();
	});

	it("a resolvable task wins over extra phase, list and items", () => {
		const outcome = ran({
			op: "done",
			task: "Deploy API",
			phase: "P2",
			list: [{ phase: "P2", items: ["Ship release"] }],
			items: ["Ship release"],
		});
		expect(statuses(outcome.phases)).toMatchObject({ "Deploy API": "completed", "Ship release": "pending" });
	});

	it("start with more than one task is refused", () => {
		expect(refused({ op: "start", items: ["Deploy API", "Write docs"] }).reason).toContain("exactly one task");
	});

	it("append with task and no items appends that task", () => {
		expect(statuses(ran({ op: "append", task: "Follow up" }).phases)["Follow up"]).toBe("pending");
	});

	it("append with a phased list appends each entry to its phase", () => {
		const outcome = ran({
			op: "append",
			list: [
				{ phase: "P1", items: ["Follow up"] },
				{ phase: "P3", items: ["Later"] },
			],
		});
		expect(outcome.phases.map((phase) => phase.name)).toEqual(["P1", "P2", "P3"]);
		expect(statuses(outcome.phases)).toMatchObject({ "Follow up": "pending", Later: "pending" });
	});

	it("append skips existing items and treats all-existing as a successful no-op", () => {
		const partial = ran({ op: "append", phase: "P1", items: ["Write docs", "Follow up"] });
		expect(partial.phases[0].tasks.map((task) => task.content)).toEqual(["Deploy API", "Write docs", "Follow up"]);
		const noop = ran({ op: "append", phase: "P1", items: ["Deploy API", "Write docs"] });
		expect(noop.phases).toEqual(open);
		expect(noop.notes).toEqual([]);
	});

	it("init with a non-empty list ignores stray task, phase and items", () => {
		const outcome = ran({
			op: "init",
			list: [{ phase: "Setup", items: ["Plan"] }],
			task: "Plan",
			phase: "Setup",
			items: ["Plan"],
		});
		expect(outcome.phases).toEqual([{ name: "Setup", tasks: [{ content: "Plan", status: "in_progress" }] }]);
		expect(outcome.notes.join("\n")).toContain("IGNORED STRAY");
	});

	it("init with one task runs when nothing is open and refuses otherwise", () => {
		const closed = listOf({ P1: [["Deploy API", "completed"]] });
		const outcome = ran({ op: "init", task: "New task", phase: "Setup" }, closed);
		expect(outcome.phases).toEqual([{ name: "Setup", tasks: [{ content: "New task", status: "in_progress" }] }]);
		expect(refused({ op: "init", task: "New task", phase: "Setup" }).reason).toContain('"task"');
	});

	it("no op with only new texts appends to the current phase", () => {
		const outcome = ran({ items: ["Follow up"] });
		expect(outcome.op).toBe("append");
		expect(outcome.phases[0].tasks.map((task) => task.content)).toEqual(["Deploy API", "Write docs", "Follow up"]);
	});

	it("no op with only texts that name existing tasks is refused", () => {
		const outcome = refused({ items: ["Deploy API"] });
		expect(outcome.reason).toContain("start, done and drop differ");
	});

	it("task text resolves exactly after stripping display tags, else one strongly similar candidate", () => {
		const tagged: TodoPhase[] = [
			{ name: "P1", tasks: [{ content: "\u001b[31mDeploy API\u001b[0m", status: "pending" }] },
		];
		expect(matchTask(tagged, "Deploy API", { near: true })).toEqual({
			kind: "exact",
			content: "\u001b[31mDeploy API\u001b[0m",
		});
		const near = listOf({ P1: [["Ship config migration to service 24", "in_progress"]] });
		expect(matchTask(near, "Ship config migration to service 25", { near: true })).toEqual({
			kind: "near",
			content: "Ship config migration to service 24",
		});
		const negation = listOf({ P1: [["Do not deploy API to production", "in_progress"]] });
		expect(matchTask(negation, "Deploy API to production", { near: true }).kind).toBe("missing");
	});

	it("decodes JSON op, JSON list strings, leaked markup, object entries and missing phase", () => {
		const jsonOp = ran({ op: JSON.stringify({ op: "init", items: ["Plan"] }) });
		expect(jsonOp.op).toBe("init");
		const jsonList = ran({ op: "init", list: JSON.stringify([{ phase: "P1", items: ["Plan"] }]) });
		expect(jsonList.phases[0].name).toBe("P1");
		const leaked = ran({ init: `list</arg_key><arg_value>[{"phase":"P1","items":["Plan"]}]` });
		expect(leaked.phases[0].name).toBe("P1");
		const objectEntry = ran({ op: "init", list: [{ phase: "P1", items: [{ content: "Plan" }] }] });
		expect(statuses(objectEntry.phases)["Plan"]).toBe("in_progress");
		const missingPhase = ran({ op: "init", list: [{ items: ["Plan"] }] });
		expect(missingPhase.phases[0].name).toBe("Tasks");
	});

	it("keeps explicit forms: init replaces, rm clears, a phase target covers the phase", () => {
		const replaced = ran({ op: "init", items: ["Plan"] });
		expect(replaced.phases).toEqual([{ name: "Tasks", tasks: [{ content: "Plan", status: "in_progress" }] }]);
		const cleared = ran({ op: "rm" });
		expect(cleared.phases.flatMap((phase) => phase.tasks)).toEqual([]);
		const phased = ran({ op: "done", phase: "P1" });
		expect(statuses(phased.phases)).toMatchObject({ "Deploy API": "completed", "Write docs": "completed" });
	});

	it("omits designed defaults from notes and notes every guess", () => {
		expect(ran({ op: "append", items: ["Follow up"] }).notes).toEqual([]);
		expect(ran({ op: "done", task: "Deploy API" }).notes).toEqual([]);
		expect(ran({ op: "done", task: " deploy api " }).notes.join("\n")).toContain("(NEAR)");
		expect(ran({}).notes.join("\n")).toContain("OP OMITTED");
	});

	it("a refusal names the reason and a runnable call and applies to none of several tasks", () => {
		const outcome = refused({ op: "done", items: ["Deploy API", "Missing"] });
		expect(outcome.reason).toContain('Task "Missing" not found');
		expect(outcome.reason).toMatch(/Run: \{.*"op":"done".*\}/);
	});
});
