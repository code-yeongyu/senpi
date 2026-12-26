/**
 * PowerShell commands that ask Windows about processes without a cmdlet from any module (senpi#3070). Inside a daemon
 * host PowerShell's search for the module of a cmdlet did not come back, so even `Write-Output 1` ran into its timeout;
 * .NET classes, `[wmi]` and the core's own `ForEach-Object` need no such search.
 */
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
