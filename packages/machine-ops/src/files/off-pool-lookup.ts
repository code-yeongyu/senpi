import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";
import { MachineOpError } from "../errors.ts";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "./bounded-realpath.ts";
import { createLookupHelper, type LookupAnswers, type LookupHelper } from "./lookup-helper.ts";

/** How long a lookup of this process may take before the helper process is asked too. */
const PATIENCE_MS = 250;
/** How long an idle helper stays: one check asks for several paths, one after the other. */
const IDLE_MS = 1000;

/** The realm's helper process, shared by every engine copy in it. */
const sharedHelper = (): LookupHelper =>
	realmRegistry("senpi.machine-ops.off-pool-lookup.v1", createLookupHelper, (value): value is LookupHelper =>
		hasFunctions(value, ["ask", "use", "anyDead"]),
	);

/** Undefined when the helper has no answer: it could not start, or the mount does not answer it either. */
async function askHelper<Op extends keyof LookupAnswers>(
	op: Op,
	path: string,
	cancelled: () => boolean,
): Promise<{ readonly answer: LookupAnswers[Op] } | undefined> {
	const helper = sharedHelper();
	const release = helper.use();
	try {
		return { answer: await helper.ask(op, path, 0, cancelled) };
	} catch (error) {
		if (error instanceof MachineOpError) return undefined;
		throw error;
	} finally {
		setTimeout(release, IDLE_MS).unref?.();
	}
}

/** Race a slow lookup with the caller's helper, leaving its lifetime and deadline to the caller (senpi#9608). */
export async function raceSlowLookup<T, U>(
	lookup: Promise<T>,
	ask: (cancelled: () => boolean) => Promise<U>,
): Promise<T | U> {
	const early = await withResolutionDeadline(lookup, PATIENCE_MS);
	if (early !== RESOLUTION_TIMED_OUT) return early;
	let ended = false;
	const end = (): void => {
		ended = true;
	};
	lookup.then(end, end);
	// The helper takes one request at a time: one that this process has answered meanwhile leaves the queue.
	return Promise.race([lookup, ask(() => ended)]);
}

/**
 * A lookup of this process also waits for a free thread of the runtime's shared pool, so a busy pool looks like a mount
 * that does not answer (senpi#9596). The helper has a thread of its own: it answers when only the pool is busy, and gives
 * up fast on a mount that is silent. When it has no answer either, `lookup` keeps the rest of its own deadline.
 */
export async function answerOffPool<Op extends keyof LookupAnswers>(
	lookup: Promise<LookupAnswers[Op]>,
	op: Op,
	path: string,
	deadlineMs: number,
): Promise<LookupAnswers[Op] | typeof RESOLUTION_TIMED_OUT> {
	const startedAt = performance.now();
	return raceSlowLookup(lookup, async (cancelled) => {
		const answered = await askHelper(op, path, cancelled);
		return answered
			? answered.answer
			: withResolutionDeadline(lookup, Math.max(0, startedAt + deadlineMs - performance.now()));
	});
}
