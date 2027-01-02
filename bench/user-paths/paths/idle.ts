import { readdirSync, readFileSync } from "node:fs";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { ifReadable, processesOf } from "../sample-processes.ts";

const WINDOW_MS = 20_000;
const KEY = "q";

/** How often each thread has gone to sleep of its own accord. Each time but the last, something woke it again. */
function sleepsByThread(pids: readonly number[]): ReadonlyMap<string, number> {
	const threads = pids.flatMap((pid) =>
		(ifReadable(() => readdirSync(`/proc/${pid}/task`)) ?? []).map((tid) => `/proc/${pid}/task/${tid}/status`),
	);
	return new Map(
		threads.map((file) => {
			const status = ifReadable(() => readFileSync(file, "utf8")) ?? "";
			return [file, Number(/^voluntary_ctxt_switches:\s+(\d+)/m.exec(status)?.[1] ?? 0)];
		}),
	);
}

async function stayOpen(sample: Sample): Promise<Measurement> {
	const omo = sample.open();
	await omo.ready();
	await omo.idle();
	await omo.quiet();
	const before = sleepsByThread(await processesOf(sample));
	const from = omo.mark();
	const startedAt = performance.now();
	// The window is the action itself: nothing is awaited but the passing of time.
	await Bun.sleep(WINDOW_MS);
	const elapsedMs = performance.now() - startedAt;
	const after = sleepsByThread(await processesOf(sample));
	const wakeUps = [...after].reduce((sum, [thread, sleeps]) => sum + sleeps - (before.get(thread) ?? 0), 0);
	const measured = omo.measure(from, [elapsedMs], { wakeUpsPerSecond: [(wakeUps * 1000) / elapsedMs] });
	const minutes = elapsedMs / 60_000;
	const cpu = measured.metrics.cpuMs?.[0];
	const starts = measured.metrics.processesStarted?.[0];
	const perMinute: Record<string, readonly number[]> = {
		...(cpu === undefined ? {} : { idleCpuMsPerMinute: [cpu / minutes] }),
		...(starts === undefined ? {} : { processStartsPerMinute: [starts / minutes] }),
		wakeUpsPerMinute: [(wakeUps / elapsedMs) * 60_000],
	};
	const result: Measurement = { actions: measured.actions, metrics: { ...measured.metrics, ...perMinute } };
	omo.type(KEY);
	await omo.composerShows(KEY);
	return result;
}

export const path: PathDefinition = {
	id: "idle",
	rank: 12,
	ranked: "Idle session",
	action:
		"Leave omo open for 20 seconds: from the first idle moment after startup until 20 seconds later, when a typed character must still show. idleCpuMsPerMinute, processStartsPerMinute and wakeUpsPerMinute scale the window to one minute",
	run: (session) => session.sample({ variant: "empty" }, stayOpen),
};
