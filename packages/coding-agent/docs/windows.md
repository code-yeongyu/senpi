# Windows Setup

Senpi runs commands in Bash. On Windows it uses the Bash you have, for example Git Bash. If you have none, it uses the Bash that comes with it, called the bundled shell, so you do not need [Git for Windows](https://git-scm.com/download/win). To choose the shell yourself, see [Environment Variables](#environment-variables).

## Which Shell Runs

The `bash` tool, terminal sessions, and the `!` and `!!` editor commands use the first match in this list:

1. The `shellPath` setting in `~/.senpi/agent/settings.json`. See [Custom Bash Path](#custom-bash-path).
2. The path in the `SENPI_GIT_BASH_PATH` environment variable.
3. Git Bash: `Git\bin\bash.exe` in `C:\Program Files`, then in `C:\Program Files (x86)`.
4. `bash.exe` on PATH, for example from Cygwin or MSYS2. Senpi uses the first match that is not a WSL launcher: `C:\Windows\System32\bash.exe` (or `Sysnative`), or the Microsoft Store alias `%LOCALAPPDATA%\Microsoft\WindowsApps\bash.exe`.
5. The bundled shell.
6. A WSL launcher on PATH. See [WSL](#wsl).

If nothing matches, the command fails, and the error lists what you can do.

If `shellPath` or `SENPI_GIT_BASH_PATH` points to a missing file, the command fails too. Senpi does not try the next shell.

### WSL

Windows can have `C:\Windows\System32\bash.exe` (or the Store alias in `%LOCALAPPDATA%\Microsoft\WindowsApps\bash.exe`) without any Linux distribution, and then it cannot run a command. A real `bash.exe` later on PATH wins over both launchers. When every match on PATH is a WSL launcher, senpi uses the first one only when WSL has a distribution.

To find out, senpi reads the default distribution of your Windows user from the registry, once per process. This does not start WSL. If senpi cannot read the registry, it uses WSL. A WSL that is known to have no distribution counts as no shell: if the bundled shell cannot be used either, the command fails with the bundled shell recovery message. If you install your first distribution while senpi runs, restart senpi.

With `SENPI_WINDOWS_SHELL` set to `installed`, senpi keeps a registered WSL launcher before the bundled shell and does not probe it, since starting WSL starts its virtual machine. If the launcher itself fails and a usable bundled shell is installed, the error names `SENPI_WINDOWS_SHELL=bundled`; set it to use the bundled shell. A failing command inside a working WSL does not get that hint.

### Environment Variables

| Variable | Value | Effect |
|----------|-------|--------|
| `SENPI_GIT_BASH_PATH` | Path to a `bash.exe` | Uses that shell, unless `shellPath` is set |
| `SENPI_WINDOWS_SHELL` | `auto` (default) | Uses the list above |
| `SENPI_WINDOWS_SHELL` | `installed` | Moves the bundled shell to the end of the list, after a WSL launcher |
| `SENPI_WINDOWS_SHELL` | `bundled` | Uses only the bundled shell |

`shellPath` and `SENPI_GIT_BASH_PATH` win over all three values. With `bundled`, senpi never switches to another shell: if the bundled shell is missing or cannot start, you get an error. Any other value is an error too.

`shellPath` set to `system` in `~/.senpi/agent/settings.json` means the same as `installed` and wins over the variable:

```json
{
  "shellPath": "system"
}
```

Or for one session, from PowerShell:

```powershell
$env:SENPI_WINDOWS_SHELL = "installed"
senpi
```

## Bundled Shell

The bundled shell understands Bash 5.3 syntax. These commands work in it without Git for Windows:

`cat`, `ls`, `grep`, `sed`, `awk`, `find`, `xargs`, `env`, `sort`, `head`, `tail`, `wc`, `tr`, `cut`, `jq`, `rg`, `fd`, `tar`, `perl`, `rsync`, `sleep`, `mkdir`, `rm`, `mv`, `cp`, `touch`, `date`, `uname`, `basename`, `dirname`, `tee`, `diff`

It also comes with `sh` and `timeout`. Inside it, `bash` and `sh` start the bundled shell again.

Windows has its own programs named `find` and `sort`. In the bundled shell, `find . -name data` and `sort data` run the Unix-style commands, as they do in Git Bash. `find /c` still reaches the Windows program, so batch-style line counts keep working.

### Not provided by the bundled shell

A program that a command leaves in the background with `&` ends together with its command. In Git Bash it runs on until senpi ends.

The bundled shell has no `nohup` or `setsid`: both exit 127. To keep a command running, use a background session of the [terminal tools](terminal-tools.md).

`timeout` is a separate program beside the shell with GNU-style options. If you give it only a number, or options that start with `/` such as `/t 5`, it runs the Windows `timeout` instead, as a batch file expects.

### Installation

The bundled shell is an optional npm package. Your package manager picks the one for your system:

- `@code-yeongyu/senpi-shell-win32-x64`
- `@code-yeongyu/senpi-shell-win32-arm64`

The standalone Windows archives contain the shell for their system in `native\shell`, next to the senpi program. Keep that folder when you move senpi.

If you install senpi without optional dependencies, for example with `npm install --omit=optional`, you do not get the bundled shell. Reinstall with optional dependencies to add it. Yarn Plug'n'Play is not supported for the bundled shell.

Senpi picks the package that matches the Node or Bun process it runs in, not the machine. If you run x64 Node on an arm64 machine, senpi needs the x64 package.

### Upgrading While a Session Is Running

You can upgrade with npm, bun or pnpm while a bundled shell is running. The install succeeds, and the running shell keeps working. Restart senpi afterwards to use the new version.

### If Windows Blocks the Bundled Shell

The bundled programs are not signed. Antivirus software can move them to quarantine, and Smart App Control can refuse to start them. Senpi itself still starts.

If a file is gone, the error names it, for example `Missing bash.exe; antivirus software may have quarantined the file`. If a file was changed or damaged, the error names it too, and senpi does not start the shell. Senpi compares the files with their checksums before it uses the shell for the first time, and again after one of them changed. That reads about 76 MB. It keeps the result in `.senpi-verified` in the shell folder. If it cannot write there, it checks once each time senpi runs.

If Windows refuses to start the shell, senpi runs the command in Git Bash or another Bash you have. If there is none, or `SENPI_WINDOWS_SHELL` is `bundled`, the error says `refused to start` and ends like this:

```text
Your antivirus software or Smart App Control may have blocked <path>\bash.exe; install Git for Windows or set shellPath to avoid the bundled shell.
```

The error lists the ways out for your kind of install. If you choose another Bash on PATH or Git for Windows while `SENPI_WINDOWS_SHELL` is `bundled`, also remove that variable.

Senpi keeps a successful start for the rest of the process. If Windows refuses to start the shell, senpi tries again on the next command, so allowing the program in your security software works without a restart.

## Config Commands

A config value that starts with `!`, such as an [`apiKey` in `models.json`](models.md#value-resolution), runs a command. These commands do not read `shellPath`, and they do not move to the bundled shell on their own:

- If `SENPI_GIT_BASH_PATH` points to a shell, or a Bash is installed (steps 4 and 5), the command runs in that shell. This includes the `bash.exe` that starts WSL, even if WSL has no distribution.
- If not, it runs in the Windows shell, normally `cmd.exe`.
- To run it in the bundled shell, set `SENPI_WINDOWS_SHELL` to `bundled`. If the bundled shell cannot be used, the command does not run and senpi gets no value. The reason is in `~/.senpi/agent/logs/session.log`, in a `config_command_shell_unavailable` line.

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

## Network Paths

After the OmO desktop app has moved its data folder, senpi refuses commands and file tools that name the old place. A network path could reach the same folder unseen, so after such a move these are refused too, also when a local link leads to them:

- a server that is this computer: `\\localhost\...`, `\\127.0.0.1\...`, its own name or address, or an alias of it;
- administrative shares such as `C$` and `ADMIN$`, on any server;
- device paths: `\\.\...` and `\\?\UNC\...`.

Use the plain local path instead. Ordinary shares of other servers work. senpi does not see when such a server leads back to a folder of this computer.

If the desktop app has not moved its data folder, senpi refuses none of these paths and looks no server name up.

After a move, senpi asks Windows about a server name it does not know, for up to 5 seconds. A name that does not exist passes; one without a clear answer is refused, and the message names the server. Text such as `//foo/bar` in a command reads like a server name too.

If senpi cannot find out within 2 seconds whether the data folder has moved, it refuses the network path.

## Bash in Eval Cells

A bare `bash` or `sh` started from an `eval` cell (`Bun.$`, `Bun.spawn`, Python `subprocess`, `%%bash`) uses the same list, so it normally runs the shell that the `bash` tool uses. The bundled shell works here too.

There is one difference: senpi never picks `C:\Windows\System32\bash.exe`, which starts WSL, for a cell. If that is your only installed Bash, WSL has a distribution and `SENPI_WINDOWS_SHELL` is `installed`, cells use the bundled shell while the `bash` tool uses WSL. With the default, both use the bundled shell.

If `shellPath` or `SENPI_GIT_BASH_PATH` names a missing file, `cmd.exe` or PowerShell, senpi does not choose a shell for cells.

Python cells always get the chosen shell. JavaScript cells find it through PATH. Senpi puts the shell's directory first on that PATH only when it holds `bash.exe` and `sh.exe` and no `find.exe`, `sort.exe` or `timeout.exe`, which would hide the Windows commands of the same name. The bundled shell and `Git\bin` fit this rule. A `bash.exe` from step 5 is already on PATH, so senpi does not move it. Point `shellPath` or `SENPI_GIT_BASH_PATH` at `Git\bin\bash.exe`, not `Git\usr\bin\bash.exe`, so JavaScript cells get it too.

If `SENPI_WINDOWS_SHELL` is `bundled` and the bundled shell cannot be used, `eval` fails with the reason and no cell runs. Otherwise, if Windows refuses to start the bundled shell, cells still run without it, and `~/.senpi/agent/logs/session.log` gets a `bundled_shell_blocked` line.
