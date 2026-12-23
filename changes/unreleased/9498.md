<!-- changes-log: packages/agent/src/changes.md -->
## 2026-12-22 - One WSL launcher rule, and the no-shell error starts with what helps (senpi#9159)

### What changed

- `packages/agent/src/harness/env/windows-bash.ts`: exports `getBashShellConfig`, the one place that decides which bash reads its command from stdin. `noBashShellMessage` lists the reinstall with optional dependencies first when the bundled shell is missing. When it is present but unusable, or no bundled shell is built for the host, Git for Windows stays first. No option was removed.
- `packages/agent/src/harness/env/shell-config.ts`: uses that helper instead of its own copy. The lookup order is unchanged.

### Why

- The rule existed twice, and the error sent a user whose bundled shell was only left out to another download first.

### Why an extension could not handle it

- The harness resolves its shell below the extension API.

### Expected merge conflict zones

- LOW: `getBashShellConfig` and `ShellConfig`, removed from `shell-config.ts`.

<!-- changes-log: packages/agent/CHANGELOG.md -->
### Changed

- When Windows has no usable bash and the bundled shell is not installed, the error now suggests reinstalling with optional dependencies before installing Git for Windows ([#9159](https://github.com/code-yeongyu/senpi/issues/9159))

<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-12-22 - The WSL launcher rule comes from the agent package (senpi#9159)

### What changed

- `packages/coding-agent/src/utils/windows-bash-shell.ts`: `getBashShellConfig` adds `kind` to the agent package's result; its copy of the WSL launcher rule is gone.

### Why

- Two copies of one rule could drift apart.

### Why an extension could not handle it

- Shell resolution is a core utility that the built-in tools import.

### Expected merge conflict zones

- LOW: `getBashShellConfig` in `windows-bash-shell.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Changed

- When Windows has no usable bash and the bundled shell is not installed, the error now suggests reinstalling with optional dependencies before installing Git for Windows ([#9159](https://github.com/code-yeongyu/senpi/issues/9159))
