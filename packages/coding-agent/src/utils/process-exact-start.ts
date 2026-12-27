/**
 * When a process started, exactly as its kernel stamps it, for telling two processes apart that wore one pid (senpi#9845).
 *
 * `processStartTime` is a wall-clock second, compared with a tolerance because probes round it. That is good enough to
 * read a record by, and not to signal by: another process can have started within the same second.
 *
 * - Linux: the boot and the start in clock ticks since that boot. No step of the wall clock moves either.
 * - macOS under Bun: the kernel's own start stamp with its microseconds. Node has no way to read them.
 * - Windows: `undefined`. A recorded start time there already is the exact FILETIME.
 */
import { readFileSync } from "node:fs";
import { createDarwinSysctlReader } from "./process-identity.ts";
import { readProcessStartTicks } from "./process-start-identity.ts";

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

export function readExactStart(pid: number, platform: NodeJS.Platform = process.platform): string | undefined {
	if (platform === "linux") return linuxExactStart(pid);
	if (platform === "darwin") return (darwinStart ??= loadDarwinStart())(pid);
	return undefined;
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
