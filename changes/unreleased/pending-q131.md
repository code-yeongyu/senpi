<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/changes.md -->
## 2026-12-29 - Make a shared Claude folder again when it is gone (#PENDING)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts`: `ensureAccountDir` creates a missing shared folder also when the account's link to it is already right. Something that stands in its place, such as a link of the user's own that leads nowhere, is left alone.

### Why

- The folder was only created together with its link. With `~/.claude/projects` gone afterwards, the claude CLI could not create its transcript folder through the link, and every turn of the account failed with ENOENT, also after a restart.

### Why an extension could not handle it

- This is the builtin that owns the account folders and their links.

### Expected merge conflict zones

- LOW: the link loop in `ensureAccountDir`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- A Claude subscription account works again after `~/.claude/projects` was removed, instead of failing every turn with ENOENT ([#PENDING](https://github.com/code-yeongyu/senpi/pull/PENDING))
