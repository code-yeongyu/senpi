import { describe, expect, it } from "vitest";
import { matchPhase, matchTask } from "../../src/core/extensions/builtin/todotools/todo-near-match.ts";
import { resolveTodoCall } from "../../src/core/extensions/builtin/todotools/todo-call-resolve.ts";
import type { TodoPhase } from "../../src/core/extensions/builtin/todotools/state.ts";

function phasesWithTasks(...contents: string[]): TodoPhase[] {
	return [{ name: "Tasks", tasks: contents.map((content) => ({ content, status: "pending" as const })) }];
}

describe("todo model-path near-match resolution", () => {
	it("returns a unique exact task hit without a note", () => {
		const phases = phasesWithTasks("Deploy API");
		const outcome = resolveTodoCall({ op: "done", task: "Deploy API" }, phases);

		expect(matchTask(phases, "Deploy API", { near: true })).toEqual({ kind: "exact", content: "Deploy API" });
		expect(outcome.kind).toBe("ran");
		if (outcome.kind !== "ran") return;
		expect(outcome.notes).toEqual([]);
		expect(outcome.phases[0].tasks[0]).toEqual({ content: "Deploy API", status: "completed" });
	});

	it("near-matches one display-tag-equal task and phase with a note", () => {
		const phases: TodoPhase[] = [
			{ name: "Verification", tasks: [{ content: "\u001b[31mDeploy   API\u001b[0m", status: "pending" }] },
		];

		const task = matchTask(phases, " deploy api ", { near: true });
		const phase = matchPhase(phases, " verification ", { near: true });

		expect(task).toEqual({ kind: "near", content: "\u001b[31mDeploy   API\u001b[0m" });
		expect(phase).toEqual({ kind: "near", name: "Verification" });
	});

	it("returns a unique exact hit after stripping display tags without a note", () => {
		const phases: TodoPhase[] = [
			{ name: "Verification", tasks: [{ content: "\u001b[31mDeploy   API\u001b[0m", status: "pending" }] },
		];

		expect(matchTask(phases, "Deploy   API", { near: true })).toEqual({
			kind: "exact",
			content: "\u001b[31mDeploy   API\u001b[0m",
		});
	});

	it("refuses duplicate normalized task text as ambiguous and offers the candidates", () => {
		const phases: TodoPhase[] = [
			{ name: "One", tasks: [{ content: "Deploy API", status: "pending" }] },
			{ name: "Two", tasks: [{ content: " deploy   api ", status: "pending" }] },
		];
		const outcome = resolveTodoCall({ op: "done", task: "DEPLOY API" }, phases);

		expect(matchTask(phases, "DEPLOY API", { near: true })).toEqual({
			kind: "ambiguous-near",
			candidates: ["Deploy API", " deploy   api "],
		});
		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain("close to several tasks");
	});

	it("keeps containment matches as suggestions so a negated sibling cannot be mutated", () => {
		const phases = phasesWithTasks("Do not deploy API to production");
		const outcome = resolveTodoCall({ op: "done", task: "Deploy API to production" }, phases);

		expect(matchTask(phases, "Deploy API to production", { near: true })).toEqual({
			kind: "missing",
			suggestion: "Do not deploy API to production",
		});
		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain('Did you mean "Do not deploy API to production"?');
		expect(phases[0].tasks[0].status).toBe("pending");
	});

	it("keeps paraphrase-like Dice matches as suggestions", () => {
		const phases = phasesWithTasks("Synthesize non-overlapping findings and current status");

		expect(matchTask(phases, "Synthesize findings and current status", { near: true })).toEqual({
			kind: "missing",
			suggestion: "Synthesize non-overlapping findings and current status",
		});
	});

	it("reports duplicate exact content across phases", () => {
		const phases: TodoPhase[] = [
			{ name: "Planning", tasks: [{ content: "Duplicate", status: "pending" }] },
			{ name: "Delivery", tasks: [{ content: "Duplicate", status: "pending" }] },
		];
		const outcome = resolveTodoCall({ op: "done", task: "Duplicate" }, phases);

		expect(matchTask(phases, "Duplicate", { near: true })).toEqual({
			kind: "ambiguous-exact",
			content: "Duplicate",
			phases: ["Planning", "Delivery"],
		});
		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain(
			'Task "Duplicate" is ambiguous: duplicate task text exists in phases "Planning", "Delivery".',
		);
	});

	it("preserves the task-ID error text verbatim", () => {
		const outcome = resolveTodoCall({ op: "done", task: "task-12" }, phasesWithTasks("Build release"));

		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain(
			'Task "task-12" not found. Tasks are referenced by content, not by IDs: pass the task\'s full text from the previous result.',
		);
	});

	it("preserves the empty-list hint verbatim", () => {
		const outcome = resolveTodoCall({ op: "done", task: "Unknown task" }, []);

		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain(
			'Task "Unknown task" not found (todo list is empty: was it replaced or not yet created?).',
		);
	});

	it.each(["done", "drop"] as const)("threads near-match notes through %s task targeting", (op) => {
		const outcome = resolveTodoCall({ op, task: " deploy api " }, phasesWithTasks("Deploy API"));

		expect(outcome.kind).toBe("ran");
		if (outcome.kind !== "ran") return;
		expect(outcome.phases[0].tasks[0].status).toBe(op === "done" ? "completed" : "abandoned");
		expect(outcome.notes).toContain('**MATCHED "Deploy API" (NEAR). COPY EXACT TEXT.**');
	});

	it("threads a near-match note through start task targeting", () => {
		const outcome = resolveTodoCall({ op: "start", task: " deploy api " }, phasesWithTasks("Deploy API"));

		expect(outcome.kind).toBe("ran");
		if (outcome.kind !== "ran") return;
		expect(outcome.phases[0].tasks[0].status).toBe("in_progress");
		expect(outcome.notes).toContain('**MATCHED "Deploy API" (NEAR). COPY EXACT TEXT.**');
	});

	it("does not near-match rm task targeting", () => {
		const outcome = resolveTodoCall({ op: "rm", task: " deploy api " }, phasesWithTasks("Deploy API"));

		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain('Did you mean "Deploy API"?');
	});

	it("near-matches a phase name with a note", () => {
		const outcome = resolveTodoCall({ op: "done", phase: " tasks " }, phasesWithTasks("Deploy API"));

		expect(outcome.kind).toBe("ran");
		if (outcome.kind !== "ran") return;
		expect(outcome.phases[0].tasks[0].status).toBe("completed");
		expect(outcome.notes).toContain('**MATCHED PHASE "Tasks" (NEAR). COPY EXACT NAME.**');
	});
});
