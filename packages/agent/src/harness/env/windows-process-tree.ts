import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

// senpi#2999 (follow-up of #2353): `taskkill /T` adopts every process whose recorded ParentProcessId
// equals the root's pid. Windows never rewrites that field when a parent exits and reuses pids, so an
// older, unrelated process that names a long-dead parent whose pid the root now holds is killed too.
// The tree is computed here instead: a process belongs to it only when it started at or after the
// parent it names, and the kill names each pid explicitly (no /T).

export interface WindowsProcessRow {
	readonly pid: number;
	readonly parentPid: number;
	readonly createdAt: bigint;
	readonly name: string;
}

const TOOL_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * A Windows program by its full path, because PATH may lack its directory (senpi#9446); its bare name when that file does
 * not exist. A worker's copy of process.env is case-sensitive, and Git Bash exports SYSTEMROOT.
 */
export function windowsSystemTool(name: "powershell.exe" | "taskkill.exe" | "tasklist.exe"): string {
	const directory = name === "powershell.exe" ? join("System32", "WindowsPowerShell", "v1.0") : "System32";
	for (const root of [process.env.SystemRoot, process.env.SYSTEMROOT, process.env.windir]) {
		if (root && existsSync(join(root, directory, name))) return join(root, directory, name);
	}
	return name;
}

/** What a Windows program printed; rejects with its time limit, exit code or start error, never with an empty answer. */
export function runWindowsTool(
	name: Parameters<typeof windowsSystemTool>[0],
	args: readonly string[],
	timeoutMs: number,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const options = { timeout: timeoutMs, maxBuffer: TOOL_MAX_BUFFER, windowsHide: true };
		execFile(windowsSystemTool(name), [...args], options, (error, stdout, stderr) => {
			if (!error) resolve(stdout);
			else if (error.killed) reject(new Error(`${name} was stopped at its ${timeoutMs} ms limit`));
			// execFile's own message for an exit code repeats the whole command.
			else if (typeof error.code !== "number")
				reject(new Error(`${name} could not run: ${error.code ?? error.message}`));
			else {
				const detail = stderr.trim().split(/\r?\n/u)[0].slice(0, 200);
				reject(new Error(`${name} exited with code ${error.code}${detail && `: ${detail}`}`));
			}
		});
	});
}

export interface WindowsProcessQuery<Row> {
	/** Win32_Process columns to read, CreationDate and ProcessId among them. */
	readonly columns: string;
	/** PowerShell that prints one line for the process in `$_`; `$created` holds its UTC FILETIME, 0 when unreadable. */
	readonly printRow: string;
	readonly parse: (stdout: string) => Row[];
}

// [wmisearcher], not Get-CimInstance: that cmdlet's module took 22 to 37 s to load on Windows arm64 (senpi#9446).
// CreationDate is local time plus its UTC offset in minutes; ManagementDateTimeConverter was off by the time zone. The
// listing's own PowerShell is left out.
function processQueryArgs({ columns, printRow }: WindowsProcessQuery<unknown>): string[] {
	const script = `([wmisearcher]'SELECT ${columns} FROM Win32_Process').Get() |
Where-Object { $_['ProcessId'] -ne $PID } | ForEach-Object {
$created = if ($d = $_['CreationDate']) { [DateTime]::SpecifyKind([DateTime]::ParseExact($d.Substring(0, 21), 'yyyyMMddHHmmss.ffffff', [Globalization.CultureInfo]::InvariantCulture).AddMinutes(-[int]$d.Substring(21)), 'Utc').ToFileTimeUtc() } else { 0 }
${printRow} }`;
	return ["-NoProfile", "-NonInteractive", "-Command", script];
}

/** Every process on this Windows host; rejects with the reason when there is no list, so it is never taken for "none". */
export async function listWindowsProcesses<Row>(query: WindowsProcessQuery<Row>, timeoutMs: number): Promise<Row[]> {
	const rows = query.parse(await runWindowsTool("powershell.exe", processQueryArgs(query), timeoutMs));
	if (rows.length === 0) throw new Error("powershell.exe listed no process");
	return rows;
}

/** One `pid parentPid createdFileTime name` line per process. */
const PROCESS_TREE_QUERY: WindowsProcessQuery<WindowsProcessRow> = {
	columns: "ProcessId, ParentProcessId, CreationDate, Name",
	printRow: "'{0} {1} {2} {3}' -f $_['ProcessId'], $_['ParentProcessId'], $created, $_['Name']",
	parse: parseWindowsProcessTreeRows,
};

