#!/usr/bin/env node
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Shared by the shipped pipe fallback and Node-only QA scripts (#2999, #4053).
// A recorded parent PID can refer to an older process, not the PID's current holder.
// A stop asks cscript.exe first and PowerShell only when that fails: the script host can be switched off, but the first
// PowerShell start on a machine took 3 to over 8 s, longer than a stop can wait, and cscript.exe at most 1.2 s (senpi#9474).
// [wmisearcher], not Get-CimInstance: loading that cmdlet's module can take longer than the time limits below (#9439).
// The identity query and the listing share one conversion, because their creation times are compared for equality.
// CreationDate is local time plus its UTC offset in minutes (20261222154947.406851+000). ManagementDateTimeConverter
// is not used: outside UTC its result was off by the zone offset.
const CREATED =
	"$c = if ($d = $_['CreationDate']) { [DateTime]::SpecifyKind([DateTime]::ParseExact($d.Substring(0, 21), 'yyyyMMddHHmmss.ffffff', [Globalization.CultureInfo]::InvariantCulture).AddMinutes(-[int]$d.Substring(21)), 'Utc').ToFileTimeUtc() } else { 0 }";
const PROCESS_ROWS = `([wmisearcher]'SELECT ProcessId, ParentProcessId, CreationDate, Name FROM Win32_Process').Get() |
Where-Object { $_['ProcessId'] -ne $PID } | ForEach-Object { ${CREATED}
'{0} {1} {2} {3}' -f $_['ProcessId'], $_['ParentProcessId'], $c, $_['Name'] }`;
const PROCESS_ROWS_WITH_SESSION = `([wmisearcher]'SELECT ProcessId, ParentProcessId, CreationDate, SessionId, Name FROM Win32_Process').Get() |
Where-Object { $_['ProcessId'] -ne $PID } | ForEach-Object { ${CREATED}
'{0} {1} {2} {3} {4}' -f $_['ProcessId'], $_['ParentProcessId'], $c, $_['SessionId'], $_['Name'] }`;
const SCRIPT_HOST_LIMIT_MS = 3_000;
// The identity is read from the session's start on, so its limit may be longer than a stop waits.
const IDENTITY_LIMIT_MS = 15_000;
const IDENTIFIED_LISTING_LIMIT_MS = 3_000;
/**
 * How long a stop waits for both before it ends the shell by force. With the 1 s after that it stays below the 10 s a
 * closing session and a stopping Windows host allow; past those the host exits and even the shell would keep running.
 */
export const WINDOWS_STOP_LOOKUP_MS = 8_500;
/** Without a recorded identity the caller forwards a signal and must not hold it back. */
const LISTING_LIMIT_MS = 1_000;
const SYNC_LISTING_LIMIT_MS = 5_000;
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

/**
 * A system program by its full path, because PATH may lack its directory (senpi#9439); its bare name when that file
 * does not exist. A worker's copy of process.env is case-sensitive, and Git Bash exports SYSTEMROOT.
 */
export function windowsSystemTool(name) {
	const root = process.env.SystemRoot || process.env.SYSTEMROOT;
	if (!root) return name;
	const directory = name === "powershell.exe" ? join("System32", "WindowsPowerShell", "v1.0") : "System32";
	const file = join(root, directory, name);
	return existsSync(file) ? file : name;
}

/** Why a lookup gave no answer: its time limit, its exit code or the error that kept it from starting. */
function lookupFailure(program, { error, status, stderr }, limitMs) {
	if (error?.killed || error?.code === "ETIMEDOUT") return `${program} was stopped at its ${limitMs} ms limit`;
	const exitCode = typeof error?.code === "number" ? error.code : error ? undefined : status;
	// execFile's own message for an exit code repeats the whole query.
	if (exitCode === undefined) return error.message;
	const detail = String(stderr ?? "").trim().split(/\r?\n/u)[0].slice(0, 200);
	return `${program} exited with code ${exitCode}${detail && `: ${detail}`}`;
}

/** Beside this module, or beside a compiled executable, whose modules are not files. */
function processListScript() {
	const name = "windows-process-list.jscript";
	const beside = join(dirname(fileURLToPath(import.meta.url)), name);
	return existsSync(beside) ? beside : join(dirname(process.execPath), "native", name);
}

function outputOf(run, program, args, limitMs) {
	return new Promise((resolve, reject) => {
		run(
			windowsSystemTool(program),
			args,
			{ encoding: "utf8", windowsHide: true, timeout: limitMs, maxBuffer: 16 * 1024 * 1024 },
			(error, stdout, stderr) =>
				error ? reject(new Error(lookupFailure(program, { error, stderr }, limitMs))) : resolve(String(stdout)),
		);
	});
}

/** The answer of windows-process-list.jscript, or of the equal PowerShell `query` when the script host gives none. */
async function askWindows(run, condition, query, limitMs) {
	let refusal;
	try {
		// Windows looks for a bare name in the current folder first, which can be an untrusted project.
		if (windowsSystemTool("cscript.exe") === "cscript.exe") throw new Error("cscript.exe is not in System32");
		const args = ["//NoLogo", "//E:JScript", processListScript(), ...condition];
		const answer = await outputOf(run, "cscript.exe", args, SCRIPT_HOST_LIMIT_MS);
		if (/^\d/u.test(answer)) return answer;
		refusal = "cscript.exe gave no process data";
	} catch (error) {
		refusal = error.message;
	}
	try {
		return await outputOf(run, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", query], limitMs);
	} catch (error) {
		throw new Error(`${refusal}; ${error.message}`);
	}
}

/**
 * The creation time (UTC FILETIME) of one process; rejects with the reason when it cannot be read. Read it while the
 * caller still holds the process handle: Windows does not reuse a PID while a handle to it is open.
 */
export async function windowsProcessCreatedAtAsync(pid, run = execFile) {
	const query = `([wmisearcher]'SELECT CreationDate FROM Win32_Process WHERE ProcessId=${pid}').Get() | ForEach-Object { ${CREATED}; $c }`;
	const text = (await askWindows(run, [`ProcessId=${pid}`], query, IDENTITY_LIMIT_MS)).trim();
	if (!/^\d+$/u.test(text) || BigInt(text) === 0n) throw new Error(`Windows reported no start time for process ${pid}`);
	return BigInt(text);
}

/** Signal handlers must not block the event loop while CIM enumerates processes. */
export async function windowsTreeKillArgsAsync(rootPid, run = execFile, selfPid = process.pid, rootCreatedAt) {
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid === selfPid) return [];
	if (rootCreatedAt !== undefined) {
		const stdout = await askWindows(run, [], PROCESS_ROWS, IDENTIFIED_LISTING_LIMIT_MS);
		return windowsTreeKillArgs(rootPid, () => ({ status: 0, stdout }), selfPid, rootCreatedAt);
	}
	let result;
	try {
		result = await new Promise((resolve) => {
			run(
				windowsSystemTool("powershell.exe"),
				["-NoProfile", "-NonInteractive", "-Command", PROCESS_ROWS],
				{
					encoding: "utf8",
					windowsHide: true,
					timeout: LISTING_LIMIT_MS,
					maxBuffer: 16 * 1024 * 1024,
				},
				(error, stdout) => resolve({ error, status: error ? 1 : 0, stdout }),
			);
		});
	} catch (error) {
		result = { error, status: 1 };
	}
	return windowsTreeKillArgs(rootPid, () => result, selfPid);
}

/** The listing with each process's creation time and Windows session id (senpi#9474 fallback attribution). */
export async function windowsProcessRowsAsync(run = execFile) {
	let refusal;
	let text;
	try {
		if (windowsSystemTool("cscript.exe") === "cscript.exe") throw new Error("cscript.exe is not in System32");
		const args = ["//NoLogo", "//E:JScript", processListScript(), "--with-session"];
		const answer = await outputOf(run, "cscript.exe", args, SCRIPT_HOST_LIMIT_MS);
		if (/^\d/u.test(answer)) text = answer;
		else refusal = "cscript.exe gave no process data";
	} catch (error) {
		refusal = error.message;
	}
	if (text === undefined) {
		try {
			text = await outputOf(
				run,
				"powershell.exe",
				["-NoProfile", "-NonInteractive", "-Command", PROCESS_ROWS_WITH_SESSION],
				IDENTIFIED_LISTING_LIMIT_MS,
			);
		} catch (error) {
			throw new Error(`${refusal}; ${error.message}`);
		}
	}
	const rows = text.split(/\r?\n/u).flatMap((line) => {
		const tokens = line.trim().split(/\s+/u);
		const [pidText, parentText, createdText, fourth, ...rest] = tokens;
		const pid = Number(pidText);
		const parentPid = Number(parentText);
		if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || !/^\d+$/u.test(createdText ?? ""))
			return [];
		const withSession = tokens.length >= 5 && /^\d+$/u.test(fourth ?? "") && rest.length > 0;
		const sessionId = withSession ? Number(fourth) : undefined;
		const name = (withSession ? rest : [fourth, ...rest]).filter(Boolean).join(" ");
		return [{ pid, parentPid, createdAt: BigInt(createdText ?? "0"), sessionId, name }];
	});
	if (rows.length === 0) throw new Error("Windows listed no processes");
	return rows;
}

