import type { ScheduleTimeout } from "./scan-boundaries.ts";

export const DEFAULT_SCAN_TIMEOUT_MS = 500;
export const DEFAULT_SCAN_PATH_LIMIT = 5_000;

export type DeadlineRaceResult<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "timeout" };

export interface ScanDeadline {
	readonly timeoutMs: number;
	remainingMs(): number;
	expired(): boolean;
	race<T>(work: Promise<T>): Promise<DeadlineRaceResult<T>>;
}

export function createScanDeadline(
	timeoutMs: number,
	now: () => number,
	scheduleTimeout: ScheduleTimeout,
): ScanDeadline {
	const deadlineMs = now() + timeoutMs;
	return {
		timeoutMs,
		remainingMs(): number {
			return deadlineMs - now();
		},
		expired(): boolean {
			return deadlineMs - now() <= 0;
		},
		async race<T>(work: Promise<T>): Promise<DeadlineRaceResult<T>> {
			const left = deadlineMs - now();
			if (left <= 0) {
				void work.catch(() => undefined);
				return { kind: "timeout" };
			}
			let cancel: (() => void) | undefined;
			const timer = new Promise<DeadlineRaceResult<T>>((resolve) => {
				cancel = scheduleTimeout(left, () => resolve({ kind: "timeout" }));
			});
			try {
				return await Promise.race([work.then((value): DeadlineRaceResult<T> => ({ kind: "ok", value })), timer]);
			} finally {
				cancel?.();
			}
		},
	};
}
