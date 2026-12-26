// What one action caused across the whole process tree of a sample: read and write calls and bytes, context
// switches and processes started, read from /proc before and after the action, outside its timed part.
//
// A process that ends during the action has left /proc by the after reading. The driver still counts it when it
// can read the final counters while the process is a zombie (the commands CommandHome runs) or through Bun's
// resource usage at exit (the context switches of a process the driver spawned). What omo reaps before the after
// reading, and every child that both starts and ends inside the action, keeps only its CPU time (counted from
// the parent's cutime and cstime); its calls, bytes and context switches are not in these counts.
//
// /proc counters exist on Linux only; where they are missing the metrics are absent from the sample, not zero.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { ProcessTree } from "./process-tree.ts";
import { runAsRoot } from "./privileged.ts";

/** The fields read from /proc/<pid>/io and the thread statuses, under the names this report gives them. */
export const COUNTER_NAMES = [
	"readCalls",
	"writeCalls",
	"readChars",
	"writeChars",
	"storageReadBytes",
	"storageWriteBytes",
	"voluntarySwitches",
	"involuntarySwitches",
] as const;

export type CounterName = (typeof COUNTER_NAMES)[number];

/** One process's counters: /proc syscr, syscw, rchar, wchar, read_bytes, write_bytes and context switches. */
export type ProcessCounters = Readonly<Record<CounterName, number>>;

/** What one action caused, summed over every process of its sample. */
export interface ActionCounts extends ProcessCounters {
	readonly processesStarted: number;
}

/** Counters of a process that ended during the action, as far as they could still be read. */
export interface EndedProcess {
	readonly pid: number;
	readonly counters: Partial<ProcessCounters>;
}

/** What the driver saw on a terminal, which /proc does not hold. */
export interface TerminalCounts {
	readonly bytes: number;
	readonly paints: number;
}

/** The renderer wraps each painted frame in synchronized output; the start marker is written once per frame. */
const FRAME_BEGIN = "\x1b[?2026h";
const GONE = new Set<unknown>(["ENOENT", "ESRCH"]);
const DENIED = new Set<unknown>(["EACCES", "EPERM"]);

const codeOf = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined);

/** Sums every occurrence of a numeric field, for the output that holds the status of several threads. */
function sumField(text: string, name: string): number {
	let sum = 0;
	for (const match of text.matchAll(new RegExp(`^${name}:\\s+(\\d+)`, "gm"))) sum += Number(match[1]);
	return sum;
}

const field = (text: string, name: string): number => sumField(text, name);

/** /proc counters are Linux only; on another system the count metrics are left out rather than zero. */
export function procCountersAvailable(): boolean {
	return process.platform === "linux" && existsSync("/proc/self/io");
}

function countersOf(
	io: string,
	switches: { readonly voluntary: number; readonly involuntary: number },
): ProcessCounters {
	return {
		readCalls: field(io, "syscr"),
		writeCalls: field(io, "syscw"),
		readChars: field(io, "rchar"),
		writeChars: field(io, "wchar"),
		storageReadBytes: field(io, "read_bytes"),
		storageWriteBytes: field(io, "write_bytes"),
		voluntarySwitches: switches.voluntary,
		involuntarySwitches: switches.involuntary,
	};
}

/** Reads the process's own /proc entry as the driver user; a process of another user refuses with EACCES. */
function readDirect(pid: number): { readonly counters?: ProcessCounters; readonly denied: boolean } {
	try {
		const io = readFileSync(`/proc/${pid}/io`, "utf8");
		const switches = { voluntary: 0, involuntary: 0 };
		for (const thread of readdirSync(`/proc/${pid}/task`)) {
			if (!/^\d+$/.test(thread)) continue;
			try {
				const status = readFileSync(`/proc/${pid}/task/${thread}/status`, "utf8");
				switches.voluntary += field(status, "voluntary_ctxt_switches");
				switches.involuntary += field(status, "nonvoluntary_ctxt_switches");
			} catch (error) {
				// A thread that ended while its status was read is gone; the process may still be running.
				if (!GONE.has(codeOf(error))) throw error;
			}
		}
		return { counters: countersOf(io, switches), denied: false };
	} catch (error) {
		if (GONE.has(codeOf(error))) return { counters: undefined, denied: false };
		if (DENIED.has(codeOf(error))) return { counters: undefined, denied: true };
		throw error;
	}
}

/**
 * omo's eval kernel hides its /proc counters from other users; only that refusal goes through root, because a
 * sudo call takes milliseconds. A zombie refuses /proc/<pid>/io to its own user too, and is readable as root.
 */
