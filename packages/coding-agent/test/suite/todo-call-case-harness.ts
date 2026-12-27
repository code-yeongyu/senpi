import { expect } from "vitest";
import { resolveTodoCall } from "../../src/core/extensions/builtin/todotools/todo-call-resolve.ts";
import type { TodoOperation, TodoPhase, TodoStatus } from "../../src/core/extensions/builtin/todotools/state.ts";

export type TaskSpec = { readonly content: string; readonly status: TodoStatus };
export type PhaseSpec = { readonly phase: string; readonly tasks: readonly TaskSpec[] };

export type ResolverRow = {
	readonly name: string;
	readonly list: readonly PhaseSpec[];
	readonly args: Record<string, unknown>;
	readonly expect: "ran" | "refused";
	readonly op?: TodoOperation;
	readonly guessed: boolean;
	readonly inferred: boolean;
	readonly named?: readonly string[];
	readonly carried?: readonly string[];
	readonly explicitInit?: boolean;
	readonly explicitStart?: boolean;
	readonly noteIncludes?: string;
	readonly phases?: readonly PhaseSpec[];
	readonly reasonIncludes?: string;
};

export function ph(name: string, ...tasks: ReadonlyArray<readonly [string, TodoStatus]>): PhaseSpec {
	return { phase: name, tasks: tasks.map(([content, status]) => ({ content, status })) };
}

export const openList: readonly PhaseSpec[] = [
	ph("P1", ["Deploy API", "in_progress"], ["Write docs", "pending"]),
	ph("P2", ["Ship release", "pending"]),
];
export const mixedList: readonly PhaseSpec[] = [
	ph("P1", ["Deploy API", "completed"], ["Write docs", "in_progress"]),
	ph("P2", ["Ship release", "pending"]),
];
export const closedList: readonly PhaseSpec[] = [
	ph("P1", ["Deploy API", "completed"], ["Write docs", "abandoned"]),
	ph("P2", ["Ship release", "completed"]),
];
export const nearList: readonly PhaseSpec[] = [
	ph("P1", ["Ship config migration to service 24", "in_progress"]),
	ph("P2", ["Write release notes", "pending"]),
];
export const closedNearList: readonly PhaseSpec[] = [
	ph("P1", ["Ship config migration to service 24", "completed"]),
	ph("P2", ["Write release notes", "pending"]),
];
export const negationList: readonly PhaseSpec[] = [
	ph("P1", ["Do not deploy API to production", "in_progress"]),
	ph("P2", ["Write release notes", "pending"]),
];
export const ambiguousNearList: readonly PhaseSpec[] = [
	ph("P1", ["Prepare release notes for build 7", "in_progress"]),
	ph("P2", ["Prepare release notes for build 8", "pending"]),
];
export const emptyList: readonly PhaseSpec[] = [];

export function phasesOf(list: readonly PhaseSpec[]): TodoPhase[] {
	return list.map((phase) => ({
		name: phase.phase,
		tasks: phase.tasks.map((task) => ({ content: task.content, status: task.status })),
	}));
}

export function specOf(phases: readonly TodoPhase[]): PhaseSpec[] {
	return phases.map((phase) => ({
		phase: phase.name,
		tasks: phase.tasks.map((task) => ({ content: task.content, status: task.status })),
	}));
}

function isTerminal(status: TodoStatus): boolean {
	return status === "completed" || status === "abandoned";
}

function statusMap(phases: readonly TodoPhase[]): Map<string, TodoStatus> {
	const map = new Map<string, TodoStatus>();
	for (const phase of phases) for (const task of phase.tasks) map.set(task.content, task.status);
	return map;
}

export function assertRowInvariants(row: ResolverRow): void {
	const before = phasesOf(row.list);
	const beforeStatus = statusMap(before);
	const outcome = resolveTodoCall(row.args, before);
	if (row.expect === "refused") {
		expect(outcome.kind, row.name).toBe("refused");
		if (outcome.kind !== "refused") return;
		if (row.reasonIncludes !== undefined) expect(outcome.reason, row.name).toContain(row.reasonIncludes);
		expect(outcome.recovery.length, row.name).toBeGreaterThan(0);
		for (const call of outcome.recovery) {
			expect(resolveTodoCall(JSON.parse(call), before).kind, `${row.name}: recovery ${call}`).toBe("ran");
		}
		return;
	}
	expect(outcome.kind, row.name).toBe("ran");
	if (outcome.kind !== "ran") return;
	if (row.op !== undefined) expect(outcome.op, row.name).toBe(row.op);
	if (row.phases !== undefined) expect(specOf(outcome.phases), row.name).toEqual(row.phases);
	expect(outcome.notes.length > 0, `${row.name}: note presence matches guess`).toBe(row.guessed);
	if (row.noteIncludes !== undefined) expect(outcome.notes.join("\n"), row.name).toContain(row.noteIncludes);
	const afterStatus = statusMap(outcome.phases);
	const named = new Set(row.named ?? []);
	if (row.inferred && row.explicitInit !== true) {
		for (const [content, status] of afterStatus) {
			const previous = beforeStatus.get(content);
			if (previous === undefined) {
				expect(named.has(content), `${row.name}: added task ${content} is named`).toBe(true);
				continue;
			}
			if (isTerminal(previous) !== isTerminal(status)) {
				expect(named.has(content), `${row.name}: terminal change of ${content} is named`).toBe(true);
			}
		}
	}
	if ((row.guessed || row.inferred) && row.explicitInit !== true) {
		const carried = new Set(row.carried ?? []);
		for (const content of beforeStatus.keys()) {
			if (afterStatus.has(content)) continue;
			expect(outcome.op === "rm" && carried.has(content), `${row.name}: removed ${content} unnamed`).toBe(true);
		}
	}
	if ((row.named ?? []).length > 1 && outcome.op !== "view") {
		for (const content of row.named ?? []) {
			if (beforeStatus.has(content)) {
				expect(afterStatus.has(content), `${row.name}: multi-target ${content} kept`).toBe(true);
			}
		}
	}
	expect(
		outcome.phases.flatMap((phase) => phase.tasks).filter((task) => task.status === "in_progress").length,
		`${row.name}: at most one in progress`,
	).toBeLessThanOrEqual(1);
	if (row.explicitStart !== true && row.explicitInit !== true) {
		for (const phase of outcome.phases) {
			for (const task of phase.tasks) {
				if (beforeStatus.get(task.content) === "completed") {
					expect(task.status, `${row.name}: completed ${task.content} not reopened`).toBe("completed");
				}
			}
		}
	}
}
