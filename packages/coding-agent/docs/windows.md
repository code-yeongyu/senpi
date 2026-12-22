# Windows Setup

Pi uses Git Bash by default on Windows. Checked locations (in order):

1. Custom path from `~/.senpi/agent/settings.json`
2. Git Bash (`C:\Program Files\Git\bin\bash.exe`)
3. `bash.exe` on PATH (Cygwin, MSYS2, WSL)

For most users, [Git for Windows](https://git-scm.com/download/win) is sufficient.

## PowerShell Tool

The optional `powershell` tool runs commands through `pwsh.exe` when available, otherwise Windows PowerShell. It starts PowerShell with `-NoProfile -NonInteractive -ExecutionPolicy Bypass`. Administrator-enforced execution policies can still take precedence.

Use `defaultTools` to replace the model-facing `bash` tool:

```json
{
  "defaultTools": ["read", "powershell", "edit", "write"]
}
```

`["-bash", "+powershell"]` does the same while keeping any other default tools you configured.

Or enable both while comparing behavior:

```json
{
  "defaultTools": ["read", "bash", "powershell", "edit", "write"]
}
```

The `!` and `!!` editor commands still use Bash.

Whenever the `eval` tool is available, `bash`, `powershell` and `grep` run only inside eval cells as `tool.bash(...)`, `tool.powershell(...)` and `tool.grep(...)`. They declare `exposure: "eval"` and remain directly callable when enabled without `eval`; see [Settings](settings.md#eval-only-tools).

## Custom Bash Path

```json
{
  "shellPath": "C:\\cygwin64\\bin\\bash.exe"
}
```

## Bash in Eval Cells

A bare `bash` or `sh` started from an `eval` cell (`Bun.$`, `Bun.spawn`, Python `subprocess`, `%%bash`) runs the bash the `bash` tool uses, not `C:\Windows\System32\bash.exe`, which starts WSL. Python cells always get it. JavaScript cells find it through PATH, so its directory goes first on the kernels' PATH only when it is a Git-style `bin` directory: it holds `bash.exe` and `sh.exe` and no `find.exe`, `sort.exe` or `timeout.exe` that would hide the Windows commands of the same name. Point `shellPath` or `SENPI_GIT_BASH_PATH` at `Git\bin\bash.exe`, not `Git\usr\bin\bash.exe`, so JavaScript cells get it too.

## Network Paths

After the OmO desktop app has moved its data folder, senpi refuses commands and file tools that name the old place. A network path could reach the same folder unseen, so these are refused:

- a server that is this computer: `\\localhost\...`, `\\127.0.0.1\...`, its own name or address, or an alias of it;
- administrative shares such as `C$` and `ADMIN$`, on any server;
- device paths: `\\.\...` and `\\?\UNC\...`.

Use the plain local path instead. Ordinary shares of other servers work. senpi does not see when such a server leads back to a folder of this computer.

For a server name it does not know, senpi asks Windows, for up to 5 seconds. A name that does not exist passes; one without an answer is refused, and the message names the server.

## Not provided by the bundled shell

The bundled shell has no `nohup` or `setsid`: both exit 127. To keep a command running, use a background session of the terminal tools. `timeout` is a separate program beside the shell with GNU-style options; `timeout` followed only by a number, or by `/`-options such as `/t 5`, is handed to the Windows program, as a batch file expects.
