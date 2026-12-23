<!-- changes-log: packages/coding-agent/src/core/changes.md -->
## 2026-12-23 - Branch summaries and session titles use the model fallback chain

### What changed

- `packages/coding-agent/src/core/agent-session.ts`: `_withFallbackModels` holds the walk along the fallback models that compaction had to itself (senpi#9308). Branch summaries and session titles go through it, too.
- `packages/coding-agent/src/core/retry-fallback/controller.ts`: `permitsFallback` applies a session's own list of reasons to these requests, compaction included.

### Why

- Both asked only the session's model. While that model was down, a branch could not be left with a summary and a session got no title, although a fallback model was configured.

### Why an extension could not handle it

- The session sends both requests itself.

### Expected merge conflict zones

- MEDIUM: the default summarizer in `_compact` and the one in `navigateTree` in `agent-session.ts`.

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed

- Branch summaries and automatic session titles use the configured fallback models when the session's model fails
