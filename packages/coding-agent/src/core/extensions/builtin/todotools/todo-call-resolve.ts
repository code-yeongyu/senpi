import { applyTodoCommand } from "./todo-call-apply.ts";
import type { TodoCommand } from "./todo-call-command.ts";
import { interpretTodoCall } from "./todo-call-interpret.ts";
import { readTodoCall } from "./todo-call-read.ts";
import type { TodoOperation, TodoPhase } from "./todo-types.ts";

export type TodoResolved =
	| {
			readonly kind: "ran";
			readonly op: TodoOperation;
			readonly command: TodoCommand;
			readonly phases: TodoPhase[];
			readonly notes: readonly string[];
	  }
	| { readonly kind: "refused"; readonly reason: string; readonly recovery: readonly string[] };

export function resolveTodoCall(rawArgs: unknown, current: readonly TodoPhase[]): TodoResolved {
	const read = readTodoCall(rawArgs);
	const decision = interpretTodoCall(read, current);
	if (decision.kind === "refuse") return { kind: "refused", reason: decision.reason, recovery: decision.recovery };
	return {
		kind: "ran",
		op: decision.command.op,
		command: decision.command,
		phases: applyTodoCommand(current, decision.command),
		notes: decision.notes,
	};
}
