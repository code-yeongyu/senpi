import { raceWithAbortSignal as raceWithAbortSignalIn } from "@earendil-works/pi-ai/utils/abort";

export { operationSignal } from "@earendil-works/pi-ai/utils/abort";

/** Stop waiting on abort while observing the abandoned operation through settlement. */
export function raceWithAbortSignal<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
	return signal ? raceWithAbortSignalIn(operation, signal) : operation;
}
