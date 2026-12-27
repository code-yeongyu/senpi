/**
 * A recorded process start compared on ONE clock per platform (senpi#3816 review, mirroring
 * sisyphuslabs/omo-desktop-app#3968/#3969), so an NTP or VM wall-clock step never reads a live process as reused.
 *
 * - Linux: `/proc/<pid>/stat` start ticks on both sides. They count on the boot clock, which no wall-clock step
 *   moves, and reading them spawns nothing. A Linux `ps lstart` is derived through btime and moves with every step,
 *   so it is never compared.
 * - Elsewhere (macOS): `ps lstart` on both sides. macOS stores it as the wall time at fork and does not move it.
 */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createDarwinSysctlReader, processStartTimeMs, sameProcessStartMs } from "./process-identity.ts";

/** `/proc/<pid>/stat` field 22 (start time in clock ticks since boot), or `undefined` when unreadable or off Linux. */
export function readProcessStartTicks(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
	if (platform !== "linux") return undefined;
	try {
		return startTicksOf(readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return undefined;
	}
}

function startTicksOf(stat: string): string | undefined {
	// The command name (field 2) may contain spaces and parentheses; fields resume after its last ")".
	const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
	return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : undefined;
}

export interface RecordedStart {
	readonly ticks?: string;
	readonly time?: string;
}

export interface StartProbe {
	ticks(pid: number): string | undefined;
	time(pid: number): Promise<string | undefined>;
}

/** `unknown` whenever either side is missing or unreadable: an unreadable identity is never evidence of reuse. */
export type StartComparison = "same" | "changed" | "unknown";

export async function compareRecordedStart(
	pid: number,
	recorded: RecordedStart,
	platform: NodeJS.Platform,
	probe: StartProbe,
): Promise<StartComparison> {
	if (platform === "linux") {
		if (recorded.ticks === undefined) return "unknown";
		const observed = probe.ticks(pid);
		if (observed === undefined) return "unknown";
		return observed === recorded.ticks ? "same" : "changed";
	}
	if (recorded.time === undefined) return "unknown";
	const observed = await probe.time(pid);
	const recordedMs = processStartTimeMs(recorded.time);
	const observedMs = observed === undefined ? undefined : processStartTimeMs(observed);
	if (recordedMs === undefined || observedMs === undefined) return "unknown";
	return sameProcessStartMs(recordedMs, observedMs) ? "same" : "changed";
}

/*
 * A process's start exactly as its kernel stamps it, for telling two processes apart that wore one pid (senpi#9845).
 * A start time compared with a tolerance is good enough to read a record by, and not to signal by: another process can
 * have started within the same second.
 *
 * - Linux: the boot and the start in clock ticks since that boot. No step of the wall clock moves either.
 * - macOS under Bun: the kernel's own start stamp with its microseconds. Node has no way to read them.
 * - Windows: `undefined`. A recorded start time there already is the exact FILETIME.
 */
export type ExactStartReader = (pid: number) => string | undefined;

let linuxBootId: string | undefined;
let darwinStart: ((pid: number) => string | undefined) | undefined;

/** The field a record of a live process gets, so that it can later be told from any other process with its pid. */
export function recordExactStart(pid: number): { readonly exactStart?: string } {
	const exactStart = readExactStart(pid);
	return exactStart === undefined ? {} : { exactStart };
}

/**
 * Whether `pid` is still the recorded process, by the kernel's stamp alone: it does not move when the clock is set.
 * `undefined` when either side has none.
 */
export function matchesExactStart(
	record: { readonly pid: number; readonly exactStart?: string },
	read: ExactStartReader = readExactStart,
): boolean | undefined {
	const observed = record.exactStart === undefined ? undefined : read(record.pid);
	return observed === undefined ? undefined : observed === record.exactStart;
}

/** The exact start of `pid`, read without blocking, for code on a session's path. */
export async function exactStartOf(
	pid: number,
	platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
	if (platform !== "linux") return platform === "darwin" ? darwinExactStart(pid) : undefined;
	try {
		const ticks = startTicksOf(await readFile(`/proc/${pid}/stat`, "utf8"));
		linuxBootId ??= (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
		return ticks === undefined || linuxBootId === "" ? undefined : `linux:${linuxBootId}:${ticks}`;
	} catch {
		return undefined;
	}
}

function readExactStart(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
	if (platform === "linux") return linuxExactStart(pid);
	return platform === "darwin" ? darwinExactStart(pid) : undefined;
}

function darwinExactStart(pid: number): string | undefined {
	darwinStart ??= loadDarwinStart();
	return darwinStart(pid);
}

function linuxExactStart(pid: number): string | undefined {
	const ticks = readProcessStartTicks(pid);
	if (ticks === undefined) return undefined;
	try {
		linuxBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
	} catch {
		return undefined;
	}
	return linuxBootId === "" ? undefined : `linux:${linuxBootId}:${ticks}`;
}

function loadDarwinStart(): (pid: number) => string | undefined {
	const ffi = process.getBuiltinModule("bun:ffi") as typeof import("bun:ffi") | undefined;
	const read = ffi === undefined ? undefined : createDarwinSysctlReader(ffi);
	return (pid) => {
		const start = read?.(pid)?.startStamp;
		return start === undefined ? undefined : `darwin:${start}`;
	};
}
