import { describe, expect, it } from "vitest";
import { matchPhase, matchTask, similarity } from "../../src/core/extensions/builtin/todotools/todo-near-match.ts";
import { resolveTodoCall } from "../../src/core/extensions/builtin/todotools/todo-call-resolve.ts";
import type { TodoPhase, TodoStatus } from "../../src/core/extensions/builtin/todotools/state.ts";

function listOf(entries: Array<[string, TodoStatus]>): TodoPhase[] {
	return [{ name: "P1", tasks: entries.map(([content, status]) => ({ content, status })) }];
}

const accepts: ReadonlyArray<readonly [string, string]> = [
	["Ship config migration to service 24", "Ship config migration to service 25"],
	["Prepare release notes for build 7", "Prepare release notes for bild 7"],
	["Update the deploy guide for the new flag", "Update the deploy guide for the new flags"],
	["Write tests for the queue handoff", "Write tests for the queue handler"],
	["Ship config migration to service 24", " ship  config migration to service 24 "],
];

const rejects: ReadonlyArray<readonly [string, string, number]> = [
	["Do not deploy API to production", "Deploy API to production", 0.868],
	["Synthesize non-overlapping findings and current status", "Synthesize findings and current status", 0.822],
	["Rehearse release bump and changelog fix", "Carry out review per checklist steps", 0.164],
	["Keep the draft open while resolving conflicts", "Push the conflict resolution and verify both orderings", 0.454],
	["Deliver status report via webhook", "Deliver status report", 0.769],
];

