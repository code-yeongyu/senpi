import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { formatBytes } from "./kernel-memory.ts";

const READ_TIMEOUT_MS = 1_000;
const MIB = 1024 * 1024;
const KIB = 1024;

/** kern.memorystatus_vm_pressure_level: the kernel's own verdict, the one jetsam acts on. */
const DARWIN_PRESSURE_LEVELS: Readonly<Record<string, string>> = { "1": "normal", "2": "warning", "4": "critical" };

export type HostMemoryReader = () => Promise<string | undefined>;

/**
 * The host's memory state in a few words, for a notice about a kernel the system may have killed:
 * macOS memory pressure and swap in use, Linux available memory and swap in use, after the state of the memory limit
 * this process runs under when there is one: the machine can have plenty left. `undefined` when the
 * platform has no reading or it could not be taken in time; the notice then simply says less.
 */
export const readHostMemoryState: HostMemoryReader = async () => {
	try {
		if (process.platform === "darwin") return describeDarwin(await sysctl());
		if (process.platform === "linux") {
			const [limit, machine] = await Promise.all([describeCgroupLimit(), readFile("/proc/meminfo", "utf8")]);
			return [limit, describeLinux(machine)].filter((part) => part !== undefined).join("; ") || undefined;
		}
		return undefined;
	} catch {
		return undefined;
	}
};

/**
 * The cgroup memory limit with the least room left, of this process's group and the groups above it (cgroup v2).
 * `undefined` without one.
 */
export async function describeCgroupLimit(
	read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<string | undefined> {
	const group = /^0::(\/.*)$/mu.exec(await read("/proc/self/cgroup").catch(() => ""))?.[1];
	if (group === undefined) return undefined;
	const names = group.split("/").filter(Boolean);
	const limits = await Promise.all(
		[...names.keys(), names.length].map(async (depth) => {
			const dir = ["/sys/fs/cgroup", ...names.slice(0, depth)].join("/");
			try {
				const [max, current, events] = await Promise.all(
					["memory.max", "memory.current", "memory.events"].map((file) => read(`${dir}/${file}`)),
				);
				return {
					max: Number(max),
					used: Number(current),
					killed: Number(/^oom_kill (\d+)$/mu.exec(events ?? "")?.[1]),
				};
			} catch {
				// The root group has no limit files, and one above a container's own cannot be seen.
				return undefined;
			}
		}),
	);
	const tightest = limits
		.filter((limit) => limit !== undefined && Number.isFinite(limit.max))
		.sort((a, b) => (a?.max ?? 0) - (a?.used ?? 0) - ((b?.max ?? 0) - (b?.used ?? 0)))[0];
	if (tightest === undefined) return undefined;
	const { max, used, killed } = tightest;
	const kills = killed > 0 ? `, out-of-memory kills under it so far: ${killed}` : "";
	return `${formatBytes(used)} of the ${formatBytes(max)} cgroup memory limit in use${kills}`;
}

function sysctl(): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(
			"sysctl",
			["-n", "kern.memorystatus_vm_pressure_level", "vm.swapusage"],
			{ encoding: "utf8", timeout: READ_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" } },
			(error, stdout) => (error ? reject(error) : resolve(stdout)),
		);
	});
}

export function describeDarwin(output: string): string | undefined {
	const [levelLine = "", swapLine = ""] = output.trim().split("\n");
	const parts: string[] = [];
	const level = DARWIN_PRESSURE_LEVELS[levelLine.trim()];
	if (level !== undefined) parts.push(`system memory pressure ${level}`);
	const used = /used = ([\d.]+)M/u.exec(swapLine)?.[1];
	if (used !== undefined) parts.push(`swap used ${formatBytes(Number(used) * MIB)}`);
	return parts.length === 0 ? undefined : parts.join(", ");
}

export function describeLinux(meminfo: string): string | undefined {
	const kib = (key: string): number | undefined => {
		const value = new RegExp(`^${key}:\\s+(\\d+) kB$`, "mu").exec(meminfo)?.[1];
		return value === undefined ? undefined : Number(value) * KIB;
	};
	const available = kib("MemAvailable");
	const total = kib("MemTotal");
	const swapTotal = kib("SwapTotal");
	const swapFree = kib("SwapFree");
	const parts: string[] = [];
	if (available !== undefined && total !== undefined)
		parts.push(`${formatBytes(available)} of ${formatBytes(total)} memory available`);
	if (swapTotal !== undefined && swapFree !== undefined && swapTotal > 0)
		parts.push(`swap used ${formatBytes(swapTotal - swapFree)}`);
	return parts.length === 0 ? undefined : parts.join(", ");
}
