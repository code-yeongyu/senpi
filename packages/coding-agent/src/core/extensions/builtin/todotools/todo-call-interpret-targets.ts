import { type RecoveryCall, refuseDecision, runDecision, type TodoDecision } from "./todo-call-command.ts";
import type { TodoCallRead } from "./todo-call-read.ts";
import {
	collectTargets,
	fieldHasData,
	resolveAllTexts,
	resolvePhaseName,
	resolveTaskText,
} from "./todo-call-targets.ts";
import { matchTask } from "./todo-near-match.ts";
import { nextActionableTask } from "./todo-query.ts";
import type { TodoPhase } from "./todo-types.ts";

export function interpretStart(read: TodoCallRead, current: readonly TodoPhase[], notes: string[]): TodoDecision {
	const collected = collectTargets(read, notes, "start");
	if (collected.texts.length === 0) {
		return refuseDecision(
			read.phase !== undefined || read.phaseIssue !== undefined
				? 'start takes one task; "phase" alone cannot start a task. Pass the task text in "task".'
				: 'start needs one task text in "task".',
			[{ op: "view" }],
		);
	}
	if (collected.texts.length > 1) {
		const first = matchTask(current, collected.texts[0], { near: false });
		const recovery: RecoveryCall = first.kind === "exact" ? { op: "start", task: first.content } : { op: "view" };
		return refuseDecision(`start takes exactly one task; the call names ${collected.texts.length} tasks.`, [
			recovery,
		]);
	}
	const resolution = resolveTaskText(current, collected.texts[0], "start", true, notes);
	if (resolution.failure !== undefined || resolution.content === undefined) {
		return refuseDecision(resolution.failure ?? 'start needs one task text in "task".', [
			resolution.recovery ?? { op: "view" },
		]);
	}
	return runDecision({ op: "start", task: resolution.content }, notes);
}

export function interpretStatus(
	op: "done" | "drop",
	read: TodoCallRead,
	current: readonly TodoPhase[],
	notes: string[],
): TodoDecision {
	const collected = collectTargets(read, notes, op);
	if (collected.texts.length > 0) {
		const all = resolveAllTexts(current, collected.texts, op, notes);
		if (all.kind === "failed") return refuseDecision(all.failure, [all.recovery]);
		return runDecision({ op, targets: all.targets }, notes);
	}
	if (read.phaseIssue !== undefined) return refuseDecision(read.phaseIssue, [{ op: "view" }]);
	if (read.phase !== undefined) {
		const resolution = resolvePhaseName(current, read.phase, op, true, notes);
		if (resolution.failure !== undefined || resolution.name === undefined) {
			return refuseDecision(resolution.failure ?? `Phase ${JSON.stringify(read.phase)} not found.`, [
				resolution.recovery ?? { op: "view" },
			]);
		}
		return runDecision({ op, phase: resolution.name }, notes);
	}
	const active = nextActionableTask(current);
	if (active === undefined) {
		return refuseDecision(
			`No open task for ${op}: every task is completed, dropped or removed. Pass an exact task in "task" or a "phase".`,
			[{ op: "view" }],
		);
	}
	return runDecision({ op, targets: [active.content] }, notes);
}

/**
 * A blank `task` or `phase` sent alone reads as a target the model failed to fill, not as a request
 * to clear the list: only no target at all, or both blank (all-fields serializer padding), clears it.
 */
function singleBlankTarget(read: TodoCallRead): "task" | "phase" | undefined {
	if (read.blankTask && !read.blankPhase && read.phase === undefined) return "task";
	if (read.blankPhase && !read.blankTask && !fieldHasData(read.task)) return "phase";
	return undefined;
}

export function interpretRm(read: TodoCallRead, current: readonly TodoPhase[], notes: string[]): TodoDecision {
	const collected = collectTargets(read, notes, "rm");
	if (collected.texts.length > 0) {
		const all = resolveAllTexts(current, collected.texts, "rm", notes);
		if (all.kind === "failed") return refuseDecision(all.failure, [all.recovery]);
		return runDecision({ op: "rm", targets: all.targets }, notes);
	}
	if (read.phaseIssue !== undefined) return refuseDecision(read.phaseIssue, [{ op: "view" }]);
	if (read.phase !== undefined) {
		const resolution = resolvePhaseName(current, read.phase, "rm", false, notes);
		if (resolution.failure !== undefined || resolution.name === undefined) {
			return refuseDecision(resolution.failure ?? `Phase ${JSON.stringify(read.phase)} not found.`, [
				resolution.recovery ?? { op: "view" },
			]);
		}
		return runDecision({ op: "rm", phase: resolution.name }, notes);
	}
	const blankField = singleBlankTarget(read);
	if (blankField !== undefined) {
		return refuseDecision(
			`rm got a blank "${blankField}" and no other target; nothing was removed. Name the task or phase to remove, or send rm with no target to clear the whole list.`,
			[{ op: "view" }, { op: "rm" }],
		);
	}
	return runDecision({ op: "rm" }, notes);
}
