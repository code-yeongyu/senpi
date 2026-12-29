/** The kernel's wait4 record of a process that ended (`Bun.spawn`'s `resourceUsage`): CPU time and peak RSS. */
export interface KernelUsage {
	readonly cpuTime: { readonly total: bigint | number };
	readonly maxRSS: number;
}

export interface ExitUsage {
	/** CPU time the process used over its life (utime + stime), in milliseconds. */
	readonly cpuMs: number;
	/** Peak resident set the process reached (ru_maxrss), in MB. */
	readonly peakRssMb: number;
}

/** Converts resourceUsage's microseconds and bytes into the milliseconds and MB the report uses. */
export function exitUsage(usage: KernelUsage): ExitUsage {
	return { cpuMs: Number(usage.cpuTime.total) / 1000, peakRssMb: usage.maxRSS / (1024 * 1024) };
}
