import { execFile, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";

const WINDOWS_FILETIME_EPOCH = 116444736000000000n;
export const PROCESS_START_TOLERANCE_MS = 3_000;

/** FILETIME and C/localized lstart/ISO identities share one millisecond representation. */
export function processStartTimeMs(identity: string): number | undefined {
	if (/^\d+$/.test(identity)) {
		const parsed = Number((BigInt(identity) - WINDOWS_FILETIME_EPOCH) / 10_000n);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	// Persisted lstart values, like the C-locale form, describe the host's local timezone.
	const localIdentity = identity.trim();
	const korean =
		/^(\d{4})\uB144\s+(\d{1,2})\uC6D4\s+(\d{1,2})\uC77C\s+[\uC6D4\uD654\uC218\uBAA9\uAE08\uD1A0\uC77C]\uC694\uC77C\s+(\d{1,2})\uC2DC\s+(\d{1,2})\uBD84\s+(\d{1,2})\uCD08$/.exec(
			localIdentity,
		);
	const japanese =
		/^[\u65E5\u6708\u706B\u6C34\u6728\u91D1\u571F](?:\u66DC\u65E5)?\s+(\d{1,2})\/\s*(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(
			localIdentity,
		);
	const parts = korean
		? korean.slice(1)
		: japanese
			? [japanese[6], japanese[1], japanese[2], japanese[3], japanese[4], japanese[5]]
			: undefined;
	if (parts === undefined) {
		const parsed = Date.parse(identity);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN] = parts.map(Number);
	const parsed = new Date(year, month - 1, day, hour, minute, second, 0);
	// A recognized but invalid calendar must not fall back to Date.parse's rollover behavior.
	return parsed.getFullYear() === year &&
		parsed.getMonth() === month - 1 &&
		parsed.getDate() === day &&
		parsed.getHours() === hour &&
		parsed.getMinutes() === minute &&
		parsed.getSeconds() === second
		? parsed.getTime()
		: undefined;
}

export function sameProcessStartMs(recorded: number | undefined, observed: number | undefined): boolean {
	return (
		recorded !== undefined &&
		observed !== undefined &&
		Number.isFinite(recorded) &&
		Number.isFinite(observed) &&
		Math.abs(recorded - observed) <= PROCESS_START_TOLERANCE_MS
	);
}

export interface DaemonPidFile {
	readonly pid: number;
	/**
	 * Identity guard for the recorded pid. `null` means the host was registered while its
	 * identity probe was starved: the pid is known, ownership is not provable, and no caller
	 * may signal it on that record.
	 */
	readonly processStartTime: string | null;
	/** The start as the kernel stamps it (`process-start-identity.ts`); absent on Windows and in records of older builds. */
	readonly exactStart?: string;
}

export function parseDaemonPidFile(text: string): DaemonPidFile | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error: unknown) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
	const unguarded = parsed !== null && isRecord(parsed) && parsed.processStartTime === null;
	if (
		!isRecord(parsed) ||
		typeof parsed.pid !== "number" ||
		(!unguarded && typeof parsed.processStartTime !== "string")
	) {
		return undefined;
	}
	if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
	if (unguarded) return { pid: parsed.pid, processStartTime: null };
	if (typeof parsed.processStartTime !== "string" || parsed.processStartTime.trim() === "") return undefined;
	return {
		pid: parsed.pid,
		processStartTime: parsed.processStartTime,
		...(typeof parsed.exactStart === "string" && { exactStart: parsed.exactStart }),
	};
}

export type ProcessIdentityResult =
	| { readonly kind: "present"; readonly identity: string }
	| { readonly kind: "absent" }
	| { readonly kind: "error"; readonly error: unknown };

/** Thrown when a live process refuses to yield an identity after the retry budget. */
export class ProcessIdentityUnreadableError extends Error {
	readonly pid: number;
	readonly attempts: number;
	override readonly cause: unknown;

	constructor(pid: number, attempts: number, cause: unknown) {
		super(
			`process identity for live pid ${pid} stayed unreadable after ${attempts} probe attempt(s): ${cause instanceof Error ? cause.message : String(cause)}`,
		);
		this.name = "ProcessIdentityUnreadableError";
		this.pid = pid;
		this.attempts = attempts;
		this.cause = cause;
	}
}

export interface IdentityProbeRetry {
	/** Probe attempts against a live pid before giving up (default 5). */
	readonly attempts?: number;
	/** Pause between attempts in ms (default 200). */
	readonly delayMs?: number;
}

/**
 * True when the pidfile still describes the running process. A probe FAILURE is not
 * an answer: on a pid that is no longer live it means "gone" (false); on a live pid it
 * is an observation gap — the platform query was starved or exited non-zero — so the
 * probe is retried within a bounded budget and only then surfaces as
 * ProcessIdentityUnreadableError. It never leaks the raw probe error as a verdict.
 */
export async function processMatchesPidFile(
	pidFile: DaemonPidFile,
	readStartTime: (pid: number) => Promise<string | undefined> = readProcessStartTime,
	isLive: (pid: number) => boolean = processIsRunning,
	retry: IdentityProbeRetry = {},
): Promise<boolean> {
	// A record without an identity guard answers only the liveness half of the question: a pid
	// that is gone is gone, and a live one stays unknown so it is never claimed or signalled.
	if (pidFile.processStartTime === null) {
		if (!isLive(pidFile.pid)) return false;
		throw new ProcessIdentityUnreadableError(pidFile.pid, 0, new Error("pidfile carries no process identity guard"));
	}
	const attempts = Math.max(1, retry.attempts ?? 5);
	const delayMs = retry.delayMs ?? 200;
	let lastError: unknown;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			const current = await readStartTime(pidFile.pid);
			if (current !== undefined) {
				const recorded = processStartTimeMs(pidFile.processStartTime);
				const observed = processStartTimeMs(current);
				if (recorded !== undefined && observed !== undefined) return sameProcessStartMs(recorded, observed);
			}
			if (!isLive(pidFile.pid)) return false;
			lastError = new Error("process identity probe returned no usable identity for a live process");
			if (attempt < attempts) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
		} catch (error: unknown) {
			if (!isLive(pidFile.pid)) return false;
			lastError = error;
			if (attempt < attempts) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
		}
	}
	throw new ProcessIdentityUnreadableError(pidFile.pid, attempts, lastError);
}

