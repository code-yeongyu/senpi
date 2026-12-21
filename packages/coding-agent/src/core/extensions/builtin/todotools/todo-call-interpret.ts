import { refuseDecision, runDecision, type TodoDecision } from "./todo-call-command.ts";
import { interpretAppend, interpretInit } from "./todo-call-interpret-list.ts";
import type { TodoCallRead } from "./todo-call-read.ts";
import { interpretRm, interpretStart, interpretStatus } from "./todo-call-interpret-targets.ts";
import { textsOfField, uniquePreservingOrder } from "./todo-call-targets.ts";
import { matchTask } from "./todo-near-match.ts";
import type { TodoOperation, TodoPhase } from "./todo-types.ts";

function hasAnyTask(current: readonly TodoPhase[]): boolean {
	return current.some((phase) => phase.tasks.length > 0);
}

function inferOperation(
	read: TodoCallRead,
	current: readonly TodoPhase[],
	notes: string[],
): TodoOperation | TodoDecision {
	const { op } = read;
	if (op !== undefined) return op;
	if (read.aliasIssue !== undefined) return refuseDecision(`Missing "op" and ${read.aliasIssue}`, [{ op: "view" }]);
	if (read.list.kind === "phases" || read.list.kind === "empty" || read.list.kind === "taskless") {
		notes.push("**OP OMITTED: READ AS init. PASS op.**");
		return "init";
	}
	if (read.list.kind === "invalid") return refuseDecision(read.list.reason, [{ op: "view" }]);
	if (read.items.kind === "phases") {
		return refuseDecision(
			'Missing "op": phased "items" can be an init list or phases to append; pass "op" explicitly.',
			[{ op: "view" }],
		);
	}
	if (read.alias !== undefined) {
		notes.push(`**OP OMITTED: READ AS ${read.alias.name}. PASS op.**`);
		return read.alias.name;
	}
	if (read.task.kind === "invalid") return refuseDecision(read.task.reason, [{ op: "view" }]);
	if (read.items.kind === "invalid") return refuseDecision(read.items.reason, [{ op: "view" }]);
	const texts = uniquePreservingOrder([...textsOfField(read.task), ...textsOfField(read.items)]);
	if (texts.length > 0) {
		if (read.phase !== undefined || read.phaseIssue !== undefined) {
			notes.push("**OP OMITTED: READ AS append. PASS op.**");
			return "append";
		}
		if (!hasAnyTask(current)) {
			notes.push("**OP OMITTED: READ AS init. PASS op.**");
			return "init";
		}
		let existingContent: string | undefined;
		for (const text of texts) {
			const match = matchTask(current, text, { near: true });
			if (match.kind === "exact" || match.kind === "near") existingContent ??= match.content;
			else if (match.kind === "ambiguous-exact") existingContent ??= match.content;
			else if (match.kind === "ambiguous-near") existingContent ??= match.candidates[0];
		}
		if (existingContent !== undefined) {
			return refuseDecision(
				'Missing "op": the task texts name existing tasks, so start, done and drop differ. Pass "op" explicitly.',
				[{ op: "done", task: existingContent }, { op: "start", task: existingContent }, { op: "view" }],
			);
		}
		notes.push("**OP OMITTED: READ AS append. PASS op.**");
		return "append";
	}
	if (read.phase !== undefined) {
		return refuseDecision('Missing "op": a "phase" target needs an explicit op (start, done, drop or rm).', [
			{ op: "view" },
		]);
	}
	if (read.phaseIssue !== undefined) return refuseDecision(read.phaseIssue, [{ op: "view" }]);
	notes.push("**OP OMITTED: READ AS view. PASS op.**");
	return "view";
}

export function interpretTodoCall(read: TodoCallRead, current: readonly TodoPhase[]): TodoDecision {
	if (read.argumentIssue !== undefined) return refuseDecision(read.argumentIssue, [{ op: "view" }]);
	if (read.opIssue !== undefined) return refuseDecision(read.opIssue, [{ op: "view" }]);
	const notes = [...read.notes];
	const op = inferOperation(read, current, notes);
	if (typeof op !== "string") return op;
	switch (op) {
		case "view":
			return runDecision({ op: "view" }, notes);
		case "init":
			return interpretInit(read, current, notes);
		case "append":
			return interpretAppend(read, current, notes);
		case "start":
			return interpretStart(read, current, notes);
		case "rm":
			return interpretRm(read, current, notes);
		case "done":
		case "drop":
			return interpretStatus(op, read, current, notes);
	}
}
