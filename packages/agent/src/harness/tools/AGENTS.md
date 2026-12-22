# src/harness/tools

Built-in `bash`, `edit`, `write` and `read` tools for the harness. All factories are generic over `ExecutionToolContext`. The CLI does not use these factories: `packages/coding-agent/src/core/tools/` has its own `create*Tool` functions with the same names, so a behavior fix may be needed in both places.

## WHERE TO LOOK

| Task | File |
|---|---|
| Shell execution, capture, timeout/abort | `bash.ts` (`createBashTool`, `BashToolDetails`, `BashExecution`) |
| Edit application and diff algorithms | `edit.ts`, `edit-diff.ts` |
| File write/read | `write.ts`, `read.ts` |
| Serialized filesystem mutations | `file-mutation-queue.ts` (`withFileMutationQueue`) |
| Path resolution helpers | `path-utils.ts` |
| Tool context contract | `tool-context.ts` (`ExecutionToolContext`, `PostMutateHook`) |
| Post-write hook execution | `post-mutate.ts` (`runPostMutate`, `appendPostMutateNote`) |
| Image MIME type detection | `image.ts` |
| Public surface | `index.ts` (factories + types) |

## CONVENTIONS

- All filesystem mutation goes through `withFileMutationQueue(env, path, fn, context)`; tools never write via env APIs outside it.
- Resolve paths with `resolveToolPath` or `resolveReadToolPath` from `path-utils.ts`.
- Tools throw on failure so the agent reports the error; failure text is never returned as successful result content. The one deliberate exception is `postMutate`: the write it follows has already landed, so a rejecting hook becomes an appended warning note instead of discarding a committed mutation.
- The optional `context.postMutate` hook runs inside the same `withFileMutationQueue` slot as the write it follows; `edit` recomputes its diff metadata from disk whenever the hook may have touched the file (reported `changed`, or rejected after a partial rewrite).
- Replay after recovery is declared, not inferred: a tool re-runs only when it sets `replay: "safe"` (`AgentTool` in `packages/agent/src/types.ts`) and the durable call state recorded `safe` too.
- A new tool ships as a factory plus exported input/details types in `index.ts`.
