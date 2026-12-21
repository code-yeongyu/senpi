import type { TodoPhaseSpec } from "./todo-call-decode.ts";

export type TodoCommand =
	| { readonly op: "view" }
	| { readonly op: "init"; readonly phases: readonly TodoPhaseSpec[] }
	| { readonly op: "append"; readonly entries: readonly TodoPhaseSpec[] }
	| { readonly op: "start"; readonly task: string }
	| { readonly op: "done" | "drop"; readonly targets: readonly string[] }
	| { readonly op: "done" | "drop"; readonly phase: string }
	| { readonly op: "rm"; readonly targets: readonly string[] }
	| { readonly op: "rm"; readonly phase: string }
	| { readonly op: "rm" };

export type RecoveryCall =
	| { readonly op: "view" }
	| { readonly op: "append"; readonly phase?: string; readonly items: readonly string[] }
	| { readonly op: "start" | "done" | "drop" | "rm"; readonly task: string }
	| { readonly op: "done" | "drop" | "rm"; readonly phase: string }
	| { readonly op: "rm" };

export type TodoDecision =
	| { readonly kind: "run"; readonly command: TodoCommand; readonly notes: readonly string[] }
	| { readonly kind: "refuse"; readonly reason: string; readonly recovery: readonly string[] };

export function viewCall(): RecoveryCall {
	return { op: "view" };
}

export function runDecision(command: TodoCommand, notes: readonly string[]): TodoDecision {
	return { kind: "run", command, notes: [...new Set(notes)] };
}

export function refuseDecision(reason: string, recovery: readonly RecoveryCall[]): TodoDecision {
	const calls = recovery.map((call) => JSON.stringify(call));
	const first = calls[0] ?? JSON.stringify(viewCall());
	return { kind: "refuse", reason: `${reason} Run: ${first}`, recovery: calls };
}
