import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";

/** An exit code, null for a program ended at its deadline, or a start the system refuses. */
export type StartAnswer = number | null | { how: "error" | "throw"; code: string };

/** Answers every start of this process; returns the programs it was asked to start. */
export function answerStarts(answer: (file: string) => StartAnswer): string[] {
	const starts: string[] = [];
	const spawn = (file: string) => {
		starts.push(file);
		const result = answer(file);
		const child = new EventEmitter();
		if (typeof result === "number" || result === null) queueMicrotask(() => child.emit("exit", result));
		else {
			const error = Object.assign(new Error(`spawn ${result.code}`), { code: result.code });
			if (result.how === "throw") throw error;
			queueMicrotask(() => child.emit("error", error));
		}
		return child as childProcess.ChildProcess;
	};
	vi.spyOn(childProcess, "spawn").mockImplementation(spawn as typeof childProcess.spawn);
	syncBuiltinESMExports();
	return starts;
}