function parseRows(stdout) {
	return stdout.split(/\r?\n/u).flatMap((line) => {
		const [pidText, parentText, createdText, ...name] = line.trim().split(/\s+/u);
		const pid = Number(pidText);
		const parentPid = Number(parentText);
		if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(parentPid) || !/^\d+$/u.test(createdText ?? ""))
			return [];
		return [{ pid, parentPid, createdAt: BigInt(createdText), name: name.join(" ") }];
	});
}

/**
 * Explicit PID arguments only; a failed listing permits the owned root, never an unchecked tree.
 *
 * With `rootCreatedAt` (the root's creation time, read while its handle was held) the root is the caller's own
 * handle and is never listed: descendants are anchored on that creation time, so they are still found after the
 * root exits, and a stranger that later took the root's PID, with everything created after it, is skipped. No
 * descendant is `[]`; a listing that failed or named a protected process throws the reason: programs may still run.
 */
export function windowsTreeKillArgs(rootPid, run = spawnSync, selfPid = process.pid, rootCreatedAt) {
	const identified = typeof rootCreatedAt === "bigint";
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || rootPid === selfPid) return [];
	const result = run(windowsSystemTool("powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", PROCESS_ROWS], {
		encoding: "utf8",
		windowsHide: true,
		timeout: SYNC_LISTING_LIMIT_MS,
		maxBuffer: 16 * 1024 * 1024,
	});
	if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
		if (identified) throw new Error(lookupFailure("powershell.exe", result, SYNC_LISTING_LIMIT_MS));
		return ["/F", "/PID", String(rootPid)];
	}
	const rows = parseRows(result.stdout);
	if (rows.length === 0) {
		if (identified) throw new Error("Windows listed no processes");
		return ["/F", "/PID", String(rootPid)];
	}
	const byPid = new Map(rows.map((row) => [row.pid, row]));
	const rootRow = byPid.get(rootPid);
	if (!identified && !rootRow) return [];
	const strangerCreatedAt = identified && rootRow && rootRow.createdAt !== rootCreatedAt ? rootRow.createdAt : undefined;
	const createdAtOf = (pid) => (identified && pid === rootPid ? rootCreatedAt : byPid.get(pid)?.createdAt);
	const tree = new Set([rootPid]);
	let grew = true;
	while (grew) {
		grew = false;
		for (const row of rows) {
			if (tree.has(row.pid) || !tree.has(row.parentPid)) continue;
			const parentCreatedAt = createdAtOf(row.parentPid);
			if (parentCreatedAt === undefined || parentCreatedAt === 0n || row.createdAt === 0n || row.createdAt < parentCreatedAt)
				continue;
			if (row.parentPid === rootPid && strangerCreatedAt !== undefined && row.createdAt >= strangerCreatedAt) continue;
			tree.add(row.pid);
			grew = true;
		}
	}
	const ancestors = new Set([selfPid]);
	for (let current = byPid.get(selfPid); current !== undefined; ) {
		const parent = byPid.get(current.parentPid);
		if (!parent || ancestors.has(parent.pid) || parent.createdAt > current.createdAt) break;
		ancestors.add(parent.pid);
		current = parent;
	}
	const refused = [...tree].filter(
		(pid) => ancestors.has(pid) || PROTECTED_IMAGES.has(byPid.get(pid)?.name.toLowerCase()),
	);
	if (identified) {
		const descendants = [...tree].filter((pid) => pid !== rootPid);
		if (refused.length > 0) {
			const named = refused.map((pid) => `${byPid.get(pid)?.name ?? "unknown"} (${pid})`).join(", ");
			throw new Error(`the list includes a process senpi must not end: ${named}`);
		}
		return descendants.length === 0 ? [] : ["/F", ...descendants.flatMap((pid) => ["/PID", String(pid)])];
	}
	const pids = refused.length === 0 ? [...tree] : refused.includes(rootPid) ? [] : [rootPid];
	return pids.length === 0 ? [] : ["/F", ...pids.flatMap((pid) => ["/PID", String(pid)])];
}