/**
 * The bound on one POSIX `ps` read when the caller names none (senpi#7823). Unbounded, a `ps` that never returns held
 * whatever awaited it - an ensure's start, a key publication - forever; a read that runs out is an observation
 * failure (`kind: "error"`), which every caller already treats as an unknown identity.
 */
export const POSIX_IDENTITY_READ_TIMEOUT_MS = 5_000;

// The Windows look-ups ask PowerShell without a cmdlet from any module (senpi#3070): inside a daemon host its search for a
// cmdlet's module did not come back, so even `Write-Output 1` ran into its timeout. .NET classes, `[wmi]` and the core's
// own `ForEach-Object` need no such search.
export const WINDOWS_PROCESS_ABSENT = "__SENPI_ABSENT__";
const PRINT = "[Console]::Out.WriteLine";
const CREATED = "[Management.ManagementDateTimeConverter]::ToDateTime";

/**
 * Prints the start of `pid` as a FILETIME, or the absent marker. WMI answers where Windows refuses .NET the process.
 * Cut to WMI's microseconds, so both answers and the records of an older build are the same text.
 */
export function windowsProcessStartCommand(pid: number): string {
	return `$ErrorActionPreference = 'Stop'; try { $process = [Diagnostics.Process]::GetProcessById(${pid}) } catch [ArgumentException] { ${PRINT}('${WINDOWS_PROCESS_ABSENT}'); exit 0 }; try { $start = $process.StartTime } catch { $start = ${CREATED}(([wmi]'Win32_Process.Handle=${pid}').CreationDate) }; $ticks = $start.ToFileTimeUtc(); ${PRINT}(($ticks - $ticks % 10).ToString([Globalization.CultureInfo]::InvariantCulture))`;
}

/** Prints `<FILETIME>|<command line>` of `pid`; it fails when there is no such process. */
export function windowsProcessCommandLineCommand(pid: number): string {
	return `$ErrorActionPreference = 'Stop'; $process = [wmi]'Win32_Process.Handle=${pid}'; ${PRINT}(${CREATED}($process.CreationDate).ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture) + '|' + $process.CommandLine)`;
}

/** Prints `<pid> <FILETIME>` for every process whose start Windows names. */
export function windowsProcessStartsCommand(): string {
	return `$ErrorActionPreference = 'Stop'; ([wmisearcher]'SELECT ProcessId, CreationDate FROM Win32_Process').Get() | ForEach-Object { if ($null -ne $_.CreationDate) { ${PRINT}(('{0} {1}' -f $_.ProcessId, ${CREATED}($_.CreationDate).ToFileTimeUtc())) } }`;
}

