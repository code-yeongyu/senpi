<!-- changes-log: changes.md -->
## 2026-12-22 - Windows tree kill starts its system programs by full path (senpi#9439)

### What changed

- `packages/pty/runtime/windows-process-tree.mjs`: `windowsSystemTool()` resolves `powershell.exe` and `taskkill.exe` below `%SystemRoot%\System32`, or returns the bare name when that file does not exist; the identity query and both listings use it.
- `packages/pty/runtime/windows-process-tree.d.mts`: declares it.
- `packages/pty/src/process-tree.ts`: starts `taskkill.exe` through it.
- `packages/pty/src/session.ts`: the `killTree` comment says what each Windows backend ends.

### Why

- With a PATH that lacks `System32\WindowsPowerShell\v1.0` the identity query failed, so stopping a pipe-fallback session ended only the shell and left its children running.

### Why an extension could not handle it

- The process lookup is internal to the PTY package.

### Expected merge conflict zones

- LOW: `packages/pty` is fork-owned.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Stopping a pipe-fallback terminal session on Windows now also ends the programs its command started when PATH lacks the PowerShell directory ([#9439](https://github.com/code-yeongyu/senpi/issues/9439))
