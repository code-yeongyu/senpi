import { createLookupHelper, type LookupHelper, type LookupInFlight } from "@code-yeongyu/senpi-machine-ops";
import { hasFunctions, realmRegistry } from "@earendil-works/pi-realm-registry";

/** How long a lookup waits for the one in flight before it goes to the helper process instead. */
const PATIENCE_MS = 250;

export interface LookupGate {
	/** Runs `lookup` of `path` in this process, or answers `undefined` when it has to go to the helper. */
	run<T>(path: string, lookup: () => Promise<T>): Promise<{ readonly answer: Promise<T> } | undefined>;
	/** The realm's one helper process, for the time a lookup hangs. */
	helper(): LookupHelper;
}

/**
 * Bounds the file threads the guard can lose (senpi#9424). A lookup on a mount that never answers keeps its thread for
 * good, and Node has four for all file work of the process. So the guard has one lookup in flight per realm, whatever the
 * number of sessions and calls in it, and gives the place back only when that lookup really ends. A worker thread is a
 * realm of its own on the same four threads, so this is a bound per worker and not for the whole process.
 */
function createLookupGate(): LookupGate {
	let startedAt: number | undefined;
	let inFlight: LookupInFlight | undefined;
	const helper = createLookupHelper({ inFlight: () => inFlight });
	const waiting: Array<(free: boolean) => void> = [];
	let patience: ReturnType<typeof setTimeout> | undefined;

	const giveBack = (): void => {
		startedAt = undefined;
		inFlight = undefined;
		clearTimeout(patience);
		patience = undefined;
		// All of them look again: the first takes the place, and the others wait for that one with a limit of their own.
		for (const each of waiting.splice(0)) each(true);
	};
	/** Waits for the lookup in flight; false when it takes too long. */
	const wait = (since: number): Promise<boolean> => {
		const left = since + PATIENCE_MS - performance.now();
		if (left <= 0) return Promise.resolve(false);
		return new Promise((wake) => {
			waiting.push(wake);
			patience ??= setTimeout(() => {
				patience = undefined;
				for (const each of waiting.splice(0)) each(false);
			}, left);
		});
	};

	return Object.freeze({
		run: async <T>(path: string, lookup: () => Promise<T>) => {
			while (startedAt !== undefined) if (!(await wait(startedAt))) return undefined;
			// The path may lead to a mount that is known to hang; only the helper can tell without touching it.
			if (helper.anyDead()) return undefined;
			startedAt = performance.now();
			const answer = lookup();
			inFlight = { path, ended: answer };
			answer.then(giveBack, giveBack);
			return { answer };
		},
		helper: () => helper,
	});
}

/** The realm's gate, shared by every engine copy in it. */
export const lookupGate = (): LookupGate =>
	realmRegistry("@code-yeongyu/senpi/moved-path-lookup-gate/v1", createLookupGate, (value): value is LookupGate =>
		hasFunctions(value, ["run", "helper"]),
	);
