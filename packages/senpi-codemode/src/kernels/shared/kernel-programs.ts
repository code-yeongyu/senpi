/**
 * The programs running under a POSIX kernel child: every member of its process group and every descendant, including
 * one that moved to a group of its own (`timeout`, `setsid`). Read synchronously, so no cell can start or settle
 * between the read and what the caller does with it. Never throws; `undefined` means the platform gave no answer.
 *
 * - darwin: libproc through `bun:ffi`, with start times in microseconds;
 * - linux: `/proc/<pid>/stat`, with start times in clock ticks since boot;
 * - darwin on a runtime without `bun:ffi` (Node): one `ps` listing, with start times in seconds.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { type BunFfi, loadBunFfi } from "./bun-ffi.ts";

/** A pid can be reused, so a program is its pid together with when it started. */
export interface KernelProgram {
	readonly pid: number;
	readonly ppid: number;
	readonly startedAt: string;
}

export interface KernelProgramReader {
	/** Running programs under the kernel, without the kernel itself. */
	under(kernelPid: number): readonly KernelProgram[] | undefined;
	/** The program running as `pid` now; `undefined` once it has exited, reaped or not. */
	at(pid: number): KernelProgram | undefined;
}

interface TableRow extends KernelProgram {
	readonly pgid: number;
}

const PROC_PIDTBSDINFO = 3;
const BSDINFO_BYTES = 136;
const PBI_STATUS_OFFSET = 4;
const PBI_PID_OFFSET = 12;
const PBI_PPID_OFFSET = 16;
const PBI_START_SECONDS_OFFSET = 120;
const PBI_START_MICROSECONDS_OFFSET = 128;
const SZOMB = 5;
const MAX_LISTED_PIDS = 4096;
const PS_TIMEOUT_MS = 2_000;

let reader: KernelProgramReader | null | undefined;

/** This platform's reader; `undefined` where there is none (Windows). */
export function kernelProgramReader(): KernelProgramReader | undefined {
	if (reader === undefined) reader = createReader() ?? null;
	return reader ?? undefined;
}

function createReader(): KernelProgramReader | undefined {
	if (process.platform === "linux") return tableReader(linuxTable, linuxRow);
	if (process.platform !== "darwin") return undefined;
	const ffi = loadBunFfi();
	if (ffi !== undefined) {
		try {
			return darwinReader(ffi);
		} catch {
			// A library or symbol this build cannot bind: read the table through ps instead.
		}
	}
	return tableReader(
		() => psTable(["-A"]),
		(pid) => psTable(["-p", String(pid)])?.[0],
	);
}

function tableReader(
	table: () => readonly TableRow[] | undefined,
	row: (pid: number) => TableRow | undefined,
): KernelProgramReader {
	return {
		at: row,
		under(kernelPid) {
			const rows = table();
			if (rows === undefined) return undefined;
			const found = new Set([
				kernelPid,
				...rows.filter((entry) => entry.pgid === kernelPid).map((entry) => entry.pid),
			]);
			for (const parent of found) for (const entry of rows) if (entry.ppid === parent) found.add(entry.pid);
			return rows.filter((entry) => entry.pid !== kernelPid && found.has(entry.pid));
		},
	};
}

function linuxTable(): readonly TableRow[] | undefined {
	let entries: string[];
	try {
		entries = readdirSync("/proc");
	} catch {
		return undefined;
	}
	return entries.flatMap((entry) => (/^\d+$/.test(entry) ? (linuxRow(Number(entry)) ?? []) : []));
}

function linuxRow(pid: number): TableRow | undefined {
	try {
		return parseProgramStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
	} catch {
		// The process exited between the directory read and this one.
		return undefined;
	}
}

function parseProgramStat(pid: number, stat: string): TableRow | undefined {
	// The command name may itself contain spaces or parentheses: the fields start after the last ")".
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	const [state, ppid, pgid] = fields;
	const startedAt = fields[19];
	if (state === "Z" || state === "X" || startedAt === undefined || !/^\d+$/.test(startedAt)) return undefined;
	return { pid, ppid: Number(ppid), pgid: Number(pgid), startedAt };
}

function psTable(selection: readonly string[]): readonly TableRow[] | undefined {
	try {
		const listing = execFileSync("ps", [...selection, "-o", "pid=,ppid=,pgid=,stat=,lstart="], {
			encoding: "utf8",
			timeout: PS_TIMEOUT_MS,
			env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
		});
		return listing.split("\n").flatMap((line) => {
			const [pid, ppid, pgid, state, ...startedAt] = line.trim().split(/\s+/);
			if (state === undefined || state.startsWith("Z")) return [];
			return { pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), startedAt: startedAt.join(" ") };
		});
	} catch {
		// `ps -p` also exits non-zero for a pid that is gone.
		return undefined;
	}
}

function darwinReader({ dlopen, FFIType, ptr }: BunFfi): KernelProgramReader {
	type ListPids = (id: number, buffer: number, byteLength: number) => number;
	const listPids = { args: [FFIType.i32, FFIType.ptr, FFIType.i32], returns: FFIType.i32 };
	const { symbols } = dlopen<{
		proc_listpgrppids: ListPids;
		proc_listchildpids: ListPids;
		proc_pidinfo: (pid: number, flavor: number, arg: bigint, buffer: number, byteLength: number) => number;
	}>("libSystem.B.dylib", {
		proc_listpgrppids: listPids,
		proc_listchildpids: listPids,
		proc_pidinfo: {
			args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
			returns: FFIType.i32,
		},
	});
	const pids = new Int32Array(MAX_LISTED_PIDS);
	const info = new Uint8Array(BSDINFO_BYTES);
	const view = new DataView(info.buffer);
	const at = (pid: number): KernelProgram | undefined => {
		info.fill(0);
		if (symbols.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0n, ptr(info), BSDINFO_BYTES) !== BSDINFO_BYTES) return undefined;
		if (view.getUint32(PBI_PID_OFFSET, true) !== pid || view.getUint32(PBI_STATUS_OFFSET, true) === SZOMB)
			return undefined;
		const seconds = view.getBigUint64(PBI_START_SECONDS_OFFSET, true);
		const microseconds = view.getBigUint64(PBI_START_MICROSECONDS_OFFSET, true);
		return { pid, ppid: view.getUint32(PBI_PPID_OFFSET, true), startedAt: `${seconds}.${microseconds}` };
	};
	const list = (symbol: ListPids, id: number): readonly number[] | undefined => {
		const count = symbol(id, ptr(pids), pids.byteLength);
		// A full buffer may have cut the list short, and a partial answer would misjudge who owns a program.
		return count < 0 || count >= pids.length ? undefined : [...pids.subarray(0, count)];
	};
	return {
		at,
		under(kernelPid) {
			const members = list(symbols.proc_listpgrppids, kernelPid);
			if (members === undefined) return undefined;
			const found = new Set([kernelPid, ...members]);
			for (const parent of found) {
				const children = list(symbols.proc_listchildpids, parent);
				if (children === undefined) return undefined;
				for (const child of children) found.add(child);
			}
			found.delete(kernelPid);
			return [...found].flatMap((pid) => at(pid) ?? []);
		},
	};
}
