<!-- changes-log: packages/coding-agent/src/core/extensions/builtin/compaction/changes.md -->
## 2026-12-12 - Keep tool calls and thinking from displacing compaction summaries

### What changed

- `packages/coding-agent/src/core/extensions/builtin/compaction/speculative-summary.ts` removes tool declarations from the single retry after a bare tool call. Anthropic Messages keeps the schemas and receives `tool_choice: none`. Chat Completions summaries request disabled thinking where supported.

### Why

- A relay can keep choosing tools while it sees their schemas (#8583). Thinking can also consume the entire output allowance before the model writes any summary text (#8585).

### Why an extension could not handle it

- The builtin compaction extension owns the retry state in `packages/coding-agent/src/core/extensions/builtin/compaction/speculative.ts` and selects the summary model before building each request.

### Expected merge conflict zones

- The request context and stream options in `generateSummaryMessage` and the empty-summary branch in `runExtensionCompaction`.

<!-- changes-log: packages/ai/src/api/changes.md -->
## 2026-12-12 - Let Chat Completions callers request text-only summaries

### What changed

- `packages/ai/src/api/openai-completions.ts` adds `omitEmptyTools` and `preferDisabledThinking` to the stream options. Ordinary turns keep their existing defaults.

### Why

- Tool history could restore an empty tools array on retry. The Z.ai format could also enable thinking without a requested effort.

### Why an extension could not handle it

- The adapter resolves the wire format, reasoning replay and token budget before the payload hook runs.

### Expected merge conflict zones

- `OpenAICompletionsOptions` and the tool history and thinking branches of `buildParams`.

<!-- changes-log: packages/ai/CHANGELOG.md -->
### Fixed
- Chat Completions requests can omit the empty tools array when replaying tool results and disable thinking on supported endpoints ([#8583](https://github.com/code-yeongyu/senpi/issues/8583), [#8585](https://github.com/code-yeongyu/senpi/issues/8585)).

<!-- changes-log: packages/coding-agent/CHANGELOG.md -->
### Fixed
- Compaction can recover when a provider ignores the request to stop calling tools ([#8583](https://github.com/code-yeongyu/senpi/issues/8583)).
- Compaction disables thinking on supported Chat Completions endpoints so the model has room to write the summary ([#8585](https://github.com/code-yeongyu/senpi/issues/8585)).