export function parseWindowsProcessTreeRows(stdout: string): WindowsProcessRow[] {
	const rows: WindowsProcessRow[] = [];
	for (const line of stdout.split(/\r?\n/u)) {
		const [pidText, parentText, createdText, ...nameParts] = line.trim().split(/\s+/u);
		const pid = Number(pidText);
		const parentPid = Number(parentText);
		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || !/^\d+$/u.test(createdText ?? ""))
			continue;
		rows.push({ pid, parentPid, createdAt: BigInt(createdText ?? "0"), name: nameParts.join(" ") });
	}
	return rows;
}

const PROTECTED_IMAGES = new Set([
	"system",
	"smss.exe",
	"csrss.exe",
	"wininit.exe",
	"winlogon.exe",
	"services.exe",
	"lsass.exe",
	"lsaiso.exe",
	"svchost.exe",
]);

export interface WindowsTreeKillPlan {
	/** Pids to end with one `taskkill /F /PID a /PID b ...` (never /T). */
	readonly kill: readonly number[];
	/** Processes the walk adopted that must never be killed; any entry here means only the root is killed. */
	readonly refused: readonly { readonly pid: number; readonly name: string }[];
}

/**
 * The root and every process that genuinely descends from it. A protected OS image or an ancestor of
 * `selfPid` in that set means the walk went wrong, so only the root itself is killed (and nothing when
 * the root is one of them).
 */
export function windowsTreeKillPlan(
	rows: readonly WindowsProcessRow[],
	rootPid: number,
	selfPid: number,
): WindowsTreeKillPlan {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const root = byPid.get(rootPid);
	if (root === undefined) return { kill: [], refused: [] };
	const tree = new Set<number>([rootPid]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const row of rows) {
			if (tree.has(row.pid) || !tree.has(row.parentPid)) continue;
			const parent = byPid.get(row.parentPid);
			if (parent === undefined || row.createdAt < parent.createdAt) continue;
			tree.add(row.pid);
			grew = true;
		}
	}
	const ancestors = new Set<number>([selfPid]);
	for (let current = byPid.get(selfPid); current !== undefined; ) {
		const parent = byPid.get(current.parentPid);
		if (parent === undefined || ancestors.has(parent.pid) || parent.createdAt > current.createdAt) break;
		ancestors.add(parent.pid);
		current = parent;
	}
	const refused = [...tree]
		.map((pid) => ({ pid, name: byPid.get(pid)?.name ?? "" }))
		.filter((entry) => PROTECTED_IMAGES.has(entry.name.toLowerCase()) || ancestors.has(entry.pid));
	if (refused.length === 0) return { kill: [...tree], refused };
	const rootRefused = refused.some((entry) => entry.pid === rootPid);
	return { kill: rootRefused ? [] : [rootPid], refused };
}

/** Bounded synchronous listing; undefined when it cannot run or does not finish in time. */
export function listWindowsProcessRowsSync(timeoutMs: number): WindowsProcessRow[] | undefined {
	const result = spawnSync(windowsSystemTool("powershell.exe"), processQueryArgs(PROCESS_TREE_QUERY), {
		encoding: "utf8",
		windowsHide: true,
		timeout: timeoutMs,
		maxBuffer: TOOL_MAX_BUFFER,
	});
	if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== "string") return undefined;
	const rows = parseWindowsProcessTreeRows(result.stdout);
	return rows.length > 0 ? rows : undefined;
}

/** Every process with its parent and start time, beside this thread; rejects when there is no list. */
export function listWindowsProcessRows(timeoutMs: number): Promise<WindowsProcessRow[]> {
	return listWindowsProcesses(PROCESS_TREE_QUERY, timeoutMs);
}

/** Ends a process and what descends from it, beside this thread; rejects when taskkill.exe could not do it. */
export async function endWindowsProcessTree(rootPid: number, timeoutMs: number): Promise<void> {
	// Without a list the kill goes by /T, as windowsTreeKillArgs says.
	const rows = await listWindowsProcessRows(timeoutMs).catch(() => undefined);
	const args = windowsTreeKillArgs(rootPid, rows);
	if (args.length > 0) await runWindowsTool("taskkill.exe", args, timeoutMs);
}

/**
 * `taskkill` arguments for one tree kill. With a process listing, the checked tree is named pid by pid
 * (never `/T`). Without one, `/T` is kept: leaving every descendant running is the worse failure, and the
 * recycled-pid hazard needs a pid wraparound that a missing listing does not make more likely.
 */
export function windowsTreeKillArgs(
	rootPid: number,
	rows: readonly WindowsProcessRow[] | undefined,
	selfPid = process.pid,
): string[] {
	if (rows === undefined) return ["/F", "/T", "/PID", String(rootPid)];
	const pids = windowsTreeKillPlan(rows, rootPid, selfPid).kill;
	if (pids.length === 0) return [];
	return ["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])];
}
