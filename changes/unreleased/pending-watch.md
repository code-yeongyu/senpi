<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/config-reload/changes.md -->
## 2026-12-29 - A replaced folder is watched again, and a folder without a watch is checked by stat (senpi#PR)

### What changed

- `packages/coding-agent/src/core/extensions/builtin/config-reload/watch-engine.ts`: each scan keeps the identity of the directories it visits (device, inode, birth time). A directory with another identity than the watched one is subscribed again, the target itself included. An event that names the watched directory itself leads to a new look at that directory. A subscription made after the start asks for one event once it is in place.
- `packages/coding-agent/src/core/extensions/builtin/config-reload/watch-event-source.ts`: when `fs.watch` fails with `ENOSPC` or `EMFILE`, or when a watched target is gone, the worker compares that directory by stat once a second.
- `packages/coding-agent/src/core/extensions/builtin/config-reload/config-file-links.ts`: `drop` forgets the watch on a link's target folder that was moved away.
- `packages/coding-agent/src/core/extensions/builtin/config-reload/index.ts` and `log.ts`: a session is told once that the watch limit is reached (`watch_limit_reached`).

### Why

- An inotify watch stays on the directory it was given, not on the path. After an installer had swapped a skill or extension folder, every later edit in it went unseen until a restart.
- With the user's watches used up, the folders without a watch were never looked at again, and nobody was told.

### Why an extension could not handle it

- This is the builtin extension that owns the watches.

### Expected merge conflict zones

- LOW: `#attach` and `#onEvent` in `watch-engine.ts`, and the worker source.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- On Linux, edits in a skill, extension or config folder are picked up again after the folder was replaced ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
- Config files are checked once a second, with one notice, when the system has no file watch left ([#PR](https://github.com/code-yeongyu/senpi/pull/PR))