export async function readProcessIdentity(
	pid: number,
	platform: NodeJS.Platform = process.platform,
	timeoutMs?: number,
	isLive: (pid: number) => boolean = processIsLive,
	/**
	 * Always UTC: a local rendering names two instants in a daylight-saving fall-back hour (omo#12108). Records an older
	 * build wrote in local time are still read as local time by `processStartTimeMs`.
	 */
	timeZone: "UTC" = "UTC",
): Promise<ProcessIdentityResult> {
	if (platform === "darwin" && process.versions.bun) {
		const info = readDarwinProcess(pid);
		if (info === undefined) {
			return isLive(pid)
				? { kind: "error", error: new Error(`cannot read process identity for live pid ${pid}`) }
				: { kind: "absent" };
		}
		return info.zombie ? { kind: "absent" } : { kind: "present", identity: `${info.osStart} ${timeZone}` };
	}
	if (platform === "linux") return readLinuxIdentity(pid, isLive);
	const command =
		platform === "win32"
			? {
					executable: "powershell.exe",
					args: ["-NoProfile", "-NonInteractive", "-Command", windowsProcessStartCommand(pid)],
				}
			: // State and start time from ONE snapshot: an exited, unreaped process (state Z) keeps its start
				// time but runs nothing, so it has no identity to match (senpi#4119).
				{ executable: "ps", args: ["-o", "stat=,lstart=", "-p", String(pid)] };
	return new Promise((resolve) => {
		const effectiveTimeoutMs = timeoutMs ?? (platform === "win32" ? 1_000 : POSIX_IDENTITY_READ_TIMEOUT_MS);
		execFile(
			command.executable,
			command.args,
			{
				windowsHide: true,
				...(effectiveTimeoutMs === undefined ? {} : { timeout: effectiveTimeoutMs }),
				env: { ...process.env, LC_ALL: "C", LANG: "C", TZ: timeZone },
			},
			(error, stdout) => {
				if (error) {
					const code = "code" in error ? error.code : undefined;
					// ps exits 1 for an unknown pid; on every platform a query that fails against a
					// pid that is no longer live has answered the question. Only a failure against a
					// LIVE pid is an observation error the caller must treat as unknown.
					if ((platform !== "win32" && code === 1) || !isLive(pid)) {
						resolve({ kind: "absent" });
						return;
					}
					resolve({ kind: "error", error });
					return;
				}
				const snapshot = stdout.trim();
				if (snapshot === WINDOWS_PROCESS_ABSENT) return resolve({ kind: "absent" });
				const state = platform === "win32" ? "" : (snapshot.split(/\s+/, 1)[0] ?? "");
				if (state.startsWith("Z")) return resolve({ kind: "absent" });
				const output = platform === "win32" ? snapshot : snapshot.slice(state.length).trim();
				if (!output || (platform === "win32" && !/^\d+$/.test(output)))
					return resolve({ kind: "error", error: new Error("invalid process identity output") });
				resolve({ kind: "present", identity: platform === "win32" ? output : `${output} ${timeZone}` });
			},
		).once("error", (error) => resolve({ kind: "error", error }));
	});
}

export async function stopValidatedPid(pidFile: DaemonPidFile, signal: NodeJS.Signals): Promise<void> {
	if (!(await processMatchesPidFile(pidFile))) return;
	try {
		process.kill(pidFile.pid, signal);
	} catch (error: unknown) {
		if (!isNodeErrorCode(error, "ESRCH")) throw error;
	}
	if (signal === "SIGTERM") await waitForGone(pidFile, 10_000);
	if (signal === "SIGKILL") await waitForGone(pidFile, 2_000);
}

export async function waitForGone(pidFile: DaemonPidFile, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() <= deadline) {
		if (!(await processMatchesPidFile(pidFile))) return true;
		await delay(100);
	}
	return !(await processMatchesPidFile(pidFile));
}

/**
 * The live start time of `pid` as one string, or undefined when the process is gone.
 * Throws when the probe fails against a live pid.
 *
 * Probes read in UTC by default: a local-form start time is ambiguous in a DST fall-back
 * hour, so a UTC-tagged record compared against a local probe can read one hour off and a
 * live child stops counting as a holder (senpi#3067 L1). Legacy local-format records are
 * still parsed as local time by `processStartTimeMs`.
 */