function readThroughRoot(pid: number): ProcessCounters | undefined {
	// A process or one of its threads can end between the check and the cat; the reading then stops at what is
	// still there, so a thread that ended is counted only for the switches it had by then.
	const script = `[ -d /proc/${pid} ] || exit 0; cat /proc/${pid}/io 2>/dev/null || exit 0; for f in /proc/${pid}/task/*/status; do cat "$f" 2>/dev/null || true; done`;
	const text = runAsRoot(`reading the counters of process ${pid}`, script);
	if (text.trim() === "") return undefined;
	const switches = {
		voluntary: field(text, "voluntary_ctxt_switches"),
		involuntary: field(text, "nonvoluntary_ctxt_switches"),
	};
	return countersOf(text, switches);
}

/** The counters of one process now, or undefined when it has ended or /proc has none. */
export function readProcessCounters(pid: number): ProcessCounters | undefined {
	if (!procCountersAvailable()) return undefined;
	const direct = readDirect(pid);
	if (direct.counters !== undefined) return direct.counters;
	return direct.denied ? readThroughRoot(pid) : undefined;
}

/** The counters of every live process of the tree now. */
export function snapshotTree(tree: ProcessTree): ReadonlyMap<number, ProcessCounters> {
	const snapshot = new Map<number, ProcessCounters>();
	if (!procCountersAvailable()) return snapshot;
	for (const pid of tree.pids()) {
		const counters = readProcessCounters(pid);
		if (counters !== undefined) snapshot.set(pid, counters);
	}
	return snapshot;
}

const zero = (): Record<CounterName, number> => ({
	readCalls: 0,
	writeCalls: 0,
	readChars: 0,
	writeChars: 0,
	storageReadBytes: 0,
	storageWriteBytes: 0,
	voluntarySwitches: 0,
	involuntarySwitches: 0,
});

function add(totals: Record<CounterName, number>, counters: Partial<ProcessCounters>): void {
	for (const name of COUNTER_NAMES) totals[name] += counters[name] ?? 0;
}

const difference = (later: Partial<ProcessCounters>, earlier: Partial<ProcessCounters>): Partial<ProcessCounters> => {
	const delta: Partial<Record<CounterName, number>> = {};
	for (const name of COUNTER_NAMES) delta[name] = Math.max(0, (later[name] ?? 0) - (earlier[name] ?? 0));
	return delta;
};

/**
 * Sums the counters an action caused: the change of every process alive at both readings, the whole reading of
 * a process that started during it and is still alive, and what `ended` knows of one that is gone by then.
 */
export function actionCounts(
	before: ReadonlyMap<number, ProcessCounters>,
	after: ReadonlyMap<number, ProcessCounters>,
	ended: readonly EndedProcess[] = [],
): ActionCounts {
	const totals = zero();
	let processesStarted = 0;
	for (const [pid, counters] of after) {
		const start = before.get(pid);
		if (start === undefined) {
			processesStarted++;
			add(totals, counters);
		} else {
			add(totals, difference(counters, start));
		}
	}
	for (const process of ended) {
		if (after.has(process.pid)) continue; // still running: its after reading already holds all of it
		const start = before.get(process.pid);
		if (start === undefined) {
			processesStarted++;
			add(totals, process.counters);
		} else {
			add(totals, difference(process.counters, start));
		}
	}
	return { ...totals, processesStarted };
}

/** How many frames the terminal painted in `text` from `from` on. */
export function countScreenPaints(text: string, from: number): number {
	let paints = 0;
	for (let at = text.indexOf(FRAME_BEGIN, from); at !== -1; at = text.indexOf(FRAME_BEGIN, at + FRAME_BEGIN.length)) {
		paints++;
	}
	return paints;
}

/** Per-action metric values of one count reading; `terminal` is absent for a sample without a terminal. */
export function countMetrics(
	counts: ActionCounts | undefined,
	actions: number,
	terminal?: TerminalCounts,
): Readonly<Record<string, readonly number[]>> {
	const metrics: Record<string, readonly number[]> = {};
	if (counts !== undefined) {
		for (const name of COUNTER_NAMES) metrics[name] = [counts[name] / actions];
		metrics.processesStarted = [counts.processesStarted / actions];
	}
	if (terminal !== undefined) {
		metrics.terminalBytes = [terminal.bytes / actions];
		metrics.screenPaints = [terminal.paints / actions];
	}
	return metrics;
}
