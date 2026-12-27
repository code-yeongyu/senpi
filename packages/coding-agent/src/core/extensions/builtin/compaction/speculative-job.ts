import type { CompactionResult } from "../../../compaction/index.ts";
import { createWarmAnchorSnapshot, type WarmAnchorSnapshot } from "../../../compaction/warm-anchor.ts";
import type { SpeculativeCompactionSnapshot } from "./speculative.ts";

export interface SpeculativeJob {
	generation: number;
	snapshot: SpeculativeCompactionSnapshot;
	readonly anchor: WarmAnchorSnapshot | undefined;
	controller: AbortController;
	promise: Promise<CompactionResult | undefined>;
	failure: Promise<Error | undefined>;
	armedAtTokens: number;
	completed: boolean;
	idleApplyInFlight: boolean;
	/** The finished summary, readable synchronously once `completed` is true; absent on failure or abort. */
	result?: CompactionResult;
	completedAt?: number;
}

export function trackSpeculativeJob(input: {
	generation: number;
	snapshot: SpeculativeCompactionSnapshot;
	controller: AbortController;
	settled: Promise<{ result: CompactionResult | undefined; error: Error | undefined }>;
	armedAtTokens: number;
}): SpeculativeJob {
	const job: SpeculativeJob = {
		generation: input.generation,
		snapshot: input.snapshot,
		anchor: createWarmAnchorSnapshot(input.snapshot.preparation.firstKeptEntryId, input.snapshot.branchEntries ?? []),
		controller: input.controller,
		promise: input.settled.then(({ result }) => result),
		failure: input.settled.then(({ error }) => error),
		armedAtTokens: input.armedAtTokens,
		completed: false,
		idleApplyInFlight: false,
	};
	void input.settled.then(({ result }) => {
		job.completed = true;
		job.result = result;
		job.completedAt = Date.now();
	});
	return job;
}