describe("labelled near-match table", () => {
	it.each(accepts)("accepts %j for query %j", (task, query) => {
		const phases = listOf([
			[task, "in_progress"],
			["Unrelated chores for tomorrow", "pending"],
		]);
		const match = matchTask(phases, query, { near: true });
		expect(match).toEqual({ kind: "near", content: task });
		expect(similarity(task, query)).toBeGreaterThanOrEqual(0.9);
		const outcome = resolveTodoCall({ op: "done", task: query }, phases);
		expect(outcome.kind).toBe("ran");
		if (outcome.kind !== "ran") return;
		expect(outcome.notes).toContain(`**MATCHED ${JSON.stringify(task)} (NEAR). COPY EXACT TEXT.**`);
	});

	it.each(rejects)("refuses %j for query %j below threshold", (task, query, expected) => {
		const phases = listOf([
			[task, "in_progress"],
			["Unrelated chores for tomorrow", "pending"],
		]);
		expect(similarity(task, query)).toBeCloseTo(expected, 2);
		const match = matchTask(phases, query, { near: true });
		expect(match.kind).toBe("missing");
		const outcome = resolveTodoCall({ op: "done", task: query }, phases);
		expect(outcome.kind).toBe("refused");
	});

	it("refuses ambiguity when two candidates are near and close", () => {
		const phases = listOf([
			["Prepare release notes for build 7", "in_progress"],
			["Prepare release notes for build 8", "pending"],
		]);
		const match = matchTask(phases, "Prepare release notes for build 9", { near: true });
		expect(match.kind).toBe("ambiguous-near");
		if (match.kind !== "ambiguous-near") return;
		expect(match.candidates).toEqual(["Prepare release notes for build 7", "Prepare release notes for build 8"]);
		expect(resolveTodoCall({ op: "done", task: "Prepare release notes for build 9" }, phases).kind).toBe("refused");
	});

	it("requires the margin over a runner-up above the threshold", () => {
		const phases = listOf([
			["Ship config migration to service 2", "in_progress"],
			["Ship config migration to service 24", "pending"],
		]);
		expect(
			similarity("Ship config migration to service 2", "Ship config migration to service 2!"),
		).toBeGreaterThanOrEqual(0.9);
		expect(
			similarity("Ship config migration to service 24", "Ship config migration to service 2!"),
		).toBeGreaterThanOrEqual(0.9);
		expect(matchTask(phases, "Ship config migration to service 2!", { near: true }).kind).toBe("ambiguous-near");
	});

	it("matches exactly after stripping display tags", () => {
		const phases: TodoPhase[] = [
			{ name: "P1", tasks: [{ content: "\u001b[31mDeploy API\u001b[0m", status: "pending" }] },
		];
		expect(matchTask(phases, "Deploy API", { near: true })).toEqual({
			kind: "exact",
			content: "\u001b[31mDeploy API\u001b[0m",
		});
	});

	it.each([
		"- [ ] Deploy API (in progress)",
		"Deploy API (dropped)",
		"[✓] Deploy API",
		"- [X] Deploy API",
		"Deploy API [in_progress] (P1)",
		"DEPLOY   api",
	])("reads %j as the task it was copied from, with a note", (query) => {
		const phases = listOf([
			["Deploy API", "in_progress"],
			["Deploy APIs", "pending"],
		]);
		expect(matchTask(phases, query, { near: true })).toEqual({ kind: "near", content: "Deploy API" });
		const done = resolveTodoCall({ op: "done", task: query }, phases);
		expect(done.kind).toBe("ran");
		if (done.kind !== "ran") return;
		expect(done.notes).toContain('**MATCHED "Deploy API" (NEAR). COPY EXACT TEXT.**');
		const removed = resolveTodoCall({ op: "rm", task: query }, phases);
		expect(removed.kind).toBe("refused");
		if (removed.kind !== "refused") return;
		expect(JSON.parse(removed.recovery[0])).toEqual({ op: "rm", task: "Deploy API" });
	});

	it("keeps near matches away from completed tasks when asked", () => {
		const phases = listOf([
			["Ship config migration to service 24", "completed"],
			["Write release notes", "pending"],
		]);
		const match = matchTask(phases, "Ship config migration to service 25", { near: true, nearOpenOnly: true });
		expect(match.kind).toBe("missing");
		if (match.kind !== "missing") return;
		expect(match.suggestion).toBe("Ship config migration to service 24");
		expect(matchTask(phases, "Ship config migration to service 25", { near: true })).toEqual({
			kind: "near",
			content: "Ship config migration to service 24",
		});
	});

	it("near-matches a phase name with a typo", () => {
		const phases: TodoPhase[] = [
			{ name: "Foundation", tasks: [] },
			{ name: "Verification", tasks: [{ content: "Run checks", status: "pending" }] },
		];
		expect(matchPhase(phases, "Verificatio", { near: true })).toEqual({ kind: "near", name: "Verification" });
		expect(matchPhase(phases, "Verificaton", { near: true })).toEqual({
			kind: "missing",
			suggestion: "Verification",
		});
	});

	it("never near-matches a phase for rm and keeps the suggestion in the refusal", () => {
		const phases: TodoPhase[] = [
			{ name: "Foundation", tasks: [{ content: "Lay groundwork", status: "completed" }] },
			{ name: "Verification", tasks: [{ content: "Run checks", status: "in_progress" }] },
		];
		expect(matchPhase(phases, "Verificatio", { near: false })).toEqual({
			kind: "missing",
			suggestion: "Verification",
		});
		const outcome = resolveTodoCall({ op: "rm", phase: "Verificatio" }, phases);
		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain('Phase "Verificatio" not found. Did you mean "Verification"?');
		expect(JSON.parse(outcome.recovery[0])).toEqual({ op: "rm", phase: "Verification" });
	});

	it("never near-matches rm and keeps the suggestion in the refusal", () => {
		const phases = listOf([
			["Ship config migration to service 24", "in_progress"],
			["Write release notes", "pending"],
		]);
		const outcome = resolveTodoCall({ op: "rm", task: "Ship config migration to service 25" }, phases);
		expect(outcome.kind).toBe("refused");
		if (outcome.kind !== "refused") return;
		expect(outcome.reason).toContain(
			'Task "Ship config migration to service 25" not found. Did you mean "Ship config migration to service 24"?',
		);
		expect(JSON.parse(outcome.recovery[0])).toEqual({ op: "rm", task: "Ship config migration to service 24" });
	});
});
