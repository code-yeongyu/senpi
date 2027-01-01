## 2026-12-29 - A terminal reports its exit beside a program that holds its output (senpi#10005)

### What changed

- `crates/senpi-pty/src/session_reader_unix.rs`: new, for Linux and macOS. One thread asks the terminal for unread output, reads and delivers. Once the shell has ended and nothing is unread, the session stops waiting when the terminal has stood still for 250 ms, or after 1 s when another program goes on writing. It delivers nothing after the exit, and the other program keeps running.
- `crates/senpi-pty/src/session_reader_windows.rs`: the Windows reader, moved out of `session_threads.rs` without a change.

### Why

- A program started with `setsid`, or one that ignores the hangup, held the output for as long as it ran. The exit was never reported, and the timeout had already ended with the shell.
- A first version (#10063) stopped waiting by the clock alone and could lose the shell's last output on a busy machine.

### Why an extension could not handle it

- The native addon reads the terminal.

### Expected merge conflict zones

- LOW: this crate exists only in this fork.

## 2026-12-29 - A Windows terminal ends its programs through a Job Object (senpi#9956)

### What changed

- `crates/senpi-pty/src/windows_job.rs`: new. Holds the command and everything it starts in a job.
- `crates/senpi-pty/src/session.rs`: a stop and a timeout terminate that job. Without one they end the command alone, as before.
- `crates/senpi-pty/src/session_threads.rs`: after the console is closed, output that stands still for 1 s means a program ignores the close. The job is ended then, and the session reports its exit.
- `crates/senpi-pty/Cargo.toml`: `windows-sys` on Windows, at the version already in the lock file.

### Why

- Closing a pseudo console only asks its programs to end. One that stays, `ping` for example, kept the console host and the output open, so the exit was never reported.

### Why an extension could not handle it

- The native addon owns the process and the console.

### Expected merge conflict zones

- LOW: this crate exists only in this fork.

## 2026-12-23 - The timeout thread ends when the command ends (senpi#9525)

### What changed

- `crates/senpi-pty/src/session_threads.rs`: `spawn_timeout` parks until the deadline instead of sleeping through it, and returns its thread. The new `finish` sets the finished flag and then unparks that thread.
- `crates/senpi-pty/src/session.rs`: `PtySession` keeps the timeout thread, and `wait` and `wait_in_background` call `finish` when the child exits.
- `crates/senpi-pty/src/session_threads_tests.rs`, `crates/senpi-pty/src/lib.rs`: tests for the thread count after finished sessions and for the deadline of a dropped session.

### Why

- Each finished command kept one thread until its timeout passed, 30 minutes with the `bash` tool's default.

### Why an extension could not handle it

- Native code.

### Expected merge conflict zones

- LOW: `crates/senpi-pty/src/session_threads.rs` (`spawn_timeout`), `crates/senpi-pty/src/session.rs` (the `spawn_timeout` call and the two exit paths).

## 2026-12-14 - Refresh the PTY libc pin (senpi#7161)

### What changed

- `crates/senpi-pty/Cargo.toml`: pin libc to 0.2.191.

### Why

- Keep the PTY dependency consistent with the workspace lockfile.

### Why an extension could not handle it

- The PTY crate links libc at build time.

### Expected merge conflict zones

- The PTY dependency table.

## 2026-11-30 - An `undefined` env entry unsets the name in the native PTY child (senpi#7901)

### What changed

- `crates/senpi-pty/src/lib.rs`: a `None` (JS `undefined`) value in `NativePtySessionOptions.env` now removes that name from the child instead of being ignored.
- `crates/senpi-pty/src/session.rs`: `PtySessionOptions` gains `env_remove` / `.env_remove(key)`, applied with `CommandBuilder::env_remove` after the set values.
- `crates/senpi-pty/src/session_tests.rs`: `pty_session_env_remove_unsets_an_inherited_name`.

### Why

- `portable-pty` starts every child from the real process environment, which under Bun still holds names deleted from `process.env`; the Bun and pipe-fallback backends already treated `undefined` as unset, the native one did not, so an engine-only name could not be withheld from a native PTY session.

### Why an extension could not handle it

- Native code.

### Expected merge conflict zones

- LOW: `crates/senpi-pty/src/lib.rs` (`into_session_options` env loop), `crates/senpi-pty/src/session.rs` (options struct and the spawn env loop).

## 2026-09-30 - Drop self-comparing unit tests from lib.rs (senpi#2447)

### What changed

- `crates/senpi-pty/src/lib.rs` loses its `#[cfg(test)] mod tests` block: `version_matches_crate_version`, `abi_sentinel_matches_abi_version` and `portable_pty_backend_is_linked`.

### Why

- Each one compared a function with the constant or macro it returns, or only called `native_pty_system()`, which every session test already calls.
- The ABI sentinel is proven through the real prebuild by `packages/pty/test/native-lifecycle.test.ts`.

### Why an extension could not handle it

- Repository scripts, CI and native crate test code.

### Expected merge conflict zones

- LOW: the tail of `lib.rs` above `mod session_tests;`.

# changes

## 2026-09-27 - A draining session no longer injects a newline into a terminal another fork can still see (senpi#2161)

### What changed

- `crates/senpi-pty/src/session.rs`: `drain_output` clears the terminal's VEOF character before dropping the writer, so portable-pty's writer drop, which writes `\n` + VEOF to hand a live child an EOF, writes nothing once the child has exited.
- `crates/senpi-pty/src/session_tests.rs`: `concurrent_session_spawns_never_leak_bytes_into_another_session` runs 200 sessions while four threads keep spawning others, and fails if any session sees a byte its child did not print.
- `packages/pty/native/prebuilds/darwin-arm64/senpi_pty.darwin-arm64.node`: rebuilt from the fixed source.

### Why

- While another thread's freshly forked child still held this terminal's slave between its fork and exec, the line discipline echoed that `\n` back as `\r\n` into the session's output: 10 of 20 parallel runs on ubuntu-22.04, and about 100 of 200 sessions in the new test.

### Why an extension could not handle it

- Native session lifecycle in the PTY crate.

### Expected merge conflict zones

- LOW: `drain_output` in `session.rs`.

## 2026-09-21 - Update the native build CLI (senpi#1895)

### What changed

- `crates/senpi-pty/package.json`: Updated the native build CLI to @napi-rs/cli 3.10.4.

### Why

- Keep the native addon build tooling on the reviewed 3.10.4 release.

### Why an extension could not handle it

- The package manager resolves development tools before extensions load.

### Expected merge conflict zones

- The development dependency pins in `crates/senpi-pty/package.json`.
