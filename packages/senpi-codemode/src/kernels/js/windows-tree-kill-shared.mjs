import { existsSync } from "node:fs";
import { join } from "node:path";

// The one Windows tree kill of this package. The worker runtime and the host both import it: a worker loads no
// TypeScript and cannot resolve the `@code-yeongyu/senpi` peer in every layout, so it cannot use
// packages/agent/src/harness/env/windows-process-tree.ts, which holds the same query and rules for the engine.
// `taskkill /T` adopts every process whose recorded ParentProcessId equals the root's pid, and Windows never rewrites
// that field when a parent exits and reuses pids (senpi#2999). The tree is computed from one process listing instead: a
// process belongs to it only when it started at or after the parent it names, and each pid is killed by name.

const TOOL_TIMEOUT_MS = 5_000;
const TOOL_MAX_BUFFER = 16 * 1024 * 1024;
const TASKKILL_NOT_FOUND = 128;

// [wmisearcher], not Get-CimInstance: that cmdlet's module took 22 to 37 s to load on Windows arm64 (senpi#9446).
// CreationDate is local time plus its UTC offset in minutes; ManagementDateTimeConverter was off by the time zone.
const ROWS_SCRIPT = `([wmisearcher]'SELECT ProcessId, ParentProcessId, CreationDate, Name FROM Win32_Process').Get() |
Where-Object { $_['ProcessId'] -ne $PID } | ForEach-Object {
$created = if ($d = $_['CreationDate']) { [DateTime]::SpecifyKind([DateTime]::ParseExact($d.Substring(0, 21), 'yyyyMMddHHmmss.ffffff', [Globalization.CultureInfo]::InvariantCulture).AddMinutes(-[int]$d.Substring(21)), 'Utc').ToFileTimeUtc() } else { 0 }
'{0} {1} {2} {3}' -f $_['ProcessId'], $_['ParentProcessId'], $created, $_['Name'] }`;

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

/** Its full path, because PATH may lack the directory. A worker's copy of process.env is case-sensitive. */
function systemTool(name) {
	const directory = name === "powershell.exe" ? join("System32", "WindowsPowerShell", "v1.0") : "System32";
	for (const root of [process.env.SystemRoot, process.env.SYSTEMROOT, process.env.windir]) {
		if (root && existsSync(join(root, directory, name))) return join(root, directory, name);
	}
	return name;
}

function failureReason(name, error, stderr) {
	if (error.killed) return `${name} was stopped at its ${TOOL_TIMEOUT_MS} ms limit`;
	// execFile's own message for an exit code repeats the whole command.
	if (typeof error.code !== "number") return `${name} could not run: ${error.code ?? error.message}`;
	const detail = String(stderr ?? "").trim().split(/\r?\n/u)[0].slice(0, 200);
	return `${name} exited with code ${error.code}${detail && `: ${detail}`}`;
}

function runTool(run, name, args) {
	return new Promise((resolve, reject) => {
		const options = { timeout: TOOL_TIMEOUT_MS, maxBuffer: TOOL_MAX_BUFFER, windowsHide: true };
		run(systemTool(name), args, options, (error, stdout, stderr) => {
			if (error) reject(Object.assign(new Error(failureReason(name, error, stderr)), { code: error.code }));
			else resolve(String(stdout ?? ""));
		});
	});
}

function parseRows(stdout) {
	const rows = [];
	for (const line of stdout.split(/\r?\n/u)) {
		const [pidText, parentText, createdText, ...nameParts] = line.trim().split(/\s+/u);
		const pid = Number(pidText);
		const parentPid = Number(parentText);
		if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(parentPid) || !/^\d+$/u.test(createdText ?? "")) continue;
		rows.push({ pid, parentPid, createdAt: BigInt(createdText), name: nameParts.join(" ") });
	}
	return rows;
}

/** Every process but the listing's own; rejects with the reason when Windows gave no list. */
export async function listWindowsRows(run) {
	const rows = parseRows(await runTool(run, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ROWS_SCRIPT]));
	if (rows.length === 0) throw new Error("powershell.exe listed no process");
	return rows;
}

/** The root and its genuine descendants; any protected image or ancestor of `selfPid` in it shrinks the kill to the root. */
export function windowsTreeKillPids(rows, rootPid, selfPid) {
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	if (!byPid.has(rootPid)) return [];
	const tree = new Set([rootPid]);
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
	const ancestors = new Set([selfPid]);
	for (let current = byPid.get(selfPid); current !== undefined; ) {
		const parent = byPid.get(current.parentPid);
		if (parent === undefined || ancestors.has(parent.pid) || parent.createdAt > current.createdAt) break;
		ancestors.add(parent.pid);
		current = parent;
	}
	const refused = [...tree].some((pid) => PROTECTED_IMAGES.has((byPid.get(pid)?.name ?? "").toLowerCase()) || ancestors.has(pid));
	if (!refused) return [...tree];
	const rootRefused = PROTECTED_IMAGES.has(byPid.get(rootPid).name.toLowerCase()) || ancestors.has(rootPid);
	return rootRefused ? [] : [rootPid];
}

/** `taskkill` arguments: the checked tree pid by pid, or `/T` on the root when no listing could be read. */
export function windowsTreeKillArgs(rootPid, rows, selfPid = process.pid) {
	if (rows === undefined) return ["/F", "/T", "/PID", String(rootPid)];
	const pids = windowsTreeKillPids(rows, rootPid, selfPid);
	if (pids.length === 0) return [];
	return ["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])];
}

/**
 * Kills the checked process tree rooted at `pid`; resolves once taskkill has run (or nothing needed killing). What kept
 * it from being checked or killed goes to `report`. A batch passes one `listing`, so every tree is planned from the same
 * snapshot.
 */
export async function killWindowsTree(pid, { run, report, listing = listWindowsRows(run), selfPid = process.pid }) {
	let rows;
	try {
		rows = await listing;
	} catch (error) {
		report(`Windows processes could not be listed, so process ${pid} is ended with taskkill /T: ${error.message}`);
	}
	const args = windowsTreeKillArgs(pid, rows, selfPid);
	if (args.length === 0) return;
	try {
		await runTool(run, "taskkill.exe", args);
	} catch (error) {
		if (error.code !== TASKKILL_NOT_FOUND) report(`programs of process ${pid} may still run: ${error.message}`);
	}
}
