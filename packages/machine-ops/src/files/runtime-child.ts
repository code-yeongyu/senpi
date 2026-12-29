import { dirname } from "node:path";

/** Environment that makes a compiled senpi binary, or Electron, behave as the plain runtime for one child. */
export const RUNTIME_CHILD_ENV = { BUN_BE_BUN: "1", ELECTRON_RUN_AS_NODE: "1" } as const;

/** The working folder of a child that runs on this process's own executable: the one that holds the executable. */
export function runtimeChildFolder(): string {
	return dirname(process.execPath);
}
