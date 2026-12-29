# builtin/terminal

PTY-backed persistent sessions: `bash`, `bash_output`, `bash_input`, `bash_resize`, `kill_bash` and `monitor`. It registers after `bash-timeout`, which owns the default timeout, and after `anthropic-bash`. When native Anthropic bash is active, only the PTY `bash` steps aside; the companions stay because `monitor` runs its own sessions.

## WHERE TO LOOK

| Task | File |
|---|---|
| Registration, lifecycle, active tool set | `extension.ts`, `extension-state.ts` |
| Tool behavior and schemas | `tools/` (`bash.ts`, `spawn.ts`, `monitor.ts`, `monitor-schema.ts`) |
| Running tools on a tool child | `tools/child-placement.ts` |
| Foreground window and auto-detach | `tools/foreground-window.ts`, `tools/foreground-detach.ts`, `tools/sleep-wait.ts` |
| Session map and one live PTY | `manager.ts`, `runtime-session.ts` |
| Monitor coordination and sources | `monitor-registry.ts`, then `command-monitor-source.ts`, `file-monitor-*.ts`, `rpc-monitor-*.ts` |
| How a monitor wakes the session | `monitor-notify.ts`, `monitor-wake-streak.ts`, `monitor-wake-pacing.ts` |
| Lines over the batch cap | `monitor-overflow-file.ts` |
| Defaults, settings, output caps | `shared.ts`, `settings.ts`, `output-format.ts` |
| Surviving an extension reload | `session-bundle.ts` |
| Surviving a restart: what is saved | `terminal-manifest*.ts` |
| Surviving a restart: how it comes back | `restore.ts`, `restore-session.ts`, `restore-handlers.ts`, `durable-{command,file,rpc}.ts` |
| The restore message | `restore-digest.ts` |
| Which process owns a session's terminals | `manifest-lease.ts`, `lease-keeper.ts`, `lease-file.ts`, `process-identity.ts` |
| Stopping crash-orphaned watchers | `orphan-reaper.ts` |
| Prompt guidance | `prompt.ts` |

## TOOLS

- `monitor` is the wait mechanism: observable changes arrive as events that wake the session. `bash_output` is for peeking.
- `bash_output`, `kill_bash` and `monitor` stay active beside `bash`. `bash_input` and `bash_resize` are search-exposed and activate on their first call (senpi#4446).
- When an `eval` tool is registered, the session withholds `bash` and `monitor` from the direct tool list, so prompt text must use the `tool.*` form (`../eval-only-routing.ts`).
- Tool schemas are flat root objects, never root unions. Several provider conversions rebuild a schema from its top-level `properties`, so a root `anyOf` arrives empty.
- `timeout` is a kill deadline for foreground runs only. It never kills a background session; use `kill_bash`.
- `wait_for`, `block` and `timeout` were removed from `bash_output`. Do not bring them back.
- Tool output is capped (`output-format.ts`) and sanitized before it reaches the model.
- Inject environment overrides in tests instead of mutating `process.env`.

## MONITORS

- A busy watch is paced, never muted. A persistent command watch wakes at most `terminal.monitorWakesPerHour` times an hour on average, or at its own `wakes_per_hour`. Lines matched in between batch into the next wake, and lines over the batch cap go to an overflow file the wake names. Never reintroduce a line-count mute.
- Only the runaway guard (`terminal.monitorRunawayLinesPerMinute` for `terminal.monitorRunawayMinutes`) pauses a watch, with a visible summary that names the rearm call.
- Every watch shares the session-wide wake streak (senpi#7682). After `terminal.monitorWakeBudget` line-only wakes with no tool call or user input, each next gap doubles up to the hourly pace. A text-only reply is how a model waits, so the streak slows wakes and never stops them; do not turn it into a pause.
- Completions are never held back.
- `MonitorRegistry` keys records by runtime id (`bash_N`, `watch_N`). A stable `mon_` id silently does nothing there, so resolve a caller's id through `resolveTerminalId` first.
- `../monitor-state-event.ts` carries monitor and wake-source state to other extensions, including `goal/`.

## RESTART SAFETY

- `persistent: true` is the one switch for a standing watch: no deadline, a 7-day expiry that nothing extends, and a durable class that a restart brings back (`restartable-command`, `checkpointed-file` or `checkpointed-rpc`). Put new durability behavior behind that flag, not a new parameter.
- An ephemeral watch comes back only if its deadline has not passed, with exactly the time it had left.
- A corrupt or foreign manifest restores nothing and reports a store error.
- A restart sends exactly one `senpi-terminal:restore-digest` message per generation, held until a model is bound. Never notify per monitor.
- A lease is an identity, not a heartbeat: pid, boot instant, process start instant and a per-generation token. A pid alone never proves a live holder, and no timer keeps a lease alive.
- Never kill an unconfirmed pid. `orphan-reaper.ts` kills only when the start and a content marker both match. The start is the kernel's own stamp (`exactStart`), which a clock change does not move; the boot and start instants stand in only where a record or the platform has no stamp. Anything unverifiable is reported and left running, and Windows never kills.
- A restored command runs only after its new process is in the manifest (`beforeRun`, `recordRespawn`), so a crash inside the grace window still finds it. Until the restore is decided every write also keeps the entries it has not decided.
- A restored command counts as restored only after `RESTORE_GRACE_MS`. An earlier non-zero exit is `lost` with its exit code, and a zero exit is `completed`.
- A persisted pause is passed to the new registration as `deliveryPaused`, so a paused watch comes back paused.
- The manifest is written on lifecycle transitions and debounced checkpoints, never per output line, and never holds a runtime handle.
- `adoptRestored` only takes an entry back into memory; `persistRestored` writes the post-restore state once.

## ANTI-PATTERNS

- Using `tmux` through `bash` for long-running or interactive work; the PTY session is the mechanism.
- Polling with `sleep`, foreground wait loops or repeated `bash_output` for observable state.
- Letting an output observer interfere with session ingest.