export async function readProcessStartTime(
	pid: number,
	platform: NodeJS.Platform = process.platform,
	timeoutMs?: number,
): Promise<string | undefined> {
	return readProcessIdentity(pid, platform, timeoutMs, undefined, "UTC").then((result) => {
		if (result.kind === "error") throw result.error;
		return result.kind === "present" ? result.identity : undefined;
	});
}

/**
 * `processIsLive` minus processes that have exited but are not reaped yet (state Z): a SIGKILLed host
 * stays a zombie until its parent's loop, or init, waits on it, and `kill(pid, 0)` still succeeds for it
 * (senpi#4119). One kernel snapshot decides; a probe that fails any other way reads as running, so a
 * starved probe on a live process is never taken for a dead one (#1609).
 */
export function processIsRunning(pid: number): boolean {
	if (!processIsLive(pid)) return false;
	if (process.platform === "win32") return true;
	const zombie = kernelZombieState(pid);
	if (zombie !== undefined) return !zombie;
	// No /proc entry: it was reaped since the check above, or the mount hides it from this user.
	if (process.platform === "linux") return processIsLive(pid);
	if (process.platform === "darwin" && process.versions.bun) return true;
	try {
		const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
		return !state.trim().startsWith("Z");
	} catch (error: unknown) {
		if (error instanceof Error && "status" in error && error.status === 1) return false;
		return true;
	}
}

type BunFfi = typeof import("bun:ffi");
interface DarwinProcess {
	readonly ppid: number;
	readonly zombie: boolean;
	readonly osStart: string;
}
type DarwinReader = (pid: number) => DarwinProcess | undefined;

/** struct proc_bsdinfo on 64-bit Darwin. Read all fields from one snapshot, including pbi_start_tvsec. */
const PROC_PIDTBSDINFO = 3;
const PROC_BSDINFO_BYTES = 136;
const PBI_STATUS_OFFSET = 4;
const PBI_PID_OFFSET = 12;
const PBI_PPID_OFFSET = 16;
const PBI_START_TVSEC_OFFSET = 120;
const SRUN = 2;
const SZOMB = 5;

let darwinReader: DarwinReader | null | undefined;

export interface LinuxProcess {
	readonly state: string;
	readonly ppid: number;
	readonly pgid: number;
	readonly threads: number;
	readonly startTicks: number;
}

/**
 * One process as `/proc/<pid>/stat` has it, or `undefined` once it is gone. A minimal image has no `ps` or `pgrep`,
 * so nothing about a Linux process may depend on them.
 */
export async function readLinuxProcess(pid: number): Promise<LinuxProcess | undefined> {
	try {
		return parseLinuxStat(await readFile(`/proc/${pid}/stat`, "utf8"));
	} catch {
		return undefined;
	}
}

function parseLinuxStat(stat: string): LinuxProcess {
	// The command name may hold spaces and parentheses: the fields start after its last ")".
	const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	return {
		state: fields[0] ?? "",
		ppid: Number(fields[1]),
		pgid: Number(fields[2]),
		threads: Number(fields[17]),
		startTicks: Number(fields[19]),
	};
}

/** Quick enough, and a machine with thousands of processes does not run this one out of descriptors. */
const LINUX_READS_AT_ONCE = 32;

/** The children of every process that has any, from one reading of `/proc`; `undefined` where it cannot be listed. */
export async function readLinuxChildren(): Promise<ReadonlyMap<number, readonly number[]> | undefined> {
	const entries = await readdir("/proc").catch(() => undefined);
	if (entries === undefined) return undefined;
	const pids = entries.filter((entry) => /^\d+$/u.test(entry)).map(Number);
	const children = new Map<number, number[]>();
	for (let next = 0; next < pids.length; next += LINUX_READS_AT_ONCE) {
		const batch = pids.slice(next, next + LINUX_READS_AT_ONCE);
		for (const [index, found] of (await Promise.all(batch.map(readLinuxProcess))).entries()) {
			const pid = batch[index];
			if (found === undefined || pid === undefined) continue;
			children.set(found.ppid, [...(children.get(found.ppid) ?? []), pid]);
		}
	}
	return children;
}

/** The Linux USER_HZ every supported kernel exports to userspace. */
const LINUX_CLOCK_TICKS_PER_SECOND = 100;

