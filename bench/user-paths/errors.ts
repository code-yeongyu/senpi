/** The driver could not observe what it needed: a frame never came, a process would not end, a tool is missing. */
export class BenchError extends Error {
	override readonly name = "BenchError";
}

/** The command line does not name a runnable measurement. */
export class UsageError extends Error {
	override readonly name = "UsageError";
}

/** One line per error, the one that came first in front of what then failed during cleanup. */
export function errorText(error: unknown): string {
	if (error instanceof SuppressedError) {
		return `${errorText(error.suppressed)}\nthen, during cleanup: ${errorText(error.error)}`;
	}
	return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
