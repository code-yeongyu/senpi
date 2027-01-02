/** An ended process is not alive, also while somebody still holds a handle to it. */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** A quick look at the running processes through kernel32; the PowerShell listing takes half a second and more. */
export interface WindowsProcessTable {
	/** Throws when there is no list. */
	list(): { readonly pid: number; readonly parentPid: number }[];
	/** False as well when either process cannot be read. */
	startedAfter(pid: number, earlierPid: number): boolean;
}

interface BunFfi {
	dlopen(
		library: string,
		symbols: Record<string, { args: readonly string[]; returns: string }>,
	): { symbols: Record<string, (...args: unknown[]) => unknown> };
	ptr(value: Uint8Array): unknown;
}

const TH32CS_SNAPPROCESS = 0x0000_0002;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
/** `PROCESSENTRY32W` on a 64-bit Windows. */
const ENTRY_BYTES = 568;
const ENTRY_PID = 8;
const ENTRY_PARENT_PID = 32;

export function windowsProcessTable(): WindowsProcessTable | undefined {
	if (process.platform !== "win32") return undefined;
	const ffi = process.getBuiltinModule("bun:ffi") as BunFfi | undefined;
	if (ffi === undefined) return undefined;
	const { symbols } = ffi.dlopen("kernel32.dll", {
		CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "u64" },
		Process32FirstW: { args: ["u64", "ptr"], returns: "i32" },
		Process32NextW: { args: ["u64", "ptr"], returns: "i32" },
		OpenProcess: { args: ["u32", "i32", "u32"], returns: "u64" },
		GetProcessTimes: { args: ["u64", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
		CloseHandle: { args: ["u64"], returns: "i32" },
	});
	const call = (name: string, ...args: unknown[]): unknown =>
		symbols[name]?.(...args.map((arg) => (arg instanceof Uint8Array ? ffi.ptr(arg) : arg)));

	const startTime = (pid: number): bigint | undefined => {
		const handle = BigInt(call("OpenProcess", PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) as bigint);
		if (handle === 0n) return undefined;
		try {
			const created = new Uint8Array(8);
			const other = new Uint8Array(24);
			const read = call(
				"GetProcessTimes",
				handle,
				created,
				other.subarray(0, 8),
				other.subarray(8, 16),
				other.subarray(16, 24),
			);
			return Number(read) === 0 ? undefined : new DataView(created.buffer).getBigUint64(0, true);
		} finally {
			call("CloseHandle", handle);
		}
	};

	return {
		list: () => {
			const snapshot = BigInt(call("CreateToolhelp32Snapshot", TH32CS_SNAPPROCESS, 0) as bigint);
			if (BigInt.asUintN(64, snapshot) === INVALID_HANDLE) throw new Error("CreateToolhelp32Snapshot failed");
			try {
				const entry = new Uint8Array(ENTRY_BYTES);
				const view = new DataView(entry.buffer);
				view.setUint32(0, ENTRY_BYTES, true);
				const rows: { pid: number; parentPid: number }[] = [];
				for (let more = call("Process32FirstW", snapshot, entry); Number(more) !== 0;) {
					rows.push({ pid: view.getUint32(ENTRY_PID, true), parentPid: view.getUint32(ENTRY_PARENT_PID, true) });
					more = call("Process32NextW", snapshot, entry);
				}
				if (rows.length === 0) throw new Error("Process32FirstW listed no process");
				return rows;
			} finally {
				call("CloseHandle", snapshot);
			}
		},
		startedAfter: (pid, earlierPid) => {
			const later = startTime(pid);
			const earlier = startTime(earlierPid);
			return later !== undefined && earlier !== undefined && later >= earlier;
		},
	};
}