/**
 * The start exactly as `ps -o lstart=` prints it, padded day included: the boot second plus the start in clock ticks
 * since that boot. Recovery owners are compared with this text (`rootOwnerState`), also those an older build wrote.
 */
export function linuxStartUtc(bootSeconds: number, startTicks: number): string {
	const start = new Date((bootSeconds + Math.floor(startTicks / LINUX_CLOCK_TICKS_PER_SECOND)) * 1000);
	return `${osStartUtc(start).replace(/ (\d) /u, "  $1 ")} UTC`;
}

async function readLinuxIdentity(pid: number, isLive: (pid: number) => boolean): Promise<ProcessIdentityResult> {
	const found = await readLinuxProcess(pid);
	if (found === undefined)
		return isLive(pid)
			? { kind: "error", error: new Error(`cannot read process identity for live pid ${pid}`) }
			: { kind: "absent" };
	if (found.state === "Z") return { kind: "absent" };
	try {
		const bootSeconds = Number(/^btime (\d+)$/mu.exec(await readFile("/proc/stat", "utf8"))?.[1]);
		if (!(bootSeconds > 0)) throw new Error("/proc/stat names no boot time");
		return { kind: "present", identity: linuxStartUtc(bootSeconds, found.startTicks) };
	} catch (error) {
		return { kind: "error", error };
	}
}

function kernelZombieState(pid: number): boolean | undefined {
	if (process.platform === "linux") {
		try {
			const { state, threads } = parseLinuxStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
			// A killed process whose main thread has ended reads Z at once. Its other threads can hold its sockets some
			// milliseconds longer, so it has ended only with the last of them.
			return state === "Z" && threads <= 1;
		} catch {
			return undefined;
		}
	}
	return process.platform === "darwin" ? readDarwinProcess(pid)?.zombie : undefined;
}

/** Seatbelt refuses the setuid ps binary. A failed kernel read cannot prove ownership or death. */
export function readDarwinProcess(pid: number): DarwinProcess | undefined {
	if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
	if (darwinReader === undefined) darwinReader = loadDarwinReader();
	return darwinReader?.(pid);
}

/** Keep the existing host status clock: C-locale lstart in UTC with single spaces. */
function osStartUtc(date: Date): string {
	const [weekday, day, month, year, time] = date.toUTCString().split(" ");
	return `${weekday?.slice(0, 3)} ${month} ${Number(day)} ${time} ${year}`;
}

function loadDarwinReader(): DarwinReader | null {
	const ffi = process.getBuiltinModule("bun:ffi") as BunFfi | undefined;
	if (ffi === undefined) return null;
	try {
		const library = ffi.dlopen("libSystem.B.dylib", {
			proc_pidinfo: {
				args: [ffi.FFIType.i32, ffi.FFIType.i32, ffi.FFIType.u64, ffi.FFIType.ptr, ffi.FFIType.i32],
				returns: ffi.FFIType.i32,
			},
		});
		const info = new Uint8Array(PROC_BSDINFO_BYTES);
		const view = new DataView(info.buffer);
		const read: DarwinReader = (pid) => {
			const filled = library.symbols.proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, ffi.ptr(info), info.byteLength);
			if (filled !== PROC_BSDINFO_BYTES || view.getUint32(PBI_PID_OFFSET, true) !== pid) return undefined;
			const start = new Date(Number(view.getBigUint64(PBI_START_TVSEC_OFFSET, true)) * 1000);
			if (!(start.getTime() > 0)) return undefined;
			return {
				ppid: view.getUint32(PBI_PPID_OFFSET, true),
				zombie: view.getUint32(PBI_STATUS_OFFSET, true) === SZOMB,
				osStart: osStartUtc(start),
			};
		};
		const self = read(process.pid);
		if (self?.ppid !== process.ppid || view.getUint32(PBI_STATUS_OFFSET, true) !== SRUN) return null;
		// Seatbelt permits proc_pidinfo for self but can deny it for a child after exec.
		// Ask the kernel for just that PID, retaining the same parent, state and UTC start checks.
		const other = createDarwinSysctlReader(ffi);
		return (pid) => {
			if (pid === process.pid) return read(pid);
			const row = other?.(pid);
			return row && { ppid: row.ppid, zombie: row.zombie, osStart: osStartUtc(new Date(row.startedAtMs)) };
		};
	} catch {
		return null;
	}
}

