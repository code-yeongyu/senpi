# senpi#10133 on a real Windows PC with Git Bash: the bundled shell 1.1.3 first, and what a command leaves with & runs on.
# powershell -ExecutionPolicy Bypass -File qa-ship.ps1 <commit>
# Keep qa-ship.ts, qa-bg.ts, qa-print.ts and qa-dev.ts beside this file. Needs git (with Git Bash), Node 24 with npm, and Bun 1.5. Takes about 10 minutes.
param([Parameter(Mandatory = $true)][ValidatePattern('^[0-9a-f]{40}$')][string]$Commit)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP "senpi-qa-ship-$PID"
$log = Join-Path $env:USERPROFILE 'senpi-qa-ship.log'
$code = 1
Set-Content -Path $log -Value "START $(Get-Date -Format s)" -Encoding utf8
function Write-Log([string]$text) {
	Add-Content -Path $log -Value $text -Encoding utf8
	Write-Host $text
}
function Invoke-Step([string]$name, [scriptblock]$step) {
	Write-Log "STEP $name $(Get-Date -Format HH:mm:ss)"
	$ErrorActionPreference = 'Continue'
	& $step 2>&1 | ForEach-Object { Write-Log "$_" }
	if ($LASTEXITCODE -ne 0) { throw "$name ended with $LASTEXITCODE" }
}
try {
	Write-Log "asked for commit $Commit"
	foreach ($tool in 'git', 'node', 'npm', 'bun') { Write-Log "$tool $((& $tool --version) -join ' ')" }
	Write-Log "antivirus real-time protection: $((Get-MpComputerStatus -ErrorAction SilentlyContinue).RealTimeProtectionEnabled)"
	Invoke-Step 'clone' {
		git init --quiet $root
		git -C $root fetch --quiet --depth 1 https://github.com/code-yeongyu/senpi.git $Commit
		if ($LASTEXITCODE -eq 0) { git -C $root checkout --quiet FETCH_HEAD }
	}
	Set-Location $root
	$head = git rev-parse HEAD
	Write-Log "commit $head"
	if ($head -ne $Commit) { throw 'this is not the commit asked for' }
	Invoke-Step 'install' { npm ci --ignore-scripts --no-audit --no-fund }
	Invoke-Step 'build' { npm run build }
	Copy-Item (Join-Path $PSScriptRoot 'qa-ship.ts') packages/coding-agent/zz-qa-ship.ts
	Copy-Item (Join-Path $PSScriptRoot 'qa-bg.ts') packages/coding-agent/zz-qa-bg.ts
	Copy-Item (Join-Path $PSScriptRoot 'qa-print.ts') packages/coding-agent/zz-qa-print.ts
	Copy-Item (Join-Path $PSScriptRoot 'qa-dev.ts') packages/coding-agent/zz-qa-dev.ts
	Set-Location packages/coding-agent
	$failed = @()
	$bundled = Split-Path (node -p "require.resolve('@code-yeongyu/senpi-shell-win32-' + process.arch + '/package.json')")
	$git = 'C:\Program Files\Git\bin\bash.exe'
	try { Invoke-Step 'shell, server, speed' { bun zz-qa-ship.ts } } catch { $failed += "$_" }
	try { Invoke-Step 'background work, bundled shell' { bun zz-qa-bg.ts all "$bundled\bash.exe" bundled } } catch { $failed += "$_" }
	try { Invoke-Step 'background work, Git Bash' { bun zz-qa-bg.ts all $git git } } catch { $failed += "$_" }
	$env:QA_NODE = (node -p "process.execPath.split(String.fromCharCode(92)).join('/')")
	try { Invoke-Step 'printing program, bundled shell' { bun zz-qa-print.ts "$bundled\bash.exe" bundled } } catch { $failed += "$_" }
	try { Invoke-Step 'printing program, Git Bash' { bun zz-qa-print.ts $git bash } } catch { $failed += "$_" }
	try { Invoke-Step 'devices, bundled shell' { bun zz-qa-dev.ts "$bundled\bash.exe" bundled } } catch { $failed += "$_" }
	try { Invoke-Step 'devices, Git Bash' { bun zz-qa-dev.ts $git bash } } catch { $failed += "$_" }
	if ($failed.Count) { throw ($failed -join '; ') }
	Write-Log 'EVERYTHING PASSED'
	$code = 0
} catch {
	Write-Log "STOPPED: $_"
} finally {
	Set-Location $env:USERPROFILE
	$left = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and ($_.CommandLine.Contains('qa-server-') -or $_.CommandLine.Contains('qa-bg-') -or $_.CommandLine.Contains('qa-print-') -or $_.CommandLine.Contains('qa-dev-') -or $_.CommandLine.Contains('zz-qa-')) -and $_.ProcessId -ne $PID })
	$left += @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($root, 'OrdinalIgnoreCase') })
	Write-Log "programs left running: $($left.Count)"
	if (Test-Path $root) { cmd /c rmdir /s /q "$root" }
	Write-Log "folder left: $(Test-Path $root)"
	Write-Log "commit $Commit, exit $code"
	Write-Log "END $(Get-Date -Format s)"
	Write-Host "log: $log (the only file that stays; delete it after sending it)"
}
exit $code
