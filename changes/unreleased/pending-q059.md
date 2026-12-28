<!-- changes-log: packages/coding-agent/src/utils/changes.md -->
## 2026-12-29 - A system fd that is too old is not used for find and glob (senpi#PR)

### What changed

- `packages/coding-agent/src/utils/tools-manager.ts`: `ensureTool` asks a system `fd` or `fdfind` once per process whether it knows `--no-require-git`. When none does, the managed fd is downloaded and used; when that is not possible, the old one stays in use and is not asked again. A download is written into its own temporary directory, so two searches or two processes cannot spoil each other's archive.

### Why

- Debian 12 ships fd 8.6 and Ubuntu 22.04 ships 8.3. Both reject the flag, so every `find` and `glob` outside a git repository failed there with an argument error.

### Why an extension could not handle it

- The built-in search tools resolve their binary here, below the extension layer.

### Expected merge conflict zones

- LOW: `ensureTool`, and the archive path in `downloadTool`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- `find` and `glob` work outside a git repository when the system `fd` is older than 8.7, as on Debian 12 and Ubuntu 22.04 ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