/** `struct kinfo_proc` (darwin, 64-bit): its size, `p_starttime` (`tv_sec`, `tv_usec`), `p_stat` and `e_ppid`. */
const KINFO_PROC_BYTES = 648;
const KINFO_STARTTIME_SEC_OFFSET = 0;
const KINFO_STARTTIME_USEC_OFFSET = 8;
const KINFO_STAT_OFFSET = 36;
const KINFO_PID_OFFSET = 40;
const KINFO_PPID_OFFSET = 560;

type SysctlReader = (pid: number) =>
	| {
			readonly ppid: number;
			readonly startedAtMs: number;
			/** The kernel's start stamp with its microseconds, `<seconds>.<microseconds>`. */
			readonly startStamp: string;
			readonly bootId: undefined;
			readonly zombie: boolean;
	  }
	| undefined;

export function createDarwinSysctlReader(ffi: BunFfi): SysctlReader | undefined {
	let read: SysctlReader;
	try {
		read = darwinSysctlReader(ffi);
	} catch {
		return undefined;
	}
	// The offsets are pinned by layout, not by a header: a build whose layout moved fails this self-check and reads
	// nothing, rather than a plausible wrong parent.
	const self = read(process.pid);
	return self !== undefined && self.ppid === process.ppid && !self.zombie ? read : undefined;
}

function darwinSysctlReader({ dlopen, FFIType, ptr }: BunFfi): SysctlReader {
	const library = dlopen("libSystem.B.dylib", {
		sysctl: {
			args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.i32],
			returns: FFIType.i32,
		},
	});
	const row = new Uint8Array(KINFO_PROC_BYTES);
	const view = new DataView(row.buffer);
	const length = new Uint32Array(2);
	const none = new Uint8Array(1);
	return (pid) => {
		const mib = new Int32Array([1, 14, 1, pid]); // CTL_KERN, KERN_PROC, KERN_PROC_PID
		row.fill(0);
		length[0] = row.byteLength;
		length[1] = 0;
		if (library.symbols.sysctl(ptr(mib), mib.length, ptr(row), ptr(length), ptr(none), 0) !== 0) return undefined;
		// No such process: the kernel answers success with an empty buffer.
		if (length[0] !== KINFO_PROC_BYTES || view.getInt32(KINFO_PID_OFFSET, true) !== pid) return undefined;
		const startedAtMs = Number(view.getBigInt64(KINFO_STARTTIME_SEC_OFFSET, true)) * 1000;
		if (!(startedAtMs > 0) || !Number.isFinite(new Date(startedAtMs).getTime())) return undefined;
		return {
			ppid: view.getInt32(KINFO_PPID_OFFSET, true),
			startedAtMs,
			startStamp: `${startedAtMs / 1000}.${String(view.getInt32(KINFO_STARTTIME_USEC_OFFSET, true)).padStart(6, "0")}`,
			bootId: undefined,
			zombie: row[KINFO_STAT_OFFSET] === SZOMB,
		};
	};
}

export function processIsLive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: unknown) {
		if (isNodeErrorCode(error, "ESRCH")) return false;
		if (isNodeErrorCode(error, "EPERM")) return true;
		throw error;
	}
}

/**
 * Wait for a spawned pid's process identity.
 *
 * Returns `undefined` (UNKNOWN) when the budget is exhausted but the process is still alive:
 * budget exhaustion is an OBSERVABILITY failure, not evidence the child failed to start. On a
 * loaded Windows runner every `Get-CimInstance` probe can outlive `readProcessIdentity`'s 1s win32
 * default, so all ~9 attempts inside a 10s budget time out and throw while the process runs
 * normally (PR #1351/#1352 CI, runs 33839093178 / 33842155236). Only a pid that is really gone is
 * a startup failure, so callers can distinguish "no identity yet" from "child died".
 */
export async function waitForStartTime(
	pid: number,
	timeoutMs: number,
	readStartTime: (pid: number) => Promise<string | undefined> = readProcessStartTime,
	isLive: (pid: number) => boolean = processIsLive,
): Promise<string | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() <= deadline) {
		let startTime: string | undefined;
		try {
			startTime = await readStartTime(pid);
		} catch {
			// Process identity queries can fail transiently while a Windows process is
			// entering the CIM table. Keep the bounded startup wait alive so callers do
			// not mistake an observability failure for a child startup failure.
		}
		if (startTime) return startTime;
		await delay(20);
	}
	if (isLive(pid)) return undefined;
	throw new Error(`spawned daemon pid ${pid} had no process start time`);
}

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeErrorCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
